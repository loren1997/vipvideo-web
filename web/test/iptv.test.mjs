import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';

const root = 'http://192.168.10.20:1905/';
process.env.VIPVIDEO_IPTV_URL = root;
const { managerUrl, iptvUrl, createIptvRequest, managerSources, IPTV_PATH } = await import('../lib/iptv.mjs');
const { createMedia } = await import('../lib/media.mjs');
const { createStore } = await import('../lib/store.mjs');
const { createApp } = await import('../server.mjs');
const { createSourceDiscovery } = await import('../lib/source-discovery.mjs');
const { validateUrl } = await import('../lib/network.mjs');
const source = { id: 'keep', name: '点播', api: 'https://movie.example/api', enabled: true };
const old = { showAdult: false, sources: [source], subscriptions: [], platforms: [], parsers: [],
  liveSources: [{ id: 'obsolete', url: 'https://old.example/list.m3u', name: '旧频道', enabled: true }] };
const response = (body, statusCode = 200, headers = {}) => Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers });
const getToken = path => new URL(path, 'http://app.example').searchParams.get('token');
const play = (media, url) => media.playback({ live: true, lines: [{ episodes: [{ url, type: 'hls' }] }] }, 0, 0);
async function manifest(media, path) {
  const req = Object.assign(new EventEmitter(), { headers: {}, method: 'GET' });
  let contents;
  const res = Object.assign(new EventEmitter(), { setHeader() {}, end(text) { contents = text; } });
  await media.serve(req, res, getToken(path));
  return contents;
}

test('only the operator endpoint and its channel media are accepted', () => {
  for (const invalid of ['http://localhost:1905', 'http://127.0.0.1:1905', 'http://10.1.1.1:88', root + 'admin', 'http://u:p@10.1.1.1:1905']) {
    assert.throws(() => managerUrl(invalid));
  }
  for (const suffix of ['12345', 'iqilu-typd', 'relay/hunan.m3u8', 'proxy/w.ts?sig=one', 'logo-pack/湖南卫视.png']) {
    assert.equal(iptvUrl(root + suffix).origin + '/', root);
    assert.throws(() => validateUrl(root + suffix));
  }
  for (const unsafe of ['admin', 'api/users', 'relay/../admin', 'logo-pack/%2fadmin.png', 'playback.xml', 'proxy/a.html']) {
    assert.throws(() => iptvUrl(root + unsafe));
  }
  assert.throws(() => iptvUrl('http://192.168.10.20:80/12345'));
});

test('local redirects are bounded and cannot send headers or requests to unrelated LAN services', async () => {
  let location = 'http://192.168.10.30:1905/123', forwarded = 0;
  const request = createIptvRequest({
    localGet(url, options, done) {
      assert.deepEqual(options.headers, { range: 'bytes=0-1' });
      const handle = new EventEmitter();
      queueMicrotask(() => { const r = response('', 302, { location }); done(r); handle.emit('response', r); });
      return handle;
    },
    publicRequest: async (url, opts) => { forwarded++; assert.deepEqual(opts.headers, { range: 'bytes=0-1' }); return response('ok'); }
  });
  const read = () => request(root + '123', { headers: { range: 'bytes=0-1', cookie: 'private', authorization: 'private' } });
  await assert.rejects(read(), { status: 403 });
  location = '/api/users'; await assert.rejects(read(), { status: 403 });
  location = '/123'; await assert.rejects(read(), { status: 502 });
  assert.equal(forwarded, 0);
  location = 'https://tv.example/live/index.m3u8'; await read();
  assert.equal(forwarded, 1);
});

test('opaque IPTV tokens scope HLS descendants and reject public-to-local references', async () => {
  const feed = root + 'relay/hunan.m3u8?private=top';
  const media = createMedia({ managed: true, proxyPath: IPTV_PATH, request: async url =>
    response(url === feed ? '#EXTM3U\n#EXTINF:5,\nseg.ts?private=asset' :
      '#EXTM3U\n#EXTINF:5,\n' + root + 'relay/other.ts') });
  const entry = play(media, feed);
  assert.equal(entry.url, entry.proxyUrl);
  const child = (await manifest(media, entry.url)).split('\n').at(-1);
  for (const path of [entry.url, child]) {
    assert.equal(path.startsWith(IPTV_PATH + '?token='), true);
    assert.doesNotMatch(Buffer.from(getToken(path).split('.')[0], 'base64url').toString(), /private|192\.168|hunan/);
  }
  await assert.rejects(manifest(media, entry.url + 'x'), { status: 403 });
  await assert.rejects(manifest(media, play(media, 'https://public.example/list.m3u8').url), { status: 403 });
  assert.throws(() => play(createMedia(), feed), { status: 403 });
});

