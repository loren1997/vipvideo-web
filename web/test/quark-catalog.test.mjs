import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQuarkCatalog } from '../lib/quark-catalog.mjs';
import { catalogSeason, MOTION_COMIC_SEEDS } from '../lib/catalog-filters.mjs';
import { createStore } from '../lib/store.mjs';
import { createRequest } from '../lib/network.mjs';

const ORIGIN = 'https://m.douban.com';
const CACHE_KEY = 'quark-library-douban-v1';
const HOUR = 3600000;
const movieGenres = ['动作', '喜剧', '爱情', '科幻', '犯罪', '冒险', '恐怖', '动画', '战争', '悬疑', '灾难', '青春'];
const quarkCountries = ['中国', '美国', '日本', '韩国', '泰国', '印度', '英国', '法国', '德国', '加拿大', '西班牙', '意大利', '澳大利亚', '其他'];
function memoryStore() {
  const values = new Map();
  return { values, meta: key => values.get(key), setMeta: (key, value) => values.set(key, value) };
}
function response(value, statusCode = 200, finalUrl) {
  return Object.assign(Readable.from([Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))]), { statusCode, finalUrl, headers: {} });
}
function film(overrides = {}) {
  return { id: '123456', title: '海风来信', type: 'movie', year: '2025', card_subtitle: '2025 / 中国大陆 / 剧情 喜剧 / 导演 / 演员',
    pic: { normal: 'https://img1.doubanio.com/view/photo/s_ratio_poster/public/p123456.jpg' }, rating: { count: 320, max: 10, value: 8.2 }, is_released: true, comment: '海边的故事。', ...overrides };
}
function fixture(handler, options = {}) {
  const store = options.store || memoryStore(), calls = [];
  const catalog = createQuarkCatalog({ store, ...options, request: async (value, settings) => {
    const url = new URL(value);
    if (!options.comicIndex && url.searchParams.get('count') === '100' && url.searchParams.get('tags') === '漫剧') return response({ items: [], total: 0 }, 200, url.href);
    if (!options.comicDiscovery && /^动画,(?:\d{4}|短剧|红果短剧)$/u.test(url.searchParams.get('tags') || '') && url.searchParams.get('count') === '100') return response({ items: [], total: 0 }, 200, url.href);
    if (!options.comicDiscovery && MOTION_COMIC_SEEDS.some(([, id]) => url.pathname.endsWith(`/tv/${id}`))) return response({}, 404, url.href);
    calls.push({ url, settings });
    return handler ? handler(url, settings, calls.length) : response({ items: [film()], total: 1 }, 200, url.href);
  } });
  return { catalog, store, calls };
}

test('official public catalog supplies posters, scores and metadata without source configuration or credentials', async t => {
  const { catalog, calls, store } = fixture();
  t.after(() => catalog.stop());
  const result = await catalog.browse();
  assert.equal(result.items.length, 1);
  const item = result.items[0];
  assert.equal(item.source, 'quark-library');
  assert.equal(item.id, '123456');
  assert.equal(item.key, 'quark-library:123456');
  assert.equal(item.title, '海风来信');
  assert.equal(item.year, '2025');
  assert.equal(item.type, 'movie');
  assert.equal(item.category, 'movie');
  assert.equal(item.douban.score, 8.2);
  assert.equal(item.douban.votes, 320);
  assert.equal(item.douban.url, 'https://movie.douban.com/subject/123456/');
  assert.equal(item.douban.attribution, '豆瓣公开列表');
  assert.deepEqual(item.genres, ['剧情', '喜剧']);
  assert.deepEqual(item.lines, [{ name: '夸克网盘', episodes: [{ name: '正片' }] }]);
  assert.equal(item.releaseDate, '');
  assert.deepEqual(result.errors, []);
  assert.equal(result.stale, false);
  assert.equal(result.hasMore, false);
  assert.deepEqual(result.facets.genres, movieGenres);
  assert.deepEqual(result.facets.years, ['2025']);
  assert.deepEqual(result.facets.countries, quarkCountries);
  assert.equal(calls[0].url.origin, ORIGIN);
  assert.equal(calls[0].url.pathname, '/rexxar/api/v2/movie/recommend');
  assert.equal(calls[0].url.searchParams.get('sort'), 'U');
  assert.equal(calls[0].settings.followRedirects, false);
  assert.equal(calls[0].settings.timeout, 8000);
  assert.equal(calls[0].settings.headers.cookie, undefined);
  assert.equal(store.values.has('config'), false);
});

test('the production catalog warmer shares requests, refreshes its first pages and stops its timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let at = Date.UTC(2026, 11, 4);
  const { catalog, calls } = fixture(url => {
    const start = Number(url.searchParams.get('start'));
    const items = url.pathname.endsWith('/movie/recommend') ? Array.from({ length: 20 }, (_, index) => film({ id: String(100 + start + index) })) : [];
    return response({ items, total: items.length ? 60 : 0 }, 200, url.href);
  }, { now: () => at });
  t.after(() => catalog.stop());
  const options = { category: 'movie', sort: 'release-score', subtitles: 'all' };
  const warming = catalog.start();
  assert.equal(catalog.start(), warming);
  assert.equal((await catalog.browseCombined(options)).items.length, 20);
  await warming;
  const movieReads = () => calls.filter(({ url }) => url.pathname.endsWith('/movie/recommend')).map(({ url }) => url.searchParams);
  const movies = () => movieReads().filter(query => query.get('sort') === 'U' && !query.get('tags')).map(query => query.get('start'));
  assert.deepEqual(movies(), ['0', '20', '40']);
  const tags = new Set(calls.filter(({ url }) => url.searchParams.get('count') === '20').map(({ url }) => url.searchParams.get('tags')));
  for (const tag of ['', '电视剧', '动画', '漫剧', '综艺']) assert.ok(tags.has(tag));
  assert.deepEqual(movieReads().filter(query => query.get('sort') === 'S').map(query => query.get('start')), ['0', '20']);
  assert.deepEqual(movieReads().filter(query => query.get('tags') === '青春').map(query => query.get('start')), ['0', '20']);
  const countries = movieReads().filter(query => query.get('sort') === 'U' && query.get('tags') && query.get('tags') !== '青春');
  assert.equal(new Set(countries.map(query => query.get('tags'))).size, 2);
  assert.deepEqual(countries.map(query => query.get('start')), ['0', '0']);
  assert.equal((await catalog.browseCombined({ ...options, page: 2 })).items.length, 20);
  assert.deepEqual(movies(), ['0', '20', '40']);
  at += HOUR / 2;
  t.mock.timers.tick(HOUR / 2);
  await catalog.start();
  assert.deepEqual(movies(), ['0', '20', '40', '0', '20', '40']);
  await catalog.stop();
  const stopped = calls.length;
  t.mock.timers.tick(HOUR / 2);
  assert.equal(calls.length, stopped);
});

test('year and genre are sent to Douban and checked again when upstream ignores one filter', async t => {
  const { catalog, calls } = fixture(url => response({ total: 65, items: [film(), film({ id: '999998', year: '2024' }), film({ id: '999999', card_subtitle: '2025 / 美国 / 恐怖 / 导演' })] }, 200, url.href));
  t.after(() => catalog.stop());
  const result = await catalog.browse({ genre: '喜剧', year: '2025', page: 2, sort: 'score' });
  assert.deepEqual(result.items.map(item => item.id), ['123456']);
  assert.equal(calls[0].url.searchParams.get('tags'), '喜剧,2025');
  assert.equal(calls[0].url.searchParams.get('start'), '20');
  assert.equal(calls[0].url.searchParams.get('count'), '20');
  assert.equal(calls[0].url.searchParams.get('sort'), 'S');
  assert.equal(result.hasMore, true);
});

test('facets follow released upstream pages, normalized co-productions and the cache refresh', async t => {
  let at = Date.UTC(2026, 10, 24), firstYear = '2025';
  const { catalog } = fixture(url => response({ total: 21, items: url.searchParams.get('start') === '20'
    ? [film({ id: '2', year: '1990', countries: ['US', '法国'] })]
    : [film({ year: undefined, card_subtitle: firstYear + ' / 中国大陆 / 喜剧' }), film({ id: '3', year: '2027', countries: ['日本'], is_released: false })] }, 200, url.href), { now: () => at });
  t.after(() => catalog.stop());
  assert.deepEqual((await catalog.browse()).facets.years, ['2025']);
  const second = await catalog.browse({ page: 2 });
  assert.deepEqual(second.facets.years, ['2025', '1990']);
  assert.deepEqual(second.facets.countries, quarkCountries);
  assert.deepEqual((await catalog.browse({ page: 2, country: '美国' })).items.map(i => i.id), ['2']);
  at += HOUR + 1; firstYear = '2024';
  assert.deepEqual((await catalog.browse()).facets.years, ['2024']);
});

test('Netflix routes supported-market pages, posters and namespaced details to the availability catalog', async t => {
  const id = 'tmdb:movie:11', item = { id, title: '跨地区影片', availabilityRegions: ['JP', 'US'] };
  const reads = [], poster = 'https://image.tmdb.org/t/p/w342/example.jpg';
  const netflix = {
    async browse(options) { reads.push(options); return { items: [item], hasMore: true, coverageRegions: ['JP', 'US'] }; },
    poster(value) { assert.equal(value, id); return poster; },
    item(value) { assert.equal(value, id); return item; },
    async detail(value) { assert.equal(value, id); return item; },
  };
  const { catalog, calls } = fixture(undefined, { netflix });
  t.after(() => catalog.stop());
  const result = await catalog.browse({ platform: 'netflix', genre: '儿童', country: 'JP', page: 26 });
  assert.deepEqual(result.items, [item]);
  assert.deepEqual(result.coverageRegions, ['JP', 'US']);
  assert.equal(result.hasMore, true);
  assert.deepEqual(reads, [{ category: 'movie', genre: '', year: '', country: '日本', platform: 'netflix', sort: 'release', page: 26, language: 'all' }]);
  assert.equal(catalog.poster(id), poster);
  assert.deepEqual(catalog.cachedTitle(id), item);
  assert.deepEqual(await catalog.detail(id), item);
  await assert.rejects(catalog.detail('tmdb:movie:../11'), { status: 400 });
  await assert.rejects(catalog.browse({ page: 26 }), { status: 400 });
  assert.equal(calls.length, 0);
});

