import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { iptvUrl, IPTV_URL } from './iptv.mjs';
import { request as networkRequest, readText, validateUrl } from './network.mjs';

function failure(message, status = 502, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { status });
}

// Compare complete sliding media windows only. A partial update does not describe
// the same sequence range as a full playlist, even at the same playback instant.
function liveWindow(lines) {
  let first, count = 0, segments = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^#EXT-X-(?:STREAM-INF:|I-FRAME-STREAM-INF:|IMAGE-STREAM-INF:|MEDIA:|ENDLIST|PLAYLIST-TYPE:\s*VOD|SKIP:|PART:|PRELOAD-HINT:|I-FRAMES-ONLY)/.test(line)) return;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const match = /^#EXT-X-MEDIA-SEQUENCE:\s*(\d+)$/.exec(line);
      if (!match || first !== undefined) return;
      first = Number(match[1]);
    } else if (line.startsWith('#EXTINF:')) count++;
    else if (line && !line.startsWith('#')) segments++;
  }
  if (!count || count !== segments || !Number.isSafeInteger(first + count)) return;
  return { first, last: first + count - 1 };
}

function switchedWindow(previous, next, now) {
  // Allow overlapping windows, repeated responses and substantial ordinary
  // movement while a player is paused, even for half-second segments.
  const margin = Math.max(32, 2 * (previous.last - previous.first + 1));
  const elapsed = Math.max(0, now - previous.at);
  return next.last < previous.first - margin || next.first > previous.last + margin + Math.ceil(elapsed / 500);
}

