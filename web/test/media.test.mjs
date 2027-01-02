import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { Readable, Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { createHmac } from 'node:crypto';
import { createMedia } from '../lib/media.mjs';
import { createRequest } from '../lib/network.mjs';

function response(body, statusCode = 200, headers = {}, finalUrl) { return Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers, finalUrl }); }
function detail(url, type = 'hls') { return { source: 'fixture', lines: [{ name: '高清', episodes: [{ name: '正片', url, type }] }] }; }
function tokenOf(url) { return new URL(url, 'http://test.example').searchParams.get('token'); }
function payloadOf(url) { return JSON.parse(Buffer.from(tokenOf(url).split('.')[0], 'base64url').toString('utf8')); }

function liveProxy(media, url = 'https://cdn.example/live.m3u8') {
  return media.playback({ ...detail(url), live: true }, 0, 0).proxyUrl;
}
function sliding(first, tag = '') {
  return '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXT-X-MEDIA-SEQUENCE:' + first + '\n' + tag +
    [first, first + 1, first + 2].map(n => '#EXTINF:5,\npart-' + n + '.ts\n').join('');
}
async function manifestThrough(media, proxyUrl) {
  const req = Object.assign(new EventEmitter(), { method: 'GET', headers: {} });
  let body;
  const res = Object.assign(new EventEmitter(), { setHeader() {}, end(text) { body = text; } });
  await media.serve(req, res, tokenOf(proxyUrl));
  assert.equal(res.statusCode, 200);
  return body;
}

async function serverFor(t, media) {
  const server = createServer(async (req, res) => {
    try { await media.serve(req, res, new URL(req.url, 'http://test.example').searchParams.get('token')); }
    catch (error) { if (!res.headersSent) { res.statusCode = error.status || 500; res.end(error.message); } else res.destroy(error); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('rewrites master variants and child playlist key/map/segment URIs with signed tokens', async t => {
  const calls = [];
  const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",URI="audio.m3u8?token=audio"\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nchild/list.m3u8?token=child%2Fvalue\n';
  const child = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/key?token=key"\n#EXT-X-MAP:URI="init.mp4?token=map"\n#EXTINF:10,\n../segment.ts?token=segment\n#EXT-X-ENDLIST\n';
  const media = createMedia({ secret: 'fixture-secret', request: async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('/original.m3u8')) return response(master, 200, { 'content-type': 'application/vnd.apple.mpegurl' }, 'https://cdn.example/final/master.m3u8?token=master');
    return response(child, 200, { 'content-type': 'application/vnd.apple.mpegurl' }, String(url));
  } });
  const base = await serverFor(t, media);
  const playback = media.playback(detail('https://cdn.example/original.m3u8?token=first'), 0, 0);
  const first = await fetch(base + playback.proxyUrl);
  const text = await first.text();
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'application/vnd.apple.mpegurl; charset=utf-8');
  const audioProxy = text.match(/URI="([^"]+)"/)[1];
  assert.equal(payloadOf(audioProxy).url, 'https://cdn.example/final/audio.m3u8?token=audio');
  const childProxy = text.split('\n').find(line => line.startsWith('/api/media?'));
  assert.equal(payloadOf(childProxy).url, 'https://cdn.example/final/child/list.m3u8?token=child%2Fvalue');
  assert.equal(payloadOf(childProxy).expires, payloadOf(playback.proxyUrl).expires);
  const childResponse = await fetch(base + childProxy);
  const childText = await childResponse.text();
  const uris = [...childText.matchAll(/URI="([^"]+)"/g)].map(match => payloadOf(match[1]).url);
  assert.deepEqual(uris, ['https://keys.example/key?token=key', 'https://cdn.example/final/child/init.mp4?token=map']);
  assert.equal(payloadOf(childText.split('\n').find(line => line.startsWith('/api/media?'))).url, 'https://cdn.example/final/segment.ts?token=segment');
  assert.equal(calls.length, 2);
});

