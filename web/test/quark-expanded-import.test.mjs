import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { createQuarkExpandedImport } from '../lib/quark-expanded-import.mjs';

const TODAY = Date.UTC(2026, 11, 4);
const EXPORT_DAY = 'tmdb-expanded-export-day';
const CHANGE_CURSOR = 'tmdb-expanded-change-cursor';
const TOKEN = 'test.tmdb.token';
const movie = (id, extra = {}) => ({ id, adult: false, video: false, popularity: id, ...extra });
const line = row => JSON.stringify(row);

function response(url, statusCode, body = '', headers = {}) {
  return Object.assign(Readable.from(Array.isArray(body) ? body : [Buffer.from(body)]), { statusCode, headers, finalUrl: url.href });
}

function exportResponse(url, rows) {
  const bytes = gzipSync(rows.join('\n'));
  return response(url, 200, [bytes.subarray(0, 15), bytes.subarray(15)]);
}

function fixture(handler, { at = TODAY, exportDay, existing = [], normalizeMovie = raw => raw } = {}) {
  const meta = new Map([[EXPORT_DAY, exportDay]]), queued = new Map(), checked = new Map(existing.map(id => [id, null]));
  const requests = [], seedBatches = [];
  const store = {
    meta(key, ...value) { return value.length ? meta.set(key, value[0]) : meta.get(key); },
    seed(rows) {
      seedBatches.push(rows.length);
      for (const row of rows) if (!queued.has(row.id) && !checked.has(row.id)) queued.set(row.id, { ...row, at: 0 });
    },
    pending(limit, after) {
      return [...queued.values()].filter(row => row.at <= after).sort((a, b) => b.popularity - a.popularity).slice(0, limit).map(row => row.id);
    },
    defer(id, after) { queued.get(id).at = after; },
    finish(id, item, checkedAt, retryAt) {
      checked.set(id, item);
      if (retryAt > checkedAt) queued.get(id).at = retryAt;
      else queued.delete(id);
    },
  };
  const request = async (address, options) => {
    const url = new URL(address);
    requests.push(url.href);
    assert.equal(options.followRedirects, false);
    if (url.hostname === 'files.tmdb.org') assert.equal(options.headers?.authorization, undefined);
    else {
      assert.equal(url.hostname, 'api.themoviedb.org');
      assert.equal(options.headers.authorization, 'Bearer ' + TOKEN);
      if (!url.pathname.endsWith('/changes')) {
        assert.equal(url.searchParams.get('language'), 'zh-CN');
        assert.deepEqual(url.searchParams.get('append_to_response').split(','), ['keywords', 'translations', 'alternative_titles']);
      }
    }
    return handler(url, options);
  };
  const create = token => createQuarkExpandedImport({ store, request, token, now: () => at, normalizeMovie });
  return { create, store, queued, checked, requests, seedBatches, setTime(next) { at = next; } };
}

test('expanded movie import is disabled without a valid TMDB token', async t => {
  const { create, requests } = fixture(() => assert.fail('unexpected request'));
  for (const token of [undefined, 'broken key']) {
    const worker = create(token);
    t.after(() => worker.stop());
    await worker.start();
    assert.deepEqual(worker.status(), { configured: false, syncing: false });
  }
  assert.equal(requests.length, 0);
});

