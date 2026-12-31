import { randomBytes, createHash, createCipheriv, createDecipheriv } from 'node:crypto';
import { mkdir, open, readFile, chmod, lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { catalogTransportIssue, request as networkRequest, requestQuarkDrive, requestQuarkMedia, isQuarkHostname, matchingRange, readText, readBuffer, validateUrl } from './network.mjs';
import { classifyQuarkCandidate } from './quark-google-search.mjs';
import { createQuarkShareValidator, readShareDirectory, shareDirectoryPage } from './quark-share-validation.mjs';
import { validQuarkTitleId } from './quark-catalog.mjs';
import { createSubtitleCache } from './quark-subtitle-cache.mjs';
import { hasChineseDialogue } from './quark-online-subtitles.mjs';

const API = 'https://drive.quark.cn/1/clouddrive', SAVE_API = 'https://drive-h.quark.cn/1/clouddrive', REFERER = 'https://pan.quark.cn/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PLAYBACK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch';
const DAY = 86400000, GIB = 1024 ** 3, DAILY_BYTES = 3_000_000_000_000, SIDECAR = 'http://pansou:8888/api/search';
const ACCOUNT_AAD = 'vipvideo/quark-account/v1';
const SUBTITLE_CHOICE_TTL = 5 * 60 * 1000;
const SUBTITLE_CHOICE_LIMIT = 8;
const subtitleProviders = [
  { field: 'assrtSubtitleProvider', input: 'assrtApiKey', id: 'assrt', aad: 'vipvideo/assrt-api-key/v1', key: /^[A-Za-z0-9]{32}$/ },
  { field: 'subtitleProvider', input: 'subtitleApiKey', id: 'subdl', aad: 'vipvideo/subdl-api-key/v1', key: /^[A-Za-z0-9._~-]{1,256}$/ },
  { field: 'openSubtitlesProvider', input: 'openSubtitlesApiKey', id: 'opensubtitles', aad: 'vipvideo/opensubtitles-api-key/v1', key: /^[A-Za-z0-9._~-]{1,256}$/ },
];
const defaults = { enabled: false, autoSave: true, autoDownloadSubtitles: false, cleanupEnabled: false, retentionDays: 7, maxDailyTransfers: 100, maxDailyBytes: DAILY_BYTES, searchApi: '' };
const switches = ['enabled', 'autoSave', 'autoDownloadSubtitles', 'cleanupEnabled'];
const id = () => randomBytes(16).toString('hex');
const hash = value => createHash('sha256').update(value).digest('hex');
const validFid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const name = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 300) : '';
const failure = (message, status = 502) => Object.assign(new Error(message), { status, quarkSafe: true });
const accountFailure = message => Object.assign(failure(message, 401), { quarkAuth: true });
const publicReason = error => error?.quarkSafe && typeof error.message === 'string' ? error.message : '夸克操作失败，请检查网络及登录状态后重试';
const directory = file => file?.dir === true || file?.dir === 1 || file?.file === false || file?.file_type === 0;
const video = file => !directory(file) && (file?.file === true || file?.dir === false || file?.dir === 0 || file?.file_type === 1 || file?.category === 1) && /\.(?:mp4|m4v|mkv|mov|webm|avi|ts|m2ts)$/i.test(file?.file_name || '');
const SUBTITLE_BYTES = 2 * 1024 * 1024, SUBTITLE_LIMIT = 8;
const subtitleType = value => /\.(srt|vtt|ass)$/i.exec(value || '')?.[1].toLowerCase();
const subtitleFile = file => !directory(file) && !!subtitleType(file?.file_name);
function streamColor(info) {
  const tags = [info.color_space, info.color_transfer, info.transfer_characteristics, info.hdr_type, info.dynamic_range, info.codec].filter(value => typeof value === 'string').join(' ').toLowerCase();
  if ([true, 1, '1'].includes(info.dolby_vision) || /dolby[ _.-]*vision|dvhe|dvh1|dvav|dva1/.test(tags)) return 'dolby-vision';
  if (/\bhlg\b|arib-std-b67/.test(tags)) return 'hlg';
  if (/\bpq\b|smpte[-_ ]?2084|hdr10/.test(tags)) return 'pq';
  if ([true, 1, '1'].includes(info.is_hdr) || /\bhdr\b/.test(tags)) return 'hdr';
  if (/\bsdr\b/.test(tags) || /^(?:bt709|gamma22|gamma28|iec61966-2-1)$/i.test(info.color_transfer || info.transfer_characteristics || '')) return 'sdr';
}
const fileColorRisk = value => /(?:^|[^a-z0-9])(?:dv|dovi|dolby[ ._-]*vision)(?:[^a-z0-9]|$)|杜比视界/i.test(value) ? 'dolby-vision'
  : /(?:^|[^a-z0-9])hlg(?:[^a-z0-9]|$)/i.test(value) ? 'hlg' : /(?:^|[^a-z0-9])hdr(?:10\+?)?(?:[^a-z0-9]|$)/i.test(value) ? 'hdr' : undefined;
const subtitleFolder = value => /^(?:subs?|subtitles?|字幕|字幕文件|外挂字幕)$/i.test(String(value).normalize('NFKC').trim());
const chineseSubtitleLabel = value => /^(?:chs|cht|chi|zho|zh(?:[-_.]?(?:cn|tw|hk|sg|hans|hant))?|简(?:体|中|体中文)|繁(?:体|中|体中文)|中文|中文字幕|中字|中英(?:双语|双字)?)$/iu.test(value);
const foreignSubtitleLabel = value => /^(?:en(?:g|glish)?|ja(?:p|pn)?|ko(?:r)?|es|spa|fr|fra|fre|de|deu|ger|ru|rus|it|ita|pt|por|英文|英语)$/i.test(value);
const languageName = value => chineseSubtitleLabel(value) || foreignSubtitleLabel(value) || /^(?:双语|字幕|sub(?:title)?s?|forced|sdh|cc)$/i.test(value);
const subtitleSuffix = /^(.*?)(?:[ ._-]+|\[|【|\()(zh[-_.]?(?:cn|tw|hk|sg|hans|hant)|[^ ._\-\]】)]+)[\]】)]?$/i;
const subtitleStem = value => {
  let stem = String(value).normalize('NFKC').replace(/\.[^.]+$/, '').trim();
  for (let count = 0; count < 5; count++) {
    const match = subtitleSuffix.exec(stem);
    if (!match || !languageName(match[2].trim())) break;
    stem = match[1].trim();
  }
  return stem;
};
function subtitleLanguage(value) {
  if (typeof value !== 'string' || !subtitleType(value)) return undefined;
  let stem = value.normalize('NFKC').replace(/\.[^.]+$/, '').trim();
  let foreign = false;
  for (let count = 0; count < 5; count++) {
    const match = subtitleSuffix.exec(stem);
    const label = match?.[2].trim() || '';
    if (chineseSubtitleLabel(stem) || chineseSubtitleLabel(label)) return 'zh';
    if (foreignSubtitleLabel(stem) || foreignSubtitleLabel(label)) foreign = true;
    if (!match || !languageName(label)) break;
    stem = match[1].trim();
  }
  return foreign ? 'foreign' : undefined;
}
function forcedSubtitle(row) {
  return [row.name, row.sourceName].some(value => /(?:^|[.\s_\[\]()-])forced(?=$|[.\s_\[\]()-])|强制字幕|仅译/i.test(value));
}
function editionSubtitleDeclaration(value) {
  const stem = name(value).normalize('NFKC').replace(/\.[^.]+$/, '');
  const withoutForeign = stem.replace(/(?:^|[ ._\-\[\]()【】])(?:无中[文英]字幕|无中字|不含中文字幕|仅英文字幕|no[ ._-]+chinese[ ._-]+sub(?:s|titles?)?|english[ ._-]+sub(?:s|titles?)?[ ._-]+only)(?=$|[ ._\-\[\]()【】])/giu, ' ');
  const foreign = withoutForeign !== stem;
  const chinese = /(?:^|[ ._\-\[\]()【】])(?:中[文英]字幕|中字|简中字幕|繁中字幕|简繁中字|中英双字|简体中文字幕|繁体中文字幕|chinese[ ._-]+sub(?:s|titles?)?)(?=$|[ ._\-\[\]()【】])/iu.test(withoutForeign);
  return chinese === foreign ? undefined : chinese ? 'zh' : 'foreign';
}
function matchingSubtitle(info, selected, candidate, uniqueMovie, episodeScope) {
  const stem = subtitleStem(candidate.name), target = selected.name.replace(/\.[^.]+$/, '');
  if (normalized(stem) === normalized(target)) return true;
  if (!info.series && uniqueMovie && languageName(stem)) return true;
  const episode = episodeNumber(target), candidateEpisode = episodeNumber(stem);
  if (!info.series || !Number.isInteger(episode) || candidateEpisode !== episode) return false;
  const selectedSeasons = [seasonNumber(target), ...selected.path.map(seasonNumber), Number.isInteger(info.season) ? info.season : info.titleSeason].filter(value => value !== undefined);
  const candidateSeasons = [seasonNumber(stem), ...candidate.path.map(seasonNumber)].filter(value => value !== undefined);
  if (selectedSeasons.some(value => value === null || value !== selectedSeasons[0]) || candidateSeasons.some(value => value === null || selectedSeasons.length && value !== selectedSeasons[0]) || !selectedSeasons.length && candidateSeasons.length || selectedSeasons[0] > 1 && !candidateSeasons.length) return false;
  // Unnamed episode sidecars require a complete directory without another show's matching episode.
  const prefix = /^\d{1,3}$/.test(stem) ? '' : normalized(stem.replace(/(?:s\d{1,2}[ ._-]*)?(?:episode|ep|e)[ ._-]*\d{1,3}|\d{1,2}x\d{1,3}|第[零〇一二两三四五六七八九十百\d]+[集话]/gi, ''));
  return !prefix && episodeScope || [info.title, info.searchTitle].some(title => prefix === normalized(title) || info.year && prefix === normalized(title) + info.year);
}

function share(value, password = '') {
  try {
    const url = new URL(value); validateUrl(url.href);
    const match = /^\/s\/([a-z0-9]{6,32})\/?$/i.exec(url.pathname);
    if (url.protocol !== 'https:' || url.hostname !== 'pan.quark.cn' || url.port || !match) return null;
    const pwd = password || url.searchParams.get('pwd') || '';
    if (!/^[A-Za-z0-9]{0,16}$/.test(pwd)) return null;
    const scoped = url.hash ? /^#\/list\/share\/(0|[a-f0-9]{32})\/?$/i.exec(url.hash) : undefined;
    if (url.hash && !scoped) return null;
    const folder = scoped ? scoped[1].toLowerCase() : '0';
    return { pwdId: match[1], password: pwd, folder, url: 'https://pan.quark.cn/s/' + match[1] + (pwd ? '?pwd=' + encodeURIComponent(pwd) : '') + (folder === '0' ? '' : '#/list/share/' + folder) };
  } catch { return null; }
}
function providedScope(detail) {
  const provided = detail.quarkShares || detail.meta?.quarkShares || [];
  const urls = (Array.isArray(provided) ? provided : [provided]).slice(0, 20).map(link => share(link?.url || link, link?.password || link?.pwd || '')?.url).filter(Boolean);
  return hash(JSON.stringify([...new Set(urls)].sort()));
}