test('Quark country buckets share grouped Douban reads and keep credited co-productions in every matching bucket', async t => {
  const rows = [film({ id: '1', countries: ['CN'] }), film({ id: '2', countries: ['HK'] }), film({ id: '3', countries: ['台湾'] }),
    film({ id: '4', countries: ['MO'] }), film({ id: '5', countries: ['FR'], production_countries: [{ iso_3166_1: 'NZ' }] }),
    film({ id: '6', countries: ['SE'] }), film({ id: '7', countries: ['ZZ'], card_subtitle: '2025 / 未知 / 剧情' })];
  const { catalog, calls } = fixture(url => response({ items: rows, total: rows.length }, 200, url.href));
  t.after(() => catalog.stop());
  const ids = result => result.items.map(item => item.id).sort();
  const all = await catalog.browse({ sort: 'release-score' });
  assert.deepEqual(all.facets.countries, quarkCountries);
  assert.deepEqual(ids(all), ['1', '2', '3', '4', '5', '6', '7']);
  for (const alias of ['中国', 'CN', '香港', 'Taiwan', '澳门']) {
    const china = await catalog.browse({ country: alias, sort: 'release-score' });
    assert.equal(china.country, '中国');
    assert.deepEqual(ids(china), ['1', '2', '3', '4']);
    assert.deepEqual(china.items.find(item => item.id === '2').countries, ['中国香港']);
  }
  for (const alias of ['其他', '其它', 'Sweden']) {
    const other = await catalog.browse({ country: alias, sort: 'release-score' });
    assert.equal(other.country, '其他');
    assert.deepEqual(ids(other), ['5', '6']);
    assert.deepEqual(other.items.find(item => item.id === '5').countries, ['法国', '新西兰']);
  }
  assert.equal(calls.length, 1, 'grouped filters reuse the unfiltered candidate page');
  assert.equal(calls[0].url.searchParams.get('tags'), '');
  const france = await catalog.browse({ country: 'France', sort: 'release-score' });
  assert.deepEqual(ids(france), ['5']);
  assert.equal(france.country, '法国');
  assert.equal(calls.filter(({ url }) => url.pathname.endsWith('/recommend')).at(-1).url.searchParams.get('tags'), '法国');
});

test('Combined Quark country buckets filter both sources and reuse cached chronological lists', async t => {
  const hk = film({ id: '1', countries: ['HK'], pubdate: ['2025-01-01'] });
  const jp = film({ id: '2', countries: ['JP'], pubdate: ['2025-03-01'] });
  const other = film({ id: '3', countries: ['BR'], pubdate: ['2025-05-01'] });
  const movie = (id, countries) => ({ id: `tmdb:movie:${id}`, category: 'movie', type: 'movie', title: '奈飞电影', year: '2025',
    genres: ['剧情'], countries, releaseDate: '2025-02-01', releaseStatus: 'released', netflix: true });
  const rows = [movie(4, ['中国台湾', '新西兰']), movie(5, ['美国']), movie(6, [])];
  const { catalog, calls } = fixture(url => response({ items: [hk, jp, other], total: 3 }, 200, url.href), {
    netflix: { browse: () => ({ items: rows, hasMore: false }), item: id => rows.find(item => item.id === id) },
  });
  t.after(() => catalog.stop());
  const ids = result => result.items.map(item => item.id).sort();
  const mixed = await catalog.browseCombined({ country: 'HK', sort: 'release-score' });
  assert.equal(mixed.country, '中国');
  assert.deepEqual(ids(mixed), ['1', 'tmdb:movie:4']);
  assert.deepEqual(mixed.facets.countries, quarkCountries);
  const coverage = new Map(['1', '2', '3', ...rows.map(item => item.id)].map(id => [id, 'zh']));
  const legacy = await catalog.browseCombined({ country: '其他', sort: 'release', subtitles: 'zh' }, coverage);
  assert.deepEqual(ids(legacy), ['3', 'tmdb:movie:4']);
  assert.deepEqual(legacy.facets.countries, quarkCountries);

  let chronological = await catalog.browseCombined({ country: '中国', sort: 'release' });
  for (let attempt = 0; chronological.indexing && attempt < 100; attempt++) {
    assert.deepEqual(chronological.facets.countries, quarkCountries);
    await new Promise(resolve => setImmediate(resolve));
    chronological = await catalog.browseCombined({ country: '中国', sort: 'release' });
  }
  assert.deepEqual(chronological.items.map(item => item.id), ['tmdb:movie:4', '1']);
  assert.deepEqual(ids(await catalog.browseCombined({ country: '其他', sort: 'release' })), ['3', 'tmdb:movie:4']);
  assert.equal(calls.length, 1, 'chronological country groups reuse the same unfiltered index');
});

test('audio language uses verified detail rather than translated titles, country or candidate tags', async t => {
  const rows = [
    film({ id: '1', title: '汉语片名', countries: ['CN'] }),
    film({ id: '2', title: 'Cantonese film', countries: ['FR'] }),
    film({ id: '3', title: 'Mixed languages' }),
    film({ id: '4', title: '语言未知' }),
  ];
  const labels = { 1: ['英语'], 2: ['粤语'], 3: ['汉语普通话', '日语'] };
  const { catalog, calls, store } = fixture(url => {
    if (url.pathname.endsWith('/recommend')) return response({ items: rows, total: rows.length }, 200, url.href);
    const id = url.pathname.split('/').at(-1);
    return response({ ...rows.find(row => row.id === id), languages: labels[id] }, 200, url.href);
  });
  t.after(() => catalog.stop());
  const chinese = await catalog.browse({ language: 'zh' });
  assert.deepEqual(chinese.items.map(row => row.id).sort(), ['2', '3']);
  assert.deepEqual(chinese.facets.languages, ['en', 'ja', 'zh']);
  assert.equal(calls[0].url.searchParams.get('tags'), '华语');
  assert.equal(calls.length, 5);
  assert.deepEqual((await catalog.browse({ language: 'cn' })).items, chinese.items);
  assert.equal(calls.length, 5);
  const english = await catalog.browse({ language: 'en' });
  assert.deepEqual(english.items.map(row => row.id), ['1']);
  assert.equal(calls.length, 6);
  assert.equal((await catalog.browse()).items.length, 4);
  await assert.rejects(catalog.browse({ language: 'https://invalid.example/' }), { status: 400 });

  const restored = fixture(undefined, { store });
  t.after(() => restored.catalog.stop());
  assert.deepEqual((await restored.catalog.browse({ language: 'zh' })).items.map(row => row.id).sort(), ['2', '3']);
  assert.equal(restored.calls.length, 0);
});

test('combined catalogue includes Netflix and filters only on confirmed subtitle evidence', async t => {
  const recent = film({ id: '1', title: '海外片', languages: ['英语'], rating: { count: 200, value: 8.5 } });
  const unknown = film({ id: '2', title: '字幕未核实', languages: ['国语'] });
  const older = film({ id: '3', title: '已核实的旧影片', year: '2002', languages: ['日语'] });
  const netflixId = 'tmdb:movie:700';
  const netflixItem = { id: netflixId, title: '奈飞影片', category: 'movie', type: 'movie', countries: ['美国'], genres: ['剧情'], year: '2025',
    releaseDate: '2025-07-01', releaseStatus: 'released', language: 'en', netflix: true, tmdb: { id: 700, score: 9.9 } };
  const netflixCalls = [];
  const { catalog, calls } = fixture(url => url.pathname.endsWith('/recommend')
    ? response({ items: [recent, unknown], total: 2 }, 200, url.href) : response(older, 200, url.href), {
    netflix: { item: id => id === netflixId ? netflixItem : undefined, browse(values) { netflixCalls.push(values); return { items: [netflixItem], hasMore: false }; } },
  });
  t.after(() => catalog.stop());
  const evidence = new Map([['1', 'zh'], ['3', 'zh'], [netflixId, 'foreign']]);
  const combined = await catalog.browseCombined({ sort: 'score' }, evidence);
  assert.deepEqual(combined.items.map(item => [item.id, item.subtitleStatus, !!item.netflix]), [['1', 'zh', false], ['2', 'unknown', false], [netflixId, 'foreign', true]]);
  assert.equal(netflixCalls[0].sort, 'release');
  assert.ok(!calls[0].url.searchParams.get('tags').includes('华语'));
  assert.deepEqual((await catalog.browseCombined({ subtitles: 'zh' }, evidence)).items.map(item => item.id).sort(), ['1', '3']);
  assert.deepEqual((await catalog.browseCombined({ subtitles: 'foreign' }, evidence)).items.map(item => item.id), [netflixId]);
  assert.equal(netflixCalls.length, 1, 'matching subtitle groups use known title IDs directly');
  assert.equal((await catalog.browseCombined({ subtitles: 'zh' })).items.length, 0);
  await assert.rejects(catalog.browseCombined({ subtitles: 'en' }, evidence), { status: 400 });
});

