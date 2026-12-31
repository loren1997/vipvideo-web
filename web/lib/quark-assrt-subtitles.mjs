import { createHash } from 'node:crypto';
import { requestQuarkSubtitle as networkRequest, readBuffer, readText } from './network.mjs';
import { compatibleEdition, decodeSubtitle, episodeForSeason, filenameEpisode, releaseOf, releaseRank, subtitleQueries, subtitleTitleKey } from './quark-online-subtitles.mjs';

const API = 'https://api.assrt.net/v1/sub/';
const FILE_HOSTS = new Set(['file0.assrt.net']);
const MAX_RESPONSE = 384 * 1024;
const MAX_FILE = 2 * 1024 * 1024;
const TEXT_TYPES = new Map([['srt', 'srt'], ['vtt', 'vtt'], ['ass', 'ass'], ['ssa', 'ass']]);
const text = value => typeof value === 'string' && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim().slice(0, 512) : '';
const yearOf = value => /^(?:18|19|20)\d{2}$/.test(String(value ?? '')) ? String(value) : '';
const idOf = value => /^[1-9]\d{5,8}$/.test(String(value ?? '')) ? String(value) : '';
const yearToken = /[.\s_()[\]-]+((?:18|19|20)\d{2})(?=$|[.\s_()[\]-])/;
const episodeToken = /[.\s_([（-]*(?:s\d{1,2}[ ._-]*e\d{1,3}|\d{1,2}x\d{1,3}|第\s*\d{1,2}\s*季)/i;
const fileType = name => TEXT_TYPES.get(/\.([a-z]{3})$/i.exec(name)?.[1].toLowerCase());

function languageOf(row, name = '') {
  const flags = row?.lang?.langlist;
  const simplified = /简体|简中|简英|(?:^|[.\s_()[\]-])(?:chs|zh-hans|zh-cn)(?=$|[.\s_()[\]-])/i;
  const traditional = /繁體|繁体|繁中|繁英|(?:^|[.\s_()[\]-])(?:cht|zh-hant|zh-tw)(?=$|[.\s_()[\]-])/i;
  if (/强制字幕|\bforced\b/i.test(name)) return 0;
  const simplifiedName = simplified.test(name), traditionalName = traditional.test(name);
  if (simplifiedName && !traditionalName) return 3;
  if (traditionalName && !simplifiedName) return 1;
  if (/(?:^|[.\s_()[\]-])(?:eng|jpn|kor|en|ja|ko)(?=$|[.\s_()[\]-])/i.test(name) && !/中[文英]|中字/.test(name)) return 0;
  const desc = text(row?.lang?.desc);
  const hasSimplified = flags?.langchs === true || simplified.test(desc) || /(?:^|\s)简(?:$|\s)/.test(desc);
  const hasTraditional = flags?.langcht === true || traditional.test(desc) || /(?:^|\s)繁(?:$|\s)/.test(desc);
  if (hasSimplified && !hasTraditional) return 3;
  if (hasTraditional && !hasSimplified) return 1;
  return hasSimplified || hasTraditional || flags?.langchn === true || /中[文英]|中字/.test(name + ' ' + desc) ? 2 : 0;
}

function matchRow(row, lookup, partial = false) {
  const native = [row?.native_name, row?.title].flatMap(value => text(value).split(/[\/｜|]/)).filter(Boolean);
  const releases = [row?.videoname, row?.filename].map(text).filter(Boolean);
  const labels = [...native, ...releases];
  let matches = false, matchedLocalName = false, providerLocalName = false;
  const years = new Set();
  for (const label of labels) {
    const year = yearToken.exec(label), episode = episodeToken.exec(label);
    const cutoff = Math.min(year?.index ?? label.length, episode?.index ?? label.length);
    const name = label.slice(0, cutoff);
    const han = /\p{Script=Han}/u.test(name);
    if (han && native.includes(label)) providerLocalName = true;
    const aliases = name.split(/[.\s_-]+a[.\s_-]*k[.\s_-]*a[.\s_-]+/i);
    if ([label, ...aliases].some(value => lookup.titles.has(subtitleTitleKey(value)))) {
      matches = true;
      if (han) matchedLocalName = true;
      if (year) years.add(year[1]);
    }
  }
  if (!matches || lookup.localTitle && providerLocalName && !matchedLocalName) return;
  const knownYears = [...years].filter(year => lookup.years.has(year));
  if (lookup.years.size && years.size && knownYears.length !== years.size) return;
  const coordinates = labels.map(filenameEpisode).filter(value => value !== undefined);
  if (lookup.series ? coordinates.some(value => !value || value.season !== lookup.season || value.episode !== lookup.episode) : coordinates.length) return;
  const rank = releaseRank(lookup.release, releases);
  if (rank < 0) return;
  const runtimes = releases.flatMap(label => [...label.matchAll(/(?:片长|片長|时长|時長|runtime|duration)\s*[:：]?\s*(\d{1,2})[:：](\d{2})[:：](\d{2})(?!\d)/gi)])
    .filter(match => Number(match[2]) < 60 && Number(match[3]) < 60)
    .map(match => Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]));
  if (lookup.duration && runtimes.some(value => Math.abs(lookup.duration - value) > 30)) return;
  const durationMatch = lookup.duration && runtimes.some(value => Math.abs(lookup.duration - value) <= 2);
  const proven = lookup.series ? coordinates.length > 0 : Boolean(knownYears.length || rank >= 8);
  if (!partial && !proven) return;
  return (proven ? 1 : 0) + rank + (durationMatch ? 8 : 0) + (matchedLocalName ? 1 : 0);
}

