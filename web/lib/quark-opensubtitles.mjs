import { createHash } from 'node:crypto';
import { readBuffer, readText, requestQuarkSubtitle as networkRequest } from './network.mjs';
import { compatibleEdition, conflictingReleaseYear, decodeSubtitle, episodeForSeason, releaseOf, releaseRank, subtitleQueries, subtitleTitleKey } from './quark-online-subtitles.mjs';

const API = 'https://api.opensubtitles.com/api/v1';
const USER_AGENT = 'VipVideo v1.0';
const MAX_REPLY = 512 * 1024, MAX_SUBTITLE = 2 * 1024 * 1024;
const labels = new Map([['zh-cn', '简体中文'], ['zh-tw', '繁體中文'], ['zh-ca', '粵語中文'], ['ze', '双语中文']]);
const languages = [...labels.keys()].sort().join(',');
const positiveId = value => /^[0-9]{1,12}$/.test(String(value ?? '')) && Number(value) > 0 ? Number(value) : undefined;
const imdbId = value => /^tt\d{7,12}$/i.test(String(value ?? '')) ? positiveId(String(value).slice(2)) : undefined;
const titleText = value => typeof value === 'string' && value.length <= 300 && !/[\u0000-\u001f\u007f\\/]|https?:|(?:cookie|token|pwd|stoken|fid)=/iu.test(value) ? value.normalize('NFKC').trim() : '';
const trackYear = value => /^(?:18|19|20)\d{2}$/.test(String(value ?? '')) ? String(value) : '';
const coordinate = (value, max) => positiveId(value) <= max ? Number(value) : undefined;

function subtitleLink(value) {
  if (typeof value !== 'string' || value.length > 4096) return '';
  try {
    const url = new URL(value);
    const path = /^\/download\/[a-f0-9]{64,3072}\/subfile\/([^/]{1,768})$/iu.exec(url.pathname);
    if (url.origin !== 'https://www.opensubtitles.com' || url.username || url.password || url.search || url.hash || !path) return '';
    const filename = decodeURIComponent(path[1]);
    return /^(?!\.{1,2}$)[^/\\\u0000-\u001f\u007f]+\.srt$/iu.test(filename) ? url.href : '';
  } catch { return ''; }
}

function selectSubtitle(data, info, field) {
  if (!Array.isArray(data?.data)) throw new Error('Invalid OpenSubtitles response');
  const candidates = new Map(), expectedIds = Object.keys(info.ids);
  for (const row of data.data.slice(0, 120)) {
    const track = row?.attributes, feature = track?.feature_details;
    const language = String(track?.language ?? '').toLowerCase();
    if (!feature || !labels.has(language) || track.foreign_parts_only === true
      || Number(track.nb_cd) > 1 || !Array.isArray(track.files) || track.files.length !== 1) continue;
    const type = String(feature.feature_type ?? '').toLowerCase();
    if (type !== (info.series ? 'episode' : 'movie')) continue;
    const ids = { imdb_id: positiveId(info.series ? feature.parent_imdb_id : feature.imdb_id), tmdb_id: positiveId(info.series ? feature.parent_tmdb_id : feature.tmdb_id) };
    if (expectedIds.some(key => ids[key] && ids[key] !== info.ids[key])) continue;
    const identityMatches = field ? ids[field] === info.ids[field]
      : expectedIds.length ? expectedIds.some(key => ids[key] === info.ids[key])
        : info.years.includes(trackYear(feature.year)) && [feature.title, feature.movie_name].some(value => info.titleKeys.has(subtitleTitleKey(value)));
    if (!identityMatches) continue;
    const file = track.files[0], id = positiveId(file?.file_id);
    if (!id || Number(file.cd_number) > 1) continue;
    const releaseLabels = [titleText(track.release), titleText(file.file_name)];
    if (info.series) {
      if (coordinate(feature.season_number, 99) !== info.season || coordinate(feature.episode_number, 999) !== info.episode) continue;
      const positions = releaseLabels.map(label => episodeForSeason(label, info.season));
      if (positions.some(position => position === null || position && (position.season !== info.season || position.episode !== info.episode))) continue;
    } else {
      const years = new Set([...info.years, trackYear(feature.year)].filter(Boolean));
      const titles = new Set([...info.titleKeys, subtitleTitleKey(feature.title), subtitleTitleKey(feature.movie_name)].filter(Boolean));
      if (releaseLabels.some(label => episodeForSeason(label) !== undefined || years.size && conflictingReleaseYear(label, titles, years))) continue;
    }
    const rank = releaseRank(info.release, releaseLabels);
    if (rank < 0) continue;
    const prior = candidates.get(id);
    if (!prior || prior.rank < rank) candidates.set(id, { id, rank, language, label: releaseLabels.find(Boolean) || labels.get(language),
      compatible: compatibleEdition(info.release, releaseLabels) });
  }
  const priority = [...labels.keys()];
  const sorted = [...candidates.values()].sort((a, b) => b.rank - a.rank || priority.indexOf(a.language) - priority.indexOf(b.language));
  const [first, second] = sorted;
  if (!first) return { status: data.data.length ? 'ambiguous' : 'missing' };
  const tied = second?.rank === first.rank && second.language === first.language;
  if (tied && !(info.preferCompatible && first.compatible) || Number(data.total_pages) > 1 && first.rank < 8) {
    return { status: 'ambiguous', choices: sorted.slice(0, 4) };
  }
  return { status: 'candidate', ...first, choices: info.preferCompatible ? sorted.slice(1, 5) : [] };
}