test('combined catalogue keeps a Netflix cursor through first sync and replays from a new snapshot', async t => {
  let updatedAt;
  const pages = [];
  const { catalog } = fixture(url => response({ items: [], total: 100 }, 200, url.href), {
    netflix: { browse({ page }) {
      pages.push(page);
      return updatedAt ? { items: [{ id: `tmdb:movie:${page}`, category: 'movie', releaseStatus: 'released', netflix: true }], updatedAt, hasMore: true } : { items: [], syncing: true };
    } },
  });
  t.after(() => catalog.stop());
  const initial = await catalog.browseCombined({ page: 1, netflixPage: '1', netflixRevision: '' });
  assert.equal(initial.netflixPage, 1);
  updatedAt = 100;
  const synced = await catalog.browseCombined({ page: 2, netflixPage: initial.netflixPage, netflixRevision: initial.netflixRevision });
  assert.equal(synced.items[0].id, 'tmdb:movie:1');
  assert.equal(synced.netflixPage, 2);
  updatedAt = 101;
  const refreshed = await catalog.browseCombined({ page: 3, netflixPage: synced.netflixPage, netflixRevision: synced.netflixRevision });
  assert.equal(refreshed.items[0].id, 'tmdb:movie:1');
  assert.deepEqual(pages, [1, 1, 2, 1]);
});

test('unfinished language checks keep confirmed cards and pagination on new and cached pages', async t => {
  let at = Date.now(), working = false;
  const rows = [film({ id: '1', languages: ['国语'] }), film({ id: '2' })];
  const handler = url => url.pathname.endsWith('/recommend')
    ? response({ items: url.searchParams.get('start') === '0' ? rows : [film({ id: '3' })], total: 60 }, 200, url.href)
    : working ? response(film({ id: '2', languages: ['粤语'] }), 200, url.href) : response({}, 403, url.href);
  const { catalog, calls, store } = fixture(handler, { now: () => at });
  t.after(() => catalog.stop());
  const first = await catalog.browse({ language: 'zh' });
  assert.deepEqual(first.items.map(row => row.id), ['1']);
  assert.equal(first.unavailable, undefined);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.errors, ['部分片目暂未核实原声语言，已暂时隐藏']);
  assert.deepEqual(await catalog.browse({ language: 'zh' }), first);
  assert.equal(calls.length, 2);
  const emptyPage = await catalog.browse({ language: 'zh', page: 2 });
  assert.deepEqual(emptyPage.items, []);
  assert.equal(emptyPage.unavailable, undefined);
  assert.equal(emptyPage.hasMore, true);

  const saved = JSON.parse(store.meta(CACHE_KEY));
  const oldPage = saved.pages[0][1];
  delete oldPage.languageIncomplete;
  oldPage.unavailable = true;
  oldPage.errors = ['部分片目暂未核实原声语言，可稍后重试'];
  store.setMeta(CACHE_KEY, JSON.stringify(saved));
  const restored = fixture(handler, { store, now: () => at });
  t.after(() => restored.catalog.stop());
  assert.deepEqual(await restored.catalog.browse({ language: 'zh' }), first);
  assert.equal(restored.calls.length, 0);
  at += 15001; working = true;
  const fresh = await restored.catalog.browse({ language: 'zh' });
  assert.deepEqual(fresh.items.map(row => row.id).sort(), ['1', '2']);
  assert.equal(fresh.unavailable, undefined);
  assert.equal(fresh.hasMore, true);
  assert.deepEqual(fresh.errors, []);
});

test('an upgrade keeps regular catalog pages and ignores old tag-only Netflix pages', async t => {
  const { catalog, store } = fixture();
  t.after(() => catalog.stop());
  await catalog.browse();
  const saved = JSON.parse(store.values.get(CACHE_KEY));
  const [oldKey, entry] = saved.pages[0];
  saved.pages.push([JSON.stringify({ ...JSON.parse(oldKey), platform: 'netflix' }), entry]);
  for (const version of [5, 6, 7, 12]) {
    store.setMeta(CACHE_KEY, JSON.stringify({ ...saved, version }));
    const restored = fixture(undefined, { store });
    t.after(() => restored.catalog.stop());
    assert.equal((await restored.catalog.browse()).items.length, 1);
    const unconfigured = await restored.catalog.browse({ platform: 'netflix' });
    assert.equal(unconfigured.unconfigured, true);
    assert.deepEqual(unconfigured.items, []);
    assert.equal(restored.calls.length, 0);
  }
});

test('Quark orders ratings, actual premieres and recent popularity independently', async t => {
  const entries = [film({ id: '1', year: '2026', pubdate: ['2026-02-01'], rating: { value: 8.7, count: 100 } }),
    film({ id: '4', year: '2026', pubdate: ['2027-01-01(重映)'], rating: { value: 0, count: 0 } }),
    film({ id: '3', year: '2026', pubdate: ['2026-06-01'], rating: { value: 8.2, count: 200 } }),
    film({ id: '2', year: '2025', pubdate: ['2025-12-01'], rating: { value: 9.3, count: 23 } })];
  const { catalog, calls, store } = fixture(url => response({ items: entries, total: entries.length }, 200, url.href));
  t.after(() => catalog.stop());
  assert.deepEqual((await catalog.browse({ sort: 'release' })).items.map(item => item.id), ['3', '1', '4', '2']);
  assert.deepEqual((await catalog.browse({ sort: 'score' })).items.map(item => item.id), ['2', '1', '3', '4']);
  const popular = await catalog.browse({ sort: 'release-score' });
  assert.deepEqual(popular.items.map(item => item.id), ['1', '4', '3', '2']);
  assert.equal(popular.items[1].douban.score, null);
  assert.match(popular.sortLabel, /近期热度排序/);
  assert.deepEqual(calls.map(({ url }) => url.searchParams.get('sort')), ['U', 'S', 'U']);
  const restarted = fixture(() => assert.fail('persisted heat should be reused'), { store });
  t.after(() => restarted.catalog.stop());
  assert.deepEqual((await restarted.catalog.browse({ sort: 'release-score' })).items, popular.items);
});

test('default catalog excludes announced future titles but keeps genuinely released unrated films', async t => {
  const time = Date.UTC(2026, 11, 4), unrated = { count: 0, value: 0 };
  const entries = [film(), film({ id: '2', is_released: false, rating: { value: 8.9, count: 100 } }),
    film({ id: '3', year: '2027' }), film({ id: '4', pubdate: ['2026-12-20'] }),
    film({ id: '5', rating: unrated }), film({ id: '6', is_released: undefined, rating: unrated, playable_date: '2026-10-13 00:00:00' }),
    film({ id: '7', is_released: undefined, rating: unrated, pubdate: ['2026-10-12(中国大陆)'] }),
    film({ id: '8', is_released: true, year: '1994', pubdate: ['2026-12-30(重映)'] }),
    film({ id: '9', year: '2027', pubdate: ['2027-01-05(中国大陆)', '2025-11-01(日本)'] })];
  const { catalog, calls } = fixture(url => response({ items: entries, total: entries.length }, 200, url.href), { now: () => time });
  t.after(() => catalog.stop());
  const { items, facets } = await catalog.browse();
  assert.deepEqual(new Set(items.map(item => item.id)), new Set(['123456', '5', '6', '7', '8', '9']));
  assert.ok(items.filter(item => ['5', '6', '7'].includes(item.id)).every(item => item.douban.score === null && item.releaseStatus === 'released'));
  assert.equal(items.find(item => item.id === '6').releaseDate, '');
  assert.equal(items.find(item => item.id === '8').year, '1994');
  assert.equal(items.find(item => item.id === '9').year, '2025');
  assert.equal(items.find(item => item.id === '9').releaseDate, '2025-11-01');
  assert.deepEqual(facets.years, ['2025', '1994']);
  assert.equal(calls.length, 1);
});

test('real recommendation fields preserve rated titles and never treat a user comment as a synopsis', async t => {
  const { catalog, calls } = fixture(url => response({ items: [film({ is_released: undefined, intro: undefined, comment: { comment: '这是用户短评，不是剧情简介。' } })], total: 1 }, 200, url.href));
  t.after(() => catalog.stop());
  const item = (await catalog.browse()).items[0];
  assert.equal(calls[0].url.searchParams.get('sort'), 'U');
  assert.equal(calls.length, 1);
  assert.equal(item.releaseStatus, 'screened');
  assert.equal(item.descriptionLanguage, 'unavailable');
  assert.match(item.description, /暂无中文剧情简介.*2025年电影.*剧情/);
  assert.ok(!item.description.includes('用户短评'));
});

test('an unrated candidate with unknown release status is checked from canonical detail instead of being dropped for score zero', async t => {
  const { catalog, calls } = fixture(url => url.pathname.endsWith('/recommend') ? response({ items: [film({ is_released: undefined, rating: { value: 0, count: 0 } })], total: 1 }, 200, url.href)
    : response(film({ is_released: true, rating: { value: 0, count: 0 }, intro: '这是一个关于故乡的温暖故事。' }), 200, url.href));
  t.after(() => catalog.stop());
  const result = await catalog.browse();
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].douban.score, null);
  assert.equal(result.items[0].releaseStatus, 'released');
  assert.equal(result.items[0].descriptionLanguage, 'zh');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.pathname, '/rexxar/api/v2/movie/123456');
  assert.deepEqual(result.errors, []);
});

