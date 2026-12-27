import { request as networkRequest, readText, validateUrl } from './network.mjs';
import { importConfig, validateConfig } from './config.mjs';
import { subscriptionWindow } from './import-repair.mjs';
import { createPlayability } from './playability.mjs';
import { createCatalog } from './catalog.mjs';

const META_KEY = 'source-maintenance-v1';
const PROBE_INTERVAL = 30 * 60 * 1000;
const UPDATE_INTERVAL = 6 * 60 * 60 * 1000;
const emptyConfig = () => ({ sources: [], platforms: [], parsers: [], subscriptions: [] });

function errorText(error) { return String(error?.message || '请求失败').slice(0, 300); }

function validAppleCms(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Number(body.code) === 0) return false;
  const list = body.list;
  const classes = body.class;
  const validList = Array.isArray(list) && list.every(item => item && typeof item === 'object' && item.vod_id != null && typeof item.vod_name === 'string');
  const validClass = Array.isArray(classes) && classes.every(item => item && typeof item === 'object' && item.type_id != null && typeof item.type_name === 'string');
  return (validList || validClass) && (list === undefined || validList) && (classes === undefined || validClass);
}

export function createSourceMaintenance({ store, catalog, initialSources = [], request = networkRequest, now = Date.now, logger = console,
  playability = createPlayability({ request, now }), backgroundMode = process.env.BACKGROUND_MODE }) {
  catalog ??= createCatalog({ request });
  const low = backgroundMode === 'low', probeInterval = low ? 60 * 60_000 : PROBE_INTERVAL;
  let backgroundJob = Promise.resolve();
  let saved;
  try { saved = JSON.parse(store.meta(META_KEY) || '{}'); } catch { saved = {}; }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) saved = {};
  const state = {
    lastProbe: Number(saved.lastProbe) || 0, lastUpdate: Number(saved.lastUpdate) || 0,
    sources: Object.assign(Object.create(null), saved.sources && typeof saved.sources === 'object' ? saved.sources : {}),
    subscriptions: Object.assign(Object.create(null), saved.subscriptions && typeof saved.subscriptions === 'object' ? saved.subscriptions : {}),
  };
  let probeJob = null;
  let probeStartedAt = 0;
  let updateJob = null;
  let probeTimer = null;
  let updateTimer = null;
  let started = false;
  let stopping = false;
  let activeRequests = 0;
  const waiting = [];
  const subscriptionObservers = new Set();
  const persist = () => store.setMeta(META_KEY, JSON.stringify(state));

  function status() {
    const config = store.config();
    const rows = (items, records, key) => items.map(item => {
      const previous = records[item.id];
      const current = previous?.[key] === item[key] ? previous : null;
      return {
        id: item.id, name: item.name, [key]: item[key],
        status: item.enabled === false ? 'disabled' : current?.status || 'unknown',
        latencyMs: current?.latencyMs ?? null, checkedAt: current?.checkedAt ?? 0, error: current?.error || '',
        ...(key === 'api' ? { failures: current?.failures || 0, firstFailureAt: current?.firstFailureAt || 0, retryAt: current?.retryAt || 0 } : {}),
        ...(key === 'url' ? { added: current?.added || 0, updated: current?.updated || 0, skipped: current?.skipped || 0, ...(current?.reason ? { reason: current.reason } : {}), ...(current?.httpStatus ? { httpStatus: current.httpStatus } : {}) } : {}),
      };
    });
    return structuredClone({ running: Boolean(probeJob || updateJob), lastProbe: state.lastProbe, lastUpdate: state.lastUpdate,
      backgroundMode: low ? 'low' : 'normal', probeIntervalMinutes: probeInterval / 60_000, updateIntervalMinutes: UPDATE_INTERVAL / 60_000,
      sources: rows(config.sources, state.sources, 'api'), subscriptions: rows(config.subscriptions || [], state.subscriptions, 'url') });
  }

  async function jsonRequest(value, maxBytes, repair = false) {
    if (activeRequests >= 2) await new Promise(resolve => waiting.push(resolve));
    else activeRequests++;
    let response;
    let timer;
    let expired = false;
    try {
      if (stopping) throw new Error('服务正在停止，本次请求已取消');
      const url = validateUrl(value);
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => { expired = true; response?.destroy(); reject(new Error('请求超时（8 秒）')); }, 8000);
      });
      const result = (async () => {
        response = await request(url, { timeout: 8000, headers: { Accept: 'application/json' } });
        if (expired) { response.destroy(); throw new Error('请求超时（8 秒）'); }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          const code = response.statusCode, limited = code === 429 || code === 403 && (String(response.headers?.['x-ratelimit-remaining']) === '0' || response.headers?.['retry-after'] !== undefined);
          response.destroy(); throw Object.assign(new Error(`请求返回 HTTP ${code}`), { httpStatus: code, reason: limited ? 'rate_limit' : code === 404 ? 'not_found' : code === 403 ? 'forbidden' : 'network' });
        }
        const raw = await readText(response, maxBytes);
        return repair ? raw : JSON.parse(raw);
      })();
      return await Promise.race([result, deadline]);
    } finally {
      clearTimeout(timer);
      const next = waiting.shift();
      if (next) next();
      else activeRequests--;
    }
  }

  async function checkApi(source, { playback = false } = {}) {
    const start = now();
    let error = '';
    try {
      const url = validateUrl(source.api);
      for (const key of ['ac', 'wd', 'ids', 't', 'pg']) url.searchParams.delete(key);
      url.searchParams.set('ac', 'list');
      const body = await jsonRequest(url, 4 * 1024 * 1024);
      if (!validAppleCms(body)) throw new Error('接口未返回有效的 AppleCMS list / class');
      if (playback) {
        const candidate = body.list?.find(video => String(video.vod_id ?? '').trim());
        if (stopping || !candidate || !catalog?.detail) throw new Error('接口没有可用于验证播放的影片');
        const detail = await catalog.detail({ ...store.config(), sources: [source] }, source.id, String(candidate.vod_id));
        if (stopping) throw new Error('影视源验证已停止');
        const media = detail.lines.flatMap(line => line.episodes).find(episode => ['hls', 'mp4'].includes(episode.type));
        if (!media || !(await playability.check(media)).playable) throw new Error('接口已响应，但样例影片未通过播放验证');
      }
    } catch (cause) { error = errorText(cause); }
    return { api: source.api, status: error ? 'error' : 'ok', latencyMs: Math.max(0, now() - start), checkedAt: now(), error,
      ...(playback ? { playable: !error } : {}) };
  }

  function availableConfig(config = store.config()) {
    return { ...config, sources: config.sources.filter(source => !(state.sources[source.id]?.api === source.api && state.sources[source.id].status === 'quarantined')) };
  }

  function quarantine(config) {
    const enabled = config.sources.filter(source => source.enabled !== false);
    if (!enabled.length || availableConfig(config).sources.some(source => source.enabled !== false)) return null;
    return {
      allSourcesQuarantined: true,
      failedSources: enabled.map(({ id, name }) => ({ source: id, name, error: state.sources[id].error || '等待重新检测' })),
      // Avoid polling indefinitely when many upstreams are offline.
      recovering: Boolean(probeJob) && now() - probeStartedAt < 20000,
    };
  }

  function dnsOutage() {
    const blocked = quarantine(store.config());
    // Older versions persisted only the error text. Recheck these endpoints
    // on startup without releasing them until an actual list request succeeds.
    return new Set(blocked?.failedSources.filter(row => ['不允许访问内网或保留地址', '域名未能通过系统或备用 DNS 解析到公网地址'].includes(row.error)).map(row => row.source));
  }

  async function runProbe(force, recover) {
    const sources = store.config().sources.filter(source => source.enabled !== false);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(low && !force ? 1 : 2, sources.length) }, async () => {
      while (cursor < sources.length && !stopping) {
        const source = sources[cursor++];
        const previous = state.sources[source.id]?.api === source.api ? state.sources[source.id] : null;
        if (!force && previous?.retryAt > now() && !recover?.has(source.id)) continue;
        const result = await checkApi(source);
        if (!store.config().sources.some(item => item.id === source.id && item.api === source.api && item.enabled !== false)) continue;
        const failures = result.status === 'ok' ? 0 : Math.min(1000, (Number.isSafeInteger(previous?.failures) && previous.failures >= 0 ? previous.failures : 0) + 1);
        const firstFailureAt = failures ? previous?.failures > 0 && Number.isFinite(previous.firstFailureAt) && previous.firstFailureAt >= 0 && previous.firstFailureAt <= now() ? previous.firstFailureAt : now() : 0;
        const isolated = failures >= 3 && now() - firstFailureAt >= 2 * PROBE_INTERVAL;
        state.sources[source.id] = { ...result, failures, firstFailureAt,
          status: isolated ? 'quarantined' : result.status,
          retryAt: isolated ? now() + Math.min(6 * 60 * 60_000, PROBE_INTERVAL * 2 ** Math.min(4, failures - 3)) : 0 };
      }
    }));
    if (!stopping) state.lastProbe = now();
    persist();
  }

  async function runUpdate(force) {
    const subscriptions = (store.config().subscriptions || []).filter(item => item.enabled !== false);
    for (const subscription of subscriptions) {
      if (stopping) break;
      const start = now();
      let previous = state.subscriptions[subscription.id]?.url === subscription.url ? state.subscriptions[subscription.id] : null;
      const owned = Object.assign(Object.create(null), previous?.owned || {});
      if (subscription.id === 'builtin-presets' && previous?.initialized !== true) {
        // 初始源缺失也保留删除记忆；已有自定义 API 与基线不一致时不会被接管。
        for (const source of initialSources) if (!Object.hasOwn(owned, source.id)) owned[source.id] = source.api;
        previous = { ...previous, url: subscription.url, owned, initialized: true };
        state.subscriptions[subscription.id] = previous;
        persist();
      }
      let added = 0;
      let updated = 0;
      let skipped = 0;
      let error = '';
      let reason, httpStatus, stage = 'fetch';
      try {
        const body = await jsonRequest(subscription.url, 1024 * 1024, true);
        stage = 'format';
        const window = subscriptionWindow(body, previous?.windowCursor || 0);
        const remote = importConfig(validateConfig(emptyConfig()), window.config).sources;
        stage = 'update';
        const snapshot = store.config();
        const activeSubscription = (snapshot.subscriptions || []).find(item => item.id === subscription.id);
        if (!activeSubscription || activeSubscription.enabled === false || activeSubscription.url !== subscription.url) throw new Error('订阅已变更或停用，本次结果未应用');
        const canonical = api => api.replace(/\/+$/, '');
        const eligible = source => {
          const current = snapshot.sources.find(item => item.id === source.id);
          if (Object.hasOwn(owned, source.id)) return current && current.enabled !== false && current.api === owned[source.id] && current.api !== source.api;
          return !current && !snapshot.sources.some(item => canonical(item.api) === canonical(source.api));
        };
        const candidates = [];
        let pageOffset = Number.isSafeInteger(previous?.pageOffset) && previous.pageOffset < remote.length ? previous.pageOffset : 0;
        while (pageOffset < remote.length && candidates.length < (low && !force ? 6 : 20)) {
          const source = remote[pageOffset++];
          if (eligible(source)) candidates.push(source);
        }
        const checked = new Map();
        let next = 0;
        // shortcut: 每次最多验证20个新地址；低负载自动更新最多6个，后续继续当前窗口。
        await Promise.all(Array.from({ length: Math.min(low && !force ? 1 : 2, candidates.length) }, async () => {
          while (!stopping && next < candidates.length) {
            const source = candidates[next++];
            checked.set(source.id, await checkApi(source, { playback: true }));
          }
        }));
        const latest = store.config();
        const currentSubscription = (latest.subscriptions || []).find(item => item.id === subscription.id);
        if (!currentSubscription || currentSubscription.enabled === false || currentSubscription.url !== subscription.url) throw new Error('订阅已变更或停用，本次结果未应用');
        const sources = latest.sources.map(source => ({ ...source }));
        for (const source of remote) {
          const current = sources.find(item => item.id === source.id);
          if (!Object.hasOwn(owned, source.id)) {
            if (current || sources.length >= 200 || sources.some(item => canonical(item.api) === canonical(source.api)) || checked.get(source.id)?.status !== 'ok') { skipped++; continue; }
            sources.push(source); owned[source.id] = source.api; added++;
            state.sources[source.id] = checked.get(source.id);
          } else if (!current || current.enabled === false || current.api !== owned[source.id]) {
            skipped++;
          } else if (current.api !== source.api) {
            if (checked.get(source.id)?.status !== 'ok') { skipped++; continue; }
            current.api = source.api; owned[source.id] = source.api; updated++;
            state.sources[source.id] = checked.get(source.id);
          }
        }
        store.setConfig(validateConfig({ ...latest, sources }));
        previous = { ...previous, discoveryCursor: 0, windowCursor: pageOffset >= remote.length ? window.nextCursor : previous?.windowCursor || 0,
          pageOffset: pageOffset >= remote.length ? 0 : pageOffset };
      } catch (cause) { error = errorText(cause); reason = cause?.reason || (stage === 'format' ? 'invalid' : 'network'); httpStatus = cause?.httpStatus; }
      state.subscriptions[subscription.id] = {
        url: subscription.url, status: error ? 'error' : 'ok', latencyMs: Math.max(0, now() - start), checkedAt: now(), error,
        ...(reason ? { reason } : {}), ...(httpStatus ? { httpStatus } : {}),
        owned: error ? previous?.owned || {} : owned, initialized: previous?.initialized === true,
        discoveryCursor: previous?.discoveryCursor || 0,
        windowCursor: previous?.windowCursor || 0, pageOffset: previous?.pageOffset || 0,
        added: error ? 0 : added, updated: error ? 0 : updated, skipped,
      };
      if (!stopping) for (const listener of subscriptionObservers) {
        try { listener(structuredClone({ id: subscription.id, name: subscription.name, ...state.subscriptions[subscription.id] })); }
        catch (cause) { logger.error?.('订阅检查监听失败', cause); }
      }
    }
    if (!stopping) state.lastUpdate = now();
    persist();
  }

  function probe({ force = true, recover } = {}) {
    if (stopping) return Promise.resolve(status());
    if (!probeJob) {
      probeStartedAt = now();
      const operation = () => stopping ? undefined : runProbe(force, recover);
      probeJob = (low && !force ? backgroundJob.then(operation) : operation()).finally(() => { probeJob = null; }).then(status);
      if (low && !force) backgroundJob = probeJob.catch(() => {});
    }
    return probeJob;
  }

  function update({ force = true } = {}) {
    if (stopping) return Promise.resolve(status());
    if (!updateJob) {
      const operation = () => stopping ? undefined : runUpdate(force);
      updateJob = (low && !force ? backgroundJob.then(operation) : operation()).finally(() => { updateJob = null; }).then(status);
      if (low && !force) backgroundJob = updateJob.catch(() => {});
    }
    return updateJob;
  }

  function schedule(kind) {
    if (!started) return;
    const probeMode = kind === 'probe';
    const interval = probeMode ? probeInterval : UPDATE_INTERVAL;
    const last = probeMode ? state.lastProbe : state.lastUpdate;
    const delay = last ? Math.max(0, Math.min(interval, last + interval - now())) : 0;
    const timer = setTimeout(async () => {
      try { await (probeMode ? probe({ force: false }) : update({ force: false })); }
      catch (error) { logger.error?.(`影视源${probeMode ? '探测' : '订阅更新'}失败：${errorText(error)}`); }
      finally { schedule(kind); }
    }, delay);
    timer.unref?.();
    if (probeMode) probeTimer = timer;
    else updateTimer = timer;
  }

  function start() {
    if (started) return;
    started = true; stopping = false;
    const recover = dnsOutage();
    if (recover.size) {
      void probe({ force: false, recover }).catch(error => logger.error?.('影视源恢复检测失败', errorText(error))).finally(() => schedule('probe'));
    } else schedule('probe');
    schedule('update');
  }

  async function stop() {
    started = false; stopping = true;
    clearTimeout(probeTimer); clearTimeout(updateTimer);
    await Promise.allSettled([probeJob, updateJob, backgroundJob].filter(Boolean));
  }

  return { status, probe, update, verify: checkApi, availableConfig, quarantine, start, stop,
    observeSubscriptions(listener) { if (typeof listener !== 'function') throw new TypeError('订阅监听必须是函数'); subscriptionObservers.add(listener); return () => subscriptionObservers.delete(listener); },
  };
}
