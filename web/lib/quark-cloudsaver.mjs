import { readText } from './network.mjs';
import { classifyQuarkCandidate, quarkSearchTitleVariants } from './quark-google-search.mjs';
import { telegramTitlePrefix } from './quark-telegram-search.mjs';

const LOGIN = '/api/user/login';
const AUTH = new Error('CloudSaver 认证失败，请检查账号或令牌');
const DENIED = new Error('CloudSaver 拒绝访问，请检查搜索权限');
const TIMEOUT = new Error('CloudSaver 搜索超时');
const INVALID = new Error('CloudSaver 搜索响应格式不正确');
const BUSY = new Error('CloudSaver 查询频繁，请稍后重试');
const failure = reason => Object.assign([], { reason });
const validToken = value => typeof value === 'string' && value.length <= 8192 && /^[\w.+~/-]+=*$/.test(value);
const keyword = value => typeof value === 'string' && value.length <= 300 && /[\p{L}\p{N}]/u.test(value)
  && !/[\u0000-\u001f\u007f]|^\s*[/@]|:\/\/|t\.me\//i.test(value);

function share(value) {
  // The original open-source server returns strings. Newer CloudSaver
  // releases attach a cloudType to each link in a mixed-provider post.
  const raw = typeof value === 'string' ? value : value?.cloudType === 'quark' && value.link;
  if (typeof raw !== 'string' || raw.length > 2048) return;
  const match = /^https:\/\/pan\.quark\.cn\/s\/([a-z0-9]{6,32})\/?(?:\?([^#\s]*))?(?:#\/list\/share\/(0|[a-f0-9]{32})\/?)?$/i.exec(raw);
  if (!match) return;
  const codes = new URLSearchParams(match[2]?.replace(/&amp;/gi, '&')).getAll('pwd');
  if (codes.length > 1 || !/^[a-z0-9]{0,16}$/i.test(codes[0] || '')) return;
  const folder = match[3] && match[3] !== '0' ? '#/list/share/' + match[3].toLowerCase() : '';
  return 'https://pan.quark.cn/s/' + match[1] + (codes[0] ? '?pwd=' + codes[0] : '') + folder;
}

function extract(data, query, now) {
  if (!Array.isArray(data)) throw INVALID;
  const rows = new Map();
  let scanned = 0;
  for (const channel of data.slice(0, 128)) {
    if (!Array.isArray(channel?.list)) throw INVALID;
    for (const item of channel.list.slice(0, 40)) {
      if (++scanned > 600) return [...rows.values()];
      if (typeof item?.title !== 'string' || item.title.length > 1000 || !Array.isArray(item.cloudLinks)) continue;
      const links = item.cloudLinks.slice(0, 20).map(share).filter(Boolean);
      if (!links.length) continue;
      // Only a post's own heading identifies the film. Description text
      // and the post's publication date cannot establish a release year.
      const name = item.title.replace(/<[^>]*>/g, '').replace(/&amp;/gi, '&').replace(/&(?:lrm|rlm|nbsp);/gi, ' ')
        .replace(/[\u0000-\u001f\u007f\s]+/gu, ' ').trim().replace(telegramTitlePrefix, '');
      if (!name || name.length > 300 || classifyQuarkCandidate(name, query) !== 'matched') continue;
      const date = typeof item.pubDate === 'string' && /^\d{4}-\d\d-\d\d[T ]/.test(item.pubDate) && item.pubDate.length <= 64
        ? Date.parse(item.pubDate) : NaN;
      const publishedAt = date > 0 && date <= now + 86400000 ? date : 0;
      for (const url of links) {
        if (!rows.has(url) || publishedAt > (rows.get(url).publishedAt || 0)) {
          rows.set(url, { name, url, ...(publishedAt ? { publishedAt } : {}) });
        }
        if (rows.size >= 40) return [...rows.values()];
      }
    }
  }
  return [...rows.values()];
}

// Keep both the connection and the response stream under the caller's
// deadline, even when a queued request has not opened a socket yet.
async function untilAbort(work, signal) {
  let stop;
  const aborted = new Promise((_, reject) => {
    stop = () => reject(TIMEOUT);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([work, aborted]); }
  finally { signal.removeEventListener('abort', stop); }
}

export function createCloudSaverSearch({ request, now = Date.now, username, password, token } = {}) {
  if (typeof request !== 'function') return;
  const canLogin = typeof username === 'string' && !!username && typeof password === 'string' && !!password;
  let session = token, login;
  return async function search(title, { aliases, year, signal, deadline } = {}) {
    signal?.throwIfAborted();
    if (!keyword(title) || (year && !/^(?:19|20)\d{2}$/.test(String(year)))) return [];
    if (session ? !validToken(session) : (username || password) && !canLogin) return failure(AUTH.message);
    const end = Math.min(now() + 18000, Number.isFinite(deadline) ? deadline : Infinity);
    if (end <= now()) return failure(TIMEOUT.message);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), end - now());
    const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const check = () => { if (active.aborted || now() >= end) throw TIMEOUT; };
    async function api(path, bearer) {
      check();
      const headers = { accept: 'application/json' };
      const body = path === LOGIN ? JSON.stringify({ username, password }) : undefined;
      if (body) Object.assign(headers, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      if (bearer) headers.authorization = 'Bearer ' + bearer;
      const response = await request(path, { method: body ? 'POST' : 'GET', headers, body, signal: active, timeout: Math.max(1, end - now()) });
      const close = () => response.destroy();
      active.addEventListener('abort', close, { once: true });
      try {
        check();
        if (response.statusCode === 401) throw AUTH;
        if (response.statusCode === 403) throw DENIED;
        if (response.statusCode === 429) throw BUSY;
        if ([408, 504].includes(response.statusCode)) throw TIMEOUT;
        if (response.statusCode !== 200) throw INVALID;
        const result = JSON.parse(await readText(response, body ? 65536 : 2 * 1024 * 1024));
        check();
        if (result?.success !== true) {
          if (body || result?.code === 401 || (typeof result?.message === 'string' &&
            /(?:无效的?|未提供|已过期)\s*token|token\s*(?:无效|已?过期)|未登录|请先登录|unauthorized/i.test(result.message))) throw AUTH;
          throw INVALID;
        }
        return result.data;
      } finally { active.removeEventListener('abort', close); close(); }
    }
    function authenticate() {
      // Share a concurrent refresh, never include a stale token on login.
      login ??= untilAbort(api(LOGIN), active).then(data => {
        if (!validToken(data?.token)) throw AUTH;
        session = data.token;
      }).finally(() => { login = undefined; });
      return untilAbort(login, active);
    }
    try {
      let refreshed = false;
      if (!session && canLogin) { await authenticate(); refreshed = true; }
      const variants = quarkSearchTitleVariants(title);
      const names = (Array.isArray(aliases) ? aliases : []).slice(0, 10).filter(keyword).map(value => value.trim());
      const query = { title, aliases: names, year, requireYear: !!year };
      const words = new Set([...variants.slice(0, 2), ...names, ...variants.slice(2)]);
      for (const word of [...words].slice(0, 3)) {
        const path = '/api/search?' + new URLSearchParams({ keyword: word });
        const used = session;
        let data;
        try { data = await untilAbort(api(path, used), active); }
        catch (error) {
          if (error !== AUTH || !canLogin || refreshed) throw error;
          if (session === used) await authenticate();
          refreshed = true;
          data = await untilAbort(api(path, session), active);
        }
        const rows = extract(data, query, now());
        if (rows.length) return rows;
      }
      return [];
    } catch (error) {
      signal?.throwIfAborted();
      if (active.aborted || now() >= end || error?.code === 'ETIMEDOUT') return failure(TIMEOUT.message);
      if ([AUTH, DENIED, BUSY, INVALID, TIMEOUT].includes(error)) return failure(error.message);
      return failure(error instanceof SyntaxError ? INVALID.message : 'CloudSaver 搜索服务暂时无法读取');
    } finally { clearTimeout(timer); }
  };
}
