import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createQuarkCatalog } from '../lib/quark-catalog.mjs';

const NOW = Date.UTC(2026, 11, 4);
const raw = (id, extra = {}) => ({ id: String(id), source: 'quark-library', type: 'movie', category: 'movie', title: `片目 ${id}`,
  year: '2025', releaseDate: '2025-02-10', releaseStatus: 'released', countries: ['加拿大'], genres: ['科幻'], douban: { score: 8, votes: 100 }, ...extra });
const fetched = (url, body, statusCode = 200) => Object.assign(Readable.from([JSON.stringify(body)]), { statusCode, finalUrl: url, headers: {} });

test('status counts retained, eligible catalogue cards across sources without syncing or writing', async t => {
  const animated = (id, title) => raw(id, { title, category: 'anime', type: 'series', genres: ['动画'] });
  const movies = [raw(1), raw(2, { genres: ['纪录片'] }), raw(3, { year: '2027', releaseDate: '2027-03-01' })];
  const netflixRows = [raw('tmdb:movie:8', { title: movies[0].title }), raw('tmdb:movie:9'), raw('tmdb:movie:10', { genres: ['短片'] }),
    animated('tmdb:tv:11', '动画甲 第三季'), raw('tmdb:tv:12', { category: 'tv', type: 'series' })];
  netflixRows[3].seriesKey = '动画甲';
  netflixRows[3].seasonLabel = '第三季';
  const meta = new Map([['quark-release-douban-v1:movie', JSON.stringify({ at: NOW - 3000, items: movies })],
    ['quark-release-douban-v1:anime', JSON.stringify({ at: NOW - 2000, items: [animated(4, '动画甲 第一季'), animated(5, '动画甲 第二季')] })]]);
  let reads = 0;
  const catalog = createQuarkCatalog({ now: () => NOW,
    store: { meta: key => { reads++; return meta.get(key); }, setMeta: () => assert.fail('status writes nothing') },
    request: () => assert.fail('status must not request Douban'), netflix: {
      browse: () => assert.fail('status must not initiate Netflix sync'),
      status: () => ({ configured: true, syncing: true, completed: 2, total: 3, items: netflixRows.values() }),
    } });
  t.after(() => catalog.stop());
  const first = catalog.status();
  assert.deepEqual(first, { total: 4, counts: { movie: 2, tv: 1, anime: 1, 'motion-comic': 0, variety: 0 },
    douban: { syncing: false, categories: { movie: { state: 'ready', updatedAt: NOW - 3000 }, tv: { state: 'waiting' },
      anime: { state: 'ready', updatedAt: NOW - 2000 }, 'motion-comic': { state: 'waiting' }, variety: { state: 'waiting' } } },
    netflix: { configured: true, syncing: true, completed: 2, total: 3 } });
  const before = reads;
  assert.deepEqual(catalog.status(), first);
  assert.equal(reads, before, 'repeated status reads use the validated local archives');
});

test('catalogue status reports waiting, indexing, ready and retrying with the last good count', async t => {
  let at = NOW, requests = 0;
  const first = Promise.withResolvers(), retry = Promise.withResolvers();
  const values = new Map();
  const catalog = createQuarkCatalog({ now: () => at, store: { meta: key => values.get(key), setMeta: (key, value) => values.set(key, value) },
    request: async url => {
      requests++;
      if (requests === 1) {
        await first.promise;
        return fetched(url, { total: 1, items: [{ id: '1', type: 'movie', title: '已上映片目', year: '2025', is_released: true }] });
      }
      await retry.promise;
      return fetched(url, {}, 503);
    } });
  t.after(async () => { first.resolve(); retry.resolve(); await catalog.stop(); });
  const options = { snapshot: '1', category: 'movie', sort: 'release' };
  assert.deepEqual(catalog.status().douban.categories.movie, { state: 'waiting' });
  assert.equal(requests, 0);
  assert.equal((await catalog.browseCombined(options)).indexing, true);
  assert.deepEqual(catalog.status().douban.categories.movie, { state: 'indexing' });
  first.resolve();
  for (let attempt = 0; catalog.status().douban.syncing && attempt < 100; attempt++) await setImmediate();
  assert.deepEqual(catalog.status().douban.categories.movie, { state: 'ready', updatedAt: NOW });
  assert.equal(catalog.status().total, 1);
  at += 7 * 3600000;
  assert.equal((await catalog.browseCombined(options)).items.length, 1);
  assert.deepEqual(catalog.status().douban.categories.movie, { state: 'indexing', updatedAt: NOW });
  retry.resolve();
  for (let attempt = 0; catalog.status().douban.syncing && attempt < 100; attempt++) await setImmediate();
  assert.deepEqual(catalog.status().douban.categories.movie, { state: 'retrying', updatedAt: NOW });
  assert.equal(catalog.status().total, 1);
  assert.equal(requests, 2);
});
