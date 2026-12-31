import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';

function failure(message, status = 502, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { status });
}
const sourceTimeout = (stage, transportStage = stage, connectionAttempts = 0) => Object.assign(failure(stage === 'body' ? '影视源读取超时' : '影视源请求超时'), { code: 'MEDIA_SOURCE_TIMEOUT', stage, transportStage, connectionAttempts });
const RETRYABLE_CONNECTION_ERRORS = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE']);
const REPORTABLE_TRANSPORT_ERRORS = new Set([...RETRYABLE_CONNECTION_ERRORS, 'ENOTFOUND', 'EAI_AGAIN',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']);

export function catalogTransportIssue(error) {
  if (error.code === 'CATALOG_DNS_PUBLIC_UNAVAILABLE') return '域名未能通过系统或备用 DNS 解析到公网地址';
  if (error.code === 'MEDIA_SOURCE_DNS_NONPUBLIC') return '域名解析未返回可用公网地址';
  if (error.code === 'MEDIA_SOURCE_TIMEOUT') {
    return ({ dns: 'DNS 查询超时', connect: '连接超时', tls: 'TLS 握手超时', queued: '连接排队超时', headers: '等待响应超时', body: '读取响应超时' })[error.transportStage] || '请求超时';
  }
  return ({ ENOTFOUND: 'DNS 查询失败', EAI_AGAIN: 'DNS 暂未返回结果', ECONNREFUSED: '连接被拒绝', ECONNRESET: '连接被断开', ETIMEDOUT: '连接超时', TimeoutError: '请求超时' })[error.cause?.code || error.code || error.name] || '';
}

export function isPublicAddress(value) {
  const address = String(value).replace(/^\[|\]$/g, '').toLowerCase();
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113));
  }
  if (family !== 6) return false;
  let expanded = address;
  if (expanded.includes('.')) {
    const split = expanded.lastIndexOf(':');
    const octets = expanded.slice(split + 1).split('.').map(Number);
    expanded = `${expanded.slice(0, split)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const [left, right] = expanded.split('::');
  const start = left ? left.split(':').map(part => parseInt(part, 16)) : [];
  const end = right ? right.split(':').map(part => parseInt(part, 16)) : [];
  const words = right === undefined ? start : [...start, ...Array(8 - start.length - end.length).fill(0), ...end];
  if (words.slice(0, 5).every(word => word === 0) && words[5] === 0xffff) {
    return isPublicAddress(`${words[6] >> 8}.${words[6] & 255}.${words[7] >> 8}.${words[7] & 255}`);
  }
  return words[0] >= 0x2000 && words[0] <= 0x3fff &&
    !(words[0] === 0x2001 && (words[1] <= 0x01ff || words[1] === 0x0db8)) &&
    words[0] !== 0x2002 && !(words[0] === 0x3fff && words[1] < 0x1000);
}

export function validateUrl(value) {
  let url;
  try { url = new URL(value); } catch (cause) { throw failure('链接格式无效', 400, cause); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw failure('仅支持不含用户名和密码的 HTTP / HTTPS 链接', 400);
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (hostname.toLowerCase() === 'localhost' || hostname.toLowerCase().endsWith('.localhost') ||
      (isIP(hostname) && !isPublicAddress(hostname))) {
    throw failure('不允许访问内网或保留地址', 403);
  }
  url.hash = '';
  return url;
}

export function matchingRange(status, header, start, end) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(header('content-range') || ''));
  if (status !== 206 || !match) return false;
  const [first, last, size] = match.slice(1).map(Number), length = header('content-length');
  return [first, last, size].every(Number.isSafeInteger) && first === start && last >= first && size > last &&
    (end === undefined || last === Math.min(end, size - 1)) &&
    (length === undefined || length === null || /^\d+$/.test(String(length)) && Number(length) === last - first + 1);
}

export function createRequest({ lookup = dnsLookup, httpRequest = http.request, httpsRequest = https.request } = {}) {
  const pools = keepAlive => ({ 'http:': new http.Agent({ keepAlive, maxSockets: 6, maxTotalSockets: 24, maxFreeSockets: 2, timeout: 15000 }),
    'https:': new https.Agent({ keepAlive, maxSockets: 6, maxTotalSockets: 24, maxFreeSockets: 2, timeout: 15000 }) });
  const agents = pools(true), retryAgents = pools(false);
  for (const agent of [...Object.values(agents), ...Object.values(retryAgents)]) {
    const getName = agent.getName;
    // 仅复用同一组已验证公网 IP 的连接，DNS 候选变化仍需重新校验并建连。
    agent.getName = function (options) { return `${getName.call(this, options)}:${options.validatedAddress}`; };
  }
  return async function safeRequest(value, { headers = {}, timeout = 8000, method = 'GET', body, followRedirects = true, signal, addressFallback = false, verifiedDnsOrigins, retrySlowRange = false } = {}) {
    if (!['GET', 'HEAD', 'POST'].includes(method)) throw failure('不支持的请求方法', 400);
    if (typeof followRedirects !== 'boolean') throw failure('重定向设置无效', 400);
    if (typeof addressFallback !== 'boolean') throw failure('地址备选设置无效', 400);
    if (body !== undefined && (method !== 'POST' || !(typeof body === 'string' || Buffer.isBuffer(body)) || Buffer.byteLength(body) > 65536)) throw failure('请求正文无效或超过 64 KiB', 400);
    const deadline = Date.now() + timeout;
    let url = validateUrl(value);
    let requestHeaders = { ...headers };
    let retried = false;
    try {
      for (let redirects = 0; redirects <= 3; redirects++) {
        signal?.throwIfAborted();
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw sourceTimeout('dns');
        let timer;
        const hostname = url.hostname.replace(/^\[|\]$/g, '');
        const literalFamily = isIP(hostname);
        const records = await Promise.race([
          literalFamily ? [{ address: hostname, family: literalFamily }] : lookup(hostname, { all: true, verbatim: true }, {
            origin: url.origin, standardHttps: url.protocol === 'https:' && !url.port, verifiedDnsOrigins, deadline, signal,
          }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(sourceTimeout('dns')), remaining); }),
        ]).finally(() => clearTimeout(timer));
        signal?.throwIfAborted();
        const publicRecords = records.filter(record => isPublicAddress(record.address));
        if (!publicRecords.length) {
          throw Object.assign(failure('不允许访问内网或保留地址', 403), { code: 'MEDIA_SOURCE_DNS_NONPUBLIC', stage: 'dns', transportStage: 'dns' });
        }
        const selected = publicRecords.find(record => record.family === 4) || publicRecords[0];
        const candidates = [selected, ...publicRecords].filter((record, index, rows) => rows.findIndex(other => other.family === record.family && other.address === record.address) === index)
          .slice(0, addressFallback && ['GET', 'HEAD'].includes(method) ? 2 : 1);
        const send = (pinned = candidates, fresh = false, previousAttempts = 0) => new Promise((resolve, reject) => {
          signal?.throwIfAborted();
          if (deadline <= Date.now()) throw sourceTimeout('headers');
          const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
          const attemptHeaders = { 'accept-encoding': 'identity', ...requestHeaders };
          if (fresh) {
            for (const key of Object.keys(attemptHeaders)) if (key.toLowerCase() === 'connection') delete attemptHeaders[key];
            // A bounded nonpersistent pool must not hand a completed retry socket to queued requests.
            attemptHeaders.connection = 'close';
          }
          let received = false, socket, connectedAddress, transportStage = 'queued';
          const connectionAttempts = () => previousAttempts + (outgoing.reusedSocket || !socket ? 0 : socket.autoSelectFamilyAttemptedAddresses?.length || 1);
          const connected = () => { connectedAddress = socket.remoteAddress; transportStage = socket.encrypted ? 'tls' : 'headers'; };
          const secured = () => { connectedAddress ||= socket.remoteAddress; transportStage = 'headers'; };
          const assigned = current => {
            socket = current;
            connectedAddress = socket.remoteAddress;
            transportStage = socket.connecting ? 'connect' : socket.encrypted && !socket.authorized && !outgoing.reusedSocket ? 'tls' : 'headers';
            socket.once('connect', connected); socket.once('secureConnect', secured);
          };
          const addressKey = pinned.length === 1 ? pinned[0].address : pinned.map(record => `${record.family}/${record.address}`).join(',');
          const activeRange = retrySlowRange && addressFallback && method === 'GET' && !retried &&
            /^bytes=(\d+)-(\d+)$/.exec(attemptHeaders.range);
          const retryRange = () => {
            retried = true;
            const alternate = pinned.find(row => row.address !== (connectedAddress || pinned[0].address));
            resolve(send(alternate ? [alternate] : pinned, true, connectionAttempts()));
          };
          const outgoing = transport(url, {
            method, agent: (fresh ? retryAgents : agents)[url.protocol], validatedAddress: addressKey, signal,
            autoSelectFamily: pinned.length > 1,
            headers: attemptHeaders,
            // 只返回已验证的候选地址，等 TLS 套接字完成初始化后再开始拨号。
            lookup: (_host, options, callback) => options.all
              ? process.nextTick(callback, null, pinned)
              : process.nextTick(callback, null, pinned[0].address, pinned[0].family),
          }, response => {
            received = true;
            // Only retry before exposing any bytes. A second bad range still
            // reaches the bridge's fail-closed validation, never the decoder.
            if (activeRange && !retried && [200, 206].includes(response.statusCode) && !signal?.aborted && Date.now() < deadline &&
                !matchingRange(response.statusCode, key => response.headers[key], Number(activeRange[1]), Number(activeRange[2]))) {
              response.destroy();
              retryRange();
              return;
            }
            response.setTimeout?.(timeout, () => response.destroy(sourceTimeout('body', 'body', connectionAttempts())));
            resolve(response);
          });
          // An active encoder can run out of buffered video before a stalled range
          // gets its first byte. Share the existing retry and deadline with TLS recovery.
          const remainingMs = Math.max(1, deadline - Date.now());
          const earlyRetry = activeRange && remainingMs > 10_000;
          const headerTimer = setTimeout(() => outgoing.destroy(sourceTimeout('headers', transportStage, connectionAttempts())), earlyRetry ? 5000 : remainingMs);
          const cleanup = () => { clearTimeout(headerTimer); outgoing.off('socket', assigned); socket?.off('connect', connected); socket?.off('secureConnect', secured); };
          outgoing.once('socket', assigned);
          outgoing.once('response', cleanup);
          outgoing.once('error', error => {
            cleanup();
            if (!retried && !received && ['GET', 'HEAD'].includes(method) && !signal?.aborted && Date.now() < deadline) {
              if ((earlyRetry && error.code === 'MEDIA_SOURCE_TIMEOUT') ||
                  (activeRange && ['ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(error.code))) {
                retryRange();
                return;
              }
              if (outgoing.reusedSocket === true && error.code === 'ECONNRESET') {
                retried = true;
                resolve(send(pinned, true, connectionAttempts()));
                return;
              }
              if (!outgoing.reusedSocket && pinned.length > 1 && RETRYABLE_CONNECTION_ERRORS.has(error.code)) {
                // Native address selection stops after TCP connects, even if TLS or the first HTTP exchange then fails.
                const attempted = socket?.autoSelectFamilyAttemptedAddresses?.map(address => address.slice(0, address.lastIndexOf(':')));
                const alternate = pinned.find(row => connectedAddress ? row.address !== connectedAddress
                  : attempted?.length ? !attempted.includes(row.address) : row.address !== pinned[0].address);
                if (alternate) {
                  retried = true;
                  resolve(send([alternate], true, connectionAttempts()));
                  return;
                }
              }
            }
            if (error.status || signal?.aborted) reject(error);
            else reject(Object.assign(failure('无法连接影视源，请稍后重试', 502, error), {
              stage: 'headers', transportStage, connectionAttempts: connectionAttempts(),
              ...(REPORTABLE_TRANSPORT_ERRORS.has(error.code) ? { transportCode: error.code } : {}),
            }));
          });
          outgoing.end(body);
        });
        const response = await send();
        response.finalUrl = url.href;
        if (![301, 302, 303, 307, 308].includes(response.statusCode)) return response;
        const location = response.headers.location;
        response.destroy();
        if (!followRedirects || method === 'POST') throw failure('此请求不允许重定向');
        if (!location) throw failure('影视源重定向缺少目标链接');
        if (redirects === 3) throw failure('影视源重定向次数过多');
        const next = validateUrl(new URL(location, url).href);
        if (next.origin !== url.origin) requestHeaders = Object.fromEntries(Object.entries(requestHeaders).filter(([key]) => !['cookie', 'authorization', 'proxy-authorization'].includes(key.toLowerCase())));
        url = next;
      }
    } catch (cause) {
      if (cause.status) throw cause;
      throw failure('无法连接影视源，请稍后重试', 502, cause);
    }
  };
}

export const request = createRequest();

const CATALOG_DNS_HOSTS = new Set([
  'm.douban.com', 'img1.doubanio.com', 'img2.doubanio.com', 'img3.doubanio.com', 'img5.doubanio.com', 'img9.doubanio.com',
  'api.themoviedb.org', 'files.tmdb.org', 'image.tmdb.org',
]);
const QUARK_DRIVE_HOSTS = new Set(['drive.quark.cn', 'drive-h.quark.cn']);
// Keep API and download origins fixed even when the file URL comes from a provider.
const QUARK_SUBTITLE_HOSTS = new Set([
  'api.subdl.com', 'dl.subdl.com', 'api.assrt.net', 'file0.assrt.net',
  'api.opensubtitles.com', 'www.opensubtitles.com',
  'www.shooter.cn', 'api-shoulei-ssl.xunlei.com', 'subtitle.v.geilijiasu.com',
  'www.subhd.cc', 'zimuku.org', 'subtitles.website', 'www.subtitlecat.com',
]);
// Anonymous sources never share the hosts or credentials of the keyed APIs.
const PUBLIC_SUBTITLE_ACCEPT = new Map([
  ['v3-cinemeta.strem.io', 'application/json'],
  ['opensubtitles-v3.strem.io', 'application/json'],
  ['subs5.strem.io', 'text/plain, application/x-subrip, application/octet-stream'],
]);
// Only built-in HTTPS search and discovery services may use the resolver.
// Discovered APIs, arbitrary article URLs and the local sidecar are not added.
const QUARK_SEARCH_HOSTS = new Set([
  'cn.bing.com', 'www.bing.com', 'www.google.com', 't.me',
  'so.252035.xyz', 'pansou.252035.xyz', 'www.pansousuo.com',
  'squark.cc.cd', 'quark4k.com', 'www.quarktv.com', 'houtupan.com',
  'api.github.com', 'raw.githubusercontent.com',
]);
const EMPTY_DNS_ERRORS = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENODATA']);
export const isQuarkHostname = hostname => ['quark.cn', 'uc.cn'].some(domain => hostname === domain || hostname.endsWith(`.${domain}`));

function createPublicDnsRequest(allowFallback, { lookup = dnsLookup, dohRequest = request, now = Date.now, httpRequest, httpsRequest } = {}, { retryDns = false } = {}) {
  const cache = new Map(), flights = new Map();
  const dnsTimeout = 2200;

  async function queryPublic(hostname) {
    const query = new URLSearchParams({ name: hostname, type: 'A' });
    const signal = AbortSignal.timeout(dnsTimeout);
    let response;
    try {
      // The literal resolver address avoids another lookup through the same NAS DNS.
      response = await dohRequest(`https://1.1.1.1/dns-query?${query}`, {
        headers: { accept: 'application/dns-json' }, followRedirects: false, timeout: dnsTimeout, signal,
      });
      if (response.statusCode !== 200) return { transient: [500, 502, 503, 504].includes(response.statusCode) };
      const answer = JSON.parse(await readText(response, 16 * 1024));
      if (answer.Status !== 0 || !Array.isArray(answer.Answer)) return { transient: answer.Status === 2 };
      const addresses = answer.Answer.filter(row => row?.type === 1 && isIP(row.data) === 4 && isPublicAddress(row.data));
      let ttl = 30;
      for (const row of addresses) if (Number.isInteger(row.TTL) && row.TTL >= 0) ttl = Math.min(ttl, row.TTL);
      return { records: addresses.map(row => ({ address: row.data, family: 4 })), ttl };
    } catch (error) {
      const code = error.transportCode ?? error.cause?.code ?? error.code;
      return { transient: signal.aborted || code === 'MEDIA_SOURCE_TIMEOUT' || RETRYABLE_CONNECTION_ERRORS.has(code) };
    } finally { response?.destroy(); }
  }

  async function resolvePublic(hostname, { deadline, signal }) {
    const cached = cache.get(hostname);
    if (cached?.until > now()) return cached.records;
    if (!flights.has(hostname)) {
      const flight = (async () => {
        // Retry only DNS before opening the API connection. Never replay a Quark POST.
        let result = await queryPublic(hostname);
        if (retryDns && result.transient && !signal?.aborted && deadline - Date.now() > dnsTimeout) {
          result = await queryPublic(hostname);
        }
        // Coalesce bursts, but let the player's 700 ms startup retry query DNS again.
        const { records = [], ttl = retryDns && result.transient ? 0.5 : 30 } = result;
        cache.delete(hostname);
        cache.set(hostname, { records, until: now() + ttl * 1000 });
        if (cache.size > 128) cache.delete(cache.keys().next().value);
        return records;
      })().finally(() => flights.delete(hostname));
      flights.set(hostname, flight);
    }
    return flights.get(hostname);
  }

  return createRequest({ httpRequest, httpsRequest, async lookup(hostname, options, context) {
    let records;
    try { records = await lookup(hostname, options); }
    catch (error) {
      if (!EMPTY_DNS_ERRORS.has(error.code) || !allowFallback(hostname, context, [])) throw error;
      records = [];
    }
    if (records.some(record => isPublicAddress(record.address)) || !allowFallback(hostname, context, records)) return records;
    const publicRecords = await resolvePublic(hostname, context);
    if (publicRecords.length) return publicRecords;
    throw Object.assign(failure('域名未能通过系统或备用 DNS 解析到公网地址', 403), { code: 'CATALOG_DNS_PUBLIC_UNAVAILABLE', stage: 'dns', transportStage: 'dns' });
  } });
}

