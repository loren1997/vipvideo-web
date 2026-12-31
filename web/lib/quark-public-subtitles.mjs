import { readBuffer, readText, requestPublicSubtitle } from './network.mjs';
import { compatibleEdition, conflictingReleaseYear, decodeSubtitle, episodeForSeason, releaseOf, releaseRank, subtitleQueries, subtitleTitleKey } from './quark-online-subtitles.mjs';

const ID = /^tt\d{7,12}$/;
const YEAR = /^(?:18|19|20)\d{2}$/;
const SEARCH = 'https://v3-cinemeta.strem.io/catalog/';
const INDEX = 'https://opensubtitles-v3.strem.io/subtitles/';
const FILE = /^https:\/\/subs5\.strem\.io\/en\/download\/[a-zA-Z0-9_-]{1,256}\/[a-zA-Z0-9_-]{1,128}\/file\/\d{1,16}$/;
const text = value => typeof value === 'string' && value.length <= 300 &&
  !/[\u0000-\u001f\u007f<>\\/?&=]|(?:https?|file):|www\.|%[a-f0-9]{2}/i.test(value) ? value.trim() : '';
const json = async response => JSON.parse(await readText(response, 1024 * 1024));
const resolution = value => /(?:^|[._ -])(2160|1080|720|480)p\b/i.exec(value)?.[1];
const catalogYears = info => new Set([info.year, ...(!info.series && Array.isArray(info.years) ? info.years.slice(0, 4) : [])].filter(y => YEAR.test(y)).map(String));
const safeLabel = value => text(typeof value === 'string' ? value.replace(/\b(chs|cht|eng|en)&(eng|en|chs|cht)\b/gi, '$1+$2') : '');
const languageCodes = new Set(['zho', 'zht', 'zhc']);

function candidates(rows, info, titles) {
  const files = new Map(), source = releaseOf(info.releaseName), size = resolution(info.releaseName);
  const years = catalogYears(info), keys = new Set(titles.map(subtitleTitleKey));
  // The byte-limited response mixes all languages. Chinese tracks for popular
  // titles often appear after several hundred unrelated entries.
  for (const row of rows) {
    if (!languageCodes.has(row?.lang) || Number(row.season ?? 0) !== info.season || Number(row.episode ?? 0) !== info.episode ||
        typeof row.url !== 'string' || !FILE.test(row.url) || !/^\d{1,16}$/.test(String(row.id))) continue;
    const file = safeLabel(row.subtitleFileName), release = safeLabel(row.movieReleaseName);
    const type = /\.(srt|vtt|ass|ssa)$/i.exec(file)?.[1].toLowerCase();
    if (!type) continue;
    const labels = [release, file];
    const positions = labels.map(value => episodeForSeason(value, info.season));
    if (positions.some(p => p === null || p && (p.season !== info.season || p.episode !== info.episode))) continue;
    if (labels.some(value => /(?:^|[._ -])forced\b|仅译|仅外语|强制字幕/i.test(value))) continue;
    if (!info.series && years.size && labels.some(value => conflictingReleaseYear(value, keys, years))) continue;
    const rank = releaseRank(source, labels);
    if (rank < 0) continue;
    const traditional = row.lang !== 'zho' || /hant|zh[-.]tw|cht|繁体|繁體|繁中/i.test(file);
    const simplified = !traditional && /hans|zh[-.]cn|chs|简体|简中/i.test(file);
    const language = traditional ? 'zh-Hant' : simplified ? 'zh-Hans' : 'zh';
    const sameSize = !!size && labels.some(label => resolution(label) === size);
    const score = rank * 10 + (simplified ? 4 : traditional ? 0 : 2) + Number(sameSize) - Number(row.lang === 'zhc');
    const label = (row.lang === 'zhc' ? '粤语 · ' : '') + (release || file).slice(0, 160);
    if (!files.has(String(row.id))) files.set(String(row.id), { score, language, label, url: row.url,
      compatible: compatibleEdition(source, labels), type: type === 'ssa' ? 'ass' : type, encoding: text(row.SubEncoding) });
  }
  return [...files.values()].sort((a, b) => b.score - a.score).slice(0, 5);
}