test('release verification checks at most four candidates and reports remaining unknown titles instead of displaying announced ones', async t => {
  const unknown = Array.from({ length: 8 }, (_, i) => film({ id: String(i + 1), is_released: undefined, rating: { count: 0, value: 0 } }));
  const { catalog, calls } = fixture(url => url.pathname.endsWith('/recommend') ? response({ items: [film(), ...unknown], total: 50 }, 200, url.href)
    : response(film({ id: url.pathname.split('/').at(-1), is_released: false, rating: { count: 0, value: 0 } }), 200, url.href));
  t.after(() => catalog.stop());
  const result = await catalog.browse();
  assert.deepEqual(result.items.map(item => item.id), ['123456']);
  assert.equal(calls.length, 5);
  assert.equal(result.hasMore, true);
  assert.ok(result.errors.some(value => value.includes('未核实上映状态')));
});

test('the extra release check has one two-second budget and never discards already loaded valid films on timeout', async t => {
  const signals = [];
  const { catalog, calls } = fixture((url, options) => {
    if (url.pathname.endsWith('/recommend')) return response({ items: [film(), ...Array.from({ length: 8 }, (_, i) => film({ id: String(i + 1), is_released: undefined, rating: { count: 0, value: 0 } }))], total: 50 }, 200, url.href);
    signals.push(options.signal);
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
  });
  t.after(() => catalog.stop());
  const started = Date.now(), result = await catalog.browse();
  assert.ok(Date.now() - started < 5000);
  assert.deepEqual(result.items.map(item => item.id), ['123456']);
  assert.ok(signals.length <= 2 && signals.length > 0);
  assert.ok(signals.every(signal => signal.aborted));
  assert.ok(calls.length <= 5);
  assert.ok(result.errors.some(value => value.includes('未核实上映状态')));
});

test('Chinese canonical aliases and descriptions take precedence while foreign synopsis stays explicitly separate', async t => {
  const english = 'A lonely sailor returns home and searches for his family.';
  const { catalog } = fixture(url => response(film({ title: 'Sea Breeze', aka: ['海风来信', '海边来信'], original_title: 'Sea Breeze', intro: english }), 200, url.href));
  t.after(() => catalog.stop());
  const item = await catalog.detail('123456');
  assert.equal(item.title, '海风来信');
  assert.ok(item.aliases.includes('Sea Breeze'));
  assert.equal(item.descriptionLanguage, 'unavailable');
  assert.equal(item.originalDescription, english);
  assert.match(item.description, /^豆瓣暂无中文剧情简介/);
  assert.ok(!item.description.includes('lonely sailor'));
  const chinese = fixture(url => response(film({ intro: '一家人在海边寻找生活的希望。' }), 200, url.href));
  t.after(() => chinese.catalog.stop());
  assert.equal((await chinese.catalog.detail('123456')).descriptionLanguage, 'zh');
  assert.equal((await chinese.catalog.detail('123456')).originalDescription, undefined);
  const japanese = fixture(url => response(film({ intro: '海辺の町で家族を探している少年は新しい生活を始める。' }), 200, url.href));
  t.after(() => japanese.catalog.stop());
  assert.equal((await japanese.catalog.detail('123456')).descriptionLanguage, 'unavailable');
});

test('old popularity-sort caches are refreshed without touching account or viewing data', async t => {
  const store = memoryStore(), old = fixture(undefined, { store });
  t.after(() => old.catalog.stop());
  await old.catalog.browse({ sort: 'release-score' });
  const saved = JSON.parse(store.values.get(CACHE_KEY)); saved.version = 12;
  store.values.set(CACHE_KEY, JSON.stringify(saved));
  store.values.set('quark-settings-v1', 'private-account-marker');
  store.values.set('history-marker', 'viewing-data-marker');
  const fresh = fixture(url => response({ items: [film({ id: '2', title: '新目录影片' })], total: 1 }, 200, url.href), { store });
  t.after(() => fresh.catalog.stop());
  assert.deepEqual((await fresh.catalog.browse({ sort: 'release-score' })).items.map(item => item.title), ['新目录影片']);
  assert.equal(fresh.calls.length, 1);
  assert.equal(store.values.get('quark-settings-v1'), 'private-account-marker');
  assert.equal(store.values.get('history-marker'), 'viewing-data-marker');
});

