import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createCatalog } from '../lib/catalog.mjs';

const source = id => ({ id, name: id, api: 'https://' + id + '.example/api?token=private', enabled: true });
const one = { sources: [source('a')] };
const classes = [{ type_id: 1, type_name: '电影' }, { type_id: 2, type_name: '动漫' }, { type_id: 3, type_name: '三级' }];
const reply = (list, extra = {}) => Object.assign(Readable.from([JSON.stringify({ list, pagecount: 5, ...extra })]), { statusCode: 200 });
const item = (name, extra) => ({ vod_id: name, vod_name: name, vod_year: '2025', type_id: 1, ...extra });
const page = { snapshot: true };
const turn = () => new Promise(resolve => setImmediate(resolve));
function setup(t, read, options = {}) {
  const { types = classes, ...config } = options;
  const catalog = createCatalog({ ...config, request: async (url, opts) => {
    if (url.searchParams.get('ac') === 'list') return reply([], { class: types });
    return read(url.hostname.split('.')[0], Object.fromEntries(url.searchParams), opts.signal);
  } });
  t.after(() => catalog.stop());
  return catalog;
}

test('one progressive cold read is shared, then the snapshot is immediately complete and immutable', async t => {
  const config = { sources: [source('a'), source('b')] };
  let release, calls = 0;
  const wait = new Promise(resolve => { release = resolve; });
  const catalog = setup(t, async id => { calls++; if (id === 'b') await wait; return reply([item(id)]); });
  const options = { ...page, progressive: true };
  const rows = await Promise.all([catalog.browse(config, options), catalog.browse(config, options)]);
  assert.equal(calls, 2);
  for (const row of rows) {
    assert.equal(row.complete, false);
    assert.deepEqual(row.groups.map(group => group.title), ['a']);
    assert.deepEqual(row.pendingSources.map(s => s.source), ['b']);
  }
  release();
  const first = await catalog.browse(config, page);
  assert.equal(first.complete, true);
  assert.equal(first.hasMore, true);
  first.groups[0].title = 'mutated';
  const hit = await catalog.browse(config, { ...options, resume: true });
  assert.equal(hit.complete, true);
  assert.deepEqual(hit.pendingSources, []);
  assert.deepEqual(hit.groups.map(group => group.title), ['a', 'b']);
  assert.equal(calls, 2);
});

test('page, genre, selected source and year are isolated while local filters reuse the same source response', async t => {
  const config = { sources: [source('a'), source('b')] };
  let calls = 0;
  const catalog = setup(t, (id, params) => {
    calls++;
    return reply([item(id + params.pg, { vod_class: '喜剧', vod_area: id === 'a' ? '中国香港' : '韩国', vod_year: params.year || '2025' }),
      item('合拍' + params.pg, { vod_area: '台湾 / 瑞典', vod_platform: 'Netflix', vod_year: params.year || '2025' })]);
  });
  const browse = options => catalog.browse(config, { ...page, ...options });
  const titles = data => data.groups.map(row => row.title);
  assert.deepEqual(titles(await browse({})), ['a1', '合拍1', 'b1']);
  assert.deepEqual(titles(await browse({ page: 2 })), ['a2', '合拍2', 'b2']);
  const country = await browse({ country: '中国' });
  assert.deepEqual(titles(country), ['a1', '合拍1']);
  assert.equal(country.cachedMatches, undefined);
  assert.deepEqual(titles(await browse({ country: '中国香港' })), ['a1']);
  assert.deepEqual(titles(await browse({ country: '其他' })), ['合拍1']);
  assert.deepEqual(titles(await browse({ country: '韩国' })), ['b1']);
  assert.deepEqual(titles(await browse({ platform: 'netflix' })), ['合拍1']);
  assert.equal(calls, 4);
  assert.deepEqual(titles(await browse({ genre: '喜剧' })), ['a1', 'b1']);
  assert.deepEqual(titles(await browse({ source: 'b' })), ['b1', '合拍1']);
  assert.equal((await browse({ year: '2020' })).groups[0].year, '2020');
  assert.equal((await browse({})).groups[0].year, '2025');
  assert.equal(calls, 9);
});

