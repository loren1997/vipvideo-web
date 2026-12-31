import { get } from 'node:http';
import { readBuffer, readText } from './network.mjs';
import { compatibleEdition, conflictingReleaseYear, decodeSubtitle, episodeForSeason, releaseOf, releaseRank, subtitleTitleKey } from './quark-online-subtitles.mjs';

// SubSense 2.4.3 emits ISO 639-2/B ("chi") for the requested "zh" language.
const ORIGIN = 'http://subsense:3100';
const CONFIG = encodeURIComponent(JSON.stringify({ languages: ['zh'], maxSubtitles: 25 }));
const INDEX = ORIGIN + '/' + CONFIG + '/subtitles/';
const PROXY = ORIGIN + '/api/';
const text = value => typeof value === 'string' && value.length <= 300 &&
  !/[\u0000-\u001f\u007f<>\\/?&=]|(?:https?|file):|www\.|%[a-f0-9]{2}/i.test(value) ? value.trim() : '';
const languages = new Set(['chi', 'zho', 'zht', 'zh', 'zh-cn', 'zh-tw', 'zh-hans', 'zh-hant']);

// Always connect to the private Compose service. Node HTTP never follows redirects.
function localRequest(url, { signal, timeout }) {
  return new Promise((resolve, reject) => {
    const req = get({ hostname: 'subsense', port: 3100, path: url.slice(ORIGIN.length), signal, timeout, agent: false }, resolve);
    req.on('timeout', () => req.destroy(new Error('SubSense timeout')));
    req.on('error', reject);
  });
}

// Reconstruct each provider route. In particular, never forward an arbitrary
// nested URL to SubSense's generic proxy or to the TV episode-page fetcher.
function fileUrl({ url, source }, series) {
  if (typeof url !== 'string' || url.length > 1024) return;
  if (source === 'opensubtitles') {
    const os = /^https?:\/\/dl\.opensubtitles\.org(\/en\/download\/src-api\/vrf-[\w-]{1,192}\/file\/\d{1,16}\.(?:srt|ass|ssa|vtt))$/.exec(url);
    if (os) return PROXY + 'subtitle/vtt/https://dl.opensubtitles.org' + os[1];
  }
  if (!url.startsWith(PROXY)) return;
  const path = url.slice(PROXY.length);
  if (!series && source === 'yts-subs' && /^yify\/proxy\/[a-z0-9][\w-]{0,239}$/i.test(path)) return url;
  if (series && source === 'tvsubtitles') {
    const match = /^tvsubtitles\/proxy\/(\d{1,16})\?lang=(zh|cn|tw)(?:&episodeUrl=(.+))?$/.exec(path);
    if (!match) return;
    const [, id, lang, encoded] = match;
    const base = PROXY + 'tvsubtitles/proxy/' + id + '?lang=' + lang;
    if (!encoded) return base;
    const site = 'http://www.tvsubtitles.net/', page = 'episode-' + id + '-' + lang + '.html';
    if (encoded === encodeURIComponent(site + page) || encoded === encodeURIComponent(site + '/' + page)) {
      return base + '&episodeUrl=' + encodeURIComponent(site + page);
    }
  }
  if (source === 'animetosho-xyz') {
    const match = /^animetosho-xyz\/proxy\/([\w-]{1,768})\?fmt=vtt$/.exec(path);
    if (!match) return;
    try {
      const { i, p } = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
      if (!Number.isSafeInteger(i) || i < 1 || typeof p !== 'string' || !/^[\w-][\w./-]{0,480}\.xz$/.test(p) || p.includes('..')) return;
      const token = Buffer.from(JSON.stringify({ i, p })).toString('base64url');
      return PROXY + 'animetosho-xyz/proxy/' + token + '?fmt=vtt';
    } catch { return; }
  }
}

function rankedFiles(rows, info, season, episode) {
  const release = releaseOf(info.releaseName), files = new Map();
  const years = new Set([info.year, ...(Array.isArray(info.years) ? info.years : [])].filter(Boolean).map(String));
  const keys = new Set([info.title, ...(Array.isArray(info.aliases) ? info.aliases : [])].map(subtitleTitleKey).filter(Boolean));
  for (const row of rows.slice(0, 100)) {
    if (!languages.has(row?.lang) || row.imdbId != null && row.imdbId !== info.imdbId ||
        row.season != null && Number(row.season) !== season || row.episode != null && Number(row.episode) !== episode) continue;
    const url = fileUrl(row, info.series);
    if (!url || files.has(url)) continue;
    const labels = [row.fileName, row.releaseName, row.label].filter(Boolean).map(text);
    if (labels.some(label => !label || /\bforced\b|强制字幕|仅译|仅外语/i.test(label))) continue;
    if (!info.series && years.size && labels.some(label => conflictingReleaseYear(label, keys, years))) continue;
    const positions = labels.map(value => episodeForSeason(value, season));
    if (positions.some(pos => pos === null || pos && (pos.season !== season || pos.episode !== episode))) continue;
    const rank = releaseRank(release, labels);
    if (rank < 0) continue;
    const traditional = /zh-tw|zh-hant|zht|繁体|繁體|繁中|(?:^|[.\s_-])cht\b/i.test([row.lang, ...labels].join(' '));
    const simplified = !traditional && /zh-cn|zh-hans|简体|简中|(?:^|[.\s_-])chs\b/i.test([row.lang, ...labels].join(' '));
    const language = traditional ? 'zh-Hant' : simplified ? 'zh-Hans' : 'zh';
    const label = (row.source + ' · ' + (labels[0] || '中文字幕')).slice(0, 168);
    files.set(url, { label, language, url, score: rank * 4 + (simplified ? 2 : traditional ? 0 : 1),
      compatible: compatibleEdition(release, labels) });
  }
  return [...files.values()].sort((a, b) => b.score - a.score).slice(0, 5);
}

