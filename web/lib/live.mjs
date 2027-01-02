import { createHash } from 'node:crypto';
import { IPTV_URL, iptvRequest, iptvUrl } from './iptv.mjs';
import { createGuide } from './iptv-guide.mjs';
import { request as networkRequest, readText, validateUrl } from './network.mjs';
import { createPlayability } from './playability.mjs';

const failure = (message, status = 502) => Object.assign(new Error(message), { status });
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const PLAYLISTS_KEY = 'live-playlists-v1';
const PLAYLIST_AGE = 24 * 60 * 60_000;
const PLAYLIST_LIMIT = 5000;
const PLAYLIST_BYTES = 24 * 1024 * 1024;
const HEALTH_LIMIT = 40_000;
const HEALTH_AGE = 6 * 60 * 60_000;
const PROBE_INTERVAL = 5000;
const MANUAL_RETRY_INTERVAL = 15_000;
const isManager = source => Boolean(IPTV_URL && source?.id === 'iptv-manager' && source.url === IPTV_URL);
function enabledSources(config) {
  const sources = config.liveSources || [];
  const manager = sources.find(source => source.id === 'iptv-manager');
  if (manager) return manager.enabled !== false && isManager(manager) ? [manager] : [];
  return sources.filter(source => source.enabled !== false);
}
const adultChannel = /成人|情色|伦理|三级|限制级|\badult\b|\bxxx\b/i;
const stableId = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
// Only exact main-channel names may join different providers' TVG identifiers.
// Provincial news, international and specialty channels must remain separate.
const stations = new Map([
  ['安徽', 'Anhui'], ['北京', 'BeijingSatellite'], ['重庆', 'Chongqing'], ['东方', 'Dragon'],
  ['东南', 'Southeast'], ['甘肃', 'Gansu'], ['广东', 'Guangdong'], ['广西', 'Guangxi'],
  ['贵州', 'Guizhou'], ['海南', 'Hainan'], ['河北', 'Hebei'], ['河南', 'Henan'], ['黑龙江', 'Heilongjiang'],
  ['湖北', 'Hubei'], ['湖南', 'Hunan'], ['吉林', 'Jilin'], ['江苏', 'Jiangsu'], ['江西', 'Jiangxi'],
  ['辽宁', 'Liaoning'], ['内蒙古', 'InnerMongolia'], ['宁夏', 'Ningxia'], ['青海', 'Qinghai'],
  ['山东', 'Shandong'], ['山西', 'Shanxi'], ['陕西', 'Shaanxi'], ['四川', 'Sichuan'], ['天津', 'Tianjin'],
  ['西藏', 'Tibet'], ['新疆', 'Xinjiang'], ['云南', 'Yunnan'], ['浙江', 'Zhejiang'],
]);
const satellites = new Map();
for (const [region, roman] of stations) {
  const name = region + '卫视', channel = { name, id: stableId(roman + 'TV.cn') };
  for (const label of [name, roman + 'TV', roman + 'SatelliteTV']) satellites.set(normalize(label), channel);
}
function satellite(name) {
  const key = normalize(name).replace(/衛視/g, '卫视').replace(/(?:[-_·]?(?:高清|超清|标清|fhd|hd|sd|uhd|4k|1080[pi]|720p)|\((?:\d+[pi]|hd|sd)\)|\[(?:geo-blocked|not24\/7)\])+$/i, '');
  return satellites.get(key);
}

function channelCategory(channel) {
  const name = channel.name || '', group = channel.group || '';
  if (/卫视|satellite/i.test(name + ' ' + group)) return '卫视';
  if (/CCTV[\s-]*14(?:\D|$)|少儿|卡通|kids|children/i.test(name + ' ' + group)) return '少儿';
  if (/CCTV[\s-]*5(?:\D|$)|体育|sports?/i.test(name + ' ' + group)) return '体育';
  if (/地方/.test(group) && !/^CCTV|^CGTN|^CETV/i.test(name)) return '地方';
  if (/CGTN|CETV|CCTV[\s-]*13(?:\D|$)|新闻|教育|news|education/i.test(name + ' ' + group)) return '新闻·教育';
  if (/^CCTV|央视|央视频道/i.test(name + ' ' + group)) return '央视';
  return /地方|local|省|市|县/i.test(group) ? '地方' : '其他';
}

