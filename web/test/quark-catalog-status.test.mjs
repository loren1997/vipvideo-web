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
  assert.deepEqual(catalog.status().douban.categories.movie, { state: 'retrying', updatedAt: NOW, error: '豆瓣目录返回 HTTP 503' });
  assert.equal(catalog.status().total, 1);
  assert.equal(requests, 2);
});

test('title search reads cached titles and aliases across categories while providers are offline', async t => {
  const film = raw(1, { title: '火遮眼', originalTitle: 'The Furious' });
  const show = raw(2, { title: '海外剧集', type: 'series', category: 'tv', aliases: ['Furious World'] });
  const pending = raw(3, { title: 'Furious 未上映', releaseStatus: 'upcoming' });
  const meta = new Map([['quark-release-douban-v1:movie', JSON.stringify({ at: NOW, items: [film, pending] })]]);
  const catalog = createQuarkCatalog({ now: () => NOW,
    store: { meta: key => meta.get(key), setMeta: () => assert.fail('title search does not update the catalogue') },
    request: () => assert.fail('title search must only use local metadata'),
    netflix: { status: () => ({ items: [show] }), browse: () => assert.fail('title search must not start a remote sync') } });
  t.after(() => catalog.stop());
  const results = await catalog.browseCombined({ q: 'ＦＵＲＩＯＵＳ' });
  assert.deepEqual(results.items.map(item => item.id).sort(), ['1', '2']);
  assert.ok(results.catalogRevision);
  assert.deepEqual((await catalog.browseCombined({ category: 'tv', q: 'furious-world', country: '加拿大' })).items.map(item => item.id), ['2']);
  assert.deepEqual((await catalog.browseCombined({ q: '遮眼', year: '2025' })).items.map(item => item.id), ['1']);
  assert.deepEqual((await catalog.browseCombined({ q: 'Furious', year: '2024' })).items, []);
  assert.deepEqual((await catalog.browseCombined({ q: '眼 火 2025' })).items.map(item => item.id), ['1']);
  assert.deepEqual((await catalog.browseCombined({ q: '火 Furious（2025）' })).items.map(item => item.id), ['1']);
  assert.deepEqual((await catalog.browseCombined({ q: '火 Furious 2024' })).items, []);
  await assert.rejects(catalog.browseCombined({ q: 'fur ious', catalogRevision: results.catalogRevision }), { status: 409 });
  await assert.rejects(catalog.browseCombined({ q: 'another title', catalogRevision: results.catalogRevision }), { status: 409 });
  await assert.rejects(catalog.browseCombined({ q: 'a'.repeat(121) }), { status: 400 });
});

test('expanded movies share the existing browse revision, detail and status routes', async t => {
  const local = raw('tmdb:movie:22', { poster: 'https://image.tmdb.org/t/p/w342/example.jpg' });
  let highwater = 4;
  const pages = [];
  const expanded = {
    index: {
      watermark: () => highwater,
      status: () => ({ total: 30, checked: 5, eligible: 1 }),
      additionalCount: movies => { assert.deepEqual(movies.map(item => item.id), ['1']); return 1; },
      page: ({ items, values, watermark }) => {
        pages.push({ page: values.page, watermark });
        assert.deepEqual(items.map(item => item.id), ['1']);
        return { items: [local], hasMore: values.page === 1, years: ['2025'] };
      },
      get: id => id === 22 ? local : undefined,
      close() {},
    },
    importer: { status: () => ({ configured: true, syncing: true }), stop() {} },
  };
  const legacy = JSON.stringify({ at: NOW - 3000, items: [raw(1)] });
  const catalog = createQuarkCatalog({ now: () => NOW, expanded,
    store: { meta: key => key === 'quark-release-douban-v1:movie' ? legacy : undefined, setMeta: () => assert.fail('index reads do not rewrite the catalogue') },
    request: () => assert.fail('expanded index reads do not reach remote sources'),
  });
  t.after(() => catalog.stop());
  assert.equal(catalog.status().total, 2);
  assert.deepEqual(catalog.status().expanded, { total: 30, checked: 5, eligible: 1, configured: true, syncing: true });
  const options = { snapshot: '1', category: 'movie', sort: 'release' };
  const first = await catalog.browseCombined(options);
  assert.equal(first.items[0].id, local.id);
  assert.equal(first.items[0].netflix, false);
  assert.equal(first.hasMore, true);
  highwater = 8;
  await catalog.browseCombined({ ...options, page: '2', catalogRevision: first.catalogRevision });
  assert.deepEqual(pages, [{ page: 1, watermark: 4 }, { page: 2, watermark: 4 }]);
  assert.equal(catalog.poster(local.id), local.poster);
  assert.equal((await catalog.detail(local.id)).netflix, false);
});