test('live windows roll normally, recheck one large jump and reject a persistent switch without replacing the last good window', async () => {
  const sequences = [69746, 69746, 69747, 17824, 69748, 17825, 17826, 69749, 183018, 183020];
  let reads = 0;
  const media = createMedia({ request: async () => response(sliding(sequences[reads++])) });
  const proxy = liveProxy(media);
  for (const n of [69746, 69746, 69747]) assert.ok((await manifestThrough(media, proxy)).includes('SEQUENCE:' + n));
  assert.equal(reads, 3);
  const recovered = await manifestThrough(media, proxy);
  assert.match(recovered, /MEDIA-SEQUENCE:69748/);
  assert.deepEqual(recovered.split('\n').filter(line => line.startsWith('/api/')).map(line => payloadOf(line).url),
    [69748, 69749, 69750].map(n => 'https://cdn.example/part-' + n + '.ts'));
  assert.equal(reads, 5);
  const switched = { status: 409, code: 'LIVE_PLAYLIST_SWITCH' };
  await assert.rejects(manifestThrough(media, proxy), switched);
  assert.equal(reads, 7);
  assert.match(await manifestThrough(media, proxy), /MEDIA-SEQUENCE:69749/);
  await assert.rejects(manifestThrough(media, proxy), switched);
  assert.equal(reads, 10);
});

test('live playback sessions and signed audio/video variants are isolated, including HEVC init and media fragments', async t => {
  const master = '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",URI="part.m3u8?track=a"\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="hvc1.1.6.L93.B0,mp4a.40.2",AUDIO="aud"\npart.m3u8?track=v\n';
  let sequence = 69746;
  const media = createMedia({ request: async url => {
    if (url.endsWith('live.m3u8')) return response(master);
    if (url.endsWith('track=a')) return response(sliding(8));
    if (url.endsWith('track=v')) return response(sliding(sequence, '#EXT-X-MAP:URI="init.mp4"\n').replaceAll('.ts', '.m4s'));
    return response('fragment', 200, { 'content-type': 'video/mp4' });
  } });
  const base = await serverFor(t, media);
  const first = liveProxy(media), second = liveProxy(media);
  assert.notEqual(payloadOf(first).liveId, payloadOf(second).liveId);
  const playlist = await manifestThrough(media, first);
  assert.match(playlist, /CODECS="hvc1\.1\.6\.L93\.B0,mp4a\.40\.2"/);
  const audio = playlist.match(/URI="([^"]+)"/)[1];
  const video = playlist.split('\n').find(line => line.startsWith('/api/'));
  for (const proxy of [audio, video]) {
    assert.equal(payloadOf(proxy).liveId, payloadOf(first).liveId);
    assert.equal(payloadOf(proxy).expires, payloadOf(first).expires);
  }
  const child = await manifestThrough(media, video);
  for (const proxy of [child.match(/URI="([^"]+)"/)[1], child.split('\n').find(line => line.startsWith('/api/'))]) {
    assert.equal(payloadOf(proxy).liveId, undefined);
    assert.equal(await (await fetch(base + proxy)).text(), 'fragment');
  }
  assert.match(await manifestThrough(media, audio), /SEQUENCE:8/);
  sequence = 17824;
  const secondVideo = (await manifestThrough(media, second)).split('\n').find(line => line.startsWith('/api/'));
  assert.match(await manifestThrough(media, secondVideo), /SEQUENCE:17824/);
  assert.equal((await fetch(base + video)).status, 409);
});

