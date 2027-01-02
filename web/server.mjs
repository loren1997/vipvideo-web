import http from 'node:http';
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { stat, readFile } from 'node:fs/promises';
import { gzip as gzipCallback } from 'node:zlib';
import { promisify } from 'node:util';
import { dirname, resolve, sep, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStore } from './lib/store.mjs';
import { validateConfig, importConfig, validateRecord, validatePlayerPreferences, text, badRequest } from './lib/config.mjs';
import { createCatalog } from './lib/catalog.mjs';
import { readBuffer, requestHomeSource } from './lib/network.mjs';
import { IPTV_PATH, IPTV_URL, iptvRequest } from './lib/iptv.mjs';
import { createMedia } from './lib/media.mjs';
import { createSourceMaintenance } from './lib/source-maintenance.mjs';
import { createLive, liveCatalog } from './lib/live.mjs';
import { createRatings } from './lib/ratings.mjs';
import { createDanmaku } from './lib/danmaku.mjs';
import { createPlayability } from './lib/playability.mjs';
import { createSourceDiscovery } from './lib/source-discovery.mjs';
import { repairImport } from './lib/import-repair.mjs';
import { createTranscoder, supportsDolbyMapping } from './lib/transcode.mjs';
import { createAdMarkers } from './lib/ad-markers.mjs';
import { createQuark } from './lib/quark.mjs';
import { createOnlineSubtitleLookup } from './lib/quark-online-subtitles.mjs';
import { createAssrtSubtitleLookup } from './lib/quark-assrt-subtitles.mjs';
import { createOpenSubtitlesLookup } from './lib/quark-opensubtitles.mjs';
import { createPublicSubtitleLookup } from './lib/quark-public-subtitles.mjs';
import { createFingerprintSubtitleLookup } from './lib/quark-fingerprint-subtitles.mjs';
import { createChineseSubtitleLookup } from './lib/quark-chinese-subtitles.mjs';
import { createSubSenseLookup } from './lib/quark-subsense.mjs';
import { createQuarkCatalog, validQuarkTitleId } from './lib/quark-catalog.mjs';
import { createNetflixCatalog, normalizeExpandedTmdbMovie } from './lib/netflix-catalog.mjs';
import { createQuarkExpandedStore } from './lib/quark-expanded-store.mjs';
import { createQuarkExpandedImport } from './lib/quark-expanded-import.mjs';
import { createQuarkPosters } from './lib/quark-posters.mjs';
import { createQuarkSearchPool } from './lib/quark-search-pool.mjs';
import { createQuarkPublicIndexSearch } from './lib/quark-public-index.mjs';
import { createQuarkBrowserSearch } from './lib/quark-browser-client.mjs';
import { createQuarkTelegramSearch } from './lib/quark-telegram-search.mjs';
import { createQuarkQasTelegramSearch } from './lib/quark-qas-telegram.mjs';
import { cloudSaverService } from './lib/quark-cloudsaver-service.mjs';
import { createQuarkChannelCatalog } from './lib/quark-channel-catalog.mjs';
import { createQuarkMedia } from './lib/quark-media.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const defaults = JSON.parse(readFileSync(resolve(root, 'defaults.json'), 'utf8'));
const WEEK = 7 * 24 * 3600;
const gzip = promisify(gzipCallback);
const hashToken = (token) => createHash('sha256').update(token).digest('hex');

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw badRequest('请使用 application/json');
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 1024 * 1024) throw Object.assign(new Error('请求内容不能超过 1 MB'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw badRequest('JSON 格式不正确'); }
}

function tokenFrom(req) {
  return /(?:^|;\s*)vipvideo_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
}

function quarkTitleId(value) {
  const id = text(value, '影片标识', 40);
  if (!validQuarkTitleId(id)) throw badRequest('影片标识无效');
  return id;
}

