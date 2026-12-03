import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createQuarkCatalog } from '../lib/quark-catalog.mjs';

const START = Date.UTC(2026, 11, 4);
const HALF_HOUR = 30 * 60000;
const movieView = { snapshot: '1', category: 'movie', sort: 'release', page: 1 };
const film = (id, date, credits, genres, extra = {}) => ({ id: String(id), title: `片目 ${id}`, type: 'movie',
  year: date.slice(0, 4), pubdate: [date], countries: credits, genres, is_released: true, rating: { count: 100, max: 10, value: 8 }, ...extra });
const response = (url, body, statusCode = 200) => Object.assign(Readable.from([JSON.stringify(body)]), { statusCode, headers: {}, finalUrl: url.href });
const ids = result => result.items.map(item => item.id);

function fixture(movies, { onRead, now = () => START } = {}) {
  const storage = new Map(), requests = [];
  const store = { meta: key => storage.get(key), setMeta: (key, value) => storage.set(key, value) };
  const tv = (id, genres, extra) => film(id, '2025-06-01', ['JP'], genres, { type: 'tv', ...extra });
  const otherCategories = new Map([
    ['电视剧', [tv(901, ['剧情'])]],
    ['动画', [tv(902, ['动画'])]],
    ['综艺', [tv(903, ['真人秀'], { is_show: true })]],
    ['漫剧', [tv(904, ['动画'], { title: '山海（动态漫画）' })]],
  ]);
  const request = async address => {
    const url = new URL(address);
    if (!url.pathname.endsWith('/recommend')) return response(url, {}, 404);
    requests.push(url);
    await onRead?.(url);
    const tags = url.searchParams.get('tags'), start = Number(url.searchParams.get('start'));
    const count = Number(url.searchParams.get('count'));
    const rows = url.pathname.endsWith('/movie/recommend')
      ? movies().filter(item => tags !== '青春' || item.genres.includes('青春'))
      : otherCategories.get(tags) || [];
    return response(url, { items: rows.slice(start, start + count), total: rows.length });
  };
  return { catalog: createQuarkCatalog({ store, request, now }), store, requests };
}

test('cold Quark snapshots wait for one background index per category and share it across filters', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const rows = [film(1, '2025-01-02', ['CA'], ['剧情']), film(2, '2025-01-03', ['US'], ['科幻']),
    film(3, '2025-01-04', ['US'], ['喜剧']), film(4, '2025-01-05', ['FR'], ['科幻']), film(5, '2025-01-06', ['US', 'CA'], ['科幻', '青春'])];
  let blocked = false;
  const { catalog, store, requests } = fixture(() => rows, { async onRead(url) {
    if (blocked || !url.pathname.endsWith('/movie/recommend')) return;
    blocked = true;
    started.resolve();
    await release.promise;
  } });
  t.after(async () => { release.resolve(); await catalog.stop(); });
  const warm = catalog.start();
  await started.promise;
  for (const filter of [{ country: '加拿大' }, { country: '美国', genre: '科幻', sort: 'score' }]) {
    const cold = await catalog.browseCombined({ ...movieView, ...filter });
    assert.equal(cold.indexing, true);
    assert.deepEqual(cold.items, []);
    assert.deepEqual(cold.errors || [], []);
    assert.ok(!cold.unavailable);
  }
  assert.ok(requests.every(url => !url.searchParams.get('tags').includes('科幻')));
  release.resolve();
  await warm;
  const warmedRequests = requests.length;

  const canada = await catalog.browseCombined({ ...movieView, country: 'CA' });
  assert.equal(canada.country, '加拿大');
  assert.deepEqual(ids(canada), ['5', '1']);
  assert.ok(canada.catalogRevision);
  assert.equal(canada.scopePending, true);
  const america = await catalog.browseCombined({ ...movieView, country: '美国', genre: '科幻', sort: 'score' });
  assert.deepEqual(ids(america).sort(), ['2', '5']);
  assert.deepEqual(ids(await catalog.browseCombined({ ...movieView, genre: '青春' })), ['5']);
  const unmatched = await catalog.browseCombined({ ...movieView, country: '德国' });
  assert.deepEqual(unmatched.items, []);
  assert.equal(unmatched.unavailable, false);
  for (const [category, id] of [['tv', '901'], ['anime', '902'], ['variety', '903'], ['motion-comic', '904']]) {
    assert.deepEqual(ids(await catalog.browseCombined({ ...movieView, category })), [id]);
  }
  assert.ok(requests.slice(warmedRequests).every(url => ['加拿大', '科幻,美国', '青春', '德国'].includes(url.searchParams.get('tags'))),
    'ready categories only refresh the precisely selected scopes');

  const restartReads = [];
  const restarted = createQuarkCatalog({ store, now: () => START, request: async address => {
    restartReads.push(new URL(address).searchParams.get('tags'));
    return response(new URL(address), {}, 503);
  } });
  t.after(() => restarted.stop());
  assert.deepEqual(ids(await restarted.browseCombined({ ...movieView, country: '加拿大' })), ['5', '1']);
  assert.deepEqual(ids(await restarted.browseCombined({ ...movieView, category: 'anime' })), ['902']);
  assert.deepEqual(restartReads, ['加拿大'], 'restored categories stay ready while the selected scope refreshes');
});