test('only same-origin live media redirects are reused and expired destinations can renew at the original entry', async () => {
  const entry = 'https://cdn.example/live.m3u8', pinned = 'https://cdn.example/a/index.m3u8?key=fixture';
  const cross = 'https://other.example/b/index.m3u8', calls = [];
  const media = createMedia({ request: async (url, options) => {
    calls.push(url);
    assert.deepEqual(options.headers, {});
    if (calls.length === 3) return response('expired', 403);
    return response(sliding(1234 + calls.length), 200, {}, calls.length < 3 ? pinned : cross);
  } });
  const proxy = liveProxy(media, entry);
  const playlist = await manifestThrough(media, proxy);
  assert.equal(payloadOf(playlist.split('\n').find(line => line.startsWith('/api/'))).url, 'https://cdn.example/a/part-1235.ts');
  for (let i = 0; i < 3; i++) await manifestThrough(media, proxy);
  assert.deepEqual(calls, [entry, pinned, pinned, entry, entry]);
});

test('live checks leave ordinary playback, masters, VOD, delta and unnumbered playlists alone', async () => {
  const other = [
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=123\nchild.m3u8\n',
    sliding(88000) + '#EXT-X-ENDLIST\n',
    sliding(88000, '#EXT-X-PLAYLIST-TYPE:VOD\n'),
    sliding(88000, '#EXT-X-SKIP:SKIPPED-SEGMENTS=5\n'),
    sliding(88000, '#EXT-X-PART:DURATION=0.3,URI="piece.m4s"\n'),
    '#EXTM3U\n#EXTINF:5,\npart.ts\n',
  ];
  let reads = 0, content;
  const media = createMedia({ request: async () => { reads++; return response(content); } });
  const ordinary = media.playback(detail('https://cdn.example/live.m3u8'), 0, 0).proxyUrl;
  assert.equal(payloadOf(ordinary).liveId, undefined);
  for (const number of [69746, 17824]) { content = sliding(number); await manifestThrough(media, ordinary); }
  const live = liveProxy(media);
  content = sliding(12); await manifestThrough(media, live);
  for (content of other) await manifestThrough(media, live);
  assert.equal(reads, other.length + 3);
});

test('live window retention is bounded by both idle time and capacity', async t => {
  let now = Date.now(), number = 69746;
  t.mock.method(Date, 'now', () => now);
  const media = createMedia({ request: async () => response(sliding(number)) });
  const proxy = liveProxy(media);
  await manifestThrough(media, proxy);
  now += 121000; number = 17824;
  await manifestThrough(media, proxy);
  for (let i = 0; i < 256; i++) await manifestThrough(media, liveProxy(media));
  number = 69746;
  await manifestThrough(media, proxy);
});

