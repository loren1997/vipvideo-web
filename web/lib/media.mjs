import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { HUNAN_PROGRAM_URLS, isHunanProgramUrl } from './live.mjs';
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

// Sign only indices into the fixed server list. Neither the alternate source
// URLs nor the selection itself should travel with a segment or key request.
function programSelection(urls, current) {
  const invalid = () => failure('直播节目线路无效', 400);
  if (!Array.isArray(urls) || !urls.length || urls.length > 3) throw invalid();
  const indices = [];
  for (const value of urls) {
    if (typeof value !== 'string' || value.length > 8192) throw invalid();
    const url = validateUrl(value).href;
    if (!isHunanProgramUrl(url)) throw invalid();
    const index = HUNAN_PROGRAM_URLS.indexOf(url);
    if (index < 0 || indices.includes(index)) throw invalid();
    if (url === current) indices.unshift(index);
    else indices.push(index);
  }
  if (HUNAN_PROGRAM_URLS[indices[0]] !== current) throw invalid();
  return indices;
}

function programWindow(lines, base) {
  const window = liveWindow(lines);
  if (!window || window.last - window.first >= 128) return;
  const files = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const { pathname } = validateUrl(new URL(line, base));
    const name = pathname.slice(pathname.lastIndexOf('/') + 1);
    if (!/hnws|hunan/i.test(pathname) || !name || name.length > 512) return;
    files.push(name);
  }
  return { ...window, files };
}

function sameProgram(previous, next) {
  const first = Math.max(previous.first, next.first), last = Math.min(previous.last, next.last);
  if (first > last) return false;
  for (let seq = first; seq <= last; seq++) {
    if (previous.files[seq - previous.first] !== next.files[seq - next.first]) return false;
  }
  return true;
}