// Only send catalogue titles or IMDb IDs. Never submit drive filenames.
export function createPublicSubtitleLookup({ request = requestPublicSubtitle, now = Date.now } = {}) {
  const cooldown = new Map(), cache = new Map();
  let active = 0;
  async function read(url, signal, parse) {
    signal.throwIfAborted();
    const host = new URL(url).hostname;
    if (cooldown.get(host) > now()) throw new Error('cooldown');
    const response = await request(url, { timeout: 4500, signal });
    const abort = () => response.destroy();
    response.on('error', () => {});
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      if (response.statusCode === 429) {
        const seconds = Math.min(3600, Math.max(60, Number(response.headers?.['retry-after']) || 60));
        cooldown.set(host, now() + seconds * 1000);
      }
      if (response.statusCode !== 200 || response.finalUrl && response.finalUrl !== url) throw new Error('upstream');
      return await parse(response);
    } finally { signal.removeEventListener('abort', abort); response.destroy(); }
  }
  async function resolve(info, type, titles, signal) {
    if (typeof info.imdbId === 'string' && ID.test(info.imdbId)) return info.imdbId;
    const years = catalogYears(info);
    if (!years.size) return;
    for (const title of subtitleQueries(titles)) {
      const data = await read(SEARCH + type + '/top/search=' + encodeURIComponent(title) + '.json', signal, json);
      if (!Array.isArray(data?.metas)) throw new Error('catalog');
      const ids = new Set();
      for (const item of data.metas.slice(0, 60)) {
        const year = info.series ? /^(\d{4})(?:\s*[-–—]\s*(?:\d{4})?)?$/.exec(item?.releaseInfo)?.[1] : String(item?.releaseInfo);
        if (item?.type !== type || typeof item.id !== 'string' || !ID.test(item.id) || !years.has(year) ||
            subtitleTitleKey(item.name) !== subtitleTitleKey(title)) continue;
        ids.add(item.id);
      }
      if (ids.size) return ids.size === 1 ? [...ids][0] : undefined;
    }
  }
  async function download(file, signal) {
    const content = await read(file.url, signal, async response => decodeSubtitle(await readBuffer(response, 2 * 1024 * 1024), file.type, file.encoding));
    signal.throwIfAborted();
    const name = 'OpenSubtitles · ' + file.label.replace(/\.(srt|ass|ssa|vtt)$/i, '') + '.' + file.type;
    return { status: 'found', subtitle: { name, type: file.type, content } };
  }
  const choice = file => ({ label: file.label, language: file.language, load: async ({ signal } = {}) => {
    if (active >= 2) return { status: 'unavailable' };
    const limit = AbortSignal.timeout(6000);
    active++;
    try { return await download(file, signal ? AbortSignal.any([signal, limit]) : limit); }
    catch { return { status: 'unavailable' }; }
    finally { active--; }
  } });
  const titleList = info => [...new Set([info.catalogTitle, ...(Array.isArray(info.catalogAliases) ? info.catalogAliases.slice(0, 6) : [])]
    .map(text).filter(name => name.length <= 160 && subtitleTitleKey(name)))];
  async function lookup(info, { signal, includeCandidates = false, preferCompatible = false, refresh = false } = {}) {
    if (!info || active >= 2 || signal?.aborted) return { status: 'unavailable' };
    const type = info.series ? 'series' : 'movie';
    const season = info.series ? Number(info.season) : 0, episode = info.series ? Number(info.episode) : 0;
    if (info.series && (!Number.isInteger(season) || season < 1 || season > 99 || !Number.isInteger(episode) || episode < 1 || episode > 999)) return { status: 'ambiguous' };
    const position = episodeForSeason(info.releaseName, season);
    if (position === null || position && (position.season !== season || position.episode !== episode)) return { status: 'ambiguous' };
    const titles = titleList(info);
    const timeout = AbortSignal.timeout(10500);
    const guard = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const cacheKey = JSON.stringify([info.imdbId, type, season, episode, titles, info.year, info.years, releaseOf(info.releaseName).key, preferCompatible]);
    const cached = cache.get(cacheKey);
    const result = (found, files) => ({ ...found, ...(includeCandidates && files.length ? { candidates: files.map(choice) } : {}) });
    if (cached?.until > now() && (!refresh || cached.found.status === 'found')) return result(cached.found, cached.files);
    active++;
    try {
      const id = await resolve(info, type, titles, guard);
      if (!id) return { status: 'missing' };
      const index = await read(INDEX + type + '/' + id + (info.series ? ':' + season + ':' + episode : '') + '.json', guard, json);
      if (!Array.isArray(index?.subtitles)) throw new Error('subtitles');
      const files = candidates(index.subtitles, { ...info, season, episode }, titles);
      if (!files.length) return { status: 'missing' };
      if (files[0].score === files[1]?.score && !(preferCompatible && files[0].compatible)) return result({ status: 'ambiguous' }, files.slice(0, 4));
      let found, chosen;
      for (const file of files.slice(0, 2)) {
        if (file !== files[0] && !(preferCompatible && file.compatible)) break;
        try { found = await download(file, guard); chosen = file; break; }
        catch { if (guard.aborted || cooldown.get(new URL(file.url).hostname) > now()) break; }
      }
      if (!found) {
        if (signal?.aborted || !includeCandidates) return { status: 'unavailable' };
        return result({ status: 'ambiguous' }, files.slice(0, 4));
      }
      const others = files.filter(file => file !== chosen);
      cache.delete(cacheKey);
      cache.set(cacheKey, { until: now() + 120000, found, files: others });
      while (cache.size > 4) cache.delete(cache.keys().next().value);
      return result(found, others);
    } catch { return { status: 'unavailable' }; }
    finally { active--; }
  }
  // A second Stremio service can reuse the same strict catalogue identity check.
  lookup.resolveId = (info, signal) => resolve(info, info.series ? 'series' : 'movie', titleList(info), signal);
  return lookup;
}
