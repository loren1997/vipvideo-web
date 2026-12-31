import { readBuffer, readText, requestQuarkSubtitle } from './network.mjs';
import { compatibleEdition, decodeSubtitle, episodeForSeason, releaseOf, releaseRank, subtitleTitleKey } from './quark-online-subtitles.mjs';

const API = 'https://subtitles.website/strapi';
const CAT = 'https://www.subtitlecat.com';
const SUBHD = 'https://www.subhd.cc';
const ZIMUKU = 'https://zimuku.org';
const MAX_PAGE = 512 * 1024, MAX_SUBTITLE = 2 * 1024 * 1024;
const clean = value => typeof value === 'string' && value.length <= 240 && !/[\u0000-\u001f\u007f/\\<>?=]|(?:https?|file):/iu.test(value)
  ? value.normalize('NFKC').trim() : '';
const searchTitle = value => {
  const title = clean(value);
  return title.length <= 120 && subtitleTitleKey(title).length >= 2 && !/[/?=\\]|(?:cookie|token|bearer|stoken|password)\s*[: ]/iu.test(title) ? title : '';
};

function metadata(info) {
  const names = [...new Set([info.title, ...(Array.isArray(info.aliases) ? info.aliases.slice(0, 8) : [])].map(searchTitle).filter(Boolean))];
  const years = [info.year, ...(Array.isArray(info.years) ? info.years.slice(0, 4) : [])].map(String).filter(year => /^(?:18|19|20)\d\d$/.test(year));
  const season = Number(info.season), episode = Number(info.episode), series = info.series === true;
  if (!names.length || (!series && !years.length)) return;
  if (series && (!Number.isInteger(season) || season < 1 || season > 99 || !Number.isInteger(episode) || episode < 1 || episode > 999)) return;
  const original = names.find(name => /^[a-z0-9 .:!'’&()-]+$/i.test(name)) || names[0];
  const chinese = names.find(name => /\p{Script=Han}/u.test(name)) || original;
  const titles = new Set(names.map(subtitleTitleKey));
  // Chinese sites often put the translation immediately before the original title.
  if (original !== chinese) titles.add(subtitleTitleKey(chinese + original));
  return { original, chinese, titles, years, series, season, episode, release: releaseOf(info.releaseName),
    imdb: /^tt\d{7,12}$/.test(info.imdbId) ? info.imdbId : undefined };
}

// The title must end exactly where the release year or episode begins.
// A translated title prefix alone cannot distinguish sequels and remakes.
function matchRelease(label, info, badges) {
  const year = /[ ._([《»-]((?:18|19|20)\d\d)(?=$|[ ._)\]》-])/.exec(label);
  const position = episodeForSeason(label);
  const marker = /(?:^|[^a-z0-9])(?:s\d{1,2}[ ._-]*e\d{1,3}|\d{1,2}x\d{1,3})|第\s*\d{1,2}\s*季/i.exec(label);
  if (info.series) {
    if (!position || position.season !== info.season || position.episode !== info.episode) return;
  } else if (position !== undefined || marker || !year || !info.years.includes(year[1])) return;
  const prefix = label.slice(0, Math.min(year?.index ?? label.length, marker?.index ?? label.length));
  if (!info.titles.has(subtitleTitleKey(prefix)) || /强制字幕|\bforced\b/i.test(label)) return;
  if (badges !== undefined && !hasChineseLabel(label.slice(prefix.length), badges)) return;
  const score = releaseRank(info.release, [label]);
  if (score < 0) return;
  return { score, compatible: compatibleEdition(info.release, [label]) };
}

function catPath(value, extension) {
  const parts = /^\/?subs\/([1-9]\d{0,7})\/([^/?#\\]{1,640})$/.exec(value);
  if (!parts) return;
  let filename;
  try { filename = decodeURIComponent(parts[2]); } catch { return; }
  if (!filename.endsWith(extension) || !clean(filename) || /[%#/?\\]|\.\./.test(filename)) return;
  return { stem: filename.slice(0, -extension.length), url: CAT + '/subs/' + parts[1] + '/' + encodeURIComponent(filename) };
}

function catResults(page, info) {
  const matches = new Map();
  for (const [, path] of page.matchAll(/<a\s[^<>]{0,240}?\bhref=["'](\/?subs\/[^"'<>]{1,660}\.html)["']/gi)) {
    const file = catPath(path, '.html');
    const match = file && matchRelease(clean(file.stem), info);
    if (match) matches.set(file.stem, { ...file, ...match });
    if (matches.size >= 24) break;
  }
  return [...matches.values()].sort((a, b) => b.score - a.score).slice(0, 2);
}

function catTracks(page, file) {
  const tracks = [];
  for (const [, path, country] of page.matchAll(/<a\s[^<>]{0,420}?\bhref=["'](\/subs\/[^"'<>]{1,660}-(zh-CN|zh-TW)\.srt)["']/gi)) {
    const track = catPath(path, '-' + country + '.srt');
    if (track && file.stem === track.stem) {
      tracks.push({ ...file, url: track.url, type: 'srt', language: country === 'zh-CN' ? 'zh-Hans' : 'zh-Hant',
        label: 'SubtitleCat（可能机翻） ' + clean(file.stem) });
    }
    if (tracks.length === 2) break;
  }
  return tracks;
}

function publicTracks(data, info) {
  if (!Array.isArray(data?.data)) throw new Error('Invalid subtitle response');
  const tracks = new Map();
  for (const row of data.data.slice(0, 80)) {
    const release = clean(row?.release), type = row?.format;
    if (!release || !['srt', 'vtt', 'ass'].includes(type) || row.language?.code !== 'zh' ||
        !info.titles.has(subtitleTitleKey(clean(row.film_title))) || typeof row.id !== 'string' || !/^[a-z0-9]{8,64}$/.test(row.id) ||
        typeof row.download_url !== 'string' || !/^\/uploads\/[\p{L}\p{N}_. ()-]{1,240}\.(srt|vtt|ass)$/u.test(row.download_url) ||
        !row.download_url.endsWith('.' + type) || row.download_url.includes('..')) continue;
    const match = matchRelease(release, info);
    const previous = tracks.get(release);
    if (match && (!previous || type === 'srt')) tracks.set(release, {
      ...match, id: row.id, path: row.download_url, type, language: 'zh', label: 'Subtitles.website ' + release,
    });
  }
  return [...tracks.values()].sort((a, b) => b.score - a.score);
}

// Match explicit language labels only. Neither a Chinese title nor "bilingual"
// alone identifies the languages in the subtitle.
function hasChineseLabel(suffix, badges) {
  if (/(?:无|無|不含|没有|沒有)\s*(?:中[文字英]|简体|繁体|繁體)|(?:仅|僅|纯|純)(?:英|日|韩|韓)[语語文]/u.test(suffix)) return false;
  const chinese = /简体|簡體|繁[体體]|简繁|簡繁|[简簡繁][中英]|中文|中字|中[英日韓韩]|[英日韓韩]中|(?:^|[^\p{L}\d])(?:简|簡|繁|chinese|ch[st](?:eng)?|chi|zho|zh(?:[-_. ]?(?:hans|hant|cn|tw|hk))?)(?![\p{L}\d])/iu;
  if (badges.some(text => chinese.test(text))) return true;
  if (badges.some(text => /(?:英|日|韩|韓|法|德|俄)[语語文]|english|japanese|korean/i.test(text))) return false;
  return chinese.test(suffix);
}

function languageBadges(site, tail) {
  // SubHD places language spans immediately after the release. Zimuku uses
  // image alt text in the same table row. Stop before any subsequent result.
  const block = tail.split(/<a\b|<\/?tr\b/i, 1)[0];
  if (site === SUBHD) {
    const box = /^\s*(?:<\/div>\s*)?(?:<div\b[^>]{0,160}>\s*)?((?:<span\b[^>]{0,200}>[^<>]{1,40}<\/span>\s*){1,10})/i.exec(block)?.[1];
    return [...(box || '').matchAll(/<span\b[^>]*>([^<>]*)<\/span>/gi)].map(hit => hit[1].trim());
  }
  return [...block.matchAll(/<img\b[^<>]{0,320}?\balt=["']([^"'<>]{1,48})["']/gi)].map(hit => hit[1].trim());
}

// Only offer verified, fixed-origin detail links for sites with interactive
// downloads. Never submit verification forms, carry cookies or parse scripts.
function detailLinks(page, site, info) {
  const rows = new Map();
  for (const hit of page.matchAll(/<a\s[^<>]{0,360}?\bhref=["'](\/(?:a\/[a-zA-Z0-9]{4,16}|detail\/[1-9]\d{0,9}\.html))["'][^<>]{0,240}>([^<>]{1,300})<\/a>/gi)) {
    const [, path, text] = hit;
    if ((site === SUBHD) !== path.startsWith('/a/')) continue;
    const label = clean(text.trim().replaceAll('&amp;', '&').replaceAll('&#39;', "'"));
    const end = hit.index + hit[0].length;
    const match = matchRelease(label, info, languageBadges(site, page.slice(end, end + 1300)));
    if (match) rows.set(path, { score: match.score, sourceUrl: site + path, label: (site === SUBHD ? 'SubHD ' : '字幕库 ') + label });
    if (rows.size === 16) break;
  }
  return [...rows.values()].sort((a, b) => b.score - a.score).map(({ label, sourceUrl }) => ({ label, sourceUrl }));
}

export function createChineseSubtitleLookup({ request = requestQuarkSubtitle, now = Date.now } = {}) {
  const blocked = new Map();
  let active = 0;
  async function get(url, signal, kind = 'html') {
    const target = new URL(url);
    signal.throwIfAborted();
    if (blocked.get(target.origin) > now()) throw new Error('Subtitle source paused');
    const accept = kind === 'file' ? 'text/plain, text/vtt, application/x-subrip, application/octet-stream' : kind === 'json' ? 'application/json' : 'text/html';
    const response = await request(target.href, { headers: { accept }, timeout: 4500, followRedirects: false, signal });
    const abort = () => response.destroy();
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      if (response.finalUrl && response.finalUrl !== target.href) throw new Error('Unexpected subtitle location');
      if ([403, 429].includes(response.statusCode)) {
        const retry = Number(response.headers?.['retry-after']);
        const cooldown = target.origin === 'https://subtitles.website' && response.statusCode === 429 ? 86400 : 300;
        blocked.set(target.origin, now() + 1000 * (Number.isFinite(retry) && retry > 0 ? Math.min(retry, 86400) : cooldown));
      }
      if (response.statusCode !== 200) throw new Error('Subtitle request failed');
      if (kind === 'file') {
        if (/html|json|zip|rar|gzip|7z/i.test(response.headers?.['content-type'] || '')) throw new Error('Unexpected subtitle file');
        const bytes = await readBuffer(response, MAX_SUBTITLE);
        signal.throwIfAborted();
        return bytes;
      }
      const text = await readText(response, MAX_PAGE);
      signal.throwIfAborted();
      if (kind === 'json') return JSON.parse(text);
      if (/YunsuoAutoJump|<title>Just a moment|<title>[^<]{0,64}验证码/i.test(text)) {
        blocked.set(target.origin, now() + 300000);
        throw new Error('Subtitle verification required');
      }
      return text;
    } finally {
      signal.removeEventListener('abort', abort);
      response.destroy();
    }
  }

  async function download(track, signal) {
    let url = track.url;
    if (track.id) {
      const ticket = await get(API + '/api/search/download/' + track.id, signal, 'json');
      if (ticket?.download_url !== track.path) throw new Error('Mismatched subtitle ticket');
      url = API + track.path;
    }
    const content = decodeSubtitle(await get(url, signal, 'file'), track.type);
    const label = track.id ? 'Subtitles.website 中文字幕' : 'SubtitleCat（可能机翻）中文字幕';
    return { status: 'found', subtitle: { name: label + '.' + track.type, type: track.type, content },
      ...(!track.id ? { possibleMachineTranslation: true } : {}) };
  }

  function choice(track) {
    return { language: track.language, label: track.label, async load({ signal } = {}) {
      if (active >= 2) return { status: 'unavailable' };
      const timeout = AbortSignal.timeout(9000);
      active++;
      try { return await download(track, signal ? AbortSignal.any([signal, timeout]) : timeout); }
      catch { return { status: 'unavailable' }; }
      finally { active--; }
    } };
  }

  return async function lookup(info = {}, { signal, includeCandidates = false, preferCompatible = false } = {}) {
    const query = metadata(info);
    if (!query) return { status: 'noMetadata' };
    if (active >= 2 || signal?.aborted) return { status: 'unavailable' };
    const timeout = AbortSignal.timeout(12000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const search = AbortSignal.any([deadline, AbortSignal.timeout(7500)]);
    const params = new URLSearchParams({ ...(query.imdb ? { imdb: query.imdb } : { title: query.original }), language: 'zh' });
    const suffix = query.series ? 'S' + String(query.season).padStart(2, '0') + 'E' + String(query.episode).padStart(2, '0') : query.years[0];
    const keyword = new URLSearchParams({ search: query.original + ' ' + suffix });
    active++;
    try {
      const jobs = [
        get(API + '/api/search/subtitles?' + params, search, 'json').then(data => publicTracks(data, query)),
        get(CAT + '/index.php?' + keyword, search).then(async page => {
          const rows = await Promise.allSettled(catResults(page, query).map(async file => catTracks(await get(file.url, search), file)));
          if (rows.length && rows.every(r => r.status === 'rejected')) throw new Error('Subtitle pages unavailable');
          return rows.flatMap(r => r.value || []).sort((a, b) => b.score - a.score || a.language.localeCompare(b.language));
        }),
      ];
      if (includeCandidates) {
        jobs.push(get(SUBHD + '/search/' + encodeURIComponent(query.chinese), search).then(page => detailLinks(page, SUBHD, query)),
          get(ZIMUKU + '/search?' + new URLSearchParams({ q: query.chinese }), search).then(page => detailLinks(page, ZIMUKU, query)));
      }
      const rows = await Promise.allSettled(jobs);
      const links = rows.slice(2).flatMap(r => r.value || []).slice(0, 3);
      const tracks = rows.slice(0, 2).flatMap(r => r.value || []);
      let result, selected;
      let failed = rows.slice(0, 2).some(r => r.status === 'rejected');
      for (const row of rows.slice(0, 2)) {
        const [first, second] = row.value || [];
        if (!first) continue;
        if (first.score === second?.score && first.language === second.language && !(preferCompatible && first.compatible)) break;
        try { result = await download(first, deadline); selected = first; break; }
        catch { failed = true; }
      }
      if (signal?.aborted) return { status: 'unavailable' };
      const candidates = includeCandidates ? tracks.filter(track => track !== selected).slice(0, 4).map(choice) : [];
      return { ...(result || { status: links.length || candidates.length || tracks.length && !failed ? 'ambiguous' : failed ? 'unavailable' : 'missing' }),
        ...(includeCandidates && selected ? { selected: choice(selected) } : {}),
        ...(candidates.length ? { candidates } : {}), ...(links.length ? { links } : {}) };
    } finally { active--; }
  };
}