test('poster lookup stays synchronous and permits only trusted registered image hosts without extra catalog calls', async t => {
  const { catalog, calls } = fixture(url => response({ items: ['img1', 'img2', 'img3', 'img5', 'img9'].map((host, i) => film({ id: String(i + 1), pic: { large: `https://${host}.doubanio.com/view/photo/public/p1.jpg` } })), total: 5 }, 200, url.href));
  t.after(() => catalog.stop());
  assert.equal(catalog.poster('1'), undefined);
  await catalog.browse();
  for (let i = 1; i <= 5; i++) assert.match(catalog.poster(String(i)), /^https:\/\/img[12359]\.doubanio\.com\//);
  assert.equal(catalog.poster('../1'), undefined);
  assert.equal(catalog.poster('https://attacker.test/'), undefined);
  assert.equal(calls.length, 1);
  await catalog.stop();
  assert.equal(catalog.poster('1'), undefined);
});

test('series poster alternatives survive restart and refresh only from the registered subject', async t => {
  const id = '36689621', show = { id, type: 'tv', title: '今天是太阳雨', genres: ['剧情', '爱情'] };
  const large = 'https://img3.doubanio.com/view/photo/m_ratio_poster/public/p2935903589.jpg';
  const small = large.replace('/m_ratio_poster/', '/s_ratio_poster/');
  const refreshed = large.replace('p2935903589', 'p2935903590');
  const before = fixture(url => response({ items: [film({ ...show, pic: { large, normal: small }, cover: 'https://untrusted.example/poster.jpg' })], total: 1 }, 200, url.href));
  await before.catalog.browse({ category: 'tv' });
  await before.catalog.stop();
  const after = fixture(url => {
    assert.equal(url.pathname, `/rexxar/api/v2/tv/${id}`);
    return response(film({ ...show, pic: { large: after.calls.length === 1 ? large : refreshed } }), 200, url.href);
  }, { store: before.store });
  t.after(() => after.catalog.stop());
  assert.deepEqual(after.catalog.posterCandidates(id), [large, small]);
  assert.equal(after.calls.length, 0);
  assert.equal((await after.catalog.detail(id)).poster, large);
  assert.equal((await after.catalog.detail(id)).poster, large);
  assert.equal(after.calls.length, 1);
  assert.deepEqual(await after.catalog.refreshPoster(id), { id, posters: [refreshed, large, small] });
  assert.equal(after.calls.length, 2);
  assert.equal(after.catalog.poster(id), refreshed);
});

test('a retained directory page supplies a trusted poster and detail when the upstream detail is rate limited', async t => {
  const id = '36915988', title = '饥饿游戏：收获日出';
  const { catalog, calls, store } = fixture(url => {
    if (url.pathname.endsWith(`/movie/${id}`)) return response({ msg: 'subject_ip_rate_limit', code: 1309 }, 400, url.href);
    const start = Number(url.searchParams.get('start'));
    return response({ items: Array.from({ length: 20 }, (_, index) => film({ id: String(start + index + 1),
      ...(start === 0 && index === 0 ? { id, title } : {}),
      pic: { large: 'https://attacker.test/wrong.jpg', normal: 'https://img3.doubanio.com/view/photo/public/p1.jpg' } })), total: 400 }, 200, url.href);
  });
  t.after(() => catalog.stop());
  for (let page = 1; page <= 16; page++) await catalog.browse({ page });
  assert.ok(!JSON.parse(store.meta(CACHE_KEY)).subjects.some(([known]) => known === id));
  assert.equal(catalog.poster(id), 'https://img3.doubanio.com/view/photo/public/p1.jpg');
  const first = await catalog.browse({ page: 1 });
  assert.equal(calls.length, 16);
  const card = first.items.find(item => item.id === id);
  const fallback = { ...card, stale: true, errors: ['豆瓣详情暂不可读取，已显示缓存的片目信息。'] };
  assert.deepEqual(await catalog.detail(id), fallback);
  assert.deepEqual(await catalog.detail(id), fallback);
  assert.equal(calls.at(-1).url.href, `${ORIGIN}/rexxar/api/v2/movie/${id}`);
});

test('cached cards respect a newly verified unreleased detail immediately', async t => {
  const { catalog } = fixture(url => url.pathname.endsWith('/recommend') ? response({ items: [film()], total: 1 }, 200, url.href) : response(film({ is_released: false }), 200, url.href));
  t.after(() => catalog.stop());
  assert.equal((await catalog.browse()).items.length, 1);
  assert.equal((await catalog.detail('123456')).releaseStatus, 'upcoming');
  assert.equal((await catalog.browse()).items.length, 0);
});

test('animated films belong to Movies while Anime uses only television animation', async t => {
  const animated = { card_subtitle: '2025 / 日本 / 喜剧 动画 / 导演' };
  const entries = [film({ id: '1', ...animated }), film({ id: '2', type: 'tv', ...animated }), film({ id: '3', type: 'tv' }), film({ id: '5' })];
  const { catalog, calls } = fixture(url => response({ items: entries, total: entries.length }, 200, url.href));
  t.after(() => catalog.stop());
  const anime = await catalog.browse({ category: 'anime' });
  assert.deepEqual(anime.items.map(item => [item.id, item.type, item.category]), [['2', 'series', 'anime']]);
  assert.deepEqual(calls.map(({ url }) => [url.pathname, url.searchParams.get('tags')]), [['/rexxar/api/v2/tv/recommend', '动画']]);
  const movie = await catalog.browse({ category: 'movie', genre: '动画' });
  assert.deepEqual(movie.items.map(item => [item.id, item.type, item.category, item.typeName]), [['1', 'movie', 'movie', '电影']]);
  assert.deepEqual(movie.items[0].lines[0].episodes, [{ name: '正片' }]);
  assert.deepEqual((await catalog.browse({ category: 'tv' })).items.map(item => item.id), ['3']);
});

test('motion comics use explicit evidence or the dedicated animation feed and keep their details after restart', async t => {
  const animation = { type: 'tv', genres: ['动画'], languages: ['国语'], episodes_count: 4 };
  const regular = film({ ...animation, id: '1', title: '传统动画短篇', genres: ['动画', '短片'] });
  const tagged = film({ ...animation, id: '2', title: '漫剧片单中的作品', languages: undefined, is_released: false });
  const marked = film({ ...animation, id: '3', title: '望天楼（动态漫画）' });
  const drama = film({ ...animation, id: '4', title: '普通短剧', genres: ['剧情'] });
  const handler = url => {
    if (!url.pathname.endsWith('/recommend')) return response({ ...tagged, languages: ['粤语'], is_released: true }, 200, url.href);
    const items = url.searchParams.get('tags') === '漫剧' ? [{ ...tagged, is_released: undefined, rating: undefined }, drama] : [regular, { ...tagged, is_released: true }, marked];
    return response({ items, total: items.length }, 200, url.href);
  };
  const { catalog, calls, store } = fixture(handler, { comicIndex: true });
  t.after(() => catalog.stop());
  assert.deepEqual((await catalog.browse({ category: 'anime' })).items.map(item => item.id), ['1']);
  const comics = await catalog.browse({ category: 'motion-comic', language: 'zh' });
  assert.deepEqual(comics.items.map(item => item.id).sort(), ['2', '3']);
  assert.ok(comics.items.every(item => item.category === 'motion-comic' && item.type === 'series' && item.typeName === '漫剧'));
  assert.equal((await catalog.detail('2')).episodeCount, 4);
  assert.equal((await catalog.detail('2')).category, 'motion-comic');
  assert.equal(calls.filter(({ url }) => url.searchParams.get('count') === '100').length, 1);

  const restored = fixture(() => assert.fail('fresh comic results should be restored'), { store });
  t.after(() => restored.catalog.stop());
  assert.deepEqual((await restored.catalog.browse({ category: 'motion-comic', language: 'zh' })).items.map(item => item.id).sort(), ['2', '3']);
});

test('motion comics discovered outside the tagged feed remain pageable and visible during a feed outage', async t => {
  const rows = Array.from({ length: 21 }, (_, i) => film({ id: String(100 + i), type: 'tv', genres: ['动画'], title: `故事 ${i}【动态漫】` }));
  const { catalog } = fixture(url => url.searchParams.get('tags') === '漫剧' ? response('', 403, url.href)
    : response({ items: rows, total: rows.length }, 200, url.href));
  t.after(() => catalog.stop());
  assert.deepEqual((await catalog.browse({ category: 'anime' })).items, []);
  const first = await catalog.browse({ category: 'motion-comic' });
  assert.equal(first.hasMore, true);
  assert.equal(first.unavailable, undefined);
  assert.equal(first.items.length, 20);
  assert.equal((await catalog.browse({ category: 'motion-comic' })).items.length, 20);
  const second = await catalog.browse({ category: 'motion-comic', page: 2 });
  assert.deepEqual(second.items.map(item => item.id), ['120']);
  assert.equal(second.hasMore, false);
});

test('opening Anime first diverts verified short drama families without guessing from ordinary short animation tags', async t => {
  const titles = ['万妖图录传 第三季', '万妖图录传第十一季', '聚宝仙盆之杂灵根才是真BOSS 第十六季', '满院亲戚全是上古大妖第七季',
    '重生！丑小鸭逆袭成了万人迷 第三季', '糯糯下山，师兄们都慌了', '急诊摸鱼王', '发配边关，罪妻开荒养出战神第一季', '发配边关，罪妻开荒养出战神 第二季',
    '有兽焉 第六季', '万妖图录传外传 第三季', '武极天尊 神界篇', '武极天尊 神界篇 第二季', '帐中香 第二季', '第一部传统动画短片'];
  const rows = titles.map((title, i) => film({ id: String(100 + i), type: 'tv', title, countries: i === 13 ? ['CN'] : ['JP'],
    genres: i === 14 ? ['动画', '短片'] : ['动画'], languages: ['普通话'] }));
  const { catalog, calls } = fixture(url => {
    if (url.pathname.endsWith('/tags')) {
      const marker = url.pathname.includes('/107/') ? 'AI漫剧' : url.pathname.includes('/113/') ? '短剧(AI)' : '动画短片';
      return response({ tags: [{ name: marker }, { name: '短剧' }] }, 200, url.href);
    }
    const tags = url.searchParams.get('tags');
    if (!url.pathname.endsWith('/recommend')) return response({}, 404, url.href);
    const items = tags === '漫剧' ? [] : tags === '动画,红果短剧' ? [rows[11]] : tags === '动画,短剧' ? [rows[0], rows[7], rows[9], rows[14]] : rows;
    return response({ items, total: items.length }, 200, url.href);
  }, { comicDiscovery: true, now: () => Date.UTC(2026, 10, 27) });
  t.after(() => catalog.stop());
  assert.deepEqual((await catalog.browse({ category: 'anime' })).items.map(item => item.id), ['109', '110', '114']);
  const comics = await catalog.browse({ category: 'motion-comic', language: 'zh' });
  assert.deepEqual(comics.items.map(item => item.id), [...rows.slice(0, 9), ...rows.slice(11, 14)].map(row => row.id));
  const seasons = comics.items.filter(item => item.seriesKey === '万妖图录传');
  assert.deepEqual(seasons.map(item => [item.id, item.seriesTitle, item.seasonLabel]), [['100', '万妖图录传', '第三季'], ['101', '万妖图录传', '第十一季']]);
  assert.deepEqual((await catalog.browse({ category: 'anime' })).items.map(item => item.id), ['109', '110', '114']);
  const tagIds = calls.filter(({ url }) => url.pathname.endsWith('/tags')).map(({ url }) => url.pathname.split('/').at(-2));
  assert.ok(['107', '109', '113', '114'].every(id => tagIds.includes(id)));
  assert.ok(!tagIds.includes('111') && !tagIds.includes('112'));
});

test('unfinished short drama checks keep known Anime visible and can recover without opening the comic tab', async t => {
  let at = Date.UTC(2026, 10, 27), sourceReady = false;
  const regular = film({ id: '201', type: 'tv', title: '正常动画', countries: ['JP'], genres: ['动画'] });
  const candidate = film({ id: '202', type: 'tv', title: '尚待核实的动画条目', countries: ['CN'], genres: ['动画'], rating: { count: 0 } });
  const movie = film({ id: '203', title: '另一个真实动画电影', genres: ['动画', '短剧'] });
  const { catalog } = fixture(url => {
    if (url.pathname.endsWith('/tags')) return response({ tags: sourceReady ? [{ name: '竖屏短剧' }] : [] }, 200, url.href);
    const tags = url.searchParams.get('tags');
    const items = tags === '动画,短剧' ? [candidate] : tags === '动画' ? [regular, candidate] : url.pathname.includes('/movie/') ? [movie] : [];
    return response({ items, total: tags === '动画' ? 40 : items.length }, 200, url.href);
  }, { comicDiscovery: true, now: () => at });
  t.after(() => catalog.stop());
  const partial = await catalog.browse({ category: 'anime' });
  assert.equal(partial.unavailable, undefined);
  assert.equal(partial.hasMore, true);
  assert.deepEqual(partial.items.map(item => item.id), ['201']);
  assert.match(partial.errors.join(''), /暂未核实节目形态/);
  at += HOUR; sourceReady = true;
  const retried = await catalog.browse({ category: 'anime' });
  assert.deepEqual(retried.items.map(item => item.id), ['201']);
  assert.deepEqual(retried.errors, []);
  assert.deepEqual((await catalog.browse({ category: 'motion-comic' })).items.map(item => item.id), ['202']);
  assert.deepEqual((await catalog.browse({ category: 'movie' })).items.map(item => item.id), ['203']);
});

test('confirmed short drama metadata saves its siblings even when proof first appears in the detail response', async t => {
  const tv = { type: 'tv', countries: ['JP'], genres: ['动画'] };
  const first = film({ ...tv, id: '301', title: '节目甲 第一季', is_released: undefined, rating: undefined });
  const rows = [first, film({ ...tv, id: '302', title: '节目甲 第二季' }), film({ ...tv, id: '303', title: '节目乙 第一季', genres: ['动画', '短剧'] }),
    film({ ...tv, id: '304', title: '节目乙 第二季' }), film({ ...tv, id: '305', title: '常规动画' })];
  const { catalog } = fixture(url => {
    if (url.pathname.endsWith('/301')) return response({ ...first, is_released: true, genres: ['动画', '短剧'] }, 200, url.href);
    const items = url.searchParams.get('tags') === '动画' ? rows : [];
    return response({ items, total: items.length }, 200, url.href);
  });
  t.after(() => catalog.stop());
  assert.deepEqual((await catalog.browse({ category: 'anime' })).items.map(item => item.id), ['305']);
  assert.deepEqual((await catalog.browse({ category: 'motion-comic' })).items.map(item => item.id).sort(), ['301', '302', '303', '304']);
  assert.equal((await catalog.detail('301')).category, 'motion-comic');
});

test('a confirmed series absent from recommendation lists is available by its verified subject ID', async t => {
  const { catalog, calls } = fixture(url => {
    if (url.pathname.endsWith('/recommend')) return response({ items: [], total: 0 }, 200, url.href);
    const id = url.pathname.split('/').at(-1);
    const title = MOTION_COMIC_SEEDS.find(([, key]) => key === id)?.[0];
    return response(film({ id, title, type: 'tv', languages: ['国语'], genres: ['动画'], episodes_count: 24 }), 200, url.href);
  }, { comicDiscovery: true });
  t.after(() => catalog.stop());
  const page = await catalog.browse({ category: 'motion-comic', language: 'zh' });
  assert.deepEqual(page.items.map(item => item.id).sort(), MOTION_COMIC_SEEDS.map(([, id]) => id).sort());
  assert.ok(page.items.every(item => item.category === 'motion-comic' && item.episodeCount === 24));
  for (const [title, id, label] of MOTION_COMIC_SEEDS.filter(([, , label]) => label)) {
    const base = page.items.find(item => item.id === id);
    assert.equal(base.seasonLabel, '未标季');
    assert.equal(base.seriesKey, catalogSeason(`${title}第二季`).seriesKey);
    assert.equal(catalogSeason(title, '123'), undefined);
    assert.equal(catalogSeason(`${title}特别版`, id), undefined);
  }
  assert.equal(calls.filter(({ url }) => /\/tv\/\d+$/.test(url.pathname)).length, MOTION_COMIC_SEEDS.length);
});

test('old mixed anime pages are refreshed and cached animated films are reclassified without refetching Movies', async t => {
  const animated = { genres: ['动画'], countries: ['JP'] };
  const handler = url => response({ items: [film({ id: '1', ...animated }), film({ id: '2', type: 'tv', ...animated })], total: 2 }, 200, url.href);
  const original = fixture(handler);
  await original.catalog.browse({ category: 'movie' });
  await original.catalog.browse({ category: 'anime' });
  await original.catalog.stop();
  const saved = JSON.parse(original.store.meta(CACHE_KEY));
  saved.version = 7;
  saved.subjects.find(([id]) => id === '1')[1].item.category = 'anime';
  const animePage = saved.pages.find(([, value]) => value.category === 'anime')[1];
  animePage.items.push('1');
  animePage.hasMore = true;
  original.store.setMeta(CACHE_KEY, JSON.stringify(saved));
  const { catalog, calls } = fixture(handler, { store: original.store });
  t.after(() => catalog.stop());
  assert.deepEqual((await catalog.browse({ category: 'movie' })).items.map(item => [item.id, item.category]), [['1', 'movie']]);
  assert.equal(calls.length, 0);
  const anime = await catalog.browse({ category: 'anime' });
  assert.deepEqual(anime.items.map(item => item.id), ['2']);
  assert.equal(anime.hasMore, false);
  assert.equal(calls.length, 1);
});

test('a film directory rejects TV records even if an upstream recommendation mixes its response kinds', async t => {
  const { catalog } = fixture(url => response({ items: [film(), film({ id: '2', type: 'tv' })], total: 2 }, 200, url.href));
  t.after(() => catalog.stop());
  assert.deepEqual((await catalog.browse()).items.map(item => item.id), ['123456']);
});

test('Movies use recognized source genre aliases and exclude documentary, short and music titles', async t => {
  const feature = film({ id: '1', genres: ['家庭', '動作冒險', 'Sci‑Fi', 'Science Fiction', '驚悚片'] });
  const documentary = film({ id: '2', card_subtitle: '2025 / 中国大陆 / 紀錄片 / 导演' });
  const reality = film({ id: '3', genres: ['真人秀'] });
  const short = film({ id: '4', genres: ['动作', 'Short Film'] });
  const concert = film({ id: '5', genres: ['剧情', 'Concert Film'] });
  const titles = [feature, documentary, reality, short, concert];
  const netflixId = 'tmdb:movie:100';
  const netflixDocumentary = { id: netflixId, type: 'movie', category: 'movie', genres: ['纪录片'], releaseStatus: 'released', netflix: true };
  const { catalog, store } = fixture(url => url.pathname.endsWith('/recommend')
    ? response({ items: titles, total: titles.length }, 200, url.href) : response(documentary, 200, url.href), {
    netflix: { browse: () => ({ items: [netflixDocumentary], hasMore: false }), item: id => id === netflixId ? netflixDocumentary : undefined },
  });
  t.after(() => catalog.stop());
  const assertMovies = result => {
    assert.deepEqual(result.items.map(item => item.id), ['1']);
    assert.deepEqual(result.items[0].genres, ['家庭', '动作', '冒险', '科幻', '惊悚']);
    assert.deepEqual(result.facets.genres, movieGenres);
  };
  const ordinary = await catalog.browse({ genre: '短片' });
  assert.equal(ordinary.genre, '');
  assertMovies(ordinary);
  assertMovies(await catalog.browse({ genre: '悬疑' }));
  const combined = await catalog.browseCombined({ genre: '儿童' });
  assert.equal(combined.genre, '');
  assertMovies(combined);
  const coverage = new Map([['1', 'zh'], ['2', 'zh'], [netflixId, 'zh']]);
  assertMovies(await catalog.browseCombined({ subtitles: 'zh' }, coverage));
  assert.deepEqual((await catalog.detail('2')).genres, ['纪录片']);

  const saved = JSON.parse(store.meta(CACHE_KEY));
  for (const [, page] of saved.pages) if (page.category === 'movie') page.items.push('2');
  store.setMeta(CACHE_KEY, JSON.stringify(saved));
  const restored = fixture(undefined, { store });
  t.after(() => restored.catalog.stop());
  assertMovies(await restored.catalog.browse());
  assert.equal(restored.calls.length, 0);
});

test('Movies use Douban subject tag evidence for 青春 in normal, chronological and subtitle views', async t => {
  const youth = film({ id: '1', title: '青春片目', genres: ['剧情'] });
  const documentary = film({ id: '2', genres: ['纪录片'] });
  const subtitled = film({ id: '3', genres: ['爱情'] });
  const unrelated = film({ id: '4', genres: ['动作'] });
  const titled = [youth, documentary, subtitled, unrelated];
  const handler = url => {
    if (url.pathname.endsWith('/recommend')) {
      assert.equal(url.searchParams.get('tags'), '青春');
      return response({ items: [{ ...youth, is_released: undefined, rating: undefined }, documentary], total: 2 }, 200, url.href);
    }
    const id = url.pathname.split('/').at(url.pathname.endsWith('/tags') ? -2 : -1);
    if (url.pathname.endsWith('/tags')) return response({ tags: id === '3' ? ['青春'] : ['青春剧'] }, 200, url.href);
    return response(titled.find(item => item.id === id), 200, url.href);
  };
  const { catalog, store } = fixture(handler);
  t.after(() => catalog.stop());
  const ordinary = await catalog.browse({ genre: '青春' });
  assert.deepEqual(ordinary.items.map(item => [item.id, item.genres]), [['1', ['剧情', '青春']]]);
  assert.deepEqual(ordinary.facets.genres, movieGenres);
  const restored = fixture(handler, { store });
  t.after(() => restored.catalog.stop());
  assert.deepEqual((await restored.catalog.browse({ genre: '青春' })).items.map(item => item.id), ['1']);
  assert.equal(restored.calls.length, 0);
  const coverage = new Map([['1', 'zh'], ['3', 'zh'], ['4', 'zh']]);
  const verified = await restored.catalog.browseCombined({ genre: '青春', subtitles: 'zh' }, coverage);
  assert.deepEqual(verified.items.map(item => item.id).sort(), ['1', '3']);
  assert.deepEqual(verified.facets.genres, movieGenres);
  const verifiedChronological = await restored.catalog.browseCombined({ genre: '青春', subtitles: 'zh', sort: 'release' }, coverage);
  assert.deepEqual(verifiedChronological.items.map(item => item.id).sort(), ['1', '3']);
  assert.deepEqual(verifiedChronological.facets.genres, movieGenres);

  let chronological = await restored.catalog.browseCombined({ genre: '青春', sort: 'release' });
  assert.equal(chronological.indexing, true);
  assert.deepEqual(chronological.facets.genres, movieGenres);
  for (let attempt = 0; chronological.indexing && attempt < 100; attempt++) {
    await new Promise(resolve => setImmediate(resolve));
    chronological = await restored.catalog.browseCombined({ genre: '青春', sort: 'release' });
  }
  assert.deepEqual(chronological.items.map(item => item.id), ['1']);
  assert.deepEqual(chronological.facets.genres, movieGenres);
});

test('an unavailable animation feed keeps cached matching series and exposes its error until a short retry', async t => {
  let time = Date.now(), failed = false;
  const { catalog, calls } = fixture(url => {
    if (failed) return response('', 403, url.href);
    return response({ items: [film({ id: '2', type: 'tv', genres: ['动画'], countries: ['JP'] })], total: 30 }, 200, url.href);
  }, { now: () => time });
  t.after(() => catalog.stop());
  assert.equal((await catalog.browse({ category: 'anime' })).items.length, 1);
  time += HOUR + 1;
  failed = true;
  const partial = await catalog.browse({ category: 'anime' });
  assert.deepEqual(partial.items.map(item => item.id), ['2']);
  assert.equal(partial.unavailable, undefined);
  assert.equal(partial.stale, true);
  assert.equal(partial.errors.length, 1);
  assert.equal(partial.hasMore, true);
  const cached = await catalog.browse({ category: 'anime' });
  assert.deepEqual(cached.errors, partial.errors);
  assert.equal(calls.length, 2);
  time += 60001;
  failed = false;
  const retried = await catalog.browse({ category: 'anime' });
  assert.deepEqual(retried.errors, []);
  assert.equal(retried.stale, false);
  assert.equal(calls.length, 3);
});

test('television and variety filters stay distinct and require recognizable official identities', async t => {
  const entries = [film({ id: '1', type: 'tv', genres: ['剧情', '喜剧'] }), film({ id: '2', type: 'tv', genres: ['真人秀', '音乐'] }),
    film({ id: '3', type: 'tv', genres: ['动画'] }), film({ id: '4', type: 'tv', genres: ['喜剧'] })];
  const handler = url => {
    if (url.pathname.endsWith('/recommend')) return response({ items: entries, total: 4 }, 200, url.href);
    const id = url.pathname.split('/').at(-1);
    return response({ ...entries.find(item => item.id === id), is_show: id === '4' }, 200, url.href);
  };
  const { catalog, calls, store } = fixture(handler);
  t.after(() => catalog.stop());
  assert.deepEqual((await catalog.browse({ category: 'tv' })).items.map(item => item.id), ['1', '4']);
  const variety = await catalog.browse({ category: 'variety' });
  assert.deepEqual(variety.items.map(item => [item.id, item.category]), [['2', 'variety'], ['4', 'variety']]);
  assert.deepEqual((await catalog.browse({ category: 'tv' })).items.map(item => item.id), ['1']);
  assert.equal(calls[1].url.searchParams.get('tags'), '综艺');
  assert.deepEqual(calls.slice(2).map(({ url }) => url.pathname.split('/').at(-1)).sort(), ['1', '4']);

  const restored = fixture(() => assert.fail('fresh verified cache should not refetch'), { store });
  t.after(() => restored.catalog.stop());
  assert.deepEqual((await restored.catalog.browse({ category: 'variety' })).items.map(item => item.id), ['2', '4']);

  const legacy = JSON.parse(store.meta(CACHE_KEY));
  legacy.version = 8;
  legacy.subjects.find(([id]) => id === '1')[1].item.category = 'variety';
  legacy.pages.find(([, entry]) => entry.category === 'variety')[1].items.push('1');
  store.setMeta(CACHE_KEY, JSON.stringify(legacy));
  const upgraded = fixture(handler, { store });
  t.after(() => upgraded.catalog.stop());
  assert.deepEqual((await upgraded.catalog.browse({ category: 'variety' })).items.map(item => item.id), ['2', '4']);
  assert.deepEqual(upgraded.calls.map(({ url }) => url.pathname.split('/').at(-1)).sort(), ['1', '4', 'recommend']);
});

test('adult, invalid identity, unrelated object kinds and untrusted poster hosts are filtered safely', async t => {
  const entries = [film(), film({ id: '2', genres: ['情色'] }), film({ id: '3', is_restrictive: true }), film({ id: '../4' }), film({ id: '5', type: 'playlist' }), film({ id: '6', title: '' }), film({ id: '7', pic: { normal: 'http://127.0.0.1/secret' } }), film({ id: '8', pic: { normal: 'https://doubanio.com.attacker.test/a.jpg' } })];
  const { catalog } = fixture(url => response({ items: entries, total: entries.length }, 200, url.href));
  t.after(() => catalog.stop());
  const result = await catalog.browse();
  assert.deepEqual(result.items.map(item => item.id), ['123456', '7', '8']);
  assert.ok(result.items.filter(item => item.id !== '123456').every(item => item.poster === ''));
});

test('missing, invalid, zero-vote and non-ten-point ratings remain unknown', async t => {
  const ratings = [{}, { value: 0, count: 0 }, { value: 9.9, count: 0 }, { value: true, count: 2 }, { value: 11 }, { value: -1 }, { value: 5, max: 5 }, { value: '8.1', count: 20, max: 10 }];
  const { catalog } = fixture(url => response({ items: ratings.map((rating, index) => film({ id: String(index + 1), rating })), total: ratings.length }, 200, url.href));
  t.after(() => catalog.stop());
  assert.deepEqual((await catalog.browse()).items.sort((a, b) => Number(a.id) - Number(b.id)).map(item => item.douban.score), [null, null, null, null, null, null, null, 8.1]);
});

test('detail has canonical aliases, true premiere dates, verified scores and all known episodes', async t => {
  const { catalog, calls } = fixture(url => url.pathname.endsWith('/recommend') ? response({ items: [film({ type: 'tv' })], total: 1 }, 200, url.href) : response(film({ type: 'tv', genres: ['剧情', '喜剧'], pubdate: ['2025-02-30(错误)', '2025-03-05(中国大陆)', '2025-03-01(试映)'], playable_date: '2026-10-14', original_title: 'Sea Breeze', aka: ['海边来信', 'Sea Breeze'], episodes_count: 24, intro: '完整简介。' }), 200, url.href));
  t.after(() => catalog.stop());
  await catalog.browse({ category: 'tv' });
  const item = await catalog.detail('123456');
  assert.equal(calls[1].url.pathname, '/rexxar/api/v2/tv/123456');
  assert.equal(item.releaseDate, '2025-03-01');
  assert.deepEqual(item.aliases, ['Sea Breeze', '海边来信']);
  assert.equal(item.description, '完整简介。');
  assert.equal(item.episodeCount, 24);
  assert.equal(item.lines[0].episodes.length, 24);
  assert.equal(item.lines[0].episodes[23].name, '第24集');
  assert.equal(item.douban.attribution, '豆瓣公开条目');
  assert.ok(item.lines[0].episodes.every(episode => !episode.url));
  assert.equal((await catalog.detail('123456')).lines[0].episodes.length, 24);
  assert.equal(calls.length, 2);
});

test('the official original title stays in the first two search aliases and survives a catalog restart', async t => {
  const raw = film({ id: '37068446', title: '生化危机：爆发夜', year: '2026', original_title: 'Resident Evil',
    aka: ['生化危机9', '生化危机重启', 'Ｒｅｓｉｄｅｎｔ　Ｅｖｉｌ', 'resident-evil', '生化危机-爆发夜'], intro: '故事发生在一个充满危险的城市。' });
  const { catalog, store } = fixture(url => response(raw, 200, url.href));
  t.after(() => catalog.stop());
  const item = await catalog.detail('37068446');
  assert.equal(item.title, '生化危机：爆发夜');
  assert.deepEqual(item.aliases, ['Resident Evil', '生化危机9', '生化危机重启']);
  assert.deepEqual(item.aliases.slice(0, 2), ['Resident Evil', '生化危机9']);
  assert.equal(item.description, raw.intro);
  assert.equal(item.poster, raw.pic.normal);
  assert.equal(item.originalTitle, 'Resident Evil');
  await catalog.stop();
  const restored = fixture(() => assert.fail('Fresh official metadata should not be fetched again'), { store });
  t.after(() => restored.catalog.stop());
  const cached = await restored.catalog.detail('37068446');
  assert.equal(cached.title, item.title);
  assert.equal(cached.originalTitle, 'Resident Evil');
  assert.deepEqual(cached.aliases, item.aliases);
  assert.equal(restored.calls.length, 0);
});

test('old cached aliases refresh from the same official subject while poster IDs and user data remain registered', async t => {
  const raw = film({ id: '37068446', title: '生化危机：爆发夜', year: '2026', original_title: 'Resident Evil', aka: ['生化危机9', '生化危机重启'] });
  const old = fixture(url => response(raw, 200, url.href));
  const item = await old.catalog.detail('37068446');
  await old.catalog.stop();
  const saved = JSON.parse(old.store.values.get(CACHE_KEY));
  saved.version = 3;
  saved.subjects[0][1].item.aliases = ['生化危机9', '生化危机重启', 'Resident Evil'];
  delete saved.subjects[0][1].item.originalTitle;
  old.store.values.set(CACHE_KEY, JSON.stringify(saved));
  for (const key of ['quark-settings-v1', 'history-marker', 'favorites-marker']) old.store.values.set(key, key + '-preserved');
  const fresh = fixture(url => response(raw, 200, url.href), { store: old.store });
  t.after(() => fresh.catalog.stop());
  assert.equal(fresh.catalog.poster('37068446'), item.poster);
  const refreshed = await fresh.catalog.detail('37068446');
  assert.equal(fresh.calls.length, 1);
  assert.equal(fresh.calls[0].url.pathname, '/rexxar/api/v2/movie/37068446');
  assert.equal(refreshed.id, item.id);
  assert.deepEqual(refreshed.aliases.slice(0, 2), ['Resident Evil', '生化危机9']);
  assert.equal(fresh.catalog.poster('37068446'), item.poster);
  assert.equal(JSON.parse(old.store.values.get(CACHE_KEY)).version, 13);
  for (const key of ['quark-settings-v1', 'history-marker', 'favorites-marker']) assert.equal(old.store.values.get(key), key + '-preserved');
});

test('an unlisted numeric ID resolves only from canonical official movie or TV metadata', async t => {
  const { catalog, calls } = fixture(url => url.pathname.includes('/movie/') ? response({}, 404, url.href) : response(film({ type: 'tv', episodes_count: 12 }), 200, url.href));
  t.after(() => catalog.stop());
  assert.equal((await catalog.detail('123456')).type, 'series');
  assert.deepEqual(calls.map(call => call.url.pathname), ['/rexxar/api/v2/movie/123456', '/rexxar/api/v2/tv/123456']);
  for (const id of ['http://127.0.0.1/', '../1', '1?cookie=x', '0', '-1', '9999999999999999999999', true, {}]) await assert.rejects(catalog.detail(id), { status: 400 });
  assert.equal(calls.length, 2);
});

test('official movie-to-TV canonical redirects use one fixed-origin fallback and never follow arbitrary destinations', async t => {
  for (const location of ['https://m.douban.com/rexxar/api/v2/tv/123456', '/rexxar/api/v2/tv/123456']) {
    const { catalog, calls } = fixture(url => url.pathname.includes('/movie/') ? Object.assign(response('', 301, url.href), { headers: { location } }) : response(film({ type: 'tv', episodes_count: 12 }), 200, url.href));
    t.after(() => catalog.stop());
    assert.equal((await catalog.detail('123456')).type, 'series');
    assert.equal(calls.length, 2);
  }
  for (const location of ['http://127.0.0.1/secret', 'https://m.douban.com/rexxar/api/v2/tv/999999', 'https://sec.douban.com/captcha']) {
    const { catalog, calls } = fixture(url => Object.assign(response('', 301, url.href), { headers: { location } }));
    t.after(() => catalog.stop());
    await assert.rejects(catalog.detail('123456'));
    assert.equal(calls.length, 1);
  }
});

test('the real safe transport redirect rejection still permits only a fixed same-ID TV lookup', async t => {
  for (const location of [`${ORIGIN}/rexxar/api/v2/tv/123456`, 'http://127.0.0.1/private']) {
    const calls = [];
    const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpsRequest: (url, _options, callback) => {
      const outgoing = new EventEmitter();
      outgoing.destroy = error => queueMicrotask(() => outgoing.emit('error', error));
      outgoing.end = () => queueMicrotask(() => {
        calls.push(url.href);
        const incoming = url.pathname.includes('/movie/') ? Object.assign(response('', 301), { headers: { location } }) : response(film({ type: 'tv', episodes_count: 40 }));
        outgoing.emit('response', incoming); callback(incoming);
      });
      return outgoing;
    } });
    const catalog = createQuarkCatalog({ store: memoryStore(), request });
    t.after(() => catalog.stop());
    const detail = await catalog.detail('123456');
    assert.equal(detail.type, 'series');
    assert.equal(detail.episodeCount, 40);
    assert.deepEqual(calls, ['https://m.douban.com/rexxar/api/v2/movie/123456', 'https://m.douban.com/rexxar/api/v2/tv/123456']);
  }
});