test('forwards Range and 206 headers without upstream cookies or arbitrary headers', async t => {
  let options;
  const media = createMedia({ request: async (_url, value) => { options = value; return response('2345', 206, { 'content-type': 'video/mp4', 'content-range': 'bytes 2-5/10', 'content-length': '4', 'accept-ranges': 'bytes', 'set-cookie': 'upstream=secret', 'x-powered-by': 'remote' }); } });
  const base = await serverFor(t, media);
  const playback = media.playback(detail('https://cdn.example/video.mp4?token=kept', 'mp4'), 0, 0);
  const result = await fetch(base + playback.proxyUrl, { headers: { range: 'bytes=2-5', cookie: 'session=local', authorization: 'Bearer local' } });
  assert.equal(result.status, 206);
  assert.equal(await result.text(), '2345');
  assert.equal(result.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(result.headers.get('set-cookie'), null);
  assert.equal(result.headers.get('x-powered-by'), null);
  assert.deepEqual(options.headers, { range: 'bytes=2-5' });
});

test('rejects arbitrary URLs, token tampering and expiry before any upstream request', async t => {
  let requests = 0;
  const secret = 'known-fixture-key';
  const media = createMedia({ secret, request: async () => { requests++; return response('bad'); } });
  const base = await serverFor(t, media);
  const playback = media.playback(detail('https://cdn.example/movie.mp4', 'mp4'), 0, 0);
  const token = tokenOf(playback.proxyUrl);
  assert.equal((await fetch(base + '/api/media?url=https://cdn.example/arbitrary.mp4')).status, 403);
  assert.equal((await fetch(base + '/api/media?token=' + token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'))).status, 403);
  const oldPayload = Buffer.from(JSON.stringify({ url: 'https://cdn.example/old.mp4', type: 'mp4', expires: Date.now() - 1 })).toString('base64url');
  const signature = createHmac('sha256', secret).update(oldPayload).digest('base64url');
  const expired = await fetch(base + '/api/media?token=' + oldPayload + '.' + signature);
  assert.equal(expired.status, 403);
  assert.match(await expired.text(), /已过期/);
  assert.equal(requests, 0);
});

test('page playback returns a direct link and rejects invalid selections/private media', () => {
  const media = createMedia();
  assert.deepEqual(media.playback(detail('https://jx.example/play?url=abc', 'page'), 0, 0), { url: 'https://jx.example/play?url=abc', type: 'page' });
  assert.throws(() => media.playback(detail('https://cdn.example/a.mp4', 'mp4'), 0, 9), { status: 400 });
  assert.throws(() => media.playback(detail('https://cdn.example/a.mp4', 'mp4'), '0', 0), { status: 400 });
  assert.throws(() => media.playback(detail('http://192.168.1.1/a.mp4', 'mp4'), 0, 0), { status: 403 });
});

test('rejects playlist private keys and invalid Range requests', async t => {
  const media = createMedia({ request: async () => response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="http://10.0.0.1/key"\nsegment.ts\n', 200, { 'content-type': 'application/vnd.apple.mpegurl' }) });
  const base = await serverFor(t, media);
  const playback = media.playback(detail('https://cdn.example/list.m3u8'), 0, 0);
  assert.equal((await fetch(base + playback.proxyUrl)).status, 403);
  for (const range of ['items=1-2', 'bytes=-', 'bytes=2-1', 'bytes=9007199254740992-']) assert.equal((await fetch(base + playback.proxyUrl, { headers: { range } })).status, 400, range);
});

test('never exposes upstream HTML or scripts as executable same-origin content', async t => {
  const media = createMedia({ request: async () => response('<script>stealCookies()</script>', 200, { 'content-type': 'text/html' }) });
  const base = await serverFor(t, media);
  const playback = media.playback(detail('https://cdn.example/video.mp4', 'mp4'), 0, 0);
  const result = await fetch(base + playback.proxyUrl);
  assert.equal(result.headers.get('content-type'), 'application/octet-stream');
  assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await result.text(), '<script>stealCookies()</script>');
});

test('known HLS manifests ignore valid Range and rewrite the full playlist; segments keep Range', async t => {
  const calls = [];
  const media = createMedia({ request: async (url, options) => {
    calls.push({ url: String(url), range: options.headers.range });
    if (String(url).endsWith('part.ts')) return response('2345', 206, { 'content-type': 'video/mp2t', 'content-range': 'bytes 2-5/10' });
    return response('#EXTM3U\n#EXTINF:4,\npart.ts\n', 200, { 'content-type': 'application/vnd.apple.mpegurl', 'accept-ranges': 'bytes' });
  } });
  const base = await serverFor(t, media);
  const hls = media.playback(detail('https://cdn.example/list.m3u8'), 0, 0);
  assert.equal((await fetch(base + hls.proxyUrl, { headers: { range: 'bytes=9-2' } })).status, 400);
  assert.equal(calls.length, 0);
  const playlist = await fetch(base + hls.proxyUrl, { headers: { range: 'bytes=0-10' } });
  assert.equal(playlist.status, 200);
  assert.equal(calls[0].range, undefined);
  assert.equal(playlist.headers.get('accept-ranges'), 'none');
  assert.equal(playlist.headers.get('content-range'), null);
  const child = (await playlist.text()).split('\n').find(line => line.startsWith('/api/media?token='));
  assert.ok(child, 'The complete playlist must retain a signed segment URL');
  const segment = await fetch(base + child, { headers: { range: 'bytes=2-5' } });
  assert.equal(segment.status, 206);
  assert.equal(segment.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await segment.text(), '2345');
  assert.equal(calls[1].range, 'bytes=2-5');
});

test('a partial response discovered to be HLS is never rewritten or forwarded as a playlist', async t => {
  const media = createMedia({ request: async () => response('#EXTM3U\n', 206, { 'content-type': 'application/vnd.apple.mpegurl' }) });
  const base = await serverFor(t, media);
  const misleading = media.playback(detail('https://cdn.example/video.mp4', 'mp4'), 0, 0);
  assert.equal((await fetch(base + misleading.proxyUrl, { headers: { range: 'bytes=0-10' } })).status, 502);
});

test('client disconnect destroys an active upstream stream', async t => {
  let upstream;
  let started = false;
  const media = createMedia({ request: async () => {
    upstream = Object.assign(new Readable({ read() { if (!started) { started = true; this.push(Buffer.from('first')); } } }), { statusCode: 200, headers: { 'content-type': 'video/mp4' } });
    return upstream;
  } });
  const base = await serverFor(t, media);
  const playback = media.playback(detail('https://cdn.example/video.mp4', 'mp4'), 0, 0);
  const controller = new AbortController();
  const result = await fetch(base + playback.proxyUrl, { signal: controller.signal });
  await result.body.getReader().read();
  controller.abort();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(upstream.destroyed, true);
});

test('fully consumed proxy segments retain the upstream keep-alive connection', async t => {
  let connections = 0;
  const ranges = [], chunk = Buffer.alloc(65536, 'v');
  const upstreamServer = createServer(async (req, res) => {
    ranges.push(req.headers.range);
    res.setHeader('Content-Type', 'video/mp2t'); res.setHeader('Content-Length', chunk.length * 4);
    if (req.headers.range) { res.statusCode = 206; res.setHeader('Content-Range', `bytes 0-${chunk.length * 4 - 1}/${chunk.length * 4}`); }
    for (let index = 0; index < 4; index++) { res.write(chunk); await new Promise(resolve => setImmediate(resolve)); }
    res.end();
  });
  upstreamServer.on('connection', () => connections++);
  await new Promise(resolve => upstreamServer.listen(0, '127.0.0.1', resolve));
  const agents = new Set();
  const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpRequest: (url, options, callback) => {
    agents.add(options.agent);
    return httpRequest({ ...options, hostname: '127.0.0.1', port: upstreamServer.address().port, path: url.pathname }, callback);
  } });
  t.after(async () => { for (const agent of agents) agent.destroy(); upstreamServer.closeAllConnections(); await new Promise(resolve => upstreamServer.close(resolve)); });
  const media = createMedia({ request }), base = await serverFor(t, media);
  const playback = media.playback(detail('http://cdn.example/video.mp4', 'mp4'), 0, 0);
  for (let index = 0; index < 3; index++) {
    const response = await fetch(base + playback.proxyUrl, index ? { headers: { range: `bytes=0-${chunk.length * 4 - 1}` } } : {});
    assert.equal(response.status, index ? 206 : 200);
    assert.equal((await response.arrayBuffer()).byteLength, chunk.length * 4);
  }
  assert.deepEqual(ranges, [undefined, 'bytes=0-262143', 'bytes=0-262143']);
  assert.equal(connections, 1, 'Normal downstream completion must not abort the reusable upstream socket');
});

test('a seek or client disconnect cancels upstream work before response headers arrive', async () => {
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const media = createMedia({ request: async (_url, options) => {
    entered();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('upstream was not cancelled')), 100);
      options.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(options.signal.reason); }, { once: true });
    });
  } });
  const req = Object.assign(new EventEmitter(), { headers: { range: 'bytes=500-' }, method: 'GET', aborted: false });
  const res = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  res.setHeader = () => {};
  const playback = media.playback(detail('https://cdn.example/video.mp4', 'mp4'), 0, 0);
  const pending = media.serve(req, res, tokenOf(playback.proxyUrl));
  await started; req.aborted = true; req.emit('aborted');
  await pending;
  assert.equal(req.listenerCount('aborted'), 0);
  assert.equal(res.listenerCount('close'), 0);
});