export function createCatalogSourceRequest(options) {
  return createPublicDnsRequest(hostname => CATALOG_DNS_HOSTS.has(hostname), options);
}

export const requestCatalogSource = createCatalogSourceRequest();

// Only the read-only library transport can recover proxy-generated Fake-IP
// answers. Never forward a local name, a private answer or a redirected host.
export function createHomeSourceRequest(options) {
  const read = createPublicDnsRequest((host, { origin, verifiedDnsOrigins }, records) =>
    verifiedDnsOrigins?.has(origin) &&
    /^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i.test(host) &&
    !/\.(?:arpa|home|local|localhost|lan|internal|localdomain|corp|test|invalid|example|onion)$/i.test(host) &&
    records.length > 0 && records.every(({ address }) => isIP(address) === 4 && /^198\.(?:18|19)\./.test(address)),
  options, { retryDns: true });
  return (value, settings = {}) => {
    const url = validateUrl(value);
    const eligible = ['GET', 'HEAD'].includes(settings.method ?? 'GET') && settings.body === undefined;
    return read(url.href, { ...settings, addressFallback: eligible, verifiedDnsOrigins: eligible ? new Set([url.origin]) : undefined });
  };
}

export const requestHomeSource = createHomeSourceRequest();

export function createQuarkSearchSourceRequest(options) {
  return createPublicDnsRequest((hostname, { standardHttps }) => standardHttps && QUARK_SEARCH_HOSTS.has(hostname), options, { retryDns: true });
}