test('mismatched and adult official details cannot become playable metadata', async t => {
  for (const raw of [film({ id: '654321' }), film({ genres: ['成人'] }), film({ type: 'playlist' })]) {
    const { catalog } = fixture(url => response(raw, 200, url.href));
    t.after(() => catalog.stop());
    await assert.rejects(catalog.detail('123456'));
  }
});

test('bad filters are rejected before any request and cannot turn the catalog into an arbitrary URL proxy', async t => {
  const { catalog, calls } = fixture();
  t.after(() => catalog.stop());
  for (const options of [null, [], { category: 'adult' }, { category: 'https://attacker.test' }, { genre: '情色' }, { genre: '喜剧&url=http://localhost' }, { year: '2025,2026' }, { year: '1800' }, { country: 'bad&url=http://localhost' }, { platform: 'unknown' }, { page: 0 }, { page: 0.5 }, { page: 26 }, { page: -1 }, { sort: 'http://localhost/' }]) await assert.rejects(catalog.browse(options), { status: 400 });
  assert.equal(calls.length, 0);
});

test('offline, verification, redirects, bad JSON and oversized responses report useful failures without fake cards', async t => {
  const cases = [async () => { throw new Error('DNS secret address'); }, async () => response('', 403), async () => response('', 429), async () => response({ items: [film()] }, 200, 'https://sec.douban.com/verify'), async () => response('<html>安全验证</html>'), async () => response({ items: Array(101).fill(film()) }), async () => response('x'.repeat(512 * 1024 + 1))];
  for (const handler of cases) {
    const { catalog } = fixture(handler);
    t.after(() => catalog.stop());
    const result = await catalog.browse();
    assert.deepEqual(result.items, []);
    assert.equal(result.unavailable, true);
    assert.ok(result.errors.length > 0);
    assert.ok(!JSON.stringify(result).includes('secret address'));
  }
});

