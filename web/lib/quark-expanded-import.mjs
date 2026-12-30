import { pipeline } from 'node:stream/promises';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { createGunzip } from 'node:zlib';
import { catalogTransportIssue, requestCatalogSource as networkRequest, readText } from './network.mjs';

const DAY = 86400000;
const HOUR = 3600000;
const RETRY = 60000;
const DETAIL_INTERVAL = 350;
const CHANGE_INTERVAL = 15000;
const CHANGE_CATCHUP_INTERVAL = 2000;
// /movie/changes can exceed the Discover API's 500 pages on bulk edits.
// Bound both the response and the saved cursor to two million changes/day.
const MAX_CHANGE_PAGES = 20000;
const SEED_BATCH = 1000;
const MAX_EXPORT_BYTES = 512 * 1024 * 1024;
const MAX_EXPORT_LINE = 16 * 1024;
const EXPORT_DAY = 'tmdb-expanded-export-day';
const CHECKPOINT_AT = 'tmdb-expanded-updated-at';
const RETRY_AT = 'tmdb-expanded-detail-retry-at';
const CHANGE_CURSOR = 'tmdb-expanded-change-cursor';
const dayOf = at => new Date(at).toISOString().slice(0, 10);
const nextDay = at => (Math.floor(at / DAY) + 1) * DAY;

function failure(message, retry = RETRY, status) {
  return Object.assign(new Error(message), { importRetry: retry, status });
}

function retryDelay(value, at) {
  const raw = String(value ?? '').trim();
  const wait = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - at;
  return Number.isSafeInteger(wait) && wait < Number.MAX_SAFE_INTEGER - at ? Math.max(1000, wait) : RETRY;
}

