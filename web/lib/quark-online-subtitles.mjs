import { createHash } from 'node:crypto';
import { requestQuarkSubtitle as networkRequest, readBuffer, readText } from './network.mjs';

const SEARCH = 'https://api.subdl.com/api/v2/subtitles/search';
const DOWNLOAD = 'https://dl.subdl.com';
const MAX_SUBTITLE = 2 * 1024 * 1024;
const MAX_SEARCH = 512 * 1024;
const LANGUAGES = 'zh-hans,zh-hant';
const TYPES = new Set(['srt', 'vtt', 'ass']);
const clean = value => typeof value === 'string' && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim().slice(0, 300) : '';
export const subtitleTitleKey = value => clean(value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
// Preserve the two-query budget. If a translation isn't available, try the
// spelling commonly used in Chinese filenames (我，许可 → 我许可).
export function subtitleQueries(names) {
  const [first, second] = names;
  if (!first || second) return names.slice(0, 2);
  const compact = first.replace(/(?<=\p{Script=Han})\s*[,，、:：·]\s*(?=\p{Script=Han})/gu, '');
  return compact === first ? [first] : [first, compact];
}
const imdbId = value => /^tt[0-9]{7,12}$/i.test(String(value ?? '')) ? String(value).toLowerCase() : '';
const tmdbId = value => /^[1-9][0-9]{0,11}$/.test(String(value ?? '')) ? String(value) : '';
const coordinate = (value, max) => /^\d{1,3}$/.test(String(value ?? '')) && Number(value) >= 1 && Number(value) <= max ? Number(value) : undefined;
const languageOf = value => /^(?:zh-hans|zh-cn|chs)$/i.test(String(value ?? '')) ? 'zh-hans'
  : /^(?:zh-hant|zh-tw|cht)$/i.test(String(value ?? '')) ? 'zh-hant' : '';
const subtitleType = value => clean(value).replace(/^\./, '').toLowerCase();
const filmYear = value => /^(?:18|19|20)\d{2}$/.test(String(value ?? '')) ? String(value) : '';

export function filenameEpisode(value) {
  const name = clean(value).normalize('NFKC');
  if (/(?:s\d{1,2}[ ._-]*e\d{1,3}e\d|(?:s\d{1,2}[ ._-]*e\d{1,3}|\d{1,2}x\d{1,3})[ ._]*[-~–—][ ._]*(?:e|s\d{1,2}e)?\d{1,3}(?![a-z0-9]))/i.test(name)) return null;
  const hits = [...name.matchAll(/(?:^|[^a-z0-9])(?:s(\d{1,2})[ ._-]*e(\d{1,3})|(\d{1,2})x(\d{1,3}))(?![a-z0-9])|第\s*(\d{1,2})\s*季[ ._-]*第?\s*(\d{1,3})\s*[集话]/gi)];
  const pairs = hits.map(match => ({ season: Number(match[1] || match[3] || match[5]), episode: Number(match[2] || match[4] || match[6]) }));
  const first = pairs[0];
  return pairs.some(row => !row.season || !row.episode || row.season !== first.season || row.episode !== first.episode) ? null : first;
}

// A single-season pack often contains just EP03.ass or 第03集.srt. Never
// infer a season from the requested episode alone.
export function episodeForSeason(value, season) {
  const pair = filenameEpisode(value);
  if (pair !== undefined) return pair;
  const name = clean(value).normalize('NFKC');
  if (/(?:\bep?\d+|第\s*\d+)[ ._]*[-~–—][ ._]*\d{1,3}(?!\d)/i.test(name)) return null;
  const hits = [...name.matchAll(/(?:^|[^a-z0-9])ep?[ ._-]*(\d{1,3})(?![a-z0-9])|第\s*(\d{1,3})\s*[集话]/gi)];
  if (!hits.length) return;
  if (hits.length !== 1) return null;
  const episode = Number(hits[0][1] || hits[0][2]);
  return episode && season ? { season, episode } : null;
}

function episodeMatches(file, subtitle, expected) {
  const pack = subtitle.full_season === true || subtitle.full_season === 1 || subtitle.full_season === '1' || Number(subtitle.episode_end) > Number(subtitle.episode_from);
  const season = coordinate(file.season, 99) ?? coordinate(subtitle.season, 99);
  const labels = [file.name, file.release_name, ...(pack ? [] : [subtitle.release_name])].map(value => episodeForSeason(value, season));
  if (labels.includes(null)) return false;
  const seasons = [coordinate(file.season, 99), coordinate(subtitle.season, 99), ...labels.map(row => row?.season)].filter(value => value !== undefined);
  const episodes = [coordinate(file.episode, 999), ...(pack ? [] : [coordinate(subtitle.episode, 999)]), ...labels.map(row => row?.episode)].filter(value => value !== undefined);
  return seasons.length > 0 && episodes.length > 0 && seasons.every(value => value === expected.season) && episodes.every(value => value === expected.episode);
}

export function releaseOf(value) {
  const stem = clean(value).normalize('NFKC').toLowerCase().replace(/\.(?:mkv|mp4|mov|avi|ts|srt|vtt|ass)$/i, '')
    .replace(/(?:[ ._\-]+(?:zh[ ._-]?(?:hans|hant|cn|tw)|chs|cht|simplified|traditional|简体|繁体))+$/i, '').replace(/_/g, ' ');
  const cut = /\bdirector['’]?s?[ ._-]*cut\b|导演剪辑|導演剪輯/i.test(stem) ? 'director'
    : /\b(?:extended|uncut|unrated)(?:[ ._-]+(?:cut|edition))?\b|加长版|加長版|未删减|未刪減/i.test(stem) ? 'extended'
      : /\btheatrical(?:[ ._-]+(?:cut|edition))?\b|剧场版|劇場版|院线版|院線版/i.test(stem) ? 'theatrical' : '';
  const source = /\b(?:blu[ ._-]?ray|bdrip|brrip|bdisc|remux)\b/i.test(stem) ? 'bluray'
    : /\bweb(?:[ ._-]?(?:dl|rip))?\b/i.test(stem) ? 'web'
      : /\b(?:hdtv|dvdrip|dvd|cam|telesync)\b/i.exec(stem)?.[0].replace('dvdrip', 'dvd') || '';
  const platform = source === 'web' && (/(?:^|[ .-])(?:amzn|amazon)(?=$|[ .-])/i.test(stem) ? 'amazon'
    : /(?:^|[ .-])(?:itunes|it|ma|movies[ .-]anywhere)(?=$|[ .-])/i.test(stem) ? 'apple-ma'
      : /(?:^|[ .-])(?:nf|netflix)(?=$|[ .-])/i.test(stem) ? 'netflix' : '');
  return { key: subtitleTitleKey(stem), cut, source, platform };
}

export function releaseRank(selected, labels) {
  const editions = labels.map(releaseOf);
  if (editions.some(row => selected.cut && row.cut && row.cut !== selected.cut || selected.source && row.source && row.source !== selected.source || selected.platform && row.platform && row.platform !== selected.platform)) return -1;
  if (editions.some(row => row.key && row.key === selected.key)) return 8;
  return Math.max(0, ...editions.map(row => Number(!!selected.cut && row.cut === selected.cut) * 3 + Number(!!selected.source && row.source === selected.source) * 2 + Number(!!selected.platform && row.platform === selected.platform) * 2));
}

// Only break ties after verifying the title/year or ID and episode. A common
// resolution or language alone doesn't establish the same source or cut.
export function compatibleEdition(selected, labels) {
  const editions = labels.map(releaseOf);
  return Boolean(selected.source) && editions.every(row => !row.cut || row.cut === selected.cut) &&
    editions.some(row => row.source === selected.source && (!selected.platform || row.platform === selected.platform) &&
      (!selected.cut || row.cut === selected.cut));
}

function downloadUrl(file, subtitle) {
  try {
    const target = new URL(file.url, DOWNLOAD);
    const parts = /^\/subtitle\/([A-Za-z0-9_-]{1,128})\/([A-Za-z0-9_-]{1,128})$/.exec(target.pathname);
    if (!parts || target.origin !== DOWNLOAD || (file.url !== target.pathname && file.url !== target.href) ||
        target.username || target.password || target.search || target.hash ||
        subtitle.n_id && String(subtitle.n_id) !== parts[1] || file.file_n_id && String(file.file_n_id) !== parts[2]) return '';
    return target.href;
  } catch { return ''; }
}

// Inspect spoken lines, not Han characters in names, style declarations or credits.
// A bilingual cue may have the translation on a separate line.
export function hasChineseDialogue(content, type) {
  let dialogues = 0, chinese = 0, fields = 0, events = false, reading = false, matched = false;
  const finish = () => {
    if (reading) { dialogues++; if (matched) chinese++; }
    reading = false; matched = false;
  };
  const checkLine = line => {
    const clean = line.replace(/<[^<>\n]*>|\{[^{}\n]*\}/g, '');
    if (!/[\p{L}]/u.test(clean)) return;
    reading = true;
    if (/\p{Script=Han}/u.test(clean) && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(clean)) matched = true;
  };
  let timed = false;
  for (const line of content.split(/\r\n?|\n/)) {
    if (type === 'ass') {
      if (line.startsWith('[')) { events = /^\[Events\]\s*$/i.test(line); fields = 0; }
      if (!events) continue;
      if (/^Format:/i.test(line)) fields = /,\s*Text\s*$/i.test(line) ? line.split(',').length : 0;
      if (!/^Dialogue:/i.test(line) || !fields) continue;
      const body = line.split(',').slice(fields - 1).join(',');
      for (const part of body.split(/\\[nN]/)) checkLine(part);
      finish();
    } else if (/^\s*\d{1,2}:\d{2}(?::\d{2})?[,.]\d{3}\s+-->/.test(line)) {
      finish(); timed = true;
    } else if (!line.trim()) {
      finish(); timed = false;
    } else if (timed) checkLine(line);
  }
  finish();
  return chinese > 0 && chinese * 4 >= dialogues && (dialogues < 3 || chinese > 1);
}

export function decodeSubtitle(bytes, type, encoding = '') {
  const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : '';
  let content;
  try { content = new TextDecoder(bom || 'utf-8', { fatal: true }).decode(bytes); }
  catch (error) {
    if (bom) throw error;
    content = new TextDecoder(/^big-?5$/i.test(encoding) ? 'big5' : 'gb18030', { fatal: true }).decode(bytes);
  }
  if (Buffer.byteLength(content) > MAX_SUBTITLE || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]|<(?:!doctype|html|head|body|script)\b/i.test(content)) throw new Error('Invalid subtitle text');
  const timed = /^\s*\d{1,2}:\d{2}(?::\d{2})?[,.]\d{3}[ \t]*-->[ \t]*\d{1,2}:\d{2}(?::\d{2})?[,.]\d{3}/m.test(content);
  const valid = type === 'ass' ? /^\[Events\][ \t]*\r?$/mi.test(content) && /^Dialogue:[^\r\n]*\d{1,2}:\d{2}:\d{2}\.\d{2}/mi.test(content)
    : timed && (type === 'srt' || /^WEBVTT(?:[ \t]|\r?\n)/.test(content));
  if (!valid || !hasChineseDialogue(content, type)) throw new Error('Invalid Chinese subtitle format');
  return content;
}

// A pack for a remake can contain files for an older film of the same name.
// Only treat a year as evidence when it follows a complete known movie title.
export function conflictingReleaseYear(label, titles, years) {
  const value = clean(label).normalize('NFKC');
  for (const match of value.matchAll(/[ ._(\[-]((?:18|19|20)\d{2})(?=$|[ ._)\]-])/g)) {
    if (titles.has(subtitleTitleKey(value.slice(0, match.index)))) return !years.has(match[1]);
  }
  return false;
}

function selectCandidate(data, match, lookup) {
  if (!Array.isArray(data?.results) || !Array.isArray(data?.subtitles)) throw new Error('Invalid subtitle search response');
  if (!data.results.length) return { status: 'missing' };
  // SubDL associates the top-level subtitle rows with the first title in the response.
  const matches = data.results.filter(match);
  if (matches.length !== 1 || matches[0] !== data.results[0]) return { status: 'ambiguous', alternate: matches.length === 1 ? matches[0] : undefined };
  const years = new Set([...lookup.years, filmYear(matches[0].year)].filter(Boolean));
  const titles = new Set([...lookup.titleKeys, subtitleTitleKey(matches[0].name), subtitleTitleKey(matches[0].original_name)].filter(Boolean));
  const candidates = new Map();
  for (const subtitle of data.subtitles) {
    for (const file of Array.isArray(subtitle?.unpack_files) ? subtitle.unpack_files : []) {
      if (!file || lookup.series && !episodeMatches(file, subtitle, lookup)) continue;
      const language = languageOf(file.language ?? subtitle.language);
      const extension = subtitleType(/\.[a-z0-9]+$/i.exec(clean(file.name))?.[0]);
      const type = subtitleType(file.format) || extension;
      if (!language || !TYPES.has(type) || extension && extension !== type ||
          file.size !== undefined && (!Number.isSafeInteger(Number(file.size)) || Number(file.size) < 1 || Number(file.size) > MAX_SUBTITLE)) continue;
      const url = downloadUrl(file, subtitle);
      if (!url) continue;
      const labels = [file.name, file.release_name, subtitle.release_name];
      if (!lookup.series && labels.some(label => episodeForSeason(label) !== undefined)) continue;
      if (!lookup.series && years.size && labels.some(label => conflictingReleaseYear(label, titles, years))) continue;
      const rank = releaseRank(lookup.release, labels);
      if (rank >= 0) candidates.set(url, { url, type, language, rank, compatible: compatibleEdition(lookup.release, labels),
        label: clean(file.release_name) || clean(subtitle.release_name) || clean(file.name) });
    }
  }
  const sorted = [...candidates.values()].sort((a, b) => b.rank - a.rank || a.language.localeCompare(b.language));
  const [first, second] = sorted;
  if (!first) return { status: data.subtitles.length ? 'ambiguous' : 'missing', matched: true };
  if (second && second.rank === first.rank && second.language === first.language && !(lookup.preferCompatible && first.compatible)) {
    return { status: 'ambiguous', matched: true, choices: sorted.slice(0, 4) };
  }
  return { status: 'candidate', ...first, choices: lookup.preferCompatible ? sorted.slice(1, 5) : [] };
}

export function createOnlineSubtitleLookup({ request = networkRequest, now = Date.now } = {}) {
  const cache = new Map();
  let active = 0, blockedUntil = 0, windowAt = 0, requestCount = 0;

  async function get(url, headers, signal, read) {
    signal.throwIfAborted();
    const at = now();
    if (at - windowAt >= 10000 || at < windowAt) { windowAt = at; requestCount = 0; }
    if (blockedUntil > at || requestCount >= 10) throw new Error('Subtitle request paused');
    requestCount++;
    const response = await request(url, { headers, signal, timeout: 5000, followRedirects: false });
    response.on('error', () => {});
    const abort = () => response.destroy(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      if (response.finalUrl && response.finalUrl !== url) throw new Error('Unexpected subtitle location');
      if (response.statusCode === 429) {
        const raw = String(response.headers?.['retry-after'] ?? '').trim();
        const wait = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - at;
        const reset = Number(response.headers?.['x-ratelimit-reset']) * 1000 - at;
        blockedUntil = at + Math.max(1000, Number.isFinite(wait) ? wait : Number.isFinite(reset) && reset > 0 ? reset : 60000);
      }
      if (response.statusCode === 404) return null;
      if (response.statusCode !== 200) throw new Error('Subtitle request failed');
      return await read(response);
    } finally {
      signal.removeEventListener('abort', abort);
      response.destroy();
    }
  }

  async function download(file, signal) {
    const content = await get(file.url, { accept: 'text/plain, text/vtt, application/octet-stream' }, signal, async response => {
      if (/(?:text\/html|application\/(?:json|zip))/i.test(response.headers?.['content-type'] || '')) throw new Error('Unexpected subtitle content type');
      return decodeSubtitle(await readBuffer(response, MAX_SUBTITLE), file.type);
    });
    if (content === null) return { status: 'missing' };
    const label = file.language === 'zh-hans' ? '简体中文' : '繁體中文';
    return { status: 'found', subtitle: { name: 'SubDL ' + label + '.' + file.type, type: file.type, content } };
  }

  function candidate(file) {
    return { label: file.label, language: file.language === 'zh-hans' ? 'zh-Hans' : 'zh-Hant', async load({ signal } = {}) {
      if (signal?.aborted || active >= 2 || blockedUntil > now()) return { status: 'unavailable' };
      const timeout = AbortSignal.timeout(6000);
      active++;
      try { return await download(file, signal ? AbortSignal.any([signal, timeout]) : timeout); }
      catch { return { status: 'unavailable' }; }
      finally { active--; }
    } };
  }

  return async function lookup(info = {}, { apiKey, signal, includeCandidates = false, preferCompatible = false, refresh = false } = {}) {
    const key = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!/^[A-Za-z0-9._~-]{1,256}$/.test(key)) return { status: 'unconfigured' };
    if (signal?.aborted) return { status: 'unavailable' };
    const titles = [...new Map([info.title, ...(Array.isArray(info.aliases) ? info.aliases.slice(0, 6) : [])]
      .map(clean).filter(value => value.length >= 2 && subtitleTitleKey(value)).map(value => [subtitleTitleKey(value), value])).values()];
    const titleKeys = new Set(titles.map(subtitleTitleKey));
    const tmdb = tmdbId(info.tmdbId), imdb = imdbId(info.imdbId), series = info.series === true, type = series ? 'tv' : 'movie';
    const years = [...new Set([info.year, ...(!series && Array.isArray(info.years) ? info.years.slice(0, 3) : [])].map(filmYear).filter(Boolean))];
    const episodeLabel = series ? episodeForSeason(info.releaseName, coordinate(info.season, 99)) : undefined;
    const season = coordinate(info.season, 99) ?? episodeLabel?.season;
    const episode = coordinate(info.episode, 999) ?? episodeLabel?.episode;
    if (series && (!season || !episode || episodeLabel === null || episodeLabel && (episodeLabel.season !== season || episodeLabel.episode !== episode))) return { status: 'ambiguous' };
    if (!tmdb && !imdb && (!titles.length || !years.length)) return { status: 'ambiguous' };
    const release = releaseOf(info.releaseName);
    const cacheKey = JSON.stringify([createHash('sha256').update(key).digest('hex'), tmdb, imdb, titles, years, type, season, episode, release.key, includeCandidates, preferCompatible]);
    const stored = cache.get(cacheKey);
    const deliver = ({ result, choices }) => ({ ...structuredClone(result),
      ...(includeCandidates && choices?.length ? { candidates: choices.map(candidate) } : {}) });
    if (stored && stored.until > now() && (!refresh || stored.result.status === 'found')) return deliver(stored);
    if (active >= 2 || blockedUntil > now()) return { status: 'unavailable' };
    const calls = [];
    const consistent = row => row && String(row.type).toLowerCase() === type &&
      (!tmdb || !tmdbId(row.tmdb_id) || tmdbId(row.tmdb_id) === tmdb) &&
      (!imdb || !imdbId(row.imdb_id) || imdbId(row.imdb_id) === imdb);
    if (tmdb) calls.push({ params: { tmdb_id: tmdb }, match: row => consistent(row) && tmdbId(row.tmdb_id) === tmdb });
    if (imdb) calls.push({ params: { imdb_id: imdb }, match: row => consistent(row) && imdbId(row.imdb_id) === imdb });
    if (years.length) {
      for (const title of subtitleQueries(titles)) calls.push({ params: { film_name: title },
        match: row => consistent(row) && (tmdb && tmdbId(row.tmdb_id) === tmdb || imdb && imdbId(row.imdb_id) === imdb ||
          years.includes(filmYear(row.year)) && [row.name, row.original_name].some(value => titleKeys.has(subtitleTitleKey(value)))) });
    }

    const timeout = AbortSignal.timeout(10000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const identify = { series, season, episode, release, years, titleKeys, preferCompatible };
    const search = params => {
      const url = SEARCH + '?' + new URLSearchParams({ ...params, type, languages: LANGUAGES, ...(series ? { season, episode } : {}) });
      return get(url, { authorization: 'Bearer ' + key, accept: 'application/json' }, requestSignal,
        async response => JSON.parse(await readText(response, MAX_SEARCH)));
    };
    let result = { status: 'missing' }, rechecked = false, choices;
    active++;
    try {
      for (const [index, { params, match }] of calls.entries()) {
        const data = await search(params);
        if (data === null) continue;
        let chosen = selectCandidate(data, match, identify);
        if (params.film_name && chosen.alternate && !rechecked) {
          const strictTmdb = tmdbId(chosen.alternate.tmdb_id), strictImdb = imdbId(chosen.alternate.imdb_id);
          if (strictTmdb || strictImdb) {
            rechecked = true;
            const exact = await search(strictTmdb ? { tmdb_id: strictTmdb } : { imdb_id: strictImdb });
            if (exact !== null) chosen = selectCandidate(exact, row => match(row) &&
              (strictTmdb ? tmdbId(row.tmdb_id) === strictTmdb : imdbId(row.imdb_id) === strictImdb), identify);
          }
        }
        if (chosen.status === 'ambiguous') {
          result = { status: 'ambiguous' };
          if (chosen.choices?.length) choices ??= chosen.choices;
          // A matching movie with no compatible files may have another pack
          // under its original title. Keep a real tie for manual selection.
          if (chosen.matched && (series || chosen.choices?.length) && !calls.slice(index + 1).some(call => call.params.tmdb_id || call.params.imdb_id)) break;
        }
        if (chosen.status !== 'candidate') continue;
        let downloaded = await download(chosen, requestSignal);
        if (downloaded.status === 'missing' && chosen.choices[0]?.compatible) {
          downloaded = await download(chosen.choices.shift(), requestSignal);
        }
        if (downloaded.status !== 'found') continue;
        result = downloaded;
        choices = chosen.choices;
        break;
      }
      requestSignal.throwIfAborted();
      if (result.status === 'ambiguous' && choices?.length && includeCandidates) return deliver({ result, choices });
      cache.delete(cacheKey);
      cache.set(cacheKey, { result, choices, until: now() + (result.status === 'found' ? 600000 : 120000) });
      while (cache.size > 8) cache.delete(cache.keys().next().value);
      return deliver({ result, choices });
    } catch { return { status: 'unavailable' }; }
    finally { active--; }
  };
}