function cookieInput(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)) throw failure('Cookie 格式无效，请复制 Request Headers 中的完整 Cookie 值', 400);
  const parts = value.trim().replace(/^cookie\s*:\s*/i, '').split(';').map(part => part.trim()).filter(Boolean);
  if (!parts.length || parts.some(part => !/^[!#$%&'*+\-.^_`|~A-Za-z0-9]+=[\x20-\x7e]*$/.test(part))) {
    throw failure('Cookie 格式无效，应为 key=value; key=value，请勿粘贴 JSON、Set-Cookie 或其他请求头', 400);
  }
  return parts.join('; ');
}

function mediaResponseCookie(cookie, setCookies, target, timestamp) {
  const source = new URL(API), media = new URL(target);
  if (media.protocol !== 'https:' || media.username || media.password) return cookie;
  const rows = typeof setCookies === 'string' ? [setCookies] : setCookies;
  if (!Array.isArray(rows) || rows.length > 16 || rows.some(row => typeof row !== 'string') || rows.reduce((size, row) => size + Buffer.byteLength(row), 0) > 8192) return cookie;
  let fresh;
  for (const row of rows) {
    if (/[\u0000-\u001f\u007f]/.test(row)) continue;
    const parts = row.split(';').map(part => part.trim()), pair = /^__puus=([\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+)$/.exec(parts.shift());
    if (!pair) continue;
    const attributes = new Map(); let invalid = false;
    for (const part of parts) {
      const index = part.indexOf('='), name = (index < 0 ? part : part.slice(0, index)).trim().toLowerCase();
      if (!['domain', 'path', 'max-age', 'expires'].includes(name)) continue;
      if (index < 0 || attributes.has(name)) { invalid = true; break; }
      attributes.set(name, part.slice(index + 1).trim());
    }
    const domain = (attributes.get('domain') || source.hostname).replace(/^\./, '').toLowerCase();
    if (!attributes.get('domain') && media.hostname !== source.hostname) continue;
    if (invalid || ![source.hostname, 'quark.cn'].includes(domain) || media.hostname !== domain && !media.hostname.endsWith('.' + domain)) continue;
    // A descriptor forwards across paths on its one origin, so only a root-path update is safe.
    if (attributes.get('path') !== '/') continue;
    const age = attributes.get('max-age'), expires = attributes.get('expires');
    if (age !== undefined) { if (!/^\d+$/.test(age) || !Number.isFinite(Number(age)) || Number(age) <= 0) continue; }
    else if (expires !== undefined && (!Number.isFinite(Date.parse(expires)) || Date.parse(expires) <= timestamp)) continue;
    fresh = pair[1];
  }
  if (!fresh) return cookie;
  const merged = [...cookie.split(';').map(part => part.trim()).filter(part => part && !/^__puus\s*=/.test(part)), '__puus=' + fresh].join('; ');
  return Buffer.byteLength(merged) <= 8192 ? merged : cookie;
}

function accountId(config, root, cookie) {
  const uid = config?.data?.uid ?? config?.data?.user_id ?? config?.data?.member_config?.uid ?? root?.data?.uid;
  if (typeof uid === 'string' && uid.length > 0 && uid.length <= 128 || Number.isSafeInteger(uid) && uid > 0) return hash('uid:' + uid);
  const stable = cookie.split(';').map(part => part.trim()).filter(part => /^(?:__kp|__pus|__kps|__uid|uid)=/.test(part)).sort().join(';');
  if (!stable) throw accountFailure('无法可靠确认夸克账号');
  return hash('cookie:' + stable);
}

function detailInfo(detail, options = {}) {
  const rawTitle = name(detail?.title || detail?.name), year = String(detail?.year || '').slice(0, 4);
  if (!rawTitle) throw failure('影片详情缺少名称', 400);
  const key = hash(JSON.stringify([String(detail.source || ''), String(detail.id || ''), rawTitle, year]));
  const series = detail.type !== 'movie' && (detail.type === 'series' || ['tv', 'anime', 'motion-comic'].includes(detail.category) || Array.isArray(detail.lines) && detail.lines.some(line => line.episodes?.length > 1));
  let title = rawTitle.normalize('NFKC');
  if (series) for (let count = 0; count < 6; count++) {
    const cleaned = title.replace(/(?:\s*[(\[【]?\s*(?:更新至\s*第?\s*[零〇一二两三四五六七八九十百\d]+\s*[集话]?|第[零〇一二两三四五六七八九十百\d]+[集话季]|(?:全|共)\d+集|\d+集全|完结季|国语|粤语|普通话|双语|中字|中英字幕)|[\s._-]+[(\[【]?\s*(?:s\d{1,2}(?:[ ._-]*e\d{1,3})?|(?:episode|ep|e)[ ._-]*\d{1,3}|\d{1,2}x\d{1,3}|完结|全集|高清|超清|日语|英语|1080p|2160p|4k|HD))\s*[)\]】]?\s*$/i, '').trim();
    if (cleaned === title || cleaned.length < 2) break; title = cleaned;
  }
  let searchTitle = title;
  if (!series) for (let count = 0; count < 4; count++) { const cleaned = searchTitle.replace(/\s*[(\[【]?\s*(?:国语|粤语|普通话|双语|中字|中英字幕|高清|超清)\s*[)\]】]?\s*$/i, '').trim(); if (cleaned === searchTitle || cleaned.length < 2) break; searchTitle = cleaned; }
  const alternate = Array.isArray(detail.aliases) ? detail.aliases.slice(0, 10) : [];
  const official = detail.source === 'quark-library' ? [detail.englishTitle, detail.originalTitle] : [];
  const names = [rawTitle, ...official, ...alternate].map(subtitleSearchText)
    .filter(value => value.length >= 2 && episodeNumber(value) === undefined && !/更新至/.test(value) && normalized(value) !== normalized(searchTitle));
  // Keep a Latin release name in reach even if the catalog lists many regional translations first.
  const english = detail.source === 'quark-library' && names.find(value => /[a-z]{3}/i.test(value) && !/\p{Script=Han}/u.test(value));
  const aliases = [...new Set([names[0], english, ...names].filter(Boolean))].slice(0, 2);
  const line = options.line ?? 0, index = options.episode ?? 0;
  const selected = Number.isInteger(line) && line >= 0 && Number.isInteger(index) && index >= 0 ? detail.lines?.[line]?.episodes?.[index] : undefined;
  const selectedYear = [selected?.seasonYear, year].find(value => /^(?:19|20)\d{2}$/.test(value)) || '';
  const catalogId = detail.source === 'quark-library' && validQuarkTitleId(String(detail.id ?? '')) ? String(detail.id) : undefined;
  const tmdbId = Number(/^tmdb:(?:movie|tv):([1-9]\d{0,9})$/.exec(catalogId || '')?.[1] || detail.tmdb?.id);
  const imdbId = [detail.imdbId, detail.imdb_id, detail.external_ids?.imdb_id].find(value => typeof value === 'string' && /^tt\d{7,12}$/.test(value));
  const titleSeason = seasonNumber(rawTitle);
  const subtitleYear = series && !catalogId?.startsWith('tmdb:tv:') && (titleSeason === null || titleSeason > 1 || /\bseason[ ._-]+(?:[2-9]|[1-9]\d+)\b/i.test(rawTitle)) ? '' : year;
  return { title, searchTitle: searchTitle.length >= 2 ? searchTitle : title, aliases, series, titleSeason, year: selectedYear, subtitleYear, key, selected, line, index, season: selected?.season ?? detail.season, catalogId, tmdbId, imdbId };
}

function videoRename(info, file) {
  if (info.series && !info.year) return;
  const title = info.searchTitle.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').replace(/^[ .]+|[ .]+$/g, '').slice(0, 180).trim();
  const extension = /\.[a-z0-9]{2,5}$/i.exec(file.name)?.[0].toLowerCase();
  if (!title || !extension) return;
  let suffix = '';
  if (info.series) {
    const seasons = [Number.isInteger(info.season) ? info.season : undefined, info.titleSeason, seasonNumber(info.selected?.name), seasonNumber(file.name), ...(file.path || []).map(seasonNumber)].filter(value => value !== undefined);
    const episodes = [episodeNumber(info.selected?.name), episodeNumber(file.name)].filter(value => value !== undefined);
    if (!seasons.length || !episodes.length || seasons.some(value => !Number.isInteger(value) || value < 1 || value > 99 || value !== seasons[0]) || episodes.some(value => !Number.isInteger(value) || value < 1 || value > 999 || value !== episodes[0])) return;
    suffix = ` S${String(seasons[0]).padStart(2, '0')}E${String(episodes[0]).padStart(2, '0')}`;
  } else if (episodeNumber(file.name) !== undefined) return;
  return `${title}${info.year ? ` (${info.year})` : ''}${suffix}${extension}`;
}
function subtitleRename(asset, candidate) {
  const original = candidate.name.normalize('NFKC').replace(/\.[^.]+$/, ''), stem = subtitleStem(candidate.name);
  const suffix = languageName(stem) ? '.' + stem : original.slice(stem.length);
  const target = asset.name.replace(/\.[^.]+$/, '') + suffix + '.' + candidate.type;
  return target.length <= 300 && !/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(target) ? target : undefined;
}

function number(value) {
  if (/^\d{1,3}$/.test(value || '')) return Number(value);
  const digits = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const hundreds = /^([一二两三四五六七八九])百([零〇一二两三四五六七八九十]*)$/.exec(value || '');
  if (hundreds) { const tail = hundreds[2], rest = !tail ? 0 : /^[零〇][一二三四五六七八九]$/.test(tail) ? digits[tail[1]] : tail.includes('十') ? number(tail) : undefined; return rest === undefined ? undefined : digits[hundreds[1]] * 100 + rest; }
  if (value === '十') return 10;
  if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(value || '')) { const [left, right] = value.split('十'); return (digits[left] || 1) * 10 + (digits[right] || 0); }
  return Object.hasOwn(digits, value) ? digits[value] : undefined;
}
const seasonNumber = value => { const matches = [...String(value || '').normalize('NFKC').matchAll(/(?:^|[^a-z0-9])s(\d{1,2})(?=e\d|[^a-z0-9]|$)|(?:^|[^a-z0-9])(\d{1,2})x\d{1,3}(?!\d)|第([零〇一二两三四五六七八九十百\d]+)季/gi)].map(match => number(match[1] || match[2] || match[3])); return matches.some(value => value === undefined || value !== matches[0]) ? null : matches[0]; };
const episodeNumber = value => {
  const text = String(value || '').normalize('NFKC');
  if (/第[零〇一二两三四五六七八九十百\d]+\s*[-~～至到—–]\s*第?[零〇一二两三四五六七八九十百\d]+[集话]|(?:^|[^a-z0-9])(?:s\d{1,2}[ ._-]*)?(?:episode|ep|e)?[ ._-]*\d{1,3}[ ._]*[-~～至到—–][ ._]*(?:s\d{1,2}[ ._-]*)?(?:episode|ep|e)?[ ._-]*\d{1,3}(?![a-z0-9])/i.test(text)) return null;
  const matches = [...text.matchAll(/(?:^|[^a-z0-9])(?:s\d{1,2}[ ._-]*)?(?:episode|ep|e)[ ._-]*(\d{1,3})(?![a-z0-9])|(?:^|[^a-z0-9])\d{1,2}x(\d{1,3})(?![a-z0-9])|第([零〇一二两三四五六七八九十百\d]+)[集话]/gi)];
  if (matches.length) return matches.length === 1 ? number(matches[0][1] || matches[0][2] || matches[0][3]) ?? null : null;
  return /^(?:\d{1,3})(?:\.[a-z0-9]+)?$/i.test(text) ? Number(text.split('.')[0]) : undefined;
};
const normalized = value => String(value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const automaticScope = info => JSON.stringify([info.line, info.index, info.selected?.name, Number.isInteger(info.season) ? info.season : null]);
function matches(info, file) {
  if (!info.selected || info.title.length < 2) return false;
  const parts = [...file.path, file.name], title = normalized(info.title);
  const suffix = /^(?:(?:19|20)\d{2}|s\d{1,2}(?:e\d{1,3})?|(?:episode|ep|e)\d{1,3}|\d{1,2}x\d{1,3}|(?:更新至第?)?[零〇一二两三四五六七八九十百\d]+[集话]|第[零〇一二两三四五六七八九十百\d]+[季集话]|(?:480|720|1080|2160)p|[48]k|hdr|dv|dolby|webdl|webrip|bluray|bdrip|[hx]26[45]|aac|ac3|国语|中字|中英字幕|正片|高清|超清|完整版|全集|完结季|完结|全\d+集)*$/i;
  if (!parts.some(part => { const stem = normalized(part.replace(/\.[a-z0-9]{2,5}$/i, '')); return stem.startsWith(title) && suffix.test(stem.slice(title.length)); })) return false;
  const years = parts.flatMap(part => [...part.matchAll(/(?:19|20)\d{2}/g)].map(match => match[0]));
  if (info.year && (!years.includes(info.year) || years.some(year => year !== info.year))) return false;
  const wantedEpisode = episodeNumber(info.selected.name);
  if (wantedEpisode === null) return false;
  const wantedSeasons = [Number.isInteger(info.season) ? info.season : undefined, info.titleSeason, seasonNumber(info.selected.name)].filter(value => value !== undefined), season = wantedSeasons[0];
  const seasons = parts.map(seasonNumber).filter(value => value !== undefined);
  if (wantedSeasons.some(value => value === null || value !== season) || seasons.some(value => value === null || season === undefined || value !== season) || season > 1 && !seasons.length) return false;
  if (wantedEpisode !== undefined) return episodeNumber(file.name.replace(/\.[^.]+$/, '')) === wantedEpisode;
  return !info.series && info.index === 0 && /^(?:正片|电影|完整版|全集)$/i.test(info.selected.name || '') && episodeNumber(file.name.replace(/\.[^.]+$/, '')) === undefined;
}

const subtitleSearchText = value => typeof value === 'string' && value.length <= 300
  && !/[\u0000-\u001f\u007f\\/]|(?:^|\W)(?:https?:|www\.|(?:pan|drive)\.quark\.cn|(?:cookie|token|pwd|password|stoken|fid)=)/iu.test(value) ? value.trim() : '';
const subtitleSearchYear = value => typeof value === 'string' && /^(?:18|19|20)\d{2}$/.test(value) ? value : '';
const subtitleSearchTmdbId = value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;

function subtitleSearchInfo(asset) {
  const stored = asset.subtitleContext;
  const releaseName = subtitleSearchText(asset.sourceName) || subtitleSearchText(asset.name);
  const stem = value => value.replace(/\.(?:mp4|m4v|mkv|mov|webm|avi|ts|m2ts)$/i, '');
  const fileStem = stem(releaseName), currentStem = stem(subtitleSearchText(asset.name));
  const canonical = /^(.+?)(?: \(((?:18|19|20)\d{2})\))?(?: S\d{1,2}E\d{1,3})?$/i.exec(stem(subtitleSearchText(asset.renameBase)));
  const years = [...fileStem.matchAll(/(?:^|[ ._(\[]+)((?:18|19|20)\d{2})(?=[ ._)\]]|$)/g)];
  const dated = years.length === 1 ? years[0] : undefined;
  const episodic = /^(.+?)[ ._-]+S\d{1,2}E\d{1,3}(?=[ ._-]|$)/i.exec(fileStem);
  const title = subtitleSearchText(asset.subtitleTitle) || subtitleSearchText(canonical?.[1]) || subtitleSearchText(episodic?.[1] || (dated && fileStem.slice(0, dated.index))).replace(/[._]+/g, ' ');
  if (!title) return;
  const aliases = Array.isArray(stored?.aliases) ? [...new Set(stored.aliases.slice(0, 2).map(subtitleSearchText).filter(value => value && value !== title))] : [];
  const episodes = [stored?.episode, episodeNumber(fileStem), episodeNumber(currentStem)].filter(value => value !== undefined);
  const seasons = [asset.subtitleSeason, seasonNumber(fileStem), seasonNumber(currentStem)].filter(value => value !== undefined);
  const series = typeof asset.series === 'boolean' ? asset.series : ['tv', 'anime', 'motion-comic'].includes(asset.category) || episodes.length > 0;
  const [episode] = episodes, [season] = seasons;
  if (series && (!episodes.length || !seasons.length || episodes.some(value => !Number.isInteger(value) || value < 1 || value > 999 || value !== episode)
    || seasons.some(value => !Number.isInteger(value) || value < 1 || value > 99 || value !== season))) return;
  const legacyYear = !stored && (!series || season === 1) ? subtitleSearchYear(canonical?.[2]) || subtitleSearchYear(dated?.[1]) : '';
  const year = subtitleSearchYear(stored?.year) || legacyYear;
  const catalogTmdb = Number(/^tmdb:(?:movie|tv):([1-9]\d{0,9})$/.exec(asset.catalogId || '')?.[1]);
  const tmdbId = subtitleSearchTmdbId(catalogTmdb) ? catalogTmdb : stored?.tmdbId;
  const imdbId = typeof stored?.imdbId === 'string' && /^tt\d{7,12}$/.test(stored.imdbId) ? stored.imdbId : undefined;
  return { title, aliases, ...(year ? { year } : {}), series, ...(series ? { season, episode } : {}),
    ...(subtitleSearchTmdbId(tmdbId) ? { tmdbId } : {}), ...(imdbId ? { imdbId } : {}), ...(releaseName ? { releaseName } : {}) };
}

export function createQuark({ store, dataDir, request, searchRequest = networkRequest, defaultSearchApi = '',
  extendedSubtitles = {}, rangeRequest = request ?? requestQuarkMedia,
  onlineSubtitleLookup, assrtSubtitleLookup, openSubtitlesLookup, publicSubtitleLookup, subtitleMetadata, cachedSubtitleMetadata, now = Date.now } = {}) {
  if (!store?.meta || !store?.setMeta || typeof dataDir !== 'string') throw new TypeError('Quark requires store and dataDir');
  const driveRequest = request ?? requestQuarkDrive, mediaRequest = request ?? networkRequest;
  const parse = (key, fallback) => { try { const text = store.meta(key); return text && text.length <= 2 * 1024 * 1024 ? JSON.parse(text) : fallback; } catch { return fallback; } };
  const initial = parse('quark-settings-v1', {}), config = { ...defaults, installId: /^[a-f0-9]{32}$/.test(initial.installId || '') ? initial.installId : id() };
  for (const field of switches) if (typeof initial[field] === 'boolean') config[field] = initial[field];
  for (const [field, minimum, maximum] of [['retentionDays', 0, 365], ['maxDailyTransfers', 1, 100], ['maxDailyBytes', 1024 * 1024, DAILY_BYTES]]) if (Number.isSafeInteger(initial[field]) && initial[field] >= minimum && initial[field] <= maximum) config[field] = initial[field];
  if (typeof initial.searchApi === 'string' && initial.searchApi.length <= 2048) config.searchApi = initial.searchApi;
  if (/^[a-f0-9]{64}$/.test(initial.account?.id || '') && ['iv', 'tag', 'ciphertext'].every(field => typeof initial.account[field] === 'string' && initial.account[field].length <= 16384)) config.account = { id: initial.account.id, iv: initial.account.iv, tag: initial.account.tag, ciphertext: initial.account.ciphertext };
  const subtitleLookups = { subtitleProvider: onlineSubtitleLookup, assrtSubtitleProvider: assrtSubtitleLookup, openSubtitlesProvider: openSubtitlesLookup };
  for (const { field } of subtitleProviders) {
    const record = initial[field];
    if (['iv', 'tag', 'ciphertext'].every(part => typeof record?.[part] === 'string' && record[part].length > 0 && record[part].length <= 512)) {
      const { iv, tag, ciphertext } = record;
      config[field] = { iv, tag, ciphertext };
    }
  }
  if (store.meta('quark-transfer-default-100-v1') !== '1') {
    if (initial.maxDailyTransfers === 10) { config.maxDailyTransfers = initial.maxDailyTransfers = 100; store.setMeta('quark-settings-v1', JSON.stringify(initial)); }
    store.setMeta('quark-transfer-default-100-v1', '1');
  }
  if (store.meta('quark-transfer-bytes-3tb-v1') !== '1') {
    if (initial.maxDailyBytes === 20 * GIB) { config.maxDailyBytes = initial.maxDailyBytes = DAILY_BYTES; store.setMeta('quark-settings-v1', JSON.stringify(initial)); }
    store.setMeta('quark-transfer-bytes-3tb-v1', '1');
  }
  const savedRegistry = parse('quark-registry-v1', {});
  const folderName = value => typeof value === 'string' && new RegExp('^VipVideo-' + config.installId + '(?:-[a-f0-9]{32})?$').test(value);
  const validHistory = folder => folder.retired === undefined || Array.isArray(folder.retired) && folder.retired.length <= 16 && folder.retired.every(entry => entry && folderName(entry.name) && validFid(entry.fid) && entry.fid !== folder.fid && entry.retired === undefined) && new Set(folder.retired.map(entry => entry.fid)).size === folder.retired.length;
  const folders = Object.fromEntries(Object.entries(savedRegistry.folders || {}).filter(([account, folder]) => /^[a-f0-9]{64}$/.test(account) && folderName(folder?.name) && (!folder.fid || validFid(folder.fid))).map(([account, folder]) => [account, { ...folder, ...(!validHistory(folder) ? { invalidHistory: true } : {}) }]));
  const registry = { folders, assets: Array.isArray(savedRegistry.assets) ? savedRegistry.assets.filter(asset => /^[a-f0-9]{32}$/.test(asset.id || '') && /^[a-f0-9]{64}$/.test(asset.account || '') && asset.managed === true && validFid(asset.parent) && typeof asset.name === 'string' && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= 100 * GIB && ['saving', 'ready', 'recycling', 'purging', 'deleted'].includes(asset.status) && (asset.status === 'saving' || validFid(asset.fid))).slice(0, 1000) : [], lastCleanup: savedRegistry.lastCleanup || null };
  for (const asset of registry.assets) if (asset.subtitles !== undefined) {
    const rows = asset.subtitles;
    if (!Array.isArray(rows) || rows.length > SUBTITLE_LIMIT || rows.some(row => !row || !/^[a-f0-9]{32}$/.test(row.id || '') || !/^[a-f0-9]{64}$/.test(row.source || '') || row.parent !== asset.parent || typeof row.name !== 'string' || name(row.name) !== row.name || subtitleType(row.name) !== row.type || !Number.isSafeInteger(row.size) || row.size <= 0 || row.size > SUBTITLE_BYTES || !['queued', 'saving', 'ready', 'recycling', 'purging', 'deleted'].includes(row.status) || !['queued', 'saving'].includes(row.status) && !validFid(row.fid)) || new Set(rows.map(row => row.id)).size !== rows.length || new Set(rows.filter(row => row.fid).map(row => row.fid)).size !== rows.filter(row => row.fid).length || rows.some(row => row.fid && row.fid === asset.fid)) {
      asset.subtitleRegistryInvalid = true; asset.subtitles = [];
    }
  }
  const shares = new Map(), candidates = new Map(), searches = new Map(), searchFlights = new Map(), prepareFlights = new Map();
  const subtitleChoices = new Map(), latestChoice = new WeakMap();
  const extensions = ['fingerprint', 'chinese', 'subsense'].filter(id => typeof extendedSubtitles[id] === 'function');
  const subtitleHealth = new Map();
  const subtitleCache = createSubtitleCache({ store, encrypt, decrypt });
  const downloads = new Map(), retryAfter = new Map();
  let downloadTail = Promise.resolve(), downloadController = new AbortController();
  function cancelDownloads() {
    downloadController.abort();
    downloadController = new AbortController();
    downloads.clear(); retryAfter.clear(); subtitleChoices.clear(); subtitleHealth.clear();
  }
  let cookie = '', loaded = false, unlocking, key, epoch = 0, active = 0, tail = Promise.resolve(), timer, started = false, stopped = false, stopPromise, lastError = '';
  const waiters = [], jobs = new Set();
  const persist = () => { store.setMeta('quark-settings-v1', JSON.stringify(config)); store.setMeta('quark-registry-v1', JSON.stringify(registry)); };
  const serialize = operation => { const job = tail.then(operation, operation); tail = job.catch(() => {}); return job; };
  const error = value => { lastError = publicReason(value).slice(0, 180); return lastError; };
  async function encryptionKey(create = false) {
    if (key) return key;
    const path = resolve(dataDir, 'quark.key');
    try { const stat = await lstat(path); if (!stat.isFile() || stat.isSymbolicLink()) throw failure('夸克密钥必须是独立普通文件', 503); key = await readFile(path); } catch (cause) {
      if (cause.code !== 'ENOENT' || !create) throw failure('夸克加密密钥缺失，请恢复备份或重新配置账号', 503);
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const generated = randomBytes(32);
      try { const file = await open(path, 'wx', 0o600); try { await file.writeFile(generated); } finally { await file.close(); } key = generated; } catch (cause) { if (cause.code !== 'EEXIST') throw failure('无法安全保存夸克加密密钥', 503); const stat = await lstat(path); if (!stat.isFile() || stat.isSymbolicLink()) throw failure('夸克密钥必须是独立普通文件', 503); key = await readFile(path); }
    }
    if (key.length !== 32) { key = undefined; throw failure('夸克加密密钥格式无效', 503); }
    await chmod(path, 0o600);
    return key;
  }
  async function encrypt(value, aad) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', await encryptionKey(true), iv);
    cipher.setAAD(Buffer.from(aad));
    return { iv: iv.toString('base64'), ciphertext: Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]).toString('base64'), tag: cipher.getAuthTag().toString('base64') };
  }
  async function decrypt(record, aad) {
    const decipher = createDecipheriv('aes-256-gcm', await encryptionKey(), Buffer.from(record.iv, 'base64'));
    decipher.setAAD(Buffer.from(aad)); decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(record.ciphertext, 'base64')), decipher.final()]).toString('utf8');
  }
  async function unlock() {
    if (loaded) return cookie;
    if (unlocking) return unlocking;
    const account = config.account, generation = epoch;
    unlocking = (async () => {
      if (!account) { loaded = true; return ''; }
      try {
        const decoded = cookieInput(await decrypt(account, ACCOUNT_AAD));
        if (generation === epoch) { cookie = decoded; loaded = true; }
      } catch { if (generation === epoch) { cookie = ''; loaded = true; lastError = '无法解密夸克账号，请恢复 quark.key 或重新配置账号'; } }
      return cookie;
    })().finally(() => { unlocking = undefined; });
    return unlocking;
  }
  async function limited(operation) {
    if (active >= 2) { if (waiters.length >= 64) throw failure('夸克请求繁忙，请稍后重试', 429); await new Promise(resolve => waiters.push(resolve)); } else active++;
    try { return await operation(); } finally { const next = waiters.shift(); if (next) next(); else active--; }
  }
  async function api(path, { method = 'GET', body, query = {}, credentials = '', guard, beforeSend, onResponseHeaders, userAgent = UA, signal, timeout: budget = 8000 } = {}) {
    signal?.throwIfAborted();
    return limited(async () => {
      if (stopped) throw failure('夸克服务正在关闭', 503);
      signal?.throwIfAborted();
      guard?.();
      beforeSend?.();
      const savingShare = path === '/share/sharepage/save';
      const target = new URL((savingShare ? SAVE_API : API) + path); target.search = new URLSearchParams({ pr: 'ucpro', fr: 'pc', ...(savingShare ? { uc_param_str: '' } : {}), ...query }).toString();
      let response, timeout, onAbort, expired = false;
      const timeoutMs = Math.max(1, Math.min(8000, budget));
      try {
        const task = (async () => {
          response = await driveRequest(target.href, { method, body: body === undefined ? undefined : JSON.stringify(body), followRedirects: false, timeout: timeoutMs, signal, headers: { accept: 'application/json', 'content-type': 'application/json', referer: REFERER, 'user-agent': userAgent, ...(credentials ? { cookie: credentials } : {}) } });
          response.on('error', () => {});
          if (expired) { response.destroy(); throw failure('夸克接口请求超过8秒', 504); }
          if (response.finalUrl && new URL(response.finalUrl).origin !== target.origin) throw failure('夸克接口返回了非官方目标，已停止请求');
          if (response.statusCode !== 200) {
            if (savingShare && (response.statusCode < 200 || response.statusCode >= 300)) {
              let rejected; try { rejected = JSON.parse(await readText(response, 64 * 1024)); } catch { /* Unrecognized error bodies retain the original HTTP failure. */ }
              signal?.throwIfAborted(); guard?.();
              if (rejected?.code === 41017) throw Object.assign(failure('无法转存自己分享的文件，请选择其他分享来源', 400), { quarkUpstreamStatus: response.statusCode, quarkUpstreamCode: 41017, quarkSaveRejected: rejected.task_id === undefined && rejected.data?.task_id === undefined && rejected.data?.save_as === undefined });
            }
            throw responseFailure(response.statusCode);
          }
          const json = JSON.parse(await readText(response, 1024 * 1024));
          signal?.throwIfAborted(); guard?.();
          if (json.code !== 0 || Number(json.status || 200) >= 400) throw responseFailure(Number(json.status || 200), json.code, response.statusCode);
          if (['/file/download', '/file/v2/play'].includes(path) && credentials) { onResponseHeaders?.(response.headers); guard?.(); }
          return json;
        })();
        return await Promise.race([task, new Promise((_, reject) => {
          onAbort = () => { expired = true; response?.destroy(); reject(failure('夸克分享检查已取消或超时', 504)); };
          signal?.addEventListener('abort', onAbort, { once: true });
          if (signal?.aborted) { onAbort(); return; }
          timeout = setTimeout(() => { expired = true; response?.destroy(); reject(failure('夸克接口请求超时（最多8秒）', 504)); }, timeoutMs);
        })]);
      } catch (cause) {
        if (cause?.quarkSafe) throw cause;
        const issue = cause && catalogTransportIssue(cause);
        throw failure(issue ? `夸克接口连接失败（${issue}），请稍后重试` : '夸克接口连接失败，请稍后重试');
      }
      finally { expired = true; clearTimeout(timeout); if (onAbort) signal?.removeEventListener('abort', onAbort); response?.destroy(); }
    });
    function responseFailure(status, code, httpStatus = status) {
      const cause = status === 401 ? accountFailure(credentials ? '夸克登录验证未通过，请在设置中更新网页登录 Cookie' : '此夸克分享需要登录，请在设置中连接并启用夸克账号')
        : status === 403 ? failure('夸克接口拒绝访问（403），可能存在分享权限或访问限制，请到夸克官方页面确认', 403)
          : status === 429 ? failure('夸克请求过于频繁（429），请稍后重试', 429)
            : failure(path.startsWith('/share/sharepage/') ? '夸克分享暂时不可读取，可能已失效、需要提取码或受访问限制，请打开公开分享确认' : '夸克接口暂时不可用，请稍后重试');
      if (Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) cause.quarkUpstreamStatus = httpStatus;
      if (Number.isInteger(status) && status >= 400 && status <= 599) cause.quarkResponseStatus = status;
      if (Number.isSafeInteger(code)) cause.quarkUpstreamCode = code;
      return cause;
    }
  }
  async function verify(value) {
    const profile = await api('/config', { credentials: value });
    const root = await api('/file/sort', { credentials: value, query: { pdir_fid: '0', _page: '1', _size: '1', _fetch_total: '1' } });
    if (!Array.isArray(root.data?.list)) throw accountFailure('未能确认夸克账号登录状态');
    return accountId(profile, root, value);
  }
  async function snapshot() {
    const value = await unlock();
    if (!config.enabled || !value || !config.account?.id) throw accountFailure('请先在设置中连接并启用夸克账号');
    return { cookie: value, account: config.account.id, epoch };
  }
  const current = context => {
    if (stopped || !config.enabled || context.epoch !== epoch || config.account?.id !== context.account) throw failure('夸克账号已变更或服务正在关闭，操作已取消', 409);
    if (context.valid) { try { if (context.valid() !== true) throw failure('影片观看授权已失效，已取消夸克操作', 409); } catch (cause) { throw failure('影片观看授权已失效，已取消夸克操作', [401, 403, 409].includes(cause.status) ? cause.status : 409); } }
  };
  const auth = (context, path, options = {}) => { current(context); return api(path, { ...options, credentials: context.cookie, guard: () => current(context) }); };
  const shareValidator = createQuarkShareValidator({ now, isVideo: video, isDirectory: directory, read: async (path, options) => {
    const generation = epoch;
    const context = config.enabled && config.account ? await snapshot() : undefined;
    if (context) return auth(context, path, options);
    return api(path, { ...options, guard: () => { if (generation !== epoch) throw failure('夸克账号已变更，分享检查已取消', 409); } });
  } });
  const publicAsset = (asset, reused = false) => ({ assetId: asset.id, name: asset.name, category: asset.category || '', status: asset.status === 'ready' ? 'ready' : 'pending', saved: asset.status === 'ready', reused,
    position: Number.isFinite(asset.position) && asset.position >= 0 && asset.position <= 86400 ? asset.position : 0,
    duration: Number.isFinite(asset.duration) && asset.duration > 0 && asset.duration <= 86400 ? asset.duration : 0,
    ...(asset.subtitleReason ? { subtitleReason: name(asset.subtitleReason).slice(0, 180) } : {}),
    ...(asset.renameReason ? { renameReason: name(asset.renameReason).slice(0, 180) } : {}),
    ...(asset.status === 'ready' ? {} : { reason: asset.task ? '转存任务仍在处理，请稍后重试' : '上次转存响应不确定，为避免重复转存请稍后检查专用目录' }) });
  const findAsset = (assetId, context) => { const asset = registry.assets.find(value => value.id === assetId && value.account === context.account && value.managed === true); if (!asset) throw failure('未找到已登记的夸克视频', 404); if (asset.parent !== registry.folders[context.account]?.fid) throw failure('视频不在当前专用目录，已停止操作', 409); return asset; };
  function searchUrl(value) {
    if (value === SIDECAR && searchRequest !== networkRequest) return value;
    try { const url = validateUrl(value); if (!url.hostname.includes('.') && !url.hostname.includes(':')) throw failure('公开搜索地址必须是公网域名或地址', 400); return url.href; }
    catch { throw failure('公开搜索地址不符合安全限制', 400); }
  }
  async function settings() {
    const value = await unlock();
    return { ...Object.fromEntries(Object.keys(defaults).map(field => [field, config[field]])), searchApi: config.searchApi || defaultSearchApi, configured: !!value,
      ...Object.fromEntries(subtitleProviders.map(({ field }) => [`${field}Configured`, !!config[field]])),
      ...(extensions.length ? { subtitleServices: extensions.map(id => ({ id, state: config.enabled && config.autoDownloadSubtitles
        ? subtitleHealth.get(id) || 'ready' : 'disabled' })) } : {}),
      account: { connected: !!value, label: value ? '已连接账号' : '未连接' }, managedFiles: registry.assets.filter(asset => asset.account === config.account?.id && asset.parent === registry.folders[config.account?.id]?.fid && asset.status !== 'deleted').reduce((count, asset) => count + 1 + (asset.subtitles || []).filter(row => !['queued', 'deleted'].includes(row.status)).length, 0), lastCleanup: registry.lastCleanup, lastError };
  }
  function schedule() {
    clearTimeout(timer); timer = undefined;
    if (started && !stopped && config.cleanupEnabled && config.enabled && config.account) {
      const previous = Number(registry.lastCleanup?.at), due = Number.isFinite(previous) && previous > 0 && previous <= now() ? previous + DAY : now();
      timer = setTimeout(() => { timer = undefined; cleanup().catch(cause => { error(cause); schedule(); }); }, Math.max(5000, Math.min(DAY, due - now())));
      timer.unref?.();
    }
  }
  async function configure(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw failure('夸克设置格式无效', 400);
    const next = { ...config }, providerUpdates = [];
    for (const provider of subtitleProviders) {
      const { field, input: keyField, key } = provider;
      delete next[field];
      if (!Object.hasOwn(input, keyField)) continue;
      const apiKey = typeof input[keyField] === 'string' ? input[keyField].trim() : undefined;
      if (apiKey !== '' && (apiKey === undefined || !key.test(apiKey))) throw failure('字幕 API 密钥格式无效', 400);
      providerUpdates.push({ ...provider, apiKey, prior: config[field] });
    }
    for (const field of switches) if (Object.hasOwn(input, field)) { if (typeof input[field] !== 'boolean') throw failure('夸克开关设置无效', 400); next[field] = input[field]; }
    for (const [field, minimum, maximum] of [['retentionDays', 0, 365], ['maxDailyTransfers', 1, 100], ['maxDailyBytes', 1024 * 1024, DAILY_BYTES]]) if (Object.hasOwn(input, field)) { if (!Number.isSafeInteger(input[field]) || input[field] < minimum || input[field] > maximum) throw failure('夸克容量或保留期设置无效', 400); next[field] = input[field]; }
    if (Object.hasOwn(input, 'searchApi')) { if (typeof input.searchApi !== 'string' || input.searchApi.length > 2048) throw failure('公开搜索地址无效', 400); next.searchApi = input.searchApi ? searchUrl(input.searchApi) : ''; }
    let generation = epoch, nextCookie;
    if (Object.hasOwn(input, 'cookie')) {
      nextCookie = cookieInput(input.cookie); generation = ++epoch;
      candidates.clear(); shareValidator.clear();
      const account = await verify(nextCookie);
      if (generation !== epoch) throw failure('账号配置已被更新，本次验证已取消', 409);
      next.account = { id: account, ...await encrypt(nextCookie, ACCOUNT_AAD) };
      if (generation !== epoch) throw failure('账号配置已被更新，本次验证已取消', 409);
    }
    for (const update of providerUpdates) if (update.apiKey) update.record = await encrypt(update.apiKey, update.aad);
    if (generation !== epoch || providerUpdates.some(update => update.prior !== config[update.field])) throw failure('夸克设置已被更新，本次保存已取消', 409);
    for (const { field, record } of providerUpdates) {
      if (record) config[field] = record;
      else delete config[field];
    }
    if (nextCookie !== undefined) { cookie = nextCookie; loaded = true; }
    if (nextCookie !== undefined || providerUpdates.length || next.enabled !== config.enabled || next.autoDownloadSubtitles !== config.autoDownloadSubtitles) cancelDownloads();
    Object.assign(config, next); searches.clear(); shareValidator.clear(); lastError = ''; persist(); schedule(); return settings();
  }
  async function clearAccount() {
    epoch++; cookie = ''; loaded = true; delete config.account; config.enabled = false; config.autoSave = false; config.cleanupEnabled = false;
    candidates.clear(); searches.clear(); cancelDownloads(); shareValidator.clear();
    persist(); schedule(); return settings();
  }
  function addShare(info, link, label) {
    const parsed = share(link?.url || link, link?.password || link?.pwd || ''); if (!parsed) return null;
    const publishedAt = Number.isSafeInteger(link?.publishedAt) && link.publishedAt >= 0 && link.publishedAt <= now() + DAY ? link.publishedAt : undefined;
    const passwordAt = Number.isSafeInteger(link?.passwordAt) && link.passwordAt >= 0 && link.passwordAt <= (publishedAt ?? 0) ? link.passwordAt : publishedAt ?? 0;
    const duplicate = [...shares.values()].find(value => value.detail === info.key && value.pwdId === parsed.pwdId && (value.folder || '0') === parsed.folder);
    const row = duplicate || { id: id(), detail: info.key, ...parsed };
    if (!duplicate || !row.name || publishedAt !== undefined && publishedAt > (row.publishedAt ?? -1)) row.name = name(label || link?.name || link?.title) || info.title;
    if (parsed.password && (!row.password || passwordAt > (row.passwordAt ?? -1))) { row.password = parsed.password; row.url = parsed.url; row.passwordAt = passwordAt; }
    if (publishedAt !== undefined && publishedAt > (row.publishedAt ?? -1)) row.publishedAt = publishedAt;
    row.expires = now() + 10 * 60000; shares.set(row.id, row);
    while (shares.size > 128) shares.delete(shares.keys().next().value);
    return { id: row.id, name: row.name, url: row.url, ...(row.publishedAt === undefined ? {} : { publishedAt: row.publishedAt }) };
  }
  async function lookupResources(detail, options = {}) {
    const info = detailInfo(detail, options), rows = new Map(), unverified = new Map(), generation = epoch;
    const qasTelegram = options.qasTelegram === true;
    const cacheKey = info.key + ':' + providedScope(detail) + (qasTelegram ? ':qas' : '');
    const cached = searches.get(cacheKey), force = (options.webSearch === true || qasTelegram) && options.poll !== true;
    const roundPaths = new Set(cached?.expires > now() && !force ? cached.roundPaths || [] : []);
    if (force && cached?.expires > now()) cached.roundPaths = [];
    const provided = detail.quarkShares || detail.meta?.quarkShares || [];
    for (const link of (Array.isArray(provided) ? provided : [provided]).slice(0, 20)) {
      const label = name(link?.work_title || link?.name || link?.title);
      if (label && classifyQuarkCandidate(label, { title: info.searchTitle, aliases: info.aliases, year: info.year }) === 'unrelated') continue;
      const parsed = share(link?.url || link, link?.password || link?.pwd || ''); if (!parsed) continue;
      const target = new URL(parsed.url), path = target.pathname + target.hash;
      const historical = cached?.expires > now() && cached.rows.some(row => { const saved = new URL(row.url); return saved.pathname + saved.hash === path; });
      if (!historical && !roundPaths.has(path) && roundPaths.size >= 30) continue;
      const row = addShare(info, link, label); if (row) { rows.set(row.id, row); if (!historical) roundPaths.add(path); }
    }
    let reason, pending = false, retryAfterMs, moreAvailable = false, channelProgress;
    // A slow search can outlive the negative validation cache. Keep its own
    // failed checks for polling only, never for a retry or a changed passcode.
    const checks = new Map();
    const previousChecks = options.poll === true && cached?.pending && cached.expires > now() ? cached.checks : undefined;
    if (cached && cached.expires > now()) {
      reason = cached.reason;
      if (!force) { channelProgress = cached.channelProgress; moreAvailable = !!cached.moreAvailable; }
    }
    if (cached && cached.expires > now() && cached.pending === true) { pending = true; retryAfterMs = cached.retryAfterMs; }
    if (cached && cached.expires > now()) for (const row of cached.rows) { const existing = shares.get(row.id); if (existing) { const fresh = addShare(info, existing, existing.name); rows.set(fresh.id, fresh); } }
    if (cached && cached.expires > now()) for (const row of cached.unverified || []) { const target = new URL(row.url); unverified.set(target.pathname + target.hash, row); }
    if (!cached || cached.expires <= now() || cached.pending === true || options.webSearch === true || options.poll === true || qasTelegram) {
      reason = undefined; pending = false;
      let response, timeout, expired = false;
      try {
        const configured = config.searchApi || defaultSearchApi;
        const target = configured ? new URL(searchUrl(configured)) : new URL('https://www.bing.com/search');
        if (configured) { target.searchParams.set('kw', info.searchTitle); target.searchParams.set('cloud_types', 'quark'); target.searchParams.set('res', 'results'); target.searchParams.set('conc', '2'); }
        else { target.searchParams.set('q', info.searchTitle + ' site:pan.quark.cn/s'); target.searchParams.set('format', 'rss'); }
        const knownShares = [], knownShareCodeDates = new Map();
        for (const { id } of rows.values()) {
          const row = shares.get(id);
          if (row?.detail !== info.key) continue;
          const url = new URL(row.url); url.search = '';
          knownShares.push(url.href);
          knownShareCodeDates.set(url.pathname + url.hash, row.password ? row.passwordAt ?? 0 : -1);
          if (knownShares.length >= 128) break;
        }
        const fetch = limited(async () => {
          if (expired) throw failure('公开夸克搜索超时', 504);
          if (qasTelegram) options.valid?.();
          response = await searchRequest(target.href, {
            method: 'GET', timeout: 8000, year: info.year, aliases: info.aliases, knownShares, knownShareCodeDates,
            webSearch: options.webSearch === true, forceRefresh: force, ...(qasTelegram ? { qasTelegram: true } : {}),
            ...(force && options.restart === true ? { restart: true } : {}),
            ...(options.poll === true ? { poll: true } : {}), headers: { accept: configured ? 'application/json' : 'application/rss+xml, application/xml' },
          });
          response.on('error', () => {});
          if (expired) { response.destroy(); throw failure('公开夸克搜索超时', 504); }
          if (response.statusCode !== 200) throw failure('公开夸克搜索暂不可用');
          return readText(response, 2 * 1024 * 1024);
        });
        const body = await Promise.race([fetch, new Promise((_, reject) => { timeout = setTimeout(() => { expired = true; response?.destroy(); reject(failure('公开夸克搜索超时', 504)); }, 8000); })]);
        let visited = 0;
        const collect = (link, forceUnverified = false) => {
          const parsed = share(link.url, link.password); if (!parsed) return;
          const target = new URL(parsed.url), path = target.pathname + target.hash, existing = [...rows.values()].some(row => { const saved = new URL(row.url); return saved.pathname + saved.hash === path; });
          let match = classifyQuarkCandidate(link.name, { title: info.searchTitle, aliases: info.aliases, year: info.year });
          if (forceUnverified && match === 'matched') match = 'unknown';
          if (match === 'matched' && (existing || roundPaths.has(path) || roundPaths.size < 30)) { const row = addShare(info, link, link.name); if (row) { rows.set(row.id, row); unverified.delete(path); if (!existing) roundPaths.add(path); } }
          else if (match === 'matched' && !qasTelegram) moreAvailable = true;
          else if (match === 'unknown' && !existing && (unverified.has(path) || unverified.size < 10)) unverified.set(path, { name: link.name || '未标注片名的分享', url: parsed.url });
        };
        const visit = (value, label = '', depth = 0, forceUnverified = false) => {
          if (++visited > 10000 || depth > 6) return;
          if (typeof value === 'string') { for (const match of value.replace(/&amp;/g, '&').matchAll(/https:\/\/pan\.quark\.cn\/s\/[a-z0-9]{6,32}(?:\?pwd=[a-z0-9]{1,16})?(?:#[^\s<>"'\])}]*)?/gi)) { if (++visited > 10000) break; collect({ url: match[0], name: label }, forceUnverified); } }
          else if (Array.isArray(value)) value.slice(0, 500).forEach(item => visit(item, label, depth + 1, forceUnverified));
          else if (value && typeof value === 'object') {
            const title = name(value.work_title || value.title || value.name || value.file_name) || label || name(value.note);
            if (!value.type || value.type === 'quark') collect({ url: value.url || value.link, password: value.password || '', passwordAt: value.passwordAt, name: title, publishedAt: value.publishedAt }, forceUnverified);
            for (const [field, item] of Object.entries(value).slice(0, 30)) if (['links', 'results', 'unverified', 'data', 'merged_by_type', 'quark', 'list'].includes(field)) visit(item, field === 'unverified' ? '' : title, depth + 1, forceUnverified || field === 'unverified');
          }
        };
        try {
          const result = JSON.parse(body);
          visit(result);
          if (typeof result?.reason === 'string') reason = name(result.reason);
          moreAvailable ||= result?.moreAvailable === true && !qasTelegram;
          if (result?.channelProgress) {
            const { attempted, total, failed } = result.channelProgress;
            if ([attempted, total, failed].every(Number.isSafeInteger) && failed >= 0 && failed <= attempted &&
                attempted <= total && total > 0 && total <= 128) channelProgress = { attempted, total, failed };
          }
          if (result?.pending === true) {
            pending = true;
            retryAfterMs = Number.isFinite(result.retryAfterMs) ? Math.min(5000, Math.max(500, result.retryAfterMs)) : 1500;
          }
        } catch { visit(body); }
        for (const key of rows.keys()) if (!shares.has(key)) rows.delete(key);
        if (pending || rows.size || unverified.size || !reason) searches.set(cacheKey, { rows: [...rows.values()], unverified: [...unverified.values()], roundPaths: [...roundPaths], checks, channelProgress, moreAvailable, ...(reason ? { reason } : {}), ...(pending ? { pending: true, retryAfterMs } : {}), expires: now() + 60000 });
        else searches.delete(cacheKey);
        while (searches.size > 64) searches.delete(searches.keys().next().value);
      } catch (cause) { reason = publicReason(cause); }
      finally { expired = true; clearTimeout(timeout); response?.destroy(); }
    }
    const inspect = resource => {
      const prior = previousChecks?.get(resource?.url);
      if (prior && prior.until > now() && !prior.entry.pending && prior.entry.status !== 'valid') {
        checks.set(resource.url, prior);
        return prior.entry;
      }
      let entry = shareValidator.inspect(resource);
      if (force && !entry.pending && (entry.status === 'valid' || options.restart === true)) {
        entry = shareValidator.inspect(resource, { force: true });
      }
      if (resource?.url) checks.set(resource.url, { entry, until: now() + 100000 });
      return entry;
    };
    const checked = [...rows.values()].map(row => ({ row, entry: inspect(shares.get(row.id)) }));
    const unknown = [...unverified.values()].map(row => ({ row, entry: inspect(share(row.url)) }));
    const checking = [...checked, ...unknown].filter(value => value.entry.pending);
    if (checking.length) {
      let wait;
      try { await Promise.race([Promise.allSettled(checking.map(value => value.entry.promise)), new Promise(resolve => { wait = setTimeout(resolve, 150); })]); }
      finally { clearTimeout(wait); }
    }
    const validationPending = [...checked, ...unknown].some(value => value.entry.pending);
    const valid = checked.filter(value => value.entry.status === 'valid').map(value => value.row);
    const validUnknown = unknown.filter(value => value.entry.status === 'valid').map(value => value.row);
    const hidden = [...checked, ...unknown].filter(value => !value.entry.pending && value.entry.status !== 'valid');
    if (stopped || generation !== epoch) throw failure('夸克账号已变更或服务正在关闭，分享检查已取消', 409);
    if (hidden.length) {
      const reasons = new Map();
      for (const { entry } of hidden) {
        const label = entry.reason || '分享暂时无法核验';
        reasons.set(label, (reasons.get(label) || 0) + 1);
      }
      const summary = [...reasons].map(([label, count]) => count + ' 条' + label).join('，');
      const message = '已隐藏 ' + hidden.length + ' 条分享（' + summary + '）';
      reason = (qasTelegram ? [reason, message] : [message, reason]).filter(Boolean).join('；');
    }
    if (validationPending) reason = [reason, '正在检查分享是否可访问并包含视频'].filter(Boolean).join('；');
    return { resources: valid.sort((a, b) => (b.publishedAt ?? -1) - (a.publishedAt ?? -1)), resourceSnapshot: true,
      ...(channelProgress ? { channelProgress } : {}), ...(moreAvailable ? { moreAvailable: true } : {}), ...(hidden.length ? { hiddenCount: hidden.length } : {}), ...(validUnknown.length ? { unverified: validUnknown } : {}), ...(reason ? { reason } : {}), ...(validationPending ? { validationPending: true } : {}), ...(pending || validationPending ? { pending: true, retryAfterMs: retryAfterMs || 1500 } : {}) };
  }
  async function resources(detail, options = {}) {
    const key = detailInfo(detail, options).key + ':' + providedScope(detail) + ':' + (config.searchApi || defaultSearchApi) + ':' + (options.qasTelegram === true ? 'qas' : options.webSearch === true ? 'web' : 'normal') + (options.poll === true ? ':poll' : '');
    if (searchFlights.has(key)) return structuredClone(await searchFlights.get(key));
    if (searchFlights.size >= 64) return { resources: [], reason: '公开夸克搜索繁忙，请稍后重试' };
    const job = lookupResources(detail, options).finally(() => searchFlights.delete(key)); searchFlights.set(key, job);
    return structuredClone(await job);
  }
  async function files(detail, options = {}) {
    const info = detailInfo(detail, options), resource = shares.get(options.shareId);
    if (!resource || resource.detail !== info.key || resource.expires <= now()) throw failure('分享资源已过期，请重新搜索', 404);
    const generation = epoch, context = config.enabled && config.account ? await snapshot() : undefined;
    if (context) context.valid = options.valid;
    const guard = () => {
      if (stopped || generation !== epoch) throw failure('夸克账号已变更或服务正在关闭，操作已取消', 409);
      if (context) current(context);
      else if (options.valid && options.valid() !== true) throw failure('影片观看授权已失效，已取消夸克操作', 409);
    };
    const read = (path, input) => context ? auth(context, path, input) : api(path, { ...input, guard });
    guard();
    const url = resource.url;
    try { return await listShareFiles(info, resource, read, guard); }
    catch (cause) {
      // Local selection expiry and viewer authorization do not describe the
      // share. A late response for an old passcode cannot revoke a new one.
      if (!stopped && generation === epoch && shares.get(resource.id) === resource && resource.url === url && resource.expires > now()
          && (cause?.quarkUpstreamStatus || cause?.quarkSafe && cause.status >= 500)) shareValidator.invalidate(resource);
      throw cause;
    }
  }
  async function listShareFiles(info, resource, read, guard) {
    const token = await read('/share/sharepage/token', { method: 'POST', body: { pwd_id: resource.pwdId, passcode: resource.password } });
    guard();
    if (typeof token.data?.stoken !== 'string' || !token.data.stoken || token.data.stoken.length > 4096) throw failure('夸克分享已失效或需要提取码');
    const queue = [{ fid: resource.folder || '0', path: [], depth: 0, page: 1 }], found = [], visited = new Set(), listings = new Map(); let requests = 1, truncated = false;
    while (queue.length && requests < 6) {
      const folder = queue.shift(), key = folder.fid + ':' + folder.page;
      if (visited.has(key)) { truncated = true; continue; } visited.add(key); requests++;
      const result = await readShareDirectory(read, resource.pwdId, token.data.stoken, folder);
      guard();
      const listing = listings.get(folder.fid) || { videos: [], subtitles: [], children: [], seen: new Set(), complete: false };
      listings.set(folder.fid, listing);
      if (result === null) { truncated = true; continue; }
      if (!Array.isArray(result.data?.list) || result.data.list.length > 100) throw failure('夸克分享目录格式无效');
      const previous = listing.seen.size;
      for (const row of result.data.list) {
        if (!validFid(row?.fid) || !name(row.file_name)) continue;
        if (resource.folder !== '0' && (row.pdir_fid !== undefined && row.pdir_fid !== folder.fid || directory(row) && row.fid === '0')) throw failure('所选分享目录的文件归属无法核验');
        if (listing.seen.has(row.fid)) continue;
        listing.seen.add(row.fid);
        const entry = { fid: row.fid, parent: folder.fid, name: name(row.file_name), path: folder.path, size: Number(row.size), token: row.share_fid_token, stoken: token.data.stoken, type: subtitleType(row.file_name) };
        if (!row.pdir_fid || row.pdir_fid === folder.fid) {
          if (video(row)) listing.videos.push(entry);
          else if (subtitleFile(row)) listing.subtitles.push(entry);
          else if (directory(row) && subtitleFolder(row.file_name)) listing.children.push(entry);
        }
        if (directory(row)) { if (folder.depth < 2) queue.push({ fid: row.fid, path: [...folder.path, name(row.file_name)], depth: folder.depth + 1, page: 1 }); else truncated = true; }
        else if (video(row)) {
          const old = [...candidates.values()].find(file => file.detail === info.key && file.share === resource.id && file.fid === row.fid);
          const file = { id: old?.id || id(), detail: info.key, share: resource.id, fid: row.fid, parent: folder.fid, name: name(row.file_name), path: folder.path, size: Number(row.size), token: row.share_fid_token, stoken: token.data.stoken, expires: now() + 10 * 60000 };
          candidates.set(file.id, file); found.push(file);
          while (candidates.size > 1000) candidates.delete(candidates.keys().next().value);
        }
      }
      if (listing.seen.size - previous !== result.data.list.length) { truncated = true; continue; }
      const page = shareDirectoryPage(folder, result.data.list.length, result.metadata?._total);
      listing.complete = page.complete === true;
      if (page.next) queue.push(page.next);
    }
    truncated ||= queue.length > 0 || [...listings.values()].some(listing => !listing.complete);
    const output = found.map(file => ({ id: file.id, name: file.name, size: Number.isSafeInteger(file.size) && file.size > 0 ? file.size : null, match: matches(info, file), episode: episodeNumber(file.name.replace(/\.[^.]+$/, '')) }));
    const unique = !truncated && output.filter(file => file.match).length === 1;
    for (const file of found) { file.listings = listings; file.automatic = unique && matches(info, file); file.autoScope = automaticScope(info); }
    return { files: output, truncated, ambiguous: truncated || output.filter(file => file.match).length !== 1 };
  }
  async function ownList(context, parent) {
    const output = [], seen = new Set(); let complete = false, expectedTotal;
    for (let page = 1; page <= 6; page++) {
      const result = await auth(context, '/file/sort', { query: { pdir_fid: parent, _page: String(page), _size: '100', _fetch_total: '1', fetch_all_file: '1', _sort: 'file_type:asc,updated_at:desc' } }); current(context);
      if (!Array.isArray(result.data?.list) || result.data.list.length > 100) throw failure('无法可靠核验夸克文件目录');
      if (result.data.list.some(row => validFid(row.fid) && seen.has(row.fid))) throw failure('夸克目录分页包含重复记录，已停止操作', 409);
      for (const row of result.data.list) if (validFid(row.fid)) seen.add(row.fid);
      output.push(...result.data.list);
      const rawTotal = result.metadata?._total, total = rawTotal === undefined ? undefined : Number(rawTotal);
      if (total !== undefined && (!(typeof rawTotal === 'number' || typeof rawTotal === 'string' && /^\d+$/.test(rawTotal)) || !Number.isSafeInteger(total) || total < output.length || expectedTotal !== undefined && total !== expectedTotal || !result.data.list.length && total > output.length)) throw failure('夸克目录分页数量不一致，已停止操作', 409);
      if (expectedTotal !== undefined && total === undefined) throw failure('夸克目录分页总数缺失，已停止操作', 409);
      expectedTotal = total;
      if (total === output.length || total === undefined && result.data.list.length < 100) { complete = true; break; }
    }
    return { list: output, complete };
  }
  async function ownedFolder(context, create = false) {
    current(context);
    let folder = registry.folders[context.account];
    if (!folder) folder = { name: 'VipVideo-' + config.installId, createdAt: now() };
    if (folder.invalidHistory || !validHistory(folder)) throw failure('夸克专用目录历史超过16项或记录无效，已停止操作', 409);
    const availableFid = fid => !(folder.retired || []).some(entry => entry.fid === fid) && !Object.entries(registry.folders).some(([account, entry]) => account !== context.account && (entry.fid === fid || Array.isArray(entry.retired) && entry.retired.some(old => old.fid === fid)));
    const root = await ownList(context, '0'); current(context);
    const matches = root.list.filter(row => directory(row) && row.file_name === folder.name && (!folder.fid || row.fid === folder.fid) && (!row.pdir_fid || row.pdir_fid === '0'));
    if (matches.length === 1 && validFid(matches[0].fid) && (folder.fid && !folder.mkdirStarted || folder.mkdirStarted && availableFid(matches[0].fid))) { folder.fid = matches[0].fid; delete folder.mkdirStarted; persist(); return folder; }
    if (!folder.fid && !folder.mkdirStarted && !(folder.retired?.length) && root.complete && !registry.assets.some(asset => asset.account === context.account)) {
      const previous = Object.entries(registry.folders).filter(([account, entry]) => account !== context.account && folderName(entry.name) && validFid(entry.fid) && !entry.mkdirStarted);
      const proved = previous.length === 1 && !previous[0][1].invalidHistory && validHistory(previous[0][1]) && root.list.filter(row => row.fid === previous[0][1].fid && row.file_name === previous[0][1].name && directory(row) && (row.pdir_fid === '0' || row.pdir_fid === 0));
      if (proved && proved.length === 1 && root.list.filter(row => row.file_name === previous[0][1].name).length === 1) {
        current(context);
        const [account, entry] = previous[0]; folder = { ...entry };
        const parents = new Set([folder.fid, ...(folder.retired || []).map(old => old.fid)]);
        for (const asset of registry.assets) if (asset.account === account && parents.has(asset.parent)) {
          asset.account = context.account;
          if (asset.deleteIntent?.account === account && asset.deleteIntent.parent === asset.parent && asset.deleteIntent.fid === asset.fid) asset.deleteIntent.account = context.account;
          for (const row of asset.subtitles || []) if (row.deleteIntent?.account === account && row.deleteIntent.parent === asset.parent && row.deleteIntent.fid === row.fid) row.deleteIntent.account = context.account;
        }
        delete registry.folders[account]; registry.folders[context.account] = folder; persist(); return folder;
      }
    }
    if (!create || folder.fid && !folder.mkdirStarted || !root.complete || root.list.some(row => row.file_name === folder.name)) {
      const reason = !root.complete ? '根目录列表超过核验范围，已停止操作'
        : matches.length > 1 ? '目录记录冲突，已停止操作'
          : folder.fid ? '已登记目录未找到或已改名、移动，请在夸克恢复原目录后重试'
            : matches.length ? '存在同名但未登记的目录，已停止操作' : '目录登记不完整，已停止操作';
      const cause = failure('无法确认本应用专用夸克目录：' + reason, 409);
      if (root.complete && folder.fid && !folder.mkdirStarted && !root.list.some(row => row.fid === folder.fid || row.file_name === folder.name)) { cause.code = 'QUARK_FOLDER_MISSING'; cause.message = '已登记目录未找到，可恢复专用目录后重试'; }
      throw cause;
    }
    if (!registry.folders[context.account]) { registry.folders[context.account] = folder; persist(); }
    if (!folder.mkdirStarted) {
      const created = await auth(context, '/file', { method: 'POST', body: { pdir_fid: '0', file_name: folder.name, dir_path: '', dir_init_lock: false }, beforeSend: () => { current(context); folder.mkdirStarted = true; persist(); } }); current(context);
      if (created.data?.fid !== undefined) { if (!validFid(created.data.fid) || !availableFid(created.data.fid)) throw failure('无法核验夸克创建目录的响应，目录标识与历史记录冲突', 409); folder.fid = created.data.fid; persist(); }
    }
    // Quark can acknowledge mkdir before its directory listing is updated; retry reads, never creation.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, attempt * 500)); current(context);
      const confirmed = await ownList(context, '0'), rows = confirmed.list.filter(row => directory(row) && row.file_name === folder.name && (!folder.fid || row.fid === folder.fid) && (!row.pdir_fid || row.pdir_fid === '0'));
      if (rows.length === 1 && validFid(rows[0].fid) && availableFid(rows[0].fid)) { folder.fid = rows[0].fid; delete folder.mkdirStarted; persist(); return folder; }
      if (rows.length) throw failure('无法确认本应用专用夸克目录：创建后的目录记录冲突，已停止操作', 409);
    }
    throw failure('夸克专用目录暂未可见，请稍后重试', 409);
  }
  async function repairFolder(options = {}) {
    return serialize(async () => {
      const context = await snapshot(); context.valid = typeof options?.valid === 'function' ? options.valid : undefined; current(context);
      const folder = registry.folders[context.account];
      if (folder?.fid && !folder.mkdirStarted) {
        try { await ownedFolder(context); }
        catch (cause) {
          current(context); if (cause.code !== 'QUARK_FOLDER_MISSING') throw cause;
          if ((folder.retired || []).length >= 16) throw failure('专用目录恢复历史已达16项，请先人工核验，已停止操作', 409);
          registry.folders[context.account] = { name: 'VipVideo-' + config.installId + '-' + id(), createdAt: now(), retired: [...(folder.retired || []), { name: folder.name, fid: folder.fid, createdAt: folder.createdAt, retiredAt: now() }] };
          persist(); await ownedFolder(context, true);
        }
      } else await ownedFolder(context, true);
      current(context); lastError = ''; return settings();
    });
  }
  function registeredFile(asset, record, parent, list) {
    if (parent !== asset.parent) throw failure('视频不在本应用专用目录，已停止操作', 409);
    const file = list.find(row => row.fid === record.fid);
    if (record.parent !== asset.parent || !file || !(record === asset ? video(file) : subtitleFile(file) && subtitleType(file.file_name) === record.type) || file.file_name !== record.name || Number(file.size) !== record.size || file.pdir_fid && file.pdir_fid !== parent) throw failure('无法核验本应用登记的单个视频或字幕，已停止操作', 409);
    return file;
  }
  function currentRegisteredFile(asset, record, parent, list) {
    if (record.renameAttempted && typeof record.renameTo === 'string' && name(record.renameTo) === record.renameTo && record.renameFrom === record.name) {
      const file = list.find(row => row.fid === record.fid);
      if (file?.file_name === record.renameTo) {
        const previous = record.name; record.name = record.renameTo;
        try { registeredFile(asset, record, parent, list); } catch (cause) { record.name = previous; throw cause; }
        delete record.renameTo; delete record.renameFrom; delete record.renameAttempted; delete record.renameWarning;
        if (!asset.renameWarning && !(asset.subtitles || []).some(row => row.renameWarning)) delete asset.renameReason;
        persist();
      }
    }
    return registeredFile(asset, record, parent, list);
  }
  async function ownedFile(context, asset, record = asset) {
    const folder = await ownedFolder(context), result = await ownList(context, folder.fid);
    return currentRegisteredFile(asset, record, folder.fid, result.list);
  }
  async function renameOwned(context, asset, record = asset) {
    if (!record.renameTo || record.status !== 'ready') return;
    const reason = record === asset ? '视频已转存，自动命名未完成，已保留现有文件，请刷新后确认' : '字幕已转存，自动命名未完成，已保留现有文件，请刷新后确认';
    try {
      if (record.renameAttempted) { await ownedFile(context, asset, record); return; }
      const folder = await ownedFolder(context), listing = await ownList(context, folder.fid); current(context);
      registeredFile(asset, record, folder.fid, listing.list);
      if (!listing.complete) {
        record.renameWarning = true; asset.renameReason = '目录未完整核验，已保留转存文件现有名称'; persist(); return;
      }
      const reserved = registry.assets.filter(row => row.account === asset.account && row.parent === asset.parent && row.status !== 'deleted').flatMap(row => [row, ...(row.subtitles || [])]).filter(row => row !== record && row.fid !== record.fid && row.status !== 'deleted').flatMap(row => [row.name, row.renameTo]).filter(value => typeof value === 'string');
      const sameName = (left, right) => left.normalize('NFKC').toLowerCase() === right.normalize('NFKC').toLowerCase();
      const occupied = target => listing.list.some(row => row.fid !== record.fid && typeof row.file_name === 'string' && sameName(row.file_name, target)) || reserved.some(value => sameName(value, target));
      if (occupied(record.renameTo)) {
        if (record === asset) {
          const base = record.renameBase || record.renameTo, extension = /\.[a-z0-9]{2,5}$/i.exec(base)?.[0];
          const stem = extension && base.slice(0, -extension.length);
          let target;
          if (stem) for (let version = 2; version <= 1000; version++) {
            const candidate = `${stem} [版本 ${version}]${extension}`;
            if (candidate.length <= 300 && !occupied(candidate)) { target = candidate; break; }
          }
          if (target) { record.renameBase ||= base; record.renameTo = target; persist(); }
          else { record.renameWarning = true; asset.renameReason = '无法分配不重名的视频名称，已保留转存文件现有名称'; persist(); return; }
        } else { record.renameWarning = true; asset.renameReason = '字幕目标名称已存在，已保留转存字幕现有名称'; persist(); return; }
      }
      if (record.renameTo === record.name) {
        delete record.renameTo; delete record.renameWarning;
        if (!asset.renameWarning && !(asset.subtitles || []).some(row => row.renameWarning)) delete asset.renameReason;
        persist(); return;
      }
      const target = record.renameTo;
      record.renameFrom = record.name; record.renameAttempted = true; reserveRegistration(); persist();
      try { await auth(context, '/file/rename', { method: 'POST', query: { uc_param_str: '' }, body: { fid: record.fid, file_name: target } }); } catch { current(context); }
      await ownedFile(context, asset, record); current(context);
      if (record.name !== target) { record.renameWarning = true; asset.renameReason = reason; persist(); }
    } catch { current(context); record.renameWarning = true; asset.renameReason = reason; persist(); }
  }
  const dailyBytes = (account, day) => registry.assets.filter(asset => asset.account === account).reduce((sum, asset) => sum + (asset.day === day && asset.status !== 'queued' ? asset.size : 0) + (asset.subtitles || []).reduce((bytes, row) => bytes + (row.day === day && row.status !== 'queued' ? row.size : 0), 0), 0);
  function reserveRegistration(record) {
    // Keep the existing 2 MiB registry decoder usable after task IDs and cleanup journals are added.
    const files = registry.assets.reduce((count, asset) => count + 1 + (asset.subtitles || []).length, 0) + (record ? 1 : 0);
    if (JSON.stringify(registry).length + (record ? JSON.stringify(record).length + 1 : 0) + files * 1024 + 8192 > 2 * 1024 * 1024) throw failure('夸克文件登记容量已满，请先清理已观看文件', 429);
  }
  async function matchingSubtitles(context, info, selected, resource) {
    const parent = selected.listings?.get(selected.parent);
    if (!parent) return [];
    const rows = [...parent.subtitles], uniqueMovie = parent.complete && parent.videos.length === 1 && parent.videos[0].fid === selected.fid;
    const episode = episodeNumber(selected.name.replace(/\.[^.]+$/, ''));
    const episodeRows = parent.videos.filter(row => episodeNumber(row.name.replace(/\.[^.]+$/, '')) === episode);
    const episodeScope = parent.complete && Number.isInteger(episode) && episodeRows.length === 1 && episodeRows[0].fid === selected.fid;
    let reads = 0;
    for (const child of parent.children.slice(0, 3)) {
      let listing = selected.listings.get(child.fid);
      if (!listing) {
        const result = await auth(context, '/share/sharepage/detail', { query: { pwd_id: resource.pwdId, stoken: selected.stoken, pdir_fid: child.fid, _page: '1', _size: '100', _fetch_total: '1', ver: '2', force: '0' } }); current(context); reads++;
        if (!Array.isArray(result.data?.list) || result.data.list.length > 100) throw failure('字幕目录格式无效');
        listing = { subtitles: result.data.list.filter(row => validFid(row.fid) && subtitleFile(row) && (!row.pdir_fid || row.pdir_fid === child.fid)).map(row => ({ fid: row.fid, parent: child.fid, name: name(row.file_name), path: [...selected.path, child.name], size: Number(row.size), type: subtitleType(row.file_name), token: row.share_fid_token, stoken: selected.stoken })) };
      }
      rows.push(...listing.subtitles);
      if (reads >= 3) break;
    }
    const seen = new Set();
    return rows.filter(row => {
      if (seen.has(row.fid) || !validFid(row.parent) || !Number.isSafeInteger(row.size) || row.size <= 0 || row.size > SUBTITLE_BYTES || typeof row.token !== 'string' || !row.token || row.token.length > 4096 || !matchingSubtitle(info, selected, row, uniqueMovie, episodeScope)) return false;
      seen.add(row.fid); return true;
    }).slice(0, SUBTITLE_LIMIT);
  }
  async function resumeSubtitle(context, asset, record) {
    if (record.status === 'ready') { await ownedFile(context, asset, record); await renameOwned(context, asset, record); return; }
    if (!record.task) throw failure('字幕转存响应不确定，请稍后检查专用目录');
    const result = await auth(context, '/task', { query: { task_id: record.task, retry_index: '0' } }); current(context);
    const fids = result.data?.save_as?.save_as_select_top_fids || result.data?.save_as?.save_as_top_fids;
    if (!Array.isArray(fids) || fids.length !== 1 || !validFid(fids[0]) || fids[0] === asset.fid || (asset.subtitles || []).some(row => row !== record && row.fid === fids[0])) throw failure('字幕转存尚未完成或响应无法核验');
    record.fid = fids[0]; await ownedFile(context, asset, record); current(context); record.status = 'ready'; persist(); await renameOwned(context, asset, record);
  }
  async function prepareSubtitles(context, info, selected, resource, asset, reused = false) {
    const changedTitle = asset.detailKey !== info.key || asset.catalogId !== info.catalogId;
    if (asset.status === 'ready' && changedTitle) {
      asset.detailKey = info.key;
      if (info.catalogId) asset.catalogId = info.catalogId;
      else delete asset.catalogId;
      persist();
    }
    if (asset.status !== 'ready') return publicAsset(asset, reused);
    asset.subtitleTitle = info.searchTitle; asset.series = info.series;
    if (Number.isInteger(info.season ?? info.titleSeason)) asset.subtitleSeason = info.season ?? info.titleSeason;
    else if (changedTitle) delete asset.subtitleSeason;
    const aliases = info.aliases.map(subtitleSearchText).filter(value => value && value.length <= 120);
    const episode = info.series && episodeNumber(info.selected?.name);
    const updated = { ...(aliases.length ? { aliases } : {}), ...(subtitleSearchYear(info.subtitleYear) ? { year: info.subtitleYear } : {}),
      ...(episode === null || Number.isInteger(episode) ? { episode } : {}), ...(subtitleSearchTmdbId(info.tmdbId) ? { tmdbId: info.tmdbId } : {}), ...(info.imdbId ? { imdbId: info.imdbId } : {}) };
    if (changedTitle || JSON.stringify(asset.subtitleContext) !== JSON.stringify(updated)) {
      asset.subtitleContext = updated;
      downloads.delete(asset); retryAfter.delete(asset.id);
    }
    let queuedSubtitle;
    try {
      if (asset.subtitleRegistryInvalid) throw failure('字幕登记无效，请先检查专用目录', 409);
      if (!asset.renameBase && !asset.renameAttempted) {
        const target = videoRename(info, { ...selected, name: asset.sourceName || selected.name });
        if (target) { await ownedFile(context, asset); current(context); asset.sourceName ||= selected.name; asset.renameBase = target; asset.renameTo ||= target; persist(); }
      }
      await renameOwned(context, asset);
      const matching = await matchingSubtitles(context, info, selected, resource); current(context);
      if (matching.length && asset.renameAttempted) await ownedFile(context, asset);
      for (const candidate of matching) {
        queuedSubtitle = undefined;
        const source = hash(resource.pwdId + ':' + candidate.fid);
        let record = (asset.subtitles || []).find(row => row.source === source && row.status !== 'deleted');
        if (record && record.status !== 'queued') {
          await resumeSubtitle(context, asset, record);
          const target = !asset.renameAttempted && subtitleRename(asset, candidate);
          if (record.status === 'ready' && !record.renameAttempted && target && record.renameBase !== target) {
            record.sourceName ||= candidate.name; record.renameBase = target; record.renameTo = target; persist();
            await renameOwned(context, asset, record);
          }
          continue;
        }
        if (!record && (asset.subtitles || []).length >= SUBTITLE_LIMIT) break;
        const day = new Date(now()).toISOString().slice(0, 10);
        if (dailyBytes(context.account, day) + candidate.size > config.maxDailyBytes) throw failure('字幕转存达到每日容量上限', 429);
        if (!record) {
          const target = !asset.renameAttempted && subtitleRename(asset, candidate);
          record = { id: id(), source, parent: asset.parent, name: candidate.name, sourceName: candidate.name, size: candidate.size, type: candidate.type, day, status: 'queued', ...(target ? { renameBase: target, renameTo: target } : {}) };
          reserveRegistration(record);
          queuedSubtitle = record; (asset.subtitles ||= []).push(record); persist();
        } else reserveRegistration();
        const response = await auth(context, '/share/sharepage/save', { method: 'POST', body: { fid_list: [candidate.fid], fid_token_list: [candidate.token], to_pdir_fid: asset.parent, pwd_id: resource.pwdId, stoken: candidate.stoken, pdir_fid: candidate.parent, scene: 'link' }, beforeSend: () => { current(context); record.day = day; record.status = 'saving'; persist(); } });
        if (validFid(response.data?.task_id)) { record.task = response.data.task_id; persist(); }
        await resumeSubtitle(context, asset, record);
      }
      delete asset.subtitleReason; persist();
    } catch (cause) { current(context); if (queuedSubtitle && cause.quarkSaveRejected && queuedSubtitle.status === 'saving' && !queuedSubtitle.task) asset.subtitles = asset.subtitles.filter(row => row !== queuedSubtitle); asset.subtitleReason = '字幕未全部就绪：' + publicReason(cause); persist(); }
    scheduleDownload(asset, context);
    return publicAsset(asset, reused);
  }
  // Only process a verified transfer or a file in the user's current detail view.
  // Serialize background work without holding up playback or other transfers.
  function scheduleDownload(asset, context, present = () => true) {
    if (!config.autoDownloadSubtitles || !asset.managed || asset.category === 'adult' || asset.status !== 'ready'
      || asset.subtitleRegistryInvalid || downloads.size >= 12 || downloads.has(asset) || retryAfter.get(asset.id) > now()
      || subtitleCache.describe(asset) || !subtitleSearchInfo(asset)
      || asset.subtitles?.some(row => row.status === 'ready' && present(row) && !forcedSubtitle(row)
        && [row.name, row.sourceName].some(value => subtitleLanguage(value) === 'zh'))) return false;
    const controller = downloadController, entry = {};
    downloads.set(asset, entry);
    const run = track(async () => {
      try {
        if (downloads.get(asset) !== entry || controller.signal.aborted || subtitleCache.describe(asset)) return;
        current(context);
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(55000)]);
        entry.active = onlineSubtitle(asset.id, { background: true, job: entry, valid: context.valid, signal });
        await entry.active;
      } catch {
        // A failed lookup must never mark a successful transfer as failed.
      } finally {
        if (downloads.get(asset) === entry) {
          downloads.delete(asset);
          if (!subtitleCache.describe(asset)) {
            retryAfter.set(asset.id, now() + 5 * 60000);
            while (retryAfter.size > 256) retryAfter.delete(retryAfter.keys().next().value);
          }
        }
      }
    });
    downloadTail = downloadTail.then(() => !stopped && run());
    return true;
  }
  async function subtitleAsset(assetId, options) {
    const context = await snapshot(); context.valid = typeof options.valid === 'function' ? options.valid : undefined; current(context);
    const asset = findAsset(assetId, context);
    context.valid = () => { options.visible?.(asset.category); return typeof options.valid === 'function' ? options.valid() : true; }; current(context);
    if (asset.status !== 'ready' || asset.subtitleRegistryInvalid) throw failure('夸克视频或字幕尚未就绪', 409);
    if (!options.background) { asset.leaseUntil = now() + 120000; asset.lastActivity = now(); persist(); }
    return { context, asset };
  }
  async function availableSubtitles(context, asset) {
    const pending = (asset.subtitles || []).filter(record => record.status === 'saving' && validFid(record.task)).slice(0, SUBTITLE_LIMIT);
    if (pending.length) await serialize(async () => {
      current(context);
      for (const record of pending) {
        if (record.status !== 'saving' || !validFid(record.task)) continue;
        try { await resumeSubtitle(context, asset, record); }
        catch (cause) { current(context); asset.subtitleReason = '字幕未全部就绪：' + publicReason(cause); persist(); }
      }
      current(context);
    });
    const folder = await ownedFolder(context), listing = await ownList(context, folder.fid), rows = [], known = new Set((asset.subtitles || []).map(row => row.fid));
    currentRegisteredFile(asset, asset, folder.fid, listing.list); current(context);
    for (const record of (asset.subtitles || []).filter(row => row.status === 'ready')) {
      try { currentRegisteredFile(asset, record, folder.fid, listing.list); rows.push(record); } catch (cause) { if (cause.status !== 409) throw cause; }
    }
    if ((asset.subtitles || []).some(row => ['queued', 'saving'].includes(row.status))) return rows;
    const videos = listing.list.filter(video), stem = asset.name.replace(/\.[^.]+$/, '');
    if (videos.filter(row => normalized(row.file_name.replace(/\.[^.]+$/, '')) === normalized(stem)).length !== 1) return rows;
    const title = name(asset.subtitleTitle) || stem.split(/[ ._-]+(?:s\d{1,2}[ ._-]*)?(?:episode|ep|e)[ ._-]*\d{1,3}(?!\d)/i)[0];
    const info = { title, searchTitle: title, series: typeof asset.series === 'boolean' ? asset.series : ['tv', 'anime', 'motion-comic'].includes(asset.category) || episodeNumber(stem) !== undefined, titleSeason: seasonNumber(stem), season: asset.subtitleSeason };
    const selected = { name: asset.name, path: [] }, original = { name: asset.sourceName || asset.name, path: [] }, episode = episodeNumber(stem), uniqueMovie = listing.complete && videos.length === 1;
    const episodeScope = listing.complete && Number.isInteger(episode) && videos.filter(row => episodeNumber(row.file_name.replace(/\.[^.]+$/, '')) === episode).length === 1;
    const lists = [{ parent: folder.fid, list: listing.list, path: [] }];
    for (const child of listing.list.filter(row => directory(row) && validFid(row.fid) && subtitleFolder(row.file_name) && (!row.pdir_fid || row.pdir_fid === folder.fid)).slice(0, 3)) {
      const childListing = await ownList(context, child.fid); current(context);
      lists.push({ parent: child.fid, list: childListing.list, path: [name(child.file_name)] });
    }
    for (const group of lists) for (const file of group.list) {
      if (rows.length >= SUBTITLE_LIMIT) break;
      if (!subtitleFile(file) || !validFid(file.fid) || known.has(file.fid) || file.pdir_fid && file.pdir_fid !== group.parent) continue;
      const record = { fid: file.fid, parent: group.parent, name: name(file.file_name), size: Number(file.size), type: subtitleType(file.file_name), path: group.path };
      if (record.name !== file.file_name || !Number.isSafeInteger(record.size) || record.size <= 0 || record.size > SUBTITLE_BYTES || !(matchingSubtitle(info, selected, record, uniqueMovie, episodeScope) || matchingSubtitle(info, original, record, uniqueMovie, episodeScope))) continue;
      // Later additions are readable attachments, never registrations granting cleanup permission.
      record.id = hash(JSON.stringify(['subtitle-attachment', context.account, asset.id, record.parent, record.fid, record.name, record.size])).slice(0, 32);
      rows.push(record); known.add(record.fid);
    }
    current(context); return rows;
  }
  async function subtitles(assetId, options = {}) {
    const { context, asset } = await subtitleAsset(assetId, options), rows = await availableSubtitles(context, asset);
    current(context); return rows.map(({ id, name, sourceName, type }) => {
      const language = subtitleLanguage(name) || subtitleLanguage(sourceName);
      return { id, name, type, ...(language ? { language } : {}) };
    });
  }
  function foundOnlineSubtitle(result) {
    const subtitle = result?.subtitle;
    if (result?.status !== 'found' || typeof subtitle?.name !== 'string' || !['srt', 'vtt', 'ass'].includes(subtitle.type)
      || typeof subtitle.content !== 'string' || !subtitle.content.length || Buffer.byteLength(subtitle.content) > SUBTITLE_BYTES
      || !hasChineseDialogue(subtitle.content, subtitle.type)) return;
    return { status: 'found', subtitle: { name: name(subtitle.name), type: subtitle.type, content: subtitle.content } };
  }
  function publishSubtitleChoices(owner, asset, rows) {
    const at = now();
    for (const [key, choice] of subtitleChoices) {
      if (choice.expires <= at || choice.owner === owner && choice.asset === asset) subtitleChoices.delete(key);
    }
    return rows.slice(0, SUBTITLE_CHOICE_LIMIT).map(({ label, load, language, provider }, index) => {
      const candidateId = id();
      subtitleChoices.set(candidateId, { owner, asset, stored: asset.subtitleContext, provider, load, expires: at + SUBTITLE_CHOICE_TTL });
      while (subtitleChoices.size > 128) subtitleChoices.delete(subtitleChoices.keys().next().value);
      return { id: candidateId, label: label || '字幕版本 ' + (index + 1), language, provider: provider.id };
    });
  }
  // One signed URL per lookup. The provider receives a bounded byte reader, never
  // the original URL, account credentials or access to a different asset.
  function fingerprintReader(context, asset, check, parentSignal) {
    let source, requests = 0, remaining = 96 * 1024;
    async function open(signal) {
      let cookies;
      const result = await auth(context, '/file/download', { method: 'POST', signal, userAgent: PLAYBACK_UA,
        query: { uc_param_str: '' }, body: { fids: [asset.fid] }, onResponseHeaders: headers => { cookies = headers?.['set-cookie']; } });
      check();
      const rows = Array.isArray(result.data) ? result.data : result.data?.list;
      if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.fid !== asset.fid || typeof rows[0].download_url !== 'string') throw failure('原文件标识无法核验');
      const url = validateUrl(rows[0].download_url);
      if (url.protocol !== 'https:' || url.port || !isQuarkHostname(url.hostname)) throw failure('原文件地址无法核验');
      return { url, cookie: mediaResponseCookie(context.cookie, cookies, url, now()) };
    }
    return async (start, end, localSignal) => {
      const signal = localSignal ? AbortSignal.any([parentSignal, localSignal]) : parentSignal;
      signal.throwIfAborted(); check();
      const length = end - start + 1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(asset.size) ||
        start < 0 || end >= asset.size || length <= 0 || length > remaining || ++requests > 8) throw failure('字幕指纹读取范围无效');
      remaining -= length;
      const { url, cookie } = await (source ??= open(signal));
      signal.throwIfAborted(); check();
      const response = await rangeRequest(url.href, { signal, timeout: 6000, followRedirects: false, addressFallback: true,
        headers: { cookie, 'user-agent': PLAYBACK_UA, referer: REFERER, 'accept-encoding': 'identity', range: `bytes=${start}-${end}` } });
      response.on('error', () => {});
      try {
        signal.throwIfAborted(); check();
        const header = key => response.headers?.[key];
        if (response.finalUrl && response.finalUrl !== url.href || !matchingRange(response.statusCode, header, start, end)
          || !header('content-range').endsWith('/' + asset.size) || (header('content-encoding') || 'identity') !== 'identity'
          || /(?:text\/|json|html)/i.test(header('content-type') || '')) throw failure('字幕指纹分段校验失败');
        const bytes = await readBuffer(response, length);
        signal.throwIfAborted(); check();
        if (bytes.length !== length) throw failure('字幕指纹数据不完整');
        return bytes;
      } finally { response.destroy(); }
    };
  }
  async function onlineSubtitle(assetId, options = {}) {
    options.signal?.throwIfAborted();
    const budget = extensions.length ? AbortSignal.timeout(48000) : undefined;
    const { context, asset } = await subtitleAsset(assetId, options);
    current(context); options.signal?.throwIfAborted();
    const providers = subtitleProviders.filter(({ field }) => config[field] && typeof subtitleLookups[field] === 'function')
      .map(provider => ({ ...provider, record: config[provider.field] }));
    const controller = downloadController;
    const download = config.autoDownloadSubtitles && asset.managed && asset.category !== 'adult';
    const preference = download ? { preferCompatible: true } : {};
    if (!providers.length && !download) return { status: 'unconfigured' };
    const info = subtitleSearchInfo(asset);
    if (!info) return { status: 'missing' };
    const stored = asset.subtitleContext;
    const check = () => {
      current(context); options.signal?.throwIfAborted();
      if (controller.signal.aborted || providers.some(({ field, record }) => config[field] !== record) || findAsset(assetId, context) !== asset || asset.status !== 'ready' || asset.subtitleContext !== stored) throw failure('字幕设置或影片已变更，已取消在线字幕搜索', 409);
    };
    const hasOwner = typeof options.owner === 'string' && /^[a-f0-9]{64}$/.test(options.owner);
    let joined, joinedChoices;
    if (download && !options.background) {
      const entry = downloads.get(asset);
      if (entry?.active) {
        // A foreground request still needs its own ownership check and session-scoped choices.
        joined = await entry.active.catch(() => undefined);
        joinedChoices = entry.choices;
        check();
      } else if (entry) downloads.delete(asset);
    }
    await ownedFile(context, asset); check();
    if (download && !options.refresh) {
      const subtitle = await subtitleCache.read(asset); check();
      if (subtitle) return { status: 'found', subtitle, cached: true };
    }
    if (extensions.length && joined) {
      // Reuse in-flight work, issuing fresh choice IDs only after verifying ownership.
      return { ...joined, ...(hasOwner && joinedChoices?.length
        ? { candidates: publishSubtitleChoices(options.owner, asset, joinedChoices) } : {}) };
    }
    if (budget?.aborted) return { status: 'unavailable' };
    let catalogId = asset.catalogId, catalogQuery, publicTitle, publicAliases = [];
    if (!validQuarkTitleId(catalogId) && asset.detailKey && typeof store.list === 'function') {
      const row = store.list('history').find(row => row.source === 'quark-library' && row.quarkAsset === assetId &&
        validQuarkTitleId(row.id) && row.title && detailInfo(row).key === asset.detailKey);
      catalogId = row?.id;
    }
    if (validQuarkTitleId(catalogId) && info.imdbId && typeof publicSubtitleLookup === 'function') {
      catalogQuery = { imdbId: info.imdbId, year: info.year, releaseName: info.releaseName, series: info.series,
        ...(info.series ? { season: info.season, episode: info.episode } : {}) };
    }
    if (validQuarkTitleId(catalogId) && (subtitleMetadata || cachedSubtitleMetadata)) {
      const timeout = AbortSignal.timeout(5500);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      let item = await Promise.race([
        Promise.resolve().then(() => subtitleMetadata?.(catalogId)).catch(() => null),
        new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true })),
      ]);
      check();
      if (!item && cachedSubtitleMetadata) {
        // The upstream metadata timeout can outlast the subtitle search budget.
        try { item = cachedSubtitleMetadata(catalogId); } catch { /* The configured sources can use existing release data. */ }
      }
      if (item?.source === 'quark-library' && item.id === catalogId && name(item.title) && (item.type === 'series' && info.series || item.type === 'movie' && !info.series)) {
        options.visible?.(item.category);
        const enriched = detailInfo(item);
        publicTitle = subtitleSearchText(enriched.searchTitle);
        if (!info.tmdbId && subtitleSearchTmdbId(enriched.tmdbId)) info.tmdbId = enriched.tmdbId;
        if (!info.imdbId && enriched.imdbId) info.imdbId = enriched.imdbId;
        info.aliases = [...new Set([item.englishTitle, item.originalTitle, ...info.aliases, item.title, ...enriched.aliases]
          .map(subtitleSearchText).filter(value => value && value !== info.title))].slice(0, 6);
        if (!info.year && subtitleSearchYear(enriched.subtitleYear)) info.year = enriched.subtitleYear;
        const years = Array.isArray(item.subtitleYears) ? item.subtitleYears.filter(subtitleSearchYear) : [];
        if (years.length) info.years = years.slice(0, 3);
        const titles = [...new Set([item.englishTitle, ...enriched.aliases.filter(value => /^[a-z0-9 .:!'-]+$/i.test(value)), item.originalTitle, item.title]
          .map(subtitleSearchText).filter(Boolean))];
        publicAliases = titles;
        if (titles.length && typeof publicSubtitleLookup === 'function') {
          catalogQuery = {
            catalogTitle: titles[0], catalogAliases: titles.slice(1),
            year: subtitleSearchYear(enriched.subtitleYear) || (!info.series ? info.year : undefined),
            years: info.series ? undefined : info.years, imdbId: enriched.imdbId || info.imdbId, releaseName: info.releaseName,
            series: info.series, ...(info.series ? { season: info.season, episode: info.episode } : {}),
          };
        }
      }
    }
    if (Number.isFinite(asset.duration) && asset.duration >= 60 && asset.duration <= 86400) info.duration = asset.duration;
    const statuses = new Set(), choices = [], links = [];
    let machineFallback;
    const alternatives = () => ({
      ...(hasOwner && choices.length ? { candidates: publishSubtitleChoices(options.owner, asset, choices) } : {}),
      ...(links.length ? { links } : {}),
    });
    async function finish(found) {
      if (download) {
        try { await subtitleCache.write(asset, found.subtitle, () => { check(); return true; }); }
        catch { /* Playback can still use the validated network response. */ }
        check();
      }
      return { ...found, ...alternatives() };
    }
    const includeCandidates = hasOwner || !!(extensions.length && options.job);
    if (options.job) options.job.choices = choices;
    function collectChoices(result, provider, apiKey) {
      if (!includeCandidates || !Array.isArray(result?.candidates)) return;
      const rows = [];
      for (const candidate of result.candidates.slice(0, 4)) {
        if (typeof candidate?.load !== 'function' || !['zh-Hans', 'zh-Hant', 'zh'].includes(candidate.language)) continue;
        const value = name(candidate.label).normalize('NFKC').slice(0, 180);
        const label = /[\/\\?&=<>]|(?:https?|file):|%[0-9a-f]{2}/iu.test(value) || apiKey && value.includes(apiKey) ? '' : value;
        rows.push({ label, load: candidate.load, language: candidate.language, provider });
      }
      if (provider.id === 'stremio') choices.splice(SUBTITLE_CHOICE_LIMIT - rows.length);
      choices.push(...rows);
    }
    // Additional services have no access to the user's subtitle API keys. Only
    // query them for eligible downloads and use catalogue data for title searches.
    if (download && extensions.length) {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(18000), ...(options.signal ? [options.signal] : [])]);
      const access = { signal, includeCandidates, ...preference, refresh: options.refresh === true };
      const title = publicTitle || (validQuarkTitleId(catalogId) && subtitleSearchText(asset.subtitleTitle));
      const remoteInfo = { ...info, title: title || '', aliases: publicAliases };
      const results = await Promise.all(extensions.map(async id => {
        try {
          if (id === 'fingerprint') {
            const readRange = fingerprintReader(context, asset, check, signal);
            return await extendedSubtitles[id](remoteInfo, { ...access, size: asset.size, readRange });
          }
          if (!validQuarkTitleId(catalogId) || (id === 'chinese' && !title)) return { status: 'noMetadata' };
          const query = { ...remoteInfo };
          if (id === 'subsense' && !query.imdbId) {
            if (catalogQuery && publicSubtitleLookup?.resolveId) {
              query.imdbId = await publicSubtitleLookup.resolveId(catalogQuery, signal);
              if (query.imdbId) catalogQuery.imdbId = query.imdbId;
            }
            if (!query.imdbId) return { status: 'noMetadata' };
          }
          signal.throwIfAborted(); check();
          return await extendedSubtitles[id](query, access);
        } catch { return { status: 'unavailable' }; }
      }));
      check();
      let best;
      for (const [index, result] of results.entries()) {
        const id = extensions[index], found = foundOnlineSubtitle(result);
        const status = found ? 'found' : ['missing', 'ambiguous', 'noMetadata'].includes(result?.status) ? result.status : 'unavailable';
        subtitleHealth.set(id, status);
        if (status === 'noMetadata') continue;
        if (includeCandidates && id === 'chinese' && Array.isArray(result?.links)) links.push(...result.links.slice(0, 3));
        if (found || status === 'ambiguous') {
          const candidates = [...(Array.isArray(result.candidates) ? result.candidates : [])];
          if (found && (best || result.possibleMachineTranslation) && result.selected) candidates.unshift(result.selected);
          collectChoices({ candidates }, { id, field: 'autoDownloadSubtitles', record: true });
        }
        if (found && result.possibleMachineTranslation) machineFallback = found;
        else if (found) best ??= found;
        else statuses.add(status);
      }
      if (best) return finish(best);
    }
    // Leave time to persist a validated fallback before the background job expires.
    const fallbackSignal = download && budget ? AbortSignal.any([controller.signal, budget,
      ...(machineFallback ? [AbortSignal.timeout(11000)] : []), ...(options.signal ? [options.signal] : [])]) : options.signal;
    for (const provider of providers) {
      if (fallbackSignal?.aborted) break;
      const { field, key, record, aad } = provider;
      try {
        const apiKey = await decrypt(record, aad); check();
        if (!key.test(apiKey)) { statuses.add('unavailable'); continue; }
        const result = await subtitleLookups[field](info, { apiKey, signal: fallbackSignal, ...preference,
          ...(options.refresh ? { refresh: true } : {}), ...(includeCandidates ? { includeCandidates: true } : {}) }); check();
        const found = foundOnlineSubtitle(result);
        if (found || result?.status === 'ambiguous') collectChoices(result, provider, apiKey);
        if (found) return finish(found);
        statuses.add(result?.status === 'missing' || result?.status === 'ambiguous' ? result.status : 'unavailable');
      } catch { check(); statuses.add('unavailable'); }
    }
    if (catalogQuery && !fallbackSignal?.aborted) {
      try {
        const result = await publicSubtitleLookup(catalogQuery, { signal: fallbackSignal, includeCandidates, ...preference,
          ...(options.refresh ? { refresh: true } : {}) }); check();
        const found = foundOnlineSubtitle(result);
        if (found || result?.status === 'ambiguous') {
          // Invalidate anonymous choices when online lookup is disabled, without sharing a key.
          const { field, record } = providers[0] || { field: 'autoDownloadSubtitles', record: true };
          collectChoices(result, { id: 'stremio', field, record });
          if (found) return finish(found);
        }
        statuses.add(result?.status === 'missing' || result?.status === 'ambiguous' ? result.status : 'unavailable');
      } catch { check(); statuses.add('unavailable'); }
    }
    if (machineFallback) return finish(machineFallback);
    const status = ['ambiguous', 'unavailable', 'missing'].find(value => statuses.has(value)) || 'missing';
    return { status, ...alternatives() };
  }
  async function chooseOnlineSubtitle(assetId, candidateId, options = {}) {
    options.signal?.throwIfAborted();
    const choice = subtitleChoices.get(candidateId);
    if (!choice || choice.expires <= now() || choice.asset.id !== assetId || choice.owner !== options.owner) return { status: 'expired' };
    const { field, record, key, aad } = choice.provider;
    if (config[field] !== record) return { status: 'expired' };
    if (choice.active) return { status: 'unavailable' };
    choice.active = true;
    latestChoice.set(choice.asset, choice);
    try {
      const { context, asset } = await subtitleAsset(assetId, options);
      const stillValid = () => {
        current(context); options.signal?.throwIfAborted();
        return latestChoice.get(asset) === choice && subtitleChoices.get(candidateId) === choice && choice.expires > now() && config[field] === record && asset === choice.asset
          && findAsset(assetId, context) === asset && asset.status === 'ready' && asset.subtitleContext === choice.stored;
      };
      if (!stillValid()) return { status: 'expired' };
      await ownedFile(context, asset);
      if (!stillValid()) return { status: 'expired' };
      const access = { signal: options.signal };
      if (key) {
        const apiKey = await decrypt(record, aad);
        if (!stillValid()) return { status: 'expired' };
        if (!key.test(apiKey)) return { status: 'unavailable' };
        access.apiKey = apiKey;
      }
      const result = await choice.load(access);
      if (!stillValid()) return { status: 'expired' };
      const found = foundOnlineSubtitle(result);
      if (found && config.autoDownloadSubtitles && asset.managed && asset.category !== 'adult') {
        try { await subtitleCache.write(asset, found.subtitle, stillValid, true); }
        catch { /* The selected subtitle can also be played without local storage. */ }
        if (!stillValid()) return { status: 'expired' };
      }
      return found || { status: result?.status === 'missing' ? 'missing' : 'unavailable' };
    } finally { choice.active = false; }
  }
  async function subtitle(assetId, subtitleId, options = {}) {
    const { context, asset } = await subtitleAsset(assetId, options);
    const record = (await availableSubtitles(context, asset)).find(row => row.id === subtitleId);
    if (!record) {
      const registered = (asset.subtitles || []).find(row => row.id === subtitleId && row.status === 'ready');
      if (registered) await ownedFile(context, asset, registered);
      throw failure('未找到当前视频可读取的字幕', 404);
    }
    current(context);
    let downloadCookies;
    const result = await auth(context, '/file/download', { method: 'POST', userAgent: PLAYBACK_UA, query: { uc_param_str: '' }, body: { fids: [record.fid] }, onResponseHeaders: headers => { downloadCookies = headers?.['set-cookie']; } }); current(context);
    const rows = Array.isArray(result.data) ? result.data : result.data?.list;
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0].fid !== record.fid || typeof rows[0].download_url !== 'string') throw failure('字幕下载响应无法核验');
    let target; try { target = validateUrl(rows[0].download_url); } catch { throw failure('字幕下载地址不符合安全限制'); }
    if (target.protocol !== 'https:') throw failure('字幕下载地址必须使用 HTTPS');
    const official = /(?:^|\.)(?:quark|uc)\.cn$/.test(target.hostname);
    const mediaCookie = mediaResponseCookie(context.cookie, downloadCookies, target, now());
    const bytes = await limited(async () => {
      current(context); let response, timer, expired = false;
      try {
        const operation = (async () => {
          response = await mediaRequest(target.href, { followRedirects: false, timeout: 8000, headers: { accept: 'text/plain', referer: REFERER, 'user-agent': PLAYBACK_UA, ...(official ? { cookie: mediaCookie } : {}) } });
          response.on('error', () => {}); current(context);
          if (expired) throw failure('字幕下载超时', 504);
          if (response.statusCode !== 200 || response.finalUrl && new URL(response.finalUrl).origin !== target.origin || /(?:text\/html|application\/json)/i.test(response.headers?.['content-type'] || '')) throw failure('字幕下载不可用或返回了网页');
          const data = await readBuffer(response, SUBTITLE_BYTES); current(context); return data;
        })();
        return await Promise.race([operation, new Promise((_, reject) => { timer = setTimeout(() => { expired = true; response?.destroy(); reject(failure('字幕下载超时', 504)); }, 8000); })]);
      } catch (cause) { if (cause.quarkSafe) throw cause; throw failure('字幕下载失败或文件超过 2 MiB'); }
      finally { expired = true; clearTimeout(timer); response?.destroy(); }
    });
    current(context); let text;
    try {
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
      try { text = new TextDecoder(encoding, { fatal: true }).decode(bytes); } catch { if (encoding !== 'utf-8') throw failure('字幕编码无效'); text = new TextDecoder('gb18030', { fatal: true }).decode(bytes); }
    } catch { throw failure('字幕编码无法读取'); }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text) || /<(?:!doctype|html|head|body|script)\b/i.test(text) || !({ srt: /\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{3}/, vtt: /^WEBVTT(?:[ \t]|\r?$)/m, ass: /^\[Events\]\s*$/mi }[record.type]?.test(text))) throw failure('下载内容不是有效字幕');
    if (Buffer.byteLength(text, 'utf8') > SUBTITLE_BYTES) throw failure('字幕文本超过 2 MiB');
    current(context); return text;
  }
  async function resume(context, asset) {
    if (!asset.task) return publicAsset(asset, true);
    const result = await auth(context, '/task', { query: { task_id: asset.task, retry_index: '0' } }); current(context);
    const fids = result.data?.save_as?.save_as_select_top_fids || result.data?.save_as?.save_as_top_fids;
    if (!Array.isArray(fids) || fids.length !== 1 || !validFid(fids[0])) return publicAsset(asset, true);
    asset.fid = fids[0]; await ownedFile(context, asset); current(context);
    asset.status = 'ready'; persist(); return publicAsset(asset);
  }
  async function prepare(detail, options = {}) {
    const info = detailInfo(detail, options);
    const key = epoch + ':' + (config.account?.id || '') + ':' + info.key + ':' + JSON.stringify([options.shareId || '', options.fileId || '', info.line, info.index]);
    if (prepareFlights.has(key)) return prepareFlights.get(key);
    const job = serialize(async () => {
      let queuedAsset;
      try {
        const context = await snapshot(); context.valid = typeof options.valid === 'function' ? options.valid : undefined; current(context);
        if (!info.selected) return { status: 'needsSelection', saved: false, reason: '请先选择当前影片的单集' };
        if (options.auto === true && !config.autoSave) return { status: 'needsSelection', saved: false, reason: '自动转存已关闭，请手动选择文件后转存' };
        if (options.auto === true) { const authorized = context.valid; context.valid = () => config.autoSave === true && (!authorized || authorized() === true); }
        if (!options.fileId && (!config.autoSave || options.auto === false)) return { status: 'needsSelection', saved: false, reason: '请选择单个文件，或在设置中开启自动转存' };
        let file;
        if (options.fileId) { file = candidates.get(options.fileId); if (!file || file.detail !== info.key || file.expires <= now() || options.shareId && file.share !== options.shareId) throw failure('所选单个视频已过期，请重新选取', 404); }
        else {
          const resourceRows = options.shareId ? [{ id: options.shareId }] : (await resources(detail, options)).resources;
          if (resourceRows.length !== 1) return { status: 'needsSelection', saved: false, reason: resourceRows.length ? '存在多个分享资源，请选择其中一个' : '未找到可用夸克分享资源' };
          const result = await files(detail, { ...options, shareId: resourceRows[0].id });
          if (result.ambiguous) return { status: 'needsSelection', saved: false, reason: '无法唯一匹配影片年份及当前单集，请手动选择文件' };
          file = candidates.get(result.files.find(row => row.match).id);
        }
        if (options.auto === true && (!file.automatic || file.autoScope !== automaticScope(info) || !matches(info, file))) return { status: 'needsSelection', saved: false, reason: '无法唯一匹配影片年份及当前单集，请手动选择文件' };
        current(context);
        if (!validFid(file.fid) || typeof file.token !== 'string' || !file.token || file.token.length > 4096 || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > 100 * GIB) throw failure('视频大小或分享凭证无法核验，已停止转存', 400);
        const resource = shares.get(file.share); if (!resource || resource.detail !== info.key || resource.expires <= now()) throw failure('分享资源已过期，请重新搜索', 404);
        if (registry.assets.length >= 1000 && !registry.folders[context.account]?.fid) await ownedFolder(context);
        const source = hash(resource.pwdId + ':' + file.fid), existing = registry.assets.find(asset => asset.account === context.account && asset.parent === registry.folders[context.account]?.fid && asset.source === source && asset.status !== 'deleted');
        if (existing) { if (detail.category === 'adult' || !existing.category) { existing.category = name(detail.category).slice(0, 32); persist(); } if (existing.status === 'ready') await ownedFile(context, existing); else await resume(context, existing); return await prepareSubtitles(context, info, file, resource, existing, true); }
        const day = new Date(now()).toISOString().slice(0, 10), retained = registry.assets.filter(asset => asset.status !== 'deleted' || asset.day === day || (asset.subtitles || []).some(row => row.day === day));
        if (retained.length !== registry.assets.length) { registry.assets = retained; persist(); }
        const today = registry.assets.filter(asset => asset.account === context.account && asset.day === day && asset.status !== 'queued');
        if (today.length >= config.maxDailyTransfers || dailyBytes(context.account, day) + file.size > config.maxDailyBytes || registry.assets.length >= 1000) throw failure('已达到本应用每日转存数量或容量上限', 429);
        const folder = await ownedFolder(context, true); current(context);
        const reconnected = registry.assets.find(asset => asset.account === context.account && asset.parent === folder.fid && asset.source === source && asset.status !== 'deleted');
        if (reconnected) { if (detail.category === 'adult' || !reconnected.category) { reconnected.category = name(detail.category).slice(0, 32); persist(); } if (reconnected.status === 'ready') await ownedFile(context, reconnected); else await resume(context, reconnected); return await prepareSubtitles(context, info, file, resource, reconnected, true); }
        const reconnectedToday = registry.assets.filter(asset => asset.account === context.account && asset.day === day && asset.status !== 'queued');
        if (reconnectedToday.length >= config.maxDailyTransfers || dailyBytes(context.account, day) + file.size > config.maxDailyBytes || registry.assets.length >= 1000) throw failure('已达到本应用每日转存数量或容量上限', 429);
        const asset = { id: id(), account: context.account, managed: true, source, parent: folder.fid, name: file.name, sourceName: file.name, ...(info.catalogId ? { catalogId: info.catalogId } : {}), ...(videoRename(info, file) ? { renameBase: videoRename(info, file), renameTo: videoRename(info, file) } : {}), size: file.size, category: name(detail.category).slice(0, 32), day, createdAt: now(), lastActivity: now(), status: 'queued' };
        reserveRegistration(asset);
        queuedAsset = asset;
        registry.assets.push(asset); persist();
        const result = await auth(context, '/share/sharepage/save', { method: 'POST', body: { fid_list: [file.fid], fid_token_list: [file.token], to_pdir_fid: folder.fid, pwd_id: resource.pwdId, stoken: file.stoken, pdir_fid: file.parent, scene: 'link' }, beforeSend: () => { current(context); asset.status = 'saving'; persist(); } });
        if (validFid(result.data?.task_id)) { asset.task = result.data.task_id; persist(); }
        current(context); await resume(context, asset); return await prepareSubtitles(context, info, file, resource, asset);
      } catch (cause) { if (queuedAsset && (queuedAsset.status === 'queued' || cause.quarkSaveRejected && queuedAsset.status === 'saving' && !queuedAsset.task)) { registry.assets = registry.assets.filter(asset => asset !== queuedAsset); persist(); } return { status: 'error', saved: false, reason: error(cause), ...(cause.code === 'QUARK_FOLDER_MISSING' ? { code: 'QUARK_FOLDER_MISSING' } : {}) }; }
    }).finally(() => prepareFlights.delete(key));
    prepareFlights.set(key, job); return job;
  }
  async function savedFiles(detail, options = {}) {
    const info = detailInfo(detail, options), context = await snapshot(); context.valid = options.valid; current(context);
    let folder;
    if (!registry.folders[context.account]?.fid && Object.values(registry.folders).some(entry => entry.fid)) {
      try { folder = await ownedFolder(context); }
      catch (error) { current(context); if (error.status !== 409) throw error; }
    }
    const sameTitle = asset => {
      if (info.catalogId && validQuarkTitleId(asset.catalogId)) return asset.catalogId === info.catalogId;
      if (asset.detailKey) return asset.detailKey === info.key;
      return asset.renameBase && asset.renameBase === videoRename(info, { name: asset.sourceName || asset.name, path: [] });
    };
    const rows = registry.assets.filter(asset => asset.account === context.account && asset.managed === true && asset.parent === registry.folders[context.account]?.fid &&
      ['ready', 'saving', 'queued'].includes(asset.status) && sameTitle(asset));
    for (const asset of rows) { options.visible?.(asset.category); current(context); }
    if (!rows.length) return { files: [] };
    folder ||= await ownedFolder(context);
    const listing = await ownList(context, folder.fid); current(context);
    for (const asset of rows) { options.visible?.(asset.category); current(context); }
    const available = (asset, record = asset) => {
      if (record.status !== 'ready') return false;
      try { registeredFile(asset, record, folder.fid, listing.list); return true; } catch { return false; }
    };
    const files = rows.filter(asset => !listing.complete || asset.status !== 'ready' || !validFid(asset.fid) || listing.list.some(row => row.fid === asset.fid)).sort((a, b) => b.createdAt - a.createdAt);
    const downloaded = new Map();
    if (config.autoDownloadSubtitles) {
      let scheduled = 0;
      for (const asset of files) {
        if (!available(asset) || asset.category === 'adult') continue;
        const subtitle = subtitleCache.describe(asset);
        if (subtitle) downloaded.set(asset, subtitle);
        else if (scheduled < 2 && scheduleDownload(asset, context, row => !listing.complete || available(asset, row))) scheduled++;
      }
    }
    return { files: files.map(asset => ({
      ...publicAsset(asset, true), size: asset.size, sourceName: name(asset.sourceName), available: available(asset),
      ...(downloaded.has(asset) ? { downloadedSubtitle: downloaded.get(asset) } : {}),
      ...(!available(asset) && asset.status === 'ready' ? { reason: '文件已移动、删除或信息发生变化，暂不能播放' } : {}),
      subtitles: (asset.subtitles || []).filter(row => row.status !== 'deleted').map(row => ({ name: name(row.name), type: row.type, size: row.size, available: available(asset, row), status: row.status === 'ready' ? 'ready' : 'pending' }))
    })) };
  }
  function subtitleCoverage() {
    const coverage = new Map(), account = config.account?.id, parent = registry.folders[account]?.fid;
    if (stopped || !config.enabled || !account || !parent) return coverage;
    const assets = registry.assets.filter(asset => asset.account === account && asset.parent === parent && asset.managed === true
      && asset.status === 'ready' && validFid(asset.fid) && asset.category !== 'adult');
    const legacyAssets = new Map(assets.filter(asset => !validQuarkTitleId(asset.catalogId) && asset.detailKey).map(asset => [asset.id, asset]));
    const legacy = new Map();
    if (legacyAssets.size && typeof store.list === 'function') {
      for (const row of store.list('history')) {
        const asset = legacyAssets.get(row?.quarkAsset);
        if (!asset || row.source !== 'quark-library' || !validQuarkTitleId(row.id) || row.key !== `quark-library:${row.id}` || !name(row.title)) continue;
        if (detailInfo(row).key === asset.detailKey) legacy.set(asset.id, row);
      }
    }
    for (const asset of assets) {
      const old = legacy.get(asset.id), titleId = validQuarkTitleId(asset.catalogId) ? asset.catalogId : old?.id;
      if (!titleId || coverage.get(titleId) === 'zh') continue;
      const subtitles = (asset.subtitleRegistryInvalid ? [] : asset.subtitles || []).filter(row => ['queued', 'saving', 'ready'].includes(row.status));
      const languages = subtitles.map(row => row.status === 'ready' && !forcedSubtitle(row) ? subtitleLanguage(row.sourceName || row.name) : undefined);
      const edition = editionSubtitleDeclaration(asset.sourceName || asset.name);
      if (edition === 'zh' || languages.includes('zh') || config.autoDownloadSubtitles && subtitleCache.describe(asset)) coverage.set(titleId, 'zh');
      else if (!asset.subtitleRegistryInvalid && edition === 'foreign' && (asset.series === false || asset.series === undefined && old?.type === 'movie')
        && languages.every(value => value === 'foreign') && (!coverage.has(titleId) || coverage.get(titleId) === 'foreign')) {
        coverage.set(titleId, 'foreign');
      } else coverage.set(titleId, undefined);
    }
    for (const [titleId, evidence] of coverage) if (!evidence) coverage.delete(titleId);
    return coverage;
  }
  async function playback(assetId, options = {}) {
    const context = await snapshot(); context.valid = typeof options.valid === 'function' ? options.valid : undefined; current(context);
    const asset = findAsset(assetId, context);
    if (asset.status !== 'ready') throw failure('夸克视频尚未就绪或正在清理', 409);
    asset.leaseUntil = now() + 120000; asset.lastActivity = now(); persist();
    const file = await ownedFile(context, asset); current(context);
    const sourceColors = [fileColorRisk(asset.sourceName || asset.name), streamColor(file), streamColor(file.video_info || {})];
    const sourceColorSpace = ['dolby-vision', 'pq', 'hlg', 'hdr', 'sdr'].find(value => sourceColors.includes(value)) || 'unknown';
    const officialSdrFallback = options.officialSdrFallback === true;
    const originalFile = options.originalFile === true;
    if (officialSdrFallback && sourceColorSpace !== 'dolby-vision') throw failure('该文件没有可核验的官方备用流', 409);
    let target, type, mode = 'official', quality, variants, candidates, qualityOptions, officialError, colorSpace, playCookies, downloadCookies;
    const diagnostic = cause => [Number.isInteger(cause?.quarkUpstreamStatus) ? 'HTTP ' + cause.quarkUpstreamStatus : '', Number.isSafeInteger(cause?.quarkUpstreamCode) ? 'API ' + cause.quarkUpstreamCode : ''].filter(Boolean).join('，');
    try {
      const result = originalFile ? null : await auth(context, '/file/v2/play', { method: 'POST', userAgent: PLAYBACK_UA, body: { fid: asset.fid, resolutions: 'normal,low,high,super,2k,4k', supports: 'fmp4,m3u8' }, onResponseHeaders: headers => { playCookies = headers?.['set-cookie']; } }); current(context);
      const list = (Array.isArray(result?.data?.video_list) ? result.data.video_list : []).slice(0, 64).filter(row => row?.accessable !== false && row?.accessable !== 0 && !['transcoding', 'fail'].includes(row?.trans_status)).map(row => row?.video_info && { ...row.video_info, resolution: row.resolution ?? row.video_info.resolution }).filter(info => typeof info?.url === 'string' && info.success !== false && info.finish !== false).sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0));
      const streams = [];
      for (const info of list) {
        try {
          const url = validateUrl(info.url).href, type = /\.m3u8$/i.test(new URL(url).pathname) || /hls|m3u8/i.test(String(info.file_format || info.format || info.hls_type || '')) ? 'hls' : 'mp4';
          const dimension = value => typeof value === 'string' && /^\d{1,4}$/.test(value) ? Number(value) : value;
          const width = dimension(info.width), height = dimension(info.height);
          const dimensions = Number.isSafeInteger(width) && Number.isSafeInteger(height) && width >= 16 && width <= 8192 && height >= 16 && height <= 4320 ? { width, height } : {};
          const labels = { normal: '流畅', low: '标清', high: '高清', super: '超清', '2k': '2K', '4k': '4K' }, resolution = typeof info.resolution === 'string' ? info.resolution.toLowerCase() : '';
          const label = dimensions.height ? `${height === 2160 ? '4K ' : height === 1440 ? '2K ' : height === 1080 ? '超清 ' : height === 720 ? '高清 ' : height <= 480 ? '流畅 ' : ''}${height}p`
            : Object.hasOwn(labels, resolution) ? labels[resolution] : '';
          // Quark can omit bitrate; a conservative resolution estimate lets HLS adapt after measuring fragments.
          const bitrate = Number(info.bitrate), bandwidth = Number.isFinite(bitrate) && bitrate >= 100000 && bitrate <= 200000000 ? Math.ceil(bitrate) : Math.ceil((dimensions.width || 1920) * (dimensions.height || 1080) * 3);
          const videoCodec = typeof info.codec === 'string' ? info.codec.trim().toLowerCase() : '', audioCodec = typeof info.audio?.codec === 'string' ? info.audio.codec.trim().toLowerCase() : '';
          const preferred = /^(?:h264|h\.264|avc1)(?:$|\.)/.test(videoCodec) && /^(?:aac|mp4a|mp3)(?:$|\.)/.test(audioCodec);
          const incompatibleAudio = /^(?:dts|dca|truehd|mlp|ac3|eac3)(?:$|\.)/.test(audioCodec);
          const incompatible = /^(?:hevc|h265|h\.265|hvc1|hev1|dvhe|dvh1|dolby_vision)(?:$|\.)/.test(videoCodec) || incompatibleAudio;
          const codecHint = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(value.trim()) ? value.trim() : '';
          const colorSpace = streamColor(info) || 'unknown';
          if (officialSdrFallback && (!preferred || !['sdr', 'unknown'].includes(colorSpace))) continue;
          streams.push({ url, type, ...dimensions, bandwidth, preferred, incompatible, manualCompatible: !incompatibleAudio, videoCodec: codecHint(info.codec), audioCodec: codecHint(info.audio?.codec), colorSpace, label });
        } catch {}
      }
      streams.sort((a, b) => Number(b.preferred) - Number(a.preferred));
      const sdr = streams.filter(row => row.colorSpace === 'sdr'), safe = streams.filter(row => ['unknown', 'sdr'].includes(row.colorSpace));
      const preferred = (sdr.length ? sdr : safe).filter(row => row.preferred), available = preferred.length ? preferred : sdr.length ? sdr : safe.length ? safe : streams, adaptive = [];
      for (const stream of streams) if (!stream.incompatible && stream.colorSpace === 'sdr' && (!preferred.length || stream.preferred) && stream.type === 'hls' && stream.width && stream.height && !adaptive.some(row => row.url === stream.url || row.height === stream.height) && adaptive.length < 8) adaptive.push(stream);
      const sized = available.filter(row => row.width && row.height);
      let selected = sized.find(row => row.height <= 1080) || sized.at(-1) || available[0];
      if (!officialSdrFallback && adaptive.length >= 2 && (!preferred.length || selected?.type === 'hls' && adaptive.some(row => row.preferred))) {
        const compatible = adaptive.filter(row => row.preferred), choices = compatible.length ? compatible : adaptive;
        selected = choices.find(row => row.height <= 1080) || choices.at(-1);
        variants = adaptive.sort((a, b) => a.height - b.height).map(({ preferred, incompatible, manualCompatible, videoCodec, audioCodec, label, ...row }) => row);
      }
      if (!officialSdrFallback && sourceColorSpace === 'dolby-vision' && !sdr.some(row => !row.incompatible)) { selected = undefined; variants = undefined; }
      if (selected) {
        target = selected.url; type = selected.type; colorSpace = selected.colorSpace;
        if (selected.width && selected.height) quality = { width: selected.width, height: selected.height };
        qualityOptions = [];
        for (const row of [selected, ...streams]) if (!officialSdrFallback && row.manualCompatible && row.label && row.colorSpace !== 'dolby-vision' && (sourceColorSpace !== 'dolby-vision' || row.colorSpace === 'sdr') &&
            !qualityOptions.some(other => other.url === row.url || row.height && other.height === row.height || !row.height && other.label === row.label) && qualityOptions.length < 8) {
          const { url, type, colorSpace, label, width, height, videoCodec, audioCodec } = row;
          qualityOptions.push({ url, type, colorSpace, label, ...(width && height ? { width, height } : {}), ...(videoCodec ? { videoCodec } : {}), ...(audioCodec ? { audioCodec } : {}) });
        }
        qualityOptions.sort((a, b) => (b.height || 0) - (a.height || 0));
        const alternatives = streams.filter(row => row !== selected && (!variants || variants.some(other => other.url === row.url))).sort((a, b) => (a.height || Infinity) - (b.height || Infinity));
        candidates = [selected, ...alternatives].filter((row, index, rows) => rows.findIndex(other => other.url === row.url) === index).slice(0, 8)
          .map(({ url, type, colorSpace, width, height, bandwidth }) => ({ url, type, colorSpace, ...(width && height ? { width, height } : {}), bandwidth }));
      }
    } catch (cause) { current(context); if ([401, 429].includes(cause.status)) throw cause; officialError = cause; }
    if (!target) {
      if (officialSdrFallback) throw failure('夸克未提供可核验的官方备用流', 409);
      mode = 'download'; colorSpace = sourceColorSpace === 'dolby-vision' ? 'dolby-vision' : fileColorRisk(asset.sourceName || asset.name) || 'unknown'; let result;
      try { result = await auth(context, '/file/download', { method: 'POST', userAgent: PLAYBACK_UA, query: { uc_param_str: '' }, body: { fids: [asset.fid] }, onResponseHeaders: headers => { downloadCookies = headers?.['set-cookie']; } }); current(context); }
      catch (cause) {
        current(context); if ([401, 429].includes(cause.status)) throw cause;
        const project = diagnostic(officialError), download = diagnostic(cause);
        if (originalFile) throw failure(`夸克原文件链接获取失败${download ? '（' + download + '）' : ''}，请确认原文件可下载后重试`, [403, 504].includes(cause.status) ? cause.status : 502);
        throw failure(`夸克官方在线播放未提供可用链接${project ? '（' + project + '）' : ''}；原文件链接获取也失败${download ? '（' + download + '）' : ''}。请在夸克官方客户端确认该文件可下载后重试`, [403, 504].includes(cause.status) ? cause.status : 502);
      }
      const row = Array.isArray(result.data) && result.data.length === 1 && result.data.find(row => (!row.fid || row.fid === asset.fid) && typeof row.download_url === 'string');
      if (!row) throw failure('夸克未返回可播放的原文件链接');
      try { target = validateUrl(row.download_url).href; } catch { throw failure('夸克返回的播放地址不符合安全限制'); }
      type = /\.mkv$/i.test(asset.name) ? 'mkv' : /\.webm$/i.test(asset.name) ? 'webm' : /\.avi$/i.test(asset.name) ? 'avi' : /\.(?:ts|m2ts)$/i.test(asset.name) ? 'mpegts' : 'mp4';
    }
    const origins = [...new Set([target, ...(qualityOptions || []).map(row => row.url), ...(variants || []).map(row => row.url), ...(candidates || []).map(row => row.url)].map(value => new URL(value)).filter(parsed => parsed.protocol === 'https:' && (parsed.hostname === 'quark.cn' || parsed.hostname.endsWith('.quark.cn') || parsed.hostname === 'uc.cn' || parsed.hostname.endsWith('.uc.cn'))).map(parsed => parsed.origin))];
    const mediaCookies = mode === 'official' ? playCookies : downloadCookies;
    let mediaCookie = mediaResponseCookie(context.cookie, mediaCookies, target, now());
    // One descriptor shares headers across its origins; a response Cookie must cover all of them.
    if (origins.some(origin => mediaResponseCookie(context.cookie, mediaCookies, origin, now()) !== mediaCookie)) mediaCookie = context.cookie;
    current(context);
    return { episode: { url: target, type, colorSpace }, ...(variants ? { variants } : {}), ...(candidates ? { candidates } : {}), ...(qualityOptions?.length ? { qualityOptions } : {}), headers: { referer: REFERER, 'user-agent': PLAYBACK_UA, ...(origins.length ? { cookie: mediaCookie } : {}) }, allowCookieOrigins: origins, metadata: { assetId: asset.id, name: asset.name, size: asset.size, category: asset.category || '', mode, sourceColorSpace, version: hash(JSON.stringify([asset.fid, mode, target, quality || null, colorSpace, sourceColorSpace, ...(variants ? [variants.map(({ width, height }) => [width, height])] : []), ...(candidates ? [candidates] : []), ...(qualityOptions?.length ? [qualityOptions] : [])])).slice(0, 24), ...(quality ? { quality } : {}), colorSpace, requiresCompatibility: !['hls', 'mp4', 'webm'].includes(type) || colorSpace !== 'sdr' } };
  }
  async function progress(assetId, input, acceptWrite) {
    const context = await snapshot(), asset = findAsset(assetId, context);
    if (asset.status !== 'ready' || !input || typeof input.ended !== 'boolean' || !Number.isFinite(input.position) || !Number.isFinite(input.duration) || input.position < 0 || input.duration <= 0 || input.duration > 86400 || input.position > input.duration + 2) throw failure('夸克观看进度无效', 400);
    if (acceptWrite && !acceptWrite()) return { saved: false, stale: true };
    asset.leaseUntil = now() + 120000; asset.lastActivity = now(); asset.position = input.position; asset.duration = input.duration;
    const ended = input.position >= Math.max(input.duration - 2, input.duration * .98);
    if (ended) { if (!(asset.watchedAt > 0)) asset.watchedAt = now(); } else delete asset.watchedAt;
    persist(); return { saved: true, ended, watchedAt: asset.watchedAt || null };
  }
  async function recycleList(context) {
    const list = []; let complete = false;
    for (let page = 1; page <= 6; page++) { const result = await auth(context, '/file/recycle/list', { query: { _page: String(page), _size: '100' } }); current(context); if (!Array.isArray(result.data?.list)) throw failure('无法可靠核验回收站中的单个文件'); list.push(...result.data.list); if (result.data.list.length < 100 || Number(result.metadata?._total) <= page * 100) { complete = true; break; } }
    return { list, complete };
  }
  async function cleanup() {
    return serialize(async () => {
      const result = { checked: 0, deleted: 0, recycled: 0, skipped: 0, errors: 0, at: now(), retentionDays: config.retentionDays,
        disabled: !config.cleanupEnabled || !config.enabled || !config.account, notWatched: 0, notDue: 0, leased: 0, nextEligibleAt: null, leaseRemainingMs: 0 };
      if (!config.cleanupEnabled || !config.enabled || !config.account) return result;
      try {
        const context = await snapshot();
        if (await verify(context.cookie) !== context.account) throw failure('夸克账号身份变化，已停止清理', 409); current(context); const folder = await ownedFolder(context);
        const managed = registry.assets.filter(asset => asset.account === context.account && asset.parent === folder.fid && asset.managed && ['ready', 'recycling', 'purging'].includes(asset.status));
        for (const asset of managed) {
          if (!(asset.watchedAt > 0)) { result.notWatched++; continue; }
          const due = Math.max(asset.watchedAt, asset.lastActivity || 0) + config.retentionDays * DAY, lease = Math.max(0, (asset.leaseUntil || 0) - now());
          if (due > now()) result.notDue++;
          if (lease) { result.leased++; result.leaseRemainingMs = Math.max(result.leaseRemainingMs, lease); }
          const eligibleAt = Math.max(due, asset.leaseUntil || 0);
          if (eligibleAt > now()) result.nextEligibleAt = result.nextEligibleAt === null ? eligibleAt : Math.min(result.nextEligibleAt, eligibleAt);
        }
        const eligible = managed.filter(asset => asset.watchedAt > 0 && now() - Math.max(asset.watchedAt, asset.lastActivity || 0) >= config.retentionDays * DAY && !(asset.leaseUntil > now()));
        const work = eligible.flatMap(owner => [...(owner.subtitles || []).filter(row => ['ready', 'recycling', 'purging'].includes(row.status)).map(asset => ({ owner, asset })), { owner, asset: owner }]).slice(0, 5);
        for (const { owner, asset } of work) {
          result.checked++;
          try {
            current(context);
            if (owner.subtitleRegistryInvalid || owner.leaseUntil > now() || now() - Math.max(owner.watchedAt || 0, owner.lastActivity || 0) < config.retentionDays * DAY || asset === owner && (owner.subtitles || []).some(row => !['queued', 'deleted'].includes(row.status))) { result.skipped++; continue; }
            if (asset.status === 'ready') {
              await ownedFile(context, owner); if (asset !== owner) await ownedFile(context, owner, asset); current(context);
              if (!config.cleanupEnabled || owner.leaseUntil > now() || !owner.watchedAt || now() - Math.max(owner.watchedAt, owner.lastActivity || 0) < config.retentionDays * DAY) { result.skipped++; continue; }
              asset.status = 'recycling'; asset.deleteIntent = { account: context.account, parent: asset.parent, fid: asset.fid, at: now() }; persist();
              const response = await auth(context, '/file/delete', { method: 'POST', body: { action_type: 2, filelist: [asset.fid], exclude_fids: [] } }); current(context);
              if (validFid(response.data?.task_id)) { asset.deleteTask = response.data.task_id; persist(); await auth(context, '/task', { query: { task_id: asset.deleteTask, retry_index: '0' } }); }
              result.recycled++;
            }
            if (!asset.deleteIntent || asset.deleteIntent.account !== context.account || asset.deleteIntent.parent !== asset.parent || asset.deleteIntent.fid !== asset.fid) throw failure('没有本应用单文件清理凭证，已停止操作', 409);
            const trash = await recycleList(context); current(context);
            const records = trash.list.filter(row => row.fid === asset.fid && row.file_name === asset.name && Number(row.size) === asset.size && (!row.pdir_fid || row.pdir_fid === asset.parent));
            if (records.length === 1 && validFid(records[0].record_id)) {
              if (!config.cleanupEnabled || owner.leaseUntil > now() || !owner.watchedAt || now() - Math.max(owner.watchedAt, owner.lastActivity || 0) < config.retentionDays * DAY) { result.skipped++; continue; }
              asset.status = 'purging'; asset.recycleId = records[0].record_id; persist();
              await auth(context, '/file/recycle/remove', { method: 'POST', body: { select_mode: 2, record_list: [asset.recycleId] } }); current(context); asset.purgeAcknowledged = true; persist();
              const after = await recycleList(context);
              const cloud = await ownList(context, asset.parent);
              if (cloud.list.some(row => row.fid === asset.fid)) { asset.status = 'ready'; owner.lastActivity = now(); delete owner.watchedAt; persist(); result.skipped++; }
              else if (after.complete && cloud.complete && !after.list.some(row => row.fid === asset.fid || row.record_id === asset.recycleId)) { asset.status = 'deleted'; asset.deletedAt = now(); result.deleted++; persist(); }
            } else if (asset.status === 'purging' && asset.purgeAcknowledged && trash.complete && !trash.list.some(row => row.fid === asset.fid || row.record_id === asset.recycleId)) { const cloud = await ownList(context, asset.parent); if (cloud.complete && !cloud.list.some(row => row.fid === asset.fid)) { asset.status = 'deleted'; asset.deletedAt = now(); result.deleted++; persist(); } else result.skipped++; }
            else { result.skipped++; }
          } catch (cause) { result.errors++; error(cause); }
        }
      } catch (cause) { result.errors++; error(cause); }
      for (const owner of registry.assets) if (owner.status === 'deleted') subtitleCache.forget(owner);
      registry.lastCleanup = result; persist(); schedule(); return result;
    });
  }
  const track = operation => (...args) => {
    if (stopped) return Promise.reject(failure('夸克服务已关闭', 503));
    const job = (async () => operation(...args))(); jobs.add(job);
    job.then(() => jobs.delete(job), () => jobs.delete(job));
    return job;
  };
  const start = () => { if (stopped) return; started = true; schedule(); };
  const stop = () => {
    if (stopPromise) return stopPromise;
    stopped = true; started = false; clearTimeout(timer); timer = undefined; epoch++; cancelDownloads();
    stopPromise = (async () => { await shareValidator.stop(); await Promise.allSettled([...jobs]); await tail; })();
    return stopPromise;
  };
  return { settings: track(settings), configure: track(configure), clearAccount: track(clearAccount), resources: track(resources), files: track(files), savedFiles: track(savedFiles), prepare: track(prepare), playback: track(playback), subtitles: track(subtitles), subtitle: track(subtitle), onlineSubtitle: track(onlineSubtitle), chooseOnlineSubtitle: track(chooseOnlineSubtitle), subtitleCoverage, progress: track(progress), repairFolder: track(repairFolder), cleanup: track(cleanup), start, stop };
}
