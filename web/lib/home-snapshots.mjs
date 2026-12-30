import { createHash } from 'node:crypto';

const MINUTE = 60_000;
const MAX_AGE = 24 * 60 * MINUTE;
const MAX_PAGES = 16;
const MAX_PERSISTED_BYTES = 4 * 1024 * 1024;
const deferred = () => Object.assign(new Error('本轮片库查询时间已到'), { code: 'BROWSE_DEFERRED' });
const sourceInfo = ({ id, name }) => ({ source: id, name });

// Each raw page is shared by the local country/platform/sort projections.
// Never persist source URLs, playback lines, errors, or restricted pages.
function restore(entry, store) {
  if (!store || !entry.disk) return;
  const raw = store.meta(entry.disk);
  if (!raw || raw.length > MAX_PERSISTED_BYTES) return;
  const saved = JSON.parse(raw);
  if (saved.key !== entry.digest || !Array.isArray(saved.rows)) return;
  const rows = new Map(saved.rows.map(row => [row.id, row]));
  for (const [i, source] of entry.sources.entries()) {
    const row = rows.get(source.id), now = Date.now();
    if (!row || !Number.isSafeInteger(row.at) || row.at <= now - MAX_AGE || row.at > now ||
      !Array.isArray(row.items) || !row.items.length || !row.items.every(item => item?.category === entry.category &&
        item.source === source.id && !item.lines && Array.isArray(item.genres) && Array.isArray(item.countries))) continue;
    entry.results[i] = { source, items: row.items, hasMore: row.hasMore === true, at: row.at };
    entry.ready = true;
  }
}

function persist(entry, store) {
  if (!store || !entry.disk) return;
  const rows = entry.results.filter(row => row?.items?.length).map(({ source, items, hasMore, at }) => ({ id: source.id, items, hasMore, at }));
  if (!rows.length) return;
  const raw = JSON.stringify({ key: entry.digest, rows });
  if (Buffer.byteLength(raw) <= MAX_PERSISTED_BYTES) store.setMeta(entry.disk, raw);
}

