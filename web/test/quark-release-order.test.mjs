import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createQuarkCatalog } from '../lib/quark-catalog.mjs';

const now = Date.UTC(2026, 11, 4);
const query = { category: 'movie', sort: 'release', page: 1 };
const film = (id, date, overrides = {}) => ({ id: String(id), title: `豆瓣影片 ${id}`, type: 'movie', year: date.slice(0, 4), pubdate: [date],
  is_released: true, rating: { count: 100, max: 10, value: 8 }, genres: ['剧情'], ...overrides });
const tmdb = (id, date) => ({ id: `tmdb:movie:${id}`, title: `奈飞影片 ${id}`, type: 'movie', category: 'movie', countries: ['美国'], genres: ['剧情'],
  year: date.slice(0, 4), releaseDate: date, releaseStatus: 'released', netflix: true });
const response = (url, body, statusCode = 200) => Object.assign(Readable.from([JSON.stringify(body)]), { statusCode, finalUrl: url.href, headers: {} });

async function indexed(catalog, options, coverage) {
  const until = performance.now() + 2000;
  do {
    const result = await catalog.browseCombined(options, coverage);
    if (!result.indexing) return result;
    await delay(10);
  } while (performance.now() < until);
  assert.fail('the fixture catalog did not finish indexing');
}

test('release order merges every source page before slicing the unified catalog', async t => {
  const movies = Array.from({ length: 103 }, (_, index) => film(index + 1, new Date(Date.UTC(2024, 0, 1 + index * 2)).toISOString().slice(0, 10)));
  const newest = film(201, '2026-10-30');
  const yearOnly = film(202, '2024', { pubdate: [], rating: { count: 0 } });
  const future = film(203, '2027-01-02', { is_released: false });
  const douban = [...movies, yearOnly, future, newest];
  const netflixRows = [tmdb(801, '2026-08-09'), tmdb(802, '2024-03-10')];
  const storeRows = new Map();
  const store = { meta: key => storeRows.get(key), setMeta: (key, value) => storeRows.set(key, value) };
  const netflix = {
    browse(options, { whole } = {}) {
      assert.equal(options.sort, 'release');
      assert.equal(whole, true);
      return { items: netflixRows, updatedAt: now, hasMore: false };
    },
    item(id) { return netflixRows.find(item => item.id === id); },
  };
  const offsets = [];
  const catalog = createQuarkCatalog({ store, now: () => now, netflix, request: async address => {
    const url = new URL(address);
    if (!url.pathname.endsWith('/recommend')) return response(url, douban.find(item => url.pathname.endsWith(`/${item.id}`)) || {}, 200);
    const start = Number(url.searchParams.get('start')), count = Number(url.searchParams.get('count'));
    offsets.push(start);
    return response(url, { items: douban.slice(start, start + count), total: douban.length });
  } });
  t.after(() => catalog.stop());

  const expected = [...movies.map(item => [item.id, item.pubdate[0]]), [newest.id, newest.pubdate[0]], [yearOnly.id, yearOnly.year],
    ...netflixRows.map(item => [item.id, item.releaseDate])].sort((a, b) => b[1].localeCompare(a[1])).map(([id]) => id);
  const first = await indexed(catalog, query);
  assert.ok(first.catalogRevision);
  assert.ok(first.hasMore);
  assert.deepEqual(first.items.map(item => item.id), expected.slice(0, 100));
  const second = await catalog.browseCombined({ ...query, page: 2, catalogRevision: first.catalogRevision });
  assert.equal(second.catalogRevision, first.catalogRevision);
  assert.equal(second.hasMore, false);
  assert.deepEqual(second.items.map(item => item.id), expected.slice(100));
  assert.ok(offsets.some(offset => offset > 0), 'the newest title must come from a later Douban page');

  const coverage = new Map([[newest.id, 'zh'], [movies[0].id, 'zh'], [netflixRows[1].id, 'zh'], [netflixRows[0].id, 'foreign']]);
  const subtitled = await indexed(catalog, { ...query, subtitles: 'zh' }, coverage);
  assert.deepEqual(subtitled.items.map(item => [item.id, item.subtitleStatus]), [[newest.id, 'zh'], [netflixRows[1].id, 'zh'], [movies[0].id, 'zh']]);

  const restarted = createQuarkCatalog({ store, now: () => now + 24 * 3600000, netflix,
    request: async address => response(new URL(address), {}, 503) });
  t.after(() => restarted.stop());
  const savedPage = await restarted.browseCombined(query);
  assert.deepEqual(savedPage.items.map(item => item.id), expected.slice(0, 100));
  const savedSecond = await restarted.browseCombined({ ...query, page: 2, catalogRevision: savedPage.catalogRevision });
  assert.deepEqual(savedSecond.items.map(item => item.id), expected.slice(100));
});