test('score and popularity sorting use real provider metadata and break ties deterministically', async t => {
  const catalog = setup(t, id => reply([item('旧热门', { vod_hits: id === 'a' ? '99' : '120', vod_douban_score: '7.6' }),
    item('新热门', { vod_year: '2026', vod_hits: '35' }),
    item('新高分', { vod_year: '2026', vod_douban_score: '8.8' })]));
  const browse = sort => catalog.browse({ sources: [source('a'), source('b')] }, { ...page, sort });
  assert.deepEqual((await browse('score')).groups.map(row => row.title), ['新高分', '旧热门', '新热门']);
  const hot = await browse('release-score');
  assert.deepEqual(hot.groups.map(row => [row.title, row.catalogPopularity]), [['旧热门', 120], ['新热门', 35], ['新高分', 2]]);
  assert.deepEqual((await browse('latest-hot')).groups.map(row => row.title), ['新热门', '新高分', '旧热门']);
});

test('comic subcategories override their anime parent, with restricted parents always excluded', async t => {
  const types = [...classes, { type_id: 4, type_pid: 2, type_name: 'AI 漫剧' }, { type_id: 5, type_pid: 3, type_name: '动态漫' }];
  const catalog = setup(t, (_, params) => {
    assert.ok(['2', '4'].includes(params.t));
    return reply([item('动作番', { type_id: 2 }), item('漫剧甲', { type_id: 4 }), item('隐藏漫剧', { type_id: 5 })]);
  }, { types });
  const comics = await catalog.browse(one, { ...page, category: 'motion-comic' });
  assert.deepEqual(comics.groups.map(row => [row.title, row.type, row.category]), [['漫剧甲', 'series', 'motion-comic']]);
  const anime = await catalog.browse(one, { ...page, category: 'anime' });
  assert.deepEqual(anime.groups.map(row => row.title), ['动作番']);
});

test('sources with a generic anime shelf use explicit dynamic comic title and tag evidence', async t => {
  const catalog = setup(t, (_, params) => {
    assert.equal(params.t, '2');
    return reply([item('番剧', { type_id: 2 }), item('星空·动态漫画', { type_id: 2 }),
      item('漫剧甲', { type_id: 2, vod_class: 'AI漫剧,冒险' }), item('隐藏', { type_id: 2, vod_tag: '限制级,动态漫' })]);
  });
  assert.deepEqual((await catalog.browse(one, { ...page, category: 'motion-comic' })).groups.map(row => row.title), ['星空·动态漫画', '漫剧甲']);
  assert.deepEqual((await catalog.browse(one, { ...page, category: 'anime' })).groups.map(row => row.title), ['番剧']);
});

test('background work never replaces healthy pages with empty or failed reads, and refreshes without a visit', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  let generation = 1, release, calls = 0, active = 0, max = 0;
  const config = { sources: ['a', 'b', 'c', 'd'].map(source) };
  const held = new Promise(resolve => { release = resolve; });
  const catalog = setup(t, async id => {
    calls++; max = Math.max(max, ++active);
    if (generation === 2) await held;
    await turn(); active--;
    if (generation === 2 && id === 'b') throw new Error('unavailable');
    return reply(generation === 2 && id === 'c' ? [] : [item(id + generation)]);
  });
  const titles = async () => (await catalog.browse(config, { ...page, progressive: true })).groups.map(row => row.title);
  await catalog.browse(config, page);
  assert.equal(calls, 4);
  generation = 2;
  t.mock.timers.tick(600000); await turn();
  assert.equal(calls, 6);
  assert.deepEqual(await titles(), ['a1', 'b1', 'c1', 'd1']);
  release(); await turn(); await turn(); await turn(); await turn();
  assert.deepEqual(await titles(), ['a2', 'b1', 'c1', 'd2']);
  assert.equal(max, 2);
  assert.equal(calls, 8);
  await catalog.stop();
  t.mock.timers.tick(600000); await turn();
  assert.equal(calls, 8);
});

