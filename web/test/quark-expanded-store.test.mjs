import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { compareQuarkItems, quarkTitleQuery } from '../lib/catalog-filters.mjs';
import { createQuarkExpandedStore } from '../lib/quark-expanded-store.mjs';
import { normalizeExpandedTmdbMovie } from '../lib/netflix-catalog.mjs';

const now = Date.UTC(2026, 11, 4);
const movie = (id, extra = {}) => ({ id: `tmdb:movie:${id}`, title: `影片 ${id}`, type: 'movie', category: 'movie',
  releaseStatus: 'released', year: '2024', releaseDate: '2024-05-01', countries: ['美国'], genres: ['动作'], ...extra });

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'vipvideo-quark-expanded-'));
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    assert.ok(directory.startsWith(tmpdir() + sep) && basename(directory).startsWith('vipvideo-quark-expanded-'));
    rmSync(directory, { recursive: true, force: true });
  });
  return beforeOpen => {
    beforeOpen?.(directory);
    const store = createQuarkExpandedStore(directory, { now: () => now });
    stores.push(store);
    return store;
  };
}

test('expansion persists prioritized seeds, retries, finished IDs and numeric counts', t => {
  const open = fixture(t), store = open();
  assert.deepEqual(store.status(), { total: 0, checked: 0, eligible: 0 });
  assert.equal(store.seed([{ id: 7, popularity: 2 }, { id: 5, popularity: 5 }, { id: 9, popularity: 4 }, { id: 0, popularity: 100 }]), 3);
  assert.equal(store.seed([{ id: 7, popularity: 10 }, { id: 9, popularity: 5 }]), 0);
  assert.deepEqual(store.pending(10), [7, 5, 9]);
  store.defer(7, now + 1000);
  assert.deepEqual(store.pending(10, now), [5, 9]);
  assert.deepEqual(store.pending(1, now + 1000), [7]);
  store.finish(9, null);
  store.finish(5, movie(5));
  store.finish(5, movie(5));
  assert.throws(() => store.finish(7, movie(6)), TypeError);
  assert.throws(() => store.finish(7, movie(7, { releaseDate: '2027-05-01' })), TypeError);
  assert.throws(() => store.finish(7, movie(7, { genres: ['短片', '动画'] })), TypeError);
  store.meta('checkpoint', { offset: 1500 });
  const reopened = open();
  assert.deepEqual(reopened.status(), { total: 3, checked: 2, eligible: 1, updatedAt: now });
  assert.deepEqual(reopened.get(5), movie(5));
  assert.equal(reopened.get(9), undefined);
  assert.equal(reopened.watermark(), 1);
  assert.deepEqual(reopened.pending(10, now + 1000), [7]);
  assert.deepEqual(reopened.meta('checkpoint'), { offset: 1500 });
  assert.equal(reopened.requeue([5, 9], now), 0);
  assert.equal(reopened.requeue([5, 5, 9, 99], now + 1), 2);
  reopened.defer(9, now + 1000);
  assert.equal(reopened.requeue([9]), 0);
  assert.deepEqual(reopened.pending(10, now), [5]);
  assert.deepEqual(reopened.pending(10, now + 1000), [7, 5, 9]);
  assert.deepEqual(reopened.get(5), movie(5));
  assert.deepEqual(reopened.status(), { total: 3, checked: 2, eligible: 1, updatedAt: now });
  reopened.finish(5, movie(5, { title: '已刷新' }), now + 25);
  assert.equal(reopened.get(5).title, '已刷新');
  assert.deepEqual(reopened.pending(10, now), []);
  assert.deepEqual(reopened.status(), { total: 3, checked: 2, eligible: 1, updatedAt: now + 25 });
  assert.throws(() => reopened.finish(11, null, now + 30, now + 30), TypeError);
  reopened.finish(11, null, now + 30, now + 2000);
  assert.deepEqual(reopened.pending(10, now + 1500), [7, 9]);
  assert.deepEqual(reopened.pending(10, now + 2000), [7, 9, 11]);
  assert.deepEqual(reopened.status(), { total: 4, checked: 3, eligible: 1, updatedAt: now + 30 });
});

test('upgraded movie index rechecks mixed old China credits while retaining the catalogue', t => {
  const open = fixture(t), store = open();
  const ghost = movie(1562642, { title: '鬼影战士', countries: ['中国香港', '美国'] });
  const hokum = movie(1430077, { title: '幽旅巫咒', countries: ['中国香港', '爱尔兰', '美国'], genres: ['恐怖'] });
  const domestic = movie(3, { countries: ['中国台湾'] });
  const coproduction = movie(4, { countries: ['中国香港', '加拿大'] });
  for (const item of [ghost, hokum, domestic, coproduction]) store.finish(Number(item.id.split(':').at(-1)), item);
  const reopened = open(directory => {
    const db = new DatabaseSync(join(directory, 'quark-expanded.sqlite'));
    try { db.prepare('DELETE FROM metadata WHERE key=?').run('tmdb-mixed-movie-production-country-v2'); }
    finally { db.close(); }
  });
  assert.equal(reopened.status().eligible, 4);
  assert.deepEqual(reopened.pending(10), [4, 1430077, 1562642]);
  assert.deepEqual(reopened.get(1562642).countries, ['美国']);
  assert.deepEqual(reopened.get(1430077).countries, ['爱尔兰', '美国']);
  assert.deepEqual(reopened.page({ items: [], values: { country: '中国' } }).items, [domestic]);
  assert.deepEqual(reopened.page({ items: [], values: { country: '中国', genre: '恐怖' } }).years, []);
  assert.equal(reopened.page({ items: [], values: { country: '美国' } }).items.length, 2);
  reopened.finish(4, coproduction);
  const finallyReopened = open();
  assert.deepEqual(finallyReopened.get(4), coproduction);
  assert.equal(finallyReopened.page({ items: [], values: { country: '中国' } }).items.length, 2);
});