function directUrl(value, id, name) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || !FILE_HOSTS.has(url.hostname) || url.port || url.username || url.password || url.hash || url.search.length > 400) return;
    const path = /^(?:\/download\/([1-9]\d{5,8})\/|\/onthefly\/([1-9]\d{5,8})\/-\/\d{1,4}\/)([^/]+)$/.exec(url.pathname);
    if (!path || (path[1] || path[2]) !== id || decodeURIComponent(path[3]) !== name || /[/\\]/.test(name)) return;
    url.protocol = 'https:';
    return url;
  } catch { return undefined; }
}

function availableFiles(row, id, lookup, score) {
  const files = Array.isArray(row.filelist) ? row.filelist.slice(0, 30) : [];
  return [...files, { f: row.filename, url: row.url, size: row.size }].flatMap(file => {
    const name = text(file?.f), type = fileType(name), language = languageOf(row, name);
    if (!type || !language || Number(file.size) > MAX_FILE) return [];
    const fileRank = releaseRank(lookup.release, [name]), year = yearToken.exec(name)?.[1];
    if (fileRank < 0 || year && lookup.years.size && !lookup.years.has(year)) return [];
    const coordinates = episodeForSeason(name, lookup.series && lookup.season);
    if (coordinates === null || coordinates && (!lookup.series || coordinates.season !== lookup.season || coordinates.episode !== lookup.episode)) return [];
    const url = directUrl(file.url, id, name);
    return url ? [{ id, name, url: url.href, path: url.pathname, type, language, score: score + fileRank,
      compatible: compatibleEdition(lookup.release, [row.videoname, row.filename, name]) }] : [];
  });
}