test('upstream stream errors remain observable after pipeline destroys the response', async () => {
  const media = createMedia({ request: async () => {
    const upstream = Object.assign(new Readable({ read() {} }), { statusCode: 200, headers: { 'content-type': 'video/mp4' } });
    setImmediate(() => upstream.destroy(new Error('fixture upstream failure')));
    return upstream;
  } });
  const req = Object.assign(new EventEmitter(), { headers: {}, method: 'GET', aborted: false });
  const res = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  res.setHeader = () => {};
  const playback = media.playback(detail('https://cdn.example/video.mp4', 'mp4'), 0, 0);
  await assert.rejects(media.serve(req, res, tokenOf(playback.proxyUrl)), error => error.status === 502 && error.cause.message === 'fixture upstream failure');
});

test('ordinary HLS and direct media preserve upstream HTTP failures without forwarding private bodies or credentials', async t => {
  for (const type of ['hls', 'mp4']) for (const status of [401, 403, 410, 412, 429, 500, 502, 503, 504]) await t.test(`${type} ${status}`, async t => {
    let upstream; const calls = [];
    const media = createMedia({ request: async (url, options) => {
      calls.push({ url, options });
      return upstream = response('private upstream Cookie=synthetic-secret <script>unsafe()</script>', status, { 'content-type': 'text/html', 'set-cookie': 'private=synthetic-secret', 'retry-after': '180' });
    } });
    const base = await serverFor(t, media), playback = media.playback(detail(`https://cdn.example/film.${type === 'hls' ? 'm3u8' : 'mp4'}`, type), 0, 0);
    const result = await fetch(base + playback.proxyUrl, { headers: { cookie: 'browser=synthetic-private', authorization: 'Bearer synthetic-private' } });
    assert.equal(result.status, status);
    assert.equal(await result.text(), `媒体源返回 HTTP ${status}`);
    assert.equal(result.headers.get('set-cookie'), null); assert.equal(result.headers.get('retry-after'), null);
    assert.equal(calls.length, 1, 'the proxy does not invisibly retry or replace an upstream error');
    assert.equal(calls[0].options.headers.cookie, undefined); assert.equal(calls[0].options.headers.authorization, undefined);
    assert.equal(upstream.destroyed, true);
  });
});