export function createApp({ password = process.env.APP_PASSWORD, dataDir = process.env.DATA_DIR ?? resolve(root, 'data'),
  homeRequest = requestHomeSource, catalog, media = createMedia({ request: homeRequest }), initialConfig = defaults, cookieSecure = process.env.COOKIE_SECURE === 'true',
  logger = console, maintenance, live, ratings, danmaku, playability, discovery, transcoder, adMarkers, quark, quarkMedia, quarkSearchPool, quarkCatalog, quarkPosters,
  netflixCatalog, tmdbToken = process.env.TMDB_API_READ_TOKEN, qasTelegramSearch = createQuarkQasTelegramSearch(), cloudSaverSearch = cloudSaverService() } = {}) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 1024) throw new Error('APP_PASSWORD 必须设置，且长度为 8–1024 个字符');
  const initial = validateConfig(initialConfig);
  const store = createStore(dataDir, initial);
  // Keep the shared default out of the 500-film eviction queue. Older NAS
  // releases stored it as a regular film with this reserved key.
  const householdKey = '@vipvideo/household';
  function readPlayerPreferences(key) {
    const film = key !== householdKey && store.get('player-preferences', key);
    if (film && !film.followDefaults) return { danmakuRows: 1, ...film };
    const defaults = store.get('player-defaults', householdKey) ?? store.get('player-preferences', householdKey);
    return validatePlayerPreferences({ ...defaults, key, skipAds: film?.skipAds ?? false, adRanges: film?.adRanges ?? [] });
  }
  if (!store.meta('builtin-sources-v1')) {
    const current = store.config();
    if (!current.sources.length && initial.sources.length) store.setConfig({ ...current, sources: initial.sources });
    store.setMeta('builtin-sources-v1', '1');
  }
  if (!store.meta('source-services-v1')) {
    const current = store.config();
    store.setConfig(validateConfig({ ...current, subscriptions: current.subscriptions ?? initial.subscriptions, liveSources: current.liveSources ?? initial.liveSources }));
    store.setMeta('source-services-v1', '1');
  }
  catalog ??= createCatalog({ request: homeRequest, store, logger, getConfig: () => listingConfig(store.config()) });
  const playabilityService = playability ?? createPlayability({ request: homeRequest });
  const sourceService = maintenance ?? createSourceMaintenance({ store, catalog, request: homeRequest, initialSources: initial.sources, logger, playability: playabilityService });
  const availableConfig = snapshot => sourceService.availableConfig?.(snapshot) ?? snapshot;
  function listingConfig(snapshot) {
    const current = availableConfig(snapshot);
    return current.sources.length === snapshot.sources.length ? current : { ...current, configuredSources: snapshot.sources };
  }
  function reportOutage(result, snapshot, current, progressive) {
    if (current.sources.some(source => source.enabled !== false)) return;
    const blocked = sourceService.quarantine?.(snapshot);
    if (!blocked) return;
    result.allSourcesQuarantined = true;
    result.failedSources = blocked.failedSources;
    if (progressive && blocked.recovering) result.complete = false;
  }
  const adService = adMarkers ?? createAdMarkers();
  const discoveryService = discovery ?? createSourceDiscovery({ store, request: homeRequest, maintenance: sourceService, playability: playabilityService, logger });
  const managedMedia = IPTV_URL && createMedia({ request: iptvRequest, proxyPath: IPTV_PATH, managed: true });
  const liveService = live ?? createLive({ store, request: homeRequest, logger, playability: playabilityService });
  async function liveListing(params, options) {
    const snapshot = store.config();
    const result = await liveService.list(snapshot, options);
    if (!IPTV_URL && params.get('catalog') !== '1') return result;
    if (JSON.stringify(snapshot.liveSources) !== JSON.stringify(store.config().liveSources)) throw Object.assign(new Error('直播源已修改，请刷新频道列表'), { status: 409 });
    const listing = liveCatalog(result);
    if (IPTV_URL) for (const channel of listing.channels) {
      if (channel.logo) channel.logo = '/api/live/logo?id=' + encodeURIComponent(channel.id);
    }
    return listing;
  }
  function liveLine(channel, line, streamId) {
    if (!channel || !Number.isSafeInteger(line) || line < 0) throw badRequest('请选择有效的频道和线路');
    if (streamId !== undefined) {
      if (typeof streamId !== 'string' || !/^[a-f0-9]{24}$/.test(streamId)) throw badRequest('直播线路标识无效');
      const stream = channel.streams.find(row => row.id === streamId);
      if (!stream) throw Object.assign(new Error('直播线路已变更，请刷新频道列表'), { status: 409 });
      return stream;
    }
    if (!channel.streams[line]) throw badRequest('请选择有效的频道和线路');
    return channel.streams[line];
  }
  function liveEpisode(stream) {
    return stream.playbackUrl ? { ...stream, url: stream.playbackUrl } : stream;
  }
  const ratingService = ratings ?? createRatings({ store });
  const danmakuService = danmaku ?? createDanmaku({ store });
  const transcodeService = transcoder ?? createTranscoder({ media, logger });
  const searchPool = quarkSearchPool ?? createQuarkSearchPool({
    store, getSearchApi: async () => (await quarkService.settings()).searchApi,
    telegramSearch: createQuarkTelegramSearch({ resolveChannels: createQuarkChannelCatalog({ store }).resolve }),
    publicIndexSearch: createQuarkPublicIndexSearch(), qasTelegramSearch, cloudSaverSearch,
    ...(process.env.QUARK_BROWSER_URL === 'http://quark-browser:3020' ? { renderSearch: createQuarkBrowserSearch() } : {}),
  });
  const qasTelegramConfigured = typeof qasTelegramSearch === 'function';
  const quarkStatus = result => ({ ...result, searchPool: searchPool.status(), ...(qasTelegramConfigured ? { qasTelegramConfigured: true } : {}) });
  let expanded;
  if (!quarkCatalog && (tmdbToken || existsSync(resolve(dataDir, 'quark-expanded.sqlite')))) {
    const index = createQuarkExpandedStore(dataDir);
    expanded = { index, importer: createQuarkExpandedImport({ store: index, token: tmdbToken, normalizeMovie: normalizeExpandedTmdbMovie }) };
  }
  const tmdbCatalog = quarkCatalog ? null : netflixCatalog ?? createNetflixCatalog({ token: tmdbToken, dataDir });
  const cloudCatalog = quarkCatalog ?? createQuarkCatalog({ store, netflix: tmdbCatalog, expanded });
  const quarkService = quark ?? createQuark({ store, dataDir, searchRequest: searchPool.request, defaultSearchApi: process.env.QUARK_SEARCH_API || '',
    onlineSubtitleLookup: createOnlineSubtitleLookup(), assrtSubtitleLookup: createAssrtSubtitleLookup(), openSubtitlesLookup: createOpenSubtitlesLookup(),
    publicSubtitleLookup: createPublicSubtitleLookup(),
    extendedSubtitles: {
      ...(process.env.SUBSENSE_ENABLED === 'true' ? { subsense: createSubSenseLookup() } : {}),
      ...(process.env.QUARK_EXTENDED_SUBTITLES === 'true' ? {
        fingerprint: createFingerprintSubtitleLookup(), chinese: createChineseSubtitleLookup(),
      } : {}),
    },
    cachedSubtitleMetadata: id => cloudCatalog.cachedTitle?.(id),
    subtitleMetadata: async id => {
      if (id.startsWith('tmdb:') && tmdbCatalog) {
        try { return await tmdbCatalog.detail(id); } catch { /* 已收录的本地资料可用于检索。 */ }
      }
      return cloudCatalog.detail(id);
    } });
  const cloudPosters = quarkPosters ?? createQuarkPosters({ catalog: cloudCatalog });
  const cloudMedia = quarkMedia ?? createQuarkMedia({ quark: quarkService, visible: category => ensureVisible(category), probeColor: input => transcodeService.inspectColor(input) });
  const salt = store.meta('password-salt') ?? randomBytes(16).toString('hex');
  const passwordHash = scryptSync(password, salt, 32);
  if (store.meta('password-hash') !== passwordHash.toString('hex')) store.clearSessions();
  store.setMeta('password-salt', salt);
  store.setMeta('password-hash', passwordHash.toString('hex'));
  const attempts = new Map();
  const publicDir = resolve(root, 'public');
  const staticFiles = new Map();
  const cookie = (value, age) => `vipvideo_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${cookieSecure ? '; Secure' : ''}`;
  const visibleEntries = (kind) => {
    const rows = store.list(kind);
    return store.config().showAdult === true ? rows : rows.filter(row => row.category !== 'adult');
  };
  const ensureVisible = (category) => {
    if (category === 'adult' && store.config().showAdult !== true) {
      throw Object.assign(new Error('三级内容已隐藏，请先在设置中开启显示'), { status: 403 });
    }
  };
  const requireSession = owner => {
    if (!store.authenticated(owner)) throw Object.assign(new Error('登录会话已结束，请重新登录'), { status: 401 });
  };
  // Keep only recent, per-document write numbers. A late save must not undo
  // a seek, but a different page or family member may legitimately rewind.
  const progressSequences = new Map();
  const acceptProgress = (owner, path, key, order) => {
    requireSession(owner);
    if (order === undefined) return true;
    if (typeof order?.page !== 'string' || !/^[a-f0-9]{32}$/.test(order.page) ||
        !Number.isSafeInteger(order.sequence) || order.sequence < 1) throw badRequest('观看进度顺序无效');
    const id = hashToken(JSON.stringify([owner, path, key, order.page]));
    if (order.sequence <= (progressSequences.get(id) || 0)) return false;
    progressSequences.delete(id);
    progressSequences.set(id, order.sequence);
    if (progressSequences.size > 512) progressSequences.delete(progressSequences.keys().next().value);
    return true;
  };
  const cloudSelection = async (input, owner) => {
    requireSession(owner);
    const snapshot = store.config(), line = Number(input?.line ?? 0), episode = Number(input?.episode ?? 0);
    if (!Number.isSafeInteger(line) || line < 0 || !Number.isSafeInteger(episode) || episode < 0) throw badRequest('请选择有效的剧集');
    if (input?.source === 'quark-library') {
      const detail = await cloudCatalog.detail(quarkTitleId(input.id));
      const valid = () => { requireSession(owner); ensureVisible(detail.category); return true; };
      valid();
      if (!detail.lines[line]?.episodes[episode]) throw badRequest('请选择有效的影片');
      return { detail, options: { line, episode }, valid };
    }
    const source = snapshot.sources.find(item => item.id === input?.source && item.enabled !== false);
    if (!source) throw badRequest('请选择启用的影视源');
    const detail = await catalog.detail(availableConfig(snapshot), source.id, text(input?.id, '影片标识', 200));
    ensureVisible(detail.category);
    if (!detail.lines[line]?.episodes[episode]) throw badRequest('请选择有效的剧集');
    const valid = () => {
      requireSession(owner);
      ensureVisible(detail.category);
      if (!availableConfig(store.config()).sources.some(item => item.id === source.id && item.api === source.api && item.enabled !== false)) {
        throw Object.assign(new Error('影视源已变更，请刷新后重试'), { status: 409 });
      }
      return true;
    };
    valid(); return { detail, options: { line, episode }, valid };
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' http: https: data:; media-src 'self' blob: http: https:; connect-src 'self' http: https:; worker-src 'self' blob:; frame-src http: https:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'");
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const method = req.method;
      if (path === '/health' && method === 'GET') return json(res, 200, { status: 'ok' });
      if (path.startsWith('/api/')) {
        res.setHeader('Cache-Control', 'no-store');
        if (['POST', 'PUT', 'DELETE'].includes(method)) {
          const origin = req.headers.origin;
          let originHost;
          try { originHost = origin ? new URL(origin).host : undefined; } catch { throw badRequest('Origin 格式不正确'); }
          if (req.headers['sec-fetch-site'] === 'cross-site' || (origin && originHost !== req.headers.host)) {
            return json(res, 403, { error: '不允许跨站修改数据' });
          }
        }
        const token = tokenFrom(req);
        const authenticated = !!token && store.authenticated(hashToken(token));
        if (path === '/api/auth' && method === 'GET') return json(res, 200, { authenticated });
        if (path === '/api/auth/login' && method === 'POST') {
          const ip = req.socket.remoteAddress;
          const now = Date.now();
          for (const [key, value] of attempts) if (value.until <= now) attempts.delete(key);
          const attempt = attempts.get(ip) ?? { count: 0, until: now + 60_000 };
          if (attempt.count >= 5) { res.setHeader('Retry-After', '60'); return json(res, 429, { error: '尝试次数过多，请一分钟后重试' }); }
          const body = await readBody(req);
          const candidate = typeof body?.password === 'string' && body.password.length <= 1024 ? body.password : '';
          const provided = scryptSync(candidate, salt, 32);
          if (!timingSafeEqual(passwordHash, provided)) {
            attempt.count += 1; attempts.set(ip, attempt);
            return json(res, 401, { error: '访问密码不正确' });
          }
          attempts.delete(ip);
          const newToken = randomBytes(32).toString('base64url');
          store.session(hashToken(newToken), now + WEEK * 1000);
          res.setHeader('Set-Cookie', cookie(newToken, WEEK));
          return json(res, 200, { authenticated: true });
        }
        if (!authenticated) return json(res, 401, { error: '请先登录' });
        if (path === '/api/auth/logout' && method === 'POST') {
          await readBody(req); store.logout(hashToken(token)); cloudMedia.revoke?.(hashToken(token));
          res.setHeader('Set-Cookie', cookie('', 0));
          return json(res, 200, { authenticated: false });
        }
        if (path === '/api/config' && method === 'GET') return json(res, 200, store.config());
        if (path === '/api/config' && method === 'PUT') {
          const result = store.setConfig(validateConfig(await readBody(req)));
          catalog.configurationChanged?.(listingConfig(result));
          return json(res, 200, result);
        }
        if (path === '/api/config/import' && method === 'POST') {
          const body = await readBody(req);
          const { config, warnings } = repairImport(body?.config);
          const result = store.setConfig(importConfig(store.config(), config));
          catalog.configurationChanged?.(listingConfig(result));
          return json(res, 200, { ...result, ...(warnings.length ? { importWarnings: warnings } : {}) });
        }
        if (path === '/api/config/presets' && method === 'GET') {
          return json(res, 200, { api_site: Object.fromEntries(initial.sources.map(({ id, name, api }) => [id, { name, api }])) });
        }
        if (path === '/api/quark/settings' && method === 'GET') return json(res, 200, quarkStatus(await quarkService.settings()));
        if (path === '/api/quark/library/status' && method === 'GET') return json(res, 200, cloudCatalog.status());
        if (path === '/api/quark/library' && method === 'GET') {
          const options = Object.fromEntries(['category', 'genre', 'year', 'country', 'platform', 'sort', 'page', 'language', 'subtitles', 'netflixPage', 'netflixRevision', 'catalogRevision', 'snapshot', 'scopeStatus', 'q'].filter(key => url.searchParams.has(key)).map(key => [key, url.searchParams.get(key)]));
          if (options.subtitles !== undefined && options.platform && options.platform !== 'all') throw badRequest('字幕筛选适用于统一夸克片库');
          const result = (options.platform === 'all' || options.subtitles !== undefined || options.q) && typeof cloudCatalog.browseCombined === 'function'
            ? await cloudCatalog.browseCombined(options, quarkService.subtitleCoverage?.()) : await cloudCatalog.browse(options);
          requireSession(hashToken(token));
          return json(res, 200, result);
        }
        if (path === '/api/quark/library/detail' && method === 'GET') {
          const detail = await cloudCatalog.detail(quarkTitleId(url.searchParams.get('id')));
          requireSession(hashToken(token)); ensureVisible(detail.category);
          return json(res, 200, detail);
        }
        if (path === '/api/quark/library/poster' && ['GET', 'HEAD'].includes(method)) {
          if ([...url.searchParams.keys()].some(key => key !== 'id')) throw badRequest('海报请求只能使用影片标识');
          const controller = new AbortController(), cancel = () => controller.abort(Object.assign(new Error('海报请求已取消'), { status: 499 }));
          res.once('close', cancel);
          try {
            const poster = await cloudPosters.get(quarkTitleId(url.searchParams.get('id')), { signal: controller.signal });
            requireSession(hashToken(token));
            res.setHeader('Cache-Control', 'private, max-age=3600');
            res.setHeader('ETag', poster.etag);
            if (req.headers['if-none-match'] === poster.etag) { res.writeHead(304); return res.end(); }
            res.writeHead(200, { 'Content-Type': poster.type, 'Content-Length': poster.body.length });
            return res.end(method === 'HEAD' ? undefined : poster.body);
          } catch (error) { if (!res.destroyed || error !== controller.signal.reason) throw error; }
          finally { res.removeListener('close', cancel); }
          return;
        }
        if (path === '/api/quark/settings' && method === 'PUT') {
          const result = await quarkService.configure(await readBody(req)); cloudMedia.invalidate();
          return json(res, 200, quarkStatus(result));
        }
        if (path === '/api/quark/account' && method === 'DELETE') {
          await readBody(req); const result = await quarkService.clearAccount(); cloudMedia.invalidate();
          return json(res, 200, quarkStatus(result));
        }
        if (path === '/api/quark/cleanup' && method === 'POST') {
          await readBody(req); return json(res, 200, await quarkService.cleanup());
        }
        if (path === '/api/quark/folder/repair' && method === 'POST') {
          const input = await readBody(req);
          if (!input || Array.isArray(input) || typeof input !== 'object' || Object.keys(input).length) throw badRequest('恢复目录请求应为空对象');
          const valid = () => { requireSession(hashToken(token)); return true; };
          valid(); const result = await quarkService.repairFolder({ valid }); valid(); cloudMedia.invalidate();
          return json(res, 200, quarkStatus(result));
        }
        if (path === '/api/quark/saved' && method === 'GET') {
          const selected = await cloudSelection(Object.fromEntries(url.searchParams), hashToken(token));
          const result = await quarkService.savedFiles(selected.detail, { ...selected.options, valid: selected.valid, visible: ensureVisible });
          selected.valid(); return json(res, 200, result);
        }
        if (['/api/quark/resources', '/api/quark/files'].includes(path) && method === 'GET' || path === '/api/quark/resources' && method === 'POST') {
          const explicit = method === 'POST';
          const input = explicit ? await readBody(req) : Object.fromEntries(url.searchParams);
          if (explicit && (input?.qas !== true || input.poll !== undefined || input.web !== undefined)) throw badRequest('Telegram 搜索选项无效');
          if (input.web !== undefined && input.web !== '1') throw badRequest('公开网页搜索选项无效');
          if (input.restart !== undefined && (input.restart !== '1' || path !== '/api/quark/resources' || explicit || input.web !== '1' || input.poll !== undefined)) throw badRequest('重试搜索选项无效');
          if (input.poll !== undefined && input.poll !== '1') throw badRequest('搜索状态查询选项无效');
          if (!explicit && input.qas !== undefined && (path !== '/api/quark/resources' || input.qas !== '1' || input.poll !== '1' || input.web !== undefined)) throw badRequest('请通过 Telegram 搜索按钮启动新的检索');
          const qasTelegram = explicit || input.qas === '1';
          if (qasTelegram && !qasTelegramConfigured) return json(res, 503, { error: '未配置夸克自动转存的 Telegram 助手' });
          const selected = await cloudSelection(input, hashToken(token));
          const result = path.endsWith('/files')
            ? await quarkService.files(selected.detail, { ...selected.options, valid: selected.valid, shareId: text(input.shareId, '夸克分享标识', 200) })
            : await quarkService.resources(selected.detail, { ...selected.options, ...(input.web === '1' ? { webSearch: true } : {}), ...(input.restart === '1' ? { restart: true } : {}), ...(input.poll === '1' ? { poll: true } : {}), ...(qasTelegram ? { qasTelegram: true, valid: selected.valid } : {}) });
          selected.valid(); return json(res, 200, result);
        }
        if (path === '/api/quark/prepare' && method === 'POST') {
          const input = await readBody(req), selected = await cloudSelection(input, hashToken(token));
          if (input.auto !== undefined && typeof input.auto !== 'boolean') throw badRequest('自动转存选项无效');
          if (input.source === 'quark-library' && (input.auto === true || !input.fileId || !input.shareId)) throw badRequest('请选择分享和单个视频文件后手动转存');
          const options = { ...selected.options, valid: selected.valid, ...(input.auto === undefined ? {} : { auto: input.auto }),
            ...(input.shareId === undefined ? {} : { shareId: text(input.shareId, '夸克分享标识', 200) }),
            ...(input.fileId === undefined ? {} : { fileId: text(input.fileId, '夸克文件标识', 200) }) };
          if (input.source === 'quark-library') options.auto = false;
          selected.valid(); const result = await quarkService.prepare(selected.detail, options); selected.valid();
          return json(res, 200, result);
        }
        if (path === '/api/quark/playback' && method === 'POST') {
          const input = await readBody(req), owner = hashToken(token);
          requireSession(owner);
          if (input?.officialSdrFallback !== undefined && typeof input.officialSdrFallback !== 'boolean') throw badRequest('官方 SDR 备用线路选项无效');
          const playbackMode = input?.officialSdrFallback ? { officialSdrFallback: true } : { deferOriginalColor: true };
          const controller = new AbortController(), cancel = () => { if (!res.writableEnded) controller.abort(Object.assign(new Error('播放请求已取消'), { status: 499 })); };
          res.once('close', cancel); res.once('finish', () => res.removeListener('close', cancel));
          const lease = await cloudMedia.playback(text(input?.assetId, '夸克影片标识', 200), { owner, ...playbackMode, signal: controller.signal, valid: () => !controller.signal.aborted && store.authenticated(owner) });
          if (controller.signal.aborted) return;
          requireSession(owner);
          return json(res, 200, lease.response);
        }
        if (['/api/quark/subtitles', '/api/quark/subtitle'].includes(path) && method === 'GET') {
          const keys = path.endsWith('/subtitles') ? ['assetId'] : ['assetId', 'subtitleId'];
          if ([...url.searchParams.keys()].some(key => !keys.includes(key)) || keys.some(key => url.searchParams.getAll(key).length !== 1)) throw badRequest('字幕查询参数无效');
          const assetId = text(url.searchParams.get('assetId'), '夸克影片标识', 200), owner = hashToken(token);
          const valid = () => { requireSession(owner); return true; };
          valid();
          if (path.endsWith('/subtitles')) {
            const subtitles = await quarkService.subtitles(assetId, { valid, visible: ensureVisible });
            valid();
            return json(res, 200, { subtitles: subtitles.map(({ id, name, type, language }) => ({ id, name, type,
              ...(['zh', 'foreign'].includes(language) ? { language } : {}),
              url: '/api/quark/subtitle?' + new URLSearchParams({ assetId, subtitleId: id }) })) });
          }
          const content = await quarkService.subtitle(assetId, text(url.searchParams.get('subtitleId'), '字幕标识', 200), { valid, visible: ensureVisible });
          valid();
          const body = Buffer.from(content, 'utf8');
          if (body.length > 2 * 1024 * 1024) throw badRequest('字幕文件超过 2 MiB');
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.setHeader('Cache-Control', 'private, no-store');
          res.setHeader('Content-Length', body.length);
          res.end(body);
          return;
        }
        if (['/api/quark/subtitles/auto', '/api/quark/subtitles/choose'].includes(path) && method === 'POST') {
          const choosing = path.endsWith('/choose');
          const input = await readBody(req);
          const refresh = !choosing && input?.refresh === true;
          if (url.search || !input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== (choosing || refresh ? 2 : 1)
            || !Object.hasOwn(input, 'assetId') || choosing && (!Object.hasOwn(input, 'candidateId') || typeof input.candidateId !== 'string' || !/^[a-f0-9]{32}$/.test(input.candidateId))) throw badRequest('字幕查询参数无效');
          const assetId = text(input.assetId, '夸克影片标识', 200), owner = hashToken(token);
          const valid = () => { requireSession(owner); return true; };
          valid();
          const controller = new AbortController(), cancel = () => controller.abort();
          res.once('close', cancel);
          try {
            const options = { owner, valid, visible: ensureVisible, signal: controller.signal, ...(refresh ? { refresh } : {}) };
            const result = choosing ? await quarkService.chooseOnlineSubtitle(assetId, input.candidateId, options) : await quarkService.onlineSubtitle(assetId, options);
            if (res.destroyed) return;
            valid();
            let candidates = [];
            if (!choosing && ['ambiguous', 'found'].includes(result?.status) && Array.isArray(result.candidates)) {
              candidates = result.candidates.slice(0, 8).filter(row => typeof row?.id === 'string' && /^[a-f0-9]{32}$/.test(row.id)
                && typeof row.label === 'string' && !!row.label && row.label.length <= 180 && ['assrt', 'subdl', 'opensubtitles', 'stremio', 'subsense', 'chinese', 'fingerprint'].includes(row.provider)
                && ['zh-Hans', 'zh-Hant', 'zh'].includes(row.language)).map(({ id, label, provider, language }) => ({ id, label, provider, language }));
            }
            const links = !choosing && Array.isArray(result?.links) ? result.links.slice(0, 3)
              .filter(row => typeof row?.sourceUrl === 'string' && /^https:\/\/(?:www\.subhd\.cc\/a\/[a-zA-Z0-9_-]{1,64}|zimuku\.org\/detail\/\d{1,16}\.html)$/.test(row.sourceUrl)
                && typeof row.label === 'string' && row.label.trim() && row.label.length <= 180)
              .map(({ label, sourceUrl }) => ({ label, sourceUrl })) : [];
            const alternatives = { ...(candidates.length ? { candidates } : {}), ...(links.length ? { links } : {}) };
            if (!choosing && result?.status === 'ambiguous') return json(res, 200, { status: 'ambiguous', ...alternatives });
            if (choosing && result?.status === 'expired') return json(res, 200, { status: 'expired' });
            if (['unconfigured', 'missing', 'ambiguous', 'unavailable'].includes(result?.status)) return json(res, 200, { status: choosing && result.status !== 'missing' ? 'unavailable' : result.status });
            const { name, type, content } = result?.subtitle || {};
            if (result?.status !== 'found' || typeof name !== 'string' || !['srt', 'vtt', 'ass'].includes(type) || typeof content !== 'string'
              || !content.length || Buffer.byteLength(content) > 2 * 1024 * 1024) return json(res, 200, { status: 'unavailable' });
            return json(res, 200, { status: 'found', subtitle: { name, type, content }, ...(result.cached === true ? { cached: true } : {}), ...alternatives });
          } catch (error) {
            if (!res.destroyed) throw error;
          } finally { res.removeListener('close', cancel); }
          return;
        }
        if (path === '/api/quark/progress' && method === 'POST') {
          const input = await readBody(req), assetId = text(input?.assetId, '夸克影片标识', 200);
          return json(res, 200, await quarkService.progress(assetId, {
            position: input?.position, duration: input?.duration, ended: input?.ended,
          }, () => acceptProgress(hashToken(token), path, assetId, input.writeOrder)));
        }
        const cloudAsset = /^\/api\/quark\/media\/([a-f0-9]{32})$/.exec(path);
        if (cloudAsset && ['GET', 'HEAD'].includes(method)) return await cloudMedia.serve(req, res, cloudAsset[1], url.searchParams.get('token'));
        if (path === '/api/transcode/status' && method === 'GET') return json(res, 200, await transcodeService.status());
        if (path === '/api/transcode/stop' && method === 'POST') {
          const body = await readBody(req);
          return json(res, 200, { stopped: await transcodeService.cancel(text(body?.id, '转码任务标识', 200), hashToken(token)) });
        }
        const transcodeAsset = /^\/api\/transcode\/([^/]+)\/([^/]+)$/.exec(path);
        if (transcodeAsset && ['GET', 'HEAD'].includes(method)) return await transcodeService.serve(req, res, transcodeAsset[1], transcodeAsset[2]);
        if (path === '/api/quark/subtitles/embedded' && method === 'POST') {
          const body = await readBody(req);
          const { assetId, index, position } = body || {};
          if (url.search || !body || Object.keys(body).length !== 3 || !Number.isSafeInteger(index) || index < 0 || index > 1023
            || !Number.isSafeInteger(position) || position < 0 || position >= 86400) throw badRequest('内嵌字幕轨道或进度无效');
          const controller = new AbortController(), cancel = () => controller.abort(), owner = hashToken(token);
          const { signal } = controller;
          const authorized = () => !signal.aborted && store.authenticated(owner);
          res.once('close', cancel);
          let lease;
          try {
            lease = await cloudMedia.playback(text(assetId, '夸克影片标识', 200), {
              owner, valid: authorized, signal, originalFile: true, deferOriginalColor: true,
            });
            ensureVisible(lease.category);
            const valid = () => authorized() && lease.valid() && (lease.category !== 'adult' || store.config().showAdult === true);
            const cached = lease.caption?.(index, position);
            const { start, end, content } = cached || await transcodeService.embeddedSubtitle({ owner, valid, signal, index, position,
              episode: lease.episode, mediaOverride: lease.media, proxyPath: lease.proxyPath });
            if (res.destroyed) return;
            requireSession(owner); ensureVisible(lease.category);
            if (!valid()) throw Object.assign(new Error('播放源已修改，请刷新后重试'), { status: 409 });
            if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > position || end <= position || end - start > 100
              || typeof content !== 'string' || !/^WEBVTT\b/.test(content) || Buffer.byteLength(content) > 512 * 1024)
              throw Object.assign(new Error('内嵌字幕片段无效'), { status: 502 });
            if (!cached) lease.rememberCaption?.(index, position, { start, end, content });
            return json(res, 200, { start, end, content });
          } finally {
            res.removeListener('close', cancel);
            lease?.release?.();
          }
        }
        if (['/api/transcode/start', '/api/transcode/bitmap-subtitles'].includes(path) && method === 'POST') {
          const body = await readBody(req);
          const inspectSubtitles = path === '/api/transcode/bitmap-subtitles', bitmapSubtitle = body?.bitmapSubtitle;
          const line = body?.line === undefined ? 0 : body.line, episode = body?.episode === undefined ? 0 : body.episode;
          const position = body?.position === undefined ? 0 : body.position, speed = body?.speed === undefined ? 1 : body.speed;
          const quality = body?.quality === undefined ? 720 : body.quality;
          if (!Number.isSafeInteger(line) || !Number.isSafeInteger(episode) || line < 0 || episode < 0 ||
              typeof position !== 'number' || !Number.isFinite(position) || position < 0 || position > 86400 ||
              ![0.5, 0.75, 1, 1.25, 1.5, 2, 3].includes(speed) || ![720, 1080, 2160].includes(quality)) throw badRequest('转码线路、进度、倍速或清晰度不正确');
          if (bitmapSubtitle !== undefined && (!Number.isSafeInteger(bitmapSubtitle) || bitmapSubtitle < 0 || bitmapSubtitle > 1023 || inspectSubtitles)) throw badRequest('图像字幕轨道无效');
          if (body?.liveId !== undefined && (inspectSubtitles || bitmapSubtitle !== undefined)) throw badRequest('直播线路不支持刻录内嵌字幕');
          const snapshot = store.config(), owner = hashToken(token);
          const controller = new AbortController(), cancel = () => { if (!res.writableEnded) controller.abort(Object.assign(new Error('播放请求已取消'), { status: 499 })); };
          res.once('close', cancel); res.once('finish', () => res.removeListener('close', cancel));
          let selected, category, unchanged, mediaOverride, proxyPath, trustedColorProbe, inspectionLease;
          if (body?.quarkAsset !== undefined) {
            const lease = await cloudMedia.playback(text(body.quarkAsset, '夸克影片标识', 200), { owner, quality, signal: controller.signal, valid: () => !controller.signal.aborted && store.authenticated(owner),
              ...(inspectSubtitles || bitmapSubtitle !== undefined ? { originalFile: true } : {}), ...(inspectSubtitles ? { deferOriginalColor: true } : {}) });
            if (inspectSubtitles) {
              inspectionLease = lease;
              res.once('close', () => inspectionLease.release?.());
            }
            selected = lease.episode; category = lease.category; ensureVisible(category);
            mediaOverride = lease.media; proxyPath = lease.proxyPath; unchanged = lease.valid;
            if (lease.originalDolby && selected.type !== 'hls' && selected.colorSpace === 'dolby-vision' && selected.sourceColorSpace === 'dolby-vision' &&
                lease.colorProbe?.colorSpace === 'dolby-vision' && supportsDolbyMapping(lease.colorProbe)) trustedColorProbe = { ...lease.colorProbe };
          } else if (body?.liveId !== undefined) {
            const result = await liveService.list(snapshot);
            const channel = result.channels.find(item => item.id === text(body.liveId, '频道标识', 200));
            selected = liveEpisode(liveLine(channel, line, body.streamId));
            if (managedMedia) { mediaOverride = managedMedia; proxyPath = IPTV_PATH; }
            unchanged = () => JSON.stringify(snapshot.liveSources) === JSON.stringify(store.config().liveSources);
            if (position !== 0 || speed !== 1) throw badRequest('直播兼容播放不支持跳转或倍速');
          } else {
            const source = snapshot.sources.find(item => item.id === body?.source && item.enabled !== false);
            if (!source) throw badRequest('请选择启用的影视源');
            const detail = await catalog.detail(availableConfig(snapshot), source.id, text(body?.id, '影片标识', 200));
            category = detail.category; ensureVisible(category);
            selected = detail.lines[line]?.episodes[episode];
            unchanged = () => store.config().sources.some(item => item.id === source.id && item.api === source.api && item.enabled !== false);
          }
          if (!selected || !['hls', 'mp4', 'mkv', 'webm', 'avi', 'mpegts'].includes(selected.type)) throw badRequest('请选择有效的媒体');
          if (!unchanged()) throw Object.assign(new Error('播放源已修改，请刷新后重试'), { status: 409 });
          const valid = () => !controller.signal.aborted && store.authenticated(owner) && unchanged() && (category !== 'adult' || store.config().showAdult === true);
          const input = { episode: selected, owner, valid, ...(mediaOverride ? { mediaOverride, proxyPath } : {}) };
          if (inspectSubtitles) {
            const probe = { ...input, signal: controller.signal };
            const { tracks, textTracks } = inspectionLease && transcodeService.subtitleTracks
              ? await transcodeService.subtitleTracks(probe) : { tracks: await transcodeService.bitmapSubtitles(probe) };
            if (controller.signal.aborted) return;
            requireSession(owner); ensureVisible(category);
            if (!unchanged()) throw Object.assign(new Error('播放源已修改，请刷新后重试'), { status: 409 });
            return json(res, 200, { tracks, ...(textTracks?.length ? { textTracks } : {}) });
          }
          const result = await transcodeService.start({ ...input, position, speed, quality, signal: controller.signal, live: body?.liveId !== undefined, ...(trustedColorProbe ? { trustedColorProbe } : {}), ...(bitmapSubtitle !== undefined ? { bitmapSubtitle } : {}) });
          if (!valid()) {
            await transcodeService.cancel(result.id, owner);
            ensureVisible(category);
            throw Object.assign(new Error('播放配置或会话已变更，请刷新后重试'), { status: 409 });
          }
          return json(res, 200, result);
        }
        if (path === '/api/sources/status' && method === 'GET') return json(res, 200, { ...sourceService.status(), liveSources: liveService.status?.(store.config()) ?? [], discovery: discoveryService.status() });
        if (path === '/api/sources/discover' && method === 'POST') {
          await readBody(req);
          await discoveryService.discover();
          await liveService.probe?.(store.config());
          return json(res, 200, { ...sourceService.status(), liveSources: liveService.status?.(store.config()) ?? [], discovery: discoveryService.status() });
        }
        if (path === '/api/sources/probe' && method === 'POST') {
          await readBody(req);
          const result = await sourceService.probe();
          await liveService.probe?.(store.config());
          return json(res, 200, { ...result, liveSources: liveService.status?.(store.config()) ?? [], discovery: discoveryService.status() });
        }
        if (path === '/api/sources/update' && method === 'POST') {
          await readBody(req);
          const result = await sourceService.update();
          await liveService.list(store.config(), { refresh: true });
          return json(res, 200, { ...result, liveSources: liveService.status?.(store.config()) ?? [], discovery: discoveryService.status() });
        }
        if (managedMedia && path === IPTV_PATH && ['GET', 'HEAD'].includes(method)) {
          return await managedMedia.serve(req, res, url.searchParams.get('token'));
        }
        if (managedMedia && path === '/api/live/logo' && method === 'GET') {
          const id = url.searchParams.get('id');
          if (!/^[a-f0-9]{24}$/.test(id || '')) throw badRequest('频道标识无效');
          const result = await liveService.list(store.config());
          const logo = result.channels.find(item => item.id === id)?.logo;
          if (!logo) return json(res, 404, { error: '频道没有台标' });
          const upstream = await iptvRequest(logo, { timeout: 5000, signal: AbortSignal.timeout(6000) });
          try {
            if (upstream.statusCode !== 200) return json(res, 404, { error: '台标暂不可用' });
            const bytes = await readBuffer(upstream, 512 * 1024);
            const mime = bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'image/png'
              : bytes.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg'
              : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : '';
            if (!mime) return json(res, 415, { error: '不支持的台标格式' });
            res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'private, max-age=21600', 'X-Content-Type-Options': 'nosniff' });
            return res.end(bytes);
          } finally { upstream.destroy(); }
        }
        if (path === '/api/live' && method === 'GET') {
          const result = await liveListing(url.searchParams, { refresh: url.searchParams.get('refresh') === '1' });
          return json(res, 200, url.searchParams.get('verified') === '1'
            ? { ...result, channels: result.channels.filter(channel => channel.streams.some(stream => stream.status === 'ok')) } : result);
        }
        if (path === '/api/live/probe' && method === 'POST') {
          const input = await readBody(req);
          if (input?.id !== undefined && (typeof input.id !== 'string' || !/^[\w-]{1,80}$/.test(input.id))) throw badRequest('频道标识无效');
          await liveService.probe?.(store.config(), input?.id === undefined ? undefined : { id: input.id });
          return json(res, 200, await liveListing(url.searchParams));
        }
        if (path === '/api/live/playback' && method === 'GET') {
          const snapshot = store.config();
          const result = await liveService.list(snapshot);
          if (JSON.stringify(snapshot.liveSources) !== JSON.stringify(store.config().liveSources)) throw Object.assign(new Error('直播源已修改，请刷新频道列表'), { status: 409 });
          const channel = result.channels.find(item => item.id === url.searchParams.get('id'));
          const line = Number(url.searchParams.get('line') ?? 0);
          const stream = liveEpisode(liveLine(channel, line, url.searchParams.get('streamId') ?? undefined));
          const playback = (managedMedia || media).playback({ live: true, lines: [{ episodes: [stream] }] }, 0, 0);
          if (managedMedia) return json(res, 200, { ...playback, managed: true });
          if (stream.programFeed) return json(res, 200, { ...playback, programFeed: true });
          return json(res, 200, stream.stationFeed ? { ...playback, stationFeed: true } : playback);
        }
        if (path === '/api/live/report' && method === 'POST') {
          const body = await readBody(req);
          const snapshot = store.config();
          const result = await liveService.list(snapshot);
          if (JSON.stringify(snapshot.liveSources) !== JSON.stringify(store.config().liveSources)) throw Object.assign(new Error('直播源已修改，请刷新频道列表'), { status: 409 });
          if (!['ok', 'error', 'stall'].includes(body?.status)) throw badRequest('频道播放报告格式不正确');
          const channel = result.channels.find(item => item.id === body.id);
          const stream = liveLine(channel, body.line === undefined && body.streamId !== undefined ? 0 : body.line, body.streamId);
          if (liveService.feedback) liveService.feedback(stream.url, body.status);
          else liveService.report?.(stream.url, body.status);
          return json(res, 200, { ok: true });
        }
        if (path === '/api/ratings' && method === 'GET') {
          if (url.searchParams.get('source') === 'quark-library') {
            const detail = await cloudCatalog.detail(quarkTitleId(url.searchParams.get('id')));
            requireSession(hashToken(token)); ensureVisible(detail.category);
            if (String(detail.id).startsWith('tmdb:')) return json(res, 200, { douban: null, tmdb: detail.tmdb ?? null, configured: true, errors: detail.errors || [] });
            const score = detail.douban?.score;
            return json(res, 200, { douban: Number.isFinite(score) && score > 0 && score <= 10 ? { ...detail.douban, url: `https://movie.douban.com/subject/${detail.id}/`, attribution: detail.douban.attribution || '豆瓣公开条目' } : null,
              tmdb: null, configured: true, errors: [...(Array.isArray(detail.errors) ? detail.errors : []), ...(Number.isFinite(score) && score > 0 && score <= 10 ? [] : ['豆瓣公开条目暂无评分'])] });
          }
          const detail = await catalog.detail(availableConfig(store.config()), url.searchParams.get('source'), url.searchParams.get('id'));
          ensureVisible(detail.category);
          const result = await ratingService.get(detail);
          ensureVisible(detail.category);
          return json(res, 200, result);
        }
        if (path === '/api/player/preferences' && method === 'GET') {
          const key = text(url.searchParams.get('key'), '影片标识', 8192);
          const value = readPlayerPreferences(key);
          if (url.searchParams.has('scope')) value.scope = key === householdKey ? 'household' : value.updated ? 'film' : 'inherited';
          return json(res, 200, value);
        }
        if (path === '/api/player/preferences' && method === 'PUT') {
          const input = await readBody(req);
          const key = text(input?.key, '影片标识', 8192);
          const old = store.get('player-preferences', key);
          const row = validatePlayerPreferences({ ...input,
            danmakuRows: input.danmakuRows === undefined ? old?.danmakuRows : input.danmakuRows,
            skipAds: input.skipAds === undefined ? old?.skipAds : input.skipAds,
            adRanges: input.adRanges === undefined ? old?.adRanges : input.adRanges });
          if (key === householdKey) return json(res, 200, store.save('player-defaults', { ...row, skipAds: false, adRanges: [] }));
          // A per-file ad marker must never pin the current household defaults to this film.
          if (input.adsOnly === true || input.followDefaults === true) {
            const base = input.followDefaults === true || !old ? { key, followDefaults: true } : old;
            store.save('player-preferences', { ...base, skipAds: row.skipAds, adRanges: row.adRanges });
            return json(res, 200, readPlayerPreferences(key));
          }
          return json(res, 200, store.save('player-preferences', row));
        }
        if (path === '/api/ads' && method === 'GET') {
          const snapshot = store.config();
          const line = Number(url.searchParams.get('line') ?? 0), episode = Number(url.searchParams.get('episode') ?? 0);
          if (!Number.isSafeInteger(line) || !Number.isSafeInteger(episode) || line < 0 || episode < 0) throw badRequest('播放线路或剧集不正确');
          const source = snapshot.sources.find(item => item.id === url.searchParams.get('source') && item.enabled !== false);
          const detail = await catalog.detail(availableConfig(snapshot), url.searchParams.get('source'), url.searchParams.get('id'));
          ensureVisible(detail.category);
          const selected = detail.lines[line]?.episodes[episode];
          if (!selected || !source) throw badRequest('请选择有效的影片、线路和剧集');
          const result = await adService.inspect(selected);
          ensureVisible(detail.category);
          if (!store.config().sources.some(item => item.id === source.id && item.api === source.api && item.enabled !== false)) throw Object.assign(new Error('影视源已修改，请重新选择'), { status: 409 });
          return json(res, 200, result);
        }
        if (['/api/danmaku', '/api/danmaku/binding'].includes(path) && method === 'GET') {
          const episode = url.searchParams.get('episode') ?? '0';
          const value = { key: url.searchParams.get('key'), episode: /^-?\d+(?:\.\d+)?$/.test(episode) ? Number(episode) : episode,
            ...Object.fromEntries(['title', 'year', 'type', 'episodeName', 'aliases'].filter(name => url.searchParams.has(name)).map(name => [name, url.searchParams.get(name)])) };
          return json(res, 200, path.endsWith('/binding') ? danmakuService.binding(value) : await danmakuService.list(value));
        }
        if (path === '/api/danmaku' && method === 'POST') return json(res, 200, danmakuService.send(await readBody(req)));
        if (path === '/api/danmaku/binding' && method === 'PUT') return json(res, 200, await danmakuService.bind(await readBody(req)));
        if (path === '/api/browse' && method === 'GET') {
          const category = url.searchParams.get('category') ?? 'movie';
          ensureVisible(category);
          const snapshot = store.config();
          const current = listingConfig(snapshot);
          const selected = url.searchParams.get('source') ?? undefined;
          const isolatedSelection = selected && !current.sources.some(s => s.enabled !== false) &&
            snapshot.sources.some(s => s.id === selected && s.enabled !== false);
          const result = await catalog.browse(current, {
            category,
            page: url.searchParams.get('page') ?? '1',
            source: isolatedSelection ? undefined : selected,
            ...(url.searchParams.get('snapshot') === '1' ? { snapshot: true } : {}),
            ...(url.searchParams.get('resume') === '1' ? { resume: true } : {}),
            ...Object.fromEntries(['genre', 'year', 'country', 'platform', 'sort'].filter(key => url.searchParams.has(key)).map(key => [key, url.searchParams.get(key)])),
            ...(url.searchParams.get('progressive') === '1' ? { progressive: true } : {}),
          });
          requireSession(hashToken(token));
          ensureVisible(category);
          const latest = store.config();
          const available = new Set(availableConfig(latest).sources.map(row => row.id));
          if (JSON.stringify(snapshot.sources) !== JSON.stringify(latest.sources) || current.sources.some(row => !available.has(row.id))) {
            throw Object.assign(new Error('影视源已修改，请刷新列表'), { status: 409 });
          }
          reportOutage(result, snapshot, current, url.searchParams.get('progressive') === '1');
          return json(res, 200, result);
        }
        if (path === '/api/search' && method === 'GET') {
          const q = url.searchParams.get('q')?.trim();
          if (!q || q.length > 100) throw badRequest('请输入 1–100 字的搜索内容');
          const snapshot = store.config();
          const current = listingConfig(snapshot);
          const result = await catalog.search(current, q, url.searchParams.get('progressive') === '1' ? { progressive: true } : {});
          reportOutage(result, snapshot, current, url.searchParams.get('progressive') === '1');
          if (JSON.stringify(snapshot.sources) !== JSON.stringify(store.config().sources)) throw Object.assign(new Error('影视源已修改，请重新搜索'), { status: 409 });
          if (store.config().showAdult !== true) {
            result.groups = result.groups.flatMap(group => {
              const items = group.items.filter(item => item.category !== 'adult');
              if (!items.length) return [];
              const { source, id, ...fields } = items[0];
              return [{ ...group, ...fields, category: fields.category, items }];
            });
          }
          return json(res, 200, result);
        }
        if (path === '/api/detail' && method === 'GET') {
          const detail = await catalog.detail(availableConfig(store.config()), url.searchParams.get('source'), url.searchParams.get('id'));
          ensureVisible(detail.category);
          return json(res, 200, detail);
        }
        if (path === '/api/playback' && method === 'GET') {
          const line = Number(url.searchParams.get('line') ?? 0);
          const episode = Number(url.searchParams.get('episode') ?? 0);
          if (!Number.isSafeInteger(line) || !Number.isSafeInteger(episode) || line < 0 || episode < 0) throw badRequest('播放线路或剧集不正确');
          const detail = await catalog.detail(availableConfig(store.config()), url.searchParams.get('source'), url.searchParams.get('id'));
          ensureVisible(detail.category);
          return json(res, 200, media.playback(detail, line, episode));
        }
        if ((path === '/api/playability' && method === 'GET') || (path === '/api/playability/report' && method === 'POST')) {
          const body = method === 'POST' ? await readBody(req) : Object.fromEntries(url.searchParams);
          const line = Number(body?.line ?? 0), episode = Number(body?.episode ?? 0);
          if (!Number.isSafeInteger(line) || !Number.isSafeInteger(episode) || line < 0 || episode < 0) throw badRequest('播放线路或剧集不正确');
          const snapshot = store.config();
          const source = snapshot.sources.find(item => item.id === body?.source && item.enabled !== false);
          if (!source) throw badRequest('请选择启用的影视源');
          const detail = await catalog.detail(availableConfig(snapshot), body?.source, body?.id);
          ensureVisible(detail.category);
          const selected = detail.lines[line]?.episodes[episode];
          if (!selected || method === 'POST' && !['ok', 'error'].includes(body?.status)) throw badRequest('请选择有效的影片、剧集和播放状态');
          if (!store.config().sources.some(item => item.id === source.id && item.api === source.api && item.enabled !== false)) throw Object.assign(new Error('影视源已修改，请刷新影片'), { status: 409 });
          const result = method === 'POST' ? playabilityService.report(selected, body.status === 'ok') : await playabilityService.check(selected);
          ensureVisible(detail.category);
          const currentSource = store.config().sources.find(item => item.id === source.id && item.enabled !== false);
          if (!currentSource || currentSource.api !== source.api) throw Object.assign(new Error('影视源已修改，请刷新影片'), { status: 409 });
          return json(res, 200, result);
        }
        if (path === '/api/media' && ['GET', 'HEAD'].includes(method)) return await media.serve(req, res, url.searchParams.get('token'));
        if (path === '/api/state' && method === 'GET') return json(res, 200, { favorites: visibleEntries('favorites'), history: visibleEntries('history') });
        for (const kind of ['favorites', 'history']) {
          if (path !== `/api/${kind}`) continue;
          if (method === 'GET') return json(res, 200, visibleEntries(kind));
          if (method === 'POST') {
            const input = await readBody(req), record = validateRecord(input, kind === 'history');
            if (kind === 'history' && !acceptProgress(hashToken(token), path, record.key, input.writeOrder)) {
              return json(res, 200, { saved: false, stale: true });
            }
            return json(res, 200, store.save(kind, record));
          }
          if (method === 'DELETE') {
            const key = url.searchParams.get('key');
            if (kind === 'favorites' && !key) throw badRequest('请指定要删除的收藏');
            store.remove(kind, key); return json(res, 200, { ok: true });
          }
        }
        return json(res, 404, { error: '接口不存在' });
      }
      if (method !== 'GET' && method !== 'HEAD') return json(res, 405, { error: '请求方法不支持' });
      const decoded = decodeURIComponent(path);
      if (decoded.includes('\0') || decoded.includes('\\')) throw badRequest('路径不正确');
      let file = path === '/vendor/hls.min.js' ? resolve(root, 'node_modules/hls.js/dist/hls.min.js')
        : resolve(publicDir, `.${decoded === '/' ? '/index.html' : decoded}`);
      if (path !== '/vendor/hls.min.js' && !file.startsWith(publicDir + sep)) return json(res, 403, { error: '访问被拒绝' });
      let info;
      try { info = await stat(file); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (extname(file)) return json(res, 404, { error: '文件不存在' });
        file = resolve(publicDir, 'index.html'); info = await stat(file);
      }
      if (!info.isFile()) return json(res, 404, { error: '文件不存在' });
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
      if (Object.hasOwn(types, extname(file)) && info.size <= 2 * 1024 * 1024) {
        const stamp = `${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
        let entry = staticFiles.get(file);
        if (entry?.stamp !== stamp) {
          entry = { stamp, promise: readFile(file).then(async body => ({ body, compressed: await gzip(body),
            hash: createHash('sha256').update(body).digest('base64url') })).catch(error => {
            if (staticFiles.get(file) === entry) staticFiles.delete(file); throw error;
          }) };
          if (staticFiles.size >= 32) staticFiles.delete(staticFiles.keys().next().value);
          staticFiles.set(file, entry);
        }
        const asset = await entry.promise;
        const encoding = String(req.headers['accept-encoding'] || '').split(',').find(value => /^\s*gzip(?:\s*;|\s*$)/i.test(value));
        const quality = encoding?.match(/;\s*q\s*=\s*([0-9.]+)/i)?.[1];
        const compressed = !!encoding && (quality === undefined || Number(quality) > 0 && Number(quality) <= 1);
        const body = compressed ? asset.compressed : asset.body;
        const etag = `"${asset.hash}${compressed ? '-gzip' : ''}"`;
        res.setHeader('Content-Type', types[extname(file)]); res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Vary', 'Accept-Encoding'); res.setHeader('ETag', etag);
        res.setHeader('Last-Modified', info.mtime.toUTCString());
        if (compressed) res.setHeader('Content-Encoding', 'gzip');
        const tags = req.headers['if-none-match']?.split(',').map(tag => tag.trim().replace(/^W\//, ''));
        const modifiedSince = Date.parse(req.headers['if-modified-since']);
        if (tags ? tags.includes('*') || tags.includes(etag) : Number.isFinite(modifiedSince) && Math.floor(info.mtimeMs / 1000) <= Math.floor(modifiedSince / 1000)) {
          res.writeHead(304); return res.end();
        }
        res.setHeader('Content-Length', body.length); res.writeHead(200);
        return res.end(method === 'HEAD' ? undefined : body);
      }
      res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream', 'Content-Length': info.size, 'Cache-Control': 'no-cache' });
      if (method === 'HEAD') res.end();
      else createReadStream(file).on('error', (error) => { logger.error(error); res.destroy(); }).pipe(res);
    } catch (error) {
      const status = error.status ?? 500;
      if (status >= 500) logger.error(error);
      if (!res.headersSent) json(res, status, { error: status === 500 ? '服务发生错误，请查看后台日志' : error.message, ...(status === 401 && error.quarkSafe === true && error.quarkAuth === true ? { quarkAuth: true } : {}), ...(status === 409 && ['TRANSCODE_INPUT_NOT_SEEKABLE', 'LIVE_PLAYLIST_SWITCH'].includes(error.code) ? { code: error.code } : {}) });
      else res.destroy(error);
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return {
    server, store, maintenance: sourceService, live: liveService, discovery: discoveryService, quark: quarkService, quarkSearch: searchPool, quarkCatalog: cloudCatalog,
    async close() { cloudMedia.invalidate(); await Promise.all([catalog.stop?.(), sourceService.stop?.(), liveService.stop?.(), discoveryService.stop?.(), transcodeService.close?.(), quarkService.stop?.(), searchPool.stop?.(), cloudCatalog.stop?.(), cloudPosters.stop?.()]); if (server.listening) { const done = new Promise((ok) => server.close(ok)); server.closeIdleConnections(); await done; } store.close(); },
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const port = Number(process.env.PORT ?? 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须是 1–65535 的整数');
    const app = createApp();
    app.server.listen(port, '0.0.0.0', () => { app.maintenance.start(); app.live.start?.(); app.discovery.start(); app.quark.start?.(); app.quarkSearch.start?.(); app.quarkCatalog.start?.(); console.log(`VipVideo Web 正在监听端口 ${port}`); });
    app.server.on('error', (error) => { console.error(error); process.exitCode = 1; app.store.close(); });
    let stopping = false;
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
      if (stopping) return; stopping = true;
      const timer = setTimeout(() => { app.server.closeAllConnections(); }, 5000).unref();
      await app.close(); clearTimeout(timer);
    });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