test('a cold page with initially stalled sources stays progressive until the next readers deliver a film', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const config = { sources: ['a', 'b', 'c', 'd', 'e'].map(source) };
  const catalog = setup(t, async (id, _, signal) => {
    if (id !== 'e') await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return reply([item('可用影片')]);
  });
  const browse = () => catalog.browse(config, { ...page, progressive: true });
  const first = browse(); await turn();
  for (const ms of [8000, 7000]) { t.mock.timers.tick(ms); await turn(); }
  assert.equal((await first).complete, false);
  const partial = await browse();
  assert.equal(partial.complete, false);
  assert.equal(partial.pendingSources[0].source, 'e');
  t.mock.timers.tick(1000); await turn();
  const ready = await browse();
  assert.equal(ready.complete, true);
  assert.deepEqual(ready.groups.map(row => row.title), ['可用影片']);
});

test('slow background sources rotate behind untouched sources and shutdown cancels outstanding reads', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const config = { sources: ['a', 'b', 'c', 'd', 'e', 'f'].map(source) };
  const active = new Set(), calls = [];
  let slow = false;
  const catalog = setup(t, async (id, _, signal) => {
    calls.push(id);
    if (slow && id !== 'e') await new Promise((resolve, reject) => {
      active.add(id);
      signal.addEventListener('abort', () => { active.delete(id); reject(signal.reason); }, { once: true });
    });
    return reply([item(id + (slow ? '2' : '1'))]);
  });
  await catalog.browse(config, page);
  calls.length = 0;
  slow = true;
  for (const ms of [600000, 8000, 7000]) { t.mock.timers.tick(ms); await turn(); }
  assert.deepEqual(calls, ['a', 'b', 'c', 'd']);
  const hit = await catalog.browse(config, { ...page, progressive: true });
  assert.equal(hit.complete, true);
  assert.deepEqual(hit.groups.map(group => group.title), ['a1', 'b1', 'c1', 'd1', 'e1', 'f1']);
  t.mock.timers.tick(15000); await turn();
  assert.deepEqual(calls.slice(4, 6), ['e', 'f']);
  assert.ok(active.has('f'));
  await catalog.stop();
  assert.equal(active.size, 0);
});

test('hiding restricted content immediately cancels the scheduled refresh and prevents future reads', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const allowed = { ...one, showAdult: true }, hidden = { ...one, showAdult: false };
  let calls = 0, pending;
  const catalog = setup(t, async (_, params, signal) => {
    if (++calls > 1) {
      pending = signal;
      await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    return reply([item('受限', { type_id: Number(params.t) })]);
  });
  const options = { ...page, category: 'adult' };
  assert.equal((await catalog.browse(allowed, options)).groups.length, 1);
  t.mock.timers.tick(600000); await turn();
  assert.equal(pending.aborted, false);
  catalog.configurationChanged(hidden);
  assert.equal(pending.aborted, true);
  await assert.rejects(catalog.browse(hidden, options), { status: 403 });
  t.mock.timers.tick(600000); await turn();
  assert.equal(calls, 2);
});

test('default public first pages survive a restart and honor quarantine, changed credentials and restricted visibility', async t => {
  const db = new Map(), store = { meta: key => db.get(key), setMeta: (key, value) => db.set(key, value) };
  const original = { showAdult: true, sources: [source('a'), source('b')] };
  const first = setup(t, (id, params) => reply([item(id, { type_id: Number(params.t), vod_play_url: 'https://test.invalid/movie?private' })]), { store });
  await first.browse(original, page);
  await first.browse(original, { ...page, page: 2 });
  await first.browse(original, { ...page, category: 'adult' });
  await first.stop();
  assert.equal(db.size, 1);
  assert.doesNotMatch([...db.values()][0], /private|adult|\.example\/api/);
  let calls = 0;
  const second = setup(t, id => { calls++; return reply([item('新' + id)]); }, { store });
  const available = { ...original, configuredSources: original.sources, sources: original.sources.slice(1) };
  const restored = await second.browse(available, { ...page, progressive: true });
  assert.equal(restored.complete, true);
  assert.deepEqual(restored.groups.map(row => row.title), ['b']);
  assert.equal(calls, 0);
  const changed = { ...original, sources: [{ ...source('a'), api: 'https://new.example/api' }] };
  assert.deepEqual((await second.browse(changed, page)).groups.map(row => row.title), ['新new']);
  await assert.rejects(second.browse({ ...changed, showAdult: false }, { ...page, category: 'adult' }), { status: 403 });
  assert.equal(calls, 1);
});
