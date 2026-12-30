import { Readable } from 'node:stream';
import { readText, validateUrl } from './network.mjs';
import { createQuarkPublicRequest } from './quark-search-network.mjs';
import { createQuarkSearchRequest, PLUGIN_TIMEOUT } from './quark-search.mjs';
import { telegramTitlePrefix } from './quark-telegram-search.mjs';
import { searchGoogleQuark, searchBingQuark, quarkPasswordDate, classifyQuarkCandidate, quarkSearchTitleVariants, createGoogleSearchCooldown } from './quark-google-search.mjs';

const KEY = 'quark-search-pool-v1', DAY = 86_400_000, HEALTH_INTERVAL = 6 * 60 * 60_000;
const RECALL_KEY = 'quark-search-availability-v3';
const SIDECAR = 'http://pansou:8888/api/search';
const API_TIMEOUT = 8000;
const OFFICIAL = 'https://so.252035.xyz/api/search';
const publishedApis = ['https://pansou.252035.xyz/api/search', 'https://www.pansousuo.com/api/search'];
const sources = [
  'https://api.github.com/repos/fish2018/pansou-web',
  'https://raw.githubusercontent.com/fish2018/pansou-web/main/README.md',
];
const deployments = [
  ...['pansou in:name fork:false', 'pansou in:name fork:only'].map(q => 'https://api.github.com/search/repositories?' + new URLSearchParams({ q, sort: 'updated', per_page: '5' })),
  'https://raw.githubusercontent.com/fish2018/pansou/main/plugin/quarkres/quarkres.go',
];
const directories = ['PanSou "api/search"', '夸克 搜索 "api/search" PanSou', '网盘搜索 公共 API PanSou "api/search"', 'PanSou 公共 部署 搜索 API', '夸克 网盘搜索 "api/search"', 'PanSou 网盘搜索 在线 服务'].map(q => 'https://www.bing.com/search?' + new URLSearchParams({ format: 'rss', q }));
const searchFields = ['kw', 'cloud_types', 'res', 'src', 'conc', 'channels', 'plugins', 'refresh'];
const sensitive = key => /cookie|authorization|password|secret|api.?key|(?:^|_)token(?:$|_)/i.test(key);
const failure = (message, status = 502, local = false) => Object.assign(new Error(message), { status, quarkSafe: true, quarkPoolReason: message, ...(local ? { quarkPoolLocal: true } : {}) });
function safeFailure(cause, reading = false) {
  if (cause?.quarkPoolReason) return cause;
  const code = cause?.code || cause?.cause?.code || cause?.cause?.cause?.code;
  if (code === 'ETIMEDOUT' || cause?.name === 'TimeoutError' || ['网盘搜索超时（8 秒）', '影视源请求超时', '影视源读取超时'].includes(cause?.message)) return failure('搜索请求超时', 504);
  if (code === 'CATALOG_DNS_PUBLIC_UNAVAILABLE') return failure('搜索服务域名解析失败（系统和备用 DNS 均未返回可用公网地址）');
  if (code === 'ENOTFOUND') return failure('搜索服务域名解析失败');
  if (code === 'EAI_AGAIN') return failure('搜索服务域名暂时无法解析');
  if (code === 'ECONNREFUSED') return failure('搜索服务拒绝连接，请确认服务已启动');
  if (['ENETUNREACH', 'EHOSTUNREACH'].includes(code)) return failure('搜索服务网络不可达');
  if (['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ENETRESET'].includes(code)) return failure(reading ? '搜索响应读取中断' : '搜索服务连接中断');
  if (['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_HANDSHAKE_TIMEOUT', 'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_PROTOCOL_ERROR'].includes(code)) return failure('搜索服务 TLS 验证或握手失败');
  if (['影视源响应过大', '搜索结果超过 2 MiB'].includes(cause?.message)) return failure('搜索响应内容异常（超过大小限制）');
  if (['Z_DATA_ERROR', 'Z_BUF_ERROR'].includes(code) || cause?.message === '影视源使用了不支持的内容编码') return failure('搜索响应内容异常（编码不支持或数据损坏）');
  if (cause?.status === 403) return failure('搜索地址被安全检查拒绝' + (cause.message === '不允许访问内网或保留地址' ? '（域名解析到内网或保留地址）' : ''), 403);
  return failure(reading ? '搜索响应正文读取失败' : '搜索服务连接失败');
}

