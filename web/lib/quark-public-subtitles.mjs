import { readBuffer, readText, requestPublicSubtitle } from './network.mjs';
import { conflictingReleaseYear, decodeSubtitle, filenameEpisode, releaseOf, releaseRank, subtitleTitleKey } from './quark-online-subtitles.mjs';

const ID = /^tt\d{7,12}$/;
const YEAR = /^(?:18|19|20)\d{2}$/;
const SEARCH = 'https://v3-cinemeta.strem.io/catalog/movie/top/search=';
const INDEX = 'https://opensubtitles-v3.strem.io/subtitles/movie/';
const FILE = /^https:\/\/subs5\.strem\.io\/en\/download\/[a-zA-Z0-9_-]{1,256}\/[a-zA-Z0-9_-]{1,128}\/file\/\d{1,16}$/;
const text = value => typeof value === 'string' && value.length <= 300 &&
  !/[\u0000-\u001f\u007f<>\\/?&=]|(?:https?|file):|www\.|%[a-f0-9]{2}/i.test(value) ? value.trim() : '';
const json = async response => JSON.parse(await readText(response, 1024 * 1024));
const resolution = value => /(?:^|[._ -])(2160|1080|720|480)p\b/i.exec(value)?.[1];
const movieYears = info => new Set([info.year, ...(info.years || [])].filter(y => YEAR.test(y)).map(String));

function candidates(rows, info) {
  const files = new Map(), source = releaseOf(info.releaseName), size = resolution(info.releaseName);
  const years = movieYears(info), titles = new Set([subtitleTitleKey(info.catalogTitle)].filter(Boolean));
  for (const row of rows.slice(0, 300)) {
    if (!['zho', 'zht', 'zhc'].includes(row?.lang) || Number(row.season ?? 0) !== 0 || Number(row.episode ?? 0) !== 0 ||
        typeof row.url !== 'string' || !FILE.test(row.url) || !/^\d{1,16}$/.test(String(row.id))) continue;
    const file = text(row.subtitleFileName), release = text(row.movieReleaseName);
    if (!/\.srt$/i.test(file) || filenameEpisode(file) !== undefined || filenameEpisode(release) !== undefined) continue;
    const labels = [release, file];
    if (labels.some(value => /(?:^|[._ -])forced\b|仅译|仅外语|强制字幕/i.test(value))) continue;
    if (years.size && labels.some(value => conflictingReleaseYear(value, titles, years))) continue;
    const rank = releaseRank(source, labels);
    if (rank < 0) continue;
    const traditional = row.lang !== 'zho' || /hant|zh[-.]tw|cht|繁体/i.test(file);
    const simplified = !traditional && /hans|zh[-.]cn|chs|简体/i.test(file);
    const language = traditional ? 'zh-Hant' : simplified ? 'zh-Hans' : 'zh';
    const sameSize = !!size && labels.some(label => resolution(label) === size);
    const score = rank * 10 + (simplified ? 4 : traditional ? 0 : 2) + Number(sameSize) - Number(row.lang === 'zhc');
    const label = (row.lang === 'zhc' ? '粤语 · ' : '') + (release || file).slice(0, 160);
    if (!files.has(String(row.id))) files.set(String(row.id), { score, language, label, url: row.url });
  }
  return [...files.values()].sort((a, b) => b.score - a.score).slice(0, 5);
}

// A last resort for movies with public catalogue metadata. Resolve one exact
// title/year pair before searching by IMDb ID. Never submit a drive file name.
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
  async function resolve(info, signal) {
    if (typeof info.imdbId === 'string' && ID.test(info.imdbId)) return info.imdbId;
    const title = text(info.catalogTitle), years = movieYears(info);
    if (!title || title.length > 160 || !subtitleTitleKey(title) || !years.size) return;
    const data = await read(SEARCH + encodeURIComponent(title) + '.json', signal, json);
    if (!Array.isArray(data?.metas)) throw new Error('catalog');
    const ids = new Set();
    for (const item of data.metas.slice(0, 60)) {
      if (item?.type !== 'movie' || typeof item.id !== 'string' || !ID.test(item.id) || !years.has(String(item.releaseInfo)) ||
          subtitleTitleKey(item.name) !== subtitleTitleKey(title)) continue;
      ids.add(item.id);
    }
    if (ids.size === 1) return [...ids][0];
  }
  async function download(file, signal) {
    const content = await read(file.url, signal, async response => decodeSubtitle(await readBuffer(response, 2 * 1024 * 1024), 'srt'));
    signal.throwIfAborted();
    return { status: 'found', subtitle: { name: 'OpenSubtitles · ' + file.label.replace(/\.srt$/i, '') + '.srt', type: 'srt', content } };
  }
  const choice = ({ label, language, url }) => ({ label, language, load: async ({ signal } = {}) => {
    if (active >= 2) return { status: 'unavailable' };
    const limit = AbortSignal.timeout(6000);
    active++;
    try { return await download({ label, url }, signal ? AbortSignal.any([signal, limit]) : limit); }
    catch { return { status: 'unavailable' }; }
    finally { active--; }
  } });
  return async function lookup(info, { signal, includeCandidates = false } = {}) {
    if (!info || info.series || active >= 2 || signal?.aborted) return { status: 'unavailable' };
    const timeout = AbortSignal.timeout(10500);
    const guard = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const cacheKey = JSON.stringify([info.imdbId, info.catalogTitle, info.year, info.years, releaseOf(info.releaseName).key]);
    const cached = cache.get(cacheKey);
    const result = (found, files) => ({ ...found, ...(includeCandidates && files.length ? { candidates: files.map(choice) } : {}) });
    if (cached?.until > now()) return result(cached.found, cached.files);
    active++;
    try {
      const id = await resolve(info, guard);
      if (!id) return { status: 'missing' };
      const index = await read(INDEX + id + '.json', guard, json);
      if (!Array.isArray(index?.subtitles)) throw new Error('subtitles');
      const files = candidates(index.subtitles, info);
      if (!files.length) return { status: 'missing' };
      if (files[0].score === files[1]?.score) return result({ status: 'ambiguous' }, files.slice(0, 4));
      let found;
      try { found = await download(files[0], guard); }
      catch {
        if (signal?.aborted || !includeCandidates) return { status: 'unavailable' };
        return result({ status: 'ambiguous' }, files.slice(0, 4));
      }
      const others = files.slice(1);
      cache.delete(cacheKey);
      cache.set(cacheKey, { until: now() + 120000, found, files: others });
      while (cache.size > 4) cache.delete(cache.keys().next().value);
      return result(found, others);
    } catch { return { status: 'unavailable' }; }
    finally { active--; }
  };
}