test('daily import falls back to the prior UTC index, resumes late, and skips checked IDs', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let available = false;
  const f = fixture(url => {
    if (url.hostname === 'api.themoviedb.org') return response(url, 200, line(movie(Number(url.pathname.split('/').at(-1)))));
    if (!available && url.pathname.includes('12_04_2026')) return response(url, 403, 'missing');
    return available ? exportResponse(url, [line(movie(1)), line(movie(2)), line(movie(6))])
      : exportResponse(url, [line(movie(1)), line(movie(2)), line(movie(3, { adult: true })), line(movie(4, { video: true })), line(movie('5'))]);
  }, { existing: [1] });
  const worker = f.create(TOKEN);
  t.after(() => worker.stop());
  await worker.start();
  assert.deepEqual([...f.checked.keys()], [1, 2]);
  assert.equal(f.store.meta(EXPORT_DAY), '2026-12-03');
  assert.equal(worker.status().updatedAt, TODAY);
  assert.deepEqual(f.seedBatches, [2]);
  assert.equal(f.requests.length, 3);

  const later = TODAY + 3600000;
  available = true;
  f.setTime(later);
  t.mock.timers.tick(later - TODAY);
  await worker.start();
  assert.deepEqual([...f.checked.keys()], [1, 2, 6]);
  assert.equal(f.store.meta(EXPORT_DAY), '2026-12-04');
  assert.equal(f.requests.length, 5);
  await worker.stop();

  const restored = f.create(TOKEN);
  t.after(() => restored.stop());
  await restored.start();
  assert.equal(restored.status().updatedAt, later);
  assert.equal(restored.status().syncing, false);
  assert.equal(f.requests.length, 5);
});

test('client pauses every detail request until Retry-After and resumes after restart', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const f = fixture(url => ++attempts === 1 ? response(url, 429, '', { 'retry-after': '120' })
    : response(url, 404), { exportDay: '2026-12-04' });
  f.store.seed([{ id: 1, popularity: 9 }, { id: 2, popularity: 3 }]);
  const worker = f.create(TOKEN);
  t.after(() => worker.stop());
  await worker.start();
  const retry = TODAY + 120000;
  assert.equal(worker.status().nextAt, retry);
  assert.match(worker.status().error, /请求受限/);
  assert.equal(f.queued.get(1).at, retry);
  await worker.stop();

  const restored = f.create(TOKEN);
  t.after(() => restored.stop());
  await restored.start();
  assert.equal(restored.status().nextAt, retry);
  assert.equal(attempts, 1);
  f.setTime(retry);
  t.mock.timers.tick(120000);
  await restored.start();
  assert.deepEqual([...f.checked], [[1, null]]);
  assert.equal(restored.status().error, undefined);
});

test('a failed index parse keeps the completed batches and leaves the daily checkpoint open', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let repaired = false;
  const f = fixture(url => {
    if (url.hostname === 'api.themoviedb.org') return response(url, 404);
    const rows = Array.from({ length: 1001 }, (_, index) => line(movie(index + 1)));
    return exportResponse(url, repaired ? rows : [...rows, '{truncated']);
  });
  const worker = f.create(TOKEN);
  t.after(() => worker.stop());
  await worker.start();
  assert.equal(f.store.meta(EXPORT_DAY), undefined);
  assert.equal(f.queued.size + f.checked.size, 1000);
  assert.deepEqual(f.seedBatches, [1000]);
  assert.match(worker.status().error, /索引暂时无法更新/);

  const retry = TODAY + 3600000;
  repaired = true;
  f.setTime(retry);
  t.mock.timers.tick(retry - TODAY);
  await worker.start();
  assert.equal(f.store.meta(EXPORT_DAY), '2026-12-04');
  assert.equal(f.queued.size + f.checked.size, 1001);
  assert.deepEqual(f.seedBatches, [1000, 1000, 1]);
});