function trustedEvidence(record) {
  const output = {}, value = record?.quality;
  const metrics = record?.metrics;
  if (metrics && [1, 2].includes(metrics.samples) && Number.isSafeInteger(metrics.sampleMs) && metrics.sampleMs > 0 && metrics.sampleMs <= 8000
    && Number.isSafeInteger(metrics.kbps) && metrics.kbps >= 0 && metrics.kbps <= 262144) {
    output.metrics = { samples: metrics.samples, sampleMs: metrics.sampleMs, kbps: metrics.kbps, unstable: metrics.unstable === true,
      latencyMs: Number.isSafeInteger(metrics.latencyMs) && metrics.latencyMs >= 0 ? metrics.latencyMs : metrics.sampleMs };
  }
  if (value && ['manifest', 'bitstream'].includes(value.source) && Number.isSafeInteger(value.width) && value.width >= 32 && value.width <= 8192 && Number.isSafeInteger(value.height) && value.height >= 32 && value.height <= 4320) {
    output.quality = { width: value.width, height: value.height, source: value.source, ...(Number.isSafeInteger(value.bandwidth) && value.bandwidth > 0 && value.bandwidth <= 200_000_000 ? { bandwidth: value.bandwidth } : {}) };
  }
  if (typeof record?.playbackUrl === 'string' && record.playbackUrl.length <= 8192) try { output.playbackUrl = validateUrl(record.playbackUrl).href; } catch { /* 存储中的派生地址不能绕过公网限制。 */ }
  return output;
}

function lineCost(stream) {
  const metrics = stream.metrics;
  if (!metrics) return 1;
  // The byte samples include request latency. Compare broad speed classes
  // rather than treating a short burst as the sustained connection bitrate.
  const ms = metrics.sampleMs / metrics.samples;
  return (metrics.unstable ? 6 : 0) + (ms >= 1500 ? 4 : ms >= 600 ? 2 : 0)
    + (metrics.samples < 2 ? 1 : 0) + (metrics.latencyMs >= 4000 ? 1 : 0);
}

// Derive feed type from the canonical channel and actual line, never a
// subscription flag, a query parameter or an index in a merged playlist.
function feedType(channel, stream) {
  if (stream.source === 'iptv-manager' || channel.name !== '湖南卫视' || (stream.channelName ?? channel.name) !== channel.name) return;
  const matches = value => {
    const url = validateUrl(value);
    return (url.hostname === 'mgtv.com' || url.hostname.endsWith('.mgtv.com')) && url.pathname.includes('HNWSZGST');
  };
  try {
    if (matches(stream.url) && (!stream.playbackUrl || stream.playbackUrl === stream.url || matches(stream.playbackUrl))) return 'stationFeed';
  } catch { return; }
}

const feedRank = stream => stream.stationFeed ? 1 : 0;
const feedFirst = (a, b) => feedRank(b) - feedRank(a);
const healthyFeedRank = stream => stream.penalized || stream.metrics?.unstable ? 0 : feedRank(stream);

function fairChannels(channels) {
  const buckets = new Map(['卫视', '地方', '新闻·教育', '体育', '少儿', '央视', '其他'].map(category => [category, []]));
  for (const channel of channels) buckets.get(channelCategory(channel)).push(channel);
  const ordered = [], groups = [...buckets.values()];
  for (let row = 0; row < Math.max(0, ...groups.map(group => group.length)); row++) for (const group of groups) if (group[row]) ordered.push(group[row]);
  return ordered;
}

