import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { parseGuide } from '../lib/iptv-guide.mjs';

const original = process.env.VIPVIDEO_IPTV_URL;
process.env.VIPVIDEO_IPTV_URL = 'http://192.168.0.8:1905/';
const { managerSources, IPTV_URL } = await import('../lib/iptv.mjs');
const { createLive, parsePlaylist, liveCatalog } = await import('../lib/live.mjs');
if (original === undefined) delete process.env.VIPVIDEO_IPTV_URL;
else process.env.VIPVIDEO_IPTV_URL = original;

const config = { liveSources: managerSources() };
const baseTime = Date.parse('2026-03-20T08:30:00+08:00');
const guide = '<tv>' +
  '<programme channel="HN" start="20260320090000 +0800" stop="20260320100000 +0800"><title lang="zh"><![CDATA[稍后 & 预报]]></title></programme>' +
  '<programme start="20260320080000 +0800" channel="HN" stop="20260320090000 +0800"><title>今日 &amp; &#26032;&#x95fb;</title></programme>' +
  '<programme channel="HN" start="20260320070000 +0800" stop="20260320080000 +0800"><title>已经结束</title></programme>' +
  '<programme channel="HN" start="bad date" stop="20260320100000 +0800"><title>错误记录</title></programme>' +
  '</tv>';
const directory = [
  '#EXTM3U x-tvg-url="http://10.0.0.1/admin.xml"',
  '#EXTINF:-1 group-title="公告",教程', IPTV_URL + 'assets/announcement.mp4',
  '#EXTINF:-1 tvg-id="HN" group-title="卫视" tvg-logo="' + IPTV_URL + 'logo-cache/hn.png?v=2",湖南卫视',
  IPTV_URL + 'proxy/hn.m3u8',
  '#EXTINF:-1 tvg-id="HN" group-title="湖南",湖南卫视', IPTV_URL + 'proxy/hn.m3u8',
  '#EXTINF:-1 tvg-id="HN" group-title="央视频",湖南卫视', 'https://tv.example/b.m3u8?secret=hidden',
  '#EXTINF:-1 tvg-id="GS" group-title="甘肃",甘肃卫视', IPTV_URL + '123',
  '#EXTINF:-1 tvg-id="game" group-title="体育",联赛中文', IPTV_URL + 'relay/a.m3u8',
  '#EXTINF:-1 tvg-id="game" group-title="体育",联赛英文', IPTV_URL + 'relay/b.m3u8',
  '#EXTINF:-1,其他端口', IPTV_URL.replace('1905', '3000') + 'proxy/hn.m3u8',
  '#EXTINF:-1,非媒体', IPTV_URL + 'logo-cache/abc.png',
].join('\n');
const response = (text, statusCode = 200) => Object.assign(Readable.from([text]), { statusCode, headers: {} });

test('XMLTV decodes Chinese titles, orders shows, respects time zones and rejects truncated data', async () => {
  const parsed = await parseGuide(guide, baseTime);
  assert.deepEqual(parsed.get('HN').map(p => p.title), ['今日 & 新闻', '稍后 & 预报']);
  assert.equal(parsed.get('HN')[0].start, Date.parse('2026-03-20T00:00:00Z'));
  await assert.rejects(parseGuide(guide.slice(0, -6), baseTime), /节目单不完整/);
});