export function createHomeSnapshots({ store, getConfig, logger, fromSources }) {
  const pages = new Map(), jobs = new Set();
  let wake, wakeAt = Infinity, stopped = false;
  function cancelWake() {
    clearTimeout(wake);
    wakeAt = Infinity;
  }
  function remove(entry) {
    if (pages.get(entry.key) === entry) pages.delete(entry.key);
    entry.controller?.abort(deferred());
  }
  function reset() {
    cancelWake();
    for (const entry of pages.values()) remove(entry);
  }
  function current(entry) {
    return !stopped && pages.get(entry.key) === entry && (!getConfig || entry.matches(getConfig()));
  }
  // Only recently visited pages are maintained. One background page at
  // a time, two sequential readers per page, with a pause between rounds.
  function schedule() {
    if (stopped || jobs.size) return;
    const now = Date.now();
    const next = [...pages.values()].filter(page => page.visited + 30 * MINUTE > now)
      .sort((a, b) => a.due - b.due)[0];
    if (!next || next.due >= wakeAt) return;
    cancelWake();
    wakeAt = next.due;
    wake = setTimeout(() => {
      wakeAt = Infinity;
      if (!current(next)) remove(next);
      else if (next.visited + 30 * MINUTE > Date.now()) return start(next);
      schedule();
    }, Math.max(1000, next.due - now));
    wake.unref?.();
  }
  async function refresh(entry, signal, notify) {
    const { sources } = entry;
    const all = sources.map((_, i) => i);
    if (!entry.remaining.length) entry.attempts = all.map(() => 0);
    const indices = entry.remaining.length ? entry.remaining : all;
    const started = new Set(), retry = [];
    // A warm page changes atomically at the end of the round. On a cold
    // page progressive clients can already display the first healthy source.
    const warm = entry.ready && !entry.waitingUntil;
    const results = warm ? entry.results.slice() : entry.results;
    let updated = false;
    await fromSources(indices, i => {
      started.add(i);
      entry.attempts[i]++;
      return entry.load(sources[i], signal, entry.partial.get(i));
    }, (row, position) => {
      const i = indices[position], old = results[i], source = sources[i];
      if ((row.deferred || row.error?.code === 'BROWSE_DEFERRED') && entry.attempts[i] < 3) {
        retry.push(i);
        if (row.partialPages) entry.partial.set(i, row.partialPages);
      } else entry.partial.delete(i);
      // Do not turn a temporary timeout, incomplete subcategory or empty
      // response into the disappearance of a working source on this page.
      if (!old?.items?.length || old.at <= Date.now() - MAX_AGE || row.items?.length && !row.error && !row.deferred) {
        results[i] = { source, items: row.items || [], hasMore: row.hasMore, error: row.error, at: Date.now() };
        if (row.items?.length) updated = true;
      }
      if (!warm) entry.snapshot = undefined;
      notify();
    }, signal, 2);
    if (!current(entry)) return;
    entry.results = results;
    entry.snapshot = undefined;
    entry.remaining = [...indices.filter(i => !started.has(i)), ...retry];
    const available = results.some(row => row?.items?.length);
    // A cold round can spend its entire budget on a few stalled sources.
    // Give untouched sources one prompt round before declaring an empty page.
    entry.waitingUntil = !entry.ready && !available && entry.remaining.length ? Date.now() + 16_000 : 0;
    entry.ready = true;
    entry.due = Date.now() + (entry.waitingUntil ? 1000 : entry.remaining.length ? 15_000 : available ? 10 * MINUTE : MINUTE);
    if (updated) persist(entry, store);
  }
  function start(entry) {
    cancelWake();
    const controller = entry.controller = new AbortController();
    const timer = setTimeout(() => controller.abort(deferred()), 15_000);
    let notify;
    entry.first = new Promise(resolve => { notify = resolve; });
    const job = entry.job = refresh(entry, controller.signal, notify).catch(() => {
      entry.due = Date.now() + MINUTE;
      logger?.warn?.('首页片库后台更新失败，已保留上次列表');
    }).finally(() => {
      clearTimeout(timer);
      jobs.delete(job);
      entry.controller = entry.job = undefined;
      schedule();
    });
    jobs.add(job);
  }
  return {
    reset,
    pages,
    async stop() { stopped = true; reset(); await Promise.all(jobs); },
    async read({ key, category, sources, disk, matches, load, format, progressive }) {
      if (stopped) throw Object.assign(new Error('片库服务已停止'), { status: 503 });
      let entry = pages.get(key);
      if (entry && (entry.sources.length !== sources.length || entry.visited + MAX_AGE <= Date.now())) {
        remove(entry); entry = undefined;
      }
      if (!entry) {
        if (pages.size >= MAX_PAGES) {
          const oldest = [...pages.values()].find(page => !page.job);
          if (!oldest) throw Object.assign(new Error('正在加载的请求过多，请稍后重试'), { status: 503 });
          remove(oldest);
        }
        entry = { key, category, sources, disk, matches, load, results: [], partial: new Map(), remaining: [], ready: false,
          due: Date.now(), digest: disk && createHash('sha256').update(key).digest('hex') };
        try { restore(entry, store); }
        catch { logger?.warn?.('首页片库快照无法读取，将重新获取'); }
      }
      entry.visited = Date.now();
      pages.delete(key); pages.set(key, entry);
      if (!entry.ready && !entry.job) start(entry);
      if (!entry.ready) {
        if (progressive) {
          let timer;
          try { await Promise.race([entry.job, entry.first, new Promise(resolve => { timer = setTimeout(resolve, 150); })]); }
          finally { clearTimeout(timer); }
        } else await entry.job;
      } else schedule();
      const result = format(entry.results.filter(Boolean), entry);
      const waiting = progressive && entry.waitingUntil > Date.now() && !entry.results.some(row => row?.items?.length);
      const complete = entry.ready && !waiting;
      const pending = waiting ? entry.remaining.map(i => sourceInfo(sources[i])) : complete ? [] : sources.filter((_, i) => !entry.results[i]).map(sourceInfo);
      return structuredClone({ ...result, complete, pendingSources: pending, deferredSources: [] });
    },
  };
}