test('existing movies acquire a title index and keep searchable snapshots during refresh', async t => {
  const open = fixture(t), store = open();
  store.finish(1, movie(1, { title: '火遮眼', originalTitle: 'The Furious', aliases: ['夜幕之光'] }));
  store.finish(2, movie(2, { title: '光明之夜', countries: ['日本'], genres: ['动画'] }));
  const existing = open(directory => {
    const db = new DatabaseSync(join(directory, 'quark-expanded.sqlite'));
    try { db.exec("DELETE FROM movie_search; DELETE FROM metadata WHERE key='title-search-rowid-v1'"); }
    finally { db.close(); }
  });
  assert.equal(existing.searchReady(), false);
  existing.finish(3, movie(3, { title: '火遮远空遮眼' }));
  for (let i = 0; i < 20 && !existing.searchReady(); i++) await setImmediate();
  assert.equal(existing.searchReady(), true);
  const watermark = existing.watermark();
  const find = (search, values = {}, through = watermark) => existing.page({ items: [], values: { search, ...values }, watermark: through }).items.map(item => item.id);
  assert.deepEqual(find('火遮眼'), ['tmdb:movie:1']);
  assert.deepEqual(find('遮眼').sort(), ['tmdb:movie:1', 'tmdb:movie:3']);
  assert.deepEqual(find('夜幕'), ['tmdb:movie:1']);
  assert.deepEqual(find('furious', { country: '美国', genre: '动作', year: '2024' }), ['tmdb:movie:1']);
  assert.deepEqual(find('furious', { country: '日本' }), []);
  assert.deepEqual(find('', quarkTitleQuery('火 Furious（2024）')), ['tmdb:movie:1']);
  assert.deepEqual(find('', quarkTitleQuery('幕 火')), ['tmdb:movie:1']);
  assert.deepEqual(find('', quarkTitleQuery('火 Furious 2025')), []);
  assert.deepEqual(find('', quarkTitleQuery('眼 火 2024')).sort(), ['tmdb:movie:1', 'tmdb:movie:3']);
  assert.deepEqual(find('', quarkTitleQuery('火 日本 2024')), []);
  assert.deepEqual(quarkTitleQuery('1917'), { search: '1917' });
  existing.finish(1, movie(1, { title: '别名已修正' }), now + 1);
  assert.deepEqual(find('furious'), ['tmdb:movie:1']);
  assert.deepEqual(find('furious', {}, existing.watermark()), []);
});

test('alias enrichment preserves indexed data and schedules recent missing titles once', t => {
  const open = fixture(t), store = open();
  const raw = { id: 1, title: '火遮眼', original_title: '火遮眼', poster_path: '/movie.jpg', status: 'Released', release_date: '2026-06-12', popularity: 10,
    production_countries: [{ iso_3166_1: 'HK' }], genres: [{ id: 28 }] };
  const original = normalizeExpandedTmdbMovie(raw, now);
  store.seed([{ id: 1, popularity: 10 }]);
  store.finish(1, original, now - 1000);
  store.finish(2, movie(2, { title: '旧片', originalTitle: '旧片' }), now - 1000);
  store.finish(3, movie(3, { title: '新片', originalTitle: 'Newer Movie', year: '2026', releaseDate: '2026-06-12' }), now - 1000);
  store.finish(4, movie(4, { title: '新片', originalTitle: '新片', aliases: ['New Movie'], year: '2026', releaseDate: '2026-06-12' }), now - 1000);
  assert.equal(store.queueTitleAliasRefresh(), 1);
  assert.deepEqual(store.pending(10), [1]);
  assert.deepEqual(store.get(1), original);
  const refreshed = normalizeExpandedTmdbMovie({ ...raw, translations: { translations: [
    { iso_639_1: 'en', iso_3166_1: 'US', data: { title: 'The Furious' } },
  ] } }, now);
  store.finish(1, refreshed);
  const reopened = open();
  assert.equal(reopened.queueTitleAliasRefresh(), 0);
  assert.deepEqual(reopened.pending(10), []);
  assert.equal(reopened.status().checked, 4);
  assert.deepEqual(reopened.page({ items: [], values: { search: 'thefurious' } }).items.map(item => item.id), ['tmdb:movie:1']);
});

