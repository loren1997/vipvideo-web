import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createQuarkCatalog } from '../lib/quark-catalog.mjs';

const NOW = Date.UTC(2026, 11, 4);
const defaults = { category: 'movie', sort: 'latest-hot' };
const film = (id, date) => ({ id, type: 'movie', title: `豆瓣片目 ${id}`, year: date.slice(0, 4), pubdate: [date],
  genres: ['剧情'], is_released: true, rating: { count: 100, max: 10, value: 7 } });
const netflixItem = (id, year, releaseDate, catalogPopularity) => ({ id: `tmdb:movie:${id}`, title: `奈飞片目 ${id}`, type: 'movie', category: 'movie',
  year, releaseDate, catalogPopularity, countries: ['美国'], genres: ['剧情'], releaseStatus: 'released' });

test('implicit Quark order groups by release year before popularity and keeps its own snapshot revisions', async t => {
  const douban = [film('1', '2024-12-31'), film('2', '2026-03-01'), film('3', '2026-10-01'), film('4', '')];
  const tmdb = [netflixItem(51, '2026', '2026-10-01', 9.8), netflixItem(52, '2026', '2026-11-01', 9.8), netflixItem(53, '', '2025-12-31', 10)];
  const values = new Map();
  const store = { meta: key => values.get(key), setMeta: (key, value) => values.set(key, value) };
  const netflix = { browse({ sort }, { whole } = {}) {
    assert.equal(whole, true);
    assert.ok(['release-score', 'release'].includes(sort));
    return { items: sort === 'release-score' ? tmdb : tmdb.map(({ catalogPopularity, ...item }) => item), updatedAt: NOW };
  } };
  let requests = 0;
  const request = async address => {
    requests++;
    return Object.assign(Readable.from([JSON.stringify({ items: douban, total: douban.length })]), { statusCode: 200, finalUrl: address, headers: {} });
  };
  const original = createQuarkCatalog({ store, request, netflix, now: () => NOW });
  t.after(() => original.stop());
  const cutoff = performance.now() + 2000;
  let page;
  do {
    page = await original.browseCombined(defaults);
    if (page.indexing) await delay(10);
  } while (page.indexing && performance.now() < cutoff);

  const expected = ['tmdb:movie:52', 'tmdb:movie:51', '2', '3', 'tmdb:movie:53', '1', '4'];
  assert.deepEqual(page.items.map(item => item.id), expected);
  assert.match(page.sortLabel, /同年按热度排序/);
  const latest = await original.browseCombined({ ...defaults, sort: 'release' });
  assert.deepEqual(latest.items.map(item => item.id), ['tmdb:movie:52', '3', 'tmdb:movie:51', '2', 'tmdb:movie:53', '1', '4']);
  await assert.rejects(original.browseCombined({ ...defaults, catalogRevision: latest.catalogRevision }), { status: 409 });
  const restarted = createQuarkCatalog({ store, request, netflix, now: () => NOW });
  t.after(() => restarted.stop());
  assert.deepEqual((await restarted.browseCombined(defaults)).items.map(item => item.id), expected);
  assert.equal(requests, 1);
});