function channelUrl(source, value) {
  if (!isManager(source)) return validateUrl(value);
  const url = iptvUrl(value);
  if (/^\/(?:assets|logo-cache|logo-pack)\//.test(url.pathname) || /\.(?:flv|mp4)$/i.test(url.pathname))
    throw failure('非直播线路');
  return url;
}
function logoUrl(source, value) {
  if (!value || typeof value !== 'string' || value.length > 2048) return '';
  try {
    const url = isManager(source) ? iptvUrl(value) : validateUrl(value);
    if (isManager(source) && url.origin === new URL(IPTV_URL).origin &&
      !/^\/(?:logo-cache|logo-pack)\//.test(url.pathname)) return '';
    return url.href;
  } catch { return ''; }
}
function guideKey(id) {
  return typeof id === 'string' && id.length <= 200 && !/[\u0000-\u001f]/.test(id) ? id : '';
}

// The manager rotates sports events daily. Keep existing station numbers even
// when rows move; recycle numbers of departed events instead of growing forever.
function numberChannels(rows, previous = []) {
  const active = new Set(rows.map(row => row.id)), allocated = new Map(), used = new Set();
  for (const { id, number } of previous) {
    if (!active.has(id) || allocated.has(id) || !Number.isInteger(number) ||
      number < 1 || number > PLAYLIST_LIMIT || used.has(number)) continue;
    allocated.set(id, number);
    used.add(number);
  }
  let next = 1;
  for (const row of rows) {
    if (!allocated.has(row.id)) {
      while (used.has(next)) next++;
      allocated.set(row.id, next++);
    }
    row.number = allocated.get(row.id);
  }
}

function safeCachedChannels(rows, source) {
  if (!Array.isArray(rows)) return [];
  const channels = [];
  for (const row of rows.slice(0, PLAYLIST_LIMIT)) {
    if (!row || typeof row !== 'object' || !/^[a-f0-9]{24}$/.test(row.id) ||
      typeof row.name !== 'string' || !row.name.trim() || row.name.length > 200 ||
      typeof row.group !== 'string' || row.group.length > 100 || /[\u0000-\u001f]/.test(row.name + row.group) ||
      adultChannel.test(row.name + ' ' + row.group) || !Array.isArray(row.streams) || row.streams.length !== 1) continue;
    const stream = row.streams[0];
    if (!stream || stream.source !== source.id || typeof stream.url !== 'string' || stream.url.length > 8192) continue;
    try {
      const url = channelUrl(source, stream.url);
      const logo = logoUrl(source, row.logo);
      const station = satellite(row.name);
      channels.push({ id: station?.id || row.id, name: station?.name || row.name, group: row.group, logo,
        ...(isManager(source) ? { guideId: guideKey(row.guideId), number: row.number } : {}),
        streams: [{ url: url.href, type: /\.mp4$/i.test(url.pathname) ? 'mp4' : 'hls', name: source.name, source: source.id }] });
    } catch { /* 持久化列表必须重新经过公网链接校验，不能作为任意 URL 代理。 */ }
  }
  if (isManager(source)) numberChannels(channels, channels);
  return channels;
}

export function parsePlaylist(body, source) {
  if (!body.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) throw failure('直播源不是有效的 M3U 播放列表');
  const channels = [];
  let info;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXTINF:')) {
      const attributes = Object.fromEntries([...line.matchAll(/([\w-]+)="([^"]*)"/g)].map(match => [match[1], match[2]]));
      let quoted = false, comma = -1;
      for (let i = 0; i < line.length; i++) { if (line[i] === '"') quoted = !quoted; else if (line[i] === ',' && !quoted) { comma = i; break; } }
      info = { attributes, name: (comma < 0 ? '' : line.slice(comma + 1)).trim() || attributes['tvg-name'] || '' };
      continue;
    }
    if (!line || line.startsWith('#') || !info) continue;
    const { attributes, name } = info; info = undefined;
    if (!name || name.length > 200 || adultChannel.test(`${name} ${attributes['group-title'] || ''}`)) continue;
    try {
      const url = channelUrl(source, new URL(line, source.url).href);
      const tvg = (attributes['tvg-id'] || '').replace(/@[^@]+$/, '');
      const cleanName = name.replace(/\s*(?:\((?:\d+p|\d+i|HD|SD)\)|\[(?:Geo-blocked|Not 24\/7)\])\s*$/gi, '').trim();
      if (!cleanName) continue;
      const group = String(attributes['group-title'] || (/^CCTV|^央视/i.test(tvg || name) ? '央视' : /CGTN|CETV/i.test(tvg || name) ? '新闻·教育' : /卫视|SatelliteTV/i.test(tvg || name) ? '卫视' : '地方及其他')).slice(0, 100);
      const cctv = /^CCTV[\s_-]*(\d{1,2})(\+|plus)?(?:[\s_-]*(?:综合|财经|综艺|中文国际|体育(?:赛事)?|电影|国防军事|军事|电视剧|纪录|科教|戏曲|社会与法|新闻|少儿|音乐|奥林匹克|农业农村|农业|高清|HD|FHD|UHD))*$/i.exec(cleanName);
      const identity = cctv && Number(cctv[1]) >= 1 && Number(cctv[1]) <= 17 ? `CCTV${Number(cctv[1])}${cctv[2] ? 'Plus' : ''}.cn` : tvg && !/^\d+$/.test(tvg) ? tvg : `${normalize(cleanName)}:${normalize(group)}`;
      const station = satellite(cleanName);
      // Separate matches with the same XMLTV ID but distinct language/commentary tracks.
      const id = station?.id || stableId(isManager(source) && !cctv ? JSON.stringify([normalize(cleanName), tvg]) : identity);
      const logo = logoUrl(source, attributes['tvg-logo']);
      channels.push({ id, ...(isManager(source) ? { guideId: guideKey(attributes['tvg-id']) } : {}), name: station?.name || cleanName, group, logo, streams: [{ url: url.href, type: /\.mp4$/i.test(url.pathname) ? 'mp4' : 'hls', name: source.name, source: source.id }] });
      if (channels.length >= (isManager(source) ? PLAYLIST_LIMIT : 2000)) break;
    } catch { /* 跳过不支持的协议及订阅授权范围外的地址。 */ }
  }
  return channels;
}

// Catalogs retain the original line order. Playback resolves the opaque line ID
// against the current server-side playlist, including any signed variant URL.
export function liveCatalog(result) {
  return {
    ...result,
    channels: result.channels.map(channel => ({
      ...channel,
      streams: channel.streams.map(stream => {
        const { url, playbackUrl, stationFeed, programFeed, ...line } = stream;
        const feed = feedType(channel, stream);
        if (feed) line[feed] = true;
        return line;
      }),
    })),
  };
}

export function createLive({ store, request = networkRequest, now = Date.now, logger = console,
  backgroundMode = process.env.BACKGROUND_MODE,
  playability = createPlayability({ request, now }), managedRequest = iptvRequest,
  managedPlayability = createPlayability({ request: managedRequest, validate: iptvUrl, now }) } = {}) {
  const guide = createGuide({ url: IPTV_URL + 'playback.xml', request: managedRequest, now, logger });
  const lowBackground = backgroundMode === 'low';
  const probeInterval = lowBackground ? 60_000 : PROBE_INTERVAL;
  let cache, probeJob, timer, started = false, stopping = false;
  let retryAfter = 0;
  let loading = 0; const loadWaiting = [];
  let health = { sources: {}, streams: {}, cursor: 0, lastProbe: 0 };
  const playlists = new Map();
  const targeted = new Map(), retries = new Map(), penalties = new Map();
  let latestSources = new Map(), playlistsChanged = false;
  try {
    const text = store?.meta('live-health');
    if (text) {
      if (typeof text !== 'string' || Buffer.byteLength(text) > 64 * 1024 * 1024) throw failure('直播探测记录过大');
      const saved = JSON.parse(text); health = { ...health, ...saved };
      health.cursor = Number.isSafeInteger(saved.cursor) && saved.cursor >= 0 ? saved.cursor : 0;
      health.lastProbe = Number.isFinite(saved.lastProbe) && saved.lastProbe >= 0 && saved.lastProbe <= now() ? saved.lastProbe : 0;
      const fromManager = store?.config?.().liveSources?.some(isManager);
      health.streams = Object.fromEntries(Object.entries(saved.streams || {}).slice(0, HEALTH_LIMIT).flatMap(([url, record]) => {
        try {
          if (url.length > 8192 || !['ok', 'error'].includes(record?.status) || !Number.isFinite(record.checkedAt) || record.checkedAt < 0 || record.checkedAt > now()) return [];
          if (fromManager) iptvUrl(url);
          else validateUrl(url);
          const evidence = trustedEvidence(record);
          // Pre-upgrade probes pinned a single variant, which can expire or
          // overload the player even while the original master is healthy.
          if (!evidence.metrics && evidence.playbackUrl !== url) delete evidence.playbackUrl;
          return [[url, { status: record.status, checkedAt: record.checkedAt, ...(record.error ? { error: String(record.error).slice(0, 300) } : {}), ...evidence }]];
        } catch { return []; }
      }));
      if (!health.sources || typeof health.sources !== 'object' || Array.isArray(health.sources)) health.sources = {};
    }
  } catch (error) { logger.error('直播探测记录无法读取', error); }
  try {
    const saved = store?.meta(PLAYLISTS_KEY);
    if (saved) {
      if (typeof saved !== 'string' || Buffer.byteLength(saved) > 32 * 1024 * 1024) throw failure('保存的直播列表过大');
      const records = JSON.parse(saved);
      if (!records || typeof records !== 'object' || Array.isArray(records)) throw failure('保存的直播列表格式不正确');
      let remaining = PLAYLIST_LIMIT;
      for (const [id, record] of Object.entries(records).sort((a, b) => (b[1]?.checkedAt || 0) - (a[1]?.checkedAt || 0))) {
        if (!remaining) { playlistsChanged = true; continue; }
        if (!record || typeof record.url !== 'string' || record.url.length > 8192 || !Number.isFinite(record.checkedAt) ||
          record.checkedAt > now() || now() - record.checkedAt > PLAYLIST_AGE) { playlistsChanged = true; continue; }
        try { if (!isManager({ id, url: record.url })) validateUrl(record.url); } catch { playlistsChanged = true; continue; }
        const rows = Array.isArray(record.channels) ? record.channels.slice(0, remaining) : [];
        const channels = safeCachedChannels(rows, { id, name: '', url: record.url });
        if (channels.length) playlists.set(id, { url: record.url, checkedAt: record.checkedAt, channels });
        remaining -= channels.length;
        if (!channels.length || channels.length !== record.channels?.length) playlistsChanged = true;
      }
    }
  } catch (error) { playlistsChanged = true; logger.error('最近可用直播列表无法读取', error); }
  function persistPlaylists() {
    let remaining = PLAYLIST_LIMIT, bytes = PLAYLIST_BYTES;
    for (const [id, record] of [...playlists].sort((a, b) => b[1].checkedAt - a[1].checkedAt)) {
      if (!remaining) { playlists.delete(id); continue; }
      const kept = [];
      bytes -= Buffer.byteLength(JSON.stringify({ id, url: record.url, checkedAt: record.checkedAt })) + 32;
      for (const channel of record.channels.slice(0, remaining)) {
        const size = Buffer.byteLength(JSON.stringify(channel)) + 2;
        if (size > bytes) continue;
        kept.push(channel); bytes -= size;
      }
      record.channels = kept;
      if (!kept.length) { playlists.delete(id); continue; }
      remaining -= record.channels.length;
    }
    store?.setMeta(PLAYLISTS_KEY, JSON.stringify(Object.fromEntries(playlists)));
    playlistsChanged = false;
  }
  function prunePlaylists(sources) {
    latestSources = new Map(sources.map(source => [source.id, source]));
    for (const [id, record] of playlists) {
      if (latestSources.get(id)?.url !== record.url || record.checkedAt > now() || now() - record.checkedAt > PLAYLIST_AGE) {
        playlists.delete(id); playlistsChanged = true; cache = undefined;
      }
    }
    if (playlistsChanged) persistPlaylists();
  }
  function currentSource(source) {
    const configured = store?.config ? store.config().liveSources?.find(item => item.id === source.id && item.enabled !== false) : latestSources.get(source.id);
    return configured?.url === source.url && latestSources.get(source.id)?.url === source.url;
  }
  const persist = () => store?.setMeta('live-health', JSON.stringify(health));
  function merge(results) {
    const channels = new Map(), failedSources = [];
    for (const result of results) {
      if (!result) continue;
      if (result.error) failedSources.push(result.error);
      for (const channel of result.channels) {
        if (!channels.has(channel.id)) channels.set(channel.id, { ...channel, streams: [] });
        const target = channels.get(channel.id);
        if (channel.streams[0]?.source === 'iptv-manager') {
          target.groups ??= [];
          for (const group of channel.groups || [channel.group]) if (!target.groups.includes(group)) target.groups.push(group);
          if (!target.guideId && channel.guideId) target.guideId = channel.guideId;
        }
        for (const stream of channel.streams) {
          if (target.streams.some(existing => existing.url === stream.url)) continue;
          // A station may have both a regular feed and a separately labelled event feed.
          // Keep the original labels across both the playlist and cross-provider merges.
          const name = stream.channelName ?? channel.name, group = stream.group ?? channel.group;
          const line = { ...stream, id: stream.id || stableId(stream.url),
            ...(name !== target.name ? { channelName: name } : {}), ...(group !== target.group ? { group } : {}) };
          delete line.stationFeed;
          delete line.programFeed;
          const feed = feedType(target, line);
          if (feed) line[feed] = true;
          target.streams.push(line);
        }
        if (!target.logo && channel.logo) target.logo = channel.logo;
      }
    }
    return { channels: [...channels.values()], failedSources };
  }
  const view = result => {
    const copy = structuredClone(result);
    const managed = isManager(latestSources.get('iptv-manager')), time = now();
    for (const channel of copy.channels) {
      if (managed) {
        Object.assign(channel, guide.current(channel.guideId, time));
        delete channel.guideId;
      }
      channel.category = channelCategory(channel);
      for (const stream of channel.streams) {
        const record = health.streams[stream.url];
        stream.status = record && record.checkedAt <= now() && now() - record.checkedAt < HEALTH_AGE ? record.status : 'unknown';
        if (stream.status === 'ok') Object.assign(stream, trustedEvidence(record));
        if (managed) delete stream.playbackUrl;
        if (stream.playbackUrl && stream.url !== stream.playbackUrl && !feedType(channel, stream)) {
          delete stream.stationFeed;
          delete stream.programFeed;
        }
        if (channel.name === '湖南卫视' && penalties.get(stream.url) > now()) stream.penalized = true;
      }
      const candidates = channel.streams.map((stream, line) => ({ stream, line })).filter(({ stream }) => stream.status === 'ok');
      const score = stream => lineCost(stream) + (penalties.get(stream.url) > now() ? 12 : 0);
      candidates.sort(({ stream: a }, { stream: b }) => {
        const rank = healthyFeedRank(b) - healthyFeedRank(a);
        const height = (b.quality?.height || 0) - (a.quality?.height || 0);
        return rank || score(a) - score(b)
          || height || (b.quality?.width || 0) - (a.quality?.width || 0) || (b.quality?.bandwidth || 0) - (a.quality?.bandwidth || 0);
      });
      if (candidates.length) channel.preferredLine = candidates[0].line;
    }
    const urls = [...new Set(copy.channels.flatMap(channel => channel.streams.map(stream => stream.url)))];
    Object.assign(copy, { backgroundMode: lowBackground ? 'low' : 'normal', probeIntervalMs: probeInterval, probeBudget: lowBackground ? 5 : 20, probing: (managed && guide.loading) || !!probeJob || !!targeted.size || !!cache?.promise, checkedStreams: urls.filter(url => health.streams[url]?.checkedAt <= now() && now() - health.streams[url].checkedAt < HEALTH_AGE).length, totalStreams: urls.length, lastProbe: health.lastProbe });
    if (!managed) copy.channels.sort((a, b) => Number(b.streams.some(stream => stream.status === 'ok')) - Number(a.streams.some(stream => stream.status === 'ok')));
    copy.channels = copy.channels.slice(0, PLAYLIST_LIMIT);
    return copy;
  };
  async function load(source) {
    await takeSlot();
    let response, timer, expired = false;
    try {
      if (stopping) throw failure('直播源刷新已停止');
      return await Promise.race([
        (async () => {
          const fetch = isManager(source) ? managedRequest : request;
          response = await fetch(source.url, { timeout: 8000 });
          if (expired) { response.destroy(); throw failure('直播源请求超时'); }
          if (response.statusCode !== 200) throw failure(`直播源返回 HTTP ${response.statusCode}`);
          const origin = isManager(source) ? source : { ...source, url: response.finalUrl || source.url };
          return parsePlaylist(await readText(response, 2 * 1024 * 1024), origin);
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => { expired = true; response?.destroy(); reject(failure('直播源请求超时')); }, 8000); }),
      ]);
    } finally { clearTimeout(timer); response?.destroy(); releaseSlot(); }
  }
  async function takeSlot() { if (loading >= 2) await new Promise(done => loadWaiting.push(done)); else loading++; }
  function releaseSlot() { const next = loadWaiting.shift(); if (next) next(); else loading--; }
  async function checkLine(url, valid, retryFailed, refresh = false) {
    const before = health.streams[url];
    await takeSlot();
    try {
      if (!valid() || health.streams[url] !== before) return;
      const began = now();
      const checker = isManager(latestSources.get('iptv-manager')) ? managedPlayability : playability;
      const result = await checker.check({ url, type: /\.mp4$/i.test(new URL(url).pathname) ? 'mp4' : 'hls' },
        { live: true, retryFailed, refresh });
      if (!valid() || health.streams[url] !== before) return;
      const playable = result.playable && result.live !== false, latencyMs = Math.max(0, now() - began);
      const evidence = trustedEvidence(result);
      if (evidence.metrics) evidence.metrics.latencyMs = latencyMs;
      health.streams[url] = { status: playable ? 'ok' : 'error', checkedAt: result.checkedAt ?? now(), latencyMs,
        ...(playable ? evidence : { error: result.live === false ? '这是结束的点播清单，不能作为实时频道' : result.error || '线路暂不可播放' }) };
    } catch (error) {
      if (valid() && health.streams[url] === before) health.streams[url] = { status: 'error', checkedAt: now(), error: error.message };
    } finally { releaseSlot(); }
  }
  async function probeChannel(config, id) {
    const signature = JSON.stringify(config.liveSources);
    const valid = () => !stopping && (!store?.config || signature === JSON.stringify(store.config().liveSources));
    const result = await service.list(config);
    const channel = result.channels.find(item => item.id === id);
    if (!channel || !valid()) throw failure('直播频道已变更，请刷新列表', 409);
    if (retries.get(id) > now()) return;
    retries.set(id, now() + MANUAL_RETRY_INTERVAL);
    if (retries.size > 256) retries.delete(retries.keys().next().value);
    const lines = [...channel.streams].sort((a, b) => feedFirst(a, b) || (health.streams[a.url]?.checkedAt || 0) - (health.streams[b.url]?.checkedAt || 0));
    await Promise.all(lines.slice(0, 3).map(stream => checkLine(stream.url, valid, true, true)));
    if (!valid()) return;
    health.lastProbe = now();
    persist();
  }
  function schedule(delay = probeInterval) {
    if (!started || stopping) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try { await service.probe(store.config(), { background: true }); }
      catch (error) { logger.error('直播源自动探测失败', error); }
      finally {
        const pending = cache?.result?.channels.some(channel => channel.streams.some(stream => {
          const record = health.streams[stream.url];
          return !record || record.checkedAt > now() || now() - record.checkedAt >= (record.status === 'ok' ? 30 * 60_000 : 10 * 60_000);
        }));
        schedule(pending ? probeInterval : 60_000);
      }
    }, delay);
    timer.unref?.();
  }
  const service = {
    status(config) {
      return (config.liveSources || []).map(source => {
        const record = health.sources[source.id];
        return { ...source, ...(record?.url === source.url ? record : {}), status: source.enabled === false ? 'disabled' : record?.url === source.url ? record.status : 'unknown' };
      });
    },
    async list(config, { refresh = false } = {}) {
      const sources = enabledSources(config);
      prunePlaylists(sources);
      if (!stopping && isManager(sources[0])) guide.refresh();
      const signature = JSON.stringify(sources);
      if (cache?.signature === signature && cache.result && !refresh) {
        if (cache.expires <= now() && !cache.promise) service.list(config, { refresh: true }).catch(error => logger.error('直播列表后台更新失败', error));
        if (started && !lowBackground && !probeJob) schedule(0);
        return view(cache.result);
      }
      if (cache?.signature === signature && cache.promise) return view(await cache.promise);
      const previousResult = cache?.signature === signature ? cache.result : undefined;
      const saved = merge(sources.map(source => {
        const record = playlists.get(source.id), state = health.sources[source.id];
        if (record?.url !== source.url) return { channels: [] };
        const stale = state?.url === source.url && state.status === 'error';
        const fallback = stale ? { stale: true, cachedAt: record.checkedAt } : {};
        return { channels: safeCachedChannels(record.channels, source).map(channel => ({ ...channel, streams: channel.streams.map(stream => ({ ...stream, ...fallback })) })), ...(stale ? { error: { source: source.id, name: source.name, error: state.error, ...fallback } } : {}) };
      }));
      const entry = { signature, expires: now() + 10 * 60_000 };
      if (previousResult || saved.channels.length) entry.result = previousResult || saved;
      cache = entry;
      entry.promise = (async () => {
        const results = new Array(sources.length);
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(2, sources.length) }, async () => {
          while (!stopping && next < sources.length) {
            const index = next++, source = sources[index];
            const began = now();
            try {
              if (!currentSource(source)) continue;
              const channels = await load(source);
              if (!currentSource(source)) continue;
              if (!channels.length) throw failure('直播列表没有可用的 HTTP 频道');
              if (isManager(source)) numberChannels(channels, playlists.get(source.id)?.channels);
              results[index] = { channels };
              health.sources[source.id] = { url: source.url, status: 'ok', checkedAt: now(), latencyMs: Math.max(0, now() - began), error: '' };
              if (currentSource(source)) {
                const saved = safeCachedChannels(channels, source);
                if (saved.length) { playlists.set(source.id, { url: source.url, checkedAt: now(), channels: saved }); playlistsChanged = true; }
              }
            }
            catch (error) {
              if (!currentSource(source)) continue;
              const saved = playlists.get(source.id);
              const stale = currentSource(source) && saved?.url === source.url && saved.checkedAt <= now() && now() - saved.checkedAt <= PLAYLIST_AGE;
              const message = error.message + (stale ? '；使用最近可用列表' : '');
              const fallback = stale ? { stale: true, cachedAt: saved.checkedAt } : {};
              results[index] = { channels: stale ? safeCachedChannels(saved.channels, source).map(channel => ({ ...channel,
                streams: channel.streams.map(stream => ({ ...stream, ...fallback })) })) : [],
                error: { source: source.id, name: source.name, error: message, ...fallback } };
              health.sources[source.id] = { url: source.url, status: 'error', checkedAt: now(), latencyMs: Math.max(0, now() - began), error: message, ...fallback };
              if (stale) entry.expires = Math.min(entry.expires, saved.checkedAt + PLAYLIST_AGE);
            }
          }
        }));
        if (playlistsChanged) persistPlaylists();
        persist();
        return merge(results);
      })().then(result => { entry.result = result; return result; }).finally(() => { delete entry.promise; });
      if (entry.result && !refresh) { entry.promise.catch(error => logger.error('直播列表后台更新失败', error)); return view(entry.result); }
      return view(await entry.promise);
    },
    async probe(config, { background = false, id } = {}) {
      if (stopping) return;
      if (id !== undefined) {
        if (targeted.has(id)) return targeted.get(id);
        if (targeted.size >= 2) throw failure('正在检查其他频道，请稍后重试', 429);
        const job = probeChannel(config, id).finally(() => targeted.delete(id));
        targeted.set(id, job);
        return job;
      }
      if (probeJob) return probeJob;
      probeJob = (async () => {
        const signature = JSON.stringify(enabledSources(config));
        const previous = cache?.signature === signature ? cache.result : undefined;
        let visible = await service.list(config);
        // A manual refresh on an empty verified list can retry a cached outage.
        // Don't download a failed playlist twice on the first cold request.
        const recover = !background && now() >= retryAfter && !visible.channels.some(channel => channel.preferredLine !== undefined);
        if (recover && previous?.failedSources.length && cache?.result === previous) {
          retryAfter = now() + MANUAL_RETRY_INTERVAL;
          visible = await service.list(config, { refresh: true });
        }
        const result = cache?.signature === signature && cache.result ? cache.result : visible;
        const channels = fairChannels(result.channels), urls = [...new Set(channels.flatMap(channel => channel.streams.map(stream => stream.url)))];
        const unchanged = () => !stopping && (!store?.config || signature === JSON.stringify(enabledSources(store.config())));
        const sample = [], selected = new Set(), pools = { normal: [], rescue: [], upgrade: [], retry: [] };
        for (let walked = 0; walked < channels.length; walked++) {
          const index = (health.cursor + walked) % channels.length, channel = channels[index];
          const fresh = stream => { const record = health.streams[stream.url]; return record && record.checkedAt <= now() && now() - record.checkedAt < HEALTH_AGE; };
          const healthy = channel.streams.some(stream => fresh(stream) && health.streams[stream.url].status === 'ok');
          const lines = channel.streams.some(feedRank) ? [...channel.streams].sort(feedFirst) : channel.streams;
          const unknown = lines.find(stream => !health.streams[stream.url]) || lines.find(stream => !fresh(stream));
          const due = lines.find(stream => { const record = health.streams[stream.url]; return !record || record.checkedAt > now() || now() - record.checkedAt >= (record.status === 'ok' ? 30 * 60_000 : 10 * 60_000); });
          const candidate = unknown || due;
          if (!candidate) {
            if (recover && !healthy && channel.streams.length) {
              const oldest = channel.streams.reduce((a, b) => health.streams[a.url].checkedAt <= health.streams[b.url].checkedAt ? a : b);
              pools.retry.push({ url: oldest.url, index });
            }
            continue;
          }
          const attempted = channel.streams.some(stream => !!health.streams[stream.url]);
          const pool = !healthy && unknown && attempted ? 'rescue' : healthy && unknown ? 'upgrade' : 'normal';
          pools[pool].push({ url: candidate.url, index });
        }
        let nextCursor = health.cursor;
        const lowProbe = lowBackground && background, limit = lowProbe ? 5 : 20;
        const take = (pool, quota) => { while (pools[pool].length && quota-- > 0 && sample.length < limit) { const candidate = pools[pool].shift(); if (selected.has(candidate.url)) { quota++; continue; } selected.add(candidate.url); sample.push(candidate.url); if (pool === 'normal' || !pools.normal.length) nextCursor = candidate.index + 1; } };
        take('retry', 5);
        if (sample.length) retryAfter = now() + MANUAL_RETRY_INTERVAL;
        take('rescue', lowProbe ? 1 : 6); take('normal', lowProbe ? 3 : 12); take('upgrade', lowProbe ? 1 : 4);
        take('normal', 20); take('rescue', 20); take('upgrade', 20);
        if (!sample.length) return service.status(config);
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(lowProbe ? 1 : 2, sample.length) }, async () => {
          while (unchanged() && next < sample.length) {
            const url = sample[next++];
            await checkLine(url, unchanged, recover && health.streams[url]?.status === 'error');
          }
        }));
        if (!unchanged()) return service.status(store?.config?.() || config);
        health.cursor = channels.length ? nextCursor % channels.length : 0;
        health.lastProbe = now();
        const currentUrls = new Set(urls);
        health.streams = Object.fromEntries(Object.entries(health.streams).filter(([url]) => currentUrls.has(url)).sort((a, b) => b[1].checkedAt - a[1].checkedAt).slice(0, HEALTH_LIMIT));
        health.sources = Object.fromEntries(Object.entries(health.sources).filter(([id]) => (config.liveSources || []).some(source => source.id === id)));
        persist();
        return service.status(config);
      })().finally(() => { probeJob = null; });
      return probeJob;
    },
    feedback(url, status) {
      // One device's decoder/network failure must not blacklist the channel.
      if (status === 'ok') { penalties.delete(url); return; }
      penalties.set(url, now() + 5 * 60000);
      if (penalties.size > 256) penalties.delete(penalties.keys().next().value);
    },
    report(url, status) {
      const checker = isManager(latestSources.get('iptv-manager')) ? managedPlayability : playability;
      checker.report?.({ url, type: /\.mp4$/i.test(new URL(url).pathname) ? 'mp4' : 'hls' }, status === 'ok', { live: true });
      health.streams[url] = { status, checkedAt: now(), ...(status === 'ok' ? trustedEvidence(health.streams[url]) : {}) };
      health.streams = Object.fromEntries(Object.entries(health.streams).sort((a, b) => b[1].checkedAt - a[1].checkedAt).slice(0, HEALTH_LIMIT));
      persist();
    },
    start() {
      if (started || !store) return;
      started = true; stopping = false;
      schedule(0);
    },
    async stop() { started = false; stopping = true; clearTimeout(timer); await Promise.allSettled([guide.stop(), probeJob, cache?.promise, ...targeted.values()].filter(Boolean)); },
  };
  return service;
}