export function createSubSenseLookup({ request = localRequest, now = Date.now } = {}) {
  let active = 0, blockedUntil = 0;
  const recent = [];
  async function read(url, signal, index) {
    signal.throwIfAborted();
    const time = now();
    while (recent.length && recent[0] <= time - 60000) recent.shift();
    if (time < blockedUntil || recent.length >= 30) throw new Error('SubSense paused');
    recent.push(time);
    const response = await request(url, { signal, timeout: index ? 9500 : 5500, followRedirects: false });
    const abort = () => response.destroy();
    response.on('error', () => {});
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      if (response.statusCode === 429) {
        const seconds = Math.min(3600, Math.max(60, Number(response.headers?.['retry-after']) || 60));
        blockedUntil = now() + seconds * 1000;
      }
      if (response.statusCode !== 200 || response.finalUrl && response.finalUrl !== url) throw new Error('SubSense upstream');
      return index ? JSON.parse(await readText(response, 512 * 1024)) : decodeSubtitle(await readBuffer(response, 2 * 1024 * 1024), 'vtt');
    } finally { signal.removeEventListener('abort', abort); response.destroy(); }
  }
  async function download(file, signal) {
    const content = await read(file.url, signal, false);
    signal.throwIfAborted();
    const name = 'SubSense · ' + file.label.replace(/\.(srt|ass|ssa|vtt)$/i, '') + '.vtt';
    return { status: 'found', subtitle: { name, type: 'vtt', content } };
  }
  const choice = file => ({ label: file.label, language: file.language, load: async ({ signal } = {}) => {
    if (active >= 2) return { status: 'unavailable' };
    const timeout = AbortSignal.timeout(6000);
    active++;
    try { return await download(file, signal ? AbortSignal.any([signal, timeout]) : timeout); }
    catch { return { status: 'unavailable' }; }
    finally { active--; }
  } });
  return async function lookup(info, { signal, includeCandidates = false, preferCompatible = false } = {}) {
    if (active >= 2 || signal?.aborted || blockedUntil > now()) return { status: 'unavailable' };
    if (typeof info?.imdbId !== 'string' || !/^tt\d{7,12}$/.test(info.imdbId)) return { status: 'missing' };
    const season = info.series ? info.season : 0, episode = info.series ? info.episode : 0;
    if (info.series && (!Number.isInteger(season) || season < 1 || season > 99 ||
        !Number.isInteger(episode) || episode < 1 || episode > 999)) return { status: 'ambiguous' };
    const pos = episodeForSeason(info.releaseName, season);
    if (pos === null || pos && (pos.season !== season || pos.episode !== episode)) return { status: 'ambiguous' };
    const url = INDEX + (info.series ? 'series/' + info.imdbId + ':' + season + ':' + episode : 'movie/' + info.imdbId) + '.json';
    const timeout = AbortSignal.timeout(15000);
    const guard = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const result = (status, files) => ({ ...status, ...(includeCandidates && files.length ? { candidates: files.slice(0, 4).map(choice) } : {}) });
    active++;
    try {
      const index = await read(url, guard, true);
      if (!Array.isArray(index?.subtitles)) return { status: 'unavailable' };
      const files = rankedFiles(index.subtitles, info, season, episode);
      if (!files.length) return { status: 'missing' };
      if (files[0].score === files[1]?.score && !(preferCompatible && files[0].compatible)) return result({ status: 'ambiguous' }, files);
      for (const file of files.slice(0, 2)) {
        if (file !== files[0] && !(preferCompatible && file.compatible)) break;
        try { return result({ ...await download(file, guard), ...(includeCandidates ? { selected: choice(file) } : {}) }, files.filter(other => other !== file)); }
        catch { if (guard.aborted || blockedUntil > now()) break; }
      }
      return includeCandidates && !guard.aborted && blockedUntil <= now() ? result({ status: 'ambiguous' }, files) : { status: 'unavailable' };
    } catch { return { status: 'unavailable' }; }
    finally { active--; }
  };
}