test('mixed movie pages use existing sort and filters and suppress verified legacy overlaps', t => {
  const store = fixture(t)();
  const local = [movie(2, { year: '2023', releaseDate: '2023-03-01', countries: ['中国香港'], genres: ['惊悚'], catalogPopularity: 9 }),
    movie(3, { year: '2025', releaseDate: '2025-03-01', countries: ['巴西'], genres: ['动作'], catalogPopularity: 7 }),
    movie(4, { year: '2026', releaseDate: '2026-02-01', countries: ['中国大陆'], genres: ['悬疑'], catalogPopularity: 7 }),
    movie(5, { year: '1998', releaseDate: '1998-03-01' })];
  for (const item of local) store.finish(Number(item.id.split(':').at(-1)), item);
  const legacy = [movie(5, { title: '奈飞保留的资料', year: '2022', releaseDate: '2022-07-01', netflix: true, catalogPopularity: 8 }),
    movie(101, { id: '101', year: '2026', releaseDate: '2026-04-12', douban: { score: 8.7 }, catalogPopularity: 7 })];
  assert.equal(store.additionalCount(legacy), 3);
  const expected = [...legacy, ...local.slice(0, -1)];
  for (const sort of ['release', 'score', 'latest-hot', 'release-score']) {
    const page = store.page({ items: legacy, values: { sort } });
    assert.deepEqual(page.items, [...expected].sort((a, b) => compareQuarkItems(a, b, sort) || a.id.localeCompare(b.id)));
    assert.deepEqual(page.years, ['2026', '2025', '2023', '2022']);
    assert.equal(page.hasMore, false);
  }
  assert.deepEqual(store.page({ items: [], values: { country: '中国', genre: '悬疑', year: '2023' } }),
    { items: [local[0]], hasMore: false, years: ['2026', '2023'] });
  assert.deepEqual(store.page({ items: [], values: { country: '其他', genre: '动作' } }).items, [local[1]]);
  const linked = [movie(3, { id: '666', tmdb: { id: 3 } })];
  assert.equal(store.additionalCount(linked), 3);
  const rows = store.page({ items: linked, values: {} }).items;
  assert.equal(rows.some(item => item.id === 'tmdb:movie:3'), false);
  assert.equal(rows.find(item => item.id === '666'), linked[0]);
});

test('combined counts and pages merge only compatible Douban and TMDB titles', t => {
  const store = fixture(t)();
  const records = [movie(20, { title: '我 Ａ 影片', originalTitle: 'FILM A' }),
    movie(21, { title: '我 A 影片', originalTitle: 'Film B' }),
    movie(22, { title: '我 A 影片', originalTitle: 'Film B' }),
    movie(23, { title: '我 A 影片', originalTitle: 'Film A', year: '2022', releaseDate: '2022-01-01' })];
  for (const [index, item] of records.entries()) store.finish(20 + index, item);
  assert.equal(store.additionalCount([]), 4);
  const douban = [movie(24, { id: '24', title: '我a影片', originalTitle: 'film a' })];
  assert.equal(store.additionalCount(douban), 3);
  assert.deepEqual(store.page({ items: douban, values: {} }).items.map(item => item.id), ['24', 'tmdb:movie:21', 'tmdb:movie:22', 'tmdb:movie:23']);
  const noOriginal = [{ ...douban[0], originalTitle: '' }];
  assert.equal(store.additionalCount(noOriginal), 1);
  assert.deepEqual(store.page({ items: noOriginal, values: {} }).items.map(item => item.id), ['24', 'tmdb:movie:23']);
});

test('movie pagination keeps a stable watermark through inserts, updates and removals', t => {
  const store = fixture(t)();
  for (let id = 1000; id <= 1100; id++) store.finish(id, movie(id));
  const legacy = [], watermark = store.watermark();
  const first = store.page({ items: legacy, values: { page: 1 }, watermark });
  assert.equal(first.items.length, 100);
  assert.equal(first.hasMore, true);
  assert.equal(first.items[0].id, 'tmdb:movie:1000');
  store.finish(1000, movie(1000, { title: '更新后的片名' }));
  store.finish(1001, null);
  store.finish(999, movie(999, { year: '2025', releaseDate: '2025-06-06' }));
  assert.deepEqual(store.page({ items: legacy, values: { page: 1 }, watermark }), first);
  assert.deepEqual(store.page({ items: legacy, values: { page: 2 }, watermark }),
    { items: [movie(1100)], hasMore: false, years: ['2024'] });
  assert.deepEqual(store.page({ items: [], values: { page: 2 }, watermark }),
    { items: [movie(1100)], hasMore: false, years: ['2024'] });
  const refreshed = store.page({ items: legacy, values: {} });
  assert.deepEqual(refreshed.years, ['2025', '2024']);
  assert.equal(refreshed.items[0].id, 'tmdb:movie:999');
  assert.equal(refreshed.items[1].title, '更新后的片名');
  assert.equal(refreshed.items.some(item => item.id === 'tmdb:movie:1001'), false);
  assert.deepEqual(store.status(), { total: 102, checked: 102, eligible: 101, updatedAt: now });
});