test('only configured IPTV lines survive. Guide loading does not block the directory or influence media requests', async t => {
  let time = baseTime;
  const pending = Promise.withResolvers(), loads = [], probed = [];
  const live = createLive({
    now: () => time,
    managedRequest: async url => {
      loads.push(url);
      return url === IPTV_URL ? response(directory) : pending.promise;
    },
    managedPlayability: { async check({ url }) {
      probed.push(url);
      return { playable: true, checkedAt: time, playbackUrl: 'https://tv.example/stale.m3u8' };
    } },
    request: async () => { throw new Error('ordinary source must not be used'); },
  });
  t.after(() => { pending.resolve(response(guide)); return live.stop(); });
  const mixed = { liveSources: [...config.liveSources, { id: 'legacy', url: 'https://legacy.example/live' }] };
  const first = await live.list(mixed);
  assert.deepEqual(first.channels.map(c => [c.number, c.name]), [[1, '湖南卫视'], [2, '甘肃卫视'], [3, '联赛中文'], [4, '联赛英文']]);
  assert.equal(first.probing, true);
  const hn = first.channels[0];
  assert.equal(hn.streams.length, 2);
  assert.deepEqual(hn.groups, ['卫视', '湖南', '央视频']);
  assert.equal(hn.logo, IPTV_URL + 'logo-cache/hn.png?v=2');
  assert.equal(hn.now, undefined);
  assert.deepEqual(loads.sort(), [IPTV_URL, IPTV_URL + 'playback.xml']);
  pending.resolve(response(guide));
  await setImmediate();
  await live.probe(mixed, { id: first.channels[1].id });
  const latest = await live.list(mixed);
  assert.deepEqual(probed, [IPTV_URL + '123']);
  assert.equal(latest.channels[1].streams[0].status, 'ok');
  assert.equal(latest.channels[1].streams[0].playbackUrl, undefined);
  assert.equal(latest.channels[0].now, '今日 & 新闻');
  assert.equal(latest.channels[0].next, '稍后 & 预报');
  assert.equal(latest.channels[0].id, hn.id);
  assert.doesNotMatch(JSON.stringify(liveCatalog(latest)), /proxy\/hn|secret|guideId|legacy\.example/);
  time += 30 * 60_000;
  const switched = await live.list(mixed);
  assert.equal(switched.channels[0].now, '稍后 & 预报');
  assert.equal(switched.channels[0].next, undefined);
  assert.ok(parsePlaylist(directory, { ...config.liveSources[0], id: 'untrusted' })
    .every(row => row.streams.every(line => !line.url.startsWith(IPTV_URL))));
});

test('IPTV-only cache survives offline restart with stable numbering, revalidates provenance and never restores legacy rows', async t => {
  const metadata = new Map(), store = {
    meta: key => metadata.get(key), setMeta: (key, value) => metadata.set(key, value), config: () => config,
  };
  const online = createLive({ store, managedRequest: async url => response(url === IPTV_URL ? directory : guide) });
  const saved = await online.list(config);
  await online.stop();
  const cache = JSON.parse(metadata.get('live-playlists-v1'));
  const managerRows = cache['iptv-manager'].channels;
  const wrong = structuredClone(managerRows[0]);
  wrong.streams[0].url = 'http://127.0.0.1/control';
  managerRows.push(wrong);
  cache.legacy = { ...cache['iptv-manager'], url: 'https://tv.example/legacy.m3u' };
  metadata.set('live-playlists-v1', JSON.stringify(cache));
  const errors = [];
  const offline = createLive({ store, logger: { error: message => errors.push(message) }, managedRequest: async () => response('offline', 503) });
  t.after(() => offline.stop());
  const fallback = await offline.list(config, { refresh: true });
  const layout = result => result.channels.map(c => [c.id, c.number, c.groups, c.streams.map(s => s.id)]);
  assert.deepEqual(layout(fallback), layout(saved));
  assert.ok(fallback.channels.every(c => c.streams.every(s => s.stale)));
  assert.doesNotMatch(metadata.get('live-playlists-v1'), /127\.0\.0\.1|legacy/);
  assert.match(errors[0], /节目单/);
});

test('daily event rotation reuses free numbers without renumbering surviving stations on refresh or restart', async t => {
  const metadata = new Map();
  const store = { meta: key => metadata.get(key), setMeta: (key, value) => metadata.set(key, value), config: () => config };
  let rows = ['赛事一', '湖南卫视', '央视频道', '甘肃卫视'];
  const managedRequest = async url => response(url === IPTV_URL
    ? '#EXTM3U\n' + rows.map((name, i) => '#EXTINF:-1,' + name + '\n' + IPTV_URL + (i + 1)).join('\n')
    : guide);
  const online = createLive({ store, managedRequest });
  t.after(() => online.stop());
  const numbers = result => result.channels.map(c => c.number);
  assert.deepEqual(numbers(await online.list(config)), [1, 2, 3, 4]);
  rows = ['甘肃卫视', '赛事二', '赛事三', '湖南卫视', '央视频道'];
  assert.deepEqual(numbers(await online.list(config, { refresh: true })), [4, 1, 5, 2, 3]);
  const reopened = createLive({ store, managedRequest });
  t.after(() => reopened.stop());
  assert.deepEqual(numbers(await reopened.list(config)), [4, 1, 5, 2, 3]);
});