export function createQuarkSubtitleRequest(options) {
  const request = createPublicDnsRequest(hostname => QUARK_SUBTITLE_HOSTS.has(hostname), options, { retryDns: true });
  return async (value, settings) => {
    const url = validateUrl(value);
    if (url.protocol !== 'https:' || url.port || !QUARK_SUBTITLE_HOSTS.has(url.hostname)) {
      throw failure('在线字幕请求目标无效', 400);
    }
    return request(url.href, { ...settings, followRedirects: false, addressFallback: true });
  };
}

export const requestQuarkSubtitle = createQuarkSubtitleRequest();

export function createPublicSubtitleRequest(options) {
  const request = createPublicDnsRequest(hostname => PUBLIC_SUBTITLE_ACCEPT.has(hostname), options, { retryDns: true });
  return async (value, { timeout, signal } = {}) => {
    const url = validateUrl(value);
    const accept = PUBLIC_SUBTITLE_ACCEPT.get(url.hostname);
    if (url.protocol !== 'https:' || url.port || !accept) throw failure('公共字幕请求目标无效', 400);
    return request(url.href, {
      method: 'GET', headers: { accept, 'user-agent': 'VipVideo v1.0' },
      timeout, signal, followRedirects: false, addressFallback: true,
    });
  };
}