function endpoint(value, internal = false) {
  if (typeof value !== 'string' || value.length > 8192 || value.includes('#')) throw failure('搜索地址无效', 400);
  const exactSidecar = /^http:\/\/pansou:8888\/api\/search(?:\?[^#]*)?$/.test(value);
  const url = validateUrl(value);
  if ([...url.searchParams.keys()].some(sensitive)) throw failure('搜索地址不能包含账号凭证', 400);
  if ((!internal || !exactSidecar) && !url.hostname.includes('.') && !url.hostname.includes(':')) throw failure('自动搜索仅接受公网地址', 403);
  for (const field of searchFields) url.searchParams.delete(field);
  return url.href;
}
function candidate(value) {
  const url = new URL(endpoint(value));
  if (!/^\/api\/search\/?$/.test(url.pathname) || url.search) throw failure('公开候选不是 PanSou 搜索接口', 400);
  url.pathname = '/api/search';
  return url.href;
}
function share(value, password = '') {
  if (typeof value !== 'string' || value.length > 2048) return;
  try {
    const url = validateUrl(value);
    if (url.protocol !== 'https:' || url.hostname !== 'pan.quark.cn' || url.port || !/^\/s\/[a-z0-9]{6,32}\/?$/i.test(url.pathname)) return;
    // validateUrl strips fragments for HTTP. Quark's fragment selects a folder,
    // so a malformed one must never silently broaden a search to the root.
    const hash = new URL(value).hash;
    const scope = hash ? /^#\/list\/share\/(0|[a-f0-9]{32})\/?$/i.exec(hash) : undefined;
    if (hash && !scope) return;
    const folder = scope?.[1].toLowerCase();
    const pwd = password || url.searchParams.get('pwd') || '';
    if (typeof pwd !== 'string' || !/^[A-Za-z0-9]{0,16}$/.test(pwd)) return;
    const suffix = folder && folder !== '0' ? '#/list/share/' + folder : '';
    return { url: url.origin + url.pathname.replace(/\/$/, '') + (pwd ? '?pwd=' + encodeURIComponent(pwd) : '') + suffix, ...(pwd ? { password: pwd } : {}) };
  } catch { return; }
}
function sharePath(value) {
  const url = new URL(value);
  return url.pathname + url.hash;
}
function shareIdentity(value) {
  const parsed = share(value);
  return parsed && sharePath(parsed.url);
}
function knownSharePaths(values, codeDates) {
  const paths = new Map();
  for (const value of (Array.isArray(values) ? values : []).slice(0, 128)) {
    const key = shareIdentity(value);
    if (!key) continue;
    // Hints never contain the password itself. A missing code is -1, an
    // undated code is 0. Path-only callers retain exact deduplication.
    const date = codeDates instanceof Map ? codeDates.get(key) : undefined;
    paths.set(key, Number.isSafeInteger(date) && date >= -1 ? date : Infinity);
  }
  return {
    includeCodeDates: codeDates instanceof Map,
    has(row) {
      const date = paths.get(sharePath(row.url));
      return date !== undefined && (!row.password || (row[passwordDate] ?? row.publishedAt ?? 0) <= date);
    },
  };
}
function timestamp(value, at = Date.now()) {
  const parsed = typeof value === 'number' && value > 9999 ? value < 1e12 ? value * 1000 : value : typeof value === 'string' && value.length <= 100 && /^(?:\d{4}-\d{2}-\d{2}(?:[T\s]|$)|(?:[A-Za-z]{3},?\s+)?\d{1,2}\s+[A-Za-z]{3}\s+\d{4}(?:\s|$))/.test(value) ? Date.parse(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= at + DAY ? parsed : undefined;
}
// A newer post without a code must not make an older code appear newer.
const passwordDate = Symbol('passwordDate');
function mergeShare(rows, row, link) {
  row = { ...row, ...link };
  const key = sharePath(row.url), previous = rows.get(key);
  const codeDate = row[passwordDate] ?? row.publishedAt ?? 0, previousCodeDate = previous?.[passwordDate] ?? previous?.publishedAt ?? 0;
  const replace = !previous || row.password && (!previous.password || codeDate > previousCodeDate);
  const selected = replace ? { ...row } : previous, date = Math.max(row.publishedAt || 0, previous?.publishedAt || 0);
  if (selected.password) selected[passwordDate] = replace ? codeDate : previousCodeDate;
  if (date) selected.publishedAt = date;
  rows.set(key, selected);
}
function shares(data, at) {
  const found = new Map(); let visited = 0;
  function visit(value, title = '', depth = 0, publishedAt) {
    if (++visited > 10_000 || depth > 6) return;
    if (Array.isArray(value)) {
      // PanSou can return hundreds of channel posts before a single plugin
      // hit. Preserve the global node, depth and decompressed byte limits.
      for (const item of value.slice(0, depth <= 2 ? 2000 : 500)) {
        if (visited >= 10_000) break;
        visit(item, title, depth + 1, publishedAt);
      }
      return;
    }
    if (!value || typeof value !== 'object') return;
    title = String(value.work_title || value.title || value.name || value.file_name || title || value.note || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 300).replace(telegramTitlePrefix, '');
    publishedAt = timestamp(value.publishedAt ?? value.published_at ?? value.datetime ?? value.date, at) ?? publishedAt;
    const link = (!value.type || value.type === 'quark') && (!value.pan || value.pan === 'quark') && share(value.url || value.link || value.share_url, value.password || value.access_code || value.pwd || '');
    if (link) mergeShare(found, { name: title, ...(publishedAt ? { publishedAt } : {}) }, link);
    for (const key of ['results', 'links', 'data', 'merged_by_type', 'quark', 'list', 'items']) if (value[key] !== undefined) visit(value[key], title, depth + 1, publishedAt);
  }
  visit(data);
  return [...found.values()];
}
function compatible(body, at) {
  let data; try { data = JSON.parse(body); } catch { throw failure('搜索接口未返回 JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const payload = data.data && typeof data.data === 'object' ? data.data : data;
  if (data.error || data.success === false || data.code !== undefined && ![0, 200, '0', '200'].includes(data.code)) return;
  if (Object.hasOwn(payload, 'results') && !Array.isArray(payload.results) || Object.hasOwn(payload, 'items') && !Array.isArray(payload.items) || Object.hasOwn(payload, 'merged_by_type') && (!payload.merged_by_type || typeof payload.merged_by_type !== 'object' || Array.isArray(payload.merged_by_type))) return;
  if (payload === data.data && !Array.isArray(payload) && payload.total === 0 && [0, 200, '0', '200'].includes(data.code) && !['results', 'merged_by_type', 'list'].some(key => Object.hasOwn(payload, key))) return [];
  if (!Array.isArray(payload) && !Array.isArray(payload.results) && !Array.isArray(payload.list) && !Array.isArray(payload.items) && !(payload.merged_by_type && typeof payload.merged_by_type === 'object' && !Array.isArray(payload.merged_by_type))) return;
  return shares(data, at);
}
function queryTerms(keyword, values, yearHint) {
  const hinted = /^(?:19|20)\d{2}$/.test(String(yearHint || ''));
  const dated = yearHint !== undefined ? undefined : /^(.*?)\s+((?:19|20)\d{2})$/.exec(keyword), title = dated?.[1] || keyword;
  const aliases = (Array.isArray(values) ? values.slice(0, 10) : []).filter(value => typeof value === 'string' && value.trim() && value.length <= 300 && !/[\u0000-\u001f\u007f]/.test(value)).slice(0, 2).map(value => value.trim());
  const year = hinted ? String(yearHint) : dated?.[2];
  return { title, aliases, words: [...new Set([...quarkSearchTitleVariants(title), ...aliases, ...(year ? [title + ' ' + year] : [])])], year };
}
// A response can contain thousands of duplicate labels. Classify each label
// once per query instead of recompiling title patterns inside each comparison.
const classes = new WeakMap();
function classify(label, query) {
  let cache = classes.get(query);
  if (!cache) { cache = new Map(); classes.set(query, cache); }
  if (cache.has(label)) return cache.get(label);
  const value = classifyQuarkCandidate(label, query);
  if (cache.size < 2048) cache.set(label, value);
  return value;
}
function relevance(row, query) {
  return classify(row.name, query) === 'matched' ? 1 : 0;
}
// A single fast channel can fill all thirty validation slots before the
// public indexes or an explicitly requested archive return. Keep surplus
// posts for the final snapshot and for subsequent pages.
const priority = Symbol('priority');
const byPriority = (a, b) => (a[priority] || 0) - (b[priority] || 0) || (b.publishedAt || 0) - (a.publishedAt || 0);
const ranked = (rows, query) => [...rows].sort((a, b) => relevance(b, query) - relevance(a, query) || byPriority(a, b));
const result = (rows, query, reason, pending = false, known = knownSharePaths(), channelPages = false, channelProgress) => {
  const available = ranked(rows, query).filter(row => !known.has(row) && !(pending && row[priority] > 0));
  const found = available.slice(0, 30).sort(byPriority);
  const results = found.filter(row => classify(row.name, query) === 'matched')
    .map(row => known.includeCodeDates && row.password ? { ...row, passwordAt: row[passwordDate] } : row);
  const unverified = found.filter(row => classify(row.name, query) === 'unknown').slice(0, 10).map(row => ({ ...row, name: row.name || '未提供资源标题' }));
  const moreAvailable = !pending && (channelPages || available.length > found.length);
  const body = JSON.stringify({ results, channelProgress, ...(moreAvailable ? { moreAvailable: true } : {}), ...(unverified.length ? { unverified } : {}), ...(reason ? { reason } : {}), ...(pending ? { pending: true, retryAfterMs: 1500 } : {}) });
  return Object.assign(Readable.from([body]), { statusCode: 200, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } });
};

export function createQuarkSearchPool({ store, request = createQuarkSearchRequest(), discoveryRequest = createQuarkPublicRequest(), webRequest = createQuarkPublicRequest(), googleSearch = searchGoogleQuark, renderSearch, telegramSearch, publicIndexSearch, qasTelegramSearch, cloudSaverSearch, getSearchApi, now = Date.now } = {}) {
  if (!store?.meta || !store?.setMeta) throw new TypeError('Search pool requires store metadata');
  let state = { candidates: [], retired: [], lastDiscovery: 0, lastHealth: 0, healthCursor: 0, discoveryCursor: 0, discoveryError: '' };
  let active = 0, timer, started = false, stopping = false, discoveryJob, currentPrimary;
  let cloudSaver = typeof cloudSaverSearch === 'function' ? { state: 'ready' } : undefined;
  let nextHelperProbe = 0;
  const waiting = [], jobs = new Set(), recent = new Map(), rendered = new Map(), activeQueries = new Map();
  const googleCooldown = createGoogleSearchCooldown({ now });
  try {
    const text = store.meta(KEY);
    if (typeof text === 'string' && text.length <= 64 * 1024) {
      const saved = JSON.parse(text);
      for (const key of ['lastDiscovery', 'lastHealth', 'healthCursor', 'discoveryCursor']) if (Number.isSafeInteger(saved[key]) && saved[key] >= 0 && saved[key] <= now()) state[key] = saved[key];
      for (const row of Array.isArray(saved.candidates) ? saved.candidates.slice(0, 8) : []) {
        try {
          const url = row.automatic === false ? endpoint(row.url, true) : candidate(row.url);
          state.candidates.push({ url, automatic: row.automatic !== false, source: row.automatic === false ? '手动配置' : row.source === '官方项目' ? '官方项目' : '公开目录',
            status: ['healthy', 'pending', 'paused'].includes(row.status) ? row.status : 'pending', failures: Math.min(8, Math.max(0, Number(row.failures) || 0)),
            addedAt: Math.max(0, Math.min(now(), Number(row.addedAt) || 0)), checkedAt: Math.max(0, Math.min(now(), Number(row.checkedAt) || 0)), retryAt: Math.max(0, Math.min(now() + HEALTH_INTERVAL, Number(row.retryAt) || 0)),
            ...(Number.isSafeInteger(row.firstFailedAt) && row.firstFailedAt > 0 && row.firstFailedAt <= now() ? { firstFailedAt: row.firstFailedAt } : {}) });
        } catch { /* Saved endpoints are revalidated before reuse. */ }
      }
      for (const row of Array.isArray(saved.retired) ? saved.retired.slice(-8) : []) {
        try { if (Number.isSafeInteger(row.expires) && row.expires > now() && row.expires <= now() + 7 * DAY) state.retired.push({ url: candidate(row.url), expires: row.expires }); }
        catch { /* Invalid retirement records never suppress configured interfaces. */ }
      }
    }
  } catch { state.discoveryError = '已保存的搜索接口记录无法读取'; }
  const persist = () => { if (!stopping) store.setMeta(KEY, JSON.stringify(state)); };
  function prune() {
    const before = state.candidates.length, retired = state.retired.length;
    state.retired = state.retired.filter(row => row.expires > now());
    state.candidates = state.candidates.filter(row => {
      if (!row.automatic || row.url === SIDECAR || row.url === currentPrimary || row.status !== 'paused' || row.failures < 3 || !row.firstFailedAt || row.checkedAt - row.firstFailedAt < DAY) return true;
      state.retired = [...state.retired.filter(item => item.url !== row.url), { url: row.url, expires: now() + 7 * DAY }].slice(-8); return false;
    });
    return state.candidates.length !== before || state.retired.length !== retired;
  }
  function add(url, source, automatic = true) {
    if (automatic && state.retired.some(row => row.url === url && row.expires > now())) return;
    if (!automatic) state.retired = state.retired.filter(row => row.url !== url);
    const existing = state.candidates.find(row => row.url === url);
    if (existing) { if (!automatic) { existing.automatic = false; existing.source = source; } else if (existing.automatic) existing.source = source; return existing; }
    prune();
    if (state.candidates.length >= 8) {
      const removable = state.candidates.filter(row => row.url !== currentPrimary && row.url !== SIDECAR && (!automatic || row.automatic && row.status !== 'healthy')).sort((a, b) => Number(!a.automatic) - Number(!b.automatic) || Number(a.status === 'healthy') - Number(b.status === 'healthy') || a.addedAt - b.addedAt);
      if (!removable.length) return;
      state.candidates.splice(state.candidates.indexOf(removable[0]), 1);
    }
    const row = { url, source, automatic, status: 'pending', failures: 0, addedAt: now(), checkedAt: 0, retryAt: 0 };
    state.candidates.push(row); return row;
  }
  add(OFFICIAL, '官方项目');
  function track(work) {
    const job = Promise.resolve().then(work); jobs.add(job);
    job.then(() => jobs.delete(job), () => jobs.delete(job)); return job;
  }
  async function slot(deadline, signal) {
    if (stopping || deadline <= now()) throw failure('公开搜索已停止或超时', 503, true);
    if (active < 2) { active++; return; }
    if (waiting.length >= 16) throw failure('公开搜索繁忙，请稍后重试', 503, true);
    await new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(entry.timer); signal?.removeEventListener('abort', abort); };
      const entry = { resolve: () => { cleanup(); resolve(); }, reject: error => { cleanup(); reject(error); } };
      const cancel = reason => {
        const index = waiting.indexOf(entry);
        if (index >= 0) { waiting.splice(index, 1); entry.reject(reason); }
      };
      const abort = () => cancel(safeFailure(signal.reason));
      entry.timer = setTimeout(() => cancel(failure('公开搜索排队超时', 504, true)), Math.max(1, deadline - now()));
      waiting.push(entry);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }
  function release() { const next = waiting.shift(); if (next) next.resolve(); else active--; }
  function text(url, duration, transport = request, maxBytes = 2 * 1024 * 1024, deadline = now() + duration, followRedirects = false, signal, onStart) {
    return track(async () => {
      await slot(deadline, signal);
      let response, timeout, abort, remaining = 0, reading = false, expired = false;
      try {
        signal?.throwIfAborted();
        if (stopping || deadline <= now()) throw failure('公开搜索已停止或超时', 503, true);
        remaining = Math.max(1, Math.min(duration, deadline - now()));
        onStart?.(remaining);
        const work = (async () => {
          const browser = followRedirects && transport === request;
          response = await (browser ? webRequest : transport)(url, { method: 'GET', timeout: remaining, followRedirects, ...(signal ? { signal } : {}), headers: browser
            ? { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'accept-language': 'zh-CN,zh;q=0.9', 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' }
            : { accept: 'application/json, application/rss+xml, text/plain', 'user-agent': 'VipVideo-Web-quark-search' } });
          if (expired) { response.destroy(); throw failure('公开搜索超时', 504); }
          if (response.statusCode !== 200) {
            const httpStatus = Number.isInteger(response.statusCode) && response.statusCode >= 100 && response.statusCode <= 599 ? response.statusCode : 502;
            throw Object.assign(failure('搜索接口返回 HTTP ' + httpStatus), { httpStatus });
          }
          reading = true;
          const html = await readText(response, maxBytes);
          return followRedirects ? { html, url: response.finalUrl || url } : html;
        })();
        return await Promise.race([work, new Promise((_, reject) => {
          timeout = setTimeout(() => { expired = true; response?.destroy(); reject(failure('公开搜索超时', 504)); }, remaining);
          abort = () => { expired = true; response?.destroy(); reject(failure('公开搜索已停止', 503, true)); };
          signal?.addEventListener('abort', abort, { once: true });
          if (signal?.aborted) abort();
        })]);
      } catch (cause) { throw Object.assign(safeFailure(cause, reading), { searchBudgetMs: remaining }); }
      finally { expired = true; clearTimeout(timeout); signal?.removeEventListener('abort', abort); response?.destroy(); release(); }
    });
  }
  function checked(row, links) {
    if (stopping) return;
    row.checkedAt = now(); row.failures = 0; row.retryAt = 0; delete row.error; delete row.firstFailedAt;
    if (links.length) row.status = 'healthy'; else if (row.status !== 'healthy') row.status = 'pending';
    persist();
  }
  function failed(row, cause) {
    if (stopping || cause?.quarkPoolLocal) return;
    row.firstFailedAt ??= now();
    row.checkedAt = now(); row.failures = Math.min(8, row.failures + 1); row.status = 'paused';
    const delay = row.url === SIDECAR ? Math.min(60_000, 10_000 * 2 ** (row.failures - 1)) : Math.min(HEALTH_INTERVAL, 15 * 60_000 * 2 ** (row.failures - 1));
    row.retryAt = now() + delay; row.error = '接口未通过搜索验证，已暂时避开'; prune(); persist();
  }
  function apiUrl(base, keyword, refresh = false) {
    const url = new URL(base);
    const params = ['www.pansousuo.com', 'pansousuo.com'].includes(url.hostname) ? { q: keyword, pan: 'quark', sort: 'latest' } : { kw: keyword, cloud_types: 'quark', res: 'results', conc: '1', ...(refresh ? { refresh: 'true' } : {}) };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url.href;
  }
  async function configuredEndpoint() {
    const value = await getSearchApi();
    if (typeof value !== 'string') throw failure('搜索接口配置无效', 400, true);
    return endpoint(value || SIDECAR, true);
  }
  async function stillConfigured(row) {
    if (stopping) return false;
    if (row.automatic || typeof getSearchApi !== 'function') return true;
    try { return await configuredEndpoint() === row.url && !stopping; }
    catch { return false; }
  }
  async function verifyCandidates() {
    if (stopping) return;
    let primary;
    if (typeof getSearchApi === 'function') {
      try {
        const url = await configuredEndpoint(); if (stopping) return;
        currentPrimary = url; primary = add(url, url === SIDECAR ? '内置搜索助手' : '手动配置', false);
      } catch { if (stopping) return; state.discoveryError = '当前搜索接口配置暂不可读取，保留现有接口'; }
    }
    if (prune()) persist();
    const due = row => row.retryAt <= now() && (row.status !== 'healthy' || now() - row.checkedAt >= HEALTH_INTERVAL);
    const rows = state.candidates.filter(row => row.automatic && due(row)), selected = primary && due(primary) ? [primary] : [];
    const count = Math.min(2 - selected.length, rows.length);
    for (let index = 0; index < count; index++) selected.push(rows[(state.healthCursor + index) % rows.length]);
    for (const row of selected) {
      if (stopping) break;
      // PanSou can spend four seconds gathering results before sending a response.
      const probeMs = row.url === SIDECAR ? API_TIMEOUT : 4000;
      const checkedAt = row.checkedAt;
      try {
        const probe = row.automatic ? request : async (url, options) => {
          if (!await stillConfigured(row)) throw failure('搜索接口配置已改变', 503, true);
          return request(url, options);
        };
        const links = compatible(await text(apiUrl(row.url, '星际穿越'), probeMs, probe), now());
        if (stopping) break; if (!await stillConfigured(row) || row.checkedAt !== checkedAt) continue;
        if (links === undefined) throw failure('搜索接口格式不兼容'); checked(row, links);
      } catch (cause) {
        if (stopping) break;
        // A delayed probe must not overwrite a newer foreground result.
        if (await stillConfigured(row) && row.checkedAt === checkedAt && (cause?.searchBudgetMs ?? probeMs) >= probeMs - 1000) failed(row, cause);
      }
    }
    if (!stopping) { state.healthCursor += count; state.lastHealth = now(); persist(); }
  }
  function status() {
    const automatic = state.candidates.filter(row => row.automatic && row.url !== currentPrimary);
    return { enabled: !stopping, discovering: !!discoveryJob, lastDiscovery: state.lastDiscovery, lastHealth: state.lastHealth,
      ...(cloudSaver ? { cloudSaver: { ...cloudSaver } } : {}),
      healthy: automatic.filter(row => row.status === 'healthy' && row.retryAt <= now()).length,
      pending: automatic.filter(row => row.status === 'pending').length,
      suspended: automatic.filter(row => row.status === 'paused').length,
      candidates: state.candidates.map(row => { const url = new URL(row.url); return { apiUrl: url.origin + url.pathname, source: row.source, status: row.status, checkedAt: row.checkedAt, retryAt: row.retryAt, ...(row.error ? { reason: '接口未通过搜索验证，已暂时避开' } : {}) }; }),
      ...(state.discoveryError ? { reason: state.discoveryError } : {}) };
  }
  function discover() {
    if (discoveryJob) return discoveryJob;
    if (stopping || state.lastDiscovery && now() - state.lastDiscovery < DAY) return Promise.resolve(status());
    discoveryJob = track(async () => {
      state.lastDiscovery = now(); state.discoveryError = '';
      const pages = [...sources, deployments[state.discoveryCursor % deployments.length], directories[state.discoveryCursor++ % directories.length]];
      for (const url of pages) {
        if (stopping) break;
        try {
          const body = await text(url, 2500, discoveryRequest, 512 * 1024);
          if (stopping) break;
          const found = [];
          if (url.startsWith('https://api.github.com/')) {
            const metadata = JSON.parse(body);
            for (const { homepage } of Array.isArray(metadata.items) ? metadata.items.slice(0, 5) : [metadata]) {
              try { if (typeof homepage === 'string' && homepage) { const published = new URL(endpoint(homepage)); published.pathname = '/api/search'; published.search = ''; found.push(published.href); } }
              catch { /* A bad published homepage must not hide other deployments. */ }
            }
          }
          for (const match of body.replace(/&amp;/g, '&').matchAll(/https?:\/\/[^\s<>"'()\\]+/gi)) found.push(match[0].replace(/[.,;\]}]+$/, ''));
          for (const value of found.slice(0, 40)) { try { add(candidate(value), sources.includes(url) ? '官方项目' : '公开目录'); } catch { /* Only explicitly published public API endpoints become candidates. */ } }
        } catch { if (stopping) break; state.discoveryError = '部分公开接口目录暂不可访问，保留现有接口'; }
      }
      for (const url of publishedApis) add(url, '公开目录');
      await verifyCandidates(); persist(); return status();
    });
    discoveryJob.then(() => { discoveryJob = undefined; }, () => { discoveryJob = undefined; });
    return discoveryJob;
  }
  function schedule(delay = HEALTH_INTERVAL) {
    clearTimeout(timer);
    if (!started || stopping) return;
    timer = setTimeout(() => {
      const job = !state.lastDiscovery || now() - state.lastDiscovery >= DAY ? discover() : track(verifyCandidates);
      job.catch(() => { if (!stopping) { state.discoveryError = '搜索接口后台验证暂未完成'; persist(); } }).finally(() => schedule());
    }, delay);
    timer.unref?.();
  }
  function settle(entry) {
    entry.pending = entry.apiPending || entry.renderPending || entry.telegramPending || entry.indexPending || entry.qasTelegramPending || entry.cloudSaverPending;
    entry.expires = now() + 2 * 60_000;
    if (!entry.pending) {
      clearTimeout(entry.timeout);
      if (activeQueries.get(entry.activeKey) === entry) activeQueries.delete(entry.activeKey);
    }
  }
  function render(entry, query, merge, report, forceRefresh = false) {
    if (stopping || entry.renderStarted || typeof renderSearch !== 'function') return;
    const key = JSON.stringify([query.title, query.aliases, query.year]);
    for (const [key, work] of rendered) if (!work.pending && work.expires <= now()) rendered.delete(key);
    let work = rendered.get(key);
    if (work && !work.pending && (forceRefresh || !work.useful)) { rendered.delete(key); work = undefined; }
    if (!work) {
      if (rendered.size >= 32) for (const [key, item] of rendered) if (!item.pending) { rendered.delete(key); break; }
      if (rendered.size >= 32) { report('公开网页搜索繁忙，请稍后重试'); return; }
      const controller = new AbortController(), deadline = Math.min(entry.deadline, now() + 45000);
      work = { controller, pending: true, page: entry.page, expires: now() + 2 * 60_000 }; rendered.set(key, work);
      work.promise = track(async () => {
        if (controller.signal.aborted) throw controller.signal.reason;
        let abort;
        const timeout = setTimeout(() => controller.abort(failure('公开网页搜索超时', 504)), Math.max(1, deadline - now()));
        try {
          const rows = await Promise.race([
            track(() => { if (controller.signal.aborted) throw controller.signal.reason; return renderSearch({ title: query.title, aliases: query.aliases, year: query.year, page: work.page }, { signal: controller.signal, deadline }); }),
            new Promise((_, reject) => { abort = () => reject(controller.signal.reason || failure('公开网页搜索已停止', 503, true)); controller.signal.addEventListener('abort', abort, { once: true }); }),
          ]);
          if (!Array.isArray(rows)) throw failure('公开网页搜索响应格式不兼容');
          work.useful = rows.some(row => share(row.url, row.password || '') && classifyQuarkCandidate(row.name, query) !== 'unrelated');
          return rows;
        } finally { clearTimeout(timeout); controller.signal.removeEventListener('abort', abort); work.pending = false; }
      });
    }
    entry.renderStarted = entry.renderPending = entry.pending = true;
    track(async () => {
      try { const rows = await work.promise; merge(rows); if (rows.reason) report('公开网页搜索：' + rows.reason); }
      catch (cause) { if (!stopping) report('公开网页搜索：' + safeFailure(cause).quarkPoolReason); }
      finally { entry.renderPending = false; settle(entry); }
    });
  }
  return {
    request(value, _options = {}) {
      return track(async () => {
        if (stopping) throw failure('公开搜索已停止', 503, true);
        const input = value instanceof URL ? value.href : value, base = endpoint(input, true), parsed = new URL(input);
        const webUrl = parsed.hostname === 'www.bing.com' && parsed.pathname === '/search', web = _options.webSearch === true;
        const keyword = (parsed.searchParams.get(webUrl ? 'q' : 'kw') || '').replace(/\s+site:pan\.quark\.cn\/s\b/gi, '').trim().slice(0, 1000);
        if (!keyword) throw failure('搜索关键词不能为空', 400);
        const qasTelegram = _options.qasTelegram === true;
        const query = queryTerms(keyword, _options.aliases, _options.year), known = knownSharePaths(_options.knownShares, _options.knownShareCodeDates), cacheKey = JSON.stringify([base, keyword, query.words, query.year, web, qasTelegram]);
        const activeKey = JSON.stringify([webUrl ? SIDECAR : base, keyword, query.words, query.year, qasTelegram]), running = activeQueries.get(activeKey), cached = recent.get(cacheKey);
        // A manual archive search keeps the visible public choices in the UI.
        // Don't spend its fresh validation budget on public posts while waiting.
        const snapshot = (entry, pending = entry.pending) => result(entry.qasTelegramPending ? [] : entry.rows.values(), query,
          entry.reason, pending, known, entry.channelPages || entry.indexPages || entry.helperPages, entry.channelProgress);
        if (_options.poll === true) {
          const existing = running || cached;
          return existing && existing.expires > now() ? snapshot(existing, existing.pending || !!existing.fast) : result([], query, '公开搜索检查已结束，请重试搜索');
        }
        if (running) {
          running.webRequested ||= web; recent.set(cacheKey, running);
          if (web) running.startRender?.();
          while (recent.size > 32) recent.delete(recent.keys().next().value);
          await running.foreground;
          if (stopping) throw failure('公开搜索已停止', 503, true);
          return snapshot(running);
        }
        const forceRefresh = _options.forceRefresh === true;
        const restart = forceRefresh && web && !qasTelegram && _options.restart === true;
        if (cached && cached.expires > now() && (cached.fast || cached.pending || !forceRefresh && cached.rows.size)) {
          if (cached.fast) await cached.foreground;
          if (stopping) throw failure('公开搜索已停止', 503, true);
          return snapshot(cached);
        }
        if (activeQueries.size >= 32) throw failure('公开搜索繁忙，请稍后重试', 503, true);
        currentPrimary = web ? undefined : base;
        const primary = add(webUrl ? SIDECAR : base, webUrl ? '内置搜索助手' : '手动配置', false), deadline = now() + API_TIMEOUT;
        if (primary && store.meta(RECALL_KEY) !== '1') {
          store.setMeta(RECALL_KEY, '1');
          if (!primary.automatic && primary.status === 'paused') { primary.status = 'pending'; primary.retryAt = 0; persist(); }
        }
        if (primary?.url === SIDECAR && primary.status === 'paused' && primary.retryAt > now() + 60_000) { primary.status = 'pending'; primary.retryAt = 0; persist(); }
        for (const [key, entry] of recent) if (entry.expires <= now()) recent.delete(key);
        const previousRender = rendered.get(JSON.stringify([query.title, query.aliases, query.year]));
        const previousPage = cached?.page ?? previousRender?.page;
        const page = previousRender?.pending ? previousRender.page : restart ? 0 : forceRefresh && previousPage !== undefined ? (previousPage + 1) % 3 : previousPage ?? 0;
        const history = forceRefresh && (cached?.expires > now() ? cached : [...recent.values()].find(previous => previous.activeKey === activeKey && previous.expires > now()));
        // Indexes run even when an API match skips the web search entirely.
        // Continue their pages independently so the first web page is still read.
        const continuing = history && web && !restart && !qasTelegram;
        const indexPage = continuing ? (history.indexPage + 1) % 3 : 0;
        const nextWords = new Map(continuing ? history.nextWords : []);
        const rows = new Map();
        if (history) for (const [path, row] of history.rows) {
          const copy = { ...row };
          delete copy[priority];
          rows.set(path, copy);
        }
        const entry = { rows, page, indexPage, nextWords, activeKey, controller: new AbortController(), deadline: now() + 45000, apiPending: true, pending: true, webRequested: web, expires: now() + 2 * 60_000 };
        activeQueries.set(activeKey, entry);
        entry.timeout = setTimeout(() => entry.controller.abort(failure('公开搜索超时', 504)), 45000);
        let finish, foregroundTimer;
        entry.fast = new Promise(resolve => { finish = resolve; });
        const notes = new Set();
        // Archive searches share the public search pool. Keep their own outcome
        // first even if the slower public sources have already reported errors.
        const report = (message, archive = false) => {
          if (archive) entry.archiveSummary = message;
          else notes.add(message);
          entry.reason = [entry.archiveSummary, ...notes].filter(Boolean).join('；');
        };
        // A refresh may probe the local helper once across all titles. Public
        // endpoints always observe their full cooldown, including on refresh.
        const paused = primary.retryAt > now();
        const probeHelper = paused && primary.url === SIDECAR && forceRefresh && !qasTelegram && now() >= nextHelperProbe;
        if (probeHelper) nextHelperProbe = now() + 10_000;
        if (paused && !probeHelper) report('已配置搜索接口正在暂缓重试，约 ' + (primary.url === SIDECAR ? Math.ceil((primary.retryAt - now()) / 1000) + ' 秒' : Math.ceil((primary.retryAt - now()) / 60_000) + ' 分钟') + '后重试');
        recent.set(cacheKey, entry); while (recent.size > 32) recent.delete(recent.keys().next().value);
        const merge = (rows, source) => {
          if (stopping || entry.controller.signal.aborted || entry.expires <= now()) return;
          const bulkChannel = source === 'bulk';
          let admitted = 0;
          for (const row of bulkChannel ? ranked(rows, query) : rows) {
            const link = share(row.url, row.password || '');
            if (!link || classify(row.name, query) === 'unrelated') continue;
            const { publishedAt: rawDate, ...item } = row, publishedAt = timestamp(rawDate, now());
            const key = sharePath(link.url), previous = entry.rows.get(key);
            if (bulkChannel && !previous && relevance(row, query) && ++admitted > 16) item[priority] = 1;
            mergeShare(entry.rows, { ...item, ...(publishedAt ? { publishedAt } : {}), ...(row[quarkPasswordDate] === undefined ? {} : { [passwordDate]: row[quarkPasswordDate] }) }, link);
            const merged = entry.rows.get(key);
            if (source === 'archive' || previous?.[priority] === -1) merged[priority] = -1;
            else if (!bulkChannel) delete merged[priority];
            if (relevance(row, query) && !relevance(previous || {}, query)) entry.rows.get(key).name = row.name;
          }
          entry.rows = new Map(ranked(entry.rows.values(), query).slice(0, 128).map(row => [sharePath(row.url), row]));
        };
        entry.startRender = () => render(entry, query, merge, report, forceRefresh);
        entry.foreground = Promise.race([entry.fast, new Promise(resolve => { foregroundTimer = setTimeout(() => {
          if (entry.webRequested) entry.startRender();
          resolve();
        }, 150); })]).finally(() => clearTimeout(foregroundTimer));
        if (cloudSaver && !qasTelegram && !(continuing && history.cloudSaverComplete)) {
          entry.cloudSaverPending = true;
          track(async () => {
            try {
              const rows = await cloudSaverSearch(query.title, { aliases: query.aliases, year: query.year,
                signal: entry.controller.signal, deadline: entry.deadline });
              if (stopping || entry.controller.signal.aborted) return;
              if (rows.reason) {
                cloudSaver = { state: 'unavailable', checkedAt: now() };
                report(rows.reason);
              } else {
                merge(rows, 'cloudsaver');
                entry.cloudSaverComplete = true;
                cloudSaver = { state: 'ok', checkedAt: now(), count: rows.length };
              }
            } catch {
              if (!stopping && !entry.controller.signal.aborted) {
                cloudSaver = { state: 'unavailable', checkedAt: now() };
                report('CloudSaver 搜索暂时不可用');
              }
            } finally { entry.cloudSaverPending = false; settle(entry); }
          });
        } else if (continuing && history.cloudSaverComplete) entry.cloudSaverComplete = true;
        if (qasTelegram && typeof qasTelegramSearch === 'function') {
          entry.qasTelegramPending = true;
          track(async () => {
            try {
              const rows = await qasTelegramSearch(query.title, { aliases: query.aliases, year: query.year, signal: entry.controller.signal, deadline: entry.deadline });
              merge(rows, 'archive');
              if (rows.reason && !rows.partial) {
                report('Telegram 归档搜索失败，' + rows.reason, true);
              } else {
                const matches = new Set(rows.filter(row => relevance(row, query)).map(row => shareIdentity(row.url)).filter(Boolean));
                const status = rows.partial ? 'Telegram 归档已返回部分结果' : 'Telegram 归档搜索完成';
                report([status + '，返回 ' + rows.length + ' 条，匹配 ' + matches.size + ' 条候选', rows.reason].filter(Boolean).join('。'), true);
              }
            } catch (cause) { if (!stopping && !entry.controller.signal.aborted) report('Telegram 归档搜索失败，' + safeFailure(cause).quarkPoolReason, true); }
            finally { entry.qasTelegramPending = false; settle(entry); }
          });
        }
        const startIndexes = () => {
          if (typeof publicIndexSearch !== 'function' || qasTelegram) return;
          entry.indexPending = entry.pending = true;
          track(async () => {
            try {
              const limit = Math.min(entry.deadline, now() + 22000);
              const status = await publicIndexSearch(query, {
                page: indexPage, continuation: continuing ? history.indexContinuation : undefined,
                now, deadline: limit, signal: entry.controller.signal, onResults: merge,
                read: url => text(url, 5500, webRequest, 1024 * 1024, limit, false, entry.controller.signal),
              });
              entry.indexPages = status.more;
              entry.indexContinuation = status.continuation;
              if (status.reason) report(status.reason);
            } catch (cause) { if (!stopping && !entry.controller.signal.aborted) report('公开索引搜索：' + safeFailure(cause).quarkPoolReason); }
            finally { entry.indexPending = false; settle(entry); }
          });
        };
        const startChannels = () => {
          if (typeof telegramSearch !== 'function') return;
          entry.telegramPending = entry.pending = true;
          track(async () => {
            try {
              const limit = Math.min(entry.deadline, now() + 35000);
              for (let batch = 0; batch < 6 && !entry.controller.signal.aborted && now() < limit; batch++) {
                const rows = await telegramSearch(query.title, { aliases: query.aliases, year: query.year, page: (forceRefresh && !restart) || batch ? 1 : 0, now, deadline: limit, signal: entry.controller.signal,
                  onResults: merge,
                  read: (url, duration, maxBytes, deadline, readSignal, deferTimer) => text(url, duration, request, maxBytes, Math.min(limit, deadline ?? limit), true,
                    readSignal ? AbortSignal.any([entry.controller.signal, readSignal]) : entry.controller.signal, deferTimer?.()) });
                merge(rows);
                entry.channelPages = rows.pending === true;
                if (rows.progress) {
                  const { attemptedChannels: attempted, totalChannels: total, failedChannels: failed } = rows.progress;
                  entry.channelProgress = { attempted, total, failed };
                }
                if (rows.reason) report('公开频道搜索：' + rows.reason);
                if (!rows.pending) break;
              }
            } catch (cause) { if (!stopping && !entry.controller.signal.aborted) report('公开频道搜索：' + safeFailure(cause).quarkPoolReason); }
            finally { entry.telegramPending = false; settle(entry); }
          });
        };
        track(async () => { try {
          const backups = state.candidates.filter(row => row.automatic && row.url !== primary.url && row.status === 'healthy' && row.retryAt <= now()).sort((a, b) => b.checkedAt - a.checkedAt);
          if (history?.backups) backups.sort((a, b) => Number(history.backups.includes(a.url)) - Number(history.backups.includes(b.url)));
          const selected = [...(!paused || probeHelper ? [primary] : []), ...backups].slice(0, 2);
          entry.backups = selected.filter(row => row !== primary).map(row => row.url);
          const attempts = [];
          // PanSou waits for the slowest plugin in aggregate mode. On the fixed
          // local helper, race two independent reads through the same two slots.
          // A plugin timeout must not quarantine a working channel transport.
          const split = selected.includes(primary) && primary.url === SIDECAR && typeof telegramSearch === 'function' && !qasTelegram;
          if (split) {
            const offset = nextWords.get(SIDECAR) ?? 0;
            const variants = quarkSearchTitleVariants(query.title);
            const tgWords = [...new Set([variants[1] || query.title, query.title, ...query.aliases, ...query.words])];
            let answered = false, remaining = 2, upstreamFailure;
            for (const src of ['tg', 'plugin']) attempts.push(track(async () => {
              const timeout = src === 'plugin' ? PLUGIN_TIMEOUT : API_TIMEOUT;
              const word = (src === 'tg' ? tgWords : query.words)[offset];
              const url = new URL(apiUrl(SIDECAR, word, forceRefresh));
              url.searchParams.set('src', src);
              try {
                const started = () => {
                  entry.helperPages = offset + 1 < query.words.length;
                  nextWords.set(SIDECAR, (offset + 1) % query.words.length);
                };
                const body = await text(url.href, timeout, request, 2 * 1024 * 1024, Math.min(entry.deadline, now() + timeout), false, entry.controller.signal, started);
                const links = compatible(body, now());
                if (!links) throw failure('搜索接口响应格式不兼容');
                answered = true; checked(primary, links);
                merge(links, src === 'tg' ? 'bulk' : 'plugin');
                return links.filter(link => !known.has(link) && relevance(link, query));
              } catch (cause) {
                if (!cause?.quarkPoolLocal && (cause?.searchBudgetMs ?? timeout) >= 5000) upstreamFailure = cause;
                const reason = safeFailure(cause).quarkPoolReason;
                report((src === 'tg' ? '助手公开频道：' : '助手公开插件：') + (reason === '搜索服务域名解析失败' ? '找不到搜索助手，请确认 pansou 服务已启动' : reason));
                return [];
              } finally {
                if (!--remaining && !answered && upstreamFailure) failed(primary, upstreamFailure);
              }
            }));
          }
          for (const row of selected.filter(row => !split || row !== primary)) attempts.push(track(async () => {
            let answered = false, apiDeadline = deadline;
            // A slow first word can exhaust the API budget on every round.
            // Rotate only when this endpoint actually gets a network slot.
            const offset = nextWords.get(row.url) ?? 0;
            const started = () => nextWords.set(row.url, (offset + 1) % query.words.length);
            for (let index = 0; index < query.words.length; index++) {
              if (stopping || entry.controller.signal.aborted || index && apiDeadline - now() < 250) break;
              const word = query.words[(offset + index) % query.words.length];
              const budget = Math.min(API_TIMEOUT, apiDeadline - now());
              try {
                const links = compatible(await text(apiUrl(row.url, word, forceRefresh), API_TIMEOUT, request, 2 * 1024 * 1024, apiDeadline, false, entry.controller.signal, index === 0 ? started : undefined), now());
                if (links === undefined) throw failure('搜索接口响应格式不兼容'); answered = true; checked(row, links);
                merge(links);
                const fresh = links.filter(link => !known.has(link) && relevance(link, query));
                if (fresh.length) return fresh;
                // Leave room for one full alternate title after a slow valid response.
                if (!index && row.url === SIDECAR) apiDeadline = Math.min(entry.deadline, now() + API_TIMEOUT);
              } catch (cause) {
                // A short optional query does not establish a site-wide failure.
                if (!answered && (cause?.searchBudgetMs ?? budget) >= 5000) failed(row, cause);
                const reason = safeFailure(cause).quarkPoolReason;
                report((row === primary ? '已配置搜索接口：' : '备用搜索接口：') + (row.url === SIDECAR && reason === '搜索服务域名解析失败' ? '找不到搜索助手，请确认 pansou 服务已启动' : reason)); break;
              }
            }
            return [];
          }));
          // Reserve the first slots for the configured API before channel fan-out.
          startChannels();
          startIndexes();
          const first = await new Promise(resolve => {
            let remaining = attempts.length;
            if (!remaining) resolve([]);
            for (const attempt of attempts) attempt.then(links => { if (links.length) resolve(links); else if (!--remaining) resolve([]); }, () => { if (!--remaining) resolve([]); });
          });
          if (stopping) throw failure('公开搜索已停止', 503, true);
          if (first.length) {
            await Promise.allSettled(attempts);
            if (stopping) throw failure('公开搜索已停止', 503, true);
            if (!entry.webRequested) return snapshot(entry, false);
          }
          const webDeadline = Math.min(entry.deadline, now() + 10000);
          const pages = await Promise.allSettled([
            typeof renderSearch === 'function' ? [] : googleSearch(query.title, { aliases: query.aliases, year: query.year, page, titleOnly: true, cooldown: googleCooldown, read: (url, duration, maxBytes, limit, readSignal) => text(url, duration, request, maxBytes, Math.min(webDeadline, limit ?? webDeadline), true, readSignal ? AbortSignal.any([entry.controller.signal, readSignal]) : entry.controller.signal), deadline: webDeadline, now }),
            searchBingQuark(query.title, { aliases: query.aliases, year: query.year, page, titleOnly: true, read: (url, duration, maxBytes, limit, readSignal) => text(url, duration, request, maxBytes, Math.min(webDeadline, limit ?? webDeadline), true, readSignal ? AbortSignal.any([entry.controller.signal, readSignal]) : entry.controller.signal), deadline: webDeadline, now }),
          ]);
          if (stopping) throw failure('公开搜索已停止', 503, true);
          for (const [index, page] of pages.entries()) {
            const name = index === 0 ? 'Google 公开搜索：' : 'Bing 公开搜索：';
            if (page.status === 'fulfilled') { merge(page.value); if (page.value.reason) report(name + page.value.reason); }
            else report(name + safeFailure(page.reason).quarkPoolReason);
          }
          if (entry.webRequested || ![...entry.rows.values()].some(row => relevance(row, query))) entry.startRender();
          return snapshot(entry);
        } catch (cause) { if (!stopping) report(safeFailure(cause).quarkPoolReason); }
        finally { entry.apiPending = false; delete entry.fast; settle(entry); finish(); } });
        await entry.foreground;
        if (stopping) throw failure('公开搜索已停止', 503, true);
        return snapshot(entry);
      });
    },
    status, discover,
    start() { if (!started) { started = true; stopping = false; schedule(0); } },
    async stop() { stopping = true; started = false; clearTimeout(timer); for (const entry of activeQueries.values()) entry.controller.abort(failure('公开搜索已停止', 503, true)); for (const work of rendered.values()) work.controller.abort(failure('公开网页搜索已停止', 503, true)); recent.clear(); rendered.clear(); for (const entry of waiting.splice(0)) entry.reject(failure('公开搜索已停止', 503, true)); while (jobs.size) await Promise.allSettled([...jobs]); activeQueries.clear(); },
  };
}
