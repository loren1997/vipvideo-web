import { get as httpGet } from 'node:http';
import { isIPv4 } from 'node:net';
import { requestHomeSource, validateUrl } from './network.mjs';

function denied() {
  return Object.assign(new Error('IPTV 地址不属于已配置的频道服务'), { status: 403 });
}

// Only the NAS operator chooses this endpoint. Never take it from a playlist,
// an import or a client request. Leaving it unset keeps public-only validation.
export function managerUrl(value) {
  if (!value) return '';
  const url = new URL(value);
  if (!isIPv4(url.hostname) || !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(url.hostname)
      || url.protocol !== 'http:' || url.port !== '1905' || url.href !== url.origin + '/') throw denied();
  return url.href;
}

export const IPTV_URL = managerUrl(process.env.VIPVIDEO_IPTV_URL);
export const IPTV_PATH = '/api/live/media';
export const managerSources = () => [{ id: 'iptv-manager', name: 'IPTV 频道管理', url: IPTV_URL, enabled: true }];

export function iptvUrl(value) {
  const url = new URL(value);
  if (!IPTV_URL || url.origin + '/' !== IPTV_URL) return validateUrl(value);
  if (url.username || url.password || url.href.length > 8192) throw denied();
  const path = url.pathname;
  const rootChannel = /^\/(?:\d+|[a-z0-9_]+(?:-[a-z0-9_]+)+)$/i;
  const assets = /^\/(?:proxy|relay)\/(?:[\w.-]+\/)*[\w.-]+\.(?:m3u8|ts|m4s|aac|mp4|key|vtt)$/i;
  // The manager's cast variant uses extensionless MPEG-TS segment IDs.
  const cast = !url.search && /^\/ysp-cast\/(?:cast\/[\w-]{1,128}\.m3u8|media\/[a-f0-9]{32})$/.test(path);
  const logo = /^\/(?:logo-cache|logo-pack)\/[\p{L}\d_. +()（）-]+\.(?:png|webp|jpe?g)$/iu;
  if (!rootChannel.test(path) && !assets.test(path) && !cast && !logo.test(decodeURIComponent(path))) throw denied();
  url.hash = '';
  return url;
}

// Read-only transport, a single literal address and no credentials, proxy
// configuration or browser headers. Recheck every redirect at the boundary.
export function createIptvRequest({ localGet = httpGet, publicRequest = requestHomeSource } = {}) {
  return async function read(value, { method = 'GET', headers = {}, timeout = 8000, signal } = {}) {
    if (!IPTV_URL || !['GET', 'HEAD'].includes(method)) throw denied();
    const listing = String(value) === IPTV_URL || String(value) === IPTV_URL + 'playback.xml';
    let url = listing ? new URL(value) : iptvUrl(value);
    const end = Date.now() + timeout;
    const safeHeaders = headers.range ? { range: headers.range } : {};
    for (let i = 0; i <= 3; i++) {
      signal?.throwIfAborted();
      const remaining = end - Date.now();
      if (remaining <= 0) throw Object.assign(new Error('IPTV 请求超时'), { status: 504 });
      if (url.origin + '/' !== IPTV_URL) {
        return publicRequest(url.href, { method, headers: safeHeaders, timeout: remaining, signal });
      }
      const response = await new Promise((resolve, reject) => {
        const request = localGet(url, { method, signal, headers: safeHeaders, agent: false }, resolve);
        const timer = setTimeout(() => request.destroy(Object.assign(new Error('IPTV 请求超时'), { status: 504 })), remaining);
        request.once('response', stream => {
          clearTimeout(timer);
          stream.setTimeout?.(Math.min(remaining, 8000), () => stream.destroy(new Error('IPTV 读取超时')));
          stream.on('error', () => {}); // readText / pipeline handles the stream failure.
        });
        request.once('error', error => { clearTimeout(timer); reject(error); });
      });
      if (![301, 302, 303, 307, 308].includes(response.statusCode)) {
        response.finalUrl = url.href;
        return response;
      }
      response.destroy();
      if (listing || !response.headers.location) throw denied();
      url = iptvUrl(new URL(response.headers.location, url));
    }
    throw Object.assign(new Error('IPTV 频道跳转次数过多'), { status: 502 });
  };
}
export const iptvRequest = createIptvRequest();