export function createOpenSubtitlesLookup({ request = networkRequest, now = Date.now } = {}) {
  const cache = new Map();
  let active = false, blockedUntil = 0, quotaUntil = 0;
  const authHeaders = key => ({ 'api-key': key, 'user-agent': USER_AGENT, accept: 'application/json' });
  const json = response => readText(response, MAX_REPLY).then(JSON.parse);

  async function get(url, options, signal, read) {
    signal.throwIfAborted();
    const response = await request(url, { ...options, signal, timeout: 4500, followRedirects: false });
    response.on('error', () => {});
    const abort = () => response.destroy(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      if (response.finalUrl && response.finalUrl !== url) throw new Error('Unexpected OpenSubtitles location');
      if (response.statusCode === 429) {
        const at = now(), header = String(response.headers?.['retry-after'] ?? '').trim();
        const wait = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - at;
        blockedUntil = at + (Number.isFinite(wait) ? Math.max(1000, wait) : 60000);
      }
      if (response.statusCode === 404) return null;
      if (response.statusCode !== 200) throw new Error('OpenSubtitles request failed');
      return await read(response);
    } finally {
      signal.removeEventListener('abort', abort);
      response.destroy();
    }
  }

  async function download(file, headers, signal) {
    const ticket = await get(`${API}/download`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ file_id: file.id, sub_format: 'srt' }) }, signal, json);
    if (ticket?.remaining === 0) {
      const reset = Date.parse(ticket.reset_time_utc);
      quotaUntil = Number.isFinite(reset) && reset > now() ? reset : now() + 60 * 60 * 1000;
    }
    const link = subtitleLink(ticket?.link);
    if (!link) return { status: 'unavailable' };
    const content = await get(link, { headers: { 'user-agent': USER_AGENT, accept: 'text/plain, application/octet-stream' } }, signal, async response => {
      if (/(?:text\/html|application\/(?:json|zip|gzip))/i.test(response.headers?.['content-type'] || '')) throw new Error('Unexpected OpenSubtitles content type');
      return decodeSubtitle(await readBuffer(response, MAX_SUBTITLE), 'srt');
    });
    return content ? { status: 'found', subtitle: { name: `OpenSubtitles ${labels.get(file.language)}.srt`, type: 'srt', content } } : { status: 'unavailable' };
  }

  function candidate(file) {
    const language = file.language === 'zh-cn' ? 'zh-Hans' : file.language === 'zh-tw' ? 'zh-Hant' : 'zh';
    return { label: file.label, language, async load({ apiKey, signal } = {}) {
      if (typeof apiKey !== 'string' || !/^[A-Za-z0-9._~-]{1,256}$/.test(apiKey) || signal?.aborted || active || blockedUntil > now() || quotaUntil > now()) return { status: 'unavailable' };
      const timeout = AbortSignal.timeout(9000);
      active = true;
      try { return await download(file, authHeaders(apiKey), signal ? AbortSignal.any([signal, timeout]) : timeout); }
      catch { return { status: 'unavailable' }; }
      finally { active = false; }
    } };
  }

  return async function lookup(info = {}, { apiKey, signal, includeCandidates = false, preferCompatible = false, refresh = false } = {}) {
    const key = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!/^[A-Za-z0-9._~-]{1,256}$/.test(key)) return { status: 'unconfigured' };
    if (signal?.aborted) return { status: 'unavailable' };
    const series = info.series === true, type = series ? 'episode' : 'movie';
    const season = coordinate(info.season, 99), episode = coordinate(info.episode, 999);
    const releaseName = titleText(info.releaseName), position = series ? episodeForSeason(releaseName, season) : undefined;
    if (series && (!season || !episode || position === null || position && (position.season !== season || position.episode !== episode))) return { status: 'ambiguous' };
    const titles = [...new Map([info.title, ...(Array.isArray(info.aliases) ? info.aliases.slice(0, 6) : [])]
      .map(titleText).filter(value => value.length >= 2 && subtitleTitleKey(value)).map(value => [subtitleTitleKey(value), value])).values()];
    const years = [...new Set([info.year, ...(Array.isArray(info.years) ? info.years.slice(0, 2) : [])].map(trackYear).filter(Boolean))];
    const tmdb = positiveId(info.tmdbId), imdb = imdbId(info.imdbId);
    const ids = { ...(imdb ? { imdb_id: imdb } : {}), ...(tmdb ? { tmdb_id: tmdb } : {}) };
    // The subtitle API reports the episode's year rather than the parent series premiere year.
    if (!imdb && !tmdb && (series || !titles.length || !years.length)) return { status: 'ambiguous' };
    const release = releaseOf(releaseName);
    const cacheKey = JSON.stringify([createHash('sha256').update(key).digest('hex'), ids, titles, years, type, season, episode, release.key, includeCandidates, preferCompatible]);
    const cached = cache.get(cacheKey);
    // Keep only file IDs and labels in the cache. Choices request fresh signed
    // URLs, while replaying the automatic result doesn't spend another credit.
    const deliver = ({ result, choices }) => ({ ...structuredClone(result),
      ...(includeCandidates && choices?.length ? { candidates: choices.map(candidate) } : {}) });
    if (cached?.until > now() && (!refresh || cached.result.status === 'found')) return deliver(cached);
    if (active || blockedUntil > now() || quotaUntil > now()) return { status: 'unavailable' };

    const requests = Object.entries(ids).map(([field, id]) => ({ field, params: { [series ? 'parent_' + field : field]: id } }));
    if (!series && years.length) for (const title of subtitleQueries(titles)) requests.push({ params: { query: title.toLowerCase(), ...(years.length === 1 ? { year: years[0] } : {}) } });
    const timeout = AbortSignal.timeout(9000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const action = { ids, years, titleKeys: new Set(titles.map(subtitleTitleKey)), series, season, episode, release, preferCompatible };
    const headers = authHeaders(key);
    const search = (params, page) => {
      const query = new URLSearchParams({ ...params, foreign_parts_only: 'exclude', languages, type,
        ...(series ? { season_number: season, episode_number: episode } : {}), ...(page ? { page } : {}) });
      query.sort();
      return get(`${API}/subtitles?${query}`, { headers }, requestSignal, json);
    };
    let result = { status: 'missing' }, choices;
    let followedPage = false;
    active = true;
    try {
      for (const { field, params } of requests) {
        const data = await search(params);
        if (data === null) continue;
        let choice = selectSubtitle(data, action, field);
        if (!followedPage && Number(data.total_pages) > 1 && choice.status !== 'candidate') {
          followedPage = true;
          const next = await search(params, 2);
          if (Array.isArray(next?.data)) choice = selectSubtitle({ total_pages: Number(data.total_pages) - 1, data: [...data.data, ...next.data] }, action, field);
        }
        if (choice.status === 'ambiguous') {
          result = { status: 'ambiguous' };
          if (choice.choices?.length) choices ??= choice.choices;
        }
        if (choice.status !== 'candidate') continue;
        result = await download(choice, headers, requestSignal);
        choices = choice.choices;
        break;
      }
      requestSignal.throwIfAborted();
      if (result.status === 'ambiguous' && choices?.length && includeCandidates) return deliver({ result, choices });
      cache.delete(cacheKey);
      cache.set(cacheKey, { result, choices, until: now() + (result.status === 'found' ? 600000 : 120000) });
      while (cache.size > 8) cache.delete(cache.keys().next().value);
      return deliver({ result, choices });
    } catch { return { status: 'unavailable' }; }
    finally { active = false; }
  };
}