export function createMedia({ request = networkRequest, secret = randomBytes(32), proxyPath = '/api/media', managed = false } = {}) {
  if (typeof proxyPath !== 'string' || !/^\/api\/[a-z0-9/_-]{1,120}$/i.test(proxyPath)) throw failure('媒体转发路径无效', 400);
  // shortcut: 媒体凭证两小时后需重新打开影片，需要连续长时播放时增加自动续签。
  const lifetime = 2 * 60 * 60 * 1000;
  const windows = new Map(), idle = 120_000, maxWindows = 256;
  let serial = 0;
  const sign = value => createHmac('sha256', secret).update(value).digest('base64url');
  // The IPTV service may return short-lived upstream credentials in paths
  // and queries. Expose opaque, bounded references even for nested HLS assets.
  const validate = managed ? iptvUrl : validateUrl;
  const references = new Map();
  function proxyUrl(url, type, expires = Date.now() + lifetime, liveId) {
    const target = validate(url);
    const data = { type, expires, liveId: type === 'hls' ? liveId : undefined };
    if (managed) {
      data.ref = sign('iptv:' + target.href);
      data.suffix = target.pathname.match(/\.(m3u8|mp4|m4s|ts|aac|vtt|key)$/i)?.[1]?.toLowerCase();
      references.delete(data.ref);
      references.set(data.ref, target.href);
      if (references.size > 4096) references.delete(references.keys().next().value);
    } else data.url = target.href;
    const payload = Buffer.from(JSON.stringify(data)).toString('base64url');
    return `${proxyPath}?token=${payload}.${sign(payload)}`;
  }
  function verify(token) {
    if (typeof token !== 'string' || token.length > 16384) throw failure('媒体凭证无效', 403);
    const [payload, signature, extra] = token.split('.');
    if (!payload || extra !== undefined || !/^[A-Za-z0-9_-]{43}$/.test(signature || '') ||
        !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(payload)))) throw failure('媒体凭证无效', 403);
    let data;
    try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch (cause) { throw failure('媒体凭证无效', 403, cause); }
    if (!Number.isSafeInteger(data.expires) || data.expires <= Date.now()) throw failure('媒体凭证已过期，请重新打开影片', 403);
    if (!['hls', 'mp4', 'mkv', 'webm', 'avi', 'mpegts', 'auto'].includes(data.type)) throw failure('媒体凭证无效', 403);
    if (data.liveId !== undefined && (data.type !== 'hls' || !/^[a-f0-9]{32}$/.test(data.liveId))) throw failure('媒体凭证无效', 403);
    if (managed) {
      if (!references.has(data.ref)) throw failure('直播凭证已失效，请重新选择频道', 403);
      data.url = references.get(data.ref);
      references.delete(data.ref);
      references.set(data.ref, data.url);
    }
    data.url = validate(data.url).href;
    return data;
  }
  function rewriteManifest(lines, baseUrl, expires, liveId) {
    const asset = value => {
      const url = new URL(value, baseUrl);
      if (managed && url.origin + '/' === IPTV_URL && new URL(baseUrl).origin !== url.origin) throw failure('直播资源地址无效', 403);
      return url;
    };
    let nextIsManifest = false;
    return lines.map(line => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        if (trimmed.startsWith('#EXT-X-STREAM-INF:')) nextIsManifest = true;
        const type = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF|IMAGE-STREAM-INF):/.test(trimmed) ? 'hls' : 'auto';
        return line.replace(/URI="([^"]+)"/g, (_match, value) => `URI="${proxyUrl(asset(value), type, expires, liveId)}"`);
      }
      const type = nextIsManifest || /\.m3u8(?:$|[?#])/i.test(trimmed) ? 'hls' : 'auto';
      nextIsManifest = false;
      return proxyUrl(asset(trimmed), type, expires, liveId);
    }).join('\n');
  }

  function remember(key, entry) {
    windows.delete(key);
    windows.set(key, entry);
    if (windows.size > maxWindows) windows.delete(windows.keys().next().value);
  }
  function sendManifest(res, body) {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength(body));
    res.end(body);
  }

  return {
    playback(detail, lineIndex, episodeIndex) {
      if (!Number.isInteger(lineIndex) || !Number.isInteger(episodeIndex)) throw failure('请选择有效的线路和剧集', 400);
      const episode = detail?.lines?.[lineIndex]?.episodes?.[episodeIndex];
      if (!episode) throw failure('所选剧集不存在', 400);
      if (managed && !detail.live) throw failure('IPTV 只支持直播频道', 400);
      const url = validate(episode.url).href;
      if (episode.type === 'page') return { url, type: 'page' };
      if (!['hls', 'mp4', 'mkv', 'webm', 'avi', 'mpegts'].includes(episode.type)) throw failure('不支持的媒体类型', 400);
      const liveId = detail.live === true && episode.type === 'hls' ? randomBytes(16).toString('hex') : undefined;
      const proxy = proxyUrl(url, episode.type, undefined, liveId);
      return { url: managed ? proxy : url, type: episode.type, proxyUrl: proxy };
    },

    async serve(req, res, token, { retrySlowRange = false } = {}) {
      const data = verify(token);
      const headers = {};
      if (req.headers.range) {
        const range = req.headers.range;
        const ranges = typeof range === 'string' && range.startsWith('bytes=') ? range.slice(6).split(',') : [];
        if (!ranges.length || range.length > 200 || ranges.some(value => {
          if (!/^(?:\d+-\d*|-\d+)$/.test(value)) return true;
          const [start, end] = value.split('-');
          return [start, end].some(bound => bound && !Number.isSafeInteger(Number(bound))) || (start && end && Number(start) > Number(end));
        })) throw failure('Range 请求格式无效', 400);
        if (data.type !== 'hls') headers.range = req.headers.range;
      }
      if (!['GET', 'HEAD'].includes(req.method || 'GET')) throw failure('不支持的媒体请求方法', 400);
      const controller = new AbortController();
      let upstream, clientDisconnected = false;
      const cancel = () => {
        if (!res.writableFinished && !upstream?.destroyed) clientDisconnected = true;
        controller.abort(); upstream?.destroy();
      };
      req.once('aborted', cancel);
      res.once('close', cancel);
      try {
        // The verified signature covers the playback nonce and the exact variant
        // URL (including its query). Audio, video and different viewers never share a window.
        const key = data.liveId && req.method !== 'HEAD' ? token.slice(-43) : undefined;
        const started = Date.now(), order = key ? ++serial : 0;
        if (key) for (const [id, entry] of windows) {
          if (entry.until <= started) windows.delete(id);
        }
        let address = windows.get(key)?.address || data.url, manifest;
        for (let attempt = 0; ; attempt++) {
          if (req.aborted || res.destroyed) { cancel(); return; }
          const timeout = attempt ? started + 8000 - Date.now() : 8000;
          if (timeout <= 0) throw failure('直播清单复查超时', 504);
          upstream = await request(address, { headers, method: req.method || 'GET', timeout, signal: controller.signal, ...(retrySlowRange ? { retrySlowRange } : {}) });
          if (req.aborted || res.destroyed) { cancel(); return; }
          if (![200, 206, 304, 416].includes(upstream.statusCode)) {
            const status = Number.isInteger(upstream.statusCode) && upstream.statusCode >= 400 && upstream.statusCode <= 599 ? upstream.statusCode : 502;
            if (!attempt && address !== data.url && [401, 403, 404, 410].includes(status)) {
              // A temporary redirect may have expired. Renew only at the signed entry point.
              upstream.destroy(); address = data.url; continue;
            }
            throw Object.assign(failure(`媒体源返回 HTTP ${status}`, status), { code: 'MEDIA_SOURCE_HTTP_ERROR' });
          }
          const finalUrl = upstream.finalUrl || address;
          manifest = data.type === 'hls' || /mpegurl/i.test(String(upstream.headers['content-type'] || '')) || /\.m3u8$/i.test(new URL(finalUrl).pathname);
          if (manifest && upstream.statusCode === 206) throw failure('HLS 清单必须完整返回，请重新加载', 502);
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cache-Control', 'private, no-store');
          if (manifest) res.setHeader('Accept-Ranges', 'none');
          if (!manifest || upstream.statusCode !== 200 || req.method === 'HEAD') break;
          const text = await readText(upstream, 2 * 1024 * 1024);
          if (req.aborted || res.destroyed) { cancel(); return; }
          if (!text.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) throw failure('影视源返回的内容不是有效 HLS 清单');
          const lines = text.split(/\r?\n/);
          const body = rewriteManifest(lines, finalUrl, data.expires, data.liveId);
          const next = key && liveWindow(lines);
          if (next) {
            const previous = windows.get(key), at = Date.now();
            if (previous && switchedWindow(previous, next, at)) {
              if (!attempt) { address = data.url; continue; }
              throw Object.assign(failure('直播清单序号跳变，请切换线路', 409), { code: 'LIVE_PLAYLIST_SWITCH' });
            }
            if (!previous || previous.order < order) {
              // Keep only same-origin redirects in memory. All subsequent requests
              // still go through URL and public DNS validation, never a saved socket/IP.
              const target = validate(finalUrl);
              const pin = target.origin === new URL(data.url).origin && target.href !== data.url && target.href.length <= 8192;
              remember(key, { ...next, order, at, until: Math.min(at + idle, data.expires), address: pin ? target.href : undefined });
            }
          }
          return sendManifest(res, body);
        }
        res.statusCode = upstream.statusCode;
        // 不把第三方 HTML / JavaScript 当作本域可执行内容返回。
        const contentType = String(upstream.headers['content-type'] || '');
        res.setHeader('Content-Type', manifest ? 'application/vnd.apple.mpegurl' : /^(?:video\/|audio\/|application\/(?:octet-stream|mp4)(?:;|$)|multipart\/byteranges(?:;|$))/i.test(contentType) ? contentType : 'application/octet-stream');
        for (const header of ['content-length', 'content-range', 'accept-ranges', 'content-encoding', 'etag', 'last-modified']) {
          if (manifest && ['content-range', 'accept-ranges'].includes(header)) continue;
          if (upstream.headers[header] !== undefined) res.setHeader(header, upstream.headers[header]);
        }
        if (req.method === 'HEAD' || upstream.statusCode === 304 || upstream.statusCode === 416) { upstream.destroy(); res.end(); return; }
        await pipeline(upstream, res);
      } catch (cause) {
        upstream?.destroy();
        if (clientDisconnected || req.aborted) return;
        throw cause.status ? cause : failure('媒体传输中断，请重试或切换线路', 502, cause);
      } finally {
        req.off('aborted', cancel);
        res.off('close', cancel);
      }
    },
  };
}