export function createMedia({ request = networkRequest, secret = randomBytes(32), proxyPath = '/api/media' } = {}) {
  if (typeof proxyPath !== 'string' || !/^\/api\/[a-z0-9/_-]{1,120}$/i.test(proxyPath)) throw failure('媒体转发路径无效', 400);
  // shortcut: 媒体凭证两小时后需重新打开影片，需要连续长时播放时增加自动续签。
  const lifetime = 2 * 60 * 60 * 1000;
  const windows = new Map(), idle = 120_000, maxWindows = 256;
  let serial = 0;
  const sign = value => createHmac('sha256', secret).update(value).digest('base64url');
  function proxyUrl(url, type, expires = Date.now() + lifetime, liveId, programRelays) {
    const payload = Buffer.from(JSON.stringify({ url: validateUrl(url).href, type, expires, liveId: type === 'hls' ? liveId : undefined, programRelays })).toString('base64url');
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
    data.url = validateUrl(data.url).href;
    if (data.programRelays !== undefined) {
      const indices = data.programRelays;
      if (!data.liveId || !Array.isArray(indices) || !indices.length || indices.length > 3 || new Set(indices).size !== indices.length ||
          indices.some(index => !Number.isInteger(index) || !HUNAN_PROGRAM_URLS[index]) ||
          HUNAN_PROGRAM_URLS[indices[0]] !== data.url) throw failure('媒体凭证无效', 403);
    }
    return data;
  }
  function rewriteManifest(lines, baseUrl, expires, liveId) {
    let nextIsManifest = false;
    return lines.map(line => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        if (trimmed.startsWith('#EXT-X-STREAM-INF:')) nextIsManifest = true;
        const type = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF|IMAGE-STREAM-INF):/.test(trimmed) ? 'hls' : 'auto';
        return line.replace(/URI="([^"]+)"/g, (_match, value) => `URI="${proxyUrl(new URL(value, baseUrl), type, expires, liveId)}"`);
      }
      const type = nextIsManifest || /\.m3u8(?:$|[?#])/i.test(trimmed) ? 'hls' : 'auto';
      nextIsManifest = false;
      return proxyUrl(new URL(trimmed, baseUrl), type, expires, liveId);
    }).join('\n');
  }

  function remember(key, entry) {
    windows.delete(key);
    windows.set(key, entry);
    if (windows.size > maxWindows) windows.delete(windows.keys().next().value);
  }
  async function programManifest(data, key, order, started, signal) {
    const last = windows.get(key)?.relay;
    const choices = data.programRelays.filter(index => index !== last);
    if (last !== undefined) choices.unshift(last);
    if (choices.length === 1) choices.push(choices[0]);
    let temporary = false;
    for (const [i, relay] of choices.entries()) {
      signal.throwIfAborted();
      const remaining = Math.min(started + 8000, data.expires) - Date.now();
      if (remaining <= 0) break;
      const timeout = Math.ceil(remaining / (choices.length - i));
      const attempt = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
      const url = HUNAN_PROGRAM_URLS[relay];
      let source;
      const cancel = () => source?.destroy();
      try {
        source = await request(url, { method: 'GET', headers: {}, timeout, signal: attempt });
        attempt.throwIfAborted();
        attempt.addEventListener('abort', cancel, { once: true });
        const status = source.statusCode;
        if (status >= 400 && status < 500) throw failure('直播节目线路请求被拒绝', status);
        if (status !== 200) { temporary ||= status >= 500; continue; }
        const text = await readText(source, 2 * 1024 * 1024);
        attempt.throwIfAborted();
        if (!text.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) continue;
        const base = validateUrl(source.finalUrl || url), lines = text.split(/\r?\n/);
        const next = programWindow(lines, base), previous = windows.get(key);
        if (!next || previous && !sameProgram(previous, next)) continue;
        if (previous && (next.first < previous.first || next.last < previous.last)) {
          temporary ||= previous.last - next.last <= 2 && previous.first - next.first <= 2;
          continue;
        }
        // Always return one entire verified manifest. Never splice two hosts'
        // fragments, keys or initialization maps into a synthetic playlist.
        const body = rewriteManifest(lines, base, data.expires, data.liveId);
        const at = Date.now();
        if (at >= started + 8000 || at >= data.expires) break;
        if (!previous || previous.order < order) {
          const fresh = previous?.last === next.last ? previous.fresh : at;
          remember(key, { ...next, order, relay, fresh, until: Math.min(at + idle, data.expires),
            body: Buffer.byteLength(body) <= 64 * 1024 ? body : undefined });
        }
        return body;
      } catch (error) {
        signal.throwIfAborted();
        if (error.status >= 400 && error.status < 500) {
          throw Object.assign(failure(`媒体源返回 HTTP ${error.status}`, error.status), { code: 'MEDIA_SOURCE_HTTP_ERROR' });
        }
        temporary = true;
      } finally {
        attempt.removeEventListener('abort', cancel);
        if (source && !source.readableEnded) source.destroy();
      }
    }
    const previous = windows.get(key), now = Date.now();
    if (temporary && previous?.body && now < previous.until && now - previous.fresh < 10_000) return previous.body;
    throw Object.assign(failure('直播节目清单不可用，请切换线路', 409), { code: 'LIVE_PLAYLIST_SWITCH' });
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
      const url = validateUrl(episode.url).href;
      if (episode.type === 'page') return { url, type: 'page' };
      if (!['hls', 'mp4', 'mkv', 'webm', 'avi', 'mpegts'].includes(episode.type)) throw failure('不支持的媒体类型', 400);
      const liveId = detail.live === true && episode.type === 'hls' ? randomBytes(16).toString('hex') : undefined;
      const relays = liveId && detail.programRelays !== undefined ? programSelection(detail.programRelays, url) : undefined;
      return { url, type: episode.type, proxyUrl: proxyUrl(url, episode.type, undefined, liveId, relays) };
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
        if (key && data.programRelays) {
          const body = await programManifest(data, key, order, started, controller.signal);
          if (req.aborted || res.destroyed) return;
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cache-Control', 'private, no-store');
          res.setHeader('Accept-Ranges', 'none');
          return sendManifest(res, body);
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
              const target = validateUrl(finalUrl);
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