test('manager cast variants and extensionless segments stay behind opaque media references', async () => {
  const entry = root + 'relay/cctv1.m3u8';
  const variant = '/ysp-cast/cast/channel-cctv1.m3u8';
  const segment = '/ysp-cast/media/' + '1a'.repeat(16);
  const media = createMedia({ managed: true, proxyPath: IPTV_PATH, request: async url => {
    if (url === entry) return response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n' + variant);
    assert.equal(url, new URL(variant, root).href);
    return response('#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\n' + segment);
  } });
  const child = (await manifest(media, play(media, entry).url)).split('\n').at(-1);
  const chunk = (await manifest(media, child)).split('\n').at(-1);
  for (const path of [child, chunk]) {
    assert.ok(path.startsWith(IPTV_PATH + '?token='));
    assert.doesNotMatch(Buffer.from(getToken(path).split('.')[0], 'base64url').toString(), /ysp-cast|192\.168|cctv1/);
  }
  for (const invalid of [segment + '1', segment + '?path=admin', segment.slice(0, -1) + 'z',
    '/ysp-cast/cast/api/users.m3u8', '/ysp-cast/cast/%2fadmin.m3u8', '/ysp-cast/media/users']) {
    assert.throws(() => iptvUrl(new URL(invalid, root)), { status: 403 });
  }
  assert.throws(() => iptvUrl(new URL(segment, 'http://192.168.10.21:1905/')), { status: 403 });
});

test('migration removes previous live state once, preserving VOD, favorites and the manager snapshot after restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vipvideo-manager-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = createStore(dir, old);
  db.setConfig(old);
  db.setMeta('live-playlists-v1', 'obsolete');
  db.setMeta('live-health', 'obsolete');
  db.setMeta('source-discovery-v1', JSON.stringify({ managed: { old: { kind: 'live' }, saved: { kind: 'vod' } } }));
  db.save('favorites', { key: 'keep', title: 'film' });
  db.close();
  const updated = createStore(dir, old);
  assert.deepEqual(updated.config(), { ...old, liveSources: managerSources() });
  assert.equal(updated.meta('live-playlists-v1'), undefined);
  assert.equal(updated.meta('live-health'), undefined);
  assert.deepEqual(JSON.parse(updated.meta('source-discovery-v1')).managed, { saved: { kind: 'vod' } });
  assert.equal(updated.get('favorites', 'keep').title, 'film');
  updated.setMeta('live-playlists-v1', 'manager');
  updated.close();
  const reopened = createStore(dir, old);
  assert.equal(reopened.meta('live-playlists-v1'), 'manager');
  reopened.close();
});

test('public source discovery can still check VOD but can never restore live lists', async () => {
  const config = { ...old, liveSources: managerSources() };
  const seen = [];
  const discovery = createSourceDiscovery({
    store: { config: () => config, setConfig: value => Object.assign(config, value), meta: () => '', setMeta() {} },
    playability: { async check() {} }, maintenance: { async verify() {}, async update() {} },
    request: async value => {
      const url = String(value);
      seen.push(decodeURIComponent(url));
      if (url.endsWith('subscription-presets.json')) return response(JSON.stringify({ subscriptions: [], liveSources: old.liveSources }));
      if (url.includes('bing.com')) return response('<rss><channel><item><title>Channel</title><link>https://old.example/list.m3u</link></item></channel></rss>');
      return response('[]');
    }
  });
  const result = await discovery.discover();
  await discovery.stop();
  assert.ok(seen.some(url => url.includes('subscription-presets.json')));
  assert.equal(seen.some(url => /old\.example|\.m3u|IPTV/i.test(url)), false);
  assert.equal(result.candidates.some(item => item.kind === 'live'), false);
  assert.deepEqual(config.liveSources, managerSources());
});

test('authenticated settings, catalogue and transcode resolve only server-selected channels', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vipvideo-iptv-'));
  const id = 'a'.repeat(24), stream = { id: 'b'.repeat(24), type: 'hls', status: 'ok', url: root + 'relay/one.m3u8?private=source' };
  let job;
  const app = createApp({ password: 'test-password', initialConfig: old, dataDir: dir,
    live: { async list() { return { channels: [{ id, name: '卫视', logo: root + 'logo-pack/tv.png', streams: [stream] }] }; } },
    transcoder: { async start(input) { job = input; return { id: 'live' }; }, close() {} } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  let cookie = '';
  const call = (path, body, method = body === undefined ? 'GET' : 'POST') => fetch(base + path, { method,
    headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await call(IPTV_PATH + '?token=no')).status, 401);
  const login = await call('/api/auth/login', { password: 'test-password' });
  cookie = login.headers.get('set-cookie').split(';')[0];
  for (const result of [await call('/api/config', old, 'PUT'), await call('/api/config/import', { config: old })]) {
    assert.deepEqual((await result.json()).liveSources, managerSources());
  }
  for (const path of ['/api/live', '/api/live?catalog=1', '/api/live/probe']) {
    const listing = await (await call(path, path.endsWith('probe') ? { id } : undefined)).json();
    assert.doesNotMatch(JSON.stringify(listing), /192\.168|private/);
    assert.equal(listing.channels[0].logo, '/api/live/logo?id=' + id);
  }
  const body = await (await call('/api/live/playback?id=' + id)).json();
  assert.equal(body.managed, true);
  assert.equal(body.url, body.proxyUrl);
  assert.equal(body.url.startsWith(IPTV_PATH + '?token='), true);
  assert.equal((await call('/api/transcode/start', { liveId: id })).status, 200);
  assert.equal(job.episode.url, stream.url);
  assert.equal(job.proxyPath, IPTV_PATH);
  assert.equal(job.live, true);
});