export function createAssrtSubtitleLookup({ request = networkRequest, now = Date.now } = {}) {
  const cache = new Map(), apiRequests = [];
  let active = 0, blockedUntil = 0;

  async function get(url, headers, signal, read) {
    signal.throwIfAborted();
    const response = await request(url, { headers, signal, timeout: 4000, followRedirects: false });
    response.on('error', () => {});
    const abort = () => response.destroy(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      if (response.finalUrl && response.finalUrl !== url) throw new Error('Unexpected ASSRT location');
      if (response.statusCode === 404) return null;
      if (response.statusCode === 429) {
        const retry = Number(response.headers?.['retry-after']);
        blockedUntil = now() + (retry > 0 ? Math.max(retry, 60) * 1000 : 60000);
      }
      if (response.statusCode !== 200) throw new Error('ASSRT request failed');
      return await read(response);
    } finally {
      signal.removeEventListener('abort', abort);
      response.destroy();
    }
  }

  async function api(action, params, key, signal) {
    const at = now();
    while (apiRequests.length && apiRequests[0] <= at - 60000) apiRequests.shift();
    if (blockedUntil > at || apiRequests.length >= 20) throw new Error('ASSRT request paused');
    apiRequests.push(at);
    const response = await get(API + action + '?' + new URLSearchParams(params),
      { authorization: 'Bearer ' + key, accept: 'application/json' }, signal,
      async res => JSON.parse(await readText(res, MAX_RESPONSE)));
    if (response === null || response.status === 20900) return [];
    if (response.status === 30900) blockedUntil = now() + 60000;
    if (response.status !== 0 || !Array.isArray(response.sub?.subs)) throw new Error('Invalid ASSRT search response');
    return response.sub.subs;
  }

  async function download(file, signal) {
    const content = await get(file.url, { accept: 'text/plain, text/vtt, application/octet-stream' }, signal, async response => {
      if (/text\/html|application\/(?:json|zip|x-rar)/i.test(response.headers?.['content-type'] || '')) throw new Error('Invalid ASSRT file');
      return decodeSubtitle(await readBuffer(response, MAX_FILE), file.type);
    });
    if (content === null) return { status: 'missing' };
    const label = file.language === 3 ? '简体中文' : file.language === 1 ? '繁體中文' : '中文字幕';
    return { status: 'found', subtitle: { name: 'ASSRT ' + label + '.' + file.type, type: file.type, content } };
  }

  function choice({ id, name, type, path, language, evidence }, lookup) {
    return { label: name, language: language === 3 ? 'zh-Hans' : language === 1 ? 'zh-Hant' : 'zh', async load({ apiKey, signal } = {}) {
      if (!/^[A-Za-z0-9]{32}$/.test(apiKey || '') || signal?.aborted || active >= 2 || blockedUntil > now()) return { status: 'unavailable' };
      const timeout = AbortSignal.timeout(10000), requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      active++;
      try {
        const rows = await api('detail', { id }, apiKey, requestSignal);
        if (rows.length !== 1 || idOf(rows[0]?.id) !== id) return { status: 'missing' };
        const row = { ...evidence, ...rows[0] }, score = matchRow(row, lookup);
        if (score === undefined) return { status: 'missing' };
        const file = availableFiles(row, id, lookup, score).find(row => row.path === path && row.name === name && row.type === type && row.language === language);
        return file ? await download(file, requestSignal) : { status: 'missing' };
      } catch { return { status: 'unavailable' }; }
      finally { active--; }
    } };
  }

  return async function lookup(info = {}, { apiKey, signal, includeCandidates = false, preferCompatible = false, refresh = false } = {}) {
    const key = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!/^[A-Za-z0-9]{32}$/.test(key)) return { status: 'unconfigured' };
    if (signal?.aborted) return { status: 'unavailable' };
    const names = [...new Map([info.title, ...(Array.isArray(info.aliases) ? info.aliases.slice(0, 5) : [])]
      .map(text).filter(name => subtitleTitleKey(name).length >= 2).map(name => [subtitleTitleKey(name), name])).values()];
    const years = new Set([info.year, ...(Array.isArray(info.years) ? info.years.slice(0, 4) : [])].map(yearOf).filter(Boolean));
    const titles = new Set(names.map(subtitleTitleKey)), series = info.series === true, release = releaseOf(info.releaseName);
    const season = Number(info.season), episode = Number(info.episode);
    if (!titles.size || series && (!Number.isInteger(season) || season < 1 || season > 99 || !Number.isInteger(episode) || episode < 1 || episode > 999)) return { status: 'ambiguous' };
    const seconds = Number(info.duration), duration = Number.isFinite(seconds) && seconds >= 60 && seconds <= 86400 ? seconds : 0;
    const lookup = { titles, years, series, season, episode, release, duration, localTitle: names.some(name => /\p{Script=Han}/u.test(name)) };
    const cacheKey = JSON.stringify([createHash('sha256').update(key).digest('hex'), names, [...years], series, season, episode, release.key, duration, includeCandidates, preferCompatible]);
    const stored = cache.get(cacheKey);
    if (stored && stored.until > now() && (!refresh || stored.result.status === 'found')) return structuredClone(stored.result);
    if (active >= 2 || blockedUntil > now()) return { status: 'unavailable' };
    const timeout = AbortSignal.timeout(10000), requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    active++;
    try {
      const matches = new Map();
      for (const name of subtitleQueries(names)) {
        const q = series ? name + ' S' + String(season).padStart(2, '0') + 'E' + String(episode).padStart(2, '0')
          : name.length < 3 && years.size ? name + ' ' + [...years][0] : name;
        if (q.length < 3) continue;
        for (const row of (await api('search', { q, cnt: '10' }, key, requestSignal)).slice(0, 10)) {
          const id = idOf(row?.id), score = matchRow(row, lookup, true);
          if (id && score !== undefined && (!matches.has(id) || matches.get(id).score < score)) matches.set(id, { row, score });
        }
      }
      const candidates = new Map();
      for (const [id, matched] of [...matches].sort((a, b) => b[1].score - a[1].score).slice(0, 4)) {
        const rows = await api('detail', { id }, key, requestSignal);
        if (rows.length !== 1 || idOf(rows[0]?.id) !== id) continue;
        const row = { ...matched.row, ...rows[0] }, score = matchRow(row, lookup);
        if (score === undefined) continue;
        const { native_name, videoname, title, lang } = matched.row;
        for (const file of availableFiles(row, id, lookup, score)) {
          candidates.set(file.path, { ...file, evidence: { native_name, videoname, title, lang } });
        }
      }
      let result = { status: matches.size ? 'ambiguous' : 'missing' };
      const sorted = [...candidates.values()].sort((a, b) => b.score - a.score || b.language - a.language);
      const [first, second] = sorted;
      const tied = first && second?.score === first.score && second.language === first.language;
      if (tied && !(preferCompatible && first.compatible)) {
        requestSignal.throwIfAborted();
        if (includeCandidates) return { status: 'ambiguous', candidates: sorted.filter(file => file.score === first.score && file.language === first.language).slice(0, 4).map(file => choice(file, lookup)) };
      } else if (first) {
        const selected = await download(first, requestSignal);
        if (selected.status === 'found') result = selected;
        if (preferCompatible && includeCandidates && second && !requestSignal.aborted) {
          return { ...result, candidates: sorted.slice(1, 5).map(file => choice(file, lookup)) };
        }
      }
      requestSignal.throwIfAborted();
      cache.delete(cacheKey);
      cache.set(cacheKey, { result, until: now() + (result.status === 'found' ? 600000 : 120000) });
      if (cache.size > 96) cache.delete(cache.keys().next().value);
      return structuredClone(result);
    } catch {
      return { status: 'unavailable' };
    } finally { active--; }
  };
}
