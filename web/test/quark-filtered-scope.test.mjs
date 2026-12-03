import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createQuarkCatalog } from '../lib/quark-catalog.mjs';

const NOW = Date.UTC(2026, 11, 4);
const CANADA = { snapshot: '1', category: 'movie', country: '加拿大', sort: 'release', page: 1 };
const ids = result => result.items.map(item => item.id);
const archivedMovie = (id, releaseDate) => ({ id: String(id), source: 'quark-library', type: 'movie', category: 'movie', title: `电影 ${id}`,
  year: releaseDate.slice(0, 4), releaseDate, releaseStatus: 'released', countries: ['加拿大', '美国'], genres: ['科幻'], catalogPopularity: 5,
  douban: { score: 8, votes: 100 } });
const sourceMovie = (id, date) => ({ id: String(id), type: 'movie', title: `电影 ${id}`, year: date.slice(0, 4), pubdate: [date],
  countries: ['加拿大'], genres: ['科幻'], is_released: true, rating: { value: 8, max: 10, count: 100 } });

function fixture(items, lookup) {
  const records = new Map([['quark-release-douban-v1:movie', JSON.stringify({ at: NOW, items, facets: { years: ['2025'] } })]]);
  const store = { meta: key => records.get(key), setMeta: (key, value) => records.set(key, value) };
  const requests = [];
  const request = async address => {
    const url = new URL(address);
    requests.push(url);
    const { body, statusCode = 200 } = await lookup(url);
    return Object.assign(Readable.from([JSON.stringify(body)]), { statusCode, finalUrl: address, headers: {} });
  };
  return { catalog: createQuarkCatalog({ store, now: () => NOW, request }), records, requests, store, request };
}

async function settledScope(catalog, filters, revision) {
  const query = { ...filters, catalogRevision: revision, scopeStatus: '1' };
  let status;
  for (let attempt = 0; attempt < 100; attempt++) {
    status = await catalog.browseCombined(query);
    if (!status.scopePending) return status;
    await setImmediate();
  }
  assert.fail('scoped catalogue did not settle');
}

test('a ready Canadian catalogue broadens after one scoped scan without changing pinned pages', async t => {
  const gate = Promise.withResolvers();
  const common = Array.from({ length: 101 }, (_, index) => archivedMovie(index + 1, new Date(Date.UTC(2025, 0, index + 1)).toISOString().slice(0, 10)));
  const scoped = [sourceMovie(1, '2025-01-01'), ...Array.from({ length: 19 }, (_, index) => sourceMovie(200 + index, '2025-05-10')),
    sourceMovie(300, '2025-11-20')];
  const { catalog, requests, store, request } = fixture(common, async url => {
    assert.equal(url.searchParams.get('tags'), '科幻,2025,加拿大');
    await gate.promise;
    const offset = Number(url.searchParams.get('start'));
    return { body: { items: scoped.slice(offset, offset + 20), total: scoped.length } };
  });
  t.after(async () => { gate.resolve(); await catalog.stop(); });
  const filters = { ...CANADA, genre: '科幻', year: '2025' };
  const initial = await catalog.browseCombined(filters);
  assert.equal(initial.items.length, 100);
  assert.equal(initial.scopePending, true);
  assert.deepEqual(await catalog.browseCombined({ ...filters, scopeStatus: '1', catalogRevision: initial.catalogRevision }),
    { catalogRevision: initial.catalogRevision, scopePending: true, scopeUpdated: false });
  const second = await catalog.browseCombined({ ...filters, page: 2, catalogRevision: initial.catalogRevision });
  assert.deepEqual(ids(second), ['1']);
  assert.equal(requests.length, 1);

  gate.resolve();
  assert.deepEqual(await settledScope(catalog, filters, initial.catalogRevision),
    { catalogRevision: initial.catalogRevision, scopePending: false, scopeUpdated: true });
  assert.deepEqual(requests.map(url => url.searchParams.get('start')), ['0', '20']);
  const ready = await catalog.browseCombined(filters);
  assert.equal(ready.scopePending, false);
  assert.equal(ready.items[0].id, '300');
  assert.notEqual(ready.catalogRevision, initial.catalogRevision);
  const readySecond = await catalog.browseCombined({ ...filters, page: 2, catalogRevision: ready.catalogRevision });
  assert.equal(readySecond.items.length, 21);
  assert.deepEqual(readySecond.items.at(-1).countries, ['加拿大', '美国']);
  assert.equal(new Set([...ids(ready), ...ids(readySecond)]).size, 121);
  assert.deepEqual(ids(await catalog.browseCombined({ ...filters, page: 2, catalogRevision: initial.catalogRevision })), ['1']);

  const restarted = createQuarkCatalog({ store, now: () => NOW, request });
  t.after(() => restarted.stop());
  assert.equal((await restarted.browseCombined(filters)).items[0].id, '300', 'confirmed scoped titles survive restart in the prepared catalogue');
});

test('scope failure preserves already available films and ends lightweight polling', async t => {
  const gate = Promise.withResolvers();
  const { catalog, requests } = fixture([archivedMovie(1, '2025-01-01')], async () => {
    await gate.promise;
    return { body: {}, statusCode: 503 };
  });
  t.after(async () => { gate.resolve(); await catalog.stop(); });
  const filters = { ...CANADA, sort: 'score' };
  const initial = await catalog.browseCombined(filters);
  assert.deepEqual(ids(initial), ['1']);
  assert.equal(initial.scopePending, true);
  assert.equal(requests[0].searchParams.get('sort'), 'S');
  gate.resolve();
  assert.deepEqual(await settledScope(catalog, filters, initial.catalogRevision),
    { catalogRevision: initial.catalogRevision, scopePending: false, scopeUpdated: false });
  const ready = await catalog.browseCombined(filters);
  assert.deepEqual(ids(ready), ['1']);
  assert.equal(ready.unavailable, false);
  assert.ok(ready.errors.some(error => error.includes('HTTP 503')));
  assert.equal(requests.length, 1, 'failure stays in cooldown rather than starting another scan on each poll');
});