test('the completed-day movie changes cursor resumes the next page and hands off only numeric IDs', async t => {
  const f = fixture(url => {
    assert.equal(url.pathname, '/3/movie/changes');
    assert.equal(url.searchParams.get('start_date'), '2026-12-03');
    assert.equal(url.searchParams.get('end_date'), '2026-12-04');
    const page = Number(url.searchParams.get('page'));
    return response(url, 200, line({ page, total_pages: 2, results: [{ id: page }, { id: 'unsafe' }] }));
  }, { exportDay: '2026-12-04' });
  const requeued = [];
  f.store.requeue = (ids, before) => requeued.push({ ids, before });
  f.store.meta(CHANGE_CURSOR, { day: '2026-12-03', page: 1 });
  const worker = f.create(TOKEN);
  t.after(() => worker.stop());
  await worker.start();
  assert.deepEqual(f.store.meta(CHANGE_CURSOR), { day: '2026-12-03', page: 2 });
  await worker.stop();

  const restored = f.create(TOKEN);
  t.after(() => restored.stop());
  await restored.start();
  assert.deepEqual(f.store.meta(CHANGE_CURSOR), { day: '2026-12-04', page: 1 });
  assert.deepEqual(requeued, [{ ids: [1], before: TODAY }, { ids: [2], before: TODAY }]);
});

test('a bulk change day resumes beyond page 500 and checkpoints the final partial page', async t => {
  const at = Date.UTC(2026, 11, 30);
  const pages = [], batches = [];
  const f = fixture(url => {
    assert.equal(url.searchParams.get('start_date'), '2026-12-20');
    assert.equal(url.searchParams.get('end_date'), '2026-12-21');
    const page = Number(url.searchParams.get('page'));
    pages.push(page);
    const results = Array.from({ length: page === 1740 ? 41 : 100 }, (_, i) => ({ id: (page - 1) * 100 + i + 1 }));
    return response(url, 200, line({ page, total_pages: 1740, total_results: 173941, results }));
  }, { at, exportDay: '2026-12-30' });
  f.store.requeue = (ids, before) => batches.push([ids.length, ids.at(-1), before]);
  const day = '2026-12-20', until = Date.UTC(2026, 11, 21);
  for (const page of [1, 500, 501, 1740]) {
    if (page !== 501) f.store.meta(CHANGE_CURSOR, { day, page });
    const worker = f.create(TOKEN);
    t.after(() => worker.stop());
    await worker.start();
    assert.equal(worker.status().error, undefined);
    assert.deepEqual(f.store.meta(CHANGE_CURSOR), page === 1740 ? { day: '2026-12-21', page: 1 } : { day, page: page + 1 });
    assert.deepEqual(worker.status().changeProgress, { day, completed: page, pages: 1740 });
    await worker.stop();
  }
  assert.deepEqual(pages, [1, 500, 501, 1740]);
  assert.deepEqual(batches, [[100, 100, until], [100, 50000, until], [100, 50100, until], [41, 173941, until]]);
});

test('change backlogs catch up at a bounded pace without starving details on a late tick', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(url => {
    if (!url.pathname.endsWith('/changes')) return response(url, 200, line(movie(7)));
    const page = Number(url.searchParams.get('page'));
    return response(url, 200, line({ page, total_pages: 1740, results: [{ id: page }] }));
  }, { exportDay: '2026-12-04' });
  f.store.requeue = () => {};
  f.store.meta(CHANGE_CURSOR, { day: '2026-12-01', page: 501 });
  f.store.seed([movie(7)]);
  const worker = f.create(TOKEN);
  t.after(() => worker.stop());
  await worker.start();
  let elapsed = 0;
  const advance = async ms => {
    elapsed += ms;
    f.setTime(TODAY + elapsed);
    t.mock.timers.tick(ms);
    await worker.start();
  };
  await advance(2500);
  assert.equal(f.checked.get(7).id, 7);
  assert.equal(f.requests.length, 2);
  await advance(10);
  assert.deepEqual(f.store.meta(CHANGE_CURSOR), { day: '2026-12-01', page: 503 });
  assert.equal(f.requests.length, 3);
  await advance(350);
  assert.equal(worker.status().nextAt, TODAY + 4510);
  assert.equal(f.requests.length, 3);
});

