import { createHash } from 'node:crypto';
import { requestCatalogSource as networkRequest, validateUrl } from './network.mjs';
import { isNetflixId } from './netflix-catalog.mjs';
import { validQuarkTitleId } from './quark-catalog.mjs';

const HOSTS = new Set(['img1.doubanio.com', 'img2.doubanio.com', 'img3.doubanio.com', 'img5.doubanio.com', 'img9.doubanio.com']);
const MAX_IMAGE = 2 * 1024 * 1024, MAX_CACHE = 16 * 1024 * 1024, CACHE_TTL = 6 * 60 * 60 * 1000;
const MAX_READS = 4, MAX_FLIGHTS = 104, MAX_ATTEMPTS = 6, MAX_REFRESHES = 2;
const NODE_RETRY = 60_000, REFRESH_RETRY = 60_000;
const failure = (message, status = 502, reason) => Object.assign(new Error(message), { status, posterReason: reason });
const canonicalPhoto = /^\/view\/photo\/[ms]_ratio_poster\/public\/p[1-9]\d{0,20}\.(?:jpe?g|png|webp|gif|avif)$/i;
function posterUrl(value, id) {
  let url;
  try { url = validateUrl(value); } catch { throw failure('海报地址不可读取', 404); }
  const allowed = isNetflixId(id) ? url.hostname === 'image.tmdb.org' && /^\/t\/p\/w342\/[a-z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i.test(url.pathname) && !url.search && !url.hash : HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' || url.port || !allowed || url.href.length > 2048) throw failure('海报地址不可读取', 404);
  return url.href;
}

function doubanPhoto(url) {
  const image = new URL(url);
  return HOSTS.has(image.hostname) && !image.search && canonicalPhoto.test(image.pathname) ? image : undefined;
}

function mirrorOf(url) {
  const image = doubanPhoto(url);
  if (!image) return undefined;
  image.hostname = image.hostname === 'img2.doubanio.com' ? 'img3.doubanio.com' : 'img2.doubanio.com';
  return image.href;
}

function smallerVariants(url) {
  const image = doubanPhoto(url);
  if (!image || !image.pathname.startsWith('/view/photo/m_ratio_poster/')) return [];
  image.pathname = image.pathname.replace('/m_ratio_poster/', '/s_ratio_poster/');
  return [image.href, mirrorOf(image.href)];
}
function imageType(body) {
  if (body.length >= 4 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'image/jpeg';
  if (body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (body.length >= 12 && body.toString('ascii', 0, 4) === 'RIFF' && body.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (body.length >= 6 && ['GIF87a', 'GIF89a'].includes(body.toString('ascii', 0, 6))) return 'image/gif';
  if (body.length >= 16 && body.toString('ascii', 4, 8) === 'ftyp' && ['avif', 'avis'].includes(body.toString('ascii', 8, 12))) return 'image/avif';
  return '';
}

export function createQuarkPosters({ catalog, request = networkRequest, now = Date.now, timeout = 8000 } = {}) {
  if (!catalog || typeof catalog !== 'object') throw new Error('海报代理需要已登记的影片目录');
  const cache = new Map(), flights = new Map(), waiting = [], nodeRetryAt = new Map(), refreshRetryAt = new Map();
  const sourceRetryAt = new Map();
  let bytes = 0, active = 0, refreshes = 0, stopped = false;
  function discard(key) { const entry = cache.get(key); if (entry) { bytes -= entry.result.body.length; cache.delete(key); } }
  function release() {
    const next = waiting.shift();
    if (next) { next.signal.removeEventListener('abort', next.abort); next.resolve(); }
    else active--;
  }
  async function acquire(signal) {
    signal.throwIfAborted();
    if (active < MAX_READS) { active++; return; }
    await new Promise((resolve, reject) => {
      const entry = { signal, resolve, abort: () => { const index = waiting.indexOf(entry); if (index >= 0) waiting.splice(index, 1); reject(signal.reason); } };
      waiting.push(entry); signal.addEventListener('abort', entry.abort, { once: true });
    });
  }
  async function load(url, signal, deadline, hasAlternate) {
    let response, abort, timer, attemptSignal = signal;
    const remaining = Math.max(1, deadline - now());
    const budget = hasAlternate && remaining > 2800 ? Math.min(2200, Math.floor(remaining / 2)) : remaining;
    if (budget < remaining) {
      const attempt = new AbortController();
      timer = setTimeout(() => attempt.abort(failure('海报站点读取超时', 502, 'node')), budget);
      attemptSignal = AbortSignal.any([signal, attempt.signal]);
    }
    try {
      signal.throwIfAborted();
      response = await request(url, { followRedirects: false, addressFallback: true, timeout: budget, signal: attemptSignal,
        headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
         ...(new URL(url).hostname === 'image.tmdb.org' ? {} : { referer: 'https://movie.douban.com/' }),
         accept: 'image/webp,image/png,image/jpeg;q=0.9,image/*;q=0.8', 'accept-encoding': 'identity' } });
      attemptSignal.throwIfAborted();
      const status = response.statusCode;
      if (status !== 200) {
        const missing = status === 404 || status === 410;
        const reason = [401, 403, 418].includes(status) ? 'blocked' : status === 429 || status >= 500 ? 'node' : missing ? 'missing' : undefined;
        throw failure('海报暂不可读取', missing ? 404 : 502, reason);
      }
      const type = String(response.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'].includes(type) || !['', 'identity'].includes(String(response.headers?.['content-encoding'] || '').toLowerCase())) throw failure('海报响应不是可用图片', 502, 'invalid');
      const length = response.headers?.['content-length'];
      if (length !== undefined && (!/^\d+$/.test(String(length)) || Number(length) > MAX_IMAGE)) throw failure('海报超过大小限制', 502, 'size');
      abort = () => response.destroy(attemptSignal.reason); attemptSignal.addEventListener('abort', abort, { once: true });
      const chunks = []; let size = 0;
      for await (const chunk of response) { const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); size += part.length; if (size > MAX_IMAGE) throw failure('海报超过大小限制', 502, 'size'); chunks.push(part); }
      attemptSignal.throwIfAborted(); const body = Buffer.concat(chunks);
      if (imageType(body) !== type) throw failure('海报内容不是有效图片', 502, 'invalid');
      return { body, type, etag: '"' + createHash('sha256').update(body).digest('base64url') + '"' };
    } catch (error) {
      if (attemptSignal.aborted) throw attemptSignal.reason;
      const code = error.code || error.cause?.code;
      if (['MEDIA_SOURCE_TIMEOUT', 'CATALOG_DNS_PUBLIC_UNAVAILABLE', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)) throw failure('海报站点暂不可读取', error.status || 502, 'node');
      throw error.status ? error : failure('海报暂不可读取');
    } finally {
      clearTimeout(timer);
      if (abort) attemptSignal.removeEventListener('abort', abort);
      response?.destroy();
    }
  }
  async function consume(job, signal) {
    job.users++; let abort;
    try {
      if (!signal) return await job.promise;
      signal.throwIfAborted();
      return await Promise.race([job.promise, new Promise((_, reject) => { abort = () => reject(signal.reason || failure('海报读取已取消', 499)); signal.addEventListener('abort', abort, { once: true }); })]);
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
      job.users--; if (!job.users && !job.done) job.controller.abort(failure('海报读取已取消', 499));
    }
  }
  function verifiedUrls(id, candidates) {
    if (!Array.isArray(candidates)) return [];
    const urls = new Set();
    for (const value of candidates.slice(0, MAX_ATTEMPTS)) {
      try { urls.add(posterUrl(value, id)); } catch { /* A disallowed candidate must never enter the queue. */ }
    }
    return [...urls];
  }
  function registeredUrls(id) {
    const candidates = catalog.posterCandidates?.(id);
    if (Array.isArray(candidates) && candidates.length) return verifiedUrls(id, candidates);
    const poster = catalog.poster?.(id);
    return poster ? verifiedUrls(id, [poster]) : [];
  }
  async function restore(id, signal, refresh) {
    const recover = typeof catalog.refreshPoster === 'function'
      ? () => catalog.refreshPoster(id, { signal })
      : !refresh && typeof catalog.detail === 'function' ? () => catalog.detail(id) : undefined;
    if (!recover) return;
    signal.throwIfAborted(); let abort;
    const source = isNetflixId(id) ? 'tmdb' : 'douban';
    if (refreshes >= MAX_REFRESHES || sourceRetryAt.get(source) > now() || refreshRetryAt.get(id) > now()) return;
    refreshes++;
    // Keep the slot until the underlying work stops, even if the poster caller has gone away.
    const work = Promise.resolve().then(() => { signal.throwIfAborted(); return recover(); }).finally(() => refreshes--);
    try {
      const detail = await Promise.race([work, new Promise((_, reject) => {
        abort = () => reject(signal.reason); signal.addEventListener('abort', abort, { once: true });
      })]);
      signal.throwIfAborted();
      if (String(detail?.id) !== id) return [];
      return [...new Set([...verifiedUrls(id, detail.posters), ...registeredUrls(id)])];
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error.status !== 404) sourceRetryAt.set(source, now() + REFRESH_RETRY);
      throw error;
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
    }
  }
  function remembered(url) {
    const cached = cache.get(url);
    if (cached && cached.at + CACHE_TTL > now()) { cache.delete(url); cache.set(url, cached); return cached.result; }
    discard(url);
  }
  function alternatives(urls) {
    return [...new Set(urls.flatMap(url => [url, mirrorOf(url)].filter(Boolean)))];
  }
  function rememberFailure(id) {
    refreshRetryAt.delete(id);
    refreshRetryAt.set(id, now() + REFRESH_RETRY);
    if (refreshRetryAt.size > 256) refreshRetryAt.delete(refreshRetryAt.keys().next().value);
  }
  async function tryUrls(urls, signal, deadline, attempt, limit = MAX_ATTEMPTS) {
    const pending = alternatives(urls).filter(url => !attempt.tried.has(url));
    if (!pending.length || attempt.tried.size >= limit) return;
    const nodeCooling = url => Number(nodeRetryAt.get(new URL(url).hostname) > now());
    await acquire(signal);
    try {
      while (pending.length && attempt.tried.size < limit) {
        pending.sort((left, right) => nodeCooling(left) - nodeCooling(right));
        const target = pending.shift();
        if (attempt.tried.has(target)) continue;
        attempt.tried.add(target);
        const cached = remembered(target);
        if (cached) return cached;
        try {
          const result = await load(target, signal, deadline, pending.length > 0);
          if (!stopped) {
            nodeRetryAt.delete(new URL(target).hostname);
            discard(target); cache.set(target, { at: now(), result }); bytes += result.body.length;
            while (cache.size > 128 || bytes > MAX_CACHE) discard(cache.keys().next().value);
          }
          return result;
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          attempt.error ??= error;
          const reason = error.posterReason;
          if (reason === 'node' || reason === 'blocked') nodeRetryAt.set(new URL(target).hostname, now() + NODE_RETRY);
          if (['missing', 'blocked', 'invalid', 'size'].includes(reason)) attempt.refresh = true;
          if (reason === 'size') pending.unshift(...smallerVariants(target));
          // A network guard or refused redirect must not turn into a non-specific retry.
          if (!reason) break;
        }
      }
    } finally { release(); }
  }
  return {
    async get(value, { signal } = {}) {
      if (stopped) throw failure('海报服务已停止', 503);
      signal?.throwIfAborted();
      const id = String(value ?? '');
      if (!validQuarkTitleId(id)) throw failure('影片标识无效', 400);
      const key = `id:${id}`;
      let job = flights.get(key);
      if (!job) {
        const urls = registeredUrls(id);
        for (const url of [...alternatives(urls), ...urls.flatMap(smallerVariants)]) {
          const cached = remembered(url);
          if (cached) return cached;
        }
        if (flights.size >= MAX_FLIGHTS) throw failure('海报读取较多，请稍后重试', 503);
        const controller = new AbortController(), deadline = now() + timeout;
        job = { controller, users: 0, done: false };
        const timer = setTimeout(() => controller.abort(failure('海报读取超时', 504)), timeout);
        job.promise = (async () => {
          const signal = controller.signal, attempt = { tried: new Set(), refresh: !urls.length };
          let result = await tryUrls(urls, signal, deadline, attempt, typeof catalog.refreshPoster === 'function' ? MAX_ATTEMPTS - 2 : MAX_ATTEMPTS);
          if (!result && attempt.refresh && attempt.tried.size < MAX_ATTEMPTS && deadline > now()) {
            let refreshed;
            try { refreshed = await restore(id, signal, urls.length > 0); }
            catch (error) { if (!attempt.error || signal.aborted) throw error; }
            if (refreshed?.length) result = await tryUrls(refreshed, signal, deadline, attempt);
            if (!result && !signal.aborted && refreshed !== undefined) rememberFailure(id);
          }
          if (result) return result;
          throw attempt.error ?? failure('此影片暂无已登记海报', 404);
        })().finally(() => { clearTimeout(timer); job.done = true; flights.delete(key); });
        flights.set(key, job);
      }
      return consume(job, signal);
    },
    async stop() { stopped = true; for (const job of flights.values()) job.controller.abort(failure('海报服务已停止', 503)); await Promise.allSettled([...flights.values()].map(job => job.promise)); cache.clear(); nodeRetryAt.clear(); refreshRetryAt.clear(); sourceRetryAt.clear(); bytes = 0; },
  };
}