test('invalid upstream status and unhandled redirect responses remain gateway failures', async t => {
  for (const status of [undefined, 302, 999]) await t.test(String(status), async t => {
    const media = createMedia({ request: async () => Object.assign(response('private upstream'), { statusCode: status }) });
    const base = await serverFor(t, media), playback = media.playback(detail('https://cdn.example/film.mp4', 'mp4'), 0, 0);
    const result = await fetch(base + playback.proxyUrl); assert.equal(result.status, 502);
    assert.equal((await result.text()).includes('private upstream'), false);
  });
});

test('HEAD and unsatisfied ranges retain status and release upstream', async t => {
  let last;
  const media = createMedia({ request: async (_url, options) => { last = response('', options.headers.range ? 416 : 200, { 'content-type': 'video/mp4', 'content-length': options.headers.range ? '0' : '1000', 'content-range': 'bytes */1000' }); return last; } });
  const base = await serverFor(t, media);
  const playback = media.playback(detail('https://cdn.example/v.mp4', 'mp4'), 0, 0);
  const head = await fetch(base + playback.proxyUrl, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '1000');
  assert.equal(last.destroyed, true);
  const unsatisfied = await fetch(base + playback.proxyUrl, { headers: { range: 'bytes=9999-' } });
  assert.equal(unsatisfied.status, 416);
  assert.equal(unsatisfied.headers.get('content-range'), 'bytes */1000');
});