export const requestPublicSubtitle = createPublicSubtitleRequest();

export function createQuarkDriveRequest(options) {
  const request = createPublicDnsRequest(hostname => QUARK_DRIVE_HOSTS.has(hostname), options, { retryDns: true });
  return async (value, settings) => {
    const url = validateUrl(value);
    if (url.protocol !== 'https:' || url.port || !QUARK_DRIVE_HOSTS.has(url.hostname) || !url.pathname.startsWith('/1/clouddrive/')) {
      throw failure('夸克接口请求目标无效', 400);
    }
    return request(url.href, { ...settings, followRedirects: false, addressFallback: true });
  };
}

export const requestQuarkDrive = createQuarkDriveRequest();

export function createQuarkMediaRequest(options) {
  return createPublicDnsRequest((hostname, { standardHttps, origin, verifiedDnsOrigins }) => standardHttps &&
    (isQuarkHostname(hostname) || verifiedDnsOrigins instanceof Set && verifiedDnsOrigins.has(origin)), options, { retryDns: true });
}

export const requestQuarkMedia = createQuarkMediaRequest();

export async function readBuffer(response, maxBytes = 4 * 1024 * 1024) {
  const encoding = String(response.headers?.['content-encoding'] || 'identity').toLowerCase();
  const decompressors = { gzip: createGunzip, deflate: createInflate, br: createBrotliDecompress };
  if (encoding !== 'identity' && !decompressors[encoding]) {
    response.destroy();
    throw failure('影视源使用了不支持的内容编码');
  }
  const stream = encoding === 'identity' ? response : response.pipe(decompressors[encoding]());
  const onError = error => stream.destroy(error);
  if (stream !== response) response.on('error', onError);
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > maxBytes) throw failure('影视源响应过大');
      chunks.push(bytes);
    }
    return Buffer.concat(chunks);
  } catch (cause) {
    response.destroy();
    stream.destroy();
    throw cause.status ? cause : failure('读取影视源失败', 502, cause);
  } finally {
    if (stream !== response) response.off('error', onError);
  }
}

export async function readText(response, maxBytes) {
  return (await readBuffer(response, maxBytes)).toString('utf8');
}