test('an unavailable source with no saved Quark catalogue ends the pending state', { timeout: 5000 }, async t => {
  const catalogue = createQuarkCatalog({ store: { meta() {}, setMeta() {} }, now: () => START,
    request: async address => response(new URL(address), {}, 503) });
  t.after(() => catalogue.stop());
  await catalogue.start();
  const result = await catalogue.browseCombined({ ...movieView, country: '加拿大' });
  assert.equal(result.indexing, undefined);
  assert.equal(result.unavailable, true);
  assert.deepEqual(result.items, []);
  assert.ok(result.errors.some(message => message.includes('HTTP 503')));
});

test('scheduled Quark refresh merges new releases while preserving the previous page revision', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let at = START;
  const old = Array.from({ length: 103 }, (_, index) => film(index + 1, new Date(Date.UTC(2025, 0, index + 1)).toISOString().slice(0, 10), ['CA'], ['科幻']));
  const newest = film(201, '2026-11-01', ['CA'], ['科幻']);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let refreshing = false, blocked = false;
  const { catalog } = fixture(() => refreshing ? [newest] : old, { now: () => at, async onRead(url) {
    if (!refreshing || blocked || !url.pathname.endsWith('/movie/recommend')) return;
    blocked = true;
    started.resolve();
    await release.promise;
  } });
  t.after(async () => { release.resolve(); await catalog.stop(); });
  await catalog.start();
  const canada = { ...movieView, country: '加拿大' };
  const initial = await catalog.browseCombined(canada);
  assert.equal(initial.items.length, 100);
  assert.equal(initial.hasMore, true);
  const second = await catalog.browseCombined({ ...canada, page: 2, catalogRevision: initial.catalogRevision });
  assert.deepEqual(ids(second), ['3', '2', '1']);

  refreshing = true;
  at += HALF_HOUR;
  t.mock.timers.tick(HALF_HOUR);
  await started.promise;
  const during = await catalog.browseCombined(canada);
  assert.ok(!during.indexing);
  assert.deepEqual(ids(during), ids(initial));
  const refresh = catalog.start();
  release.resolve();
  await refresh;

  const latest = await catalog.browseCombined(canada);
  assert.equal(latest.items[0].id, newest.id);
  const latestSecond = await catalog.browseCombined({ ...canada, page: 2, catalogRevision: latest.catalogRevision });
  assert.deepEqual(ids(latestSecond), ['4', '3', '2', '1']);
  const pinned = await catalog.browseCombined({ ...canada, page: 2, catalogRevision: initial.catalogRevision });
  assert.equal(pinned.catalogRevision, initial.catalogRevision);
  assert.deepEqual(ids(pinned), ids(second));
});