test('invalid change pages and rate limits preserve the high cursor for the next retry', async t => {
  const saved = { day: '2026-12-03', page: 1200 };
  const ok = { page: saved.page, total_pages: 1740, results: [{ id: 8 }] };
  let payload;
  const f = fixture(url => payload ? response(url, 200, line(payload)) : response(url, 429, '', { 'retry-after': '90' }),
    { exportDay: '2026-12-04' });
  const ids = [];
  f.store.requeue = batch => ids.push(...batch);
  f.store.meta(CHANGE_CURSOR, saved);
  for (payload of [{ ...ok, page: 1 }, { ...ok, total_pages: 999999 }, { ...ok, results: Array(101).fill({ id: 1 }) }, null]) {
    const worker = f.create(TOKEN);
    t.after(() => worker.stop());
    await worker.start();
    assert.match(worker.status().error, payload ? /变更列表分页异常/ : /请求受限/);
    assert.deepEqual(f.store.meta(CHANGE_CURSOR), saved);
    assert.deepEqual(ids, []);
    await worker.stop();
  }
  payload = ok;
  const blocked = f.create(TOKEN);
  t.after(() => blocked.stop());
  await blocked.start();
  assert.equal(blocked.status().nextAt, TODAY + 90000);
  assert.equal(f.requests.length, 4);
  await blocked.stop();
  f.setTime(TODAY + 90000);
  const restored = f.create(TOKEN);
  t.after(() => restored.stop());
  await restored.start();
  assert.deepEqual(ids, [8]);
  assert.deepEqual(f.store.meta(CHANGE_CURSOR), { ...saved, page: 1201 });
});

test('the importer queues old titles for alias enrichment only once per worker', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(url => response(url, 404), { exportDay: '2026-12-04' });
  const refreshes = [];
  f.store.queueTitleAliasRefresh = when => refreshes.push(when);
  f.store.seed([{ id: 1, popularity: 1 }, { id: 2, popularity: 2 }]);
  const worker = f.create(TOKEN);
  t.after(() => worker.stop());
  await worker.start();
  f.setTime(TODAY + 500);
  t.mock.timers.tick(500);
  await worker.start();
  assert.deepEqual(refreshes, [TODAY]);
  assert.equal(f.requests.length, 2);
});

test('stopping an in-flight detail request leaves its ID available after restart', async t => {
  const opened = Promise.withResolvers();
  const f = fixture((url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    opened.resolve(signal);
  }), { exportDay: '2026-12-04' });
  f.store.seed([{ id: 117, popularity: 1 }]);
  const worker = f.create(TOKEN);
  t.after(() => worker.stop());
  const task = worker.start();
  const signal = await opened.promise;
  await worker.stop();
  await task;
  assert.equal(signal.aborted, true);
  assert.deepEqual(f.store.pending(1, TODAY), [117]);
  assert.deepEqual(worker.status(), { configured: true, syncing: false });
});

test('released movies with otherwise complete metadata recheck only once the exact future release day arrives', async t => {
  const raw = movie(202, { status: 'Released', release_date: '2026-12-06' });
  const f = fixture(url => response(url, 200, line(raw)), { exportDay: '2026-12-04',
    normalizeMovie(item, at) { return at >= Date.parse(item.release_date) ? item : null; } });
  f.store.seed([{ id: 202, popularity: 1 }]);
  const worker = f.create(TOKEN);
  t.after(() => worker.stop());
  await worker.start();
  assert.equal(f.checked.get(202), null);
  assert.deepEqual(f.store.pending(1, TODAY), []);
  assert.deepEqual(f.store.pending(1, Date.parse(raw.release_date)), [202]);
  await worker.stop();

  f.setTime(Date.parse(raw.release_date));
  f.store.meta(EXPORT_DAY, '2026-12-06');
  const restored = f.create(TOKEN);
  t.after(() => restored.stop());
  await restored.start();
  assert.deepEqual(f.checked.get(202), raw);
  assert.deepEqual(f.store.pending(1, Date.parse(raw.release_date)), []);
  assert.equal(f.requests.length, 2);
});