test('stale persisted SQLite catalog remains visible during an outage and retries are bounded', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'vipvideo-quark-catalog-'));
  const store = createStore(directory, { liveSources: [] });
  let time = Date.now(), requests = 0;
  const first = createQuarkCatalog({ store, now: () => time, request: async url => { requests++; return response({ items: [film()], total: 1 }, 200, url); } });
  await first.browse();
  await first.stop();
  store.close();
  const restored = createStore(directory, { liveSources: [] });
  time += HOUR + 1;
  const second = createQuarkCatalog({ store: restored, now: () => time, request: async () => { requests++; return response('', 403); } });
  t.after(async () => { await second.stop(); restored.close(); await rm(directory, { recursive: true, force: true }); });
  const result = await second.browse();
  assert.equal(result.items[0].title, '海风来信');
  assert.equal(result.stale, true);
  assert.match(result.errors[0], /访问受限/);
  await second.browse();
  assert.equal(requests, 2);
});

test('stale detail uses trusted prior metadata on a transient failure and never substitutes another title', async t => {
  let time = Date.now(), fail = false;
  const { catalog } = fixture(url => fail ? response('', 403, url.href) : response(film({ pubdate: ['2025-01-02'], aka: ['Sea Breeze'] }), 200, url.href), { now: () => time });
  t.after(() => catalog.stop());
  assert.equal((await catalog.detail('123456')).releaseDate, '2025-01-02');
  time += 6 * HOUR + 1;
  fail = true;
  const local = catalog.cachedTitle('123456');
  assert.ok(local.aliases.includes('Sea Breeze'));
  local.title = 'changed';
  assert.equal(catalog.cachedTitle('123456').title, '海风来信');
  assert.equal(catalog.cachedTitle('999999'), undefined);
  const cached = await catalog.detail('123456');
  assert.equal(cached.title, '海风来信');
  assert.equal(cached.stale, true);
  assert.ok(cached.errors.length > 0);
});