export function createQuarkExpandedImport({ store, token, request = networkRequest, normalizeMovie, now = Date.now } = {}) {
  const accessToken = typeof token === 'string' && /^[A-Za-z0-9._~-]{1,4096}$/.test(token.trim()) ? token.trim() : '';
  const shutdown = new AbortController();
  let exportDay = accessToken ? store.meta(EXPORT_DAY) : undefined;
  let updatedAt = accessToken ? store.meta(CHECKPOINT_AT) : undefined;
  let blockedUntil = accessToken ? Number(store.meta(RETRY_AT)) || 0 : 0;
  const trackChanges = !!accessToken && typeof store.requeue === 'function';
  let refreshTitleAliases = !!accessToken && typeof store.queueTitleAliasRefresh === 'function';
  let cursor = trackChanges ? store.meta(CHANGE_CURSOR) : undefined;
  let changeProgress;
  let exportAt = 0, changeAt = trackChanges ? 0 : Infinity, nextAt, timer, job;
  let started = false, pending = false, lastWasChange = false, exportError = '', detailError = '', changeError = '';

  async function seedDay(day) {
    const [year, month, date] = day.split('-');
    const url = 'https://files.tmdb.org/p/exports/movie_ids_' + month + '_' + date + '_' + year + '.json.gz';
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(240000)]);
    const response = await request(url, { signal, timeout: 20000, followRedirects: false, addressFallback: true });
    response.on('error', () => {});
    try {
      if (response.finalUrl && response.finalUrl !== url) throw new Error('地址异常');
      if ([403, 404].includes(response.statusCode)) return false;
      if (response.statusCode === 429) throw failure('TMDB 电影索引下载受限，稍后自动重试。', retryDelay(response.headers?.['retry-after'], now()));
      if (response.statusCode !== 200) throw new Error('下载失败');
      let bytes = 0, tail = '', batch = [], eligible = 0;
      const decoder = new TextDecoder('utf-8', { fatal: true });

      function add(line) {
        if (line.length > MAX_EXPORT_LINE) throw new Error('单行过长');
        if (!line.trim()) return;
        const row = JSON.parse(line);
        if (!Number.isSafeInteger(row?.id) || row.id <= 0 || row.adult !== false || row.video !== false) return;
        batch.push({ id: row.id, popularity: Number.isFinite(row.popularity) && row.popularity >= 0 ? row.popularity : 0 });
        eligible++;
      }

      await pipeline(response, createGunzip(), async chunks => {
        for await (const chunk of chunks) {
          signal.throwIfAborted();
          bytes += chunk.length;
          if (bytes > MAX_EXPORT_BYTES) throw new Error('片库过大');
          const lines = (tail + decoder.decode(chunk, { stream: true })).split('\n');
          tail = lines.pop();
          if (tail.length > MAX_EXPORT_LINE) throw new Error('单行过长');
          for (const line of lines) {
            add(line);
            if (batch.length === SEED_BATCH) {
              store.seed(batch);
              batch = [];
              await yieldTurn();
              signal.throwIfAborted();
            }
          }
        }
        add(tail + decoder.decode());
      }, { signal });
      signal.throwIfAborted();
      if (!eligible) throw new Error('片库没有有效影片');
      if (batch.length) store.seed(batch);
      const readyAt = now();
      store.meta(CHECKPOINT_AT, readyAt);
      store.meta(EXPORT_DAY, day);
      updatedAt = readyAt;
      exportDay = day;
      return true;
    } finally { response.destroy(); }
  }

  async function refreshExport(at) {
    const today = dayOf(at), yesterday = dayOf(at - DAY);
    exportAt = at + HOUR;
    try {
      if (exportDay >= today || await seedDay(today)) exportAt = nextDay(at);
      else if (!(exportDay >= yesterday) && !(await seedDay(yesterday))) throw new Error('TMDB 暂无可下载索引');
      exportError = '';
    } catch (error) {
      shutdown.signal.throwIfAborted();
      if (error.importRetry) exportAt = Math.max(exportAt, now() + error.importRetry);
      const issue = catalogTransportIssue(error);
      exportError = error.importRetry ? error.message : issue ? `TMDB 电影索引${issue}，稍后自动重试。` : 'TMDB 电影索引暂时无法更新，稍后自动重试。';
    }
  }

  async function readApi(path) {
    const url = 'https://api.themoviedb.org/3/movie/' + path;
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(15000)]);
    let response;
    try {
      response = await request(url, { signal, timeout: 10000, followRedirects: false, addressFallback: true,
        headers: { accept: 'application/json', authorization: 'Bearer ' + accessToken } });
      response.on('error', () => {});
      if (response.finalUrl && response.finalUrl !== url) throw new Error('地址异常');
      if (response.statusCode === 404) return null;
      if ([401, 403].includes(response.statusCode)) throw failure('TMDB API Read Access Token 无效或没有访问权限。', HOUR, 401);
      if (response.statusCode === 429) throw failure('TMDB 请求受限，稍后自动继续导入。', retryDelay(response.headers?.['retry-after'], now()), 429);
      if (response.statusCode !== 200) {
        const status = response.statusCode;
        if (Number.isInteger(status) && status >= 100 && status <= 599) throw failure(`TMDB 电影资料返回 HTTP ${status}，稍后自动重试。`);
        throw new Error('读取失败');
      }
      const raw = JSON.parse(await readText(response, 1024 * 1024));
      signal.throwIfAborted();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('格式异常');
      return raw;
    } catch (error) {
      shutdown.signal.throwIfAborted();
      if (error.importRetry) throw error;
      const issue = catalogTransportIssue(error);
      throw failure(issue ? `TMDB 电影资料${issue}，稍后自动重试。` : 'TMDB 电影数据暂时无法读取，稍后自动重试。');
    } finally { response?.destroy(); }
  }

  function pauseApi(error) {
    blockedUntil = now() + (error.importRetry || RETRY);
    if (error.status === 429) store.meta(RETRY_AT, blockedUntil);
  }

  async function refreshChanges(at) {
    const today = dayOf(at);
    const start = Date.parse(cursor?.day);
    if (!Number.isFinite(start) || dayOf(start) !== cursor.day ||
        !Number.isInteger(cursor?.page) || cursor.page < 1 || cursor.page > MAX_CHANGE_PAGES) {
      cursor = { day: today, page: 1 };
      store.meta(CHANGE_CURSOR, cursor);
    }
    if (cursor.day >= today) {
      changeAt = nextDay(at);
      return false;
    }

    const end = dayOf(start + DAY);
    const query = new URLSearchParams({ start_date: cursor.day, end_date: end, page: cursor.page });
    try {
      const raw = await readApi('changes?' + query);
      if (raw?.page !== cursor.page || !Array.isArray(raw.results) || raw.results.length > 100 ||
          !Number.isInteger(raw.total_pages) || raw.total_pages < 0 || raw.total_pages > MAX_CHANGE_PAGES) {
        throw failure('TMDB 影片变更列表分页异常，稍后自动重试。');
      }
      const ids = raw.results.map(row => row?.id).filter(id => Number.isSafeInteger(id) && id > 0);
      shutdown.signal.throwIfAborted();
      if (ids.length) store.requeue(ids, start + DAY);
      const checkpoint = cursor.page < raw.total_pages ? { day: cursor.day, page: cursor.page + 1 } : { day: end, page: 1 };
      store.meta(CHANGE_CURSOR, checkpoint);
      changeProgress = { day: cursor.day, completed: Math.min(cursor.page, raw.total_pages), pages: raw.total_pages };
      cursor = checkpoint;
      // Keep ordinary polls sparse. Catch up if behind by a day or more,
      // or if this day's remaining pages would take over an hour.
      const behind = end < today || (raw.total_pages - raw.page) * CHANGE_INTERVAL > HOUR;
      changeAt = cursor.day === today ? nextDay(at) : now() + (behind ? CHANGE_CATCHUP_INTERVAL : CHANGE_INTERVAL);
      changeError = '';
    } catch (error) {
      shutdown.signal.throwIfAborted();
      if (error.status === 429 || error.status === 401) pauseApi(error);
      changeAt = now() + (error.importRetry || RETRY);
      changeError = error.importRetry ? error.message : 'TMDB 影片变更暂时无法同步，稍后自动重试。';
    }
    return true;
  }

  async function tick() {
    const at = now();
    if (refreshTitleAliases) {
      store.queueTitleAliasRefresh(at);
      refreshTitleAliases = false;
    }
    if (at >= exportAt) await refreshExport(at);
    shutdown.signal.throwIfAborted();
    if (now() < blockedUntil) return Math.min(blockedUntil, exportAt);
    const [id] = store.pending(1, now());
    pending = id !== undefined;
    // A delayed timer must still leave a turn for a queued movie detail.
    if (!(pending && lastWasChange) && now() >= changeAt && await refreshChanges(now())) {
      lastWasChange = true;
      return Math.min(now() + DETAIL_INTERVAL, exportAt, changeAt);
    }
    lastWasChange = false;
    if (!pending) return Math.min(now() + RETRY, exportAt, changeAt);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('队列影片标识无效');

    let item, checkedAt, retryAt;
    try {
      const raw = await readApi(id + '?language=zh-CN&append_to_response=keywords,translations,alternative_titles');
      if (raw !== null && raw.id !== id) throw new Error('影片标识不一致');
      checkedAt = now();
      item = raw === null ? null : normalizeMovie(raw, checkedAt) ?? null;
      if (!item && raw?.status === 'Released' && /^\d{4}-\d{2}-\d{2}$/.test(raw.release_date)) {
        const releaseAt = Date.parse(raw.release_date);
        if (releaseAt > checkedAt && dayOf(releaseAt) === raw.release_date && normalizeMovie(raw, releaseAt)) retryAt = releaseAt;
      }
    } catch (error) {
      shutdown.signal.throwIfAborted();
      pauseApi(error);
      if (error.status !== 401) store.defer(id, blockedUntil);
      detailError = error.importRetry ? error.message : 'TMDB 电影详情暂时无法读取，稍后自动重试。';
      return Math.min(blockedUntil, exportAt);
    }
    shutdown.signal.throwIfAborted();
    store.finish(id, item, checkedAt, retryAt);
    detailError = '';
    return Math.min(now() + DETAIL_INTERVAL, exportAt, changeAt);
  }

  function launch() {
    timer = undefined;
    nextAt = undefined;
    if (shutdown.signal.aborted) return;
    job = tick().catch(() => {
      if (shutdown.signal.aborted) return;
      detailError = '电影索引暂时无法保存，稍后自动重试。';
      return now() + RETRY;
    }).then(at => {
      if (shutdown.signal.aborted) return;
      nextAt = at;
      timer = setTimeout(launch, Math.max(0, Math.min(at - now(), 0x7fffffff)));
      timer.unref?.();
    }).finally(() => { job = undefined; });
    return job;
  }

  return {
    start() {
      if (!accessToken || shutdown.signal.aborted) return;
      if (started) return job;
      started = true;
      return launch();
    },
    async stop() {
      shutdown.abort();
      clearTimeout(timer);
      nextAt = undefined;
      pending = false;
      await job;
    },
    status() {
      const error = detailError || exportError || changeError;
      return { configured: !!accessToken, syncing: !!job || pending,
        ...(changeProgress ? { changeProgress: { ...changeProgress } } : {}),
        ...(error ? { error } : {}), ...(updatedAt === undefined ? {} : { updatedAt }), ...(nextAt === undefined ? {} : { nextAt }) };
    },
  };
}