test('a refreshed adult classification removes even a previously trusted detail instead of returning stale content', async t => {
  let time = Date.now(), excluded = false;
  const { catalog } = fixture(url => response(film(excluded ? { genres: ['成人'], is_restrictive: true } : {}), 200, url.href), { now: () => time });
  t.after(() => catalog.stop());
  await catalog.detail('123456');
  time += 6 * HOUR + 1;
  excluded = true;
  await assert.rejects(catalog.detail('123456'), { status: 404, excluded: true });
});

test('duplicate catalog requests share work and at most two outbound reads run at once', async t => {
  let active = 0, peak = 0;
  const releases = [];
  const { catalog, calls } = fixture(async url => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => releases.push(() => { active--; resolve(); }));
    return response({ items: [film({ ...(url.pathname.includes('/tv/') ? { id: '2', type: 'tv' } : {}), genres: ['动画'], countries: ['JP'] })], total: 1 }, 200, url.href);
  });
  t.after(() => catalog.stop());
  const first = catalog.browse({ category: 'anime' }), duplicate = catalog.browse({ category: 'anime' }), third = catalog.browse({ category: 'movie' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  releases.splice(0).forEach(release => release());
  await new Promise(resolve => setImmediate(resolve));
  releases.splice(0).forEach(release => release());
  const [a, b] = await Promise.all([first, duplicate, third]);
  assert.deepEqual(a, b);
  assert.equal(calls.length, 2);
  assert.equal(peak, 2);
  a.items[0].title = 'mutated';
  assert.equal((await catalog.browse({ category: 'anime' })).items[0].title, '海风来信');
});

test('stop cancels pending reads and queued callers, and makes no later outbound requests', async () => {
  const signals = [];
  const { catalog, calls } = fixture(async (_url, settings) => {
    signals.push(settings.signal);
    return new Promise((_, reject) => settings.signal.addEventListener('abort', () => reject(settings.signal.reason), { once: true }));
  });
  const work = [catalog.browse({ category: 'anime' }), catalog.browse({ genre: '喜剧' })];
  const settled = Promise.allSettled(work);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  await catalog.stop();
  assert.ok((await settled).every(result => result.status === 'rejected'));
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal(calls.length, 2);
  await assert.rejects(catalog.browse({ genre: '动作' }), { status: 503 });
  await assert.rejects(catalog.detail('123456'), { status: 503 });
});

test('one eight-second budget includes lookup, response body and TV fallback without hanging', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { catalog, calls } = fixture(async (url, settings, index) => {
    if (index === 1) return response({}, 404, url.href);
    return new Promise((_, reject) => settings.signal.addEventListener('abort', () => reject(settings.signal.reason), { once: true }));
  });
  const work = catalog.detail('123456');
  const rejected = assert.rejects(work, { status: 504 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  t.mock.timers.tick(8001);
  await rejected;
  await catalog.stop();
});

test('cache stays bounded and restored values cannot inject poster URLs, identities or adult metadata', async t => {
  const store = memoryStore();
  const items = [film(), film({ id: '2', genres: ['成人'] })];
  const { catalog } = fixture(url => response({ items, total: 500 }, 200, url.href), { store });
  t.after(() => catalog.stop());
  for (let page = 1; page <= 25; page++) await catalog.browse({ page });
  for (let page = 1; page <= 10; page++) await catalog.browse({ page, genre: '喜剧' });
  const saved = JSON.parse(store.values.get(CACHE_KEY));
  assert.equal(saved.pages.length, 32);
  assert.ok(saved.subjects.length <= 300);
  assert.ok(Buffer.byteLength(store.values.get(CACHE_KEY)) <= 2 * 1024 * 1024);
  saved.subjects[0][1].item.poster = 'http://127.0.0.1/private';
  saved.subjects[0][1].item.douban.url = 'https://attacker.test/fake-rating';
  store.values.set(CACHE_KEY, JSON.stringify(saved));
  const restored = createQuarkCatalog({ store, request: async () => response('', 403) });
  t.after(() => restored.stop());
  const detail = await restored.detail('123456');
  assert.equal(detail.poster, '');
  assert.equal(detail.douban.url, 'https://movie.douban.com/subject/123456/');
});
