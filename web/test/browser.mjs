import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createApp } from '../server.mjs';
import { indexHomeItems } from '../lib/home-groups.mjs';
import { parsePlaylist } from '../lib/live.mjs';

// 用浏览器可解码的静音 WAV 验证媒体事件，HLS 转发与真实 URL 解析由模块测试覆盖。
function silentMedia(seconds = 30) {
  const samples = seconds * 8000;
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVE', 8);
  bytes.write('fmt ', 12); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(samples * 2, 40);
  return bytes;
}

const key = JSON.stringify(['星海旅途', '2025', 'series']);
const summary = { key, title: '星海旅途', year: '2025', type: 'series', category: 'tv', typeName: '国产剧', remarks: '更新至2集', poster: '' };
const items = [{ ...summary, source: 'first', id: '1' }, { ...summary, source: 'second', id: '2' }];
function fixture(title, type, id, typeName, remarks = '正片', sources = ['first', 'second']) {
  const value = { key: JSON.stringify([title, '2025', type]), title, year: '2025', type, category: typeName.includes('动漫') ? 'anime' : type === 'series' ? 'tv' : 'movie', typeName, remarks, poster: '' };
  return { ...value, items: sources.map(source => ({ ...value, source, id })) };
}
const movie = fixture('海风来信', 'movie', 'movie', '剧情片');
movie.douban = { id: 'fixture-subject', score: 7.7, votes: 123 }; movie.items.forEach(item => { item.douban = movie.douban; });
movie.poster = 'https://fixtures.example/movie-poster.svg'; movie.items.forEach(item => { item.poster = movie.poster; });
const moviePage2 = fixture('晴天笔记', 'movie', 'movie-page2', '喜剧片');
const anime = fixture('动画旅人', 'series', 'anime', '国产动漫', '全2集');
const variety = fixture('周末栏目样例', 'series', 'variety', '综艺', '更新至2期');
variety.category = 'variety'; variety.items.forEach(item => { item.category = 'variety'; });
const broken = fixture('故障换源', 'series', 'broken', '国产剧', '全2集');
const badDetail = fixture('详情重试', 'movie', 'bad-detail', '剧情片');
const doomed = fixture('有限重试', 'series', 'doomed', '国产剧', '全2集', ['first', 'second', 'third', 'fourth']);
const slow = fixture('慢响应', 'series', 'slow', '国产剧', '全2集');
const hlsPriority = fixture('HLS选择样例', 'series', 'hls-priority', '国产剧', '全2集');
const controlsFilm = fixture('播放器样例', 'series', 'controls', '国产剧', '全2集');
const compatibilityFilm = fixture('兼容播放样例', 'series', 'compatibility', '国产剧', '全2集', ['first']);
const adFilm = fixture('广告时段样例', 'series', 'ad-hls', '国产剧', '全2集');
const quarkFilm = fixture('网盘当前集样例', 'series', 'quark', '国产剧', '全2集');
const cloudFilm = { ...quarkFilm, key: JSON.stringify(['quark-library', '1234567']), source: 'quark-library', id: '1234567', poster: 'https://img3.doubanio.com/view/photo/m_ratio_poster/public/p2935800697.jpg', description: '暂无中文简介。2025年电视剧，剧情类型。', descriptionLanguage: 'unavailable', originalDescription: 'An official English synopsis.', douban: { id: '1234567', score: 8.3, url: 'https://movie.douban.com/subject/1234567/' }, aliases: [], genres: ['剧情'], episodeCount: 2, lines: [{ name: '夸克网盘', episodes: [{ name: '第1集' }, { name: '第2集' }] }] };
const cloudMovie = { ...cloudFilm, key: JSON.stringify(['quark-library', '7654321']), id: '7654321', title: '夸克电影样例', type: 'movie', category: 'movie', episodeCount: null, lines: [{ name: '夸克网盘', episodes: [{ name: '正片' }] }], douban: { id: '7654321', score: 7.2, url: 'https://movie.douban.com/subject/7654321/' } };
const cloudAssetId = (shareId, fileId) => createHash('md5').update(shareId + ':' + fileId).digest('hex');
const cloudPosterPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const cloudPosterReads = [], cloudPosterDirectReads = [];
const progressiveFast = fixture('渐进先到样例', 'movie', 'progressive-fast', '剧情片', '正片', ['first']);
const progressiveSlow = fixture('渐进后到样例', 'movie', 'progressive-slow', '剧情片', '正片', ['second']);
const progressiveAnime = fixture('动画后到样例', 'series', 'progressive-anime', '国产动漫', '全2集', ['second']);
const verifiedFilm = fixture('可播放验证样例', 'series', 'verified', '国产剧', '全2集', ['first', 'second', 'third']);
const adult = fixture('限制级样例', 'movie', 'adult', '限制级', '样例');
adult.category = 'adult'; adult.items.forEach(item => { item.category = 'adult'; });
const categoryBoundary = fixture('分类边界样例', 'movie', 'category-normal', '剧情片', '样例');
const categoryAdult = { ...categoryBoundary.items[0], source: 'third', id: 'category-adult', category: 'adult', typeName: '限制级' };
const mixedCategory = { ...categoryBoundary, category: 'adult', typeName: '限制级', items: [...categoryBoundary.items, categoryAdult] };
function facetFixture(title, id, year, genre, releaseDate = '') {
  const base = fixture(title, 'movie', id, `${genre}片`);
  const fields = { year, key: JSON.stringify([title, year, 'movie']), genres: [genre], releaseDate };
  return { ...base, ...fields, items: base.items.map(item => ({ ...item, ...fields })) };
}
const facetEarly = facetFixture('喜剧春日样例', 'facet-early', '2025', '喜剧', '2025-02-04');
const facetNew = facetFixture('喜剧新片样例', 'facet-new', '2025', '喜剧', '2025-12-02');
const facetUnknown = facetFixture('喜剧日期未知样例', 'facet-unknown', '2026', '喜剧');
const facetOld = facetFixture('惊悚旧片样例', 'facet-old', '2024', '惊悚', '2024-11-13');
const facetHorror = facetFixture('恐怖旧片样例', 'facet-horror', '2023', '恐怖');
const facetClassic = facetFixture('喜剧老片样例', 'facet-classic', '1960', '喜剧', '1960-01-01');
const facetFilms = [facetEarly, facetNew, facetUnknown, facetOld, facetHorror, facetClassic];
const groups = [{ ...summary, items }, movie, moviePage2, anime, variety, broken, badDetail, doomed, slow, hlsPriority, controlsFilm, compatibilityFilm, adFilm, quarkFilm, progressiveFast, progressiveSlow, progressiveAnime, verifiedFilm, adult, mixedCategory, ...facetFilms];
let delayAdultDetail = false;
const catalogRequests = [];
const maintenance = { probeCount: 0, updateCount: 0, discoverCount: 0, statusReads: 0, checkedAt: 0, updatedAt: 0 };
const liveRequests = [];
let liveFailures = [];
const liveReports = [], danmakuRequests = [], playerRequests = [];
const playabilityRequests = [], playabilityReports = [], playableResults = new Map();
const transcodeStarts = [], transcodeStops = [];
let transcodeMode = 'disabled', transcodeDuration = 1200, transcodeAcceleration = 'software', holdTranscode = false, releaseTranscode;
let holdTranscodeStop = false, releaseTranscodeStop, failTranscodeStop = false;
let holdCandidateSearch = false, releaseCandidateSearch;
let holdState = false, releaseStates = [], progressiveBrowse = null, progressiveSearch = null, liveProgress = null;
let facetScenario = false, facetProgress = null;
let metadataProgress = null;
const fixtureGenres = ['喜剧', '惊悚', '恐怖', '动作', '爱情', '科幻', '悬疑', '犯罪', '战争', '剧情', '动画', '冒险', '奇幻', '家庭', '历史', '纪录', '武侠', '古装', '音乐', '运动', '青春'];
const fixtureFacets = { genres: fixtureGenres, years: [...new Set(facetFilms.map(item => item.year))], countries: ['美国', '日本'] };
const quarkMovieGenres = ['动作', '喜剧', '爱情', '科幻', '犯罪', '冒险', '恐怖', '动画', '战争', '悬疑', '灾难', '青春'];
const quarkCountries = ['中国', '美国', '日本', '韩国', '泰国', '印度', '英国', '法国', '德国', '加拿大', '西班牙', '意大利', '澳大利亚', '其他'];
const quarkYears = Array.from({ length: 11 }, (_, index) => String(2026 - index));
const quarkFilter = (page, name) => page.getByRole('group', { name: `夸克${name}`, exact: true });
const homeCategories = { movie: '电影', tv: '电视剧', anime: '动漫', variety: '综艺', 'motion-comic': '动态漫 / AI 漫剧', adult: '三级' };
const homeFilter = (page, name) => page.getByRole('group', { name, exact: true });
const filterTag = (group, name) => group.getByRole('button', { name, exact: true });
async function chooseHomeFilter(page, label, name) {
  const field = homeFilter(page, label), tag = filterTag(field, name);
  if (label === '上映年份' && !await tag.isVisible() && await filterTag(field, '更多年份').isVisible()) await filterTag(field, '更多年份').click();
  await tag.click();
  await field.getByRole('button', { name, exact: true, pressed: true }).waitFor();
}
const apiReads = [], vendorReads = [];
let nextContextId = 0;
let holdVendor = false, releaseVendor;
let probeActive = 0, probeMax = 0, holdVerifiedProbe = false, releaseVerifiedProbes = [];
let holdDoomedProbe = false, holdDoomedMedia = false, releaseDoomedMedia;
const releaseDoomedProbes = [];
const preferences = new Map(), bindings = new Map(), comments = new Map();
let holdPreferences = false, releasePreferences;
const adRequests = [];
let adMetadataMode = 'none', holdAdMetadata = false, releaseAdMetadata, maintenanceHealth = false;
const quarkRequests = [], quarkProgress = [], quarkAssets = new Map();
let quarkCookie = '', quarkMode = 'matched', holdQuarkResources = false, releaseQuarkResources;
let quarkResourceReply = null;
let quarkAssetPosition = 0;
let quarkChoicesFixture = false, quarkFilesFixture = 'matched';
let quarkSubtitleFixture = false, releaseQuarkSubtitle = null;
let automaticSubtitleFixture = '', releaseAutomaticSubtitle = null;
let savedDirectoryWait, releaseSavedDirectory;
let releaseSubtitleChoice = null, expiredSubtitleMatches = 0;
let quarkCleanupReply = null, automaticDanmakuFixture = false;
let quarkQualityFixture = '', quarkSavedFixture = false;
const onlineSubtitleChoices = [
  { id: 'a'.repeat(32), label: 'The Furious.2025.2160p.WEB-DL', provider: 'assrt', language: 'zh-Hant' },
  { id: 'b'.repeat(32), label: 'The Furious.2026.2160p.MA.WEB-DL', provider: 'opensubtitles', language: 'zh-Hans' },
];
const refreshedSubtitleChoices = [
  { ...onlineSubtitleChoices[1], id: 'c'.repeat(32), provider: 'subdl' },
  { ...onlineSubtitleChoices[1], id: 'd'.repeat(32) },
];
const duplicateSubtitleChoices = [...refreshedSubtitleChoices, { ...onlineSubtitleChoices[1], id: 'e'.repeat(32) }];
const publicSubtitleChoice = { ...onlineSubtitleChoices[1], provider: 'stremio' };
const subtitleFixtures = {
  srt: '1\n00:00:00,000 --> 00:00:04,000\n开头字幕\n\n2\n00:00:05,000 --> 00:00:10,000\n续播字幕\n\n3\n00:00:20,000 --> 00:00:25,000\n末段字幕\n',
  vtt: 'WEBVTT\n\nNOTE 备注不应显示\n00:00.000 --> 00:03.000\n这不是字幕\n\n00:00.000 --> 00:04.000\nVTT 第一行\n第二行\n',
  ass: '[Script Info]\nTitle: 测试\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:00:04.00,Default,,0,0,0,,{\\b1}ASS 字幕,含逗号\\N第二行\n',
};
let holdQuarkPrepare = false, releaseQuarkPrepare, holdQuarkPlayback = false, releaseQuarkPlayback, quarkPendingChecks = 0;
let quarkFolderRepairFails = false, holdQuarkFolderRepair = false, releaseQuarkFolderRepair;
const heldQuarkFileReads = new Map();
const quarkSettings = { configured: false, enabled: false, autoSave: true, cleanupEnabled: true, qasTelegramConfigured: false, subtitleProviderConfigured: false, retentionDays: 7, maxDailyTransfers: 10, maxDailyBytes: 3_000_000_000_000, searchApi: '', account: { connected: false, label: '' }, managedFiles: 0, lastCleanup: 0, lastError: '', searchPool: { enabled: true, discovering: false, lastDiscovery: 0, lastHealth: 0, healthy: 2, pending: 1, suspended: 1, candidates: [] } };
const episodeKey = (film, episode) => JSON.stringify([film, episode]);
function fixtureEpisode(value) {
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value.trim());
  if (typeof value === 'string' && value.trim() && value.length <= 500 && !/[\u0000-\u001f]/.test(value)) return value.trim();
  return Number.isInteger(value) && value >= 0 && value <= 10000 ? value : null;
}
comments.set(episodeKey(controlsFilm.key, '第1集'), [
  { id: 'family-seed', time: 2, text: '家庭样例', color: '#ffffff', origin: 'family' },
  ...Array.from({ length: 16 }, (_value, index) => ({ id: `family-cap-${index}`, time: 8, text: `同屏样例 ${index}`, color: '#ffffff', origin: 'family' })),
]);
let holdMovieRatings = false, releaseMovieRatings;
let fixtureImportWarnings = false;
const savedConfigBodies = [];
const channels = [
  { id: 'test-tv-one', name: '测试电视一', group: '测试频道', logo: 'https://fixtures.example/channel-logo.svg', streams: [
    { name: '故障线路', type: 'hls', status: 'error', url: 'https://fixtures.example/fail-live.m3u8?token=fixture' },
    { name: '测试直连', type: 'mp4', status: 'ok', url: 'https://fixtures.example/live-second.mp4?token=fixture' },
    { name: '备用测试线路', type: 'mp4', status: 'ok', url: 'https://fixtures.example/live-third.mp4?token=fixture' },
    { name: '未知测试线路', type: 'mp4', status: 'unknown', url: 'https://fixtures.example/live-unknown.mp4?token=fixture' },
  ] },
  { id: 'test-tv-two', name: '测试电视二', group: '测试频道', streams: [{ name: '测试直连', type: 'mp4', status: 'ok', url: 'https://fixtures.example/live-two.mp4?token=fixture' }] },
  { id: 'test-tv-unknown', name: '未验证电视样例', group: '测试频道', streams: [{ name: '未知线路', type: 'hls', status: 'unknown', url: 'https://fixtures.example/live-unknown.m3u8' }] },
];
const catalog = {
  async search(config, query) {
    return { groups: config.sources.length ? groups.filter(group => group.title.includes(query) && (config.showAdult === true || group.category !== 'adult')) : [], failedSources: [] };
  },
  async browse(config, { category, page, source, genre = '', year = '', country = '', platform = '', sort = 'updated' }) {
    catalogRequests.push({ kind: 'browse', category, page: Number(page), source, genre, year, country, platform, sort });
    if (source === 'fourth') throw Object.assign(new Error('固定分类接口故障'), { status: 502 });
    if (category === 'adult' && config.showAdult !== true) throw Object.assign(new Error('三级内容已隐藏，请先在设置中开启显示。'), { status: 403 });
    if (facetScenario) {
      assert.ok(!genre || fixtureGenres.includes(genre), 'fixture严格接收规范genre标签');
      assert.ok(!year || /^\d{4}$/.test(year) && Number(year) >= 1900 && Number(year) <= new Date().getFullYear() + 3);
      assert.ok(['updated', 'release', 'year', 'score', 'release-score'].includes(sort));
      const selected = facetFilms.filter(group => (!genre || group.genres.includes(genre)) && (!year || group.year === year)
        && (!country || (group === facetClassic ? ['日本'] : group === facetNew ? ['美国', '韩国'] : ['美国']).includes(country)) && (!platform || platform === 'netflix' && [facetEarly, facetNew].includes(group)));
      const list = Number(page) === 1 ? selected.filter(group => group !== facetNew) : selected.filter(group => group === facetNew);
      const decorate = group => ({ ...group, category, items: group.items.filter(item => !source || item.source === source).map(item => ({ ...item, category })) });
      const facets = Number(page) === 2 || country === '韩国' ? { ...fixtureFacets, countries: [...fixtureFacets.countries, '韩国'] } : fixtureFacets;
      const cached = Number(page) === 1 && country === '韩国' ? { cachedMatches: selected.map(decorate) } : {};
      return { category, page: Number(page), groups: list.map(decorate), ...cached, failedSources: [], hasMore: Number(page) === 1 && selected.includes(facetNew), filters: { genre, year, sort }, facets, sortScope: 'loaded' };
    }
    const list = category === 'adult' ? [adult] : category === 'movie' ? Number(page) === 1 ? [movie, badDetail, ...(config.showAdult === true ? [categoryBoundary] : [])] : [moviePage2, movie] : category === 'anime' ? [anime] : category === 'variety' ? [variety] : [{ ...summary, items }, broken, doomed, slow, controlsFilm, verifiedFilm];
    return { category, page: Number(page), groups: list.map(group => ({ ...group, items: group.items.filter(item => (!source || item.source === source) && config.sources.some(row => row.id === item.source)) })).filter(group => group.items.length), failedSources: category === 'anime' ? [{ source: 'third', name: '第三源', error: '固定测试超时' }] : [], hasMore: category === 'movie' && Number(page) === 1, filters: { genre, year, sort }, facets: fixtureFacets, sortScope: 'loaded' };
  },
  async detail(config, source, id) {
    catalogRequests.push({ kind: 'detail', source, id });
    assert.ok(config.sources.some(row => row.id === source));
    if (id === 'bad-detail' && source === 'first') throw Object.assign(new Error('详情坏地址'), { status: 502 });
    if (id === 'category-normal' && source === 'first') throw Object.assign(new Error('分类边界固定详情故障'), { status: 502 });
    if (id === 'slow') await new Promise(ok => setTimeout(ok, 350));
    if (id === 'adult' && config.showAdult !== true) throw Object.assign(new Error('三级内容已隐藏，请先在设置中开启显示。'), { status: 403 });
    if (id === 'adult' && delayAdultDetail) await new Promise(ok => setTimeout(ok, 700));
    const metadata = id === 'category-normal' || id === 'category-adult' ? { ...categoryBoundary, category: 'adult', typeName: '限制级' } : groups.find(group => group.items.some(item => item.source === source && item.id === id)) || { ...summary, items };
    const failed = ['doomed', 'compatibility'].includes(id) || ['broken', 'hls-priority'].includes(id) && source === 'first';
    const numbers = ['broken', 'controls', 'ad-hls'].includes(id) && source === 'second' ? [2, 1] : [1, 2];
    const mediaType = failed || id === 'ad-hls' ? 'hls' : 'mp4';
    return { ...metadata, source, id, description: '固定浏览器测试影片。', lines: [
      { name: '原始网页', episodes: [1, 2].map(number => ({ name: `第${number}集`, type: 'page', url: `https://video.example/watch/${id}-${number}` })) },
      { name: '直连', episodes: numbers.map(number => ({ name: `第${number}集`, type: mediaType, url: `https://fixtures.example/${failed ? 'fail-' : ''}${id}-${source}-${number}.${mediaType === 'hls' ? 'm3u8' : 'mp4'}?token=fixture` })) },
      { name: '备用', episodes: numbers.map(number => ({ name: `第${number}集`, type: mediaType, url: `https://fixtures.example/${failed ? 'fail-' : ''}${id}-${source}-alt-${number}.${mediaType === 'hls' ? 'm3u8' : 'mp4'}?token=fixture` })) },
    ] };
  },
};

async function until(check, label, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await new Promise(ok => setTimeout(ok, 100)); }
  throw new Error(`等待失败：${label}`);
}

const directory = await mkdtemp(join(tmpdir(), 'vipvideo-browser-'));
const output = resolve('test-results');
await mkdir(output, { recursive: true });
const defaults = JSON.parse(readFileSync(fileURLToPath(new URL('../defaults.json', import.meta.url)), 'utf8'));
const fixtureLiveSources = [{ id: 'fixture-live', name: '测试直播源', url: 'https://fixtures.example/live.m3u', enabled: true }];
const app = createApp({ password: 'browser-test-password', dataDir: directory, catalog, initialConfig: { ...defaults, sources: [], parsers: [], subscriptions: [], liveSources: [], showAdult: false } });
const failedConfigReads = [];
await new Promise(ok => app.server.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${app.server.address().port}`;
const candidates = [process.env.BROWSER_EXECUTABLE, chromium.executablePath(),
  'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'];
const executablePath = candidates.find(value => value && existsSync(value));
let browser;
try {
  browser = await chromium.launch({ headless: true, executablePath, args: ['--mute-audio', '--noerrdialogs'] });
  const errors = [];
  const network = [];
  const media = silentMedia();
  const videoMedia = readFileSync(new URL('./assets/player-h264-aac.mp4', import.meta.url));
  async function context(viewport, nativeMedia = true, realServices = false, initialHash = '', userAgent = '', hasTouch = false) {
    const value = await browser.newContext({ viewport, hasTouch, ...(userAgent ? { userAgent } : {}) });
    const contextId = ++nextContextId;
    await value.route('**/*', async route => {
      const url = route.request().url();
      const parsed = new URL(url);
      if (parsed.origin === base && ['/api/config', '/api/state', '/api/browse', '/api/search', '/api/live', '/api/live/probe'].includes(parsed.pathname)) apiReads.push({ contextId, path: parsed.pathname, url, method: route.request().method() });
      if (parsed.origin === base && parsed.pathname === '/vendor/hls.min.js') { vendorReads.push({ contextId, url }); if (holdVendor) await new Promise(ok => { releaseVendor = ok; }); }
      if (parsed.origin === base && parsed.pathname === '/api/state' && holdState) await new Promise(ok => releaseStates.push(ok));
      if (parsed.origin === base && parsed.pathname === '/api/browse' && metadataProgress && parsed.searchParams.get('category') === 'movie' && parsed.searchParams.get('sort') === 'release' && !parsed.searchParams.has('genre')) {
        metadataProgress.reads++;
        const initial = facetFixture('聚合补全样例', 'metadata-enriched', '2025', '喜剧');
        initial.items = [initial.items[0]];
        const enriched = metadataProgress.stage === 0 ? initial : metadataProgress.stage === 3 ? { ...initial, releaseDate: '2025-11-05', genres: ['动作'], items: [{ ...initial.items[0], source: 'fourth', releaseDate: '2025-11-05', genres: ['动作'] }] } : { ...initial, releaseDate: metadataProgress.stage === 1 ? '2025-12-02' : '2025-08-03', genres: metadataProgress.stage === 1 ? ['喜剧', '惊悚'] : ['悬疑'], items: [initial.items[0], { ...initial.items[0], source: 'second', releaseDate: '2025-12-02', genres: ['惊悚'] }, ...(metadataProgress.stage === 2 ? [{ ...initial.items[0], source: 'third', releaseDate: '2025-08-03', genres: ['悬疑'] }] : [])] };
        const reference = facetFixture('日期排序参照样例', 'metadata-reference', '2025', '剧情', '2025-06-01');
        return route.fulfill({ json: { category: 'movie', page: Number(parsed.searchParams.get('page')), groups: [reference, enriched], failedSources: [], hasMore: metadataProgress.stage === 2, complete: metadataProgress.stage >= 2, pendingSources: metadataProgress.stage >= 2 ? [] : [{ source: 'second', name: '第二源' }], filters: { genre: '', year: '', sort: 'release' }, facets: fixtureFacets, sortScope: 'loaded' } });
      }
      if (parsed.origin === base && parsed.pathname === '/api/browse' && facetProgress && parsed.searchParams.get('category') === 'movie' && parsed.searchParams.get('genre') === '喜剧' && parsed.searchParams.get('sort') === 'release') {
        facetProgress.reads++;
        return route.fulfill({ json: { category: 'movie', page: 1, groups: [facetEarly, facetUnknown, ...(facetProgress.complete ? [facetNew, facetEarly] : [])], failedSources: [], hasMore: false, complete: facetProgress.complete, pendingSources: facetProgress.complete ? [] : [{ source: 'second', name: '第二源' }], filters: { genre: '喜剧', year: '', sort: 'release' }, facets: fixtureFacets, sortScope: 'loaded' } });
      }
      if (parsed.origin === base && parsed.pathname === '/api/browse' && progressiveBrowse && parsed.searchParams.get('category') === 'anime' && !parsed.searchParams.has('source')) {
        progressiveBrowse.reads++;
        return route.fulfill({ json: { category: 'anime', page: 1, groups: [{ ...anime, items: anime.items.filter(item => progressiveBrowse.complete || item.source === 'first') }, ...(progressiveBrowse.complete ? [progressiveAnime] : [])], failedSources: [], hasMore: false, complete: progressiveBrowse.complete, pendingSources: progressiveBrowse.complete ? [] : [{ source: 'second', name: '第二源' }] } });
      }
      if (parsed.origin === base && parsed.pathname === '/api/search' && progressiveSearch && parsed.searchParams.get('q') === '渐进') {
        progressiveSearch.reads++;
        return route.fulfill({ json: { groups: [progressiveFast, ...(progressiveSearch.complete ? [progressiveSlow] : [])], failedSources: [], complete: progressiveSearch.complete, pendingSources: progressiveSearch.complete ? [] : [{ source: 'second', name: '第二源' }] } });
      }
      if (parsed.origin === base && parsed.pathname === '/api/search' && holdCandidateSearch && parsed.searchParams.get('q') === broken.title) await new Promise(ok => { releaseCandidateSearch = ok; });
      if (realServices && parsed.origin === base && ['/api/player/preferences', '/api/danmaku', '/api/danmaku/binding'].includes(parsed.pathname)) return route.continue();
      if (parsed.origin === base && parsed.pathname === '/api/config' && route.request().method() === 'PUT') savedConfigBodies.push(route.request().postDataJSON());
      if (fixtureImportWarnings && parsed.origin === base && parsed.pathname === '/api/config/import') {
        fixtureImportWarnings = false;
        const response = await route.fetch();
        return route.fulfill({ response, json: { ...await response.json(), importWarnings: ['不支持的蜘蛛源样例已跳过。', '文字提示 <img src=x onerror=alert(1)>'] } });
      }
      if (url.startsWith(base + '/api/playback?')) playerRequests.push(url);
      if (parsed.origin === base && parsed.pathname === '/api/transcode/status') return route.fulfill({ json: { available: true, enabled: transcodeMode !== 'disabled', acceleration: transcodeAcceleration, running: 0 } });
      if (parsed.origin === base && parsed.pathname === '/api/transcode/stop') { transcodeStops.push(route.request().postDataJSON()); if (holdTranscodeStop) await new Promise(resolve => { releaseTranscodeStop = resolve; }); return route.fulfill(failTranscodeStop ? { status: 503, json: { error: '停止兼容任务失败' } } : { json: { stopped: true } }); }
      if (parsed.origin === base && parsed.pathname === '/api/transcode/start') {
        const body = route.request().postDataJSON(); transcodeStarts.push(body);
        if (['busy', 'unsupported-dolby'].includes(transcodeMode)) return route.fulfill({ status: 409, json: { error: transcodeMode === 'busy' ? '兼容任务已被另一会话占用' : '此杜比版本无法安全转换，请选择其他版本' } });
        if (transcodeMode === 'disabled') return route.fulfill({ status: 503, json: { error: '自动尝试已结束；兼容转码未启用' } });
        if (holdTranscode) await new Promise(ok => { releaseTranscode = ok; });
        if (transcodeMode === 'timeout') return route.fulfill({ status: 504, json: { error: '兼容播放启动超时' } });
        if (transcodeMode === 'not-seekable') return route.fulfill({ status: 409, json: { error: '原文件暂不支持定位续播，请从头播放或换官方在线线路', code: 'TRANSCODE_INPUT_NOT_SEEKABLE' } });
        assert.ok(body.liveId ? body.position === 0 && body.speed === 1 : body.quarkAsset ? typeof body.quarkAsset === 'string' && body.position >= 0 && body.position <= 86400 : typeof body.id === 'string' && Number.isInteger(body.line) && Number.isInteger(body.episode) && body.position >= 0 && body.position <= 86400);
        const id = `fixture-${transcodeStarts.length}`;
        return route.fulfill({ json: { id, url: `/api/transcode/${id}/index.m3u8`, type: 'hls', transcoded: true, startPosition: body.position, duration: transcodeDuration, acceleration: transcodeAcceleration, quality: body.quality || 720, bitmapSubtitle: body.bitmapSubtitle } });
      }
      // UI flows decode a real H.264/AAC sample; actual FFmpeg HLS has a separate integration test.
      if (parsed.origin === base && /^\/api\/transcode\/fixture-\d+\/index\.(?:m3u8|mp4)$/.test(parsed.pathname)) return route.fulfill({ status: 200, contentType: 'video/mp4', body: videoMedia, headers: { 'Accept-Ranges': 'bytes' } });
      if (parsed.origin === base && parsed.pathname === '/api/ratings' && parsed.searchParams.get('source') === 'quark-library') return route.fulfill({ json: { douban: cloudFilm.douban, errors: [] } });
      if (parsed.origin === base && parsed.pathname.startsWith('/api/quark/')) {
        const method = route.request().method(), body = method === 'POST' || method === 'PUT' ? route.request().postDataJSON() : null;
        quarkRequests.push({ path: parsed.pathname, method, body, query: Object.fromEntries(parsed.searchParams) });
        if (parsed.pathname === '/api/quark/library/status') return route.fulfill({ json: {
          total: 0, counts: { movie: 0, tv: 0, anime: 0, variety: 0, 'motion-comic': 0 },
          douban: { syncing: false, categories: {} }, netflix: { configured: false, syncing: false },
        } });
        if (parsed.pathname === '/api/quark/library') {
          const category = parsed.searchParams.get('category') || 'movie', page = Number(parsed.searchParams.get('page')), sort = parsed.searchParams.get('sort');
          const newer = { ...cloudMovie, id: '7654322', title: '夸克新片样例', year: '2026', netflix: true, subtitleStatus: 'zh', douban: { ...cloudMovie.douban, id: '7654322', score: 9.1 } };
          const peer = { ...cloudMovie, id: '7654324', title: '夸克同年样例', year: '2026', douban: { ...cloudMovie.douban, id: '7654324', score: 6.5 } };
          const foreign = { ...cloudMovie, id: '7654325', title: '外语字幕样例', year: '2026', subtitleStatus: 'foreign' };
          let rows = category === 'movie' ? page === 1 ? [cloudMovie, peer, newer, ...(facetScenario ? [foreign] : [])] : [{ ...cloudMovie, id: '7654323', title: '夸克下一页样例' }] : [{ ...cloudFilm, category }];
          if (sort === 'score') rows = rows.sort((a, b) => b.douban.score - a.douban.score);
          if (sort === 'release') rows = rows.sort((a, b) => Number(b.year) - Number(a.year));
          if (sort === 'latest-hot' || sort === 'release-score') rows = rows.sort((a, b) => Number(b.year) - Number(a.year) || b.douban.score - a.douban.score);
          if (parsed.searchParams.get('year')) rows = rows.filter(row => row.year === parsed.searchParams.get('year'));
          const requestedCountry = parsed.searchParams.get('country') || '', country = requestedCountry === '中国大陆' ? '中国' : requestedCountry;
          if (country) rows = rows.filter(row => (row === newer ? ['美国', '日本'] : row === foreign ? ['日本', '其他'] : row === cloudMovie ? ['中国', '日本'] : ['日本']).includes(country));
          const subtitles = parsed.searchParams.get('subtitles');
          if (subtitles && subtitles !== 'all') rows = rows.filter(row => row.subtitleStatus === subtitles);
          return route.fulfill({ json: { items: rows, country, hasMore: category === 'movie' && page === 1,
            facets: { genres: category === 'movie' ? quarkMovieGenres : ['剧情', '喜剧'], years: facetScenario ? quarkYears : page === 1 ? ['2026', '2025'] : ['2025'], countries: quarkCountries },
            sortLabel: ({ score: '豆瓣高分优先，未收录豆瓣评分的影片排在后面', release: '按上映时间从新到旧',
              'latest-hot': '上映年份从新到旧，同年按热度排列', 'release-score': '综合近期热度和评分' })[sort], errors: [] } });
        }
        if (parsed.pathname === '/api/quark/library/detail') return route.fulfill({ json: parsed.searchParams.get('id') === cloudMovie.id ? cloudMovie : cloudFilm });
        if (parsed.pathname === '/api/quark/library/poster') {
          assert.deepEqual([...parsed.searchParams.keys()], ['id']); const id = parsed.searchParams.get('id'); cloudPosterReads.push(id);
          return route.fulfill({ status: [cloudFilm.id, cloudMovie.id, '7654322', '7654323', '7654324', '7654325'].includes(id) || /^tmdb:movie:78000\d\d$/.test(id) ? 200 : 404, contentType: 'image/png', body: cloudPosterPng });
        }
        if (parsed.pathname === '/api/quark/settings') {
          if (body) {
            assert.ok(Number.isInteger(body.retentionDays) && body.retentionDays >= 0 && body.retentionDays <= 365);
            assert.ok(Number.isInteger(body.maxDailyTransfers) && body.maxDailyTransfers >= 1 && body.maxDailyTransfers <= 100);
            assert.equal(typeof body.autoSave, 'boolean', '影院可保存自动转存开关');
            assert.equal(typeof body.autoDownloadSubtitles, 'boolean', '自动下载字幕可独立保存');
            Object.assign(quarkSettings, { enabled: body.enabled, autoSave: body.autoSave, autoDownloadSubtitles: body.autoDownloadSubtitles, cleanupEnabled: body.cleanupEnabled, retentionDays: body.retentionDays, maxDailyTransfers: body.maxDailyTransfers, searchApi: body.searchApi });
            if (body.cookie) { quarkCookie = body.cookie; quarkSettings.configured = true; quarkSettings.account = { connected: true, label: '测试账号' }; }
            if (typeof body.subtitleApiKey === 'string') quarkSettings.subtitleProviderConfigured = Boolean(body.subtitleApiKey);
            if (typeof body.assrtApiKey === 'string') quarkSettings.assrtSubtitleProviderConfigured = Boolean(body.assrtApiKey);
            if (typeof body.openSubtitlesApiKey === 'string') quarkSettings.openSubtitlesProviderConfigured = Boolean(body.openSubtitlesApiKey);
          }
          return route.fulfill({ json: quarkSettings });
        }
        if (parsed.pathname === '/api/quark/account') { assert.equal(method, 'DELETE'); quarkCookie = ''; quarkSettings.configured = false; quarkSettings.account = { connected: false, label: '' }; return route.fulfill({ json: { ok: true } }); }
        if (parsed.pathname === '/api/quark/cleanup') { assert.deepEqual(body, {}); quarkSettings.lastCleanup = Date.now(); return route.fulfill({ json: quarkCleanupReply || { deleted: 0, errors: 0 } }); }
        if (parsed.pathname === '/api/quark/folder/repair') {
          assert.equal(method, 'POST'); assert.deepEqual(body, {});
          if (holdQuarkFolderRepair) await new Promise(ok => { releaseQuarkFolderRepair = ok; });
          if (quarkFolderRepairFails) return route.fulfill({ status: 503, json: { error: '固定目录恢复失败，请重试' } });
          quarkMode = 'matched'; return route.fulfill({ json: quarkSettings });
        }
        if (parsed.pathname === '/api/quark/resources') {
          if (['unverified', 'unverified-mixed'].includes(quarkMode)) return route.fulfill({ json: { resources: quarkMode === 'unverified-mixed' ? [{ id: 'share-fixture', name: '已匹配片名的分享', url: 'https://pan.quark.cn/s/fixture123' }] : [], reason: '固定搜索服务连接失败', unverified: [{ name: '', url: 'https://pan.quark.cn/s/unknown123?pwd=A1b2&token=redacted#secret' }, { name: '<img src=x onerror=alert(1)>', url: 'https://pan.quark.cn/s/unknown456' }, { name: '危险链接', url: 'https://pan.quark.cn.evil.example/s/unknown789' }, { name: '非法提取码', url: 'https://pan.quark.cn/s/unknown999?pwd=invalid%3D' }] } });
          const resourceReply = quarkResourceReply;
          if (holdQuarkResources) await new Promise(ok => { releaseQuarkResources = ok; });
          if (resourceReply) return route.fulfill({ json: typeof resourceReply === 'function' ? await resourceReply(parsed, method, body) : resourceReply });
          if (quarkMode === 'search-empty') return route.fulfill({ json: { resources: [], reason: '搜索渠道暂不可用：API 返回非 JSON；Google 暂不可访问。' } });
          if (parsed.searchParams.get('web') === '1') return route.fulfill({ json: { resources: [
            { id: 'share-new', name: '当前片新增公开资源', url: 'https://pan.quark.cn/s/new123456', publishedAt: Date.UTC(2026, 8, 20) },
            { id: 'share-old', name: '当前片已有公开资源', url: 'https://pan.quark.cn/s/old123456', publishedAt: Date.UTC(2025, 8, 20) },
            { id: 'share-undated', name: '当前片无日期资源', url: 'https://pan.quark.cn/s/nodate123' },
          ] } });
          if (quarkChoicesFixture) return route.fulfill({ json: { resources: ['first', 'second'].map(id => ({ id: `share-${id}`, name: `${id === 'first' ? '第一' : '第二'}份分享 · 4K HQ 60FPS 高码率 DTS 环绕声 内嵌简英字幕 ${'完整长标题'.repeat(12)}`, url: `https://pan.quark.cn/s/${id}` })), reason: '' } });
          return route.fulfill({ json: { resources: [{ id: 'share-fixture', name: '当前片分享样例', url: 'https://pan.quark.cn/s/fixture' }], reason: '' } });
        }
        if (parsed.pathname === '/api/quark/files') {
          const episode = Number(parsed.searchParams.get('episode')); assert.ok(Number.isInteger(episode));
          if (quarkChoicesFixture) {
            const shareId = parsed.searchParams.get('shareId'), scenario = quarkFilesFixture;
            if (scenario === 'hold') await new Promise(ok => { heldQuarkFileReads.set(shareId, ok); });
            if (scenario === 'forbidden') return route.fulfill({ status: 403, json: { error: '夸克接口拒绝当前请求，请稍后重试或选择其他分享。' } });
            if (scenario === 'account') return route.fulfill({ status: 401, json: { error: '夸克账号登录已失效，请在设置中重新连接账号。', quarkAuth: true } });
            if (scenario === 'session') return route.fulfill({ status: 401, json: { error: '请先登录' } });
            if (scenario === 'empty') return route.fulfill({ json: { files: [], reason: '当前分享没有可选择的视频。' } });
            return route.fulfill({ json: { files: [{ id: `${shareId}-video`, name: `当前影片第${episode + 1}集 ${'4K高码率完整标题'.repeat(10)}.mkv`, size: 10485760, match: true }], ambiguous: false } });
          }
          return route.fulfill({ json: { files: [1, 2].map(number => ({ id: `file-${number}`, name: `网盘样例第${number}集.mp4`, size: 10485760, match: quarkMode === 'ambiguous' || number === episode + 1 })), ambiguous: quarkMode === 'ambiguous' } });
        }
        if (parsed.pathname === '/api/quark/prepare') {
          assert.ok(body.source && body.id && Number.isInteger(body.line) && Number.isInteger(body.episode)); assert.equal(typeof body.auto, 'boolean'); assert.ok(body.fileId && body.shareId);
          if (body.auto) assert.equal(body.fileId, `file-${body.episode + 1}`, '自动仅转当前选中的单集');
          if (body.auto) assert.equal(quarkSettings.autoSave, true, '自动转存必须尊重账号设置');
          if (holdQuarkPrepare) await new Promise(ok => { releaseQuarkPrepare = ok; });
          if (quarkMode === 'prepare-error') return route.fulfill({ json: { status: 'error', reason: '固定专用目录错误，未转存' } });
          if (quarkMode === 'folder-missing') return route.fulfill({ json: { status: 'error', code: 'QUARK_FOLDER_MISSING', reason: '已登记目录未找到，需恢复专用目录' } });
          const assetId = cloudAssetId(body.shareId, body.fileId);
          const pending = quarkMode === 'pending-forever' || quarkMode === 'pending' && ++quarkPendingChecks === 1;
          const seen = quarkAssets.has(assetId); quarkAssets.set(assetId, { body, name: `网盘样例第${body.episode + 1}集.mp4`, status: pending ? 'pending' : 'ready' }); quarkSettings.managedFiles = quarkAssets.size;
          return route.fulfill({ json: { assetId, name: quarkAssets.get(assetId).name, position: quarkAssetPosition, duration: 1200, status: pending ? 'pending' : 'ready', saved: !pending, reused: seen, ...(quarkSubtitleFixture ? { subtitleReason: '字幕未全部就绪：固定字幕转存失败' } : {}) } });
        }
        if (parsed.pathname === '/api/quark/subtitles') {
          const assetId = parsed.searchParams.get('assetId'); assert.ok(quarkAssets.has(assetId));
          if (automaticSubtitleFixture === 'cached') await savedDirectoryWait;
          const formats = automaticSubtitleFixture === 'generic' ? ['srt'] : ['srt', 'vtt', 'ass', 'bad', 'late'];
          const hasDirectorySubtitles = quarkSubtitleFixture || (automaticSubtitleFixture && automaticSubtitleFixture !== 'candidates' && !automaticSubtitleFixture.startsWith('expired-'));
          const subtitles = hasDirectorySubtitles ? formats.map(type => ({ id: `sub-${type}`, name: `关联字幕.${type}`, type: ['bad', 'late'].includes(type) ? 'srt' : type, url: `/api/quark/subtitle?${new URLSearchParams({ assetId, subtitleId: `sub-${type}` })}` })) : [];
          if (['directory', 'cached', 'bad-simplified'].includes(automaticSubtitleFixture)) {
            Object.assign(subtitles[0], { name: '影片.繁体.srt', language: 'zh' });
            if (automaticSubtitleFixture === 'bad-simplified') Object.assign(subtitles[3], { name: '影片.简体.srt', language: 'zh' });
            else Object.assign(subtitles[1], { name: '影片.简体.vtt', language: 'zh' });
          }
          if (automaticSubtitleFixture === 'broken') Object.assign(subtitles[3], { name: '影片.简体.srt', language: 'zh' });
          if (quarkSubtitleFixture) subtitles.push({ id: 'unsafe', name: '外站字幕', type: 'srt', url: 'https://example.invalid/a.srt' }, { id: 'other-asset', name: '别的影片字幕', type: 'srt', url: `/api/quark/subtitle?assetId=${'f'.repeat(32)}&subtitleId=other-asset` });
          return route.fulfill({ json: { subtitles } });
        }
        if (parsed.pathname === '/api/quark/subtitles/auto') {
          assert.equal(method, 'POST'); assert.deepEqual(Object.keys(body), body.refresh === true ? ['assetId', 'refresh'] : ['assetId']); assert.ok(quarkAssets.has(body.assetId));
          const mode = automaticSubtitleFixture;
          if (mode === 'cached') return route.fulfill({ json: body.refresh ? { status: 'unavailable' } : {
            status: 'found', cached: true, subtitle: { name: '已保存的简体.srt', type: 'srt', content: subtitleFixtures.srt.replace('开头字幕', 'NAS 简体字幕') },
          } });
          if (mode === 'temporary') { automaticSubtitleFixture = 'broken'; return route.fulfill({ json: { status: 'unavailable' } }); }
          if (mode === 'held') await new Promise(ok => { releaseAutomaticSubtitle = ok; });
          if (mode === 'candidates') return route.fulfill({ json: { status: 'ambiguous', candidates: onlineSubtitleChoices } });
          if (mode === 'expired-found') return route.fulfill({ json: {
            status: 'found', subtitle: { name: '在线简体.srt', type: 'srt', content: subtitleFixtures.srt.replace('开头字幕', '在线简体字幕') },
            candidates: [{ ...publicSubtitleChoice, id: expiredSubtitleMatches++ ? refreshedSubtitleChoices[1].id : publicSubtitleChoice.id }],
          } });
          if (mode.startsWith('expired-')) {
            const initial = mode === 'expired-original-duplicate' ? [...onlineSubtitleChoices, duplicateSubtitleChoices.at(-1)] : onlineSubtitleChoices;
            const refreshed = mode === 'expired-duplicate' ? duplicateSubtitleChoices : refreshedSubtitleChoices;
            const candidates = expiredSubtitleMatches++ ? refreshed : initial;
            return route.fulfill({ json: { status: 'ambiguous', candidates } });
          }
          return route.fulfill({ json: ['held', 'broken'].includes(mode)
            ? { status: 'found', subtitle: { name: '在线简体.srt', type: 'srt', content: subtitleFixtures.srt.replace('开头字幕', '在线简体字幕') } }
            : { status: 'unconfigured' } });
        }
        if (parsed.pathname === '/api/quark/subtitles/choose') {
          assert.equal(method, 'POST'); assert.deepEqual(Object.keys(body).sort(), ['assetId', 'candidateId']); assert.ok(quarkAssets.has(body.assetId));
          assert.match((await route.request().allHeaders()).cookie || '', /(?:^|;\s*)vipvideo_session=[^;\s]+/, '选择在线字幕使用当前播放会话');
          const index = [...onlineSubtitleChoices, ...duplicateSubtitleChoices].findIndex(choice => choice.id === body.candidateId);
          assert.ok(index >= 0, '只可选择已返回的在线字幕候选');
          if (automaticSubtitleFixture.startsWith('expired-') && index < 2) return route.fulfill({ json: { status: 'expired' } });
          if (automaticSubtitleFixture === 'expired-duplicate' && index === 2) return route.fulfill({ json: { status: 'missing' } });
          if (index === 0) await new Promise(ok => { releaseSubtitleChoice = ok; });
          return route.fulfill({ json: { status: 'found', subtitle: { name: `候选字幕${index + 1}.srt`, type: 'srt',
            content: subtitleFixtures.srt.replace('开头字幕', index === 0 ? '迟到的在线字幕' : '在线候选简体字幕') } } });
        }
        if (parsed.pathname === '/api/quark/subtitle') {
          assert.ok(quarkAssets.has(parsed.searchParams.get('assetId'))); const type = parsed.searchParams.get('subtitleId').slice(4);
          if (type === 'late') await new Promise(ok => { releaseQuarkSubtitle = ok; });
          return route.fulfill(type === 'bad' ? { status: 502, body: '固定字幕读取失败' } : { contentType: 'text/plain; charset=utf-8', body: subtitleFixtures[type] || subtitleFixtures.srt });
        }
        if (parsed.pathname === '/api/quark/saved') return route.fulfill({ json: { files: [...quarkAssets].filter(([, row]) => ['source', 'id', 'line', 'episode'].every(key => String(row.body[key]) === parsed.searchParams.get(key))).map(([assetId, row], index) => ({
          assetId, name: row.name, size: 10485760, sourceName: `原始版本${index + 1}.mkv`, available: row.status !== 'pending' && quarkSavedFixture !== 'missing', status: row.status || 'ready', saved: row.status !== 'pending', position: 0,
          ...(automaticSubtitleFixture === 'cached' ? { downloadedSubtitle: { name: '已保存的简体.srt', type: 'srt' } }
            : { subtitles: [{ name: `版本${index + 1}.srt`, type: 'srt', size: 100, status: 'ready', available: true }] }),
        })) } });
        if (parsed.pathname === '/api/quark/playback') {
          if (holdQuarkPlayback) await new Promise(ok => { releaseQuarkPlayback = ok; });
          if (quarkMode === 'playback-error') return route.fulfill({ status: 502, json: { error: '固定夸克播放链接错误' } });
          assert.ok(quarkAssets.has(body.assetId)); const type = quarkMode === 'requires' ? 'mkv' : quarkMode === 'requires-dolby' ? 'mp4' : ['webm', 'avi', 'mpegts'].includes(quarkMode) ? quarkMode : 'hls';
          const qualityOptions = [2160, 1080, 720].slice(quarkQualityFixture === 'single' ? 2 : 0).map((height, index) => ({ id: `q${index}`, label: height === 2160 ? '4K' : `${height}p`, type: quarkQualityFixture === 'master' || height === 720 ? 'hls' : 'mp4', width: Math.round(height * 16 / 9), height, url: `/api/quark/media/${body.assetId}?token=q${index}` }));
          const selectedQuality = qualityOptions[quarkQualityFixture === 'single' ? 0 : 1];
          if (quarkQualityFixture) qualityOptions.push({ id: 'unsafe', label: '伪造8K', type: 'mp4', url: 'https://example.invalid/private.mp4' });
          return route.fulfill({ json: { assetId: body.assetId, name: quarkAssets.get(body.assetId).name, url: quarkQualityFixture === 'master' ? `/api/quark/media/${body.assetId}?token=master` : quarkQualityFixture ? selectedQuality.url : `/api/quark/media/${body.assetId}/index.${type === 'hls' ? 'm3u8' : type}`, type: quarkQualityFixture ? selectedQuality.type : type, ...(quarkQualityFixture ? { qualityOptions, quality: quarkQualityFixture === 'master' ? '自动画质' : selectedQuality.label } : {}), size: 10485760, version: 'official-fixture-h264-v1', ...(quarkMode === 'requires-dolby' ? { colorSpace: 'dolby-vision' } : {}), requiresCompatibility: ['requires', 'requires-dolby', 'avi', 'mpegts'].includes(quarkMode), duration: 30 } });
        }
        if (parsed.pathname === '/api/quark/progress') { assert.ok(quarkAssets.has(body.assetId), `未知测试资产 ${body.assetId} / ${[...quarkAssets.keys()].join(',')}`); assert.ok(Number.isFinite(body.position) && Number.isFinite(body.duration) && typeof body.ended === 'boolean'); assert.ok(body.position >= 0 && body.duration > 0 && body.duration <= 86400 && body.position <= body.duration + 2, '观看进度遵守服务端时长及范围校验'); quarkProgress.push(body); return route.fulfill({ json: { ok: true } }); }
        if (parsed.pathname.startsWith('/api/quark/media/')) return route.fulfill({ contentType: quarkMode === 'audio-only' ? 'audio/wav' : 'video/mp4', body: quarkMode === 'audio-only' ? media : videoMedia, headers: { 'Accept-Ranges': 'bytes' } });
      }
      if (parsed.origin === base && parsed.pathname === '/api/playability/report') {
        const body = route.request().postDataJSON(); playabilityReports.push(body);
        playableResults.set(JSON.stringify([body.source, body.id, body.line, body.episode]), body.status === 'ok');
        return route.fulfill({ json: { playable: body.status === 'ok', checkedAt: Date.now() } });
      }
      if (parsed.origin === base && parsed.pathname === '/api/playability') {
        const value = Object.fromEntries(parsed.searchParams); value.line = Number(value.line); value.episode = Number(value.episode);
        playabilityRequests.push(value); probeActive++; probeMax = Math.max(probeMax, probeActive);
        try {
          if (value.id === 'verified') { if (holdVerifiedProbe) await new Promise(ok => releaseVerifiedProbes.push(ok)); await new Promise(ok => setTimeout(ok, 40)); }
          if (value.id === 'doomed' && value.source === 'fourth' && holdDoomedProbe) await new Promise(ok => releaseDoomedProbes.push(ok));
          const saved = playableResults.get(JSON.stringify([value.source, value.id, value.line, value.episode]));
          const playable = saved ?? (value.line > 0 && !(value.id === 'verified' && (value.source === 'third' || value.source === 'first' && value.line === 1)));
          return route.fulfill({ json: { playable, checkedAt: Date.now(), ...(!playable ? { error: '固定片段验证失败' } : {}) } });
        } finally { probeActive--; }
      }
      if (url.includes('/api/media?') || url.startsWith('https://fixtures.example/')) network.push(url);
      if (url === base + '/api/config/presets') return route.fulfill({ json: { api_site: {
        first: { name: '第一源', api: 'https://api.example.com/first' }, second: { name: '第二源', api: 'https://api.example.com/second' },
      } } });
      if (url.startsWith(base + '/api/sources/')) {
        const action = parsed.pathname.split('/').at(-1);
        if (action === 'probe') { maintenance.probeCount++; maintenance.checkedAt = Date.now(); }
        else if (action === 'update') {
          maintenance.updateCount++; maintenance.updatedAt = Date.now();
          const latest = app.store.config(); app.store.setConfig({ ...latest, sources: [...latest.sources.filter(item => item.id !== 'subscription-imported'), { id: 'subscription-imported', name: '订阅导入源', api: 'https://api.example.com/subscription', enabled: true }] });
        } else if (action === 'discover') {
          maintenance.discoverCount++;
          const latest = app.store.config();
          app.store.setConfig({ ...latest, subscriptions: [...latest.subscriptions.filter(item => item.id !== 'discovered-fixture'), { id: 'discovered-fixture', name: '新发现订阅样例', url: 'https://subscriptions.example/discovered.json', enabled: true }] });
        } else maintenance.statusReads++;
        const latest = app.store.config();
        return route.fulfill({ json: { running: false, backgroundMode: 'low', probeIntervalMinutes: 60, updateIntervalMinutes: 360, lastProbe: maintenance.checkedAt, lastUpdate: maintenance.updatedAt,
          sources: latest.sources.map(item => ({ ...item, status: item.enabled === false ? 'disabled' : maintenanceHealth && item.id === 'third' ? maintenanceHealth === 'restored' ? 'ok' : 'quarantined' : maintenance.checkedAt ? item.id === 'third' ? 'error' : 'ok' : 'unknown', failures: maintenanceHealth && maintenanceHealth !== 'restored' && item.id === 'third' ? 3 : 0, firstFailureAt: maintenanceHealth && item.id === 'third' ? Date.now() - 3600000 : null, retryAt: maintenanceHealth && maintenanceHealth !== 'restored' && item.id === 'third' ? Date.now() + 1800000 : null, latencyMs: maintenance.checkedAt ? 35 : null, checkedAt: maintenance.checkedAt, error: maintenanceHealth === 'restored' ? '' : maintenance.checkedAt && item.id === 'third' ? '固定检测失败' : '' })),
          subscriptions: (latest.subscriptions || []).map(item => ({ ...item, status: item.enabled === false ? 'disabled' : maintenance.updatedAt ? 'ok' : 'unknown', checkedAt: maintenance.updatedAt, lastUpdate: maintenance.updatedAt, error: '' })),
          liveSources: (latest.liveSources || []).map(item => ({ ...item, status: item.enabled === false ? 'disabled' : maintenance.checkedAt ? 'ok' : 'unknown', latencyMs: 12, checkedAt: maintenance.checkedAt, error: '' })),
          discovery: { running: false, backgroundMode: 'low', intervalMinutes: 60, lastDiscovery: maintenance.discoverCount ? Date.now() : null, retiredCount: maintenanceHealth ? 1 : 0, retired: maintenanceHealth ? [{ id: 'retired-fixture', name: '自动订阅撤下样例', kind: 'vod', reason: '跨7天连续404', retryAt: Date.now() + 86400000 }] : [], candidates: maintenanceHealth ? [{ name: '公开配置403样例', url: 'https://subscriptions.example/forbidden.json', status: 'error', httpStatus: 403, reason: '公开下载暂时受限', error: '固定403', retryAt: Date.now() + 1800000 }, { name: '公开配置404样例', url: 'https://subscriptions.example/missing.json', status: 'error', httpStatus: 404, reason: '上游路径已变更', error: '固定404' }, { name: '新发现订阅样例', url: 'https://subscriptions.example/discovered.json', status: 'ok', added: true }] : maintenance.discoverCount ? [{ name: '新发现订阅样例', url: 'https://subscriptions.example/discovered.json', status: 'ok', added: true }] : [] },
        } });
      }
      if (parsed.origin === base && parsed.pathname === '/api/player/preferences') {
        const body = route.request().method() === 'PUT' ? route.request().postDataJSON() : null;
        if (body) {
          if (body.skipAds === undefined) body.skipAds = preferences.get(body.key)?.skipAds ?? false;
          if (body.adRanges === undefined) body.adRanges = preferences.get(body.key)?.adRanges ?? [];
          assert.equal(typeof body.skipAds, 'boolean'); assert.ok(Array.isArray(body.adRanges) && body.adRanges.length <= 20);
          assert.ok(body.adRanges.every(range => typeof range.scope === 'string' && range.scope.length <= 4096 && Number.isFinite(range.start) && Number.isFinite(range.end) && range.start >= 0 && range.end <= 86400 && range.end > range.start && range.end - range.start <= 600));
          if (holdPreferences) await new Promise(ok => { releasePreferences = ok; });
          const danmakuRows = body.danmakuRows ?? preferences.get(body.key)?.danmakuRows ?? 1;
          assert.ok(Number.isInteger(danmakuRows) && danmakuRows >= 1 && danmakuRows <= 10);
          preferences.set(body.key, { introSeconds: body.introSeconds, outroSeconds: body.outroSeconds, speed: body.speed, autoNext: body.autoNext, danmakuEnabled: body.danmakuEnabled, danmakuRows, skipAds: body.skipAds, adRanges: body.adRanges });
        }
        return route.fulfill({ json: preferences.get(body?.key || parsed.searchParams.get('key')) || { introSeconds: 0, outroSeconds: 0, speed: 1, autoNext: true, danmakuEnabled: true, danmakuRows: 1, skipAds: false, adRanges: [] } });
      }
      if (parsed.origin === base && parsed.pathname === '/api/ads') {
        const selection = Object.fromEntries(parsed.searchParams); selection.line = Number(selection.line); selection.episode = Number(selection.episode); adRequests.push(selection);
        assert.ok(selection.source && selection.id && Number.isInteger(selection.line) && Number.isInteger(selection.episode));
        if (holdAdMetadata) await new Promise(ok => { releaseAdMetadata = ok; });
        if (adMetadataMode === 'error') return route.fulfill({ status: 502, json: { error: '固定广告清单故障' } });
        return route.fulfill({ json: { supported: adMetadataMode === 'marked', ranges: adMetadataMode === 'marked' ? [{ start: 15, end: 18, kind: 'daterange' }] : [], reason: '无可信闭合VOD广告标记；不能移除片内台标' } });
      }
      if (parsed.origin === base && parsed.pathname === '/api/danmaku/binding') {
        const body = route.request().method() === 'PUT' ? route.request().postDataJSON() : null;
        const episode = fixtureEpisode(body ? body.episode : parsed.searchParams.get('episode'));
        if (episode === null) return route.fulfill({ status: 400, json: { error: '请选择有效的影片和剧集' } });
        const key = episodeKey(body?.key || parsed.searchParams.get('key'), episode);
        if (body) bindings.set(key, { url: body.url, offset: body.offset });
        return route.fulfill({ json: bindings.get(key) || { url: '', offset: 0 } });
      }
      if (parsed.origin === base && parsed.pathname === '/api/danmaku') {
        const body = route.request().method() === 'POST' ? route.request().postDataJSON() : null;
        const episode = fixtureEpisode(body ? body.episode : parsed.searchParams.get('episode'));
        if (episode === null) return route.fulfill({ status: 400, json: { error: '请选择有效的影片和剧集' } });
        const key = episodeKey(body?.key || parsed.searchParams.get('key'), episode);
        danmakuRequests.push({ method: route.request().method(), key, query: Object.fromEntries(parsed.searchParams) });
        const list = comments.get(key) || [];
        if (body) { const comment = { id: `family-${danmakuRequests.length}`, time: body.time, text: body.text, color: '#fff', origin: 'family' }; comments.set(key, [...list, comment]); return route.fulfill({ json: comment }); }
        const binding = bindings.get(key);
        if (automaticDanmakuFixture && !binding?.url) return route.fulfill({ json: {
          comments: [...list, { id: 'auto-bili', time: 2, text: '自动匹配B站弹幕', color: '#ffffff', origin: 'bilibili' }, { id: 'auto-tencent', time: 2, text: '自动匹配腾讯弹幕', color: '#ffffff', origin: 'tencent' }, { id: 'row-third', time: 2, text: '第三行家庭弹幕', color: '#ffffff', origin: 'family' }],
          updated: Date.now(), errors: [], sources: [{ platform: 'B站', count: 1, mode: 'auto' }, { platform: '腾讯视频', count: 1, mode: 'auto' }],
        } });
        return route.fulfill({ json: { comments: [...list, ...(binding?.url ? [{ id: 'bilibili-seed', time: Math.max(0, 6 + binding.offset), text: '外部样例 <img src=x onerror=alert(1)>', color: '#fff', origin: 'bilibili' }] : [])], updated: Date.now(), errors: [] } });
      }
      if (parsed.origin === base && parsed.pathname === '/api/ratings') {
        if (holdMovieRatings && parsed.searchParams.get('id') === 'movie') await new Promise(ok => { releaseMovieRatings = ok; });
        const douban = parsed.searchParams.get('id') === 'movie' ? { score: 7.7, votes: 123, url: 'https://movie.douban.com/subject/fixture-subject/', attribution: '豆瓣评分由影视源提供，可能存在更新延迟。' } : null;
        return route.fulfill({ json: { douban, errors: [] } });
      }
      if (parsed.origin === base && ['/api/live', '/api/live/probe'].includes(parsed.pathname)) {
        liveRequests.push(url);
        if (liveProgress) liveProgress.reads++;
        const available = (app.store.config().liveSources || []).some(item => item.enabled !== false) ? channels : [];
        return route.fulfill({ json: { channels: parsed.searchParams.get('verified') === '1' ? available.filter(channel => channel.streams.some(stream => stream.status === 'ok')) : available, failedSources: liveFailures, ...(liveProgress?.backgroundMode ? { backgroundMode: liveProgress.backgroundMode } : {}), probing: liveProgress?.probing || false, checkedStreams: liveProgress?.checkedStreams ?? (liveProgress?.probing ? 2 : 5), totalStreams: liveProgress?.totalStreams ?? 6, lastProbe: Date.now() } });
      }
      if (parsed.origin === base && parsed.pathname === '/api/live/playback') {
        liveRequests.push(url);
        const channel = channels.find(item => item.id === parsed.searchParams.get('id')); const stream = channel?.streams[Number(parsed.searchParams.get('line'))];
        if (channel?.id === 'test-tv-two') await new Promise(ok => setTimeout(ok, 350));
        return route.fulfill({ json: { ...stream, url: stream.playbackUrl || stream.url, proxyUrl: base + '/api/media?token=live-fixture' } });
      }
      if (parsed.origin === base && parsed.pathname === '/api/live/report') { liveReports.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true } }); }
      if (url.startsWith(base + '/api/media?')) return route.fulfill({ status: 404, body: 'fixture failed proxy' });
      if (url.startsWith(base + '/')) return route.continue();
      if (url === 'https://fixtures.example/channel-logo.svg') return route.fulfill({ status: 404, body: 'fixed unavailable logo' });
      if (url === cloudFilm.poster) { cloudPosterDirectReads.push(url); return route.abort('blockedbyclient'); }
      if (url === 'https://fixtures.example/movie-poster.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="270"><rect width="180" height="270" fill="#27454a"/><circle cx="90" cy="110" r="40" fill="#62dcc8"/></svg>' });
      if (url.startsWith('https://fixtures.example/fail-')) {
        if (holdDoomedMedia && url.includes('fail-doomed-')) await new Promise(ok => { releaseDoomedMedia = ok; });
        return route.fulfill({ status: 404, body: 'fixture failed media', headers: { 'Access-Control-Allow-Origin': '*' } });
      }
      if (parsed.origin === 'https://fixtures.example' && /^\/(?:live-|tv-remote|initial-level-|quality-).*\.mp4$/.test(parsed.pathname))
        return route.fulfill({ status: 200, contentType: 'video/mp4', body: videoMedia, headers: { 'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes' } });
      if (url.startsWith('https://fixtures.example/')) return route.fulfill({ status: 200, contentType: 'audio/wav', body: media,
        headers: { 'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes' } });
      return route.abort();
    });
    const page = await value.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('response', async response => {
      if (new URL(response.url()).pathname === '/api/config' && response.request().method() === 'GET' && response.status() >= 400) failedConfigReads.push({ contextId, status: response.status(), contentType: response.headers()['content-type'] || '', body: (await response.text().catch(error => error.message)).slice(0, 500) });
    });
    await page.goto(base + initialHash);
    // WAV只验证原生媒体事件，不冒充可被Hls.js解码的MPEG-TS。
    if (nativeMedia) await page.evaluate(() => { window.Hls = { isSupported: () => false, Events: { ERROR: 'hlsError', MANIFEST_PARSED: 'hlsManifestParsed' } }; });
    await page.locator('#password').fill('browser-test-password');
    if (userAgent.includes('VIPVideoWebTV')) {
      await page.locator('#password').focus(); await page.keyboard.press('ArrowDown');
      assert.equal(await page.locator('#login-form button').evaluate(element => element === document.activeElement), true, '旧TV APK登录页方向键可到登录按钮'); await page.keyboard.press('Enter');
    } else await page.locator('#login-form button').click();
    await page.locator('#app-view').waitFor({ state: 'visible' });
    return { value, page, contextId };
  }
  async function openSettingsSection(page, title) {
    const panel = page.locator('details.settings-section').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    try { await panel.waitFor(); }
    catch (error) { console.error('SETTINGS_SECTION_DIAGNOSTIC', JSON.stringify({ title, state: await page.evaluate(() => ({ href: location.href, appHidden: document.querySelector('#app-view').hidden, loginHidden: document.querySelector('#login-view').hidden, busy: document.querySelector('#content').getAttribute('aria-busy'), headings: [...document.querySelectorAll('h2')].map(item => item.textContent), content: document.querySelector('#content')?.textContent.slice(0, 1000) })), auth: await (await page.request.get(base + '/api/auth')).json(), failedConfigReads, errors })); throw error; }
    if (!(await panel.evaluate(element => element.open))) await panel.locator(':scope > summary').click();
    await until(() => panel.evaluate(element => element.open), `展开设置分区 ${title}`); return panel;
  }
  async function verifyLiveDirectory() {
    const savedConfig = app.store.config(), firstError = errors.length;
    const directory = Array.from({ length: 32 }, (_, i) => ({
      id: 'dir-' + i, name: '目录频道' + i, category: i === 31 ? '央视' : '卫视', group: i === 30 ? '乙组' : '甲组',
      streams: [{ id: 'stream-' + i, name: '测试线路', type: 'mp4', status: i === 0 ? 'unknown' : i === 1 ? 'error' : 'ok' }]
    }));
    const reads = [], probes = [], plays = [];
    let isolated, release, mode = 'normal';
    try {
      if (!savedConfig.liveSources?.some(item => item.enabled !== false)) app.store.setConfig({ ...savedConfig, liveSources: fixtureLiveSources });
      isolated = await context({ width: 1280, height: 720 }, true, false, '#home', 'VIPVideoWebTV');
      const p = isolated.page;
      await p.clock.install();
      await p.route(url => url.origin === base && ['/api/live', '/api/live/probe', '/api/live/playback'].includes(url.pathname), async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.pathname === '/api/live/playback') {
          plays.push(Object.fromEntries(url.searchParams));
          return route.fulfill({ json: { type: 'mp4', url: 'https://fixtures.example/live-directory.mp4' } });
        }
        if (url.pathname === '/api/live/probe') {
          probes.push({ method: request.method(), body: request.postDataJSON() });
          await new Promise(resolve => { release = resolve; });
        } else {
          reads.push(url.searchParams.get('catalog'));
          if (mode === 'offline') return route.abort('internetdisconnected');
          if (mode === 'delayed') await new Promise(resolve => { release = resolve; });
        }
        const probing = directory[0].streams[0].status === 'unknown';
        return route.fulfill({ json: { channels: directory, failedSources: [], backgroundMode: 'low', probing,
          checkedStreams: directory.length - Number(probing), totalStreams: directory.length } });
      });
      const entry = p.locator('nav a[href="#live"]'), list = p.locator('.channel-list'), group = p.getByLabel('频道分组', { exact: true });
      const card = i => list.locator('[data-channel="dir-' + i + '"]');
      await entry.click(); await card(0).waitFor();
      assert.deepEqual(reads, ['1'], '首次进入只发一次目录请求');
      assert.deepEqual(probes, [], '进入直播无需等待整批或单台探测');
      assert.deepEqual(await list.locator('.channel-card').evaluateAll(cards => cards.slice(-2).map(item => item.dataset.channel)), ['dir-0', 'dir-1'], '可播放台排在待检测和失败台前');
      assert.match(await card(0).locator('.channel-badge').textContent(), /待检测/);
      assert.ok(await card(1).isEnabled(), '失败频道允许手动重试');
      await p.locator('.live-category-tabs').getByRole('button', { name: '卫视', exact: true }).click();
      await group.selectOption('甲组');
      const anchor = card(18);
      const scrollTop = await anchor.evaluate(item => {
        item.scrollIntoView({ block: 'center' }); item.focus({ preventScroll: true });
        return item.closest('.channel-list').scrollTop;
      });
      assert.ok(scrollTop > 0, '频道列表已滚动');
      const checkPosition = async () => {
        assert.equal(await p.locator('.live-category-tabs [aria-pressed=true]').innerText(), '卫视');
        assert.equal(await group.inputValue(), '甲组');
        assert.equal(await list.locator('.channel-card').count(), 30);
        assert.ok(await anchor.evaluate(el => document.activeElement === el), '仍聚焦上次浏览的频道');
        assert.ok(Math.abs(await list.evaluate(el => el.scrollTop) - scrollTop) <= 1, '仍在原滚动位置');
      };
      await p.locator('nav a[href="#home"]').click(); await list.waitFor({ state: 'detached' });
      await p.clock.fastForward(31000);
      mode = 'delayed'; await entry.click();
      await until(() => Boolean(release), '重进后并行刷新直播目录');
      await anchor.waitFor(); await checkPosition();
      await anchor.evaluate(el => { window.__directoryAnchor = el; });
      directory[18].streams[0].quality = { source: 'bitstream', width: 1920, height: 1080 };
      mode = 'normal'; release(); release = undefined;
      await until(() => anchor.locator('.channel-badge').textContent().then(text => text.includes('1080p')), '后台刷新频道清晰度');
      assert.ok(await anchor.evaluate(el => el === window.__directoryAnchor), '后台刷新复用已有频道卡片');
      await checkPosition();
      mode = 'offline'; await p.reload();
      await p.locator('.live-feedback').filter({ hasText: '更新失败' }).waitFor();
      await anchor.waitFor(); await card(0).waitFor();
      assert.ok(reads.length >= 3 && reads.every(value => value === '1'), '重进及整页重载都刷新完整目录');
      assert.deepEqual(plays, [], '仅浏览、恢复和刷新目录不会起播');
      mode = 'normal'; await card(0).focus(); await p.keyboard.press('Enter');
      await until(() => Boolean(release), '确定后优先检测本台');
      await p.waitForFunction(() => document.fullscreenElement?.matches('.live-frame'));
      assert.deepEqual(probes, [{ method: 'POST', body: { id: 'dir-0' } }]);
      assert.deepEqual(plays, [], '未通过检测前不发起播放');
      directory[0].streams[0].status = 'ok'; release(); release = undefined;
      await until(() => p.locator('.live-frame video').evaluate(v => v.videoWidth > 0 && !v.paused && v.currentTime > 0).catch(() => false), '检测成功后自动起播');
      assert.equal(await p.evaluate(() => document.fullscreenElement?.matches('.live-frame')), true, '待检测频道起播后仍处于全屏');
      assert.deepEqual(plays, [{ id: 'dir-0', line: '0', streamId: 'stream-0' }], '只播放选中频道已验证的线路');
      assert.deepEqual(errors.slice(firstError), []);
      console.log('PASS 直播目录先显示、跨30秒恢复焦点与滚动、延迟刷新保留卡片、重载断网保留列表、单台优先检测后起播');
    } finally {
      release?.(); await isolated?.value.close();
      if (!savedConfig.liveSources?.some(item => item.enabled !== false)) app.store.setConfig(savedConfig);
    }
  }
  async function verifyManagedIptv() {
    const firstError = errors.length;
    const liveSources = [{ id: 'iptv-manager', name: 'IPTV 频道管理', enabled: true }];
    const labels = ['湖南卫视', '甘肃卫视', '第三台', '特别长的频道名称，用于检查窄屏上显示分组与频道列表的宽度'];
    const directory = Array.from({ length: 1058 }, (_, i) => {
      const group = i < 2 ? '卫视' : '地区 ' + (i % 65);
      return {
        id: 'iptv-' + i, number: i + 1, name: labels[i] || '样例频道 ' + (i + 1), group,
        groups: i === 1 ? [group, '地区 2'] : [group], logo: '/api/live/logo?id=' + i,
        now: '正在播放样例 ' + i, next: '下一节目样例 ' + i,
        streams: [{ id: 'managed-' + i, status: i === 2 ? 'unknown' : 'ok', type: 'mp4', name: '管理线路' }]
      };
    });
    for (const width of [960, 1280, 1920]) {
      const viewport = { width, height: width * 9 / 16 };
      const { page: p, value } = await context(viewport, true, false, '#search', 'VIPVideoWebTV');
      const key = name => p.keyboard.press(name);
      const back = async () => assert.equal(await p.evaluate(() => window.__vipTvBack()), true);
      const list = p.locator('.iptv-live .channel-list'), cards = list.locator('.channel-card');
      const card = i => list.locator('[data-channel="iptv-' + i + '"]');
      const groups = p.locator('.iptv-groups button');
      const guide = p.locator('.iptv-guide');
      const focus = item => until(() => item.evaluate(el => document.activeElement === el), 'IPTV 焦点 ' + item);
      const plays = [], reportStart = liveReports.length;
      const tuned = i => p.waitForFunction(index => {
        const video = document.querySelector('.live-frame video');
        return video && !video.paused && video.videoWidth > 0 && video.currentTime > 0 &&
          new URL(video.currentSrc).searchParams.get('token') === 'managed-' + index;
      }, i);
      try {
        await p.route('**/api/config', route => route.fulfill({ json: { ...app.store.config(), liveSources } }));
        await p.route('**/api/live?*', route => route.fulfill({ json: {
          channels: directory, failedSources: [], checkedStreams: directory.length - 1, totalStreams: directory.length
        } }));
        await p.route('**/api/live/logo?*', route => route.fulfill({ contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="48"><rect width="72" height="48"/></svg>' }));
        await p.route('**/api/live/playback?*', route => {
          const params = new URL(route.request().url()).searchParams;
          plays.push(params.get('id'));
          return route.fulfill({ json: { type: 'mp4', managed: true, proxyUrl: '/api/live/media?token=' + params.get('streamId') } });
        });
        await p.route('**/api/live/media?*', route => route.fulfill({ contentType: 'video/mp4', body: videoMedia }));
        if (width === 960) await p.addInitScript(() => { delete Object.hasOwn; });
        await p.reload();
        if (width === 960) await p.locator('script[src^="/app-legacy.js"]').waitFor({ state: 'attached' });
        await p.locator('nav a[href="#live"]').focus(); await key('Enter'); await focus(card(0));
        assert.deepEqual((await groups.allTextContents()).slice(0, 4), ['全部', '收藏', '最近', '卫视']);
        assert.equal(await groups.count(), 69, '按管理端 66 个组去重并保留收藏与最近');
        assert.equal(await cards.count(), directory.length);
        assert.equal(await cards.nth(2).getAttribute('data-channel'), 'iptv-2', '待检测频道不排到末尾');
        assert.equal(Number(await card(2).locator('.live-number').textContent()), 3);
        assert.match(await guide.textContent(), /正在播放样例 0.*下一节目样例 0/);
        const layout = await list.evaluate(el => {
          const bounds = node => node.getBoundingClientRect();
          const left = bounds(document.querySelector('.iptv-groups')), box = bounds(el);
          const right = bounds(document.querySelector('.iptv-guide'));
          const visible = [...el.children].slice(0, 16).map(bounds).filter(r =>
            r.height > 0 && r.top >= Math.max(0, box.top) - 1 && r.bottom <= Math.min(innerHeight, box.bottom) + 1);
          return { count: visible.length, aligned: left.right <= box.left + 1 && box.right <= right.left + 1,
            fits: right.bottom <= innerHeight + 1 && document.documentElement.scrollWidth <= innerWidth + 1 };
        });
        assert.ok(layout.aligned && layout.fits && layout.count >= 7, width + ' IPTV 三栏布局 ' + JSON.stringify(layout));
        await p.screenshot({ path: join(output, 'iptv-live-' + width + '.png') });
        await key('ArrowDown'); await focus(card(1));
        assert.match(await guide.textContent(), /正在播放样例 1.*下一节目样例 1/);
        await p.keyboard.down('Enter');
        try { await list.locator('.channel-card.favorite[data-channel="iptv-1"]').waitFor(); }
        finally { await p.keyboard.up('Enter'); }
        await key('ArrowLeft'); await focus(groups.first()); await key('ArrowDown'); await key('Enter');
        await focus(card(1)); assert.equal(await cards.count(), 1);
        assert.equal(Number(await card(1).locator('.live-number').textContent()), 2, '收藏后保留原台号');
        assert.deepEqual(plays, [], '上下浏览与长按收藏均不起播');
        await key('ArrowLeft'); await key('ArrowUp'); await key('ArrowRight'); await focus(card(0));
        await key('ArrowRight'); await tuned(0); await key('ArrowLeft'); await focus(card(0));
        await key('ArrowDown'); await key('ArrowRight'); await tuned(1);
        assert.deepEqual(plays, ['iptv-0', 'iptv-1'], '预览时可直接切到新焦点频道');
        assert.equal(await p.evaluate(() => document.fullscreenElement === null), true);
        await back(); await focus(card(1)); await key('Enter');
        await p.waitForFunction(() => document.fullscreenElement?.matches('.live-frame'));
        await tuned(1);
        // A live playlist can end and reattach on the same fullscreen video.
        // End state pins the toolbar until the replacement stream plays.
        await p.locator('.live-frame video').evaluate(video => {
          video.loop = true;
          Object.defineProperty(video, 'ended', { configurable: true, value: true });
          video.dispatchEvent(new Event('ended'));
          delete video.ended;
        });
        const toolbar = p.locator('.live-frame .player-film-controls');
        await toolbar.waitFor({ state: 'visible' });
        await p.locator('.live-frame video').dispatchEvent('playing');
        await toolbar.waitFor({ state: 'hidden', timeout: 5500 });
        assert.ok(await p.evaluate(() => document.fullscreenElement?.matches('.live-frame')), '直播恢复后自动隐藏控制栏，保留全屏');
        await key('Enter');
        const menu = p.locator('.live-menu[data-kind="channels"] .live-menu-list');
        await menu.locator('button:focus').waitFor();
        assert.ok(await menu.locator('button').count() <= 17, '千台列表的全屏菜单只渲染可视窗口');
        for (let i = 0; i < 23; i++) await key('ArrowDown');
        assert.match(await menu.locator('button:focus').textContent(), /样例频道 25\b/);
        await menu.locator('button:focus').dispatchEvent('keydown', { key: 'ArrowDown', repeat: true, bubbles: true, cancelable: true });
        assert.match(await menu.locator('button:focus').textContent(), /样例频道 31\b/, '长按方向键加速翻页');
        await back(); await key('ArrowLeft');
        await p.locator('.live-menu[data-kind="categories"] button:focus').waitFor();
        await back();
        for (const digit of '1058') await key(digit);
        await key('Enter'); await tuned(1057);
        await until(() => liveReports.slice(reportStart).some(report => report.id === 'iptv-1057' && report.status === 'ok'), '成功解码后记入最近');
        await back(); await focus(card(1057));
        await key('ArrowLeft'); await key('ArrowDown'); await key('ArrowDown'); await key('Enter');
        await focus(card(1057)); assert.ok(await cards.count() < directory.length, '最近仅显示播放过的频道');
        await p.locator('nav a[href="#settings"]').focus(); await key('Enter');
        const section = await openSettingsSection(p, 'IPTV 频道管理');
        assert.equal(await section.getByRole('button', { name: '＋ 添加' }).count(), 0, '管理模式没有额外加源入口');
        const resume = p.getByLabel('开机恢复上次直播频道', { exact: true });
        assert.equal(await resume.isChecked(), false);
        await resume.check();
        await p.evaluate(() => history.replaceState(null, '', '/')); await p.reload();
        await tuned(1057);
        await list.locator('.channel-card.favorite[data-channel="iptv-1"]').waitFor({ state: 'attached' });
        console.log('PASS ' + width + ' IPTV 分组与台号、节目单、长按收藏、跨台预览、千台菜单、数字选台、返回焦点、最近与开机恢复');
      } finally { await value.close(); }
    }
    assert.deepEqual(errors.slice(firstError), []);
  }
  async function verifyTvLounge() {
    const savedConfig = app.store.config(), firstError = errors.length;
    const tvOutput = resolve(process.env.TV_TEST_OUTPUT || '.test-output');
    await mkdir(tvOutput, { recursive: true });
    const films = [movie, moviePage2, ...facetFilms];
    const names = ['安徽卫视', '东方卫视', '河北卫视', '北京卫视', '浙江卫视', '湖南卫视', '甘肃卫视', '江苏卫视'];
    app.store.setConfig({ ...savedConfig, liveSources: fixtureLiveSources,
      sources: [{ id: 'first', name: '第一源', api: 'https://api.example.com/first', enabled: true }] });
    try {
      for (const width of [960, 1280, 1920]) {
        const { page: p, value } = await context({ width, height: width * 9 / 16 }, true, false, '#search', 'VIPVideoWebTV');
        const capture = name => p.screenshot({ path: join(tvOutput, `tv-lounge-${width}-${name}.png`) });
        const key = name => p.keyboard.press(name);
        const directory = Array.from({ length: 500 }, (_, i) => ({
          id: 'lounge-' + i, name: names[i] || '测试频道 ' + (i + 1), category: '卫视', group: '高清频道',
          streams: [{ id: 'stream-' + i, name: '主线路', status: 'ok', type: 'mp4',
            quality: { source: 'bitstream', width: 1920, height: 1080 } }]
        }));
        try {
          if (width === 960) {
            // Exercise the compatibility bundle in the Xiaomi TV's CSS viewport.
            await p.addInitScript(() => { delete Object.hasOwn; });
            await p.reload();
            await p.locator('script[src^="/app-legacy.js"]').waitFor({ state: 'attached' });
          }
          await p.locator('.search-form input').waitFor();
          await p.route('**/api/state', route => route.fulfill({ json: { history: [], favorites: [] } }));
          await p.route('**/api/browse?*', route => route.fulfill({ json: {
            category: 'movie', page: 1, groups: films, complete: true, hasMore: false,
            failedSources: [{ name: '第二源', error: '读取超时' }]
          } }));
          await p.route('**/api/live?*', route => route.fulfill({ json: {
            channels: directory, backgroundMode: 'low', failedSources: [], probing: false,
            checkedStreams: directory.length, totalStreams: directory.length
          } }));
          const home = p.locator('nav a[href="#home"]'), rail = p.locator('.sidebar');
          await home.focus(); await key('Enter');
          await p.locator('#browse-results .poster-link').first().waitFor();
          const folded = () => rail.evaluate(el => el.getBoundingClientRect().width <= innerWidth * .12);
          await until(folded, '焦点进入内容区时收起侧栏');
          await capture('home');
          const firstRow = await p.locator('#browse-results .card-title').evaluateAll(elements => {
            const rects = elements.map(el => el.getBoundingClientRect());
            const row = rects.filter(rect => Math.abs(rect.top - rects[0].top) < 2 && rect.left < innerWidth);
            return scrollY === 0 && row.length >= 3 && row.every(r => r.height > 0 && r.top >= 0 && r.bottom <= innerHeight + 1);
          });
          assert.ok(firstRow, width + ' 首屏在部分片源失败时仍能看到第一排片名');
          await p.locator('.category-tabs .selected').focus(); await key('ArrowDown'); await key('ArrowLeft');
          await until(() => home.evaluate(el => document.activeElement === el && el.closest('.sidebar').getBoundingClientRect().width > innerWidth * .14), '左键展开主导航');
          await capture('nav');
          await key('ArrowDown');
          assert.equal(await p.evaluate(() => document.activeElement.hash), '#live');
          await p.clock.install();
          await key('Enter');
          const cards = p.locator('.channel-list .channel-card');
          await cards.nth(499).waitFor({ state: 'attached' });
          await until(folded, '频道列表出现后收起侧栏');
          await until(() => cards.first().evaluate(el => el === document.activeElement), '直播首台获得焦点');
          await capture('live');
          const layout = await cards.evaluateAll(items => {
            const box = items[0].closest('.channel-list').getBoundingClientRect();
            const rows = [...document.querySelectorAll('.live-category-tabs button')].map(el => el.offsetTop);
            return {
              categories: rows.length, lines: new Set(rows).size, overflow: document.documentElement.scrollWidth - innerWidth,
              complete: items.slice(0, 20).filter(el => {
                const r = el.getBoundingClientRect();
                return r.height > 0 && r.top >= Math.max(0, box.top) - 1 && r.bottom <= Math.min(innerHeight, box.bottom) + 1;
              }).length
            };
          });
          assert.ok(layout.complete >= 7 && layout.categories === 8 && layout.lines === 1 && layout.overflow <= 1,
            width + ' 频道至少显示七台，分类只有一行 ' + JSON.stringify(layout));
          await p.evaluate(() => {
            window.__channelRectReads = 0;
            const read = Element.prototype.getClientRects;
            Element.prototype.getClientRects = function () {
              if (this.matches('.channel-card')) window.__channelRectReads++;
              return read.call(this);
            };
          });
          for (let i = 0; i < 20; i++) await key('ArrowDown');
          const reads = await p.evaluate(() => window.__channelRectReads);
          assert.ok(reads < directory.length, `500 台移动 20 次不做全表布局读取，实际 ${reads} 次`);
          const anchor = p.locator('[data-channel="lounge-20"].channel-card');
          const inView = () => anchor.evaluate(el => {
            const r = el.getBoundingClientRect(), box = el.closest('.channel-list').getBoundingClientRect();
            return document.activeElement === el && r.top >= Math.max(0, box.top) - 1 && r.bottom <= Math.min(innerHeight, box.bottom) + 1;
          });
          await until(inView, '连按 20 次后焦点可见');
          assert.equal(await p.locator('.live-frame video').count(), 0, '快速浏览不会起播');
          directory[20].streams[0].status = 'unknown';
          await p.clock.fastForward(31000);
          await until(() => cards.last().evaluate(el => el.dataset.channel === 'lounge-20'), '后台重新排序待检测频道');
          await until(inView, '重排到列表末尾后焦点仍在原台且可见');
          console.log('PASS ' + width + ' 电视首页、导航、直播可见 ' + layout.complete + ' 台，500 台移动 20 次布局读取 ' + reads + ' 次，后台重排保留可见焦点');
        } finally { await value.close(); }
      }
      assert.deepEqual(errors.slice(firstError), []);
    } finally { app.store.setConfig(savedConfig); }
  }
  async function verifyLiveRemote() {
    const savedConfig = app.store.config(), before = app.store.list('history').length, firstError = errors.length;
    const testChannels = ['湖南卫视', '甘肃卫视', 'CCTV1'].map((name, i) => ({
      id: 'remote-' + i, name, category: i < 2 ? '卫视' : '央视', group: '遥控测试',
      streams: ['主线路', '备用线路'].map((line, j) => ({ name: line, type: 'mp4', status: 'ok', url: 'https://fixtures.example/live-remote-' + i + '-' + j + '.mp4' }))
    }));
    const saved = channels.splice(0, channels.length, ...testChannels);
    let isolated;
    try {
      if (!savedConfig.liveSources?.some(item => item.enabled !== false)) app.store.setConfig({ ...savedConfig, liveSources: fixtureLiveSources });
      for (const viewport of [{ width: 1280, height: 720 }, { width: 1920, height: 1080 }]) {
        isolated = await context(viewport, true, false, '#home', 'VIPVideoWebTV');
        await checkTv(isolated.page, viewport);
        await isolated.value.close(); isolated = null;
      }
      isolated = await context({ width: 960, height: 540 }, true, false, '#live', 'VIPVideoWebTV');
      await checkBlockedStart(isolated.page);
      await isolated.value.close(); isolated = null;
      channels.push({
        ...testChannels[0], id: 'legacy-hls', name: '旧电视样例', preferredLine: 0,
        streams: [1080, 720].map((height, index) => ({
          id: 'legacy-' + index, type: 'hls', name: '高清' + index, status: 'ok',
          quality: { width: index ? 1280 : 1920, height, source: 'bitstream' },
          url: 'https://fixtures.example/old-' + index + '.m3u8'
        }))
      });
      for (const conflict of [false, true]) {
        isolated = await context({ width: 960, height: 540 }, true, false, '#live', 'Android 10; wv Chrome/74.0.3729.186 VIPVideoWebTV/1.1.13');
        await checkLegacyLive(isolated.page, conflict);
        await isolated.value.close(); isolated = null;
      }
      isolated = await context({ width: 960, height: 540 }, true, false, '#live', 'Android 10; wv Chrome/74.0.3729.186 VIPVideoWebTV/1.1.13');
      await checkLiveDecodeTime(isolated.page);
      await isolated.value.close(); isolated = null;
      channels.pop();
      isolated = await context({ width: 960, height: 540 }, true, false, '#home', 'Android 10; wv Chrome/74.0.3729.186 VIPVideoWebTV/1.1.13');
      await checkHunanStation(isolated.page);
      await isolated.value.close(); isolated = null;
      isolated = await context({ width: 960, height: 540 }, true, false, '#home', 'Android 10; wv Chrome/74.0.3729.186 VIPVideoWebTV/1.1.13');
      await checkHunanProgram(isolated.page);
      await isolated.value.close(); isolated = null;
      for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
        isolated = await context(viewport, true, false, '#home');
        const p = isolated.page;
        await p.locator('nav a[href="#live"]').click();
        await p.locator('.live-category-tabs').getByRole('button', { name: '卫视', exact: true }).click();
        await p.getByRole('button', { name: '播放频道 甘肃卫视', exact: true }).click();
        await p.waitForFunction(() => {
          const v = document.querySelector('.live-frame video');
          return v && v.videoWidth > 0 && !v.paused && v.currentTime > 0;
        });
        assert.equal(await p.locator('.channel-card').count(), 2);
        assert.equal(await p.locator('.category-tabs').count(), 0);
        assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), '手机和桌面直播页不撑破视口');
        await isolated.value.close(); isolated = null;
      }
      console.log('PASS 桌面及手机直播主导航、卫视筛选、画面起播与页面宽度');
      channels.push({ ...testChannels[0], id: 'remote-event', name: '跨年晚会', category: '其他' });
      isolated = await context({ width: 1280, height: 720 }, true, false, '#live?category=' + encodeURIComponent('旧分类'), 'VIPVideoWebTV');
      const directory = isolated.page, tabs = directory.locator('.live-category-tabs');
      const eventChannel = directory.getByRole('button', { name: '播放频道 跨年晚会', exact: true });
      await eventChannel.waitFor();
      assert.deepEqual(await tabs.locator('button').allTextContents(), ['全部', '卫视', '央视', '地方', '体育', '少儿', '新闻·教育', '其他']);
      assert.equal(await tabs.locator('[aria-pressed=true]').innerText(), '全部', '已移除的分类回退到全部频道');
      assert.equal(await directory.locator('.channel-card').count(), 4);
      await tabs.getByRole('button', { name: '其他', exact: true }).click();
      await eventChannel.waitFor();
      assert.equal(await directory.locator('.channel-card').count(), 1, '普通频道按原分类保留');
      assert.equal(app.store.list('history').length, before);
      assert.deepEqual(errors.slice(firstError), []);
    } finally {
      await isolated?.value.close(); channels.splice(0, channels.length, ...saved);
      if (!savedConfig.liveSources?.some(item => item.enabled !== false)) app.store.setConfig(savedConfig);
    }
    async function checkLegacyLive(p, conflict) {
      const start = liveReports.length, requests = liveRequests.length;
      await p.route('**/api/media?*', route => route.fulfill({ contentType: 'video/mp4', body: videoMedia }));
      // Simulate an Android TV where the MSE decoder rejects a stream. The
      // native-path fixture uses an actual MP4 to verify picture progress.
      await p.evaluate(rejectFirst => {
        window.__liveDecoders = [];
        const canPlayType = HTMLMediaElement.prototype.canPlayType;
        HTMLMediaElement.prototype.canPlayType = function(type) {
          return type === 'application/vnd.apple.mpegurl' ? 'maybe' : canPlayType.call(this, type);
        };
        window.Hls = class {
          static Events = { ERROR: 'error', MANIFEST_PARSED: 'parsed' };
          static isSupported() { return true; }
          constructor(options) { this.row = { worker: options.enableWorker }; window.__liveDecoders.push(this.row); }
          loadSource(url) { this.row.path = new URL(url).pathname; }
          attachMedia() {}
          on(event, handler) {
            if (event !== 'error') return;
            const error = rejectFirst && window.__liveDecoders.length === 1
              ? { type: 'networkError', details: 'manifestLoadError', response: { code: 409 }, fatal: true }
              : { type: 'mediaError', fatal: true };
            setTimeout(() => handler(event, error), 0);
          }
          destroy() { this.row.released = true; }
        };
      }, conflict);
      const item = p.locator('.channel-card[data-channel="legacy-hls"]');
      await item.focus(); await p.keyboard.press('Enter');
      const expected = conflict ? [1, 0] : [1];
      await until(() => liveReports.slice(start).some(row => row.id === 'legacy-hls' && row.line === expected.at(-1) && row.status === 'ok'), '旧电视转发回退后真实视频帧推进');
      const plays = liveRequests.slice(requests).map(url => new URL(url)).filter(url => url.pathname === '/api/live/playback');
      assert.deepEqual(plays.map(url => Number(url.searchParams.get('line'))), expected, '优先稳定 720p，409 后仅换一次备用线路');
      assert.deepEqual(await p.evaluate(() => window.__liveDecoders), expected.map(() => ({ worker: false, path: '/api/media', released: true })), '转发 409 不尝试直连同一异常源');
      assert.equal(await p.locator('.live-play-prompt').count(), 0);
      assert.equal(liveReports.slice(start).some(row => row.line === expected.at(-1) && row.status === 'error'), false, '内置播放器成功不误报线路失败');
      assert.ok(await p.evaluate(() => document.fullscreenElement?.matches('.live-frame')));
      console.log(conflict ? 'PASS 旧电视普通线路转发 409 跳过异常直连，备用线路全屏出画' : 'PASS 旧电视优先稳定高清、转发播放、MSE 出错后释放并单次回退内置播放、全屏持续出画');
    }

    async function checkLiveDecodeTime(p) {
      // WebView 74 rejects negative DTS. Modern Chromium accepts it, so also
      // check the timestamps actually produced by the bundled HLS transmuxer.
      const ts = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30',
        '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '4', '-threads', '1',
        '-c:v', 'libx264', '-bf', '2', '-g', '60', '-x264-params', 'b-adapt=0:scenecut=0',
        '-c:a', 'aac', '-f', 'mpegts', 'pipe:1'
      ], { windowsHide: true, timeout: 30000 });
      assert.equal(ts.status, 0, ts.error?.message || ts.stderr?.toString());
      await p.route('**/api/media?*', route => route.fulfill({ contentType: 'application/vnd.apple.mpegurl',
        body: '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n/live-bframes.ts\n#EXT-X-ENDLIST\n' }));
      await p.route('**/live-bframes.ts', route => route.fulfill({ contentType: 'video/mp2t', body: ts.stdout }));
      await p.addScriptTag({ url: base + '/vendor/hls.min.js' });
      await p.evaluate(() => {
        const RealHls = window.Hls;
        window.Hls = class extends RealHls {
          constructor(options) {
            super(options);
            this.once(RealHls.Events.FRAG_BUFFERED, (_, { frag }) => {
              window.firstLiveTime = { dts: frag.startDTS, pts: frag.startPTS };
            });
          }
        };
      });
      await p.locator('.channel-card[data-channel="legacy-hls"]').focus();
      await p.keyboard.press('Enter');
      await p.waitForFunction(() => {
        const v = document.querySelector('.live-frame video');
        return window.firstLiveTime && v?.videoWidth === 320 && v.currentTime > 0.6 && !v.paused;
      }, null, { timeout: 12000 });
      const { dts, pts } = await p.evaluate(() => window.firstLiveTime);
      assert.ok(dts >= 0 && pts > dts && pts < 0.25, JSON.stringify({ dts, pts }));
      console.log('PASS 旧电视 HLS 首段含 B 帧时解码时间非负并持续出画', { dts, pts });
    }

    async function checkHunanStation(p) {
      const [ordinary, primary, backup] = ['普通高清', '湖南主台源', '湖南备用台源'].map((name, i) => ({
        id: String(i + 1).repeat(24), name, type: 'hls', status: 'ok', ...(i ? { stationFeed: true } : {}),
        quality: { width: i ? 1920 : 1280, height: i ? 1080 : 720, source: 'bitstream' }
      }));
      const channel = { id: 'hunan-tv', name: '湖南卫视', category: '卫视', preferredLine: 0, streams: [ordinary, primary, backup] };
      const starts = [], playback = [], bypass = [];
      let reads = 0;
      await p.clock.install();
      await p.route(url => url.origin === base && ['/api/live', '/api/live/probe', '/api/live/playback'].includes(url.pathname), route => {
        const url = new URL(route.request().url());
        if (url.pathname === '/api/live/playback') {
          const stream = channel.streams[Number(url.searchParams.get('line'))];
          playback.push(url.searchParams.get('streamId') || stream?.id);
          return route.fulfill({ json: { type: 'hls', url: '/hunan-direct.m3u8', proxyUrl: '/hunan-proxy.m3u8' } });
        }
        reads++;
        return route.fulfill({ json: { channels: [channel], failedSources: [], probing: false } });
      });
      await p.route('**/hunan-*.m3u8', route => {
        bypass.push(new URL(route.request().url()).pathname);
        return route.fulfill({ status: 409, body: '' });
      });
      await p.route('**/api/transcode/start', route => {
        const body = route.request().postDataJSON();
        starts.push({ id: body.liveId, stream: body.streamId, quality: body.quality });
        if (body.streamId !== backup.id || starts.length !== 2) return route.fulfill({ status: 409, json: { error: '台源暂不可用' } });
        return route.fulfill({ json: { id: 'fixture-720', type: 'hls', url: '/api/transcode/fixture-720/index.mp4', quality: 720, acceleration: 'vaapi' } });
      });
      // Use the fixture MP4 for actual picture progression on the native fallback.
      await p.evaluate(() => {
        const canPlay = HTMLMediaElement.prototype.canPlayType;
        HTMLMediaElement.prototype.canPlayType = function(type) {
          return type === 'application/vnd.apple.mpegurl' ? 'maybe' : canPlay.call(this, type);
        };
      });
      await p.locator('.category-tabs').waitFor();
      await p.locator('nav a[href="#live"]').focus(); await p.keyboard.press('Enter');
      await p.locator('.channel-card[data-channel="hunan-tv"]').focus(); await p.keyboard.press('Enter');
      await p.waitForFunction(() => {
        const v = document.querySelector('.live-frame video');
        return v && document.fullscreenElement?.contains(v) && !v.paused && v.videoWidth > 0 && v.currentTime > 0.6;
      });
      const expected = [primary, backup].map(line => ({ id: channel.id, stream: line.id, quality: 720 }));
      assert.deepEqual(starts, expected, '旧电视跳过普通 720p，主台源失败后自动转码备用台源');
      const refresh = p.locator('.live-page .browse-controls button');
      for (const streams of [[ordinary, backup], [ordinary, backup, primary]]) {
        const before = reads;
        channel.streams = streams;
        await refresh.evaluate(button => button.click());
        await until(async () => reads > before && await refresh.isEnabled(), '后台刷新时已尝试台源消失再重新排列');
      }
      await p.locator('.live-frame video').evaluate(video => {
        Object.defineProperty(video, 'error', { configurable: true, value: { code: 4 } });
        video.dispatchEvent(new Event('error')); delete video.error;
      });
      await p.locator('.live-frame .live-play-prompt').filter({ hasText: /重试|换台|切换线路/ }).waitFor();
      await p.clock.fastForward(31000);
      await until(() => reads >= 4, '失败后仍按时刷新直播目录');
      assert.deepEqual(starts, expected, '台源耗尽后不重试曾消失的源，也不降级到普通源');
      assert.ok(playback.every(id => id === primary.id || id === backup.id), '不请求未标台源的播放地址');
      assert.deepEqual(bypass, [], '旧电视台源始终走兼容转码');
      console.log('PASS 湖南卫视台源优先、自动 720p 转码、备用台源出画、目录重排后耗尽即停');
    }

    async function checkHunanProgram(p) {
      // Only two usable programme feeds: the three-attempt cap must not be
      // what stops the player from opening the station promo or a relay.
      const streams = [
        { name: '湖南台宣传片', stationFeed: true, height: 1080 },
        { name: '普通混合线路', height: 720 },
        { name: '不可用节目源', programFeed: true, status: 'error', height: 1080 },
        { name: '节目高清', programFeed: true, height: 720 },
        { name: '节目全高清', programFeed: true, height: 1080 }
      ].map(({ height, ...line }, index) => ({
        id: String(index + 1).repeat(24), type: 'hls', status: 'ok', ...line,
        quality: { width: height === 720 ? 1280 : 1920, height, source: 'bitstream' }
      }));
      const channel = { id: 'hunan-tv', name: '湖南卫视', category: '卫视', preferredLine: 0, streams };
      const plays = [], manifests = [], starts = [];
      await p.clock.install();
      await p.route(url => url.origin === base && ['/api/live', '/api/live/probe', '/api/live/playback'].includes(url.pathname), route => {
        const url = new URL(route.request().url());
        if (url.pathname !== '/api/live/playback') return route.fulfill({ json: { channels: [channel], failedSources: [], probing: false } });
        const line = Number(url.searchParams.get('line'));
        plays.push({ line, streamId: url.searchParams.get('streamId') });
        return route.fulfill({ json: { type: 'hls', url: '/hunan-program-direct-' + line + '.m3u8', proxyUrl: '/hunan-program-proxy-' + line + '.m3u8' } });
      });
      await p.route('**/api/transcode/start', route => {
        starts.push(route.request().postDataJSON().streamId);
        return route.fulfill({ status: 409, json: { error: '节目源无需转码' } });
      });
      await p.route('**/hunan-program-*.m3u8', route => {
        manifests.push(new URL(route.request().url()).pathname);
        return route.fulfill({ status: 409, body: '节目已变更' });
      });
      await p.addScriptTag({ url: base + '/vendor/hls.min.js' });
      await p.locator('.category-tabs').waitFor();
      await p.locator('nav a[href="#live"]').focus(); await p.keyboard.press('Enter');
      await p.locator('.channel-card[data-channel="hunan-tv"]').focus(); await p.keyboard.press('Enter');
      const prompt = p.locator('.live-frame .live-play-prompt').filter({ hasText: /切换线路/ });
      await prompt.waitFor();
      await p.clock.fastForward(31000);
      assert.deepEqual(plays, [4, 3].map(line => ({ line, streamId: streams[line].id })), '节目源按 1080p、720p 尝试，409 后不混入宣传片、失效节目源或普通源');
      assert.deepEqual(manifests, ['/hunan-program-proxy-4.m3u8', '/hunan-program-proxy-3.m3u8'], '节目源每条经代理请求一次，不重试直连');
      assert.deepEqual(starts, [], '旧电视节目源不启动兼容转码');
      assert.ok(await prompt.evaluate(el => document.fullscreenElement?.contains(el) && el.getBoundingClientRect().height > 0), '耗尽节目源后全屏保留切线提示');
      await p.keyboard.press('ArrowRight');
      await p.locator('.live-frame .live-menu[data-kind="lines"] .live-menu-list button:focus').waitFor();
      console.log('PASS 湖南卫视节目源优先、1080p 到 720p 仅代理切线、409 不混源、全屏提示与右键线路菜单');
    }

    async function checkBlockedStart(p) {
      const key = value => p.keyboard.press(value);
      const prompt = p.locator('.live-frame .live-play-prompt');
      const picture = p.locator('.live-frame video');
      const requests = () => liveRequests.filter(url => new URL(url).pathname === '/api/live/playback').length;
      const start = requests(), reports = liveReports.length;
      const playing = index => until(() => picture.evaluate((video, id) =>
        document.fullscreenElement?.contains(video) && video.currentSrc.includes('live-remote-' + id + '-0') &&
        !video.paused && video.videoWidth > 0 && video.currentTime > 0, index).catch(() => false), '确认后全屏起播 ' + index);
      await p.locator('.channel-card[data-channel="remote-0"]').focus();
      await p.clock.install();
      await p.evaluate(() => {
        const play = HTMLMediaElement.prototype.play;
        window.__blockNextLivePlay = true;
        HTMLMediaElement.prototype.play = function () {
          if (window.__blockNextLivePlay && this.closest('.live-frame')) {
            window.__blockNextLivePlay = false;
            window.__blockedLiveVideo = this;
            return Promise.reject(new DOMException('Gesture required', 'NotAllowedError'));
          }
          return play.call(this);
        };
      });
      await key('Enter');
      await prompt.waitFor();
      await p.waitForFunction(() => document.fullscreenElement?.matches('.live-frame'));
      await p.clock.fastForward(16000);
      assert.match(await prompt.innerText(), /按确定播放/);
      assert.ok(await prompt.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return document.fullscreenElement?.contains(el) && rect.width > 0 && rect.height > 0 &&
          rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth &&
          getComputedStyle(el).visibility === 'visible' && Number(getComputedStyle(el).opacity) > 0;
      }), '超过起播期限后全屏内仍有确认提示');
      assert.ok(await picture.evaluate(v => v.paused && v === window.__blockedLiveVideo));
      assert.equal(requests(), start + 1, '等待真实按键不换线');
      assert.deepEqual(liveReports.slice(reports), [], '手势拦截不报告线路故障或播放成功');
      await key('Enter'); await playing(0);
      await prompt.waitFor({ state: 'hidden' });
      assert.ok(await picture.evaluate(v => v === window.__blockedLiveVideo), '确定在原视频上起播');
      assert.equal(requests(), start + 1, '确认播放不重新请求地址');
      await key('Enter');
      await p.locator('.live-menu[data-kind="channels"] .selected:focus').waitFor();
      await p.evaluate(() => window.__vipTvBack());
      await p.evaluate(() => { window.__blockNextLivePlay = true; });
      await key('ArrowDown'); await prompt.waitFor();
      await key('ArrowUp'); await playing(0);
      await prompt.waitFor({ state: 'hidden' });
      assert.ok(await picture.evaluate(v => v !== window.__blockedLiveVideo), '换台丢弃上一台等待确认的视频');
      await key('Enter');
      await p.locator('.live-menu[data-kind="channels"] .selected:focus').waitFor();
      console.log('PASS 电视全屏首次起播受限时持续提示、原视频按确定播放、不误换线、恢复频道菜单与切台清理');
    }
    async function checkTv(p, viewport) {
      const picture = p.locator('.live-frame video'), entry = p.locator('nav a[href="#live"]');
      const key = value => p.keyboard.press(value);
      const tuned = async (index, line = 0) => {
        await until(() => picture.evaluate((v, src) => document.activeElement === v && !v.paused && v.videoWidth > 0
          && v.currentTime > 0 && v.currentSrc.includes(src), 'live-remote-' + index + '-' + line).catch(() => false), '遥控起播并聚焦 ' + index + '/' + line);
        assert.equal(await p.locator('.live-menu').count(), 0);
      };
      const focused = async (kind, text) => {
        const selected = p.locator('.live-menu[data-kind="' + kind + '"] .live-menu-list button:focus');
        await selected.waitFor(); assert.ok((await selected.innerText()).includes(text), '遥控焦点 ' + text);
      };
      const card = i => p.locator('.channel-card[data-channel="remote-' + i + '"]');
      const expectFocus = target => until(() => target.evaluate(el => el === document.activeElement), '直播遥控焦点 ' + target);
      const back = async () => assert.equal(await p.evaluate(() => window.__vipTvBack()), true, '遥控返回在直播页内处理');
      const reportStart = liveReports.length;
      await p.locator('.category-tabs').waitFor();
      assert.equal(await p.getByRole('button', { name: '电视直播', exact: true }).count(), 0, '首页不重复展示直播分类按钮');
      await entry.focus(); await key('Enter'); await card(0).waitFor();
      assert.equal(await p.locator('.category-tabs').count(), 0, '直播页不展示点播分类');
      await p.locator('.live-category-tabs').getByRole('button', { name: '卫视', exact: true }).waitFor();
      await expectFocus(card(0)); await key('ArrowDown'); await expectFocus(card(1));
      await key('ArrowUp'); await expectFocus(card(0));
      assert.equal(await picture.count(), 0, '仅移动列表焦点不换台');
      await key('ArrowRight'); await tuned(0);
      assert.equal(await p.evaluate(() => document.fullscreenElement === null), true, '频道右键仅在列表旁预览');
      await until(() => liveReports.slice(reportStart).some(r => r.id === 'remote-0' && r.status === 'ok'), '真实视频帧及媒体时间推进后上报');
      const layout = await p.evaluate(() => {
        const cards = [...document.querySelectorAll('.channel-card')].map(el => el.getBoundingClientRect());
        const picture = document.querySelector('.live-frame video').getBoundingClientRect();
        const list = document.querySelector('.channel-list').getBoundingClientRect();
        return {
          singleColumn: cards.length === 3 && cards.every((rect, i) => rect.width > 0 && rect.height > 0 &&
            Math.abs(rect.left - cards[0].left) < 1 && (!i || cards[i - 1].bottom <= rect.top + 1)),
          separate: list.right <= picture.left + 1 && picture.width > list.width && picture.height > 0,
          visible: picture.top >= -1 && picture.bottom <= innerHeight + 1 && picture.right <= innerWidth + 1,
          overflow: document.documentElement.scrollWidth - innerWidth
        };
      });
      assert.ok(layout.singleColumn && layout.separate && layout.visible && layout.overflow <= 1,
        viewport.height + 'p 单列频道、右侧大画面完整且互不覆盖 ' + JSON.stringify(layout));
      await back(); await expectFocus(card(0)); await key('ArrowDown'); await expectFocus(card(1));
      await key('ArrowRight'); await tuned(0);
      await back(); await expectFocus(card(0)); await key('ArrowLeft'); await expectFocus(entry);
      await key('ArrowRight'); await expectFocus(card(0)); await key('Enter'); await tuned(0);
      await p.waitForFunction(() => document.fullscreenElement?.matches('.live-frame'));
      await back(); await p.waitForFunction(() => !document.fullscreenElement); await expectFocus(card(0));
      await key('ArrowRight'); await tuned(0);
      await key('Enter'); await focused('channels', '湖南卫视');
      await key('ArrowDown'); await focused('channels', '甘肃卫视'); await key('Enter'); await tuned(1);
      await key('ArrowUp'); await tuned(0); await key('ArrowDown'); await tuned(1);
      for (const [channelKey, index] of [['ChannelUp', 2], ['ChannelDown', 1]]) {
        await picture.dispatchEvent('keydown', { key: channelKey, bubbles: true, cancelable: true }); await tuned(index);
      }
      await key('ArrowLeft'); await focused('categories', '全部频道');
      await key('ArrowDown'); await focused('categories', '卫视'); await key('Enter');
      await focused('channels', '甘肃卫视'); assert.equal(await p.locator('.live-menu-list button').count(), 2);
      await key('Escape'); await tuned(1);
      await key('3'); await key('Enter'); await tuned(2);
      await key('1'); await key('Enter'); await tuned(0);
      await key('ArrowRight'); await focused('lines', '主线路');
      await key('ArrowDown'); await focused('lines', '备用线路'); await key('Enter'); await tuned(0, 1);
      const probe = p.waitForRequest(r => new URL(r.url()).pathname === '/api/live/probe' && r.method() === 'POST');
      await p.locator('#live-lines button').filter({ hasText: '重新检测本台' }).click();
      assert.deepEqual((await probe).postDataJSON(), { id: 'remote-0' }); await tuned(0);
      await key('ArrowRight'); await focused('lines', '主线路');
      for (let i = 0; i < 3; i++) await key('ArrowDown');
      await focused('lines', '全屏'); await key('Enter');
      await p.waitForFunction(() => document.fullscreenElement?.matches('.live-frame'));
      await key('ArrowDown'); await tuned(1);
      assert.equal(await p.evaluate(() => document.fullscreenElement?.matches('.live-frame')), true, '遥控切台保留真实全屏');
      await key('Enter'); await focused('channels', '甘肃卫视'); await key('ArrowUp'); await key('Enter'); await tuned(0);
      assert.equal(await p.evaluate(() => document.fullscreenElement?.matches('.live-frame')), true, '全屏频道面板选台后仍保持全屏');
      await key('ArrowRight'); await focused('lines', '主线路'); await key('ArrowDown'); await focused('lines', '备用线路');
      await key('Enter'); await tuned(0, 1);
      assert.equal(await p.evaluate(() => document.fullscreenElement?.matches('.live-frame')), true, '全屏切线路后仍保持全屏');
      await key('Enter'); await focused('channels', '湖南卫视'); await back(); await tuned(0, 1);
      assert.equal(await p.evaluate(() => document.fullscreenElement?.matches('.live-frame')), true, '返回只收起全屏菜单');
      await p.evaluate(() => document.exitFullscreen());
      await expectFocus(card(0));
      console.log('PASS ' + viewport.height + 'p 直播独立导航、单列频道与大画面、方向键与频道键、分类及数字选台、本台重测、全屏换台换线和返回焦点');
    }
  }

  async function verifyBitstreamInitialLevel() {
    const channel = { id: 'initial-level-satellite', name: '码流起始层样例', category: '卫视', group: '起始层样例', preferredLine: 0, streams: [{ name: '已验证H264动态主清单', status: 'ok', type: 'hls', url: 'https://fixtures.example/initial-level-master.m3u8?session=fixture', quality: { width: 1920, height: 1080, source: 'bitstream' } }] };
    channels.push(channel); let isolated;
    try {
      isolated = await context({ width: 1440, height: 1000 }, true, false, '#live?category=%E5%8D%AB%E8%A7%86'); const p = isolated.page;
      await p.evaluate(() => {
        window.__initialHls = []; window.__initialLevels = [];
        class InitialLevelFixtureHls {
          static isSupported() { return true; }
          static Events = { ERROR: 'hlsError', MANIFEST_PARSED: 'hlsManifestParsed' };
          constructor(options) { this.options = options; this.levels = window.__initialLevels; this.handlers = new Map(); this.currentLevel = -1; this.autoLevelEnabled = true; window.__initialHls.push(this); }
          loadSource(url) { this.url = url; }
          attachMedia(video) { this.video = video; if (this.options.autoStartLoad !== false) this.startMedia(); setTimeout(() => { if (!this.destroyed) this.handlers.get('hlsManifestParsed')?.('hlsManifestParsed', { levels: this.levels }); }, 0); }
          startMedia() { this.video.src = this.url.replace('.m3u8', '.mp4'); }
          startLoad() { this.startLoads = (this.startLoads || 0) + 1; this.startMedia(); }
          on(event, handler) { this.handlers.set(event, handler); }
          destroy() { this.destroyed = true; }
        }
        window.Hls = InitialLevelFixtureHls;
      });
      const card = p.getByRole('button', { name: '播放频道 码流起始层样例', exact: true }); await card.waitFor();
      const low = { width: 320, height: 180, videoCodec: 'avc1.42E01E' }, high = { width: 1920, height: 1080, videoCodec: 'avc1.640028' };
      const cases = [
        { name: '唯一AVC高清层', levels: [low, high], expected: 1 },
        { name: 'attrs CODECS明确AVC', levels: [low, { width: 1920, height: 1080, attrs: { CODECS: 'avc1.640028, mp4a.40.2' } }], expected: 1 },
        { name: '同尺寸多个AVC候选不猜', levels: [low, high, { ...high, videoCodec: 'avc1.4d4028' }], expected: undefined },
        { name: 'HEVC-only不猜', levels: [low, { ...high, videoCodec: 'hvc1.1.6.L123.B0' }], expected: undefined },
        { name: '未声明视频codec不猜', levels: [low, { width: 1920, height: 1080 }], expected: undefined },
        { name: '宽高不精确匹配不猜', levels: [low, { ...high, height: 1088 }], expected: undefined },
      ];
      for (const [index, sample] of cases.entries()) {
        await p.evaluate(levels => { window.__initialLevels = levels; }, sample.levels); await card.click();
        await until(() => p.evaluate(count => window.__initialHls.length === count, index + 1), sample.name);
        await until(() => p.locator('video').evaluate(video => video.readyState >= 2).catch(() => false), `${sample.name}媒体事件`);
        const selection = await p.evaluate(() => { const instance = window.__initialHls.at(-1); return { startLevel: instance.startLevel, currentLevel: instance.currentLevel, auto: instance.autoLevelEnabled, starts: instance.startLoads }; });
        assert.equal(selection.startLevel, sample.expected, sample.name); assert.equal(selection.currentLevel, -1, '不设置manual currentLevel'); assert.equal(selection.auto, true, '保持auto ABR'); assert.equal(selection.starts, 1);
      }
      channel.streams[0].quality.source = 'manifest';
      await p.locator('nav a[href="#home"]').click(); await p.locator('nav a[href="#live"]').click(); await card.locator('.channel-badge').filter({ hasText: '清单1080p' }).waitFor();
      await p.evaluate(() => { window.__initialLevels = [{ width: 320, height: 180 }, { width: 1920, height: 1080 }]; }); await card.click();
      await until(() => p.locator('video').evaluate(video => video.readyState >= 2).catch(() => false), '原manifest起始层路径');
      assert.equal(await p.evaluate(() => window.__initialHls.at(-1).startLevel), 1); assert.equal(await p.evaluate(() => window.__initialHls.at(-1).currentLevel), -1);
      console.log('PASS bitstream主清单唯一兼容AVC精确层启动1080、CODECS回退、歧义/HEVC/未知/不匹配不猜、保留auto ABR和原manifest路径（固定契约）');
    } finally { await isolated?.value.close(); channels.splice(channels.indexOf(channel), 1); }
  }

  const browsePager = page => page.getByRole('navigation', { name: '首页分页', exact: true });
  const nextBrowse = page => browsePager(page).getByRole('button', { name: '下一页', exact: true });
  const prevBrowse = page => browsePager(page).getByRole('button', { name: '上一页', exact: true });
  async function verifyProgressiveMetadata() {
    metadataProgress = { reads: 0, stage: 0 }; let isolated;
    try {
      isolated = await context({ width: 1440, height: 1000 }, true, false, '#home?category=movie&sort=release'); const p = isolated.page; await p.clock.install();
      const titles = () => p.locator('#browse-results .card-title').allTextContents();
      const card = p.locator('#browse-results .media-card').filter({ hasText: '聚合补全样例' });
      await card.waitFor(); assert.deepEqual(await titles(), ['日期排序参照样例', '聚合补全样例']); assert.equal(await card.locator('.card-date').textContent(), '上映日期未知');
      metadataProgress.stage = 1; await p.clock.fastForward(1000);
      await until(async () => (await titles())[0] === '聚合补全样例', '后到同片日期补全后向前重排');
      assert.equal(await card.locator('.card-date').textContent(), '2025-12-02', '首源空日期不能覆盖聚合上映日期'); assert.equal(await card.locator('.card-meta').getAttribute('title'), '喜剧 · 惊悚');
      metadataProgress.stage = 2; await p.clock.fastForward(1000);
      await until(() => card.locator('.card-date').textContent().then(text => text === '2025-08-03'), '同片多个日期取最早有效首映');
      assert.equal(await card.locator('.card-meta').getAttribute('title'), '喜剧 · 惊悚 · 悬疑'); assert.match(await card.locator('.card-meta').textContent(), /3 个来源/);
      await until(() => nextBrowse(p).isEnabled(), '渐进完成后可翻页');
      metadataProgress.stage = 3; await nextBrowse(p).click();
      await until(() => card.locator('.card-meta').textContent().then(text => text.includes('4 个来源')), '全重复的末批仍给第一页补齐来源');
      assert.equal(await card.locator('.card-date').textContent(), '2025-08-03', '跨批同片保留最早首映日期');
      assert.equal(await card.locator('.card-meta').getAttribute('title'), '喜剧 · 惊悚 · 悬疑 · 动作');
      assert.deepEqual(await titles(), ['聚合补全样例', '日期排序参照样例']);
      assert.ok(!await nextBrowse(p).isVisible() || await nextBrowse(p).isDisabled(), '末批全重复不产生空页');
      console.log('PASS 首页同片渐进及跨批补全来源、类型和首映日期，末批全重复留在原页');
    } finally { metadataProgress = null; await isolated?.value.close(); }
  }

  async function verifyAdSkipping() {
    const foreign = { scope: JSON.stringify(['second', 'ad-hls', '备用', '第2集']), start: 1, end: 2 };
    preferences.set(adFilm.key, { introSeconds: 0, outroSeconds: 0, autoNext: false, speed: 1.25, danmakuEnabled: true, skipAds: false, adRanges: [foreign] });
    const previousMode = transcodeMode, previousDuration = transcodeDuration; let isolated;
    try {
      isolated = await context({ width: 1440, height: 1000 }); const p = isolated.page;
      await p.evaluate(() => {
        window.Hls = class AdFixtureHls {
          static isSupported() { return true; }
          static Events = { ERROR: 'hlsError', MANIFEST_PARSED: 'hlsManifestParsed' };
          loadSource(url) { this.url = url; }
          attachMedia(video) { video.src = this.url.replace('.m3u8', '.mp4'); }
          on(event, callback) { if (event === 'hlsManifestParsed') queueMicrotask(() => callback(event)); }
          destroy() {}
        };
      });
      const beforeAds = adRequests.length;
      await p.evaluate(() => { location.hash = '#detail?source=first&id=ad-hls'; });
      const decoded = fragment => until(() => p.locator('video').evaluate((video, fragment) => video.readyState >= 2 && video.currentSrc.includes(fragment), fragment).catch(() => false), `广告样例媒体 ${fragment}`);
      const decodedTranscode = after => until(() => transcodeStarts.length > after && p.locator('video').evaluate((video, id) => video.readyState >= 2 && !video.paused && video.getVideoPlaybackQuality().totalVideoFrames > 0 && video.currentSrc.includes(`/api/transcode/fixture-${id}/`), transcodeStarts.length).catch(() => false), '广告跳转对应的新任务真正出画');
      await decoded('ad-hls-first-1'); await p.locator('video').evaluate(video => video.pause());
      assert.equal(adRequests.length, beforeAds, '默认不识别/跳过广告');
      await p.locator('.player-ads summary').click();
      await p.locator('video').evaluate(video => { video.currentTime = 4; }); await p.getByRole('button', { name: '标记开始', exact: true }).click();
      await p.locator('video').evaluate(video => { video.currentTime = 7; }); await p.getByRole('button', { name: '标记结束', exact: true }).click();
      assert.equal(await p.getByLabel('广告开始（原片秒）', { exact: true }).inputValue(), '4'); assert.equal(await p.getByLabel('广告结束（原片秒）', { exact: true }).inputValue(), '7');
      await p.getByRole('button', { name: '保存时段并跳过', exact: true }).click();
      await until(() => preferences.get(adFilm.key)?.adRanges.length === 2, '广告时段共享保存');
      assert.deepEqual(preferences.get(adFilm.key).adRanges[0], foreign); assert.equal(preferences.get(adFilm.key).speed, 1.25); assert.equal(preferences.get(adFilm.key).autoNext, false);
      assert.equal(preferences.get(adFilm.key).adRanges[1].scope, JSON.stringify(['first', 'ad-hls', '直连', '第1集']));
      await p.locator('video').evaluate(video => { video.currentTime = 5; video.dispatchEvent(new Event('timeupdate')); }); assert.equal(await p.locator('video').evaluate(video => video.currentTime), 5, '暂停时不自动跳');
      await p.locator('video').evaluate(async video => { await video.play(); video.dispatchEvent(new Event('timeupdate')); });
      await until(() => p.locator('video').evaluate(video => video.currentTime >= 7), '手动标记范围自动跳到结束'); await p.locator('video').evaluate(video => video.pause());
      await until(() => app.store.list('history').some(row => row.key === adFilm.key && row.position >= 7 && row.duration === 30), '跳过后原片进度保存');
      await p.getByLabel('自动跳过已标记广告', { exact: true }).uncheck(); await until(() => preferences.get(adFilm.key).skipAds === false, '关闭跳过持久保存');
      await p.locator('video').evaluate(async video => { video.currentTime = 5; await video.play(); video.dispatchEvent(new Event('timeupdate')); }); await p.waitForTimeout(150); assert.ok(await p.locator('video').evaluate(video => video.currentTime < 6), '关闭后正常播放已标记时段'); await p.locator('video').evaluate(video => video.pause());
      adMetadataMode = 'marked'; await p.getByLabel('自动跳过已标记广告', { exact: true }).check(); await p.locator('.player-ads').getByText('已识别 1 段清单中明确标记的广告。', { exact: true }).waitFor();
      await p.locator('video').evaluate(async video => { video.currentTime = 16; await video.play(); video.dispatchEvent(new Event('timeupdate')); }); await until(() => p.locator('video').evaluate(video => video.currentTime >= 18), '可信VOD标记自动跳'); await p.locator('video').evaluate(video => video.pause());
      await p.getByLabel('自动跳过已标记广告', { exact: true }).uncheck(); adMetadataMode = 'error'; await p.getByLabel('自动跳过已标记广告', { exact: true }).check(); await p.locator('.player-ads').getByText(/广告标记暂时不可用，继续正常播放/).waitFor();
      await p.locator('video').evaluate(async video => { video.currentTime = 16; await video.play(); video.dispatchEvent(new Event('timeupdate')); }); await p.waitForTimeout(150); assert.ok(await p.locator('video').evaluate(video => video.currentTime < 17), '标记接口失败继续原片'); await p.locator('video').evaluate(video => video.pause());
      adMetadataMode = 'none'; await p.locator('.line-tabs').getByRole('button', { name: '备用', exact: true }).click(); await decoded('ad-hls-first-alt-1'); await p.locator('video').evaluate(video => video.pause());
      await p.locator('.player-ads summary').click(); assert.equal(await p.locator('.ad-range-row').count(), 0, '不同线路不复用广告时段');
      await p.locator('#source-row').getByRole('button', { name: '第二源', exact: true }).click(); await decoded('ad-hls-second-alt-1'); await p.locator('video').evaluate(video => video.pause());
      await p.locator('.player-ads summary').click(); assert.equal(await p.locator('.ad-range-row').count(), 0, '同片换源重排集名后仍不误用其他版本');
      await p.locator('video').evaluate(async video => { video.currentTime = 5; await video.play(); video.dispatchEvent(new Event('timeupdate')); }); await p.waitForTimeout(150); assert.ok(await p.locator('video').evaluate(video => video.currentTime < 6), '其他来源相同时间不跳'); await p.locator('video').evaluate(video => video.pause());
      await p.locator('#source-row').getByRole('button', { name: '第一源', exact: true }).click(); await decoded('ad-hls-first-alt-1'); await p.locator('.line-tabs').getByRole('button', { name: '直连', exact: true }).click(); await decoded('ad-hls-first-1'); await p.locator('video').evaluate(video => video.pause());
      await p.locator('.player-ads summary').click(); await p.getByLabel('广告开始（原片秒）', { exact: true }).fill('100'); await p.getByLabel('广告结束（原片秒）', { exact: true }).fill('110'); await p.getByRole('button', { name: '保存时段并跳过', exact: true }).click(); await until(() => preferences.get(adFilm.key).adRanges.length === 3, '原片绝对秒范围保存');
      transcodeMode = 'enabled'; transcodeDuration = 1200; const beforeCompatibility = transcodeStarts.length; await p.getByRole('button', { name: '兼容播放', exact: true }).click(); await decodedTranscode(beforeCompatibility);
      const beforeOffset = transcodeStarts.length; await p.getByLabel('原片进度', { exact: true }).fill('100');
      await until(() => transcodeStarts.slice(beforeOffset).some(body => Math.abs(body.position - 110) < 0.1), '转码广告跳过使用原片110秒而非相对10秒'); await decodedTranscode(beforeOffset); await p.locator('video').evaluate(video => video.pause());
      assert.equal(transcodeStarts.slice(beforeOffset).filter(body => Math.abs(body.position - 110) < 0.1).length, 1, '同一广告时段不重复兼容任务');
      await until(() => app.store.list('history').some(row => row.key === adFilm.key && row.position >= 110 && row.duration === 1200), '转码保存绝对进度和原片时长');
      await p.getByLabel('广告开始（原片秒）', { exact: true }).fill('1198'); await p.getByLabel('广告结束（原片秒）', { exact: true }).fill('1210'); await p.getByRole('button', { name: '保存时段并跳过', exact: true }).click(); await until(() => preferences.get(adFilm.key).adRanges.length === 4, '片尾范围保存');
      const beforeTail = transcodeStarts.length; await p.getByLabel('原片进度', { exact: true }).fill('1198');
      await until(() => transcodeStarts.slice(beforeTail).some(body => body.position === 1199), '跨片尾范围按转码时长夹到1199'); await decodedTranscode(beforeTail); await p.locator('video').evaluate(video => video.pause()); await p.waitForTimeout(150);
      assert.equal(transcodeStarts.slice(beforeTail).filter(body => body.position === 1199).length, 1, '跨片尾不能重复启动同位置job');
      const progress = p.getByLabel('原片进度', { exact: true }), beforeCancelled = transcodeStarts.length;
      await progress.evaluate(input => { input.value = '50'; input.dispatchEvent(new Event('input')); });
      assert.equal(await p.locator('#full-film-preview').textContent(), '跳转至 00:50');
      assert.equal(await p.locator('#full-film-preview').isVisible(), true);
      await progress.dispatchEvent('pointercancel'); assert.equal(await p.locator('#full-film-preview').isHidden(), true);
      assert.equal(transcodeStarts.length, beforeCancelled, '取消未提交预览不启动转码');
      transcodeMode = 'timeout'; await progress.fill('50'); await p.locator('.player-note').getByText(/兼容播放未启动/).waitFor();
      assert.equal(await p.locator('#full-film-preview').isHidden(), true, '失败撤销未确认的跳转预览');
      transcodeMode = 'enabled'; const beforeRecoveredAd = transcodeStarts.length; await progress.fill('100');
      await until(() => transcodeStarts.slice(beforeRecoveredAd).some(body => body.position === 110), '取消和失败后正常广告自动跳转恢复');
      await decodedTranscode(beforeRecoveredAd); await p.locator('video').evaluate(video => video.pause());
      assert.equal(transcodeStarts.slice(beforeRecoveredAd).filter(body => body.position === 110).length, 1, '失败后的广告跳转仍只启动一个目标任务');
      await p.screenshot({ path: join(output, 'desktop-ad-ranges.png'), fullPage: true }); await p.setViewportSize({ width: 390, height: 844 }); assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1); await p.screenshot({ path: join(output, 'mobile-ad-ranges.png'), fullPage: true });
      await p.getByRole('button', { name: '删除广告时段 00:04–00:07', exact: true }).click(); await until(() => preferences.get(adFilm.key).adRanges.length === 3, '删除仅本scope广告范围'); assert.deepEqual(preferences.get(adFilm.key).adRanges[0], foreign);
      await p.getByLabel('自动跳过已标记广告', { exact: true }).uncheck(); holdAdMetadata = true; await p.getByLabel('自动跳过已标记广告', { exact: true }).check(); await until(() => Boolean(releaseAdMetadata), '广告元数据请求等待中');
      await p.locator('nav a[href="#favorites"]').click(); holdAdMetadata = false; releaseAdMetadata(); releaseAdMetadata = null; await p.getByRole('heading', { name: '我的收藏', exact: true }).waitFor(); assert.equal(await p.locator('.player-ads').count(), 0, '旧标记响应不能接管新路由');
      console.log('PASS 广告原片标记/开关/删除与共享保存、严格来源线路集scope、可信标记与失败回退、转码绝对秒及片尾单次guard、手机桌面与路由取消（WAV契约）');
    } finally { holdAdMetadata = false; releaseAdMetadata?.(); releaseAdMetadata = null; adMetadataMode = 'none'; transcodeMode = previousMode; transcodeDuration = previousDuration; await isolated?.value.close(); }
  }

  async function verifyQuarantineStatus() {
    let isolated; const before = app.store.config(); maintenanceHealth = true;
    try {
      isolated = await context({ width: 1440, height: 1000 }, true, false, '#settings'); const p = isolated.page; await openSettingsSection(p, '影视源维护');
      const row = p.locator('.maintenance-row').filter({ has: p.getByText('第三源', { exact: true }) });
      await row.getByText('已隔离', { exact: true }).waitFor(); await row.getByText(/连续失败 3 次/).waitFor(); await row.getByText(/首次失败.*下次重试/).waitFor();
      await p.locator('.maintenance-status').getByText(/HTTP 403：访问受限或限流/).waitFor(); await p.locator('.maintenance-status').getByText(/HTTP 404：配置路径不存在/).waitFor();
      await p.locator('.maintenance-status').getByText(/已撤下 1 个持续失效的自动订阅/).waitFor(); await p.locator('.maintenance-status').getByText(/自动订阅撤下样例.*跨7天连续404.*下次复查/).waitFor();
      await p.locator('.maintenance-status').getByText(/低负载模式.*后台检测每 60 分钟.*订阅更新每 360 分钟.*订阅发现每 60 分钟/).waitFor();
      assert.deepEqual(app.store.config().sources, before.sources, '隔离展示不会删除或停用用户配置');
      maintenanceHealth = 'restored'; await p.getByRole('button', { name: '立即检测影视源', exact: true }).click(); await row.getByText('可用', { exact: true }).waitFor(); assert.equal(await row.getByText('已隔离', { exact: true }).count(), 0);
      await p.getByRole('button', { name: '发现新订阅', exact: true }).click(); await p.locator('.maintenance-status').getByText(/验证通过，已自动加入订阅/).waitFor();
      assert.equal(app.store.config().subscriptions.filter(item => item.id === 'discovered-fixture').length, 1, '发现结果合并配置避免重复新增');
      await p.screenshot({ path: join(output, 'desktop-maintenance-status.png'), fullPage: true }); const count = maintenance.statusReads; await p.waitForTimeout(200); assert.equal(maintenance.statusReads, count, '维护页无常驻轮询');
      console.log('PASS 隔离/失败次数/首次失败/重试与恢复状态、403/404原因、新订阅验证后自动加入刷新配置、不删除用户源及无常驻轮询');
    } finally { maintenanceHealth = false; await isolated?.value.close(); }
  }

  const cloudPath = '#quark-detail?id=1234567';
  const quarkCount = path => quarkRequests.filter(request => request.path === path).length;
  async function withCloudFixture(run) {
    const acceleration = transcodeAcceleration;
    const settings = structuredClone(quarkSettings), mode = quarkMode, duration = transcodeDuration, transcode = transcodeMode, configBefore = app.store.config(), pref = preferences.get(cloudFilm.key), history = app.store.get('history', cloudFilm.key), favorite = app.store.get('favorites', cloudFilm.key);
    const contexts = [], assets = new Map(quarkAssets); quarkAssets.clear();
    Object.assign(quarkSettings, { enabled: true, configured: true, autoSave: false, autoDownloadSubtitles: false, account: { connected: true, label: '测试账号' } });
    quarkMode = 'webm'; quarkResourceReply = null; quarkAssetPosition = 0; app.store.remove('history', cloudFilm.key);
    preferences.set(cloudFilm.key, { introSeconds: 0, outroSeconds: 0, autoNext: true, speed: 1, danmakuEnabled: false, danmakuRows: 1 });
    async function open({ viewport = { width: 1440, height: 1000 }, clock = false, hash = cloudPath, tv = false } = {}) {
      const initialHash = hash === '#home' ? '#home' : '#quark';
      const c = await context(viewport, true, false, initialHash, tv ? 'Mozilla/5.0 (Linux; Android 12) VIPVideoWebTV/1.0' : ''); contexts.push(c); const p = c.page;
      if (clock) { await p.clock.install(); await p.clock.pauseAt(new Date(Date.now() + 1000)); }
      await p.evaluate(() => {
        window.Hls = class CloudFixtureHls {
          constructor() { this.handlers = {}; this.stopLoads = 0; this.reloads = 0; (window.cloudHlsInstances ||= []).push(this); }
          static Events = { ERROR: 'error', MANIFEST_PARSED: 'manifest' }; static isSupported() { return true; }
          loadSource(url) { this.url = url; if (window.qualityMasterFixture) this.levels = [2160, 1080, 720].map((height, index) => { const selected = new URL(url, location.href); selected.searchParams.set('token', `q${index}`); return { height, bitrate: (3 - index) * 2000000, url: [selected.href] }; }); } attachMedia(video) { this.media = video; video.src = this.url.replace('.m3u8', '.mp4'); if (window.pauseReloadFixture) this.poller = setInterval(() => { this.reloads++; void fetch(this.url); }, 2000); }
          // Hls.js 清单重载会清空已有 TextTrack，应用须在 manifest 后重建外挂字幕。
          on(name, callback) { this.handlers[name] = callback; if (name === 'manifest') queueMicrotask(() => { for (const track of this.media.textTracks) { for (const cue of [...(track.cues || [])]) track.removeCue(cue); track.mode = 'disabled'; } callback(name, { levels: this.levels || [] }); }); } startLoad() {} stopLoad() { this.stopLoads++; clearInterval(this.poller); } destroy() { clearInterval(this.poller); }
        };
      });
      if (hash !== initialHash) await p.evaluate(hash => { location.hash = hash; }, hash);
      return c;
    }
    try { await run(open); }
    finally {
      holdQuarkResources = holdQuarkPrepare = holdQuarkPlayback = holdTranscode = holdQuarkFolderRepair = false;
      releaseQuarkResources?.(); releaseQuarkPrepare?.(); releaseQuarkPlayback?.(); releaseTranscode?.(); releaseQuarkFolderRepair?.();
      holdTranscodeStop = failTranscodeStop = false; releaseTranscodeStop?.(); releaseTranscodeStop = null;
      releaseQuarkResources = releaseQuarkPrepare = releaseQuarkPlayback = releaseTranscode = releaseQuarkFolderRepair = null;
      for (const release of heldQuarkFileReads.values()) release(); heldQuarkFileReads.clear();
      releaseQuarkSubtitle?.(); releaseQuarkSubtitle = null; quarkSubtitleFixture = false;
      releaseAutomaticSubtitle?.(); releaseAutomaticSubtitle = null; automaticSubtitleFixture = '';
      releaseSavedDirectory?.(); savedDirectoryWait = releaseSavedDirectory = null;
      releaseSubtitleChoice?.(); releaseSubtitleChoice = null; expiredSubtitleMatches = 0;
      holdPreferences = false; releasePreferences?.(); releasePreferences = null;
      quarkCleanupReply = null; automaticDanmakuFixture = false;
      quarkQualityFixture = ''; quarkSavedFixture = false;
      for (const c of contexts) await c.value.close();
      quarkAssets.clear(); for (const [assetId, row] of assets) quarkAssets.set(assetId, row);
      quarkResourceReply = null; quarkChoicesFixture = false; quarkFilesFixture = 'matched'; quarkFolderRepairFails = false; quarkAssetPosition = 0;
      transcodeAcceleration = acceleration;
      Object.assign(quarkSettings, settings); quarkMode = mode; transcodeDuration = duration; transcodeMode = transcode; app.store.setConfig(configBefore);
      if (pref === undefined) preferences.delete(cloudFilm.key); else preferences.set(cloudFilm.key, pref);
      if (history) app.store.save('history', history); else app.store.remove('history', cloudFilm.key);
      if (favorite) app.store.save('favorites', favorite); else app.store.remove('favorites', cloudFilm.key);
    }
  }
  async function chooseCloudFile(p, id = 'file-1') {
    const files = p.getByLabel('夸克视频文件', { exact: true }); await files.locator(`option[value="${id}"]`).waitFor({ state: 'attached' });
    if (await files.evaluate(el => el.hidden)) {
      await p.locator('.quark-choice:nth-child(2) .tv-quark-trigger').click();
      await p.locator(`.tv-quark-picker [data-value="${id}"]`).click();
      assert.equal(await files.inputValue(), id);
    } else await files.selectOption(id);
    await until(() => p.getByRole('button', { name: '转存所选单集', exact: true }).isEnabled(), '手动选择文件后允许转存');
  }
  async function prepareCloudFile(p, id = 'file-1') {
    await chooseCloudFile(p, id); await p.getByRole('button', { name: '转存所选单集', exact: true }).click();
    await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).waitFor();
  }
  async function playCloudFile(p) {
    await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).click();
    await until(() => p.locator('video').evaluate(video => video.readyState >= 2 && !video.paused && video.currentSrc.includes('/api/')).catch(() => false), '手动播放后真实playing');
    await p.locator('#quark-resources').getByRole('button', { name: '正在夸克播放', exact: true }).waitFor();
    await assertVideoFrames(p.locator('video'), '所选夸克文件');
  }
  const subtitleToolbarButton = page => page.locator('.player-frame .player-film-controls .player-toolbar').getByRole('button', { name: '字幕', exact: true });
  const subtitleChoice = (panel, name) => panel.getByRole('button', { name, exact: true });
  const subtitleOff = panel => subtitleChoice(panel, '关闭外挂字幕');
  async function openPlaybackSubtitles(page) {
    const control = subtitleToolbarButton(page), panel = page.locator('.player-frame .player-subtitles');
    await control.waitFor();
    if (await control.getAttribute('aria-expanded') !== 'true') await control.click();
    await panel.waitFor();
    return panel;
  }

  async function verifyBitmapSubtitleSelection() {
    const acceleration = transcodeAcceleration;
    try {
      await withCloudFixture(async open => {
        quarkMode = 'hls'; transcodeMode = 'enabled'; transcodeAcceleration = 'vaapi';
        const { page: p } = await open(), requests = [], starts = transcodeStarts.length;
        await p.route('**/api/transcode/bitmap-subtitles', route => {
          requests.push(route.request().postDataJSON());
          return route.fulfill({ json: { tracks: [{ index: 2, name: '中文字幕', format: 'PGS' }] } });
        });
        await prepareCloudFile(p); await playCloudFile(p);
        const panel = await openPlaybackSubtitles(p);
        assert.equal(requests.length, 0, '未开启自动下载时不会主动读取原文件');
        await subtitleChoice(panel, '查找内嵌字幕').click();
        assert.equal(requests.length, 1);
        const video = p.locator('video');
        await video.evaluate(v => { v.currentTime = 2; });
        await subtitleChoice(panel, '中文字幕').click();
        await panel.getByText('已启用图像字幕刻录。').waitFor();
        assert.equal(transcodeStarts.length, starts + 1);
        assert.equal(transcodeStarts.at(-1).bitmapSubtitle, 2);
        assert.equal(transcodeStarts.at(-1).quarkAsset, requests[0].quarkAsset);
        assert.ok(transcodeStarts.at(-1).position >= 2);
        await until(() => p.getByLabel('当前播放方式', { exact: true }).textContent().then(text => /^硬件兼容播放 · \d+×\d+$/.test(text)), '已出画后显示任务实际使用的硬件转码');
        assert.equal(await video.locator('track').count(), 0, '图像字幕不作为文字字幕叠加');
        await panel.locator('input[type=file]').setInputFiles({ name: '文字字幕.srt', mimeType: 'text/plain', buffer: Buffer.from('1\n00:00:00,000 --> 00:00:25,000\n测试字幕\n') });
        await panel.getByText('本机字幕已添加。').waitFor();
        assert.equal(transcodeStarts.length, starts + 2);
        assert.equal(transcodeStarts.at(-1).bitmapSubtitle, undefined, '切换文字字幕时撤销刻录');
        await until(() => video.locator('track').count().then(count => count === 1), '文字字幕由 HTML5 播放器显示');
        await subtitleChoice(panel, '关闭字幕').click();
        assert.equal(transcodeStarts.length, starts + 2, '关闭文字字幕无需重新转码');
      });
      console.log('PASS 内嵌图像字幕刻录、切换文字字幕、保留播放进度以及硬件转码状态');
    } finally { transcodeAcceleration = acceleration; }
  }

  async function verifyEmbeddedQuarkSubtitles() {
    await withCloudFixture(async open => {
      quarkSettings.autoDownloadSubtitles = true;
      const online = quarkCount('/api/quark/subtitles/auto'), probes = [], segments = [];
      let releaseLate;
      const start = async () => {
        const { page: p } = await open();
        await p.route('**/api/transcode/bitmap-subtitles', route => {
          probes.push(route.request().postDataJSON());
          return route.fulfill({ json: { tracks: [], textTracks: [
            { index: 4, name: '英文', format: 'ASS', language: 'other' },
            { index: 5, name: '繁体', format: 'SRT', language: 'zh-Hant' },
            { index: 6, name: '简体', format: 'SRT', language: 'zh-Hans' },
          ] } });
        });
        await p.route('**/api/quark/subtitles/embedded', async route => {
          const body = route.request().postDataJSON();
          const { index, position } = body;
          assert.deepEqual(body, { assetId: probes.at(-1).quarkAsset, index, position });
          assert.equal(position % 90, 0); segments.push(body);
          if (position === 270 && index === 6 || automaticSubtitleFixture === 'broken') return route.fulfill({ status: 503, json: { error: '读取失败' } });
          if (position === 360) await new Promise(resolve => { releaseLate = resolve; });
          const line = '00:01:28.000 --> 00:01:32.000\n跨段字幕\n\n';
          const content = 'WEBVTT\n\n' + (position === 0 ? '00:00:00.000 --> 00:00:08.000\n简中对白\n\n' + line
            : position === 90 ? line + '00:01:39.000 --> 00:01:49.000\n续段字幕\n\n'
            : position === 270 ? '00:04:39.000 --> 00:04:45.000\n跳转后的字幕\n\n' : '');
          return route.fulfill({ json: { start: Math.max(0, position - 5), end: position + 90, content } });
        });
        const discovery = p.locator('#quark-resources .quark-discovery');
        if (!await discovery.evaluate(section => section.open)) await discovery.locator('summary').first().click();
        await prepareCloudFile(p);
        await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).click();
        const video = p.locator('video'), track = video.locator('track');
        await until(() => video.evaluate(v => v.readyState >= 2 && !v.paused), '自动匹配内嵌字幕时视频正常播放');
        const panel = await openPlaybackSubtitles(p);
        const cues = () => track.evaluate(el => Array.from(el.track.cues || [], c => [c.startTime, c.endTime, c.text]));
        return { p, video, panel, track, cues };
      };
      const { video, panel, track, cues } = await start();
      await panel.getByText('已自动加载原文件的内嵌中文字幕。').waitFor();
      await until(() => cues().then(rows => rows[0]?.[2] === '简中对白'), '内嵌字幕显示在真实 TextTrack 上');
      assert.equal(probes.length, 1);
      assert.deepEqual(segments.map(row => row.index), [6], '优先简体，未选英文或繁中');
      assert.equal(quarkCount('/api/quark/subtitles/auto'), online, '内嵌字幕可用时无需再查在线源');
      const advance = time => video.evaluate((v, time) => {
        Object.defineProperties(v, { currentTime: { configurable: true, value: time }, duration: { configurable: true, value: 540 } });
        v.dispatchEvent(new Event('timeupdate'));
      }, time);
      await advance(52);
      await until(() => cues().then(rows => rows.length === 3), '预取下个片段并去掉前五秒相同字幕');
      await video.evaluate(v => v.pause());
      await advance(96); await advance(98);
      assert.deepEqual(segments.map(row => row.position), [0, 90], '连续跨段复用预取的内容');
      await advance(195);
      await until(() => cues().then(rows => rows.length === 0), '无对白的空片段不视为读取错误');
      await advance(282);
      await panel.getByText(/内嵌字幕片段读取失败/).waitFor();
      await advance(283); await advance(284);
      assert.deepEqual(segments.map(row => row.position), [0, 90, 180, 270], '失败段不会循环请求');
      await subtitleChoice(panel, '繁体').click();
      await until(() => cues().then(rows => rows[0]?.[2] === '跳转后的字幕'), '当段失败后可切换另一条内嵌文字轨');
      try {
        await advance(363); await until(() => Boolean(releaseLate), '等待跳转后片段');
        await subtitleChoice(panel, '关闭字幕').click();
      } finally { releaseLate?.(); }
      await advance(458);
      assert.equal(await track.count(), 0, '迟到片段不能重新开启字幕');
      assert.equal(segments.at(-1).position, 360);

      quarkMode = 'requires'; quarkAssetPosition = 101; transcodeMode = 'enabled';
      const compat = await start();
      await compat.panel.getByText('已自动加载原文件的内嵌中文字幕。').waitFor();
      await until(() => compat.cues().then(rows => rows[0]?.[2] === '续段字幕'), '兼容播放读取原片所在的字幕分段');
      assert.deepEqual((await compat.cues())[0], [0, 8, '续段字幕'], '内嵌字幕按原片转码起点校准');
      await compat.video.evaluate(v => v.pause());
      quarkMode = 'webm'; quarkAssetPosition = 0;
      automaticSubtitleFixture = 'directory';
      const beforeDirectory = probes.length, directory = await start();
      await directory.panel.getByText('已自动加载夸克目录字幕。').waitFor();
      assert.equal(probes.length, beforeDirectory, '有可信目录字幕时无需探测内嵌字幕');
      automaticSubtitleFixture = 'broken';
      const fallback = await start();
      await fallback.panel.getByText('已自动加载在线字幕。').waitFor();
      assert.equal(probes.length, beforeDirectory + 1);
      assert.equal(quarkCount('/api/quark/subtitles/auto'), online + 1, '目录和内嵌字幕读取都失败才在线补查');
      console.log('PASS 夸克原片内嵌文本优先简中、边界去重、按需预取、空段、失败切轨、关闭后迟到响应隔离及兼容播放时间校准');
    });
  }

  async function verifyQuarkAutomaticTransfer() {
    await withCloudFixture(async open => {
      quarkSettings.autoSave = true;
      const prepares = quarkCount('/api/quark/prepare'), { page: p } = await open();
      await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).waitFor();
      assert.equal(quarkCount('/api/quark/prepare'), prepares + 1, '唯一匹配的当前集自动转存一次');
      assert.equal(quarkRequests.filter(request => request.path === '/api/quark/prepare').at(-1).body.auto, true);
      assert.equal(await p.locator('video').count(), 0, '自动转存不提前启动播放器');
      await p.getByRole('button', { name: '查找更多公开资源', exact: true }).click();
      await p.locator('#quark-resources').getByText(/找到新增.*条可用分享/).waitFor();
      assert.equal(quarkCount('/api/quark/prepare'), prepares + 1, '更多搜索不重复转存或批量转存其他分享');
      await p.getByLabel('夸克视频文件', { exact: true }).selectOption('file-2');
      await until(() => quarkCount('/api/quark/prepare') === prepares + 2, '明确选择其他文件后自动转存所选文件');
      const selected = quarkRequests.filter(request => request.path === '/api/quark/prepare').at(-1).body;
      assert.equal(selected.fileId, 'file-2'); assert.equal(selected.auto, false, '手动指定文件不冒充自动集数匹配');
      await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).waitFor();
      await playCloudFile(p);
      await until(() => Boolean(app.store.get('history', cloudFilm.key)?.quarkAsset), '实际播放后保存已转存资产');
      await p.locator('nav a[href="#history"]').click();
      await p.getByRole('button', { name: `继续观看 ${cloudFilm.title}`, exact: true }).click();
      await p.getByRole('button', { name: '继续播放已转存文件', exact: true }).waitFor();
      const discovery = p.locator('.quark-discovery');
      assert.equal(await discovery.evaluate(element => element.open), false, '已有续播资产默认折叠其他版本');
      await discovery.locator('summary').filter({ hasText: '搜索其他版本' }).click();
      await p.getByLabel('夸克视频文件', { exact: true }).locator('option[value="file-1"]').waitFor({ state: 'attached' });
      assert.equal(quarkCount('/api/quark/prepare'), prepares + 2, '已有续播资产时不因重新搜索而自动转存另一个版本');
    });
    await withCloudFixture(async open => {
      quarkSettings.autoSave = true; quarkMode = 'ambiguous';
      const prepares = quarkCount('/api/quark/prepare'), { page: p } = await open();
      await p.getByLabel('夸克视频文件', { exact: true }).locator('option[value="file-1"]').waitFor({ state: 'attached' });
      assert.equal(quarkCount('/api/quark/prepare'), prepares, '同集有多个匹配版本时等待用户选择');
      assert.equal(await p.getByLabel('夸克视频文件', { exact: true }).inputValue(), '');
      await p.getByLabel('夸克视频文件', { exact: true }).selectOption('file-1');
      await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).waitFor();
      assert.equal(quarkCount('/api/quark/prepare'), prepares + 1);
    });
    await withCloudFixture(async open => {
      const { page: p } = await open({ hash: '#settings' });
      await openSettingsSection(p, '夸克网盘');
      const automatic = p.getByLabel('自动转存当前影片或剧集', { exact: true });
      await automatic.check(); await p.getByRole('button', { name: '保存夸克设置', exact: true }).click();
      await until(() => quarkSettings.autoSave === true, '保存启用自动转存');
      await automatic.uncheck(); await p.getByRole('button', { name: '保存夸克设置', exact: true }).click();
      await until(() => quarkSettings.autoSave === false, '保存关闭自动转存');
      const prepares = quarkCount('/api/quark/prepare'); await p.evaluate(hash => { location.hash = hash; }, cloudPath);
      await p.getByLabel('夸克视频文件', { exact: true }).locator('option[value="file-1"]').waitFor({ state: 'attached' });
      assert.equal(quarkCount('/api/quark/prepare'), prepares, '关闭设置后即使唯一匹配也不自动转存');
    });
    console.log('PASS 影院自动转存当前唯一匹配文件、手动选文件触发、歧义等待、更多搜索不批量转存及开关保存回读');
  }

  async function assertVideoFrames(video, label) {
    const first = await video.evaluate(video => ({ width: video.videoWidth, height: video.videoHeight, frames: video.getVideoPlaybackQuality().totalVideoFrames, time: video.currentTime }));
    assert.ok(first.width > 0 && first.height > 0 && first.frames > 0, `${label}必须有实际视频画面`);
    await until(() => video.evaluate(video => ({ frames: video.getVideoPlaybackQuality().totalVideoFrames, time: video.currentTime })).then(next => next.frames > first.frames && next.time > first.time), `${label}视频帧与时间递增`);
  }

  async function verifyLibraryInteractions() {
    const before = app.store.config();
    const movie = { key: 'library-first', title: '我，许可', year: '2026', source: 'first', type: 'movie', id: 'library-first' };
    const other = { ...movie, key: 'library-next', title: '回到夏天', year: '2024', id: 'library-next' };
    const url = 'https://fixtures.example/library-direct.mp4';
    const link = { key: 'link:' + url, url, title: 'fixtures.example', position: 7, duration: 30, mode: 'direct' };
    const saved = ['favorites', 'history'].map(kind => [kind, app.store.list(kind)]);
    const errorsAtStart = errors.length;
    let mobile, desktop, tv;
    try {
      app.store.setConfig({ ...before, showAdult: false, sources: [{ id: 'first', name: '第一源', api: 'https://api.example.com/first', enabled: true }] });
      for (const [kind] of saved) {
        app.store.remove(kind, null);
        for (const row of [movie, other, { ...movie, category: 'adult', key: 'hidden', title: '隐藏影片' }]) app.store.save(kind, row);
      }
      app.store.save('history', link);
      desktop = await context({ width: 1280, height: 800 }, true, false, '#history');
      const p = desktop.page;
      const delayed = async (endpoint, trigger, next) => {
        const request = p.waitForRequest(r => r.method() === 'DELETE' && r.url().startsWith(base + endpoint));
        let resume;
        const gate = new Promise(resolve => { resume = resolve; });
        const handler = async route => {
          const response = await route.fetch();
          await gate;
          await route.fulfill({ response });
        };
        await p.route(base + endpoint + '*', handler);
        try {
          await trigger(); await request; await next();
          const settled = p.waitForEvent('requestfinished', r => r.method() === 'DELETE' && r.url().startsWith(base + endpoint));
          resume(); await settled;
          await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        } finally { resume(); await p.unroute(base + endpoint + '*', handler); }
      };
      p.once('dialog', dialog => dialog.accept());
      await delayed('/api/history', () => p.getByRole('button', { name: '清空观看记录' }).click(), async () => {
        await p.locator('nav a[href="#favorites"]').click();
        await p.getByRole('button', { name: '播放 我，许可' }).waitFor();
      });
      assert.equal(await p.getByRole('button', { name: '播放 我，许可' }).isVisible(), true, '清空历史后迟到的响应不能覆盖收藏页');
      let video;
      await delayed('/api/favorites', () => p.getByRole('button', { name: '移除 回到夏天' }).click(), async () => {
        await p.evaluate(url => { location.hash = '#link?url=' + encodeURIComponent(url); }, url);
        video = await p.locator('video').elementHandle();
      });
      assert.ok(await video.evaluate(v => v.isConnected), '取消收藏后迟到的响应不能卸载新播放器');
      await desktop.value.close(); desktop = null;
      app.store.save('history', link); app.store.save('history', movie); app.store.save('favorites', other);
      mobile = await context({ width: 390, height: 844 }, true, false, '#link?url=' + encodeURIComponent(url) + '&resume=1', '', true);
      const m = mobile.page, player = m.locator('video'), controls = m.locator('#full-film-controls');
      await until(() => player.evaluate(v => v.readyState >= 2 && !v.paused && v.currentTime >= 6.9).catch(() => false), '刷新链接续播页仍从服务器历史恢复');
      await player.evaluate(v => { v.loop = true; });
      await controls.waitFor({ state: 'hidden' });
      const behindPlay = await player.evaluate(v => {
        const button = document.querySelector('#full-film-controls .player-toolbar button').getBoundingClientRect();
        const frame = v.getBoundingClientRect();
        return { x: button.left + button.width / 2 - frame.left, y: button.top + button.height / 2 - frame.top };
      });
      await player.tap({ position: behindPlay });
      await controls.waitFor({ state: 'visible' });
      assert.equal(await player.evaluate(v => v.paused), false, '首次轻触只唤醒控件');
      await controls.tap({ position: { x: 2, y: 2 } });
      assert.equal(await player.evaluate(v => v.paused), false, '控制区空白不切换播放');
      await player.tap({ position: { x: 30, y: 30 } });
      assert.equal(await player.evaluate(v => v.paused), true, '控件可见时轻触画面可以暂停');
      await m.locator('nav a[href="#history"]').click();
      const filter = m.getByRole('searchbox', { name: '筛选观看记录' });
      await filter.waitFor();
      const reads = apiReads.filter(r => r.contextId === mobile.contextId).length;
      await filter.fill('我许可 ２０２６');
      assert.equal(await m.locator('.media-card:visible').count(), 1);
      assert.equal(await m.locator('.link-history-item:visible').count(), 0);
      assert.equal(await m.getByRole('button', { name: '清空观看记录' }).isVisible(), false, '筛选时不显示清空全部记录按钮');
      await filter.fill('FIXTURES');
      assert.equal(await m.locator('.media-card:visible').count(), 0);
      assert.equal(await m.locator('.link-history-item:visible').count(), 1);
      await filter.fill('隐藏影片');
      await m.getByText('没有匹配的记录').waitFor();
      assert.ok(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await m.getByRole('button', { name: '重置筛选' }).tap();
      assert.equal(await m.locator('.media-card:visible').count(), 1);
      assert.equal(apiReads.filter(r => r.contextId === mobile.contextId).length, reads, '本地筛选不重新请求服务器');
      tv = await context({ width: 1280, height: 720 }, true, false, '#favorites', 'VIPVideoWebTV/1.1');
      const t = tv.page, tvFilter = t.getByRole('searchbox', { name: '筛选我的收藏' });
      await tvFilter.fill('第一源');
      await t.keyboard.press('ArrowDown');
      assert.ok(await t.locator('.poster-link:focus').count(), '遥控从筛选框可进入海报');
      const remove = t.getByRole('button', { name: '移除 我，许可' });
      assert.ok((await remove.boundingBox()).height >= 48);
      await t.keyboard.press('ArrowRight'); assert.ok(await t.locator('.poster-link:focus').count(), '横向浏览不误入移除键');
      if (await t.locator('.poster-link:focus').getAttribute('aria-label') !== '播放 我，许可') await t.keyboard.press('ArrowLeft');
      await t.keyboard.press('ArrowUp');
      assert.ok(await remove.evaluate(el => el === document.activeElement));
      await t.keyboard.press('Enter');
      await remove.waitFor({ state: 'detached' });
      assert.equal(await tvFilter.inputValue(), '第一源');
      assert.equal(await t.locator('.poster-link:focus').getAttribute('aria-label'), '播放 回到夏天');
      assert.deepEqual(errors.slice(errorsAtStart), []);
      console.log('PASS 收藏与历史本地筛选、延迟删除隔离、遥控焦点、链接续播和触屏唤醒');
    } finally {
      for (const isolated of [desktop, mobile, tv]) await isolated?.value.close();
      app.store.setConfig(before);
      for (const [kind, rows] of saved) {
        app.store.remove(kind, null);
        for (const row of rows.reverse()) app.store.save(kind, row);
      }
    }
  }

  async function verifyNativeFullscreenControls() {
    const before = app.store.config(), savedPreference = preferences.get(controlsFilm.key);
    let isolated;
    try {
      app.store.setConfig({ ...before, sources: ['first', 'second'].map((id, index) => ({ id, name: ['第一源', '第二源'][index], api: `https://api.example.com/${id}`, enabled: true })) });
      preferences.set(controlsFilm.key, { introSeconds: 0, outroSeconds: 0, autoNext: false, speed: 1, danmakuEnabled: false });
      app.store.remove('history', controlsFilm.key);
      isolated = await context({ width: 1280, height: 800 }); const p = isolated.page;
      await p.route(/^https:\/\/fixtures\.example\/controls-.*\.mp4\?/, route => route.fulfill({ status: 200, contentType: 'video/mp4', body: videoMedia, headers: { 'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes' } }));
      await p.evaluate(() => { location.hash = '#detail?source=first&id=controls'; });
      const video = p.locator('video'), frame = p.locator('.player-frame'), controls = p.locator('#full-film-controls');
      await until(() => video.evaluate(v => v.readyState >= 2 && v.videoWidth > 0 && !v.paused).catch(() => false), '全屏统一控件真实视频');
      await assertVideoFrames(video, '全屏统一控件样例');
      assert.equal(await video.evaluate(v => v.controls), false, '普通直放与兼容播放使用同一套控件');
      assert.equal(await controls.isVisible(), true);
      await video.evaluate(v => {
        v.loop = true;
        window.nativeControlsProbe = { mutations: 0, trustedTimeUpdates: 0 };
        const observer = new MutationObserver(records => { window.nativeControlsProbe.mutations += records.length; });
        observer.observe(v, { attributes: true, attributeFilter: ['controls'] });
        v.addEventListener('timeupdate', event => { if (event.isTrusted) window.nativeControlsProbe.trustedTimeUpdates++; });
        window.nativeControlsObserver = observer;
      });
      await p.getByRole('button', { name: '全屏', exact: true }).click();
      await until(() => frame.evaluate(el => document.fullscreenElement === el), '普通直放与控件共同进入全屏');
      await frame.evaluate(el => {
        window.controlBoundary = { enter: 0, leave: 0 };
        for (const [event, key] of [['pointerenter', 'enter'], ['pointerleave', 'leave']]) el.addEventListener(event, e => { if (e.isTrusted) window.controlBoundary[key]++; });
      });
      const waitPanel = (visible, label) => until(async () => await controls.isVisible() === visible, label, 8000);
      await p.mouse.move(640, 300); await waitPanel(true, '鼠标操作显示统一全屏控制条');
      await p.screenshot({ path: join(output, 'direct-fullscreen-controls-visible.png') });
      await waitPanel(false, '持续真实timeupdate时全屏控制条闲置隐藏');
      await p.screenshot({ path: join(output, 'direct-fullscreen-controls-idle.png') });
      await p.mouse.move(690, 320); await waitPanel(true, '鼠标移动唤醒全屏控制条');
      const pauseButton = p.getByRole('button', { name: '暂停', exact: true });
      await pauseButton.hover();
      const pauseBox = await pauseButton.boundingBox();
      await p.waitForTimeout(3500); assert.equal(await controls.isHidden(), true, '全屏直放停在按钮上也应隐藏');
      await p.mouse.move(Math.floor(pauseBox.x + pauseBox.width / 2) + 1, Math.floor(pauseBox.y + pauseBox.height / 2));
      await waitPanel(true, '停在按钮上隐藏后轻移一像素立即唤醒');
      await p.mouse.move(690, 320); await waitPanel(false, '移出控件回到画面后重新按闲置时间隐藏');
      await p.mouse.move(700, 330); await waitPanel(true, '再次唤醒');
      await p.mouse.move(-10, -10); await waitPanel(false, '真实鼠标移出全屏视口后隐藏播放中控件');
      await p.mouse.move(640, 300); await waitPanel(true, '重新进入全屏视口立即显示');
      const boundary = await p.evaluate(() => window.controlBoundary);
      assert.ok(boundary.enter >= 1 && boundary.leave >= 1, `必须收到真实鼠标进出事件 ${JSON.stringify(boundary)}`);
      await p.evaluate(() => window.dispatchEvent(new Event('blur'))); await waitPanel(false, '窗口失焦隐藏播放中的控件');
      await p.mouse.move(650, 310); await waitPanel(true, '失焦后鼠标活动重新唤醒控件');
      const fullscreenSurface = frame.locator('.player-surface');
      await fullscreenSurface.click(); await until(() => video.evaluate(v => v.paused), '单击画面暂停');
      assert.ok(await video.evaluate(v => v === document.activeElement), '全屏画面接管鼠标后仍可用键盘控制视频');
      assert.equal(await p.getByRole('button', { name: '播放', exact: true }).isEnabled(), true, '画面暂停后播放按钮不能变灰');
      await p.waitForTimeout(3500); assert.equal(await controls.isHidden(), true, '全屏暂停时鼠标静止也隐藏控件');
      await p.mouse.move(645, 300); await waitPanel(true, '暂停时移动鼠标也立即显示控件');
      await p.mouse.move(640, 300); await fullscreenSurface.click(); await until(() => video.evaluate(v => !v.paused), '再次单击画面继续播放');
      await p.getByRole('button', { name: '暂停', exact: true }).click();
      assert.equal(await video.evaluate(v => v.paused), true, '按钮点击只暂停一次，不能冒泡触发继续播放');
      assert.equal(await p.getByRole('button', { name: '播放', exact: true }).isEnabled(), true);
      for (const label of ['快退 10 秒', '快进 10 秒', '播放速度', '音量']) assert.equal(await p.getByLabel(label, { exact: true }).evaluate(el => document.fullscreenElement.contains(el)), true, `${label}在全屏内可操作`);
      await video.evaluate(v => { v.currentTime = 5; }); await until(() => video.evaluate(v => !v.seeking && Math.abs(v.currentTime - 5) < .1), '快进测试起点');
      await p.getByLabel('快进 10 秒', { exact: true }).click(); await until(() => video.evaluate(v => !v.seeking && Math.abs(v.currentTime - 15) < .1), '全屏快进十秒');
      await p.getByLabel('快退 10 秒', { exact: true }).click(); await until(() => video.evaluate(v => !v.seeking && Math.abs(v.currentTime - 5) < .1), '全屏快退十秒');
      await p.getByLabel('播放速度', { exact: true }).selectOption('1.5'); assert.equal(await video.evaluate(v => v.playbackRate), 1.5);
      await p.getByRole('button', { name: '静音', exact: true }).click();
      const volume = p.getByLabel('音量', { exact: true }), volumeBox = await volume.boundingBox();
      await p.mouse.click(volumeBox.x + volumeBox.width / 2, volumeBox.y + volumeBox.height / 2);
      assert.equal(await video.evaluate(v => v.paused), true, '菜单、音量和静音操作不能误触画面继续播放');
      await p.getByLabel('播放速度', { exact: true }).selectOption('1');
      await p.getByRole('button', { name: '播放', exact: true }).click(); await until(() => video.evaluate(v => !v.paused), '按钮恢复播放且不被画面监听再次暂停');
      await video.focus(); await p.keyboard.press('Space'); await until(() => video.evaluate(v => v.paused), '统一控件仍支持键盘暂停');
      await p.keyboard.press('Space'); await until(() => video.evaluate(v => !v.paused), '统一控件仍支持键盘继续');
      const probe = await p.evaluate(() => window.nativeControlsProbe);
      assert.ok(probe.trustedTimeUpdates >= 8, `必须收到多次真实timeupdate，实际${probe.trustedTimeUpdates}`);
      assert.equal(probe.mutations, 0, '普通直放的媒体事件不反复切换原生controls');
      assert.equal(await video.evaluate(v => v.controls), false, '始终只显示统一控件');
      await p.evaluate(() => { window.nativeControlsObserver.disconnect(); return document.exitFullscreen(); });
      await until(() => p.evaluate(() => !document.fullscreenElement), '统一全屏退出');
      console.log('PASS 直放统一全屏控件：真实鼠标进出/悬停/闲置、画面单击暂停继续、暂停按钮可用、控件不误触、全屏倍速/快进快退/音量、键盘与真实timeupdate');
    } finally {
      await isolated?.value.close(); app.store.setConfig(before);
      if (savedPreference === undefined) preferences.delete(controlsFilm.key); else preferences.set(controlsFilm.key, savedPreference);
    }
  }

  async function verifyInteractionResume({ fullscreenControlsOnly = false } = {}) {
    const remux = spawnSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '1', '-i', fileURLToPath(new URL('./assets/player-h264-aac.mp4', import.meta.url)), '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-f', 'mpegts', 'pipe:1'], { windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
    assert.equal(remux.error, undefined, `生成真实HLS样片失败：${remux.error?.message}`);
    assert.equal(remux.status, 0, `生成真实HLS样片失败：${remux.stderr?.toString()}`);
    const manifest = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:30\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:30,\nsegment.ts\n#EXT-X-ENDLIST\n';
    const installRealHls = async p => {
      await p.route(/\/api\/(?:transcode\/fixture-\d+|quark\/media\/[^/]+)\/(?:index\.m3u8|segment\.ts)(?:\?.*)?$/, route => route.fulfill({ contentType: new URL(route.request().url()).pathname.endsWith('.ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl', body: new URL(route.request().url()).pathname.endsWith('.ts') ? remux.stdout : manifest }));
      await p.addScriptTag({ url: `${base}/vendor/hls.min.js` });
      await p.evaluate(() => {
        const RealHls = window.Hls;
        if (!RealHls.isSupported()) throw new Error('交互恢复回归需要真实Hls.js/MSE支持');
        window.interactionHls = []; window.interactionLatePauses = 0; window.interactionLoadedDataPauses = 0;
        const nativePlay = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function (...args) {
          if (!window.interactionLoadedDataPauseArmed) return nativePlay.apply(this, args);
          window.interactionLoadedDataPauseArmed = false;
          return new Promise((resolve, reject) => {
            this.addEventListener('loadeddata', () => {
              window.interactionLoadedDataWasPaused = this.paused;
              window.interactionLoadedDataPauses++;
              this.dispatchEvent(new Event('pause'));
              window.interactionReleasePlay = () => nativePlay.apply(this, args).then(resolve, reject);
            }, { once: true });
          });
        };
        window.Hls = class extends RealHls {
          constructor(...args) {
            super(...args); this.startLoads = 0; window.interactionHls.push(this);
            this.on(RealHls.Events.MANIFEST_PARSED, () => {
              // 模拟旧媒体的 pause 到新清单到达才交付，不能覆盖用户刚刚点击的播放意图。
              if (window.interactionLatePauseArmed) { window.interactionLatePauseArmed = false; window.interactionLatePauses++; this.media.dispatchEvent(new Event('pause')); }
            });
          }
          startLoad(...args) { this.startLoads++; return super.startLoad(...args); }
        };
      });
    };
    const startCloudHls = async p => {
      await prepareCloudFile(p); await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).click();
      const video = p.locator('video');
      await until(() => video.evaluate(v => v.readyState >= 2 && v.videoWidth > 0 && !v.paused).catch(() => false), '真实MSE媒体起播');
      await assertVideoFrames(video, '真实MSE媒体');
      assert.match(await video.evaluate(v => v.currentSrc), /^blob:/, '必须实际使用MSE，不能由MP4替身通过');
      return video;
    };
    await withCloudFixture(async open => {
      quarkMode = 'requires'; transcodeMode = 'enabled'; transcodeDuration = 1200;
      const viewport = fullscreenControlsOnly ? { width: 1706, height: 898 } : { width: 1280, height: 800 };
      const { page: p } = await open({ viewport });
      if (fullscreenControlsOnly) {
        const cdp = await p.context().newCDPSession(p);
        await cdp.send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1.5, mobile: false });
        assert.equal(await p.evaluate(() => devicePixelRatio), 1.5);
      }
      await installRealHls(p);
      // Model a video-specific mouse handler installed before the player. Real
      // pointer input should still reach the fullscreen player's own surface.
      await p.evaluate(() => {
        const consume = event => {
          if (window.consumeVideoMotion && event.target instanceof HTMLVideoElement) event.stopImmediatePropagation();
        };
        for (const name of ['pointermove', 'mousemove', 'pointerenter', 'mouseenter', 'pointerover', 'mouseover']) {
          window.addEventListener(name, consume, true);
        }
      });
      const video = await startCloudHls(p), frame = p.locator('.player-frame');
      await frame.evaluate(el => { el.requestFullscreen = () => Promise.reject(new TypeError('Permissions check failed')); });
      await p.getByRole('button', { name: '全屏', exact: true }).click();
      await p.getByText('浏览器未进入全屏。请确认播放窗口已激活，再点击“全屏”。', { exact: true }).waitFor();
      assert.equal(await frame.evaluate(el => document.fullscreenElement === el), false);
      await frame.evaluate(el => { delete el.requestFullscreen; });
      await p.getByRole('button', { name: '全屏', exact: true }).click();
      await until(() => frame.evaluate(el => document.fullscreenElement === el), '真实兼容视频进入全屏');
      const controls = p.locator('#full-film-controls');
      await p.mouse.move(640, 400); await until(() => controls.isHidden(), '真实播放闲置隐藏控件');
      await p.evaluate(() => { window.consumeVideoMotion = true; });
      await p.mouse.move(641, 400);
      const hitPlayButton = () => controls.evaluate(el => {
        const play = el.querySelector('.player-toolbar button');
        const rect = play.getBoundingClientRect();
        const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return getComputedStyle(el).visibility === 'visible' && getComputedStyle(el).opacity === '1' && play.contains(target);
      });
      assert.ok(await hitPlayButton(), '视频层收不到移动事件时，全屏画面轻移一像素也能显示并点到播放按钮');
      await p.evaluate(() => { window.consumeVideoMotion = false; });
      await frame.dispatchEvent('pointerleave', { pointerType: 'mouse', clientX: 641, clientY: 400 });
      await frame.dispatchEvent('mouseleave', { clientX: 641, clientY: 400 });
      assert.ok(await hitPlayButton(), '全屏移动后迟到的离开事件不能立刻隐藏控件');
      await until(() => controls.isHidden(), '离开事件不阻止静止三秒后隐藏');
      const revealed = await frame.evaluate(el => {
        el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 640, clientY: 400 }));
        return { opacity: getComputedStyle(document.querySelector('#full-film-controls')).opacity, hidden: el.classList.contains('player-controls-idle') };
      });
      assert.deepEqual(revealed, { opacity: '1', hidden: false }, '单次鼠标活动在同一事件结束时完整显示，不能等待180ms淡入');
      for (const target of ['frame', 'window']) {
        const opacity = await frame.evaluate((el, target) => {
          el.classList.add('player-controls-idle');
          (target === 'window' ? window : el).dispatchEvent(new FocusEvent('focus'));
          return getComputedStyle(document.querySelector('#full-film-controls')).opacity;
        }, target);
        assert.equal(opacity, '1', `${target}重新获得焦点立即显示控件`);
      }
      await frame.evaluate(el => {
        window.interactionBoundary = { enter: 0, leave: 0 };
        for (const [event, key] of [['pointerenter', 'enter'], ['pointerleave', 'leave']]) el.addEventListener(event, e => { if (e.isTrusted) window.interactionBoundary[key]++; });
      });
      await p.mouse.move(-10, -10); await until(() => controls.isHidden(), '真实兼容视频鼠标移出视口后按闲置时间隐藏控件');
      const outside = await video.evaluate(v => {
        v.dispatchEvent(new Event('canplay')); v.dispatchEvent(new Event('playing'));
        return { idle: document.querySelector('.player-frame').classList.contains('player-controls-idle'), opacity: getComputedStyle(document.querySelector('#full-film-controls')).opacity };
      });
      assert.deepEqual(outside, { idle: true, opacity: '0' }, '鼠标移出后的迟到canplay/playing不能重新显示控件');
      await p.mouse.move(640, 400);
      assert.deepEqual(await controls.evaluate(el => ({ visible: !el.closest('.player-frame').classList.contains('player-controls-idle'), opacity: getComputedStyle(el).opacity })), { visible: true, opacity: '1' }, '重新进入视口立即显示兼容控件');
      assert.ok(await p.evaluate(() => window.interactionBoundary.enter > 0 && window.interactionBoundary.leave > 0), '必须收到真实边界进出事件');
      const feedback = p.locator('.player-action-feedback');
      const checkFeedback = async (action, label) => {
        assert.deepEqual(await feedback.evaluate(el => ({ hidden: el.hidden, action: el.dataset.action, label: el.getAttribute('aria-label'), pointerEvents: getComputedStyle(el).pointerEvents })), { hidden: false, action, label, pointerEvents: 'none' }, '画面操作立即显示不截获点击的图标');
      };
      await p.clock.install();
      await p.mouse.move(641, 400); await p.clock.fastForward(3001);
      assert.equal(await controls.isHidden(), true, '真实全屏兼容播放闲置时隐藏控制条');
      await frame.dispatchEvent('mousemove', { clientX: viewport.width - 1, clientY: viewport.height });
      assert.ok(await hitPlayButton(), '全屏底边坐标经缩放取整仍能唤醒控件');
      await p.clock.fastForward(3001);
      await p.mouse.move(641, 400);
      await p.clock.fastForward(3001);
      await video.dispatchEvent('pointerenter', { bubbles: false, pointerType: 'mouse', clientX: 641, clientY: 400 });
      assert.equal(await controls.isHidden(), true, '全屏内部元素的命中目标变化不能唤醒控制条');
      await video.dispatchEvent('pointerenter', { bubbles: false, pointerType: 'mouse', clientX: 645, clientY: 405 });
      assert.equal(await controls.isVisible(), true, '鼠标从新位置移入全屏视频时立即显示控制条');
      await p.clock.fastForward(3001);
      for (const [target, type] of [['window', 'mousemove'], ['document', 'pointermove']]) {
        assert.equal(await controls.isHidden(), true, '全屏控制条恢复闲置隐藏');
        await p.evaluate(({ target, type }) => {
          const Mouse = type === 'pointermove' ? PointerEvent : MouseEvent;
          (target === 'window' ? window : document).dispatchEvent(new Mouse(type, { clientX: 651, clientY: 401 }));
        }, { target, type });
        assert.equal(await controls.isVisible(), true, `全屏期间 ${target} 收到 ${type} 时唤醒控制条`);
        await p.clock.fastForward(3001);
      }
      await video.dispatchEvent('waiting'); assert.equal(await controls.isHidden(), true, '首帧后的缓冲不能唤醒隐藏的全屏控制条');
      const bottom = await controls.evaluate(el => { const { left, width, bottom } = el.getBoundingClientRect(); return { x: left + width / 2, y: bottom - 4 }; });
      await p.mouse.move(bottom.x, bottom.y); assert.equal(await controls.isVisible(), true, '直接移入隐藏控制条的位置会显示控制条');
      await p.clock.fastForward(2000); assert.equal(await controls.isVisible(), true, '静止不足三秒保持显示');
      await p.mouse.move(bottom.x + 1, bottom.y);
      await p.clock.fastForward(1500); assert.equal(await controls.isVisible(), true, '控制条内的移动也重新计算静止时间');
      await p.clock.fastForward(1600); assert.equal(await controls.isHidden(), true, '在控制条内静止三秒后自动隐藏');
      await video.dispatchEvent('pointerenter', { pointerType: 'mouse', clientX: bottom.x + 1, clientY: bottom.y });
      assert.equal(await controls.isHidden(), true, '控制条隐藏后露出的视频不能立即唤醒控制条');
      await p.mouse.move(bottom.x + 2, bottom.y);
      assert.equal(await controls.isVisible(), true, '底部轻移一像素立即重新唤醒');
      const volume = await controls.getByLabel('音量', { exact: true }).boundingBox();
      await p.mouse.move(volume.x + volume.width / 2, volume.y + volume.height / 2);
      await p.mouse.down();
      await p.clock.fastForward(3500);
      assert.equal(await controls.isVisible(), true, '拖动全屏音量时保持显示');
      await p.mouse.up();
      await p.clock.fastForward(3100);
      assert.equal(await controls.isHidden(), true, '松开滑块后停在原地也会隐藏');
      await p.mouse.move(644, 401);
      await controls.getByLabel('播放速度').dispatchEvent('pointerdown', { pointerType: 'mouse', pointerId: 12 });
      await p.clock.fastForward(3100);
      assert.equal(await controls.isHidden(), true, '原生下拉框未向页面发出 pointerup 也能恢复闲置隐藏');
      await p.mouse.move(640, 400); await p.clock.fastForward(3001);
      assert.equal(await controls.isHidden(), true, '离开控制条后即使缓冲也按闲置时间隐藏');
      await video.dispatchEvent('canplay'); await video.dispatchEvent('playing');
      assert.equal(await controls.isHidden(), true, '缓冲恢复时保持全屏控制条的鼠标显隐状态');
      await p.mouse.move(645, 400);
      await openPlaybackSubtitles(p);
      await p.mouse.move(640, 400); await p.clock.fastForward(3001);
      assert.equal(await p.locator('#player-subtitle-menu').isVisible(), true, '全屏字幕面板打开时控制条不会自动隐藏');
      await p.getByRole('button', { name: '关闭字幕面板' }).click();
      await p.clock.fastForward(3001);
      assert.equal(await controls.isHidden(), true, '从字幕面板关闭后，鼠标已离开缩小的控制条，恢复自动隐藏');
      if (fullscreenControlsOnly) return;
      await p.mouse.move(645, 400);
      const controlBox = await controls.boundingBox();
      const points = [{ x: 640, y: 400, label: '长暂停后的中心画面' }, { x: 640, y: 5, label: '慢停止和慢启动后的上方黑边' }, { x: 640, y: controlBox.y + 8, label: '控件渐变padding空白' }, { x: 640, y: 400, label: '新清单迟到pause后的中心画面' }, { x: 640, y: 400, label: '新loadeddata迟到pause后的中心画面' }];
      assert.equal(await p.evaluate(point => Boolean(document.elementFromPoint(point.x, point.y)?.closest('button,input,select,label')), points[2]), false, '渐变空白坐标不命中交互控件');
      for (const [cycle, point] of points.entries()) {
        const starts = transcodeStarts.length, stops = transcodeStops.length, instances = await p.evaluate(() => window.interactionHls.length);
        if (cycle === 1) holdTranscodeStop = holdTranscode = true;
        const stoppedResponse = cycle === 0 ? p.waitForResponse(response => new URL(response.url()).pathname === '/api/transcode/stop' && response.status() === 200) : null;
        await p.mouse.click(point.x, point.y); await checkFeedback('pause', '暂停播放');
        await until(async () => await video.evaluate(v => v.paused) && transcodeStops.length === stops + 1, '单击全屏画面暂停并释放兼容任务');
        if (cycle === 0) {
          await (await stoppedResponse).finished(); await p.waitForTimeout(100);
          await p.clock.fastForward(120001);
          assert.equal(transcodeStarts.length, starts, '长暂停不能自动新建兼容任务');
          assert.equal(transcodeStops.length, stops + 1, '长暂停不能重复停止任务');
          assert.equal(await feedback.evaluate(el => el.hidden), true, '暂停反馈图标自动消退');
        }
        if (cycle === 1) await until(() => typeof releaseTranscodeStop === 'function', '真实MSE停止请求暂时未返回');
        if (cycle === 3) await p.evaluate(() => { window.interactionLatePauseArmed = true; });
        if (cycle === 4) await p.evaluate(() => { window.interactionLoadedDataPauseArmed = true; });
        await p.mouse.click(point.x, point.y); await checkFeedback('play', '继续播放');
        if (cycle === 1) {
          await p.clock.fastForward(1000); assert.equal(transcodeStarts.length, starts, '恢复先等待旧停止确认，不能并行创建任务');
          holdTranscodeStop = false; releaseTranscodeStop(); releaseTranscodeStop = null;
          await until(() => typeof releaseTranscode === 'function', '真实MSE新兼容任务启动暂时未返回');
          await p.clock.fastForward(1000); assert.equal(transcodeStarts.length, starts + 1, '慢启动期间同一次播放意图只发一个请求');
          holdTranscode = false; releaseTranscode(); releaseTranscode = null;
        }
        if (cycle === 4) {
          await until(() => p.evaluate(() => window.interactionLoadedDataPauses === 1), '新媒体真实loadeddata后交付旧pause');
          assert.equal(await p.evaluate(() => window.interactionLoadedDataWasPaused), true, '迟到pause必须在新媒体首次play前交付');
          await p.waitForTimeout(100); assert.equal(transcodeStops.length, stops + 1, '迟到pause不能停止用户正在恢复的新任务');
          await p.evaluate(() => { window.interactionReleasePlay(); delete window.interactionReleasePlay; });
        }
        await until(async () => transcodeStarts.length === starts + 1 && await p.evaluate(count => window.interactionHls.length === count + 1, instances) && await video.evaluate(v => v.readyState >= 2 && !v.paused && v.videoWidth > 0), `${point.label}固定坐标再次单击真正恢复兼容视频`);
        await assertVideoFrames(video, `${point.label}全屏单击恢复`);
        assert.equal(await frame.evaluate(el => document.fullscreenElement === el), true, '恢复保留全屏');
        assert.equal(transcodeStarts.length, starts + 1, '一次恢复只创建一个兼容任务');
        assert.equal(transcodeStops.length, stops + 1, '恢复后不应被旧暂停再次停止');
        await p.clock.fastForward(801); assert.equal(await feedback.evaluate(el => el.hidden), true, '播放反馈图标自动消退');
      }
      assert.equal(await p.evaluate(() => window.interactionLatePauses), 1, '必须覆盖新清单前的迟到pause');
      assert.equal(await p.evaluate(() => window.interactionLoadedDataPauses), 1, '必须覆盖新loadeddata后的迟到pause');
      await p.mouse.move(-10, -10); await until(() => controls.isHidden(), '键盘接管前鼠标已离开播放器'); await video.focus();
      const keyboardStarts = transcodeStarts.length, keyboardStops = transcodeStops.length;
      await p.keyboard.press('Space'); await until(async () => await video.evaluate(v => v.paused) && transcodeStops.length === keyboardStops + 1, '鼠标在外部时空格暂停兼容视频');
      await p.keyboard.press('Space');
      await until(async () => transcodeStarts.length === keyboardStarts + 1 && await video.evaluate(v => v.readyState >= 2 && !v.paused), '鼠标在外部时空格恢复兼容视频');
      await assertVideoFrames(video, '键盘恢复后真实MSE帧');
      assert.equal(await controls.isVisible(), true, '键盘恢复后的playing不能立即隐藏控件');
      await p.clock.fastForward(1500); assert.equal(await controls.isVisible(), true, '键盘唤醒保留正常闲置等待时间');
      await p.clock.fastForward(1600); assert.equal(await controls.isHidden(), true, '焦点在画面时键盘唤醒也在正常闲置后隐藏');
      await p.evaluate(() => document.exitFullscreen());
    });
    if (fullscreenControlsOnly) return;
    for (const fault of ['playlist', 'stall']) await withCloudFixture(async open => {
      quarkMode = 'requires'; transcodeMode = 'enabled'; transcodeDuration = 1200;
      transcodeAcceleration = 'vaapi'; quarkAssetPosition = 281;
      const { page: p } = await open(); await installRealHls(p);
      const video = await startCloudHls(p), frame = p.locator('.player-frame');
      await p.getByRole('button', { name: '全屏', exact: true }).click();
      await until(() => frame.evaluate(el => document.fullscreenElement === el), '4K 恢复测试进入全屏');
      const playing = () => video.evaluate(v => v.readyState >= 2 && !v.paused && v.currentTime > 0.4);
      const quality = p.getByLabel('播放画质', { exact: true });
      const initial = transcodeStarts.length;
      await quality.selectOption('transcode-2160');
      await until(async () => transcodeStarts.length === initial + 1 && await playing(), '4K 档已出画');
      const interrupt = () => p.evaluate(() => {
        const instance = window.interactionHls.at(-1);
        instance.stopLoad();
        instance.trigger(window.Hls.Events.ERROR, { fatal: true, type: 'networkError', details: 'levelLoadError', response: { code: 404 } });
      });
      if (fault === 'stall') await p.clock.install();
      const position = transcodeStarts.at(-1).position + await video.evaluate(v => v.currentTime);
      assert.ok(position >= 281, '故障发生在续播后的非零进度');
      if (fault === 'playlist') await interrupt();
      else {
        await video.evaluate(v => {
          Object.defineProperty(v, 'currentTime', { configurable: true, value: v.currentTime });
          v.dispatchEvent(new Event('waiting'));
        });
        await p.clock.fastForward(29000);
        assert.equal(transcodeStarts.length, initial + 1, '未到阈值不抢先重试');
        await p.clock.fastForward(1100);
        await video.evaluate(v => { delete v.currentTime; });
      }
      await until(async () => transcodeStarts.length === initial + 2 && await playing(), '丢失播放清单后重新取得兼容任务');
      assert.equal(transcodeStarts.at(-1).quality, 2160);
      assert.equal(transcodeStarts.at(-1).quarkAsset, transcodeStarts.at(-2).quarkAsset);
      assert.ok(Math.abs(transcodeStarts.at(-1).position - position) < 0.4, '恢复使用绝对进度');
      await assertVideoFrames(video, '清单失效后继续解码');
      await interrupt();
      await frame.getByText('兼容播放中断，点击播放重试', { exact: true }).waitFor();
      assert.equal(await frame.evaluate(el => document.fullscreenElement === el), true);
      assert.equal(await video.evaluate(v => v.paused), true);
      assert.equal(transcodeStarts.length, initial + 2, '连续中断只自动恢复一次');
      await frame.getByRole('button', { name: '播放', exact: true }).click();
      await until(async () => transcodeStarts.length === initial + 3 && await playing(), '全屏内可手动续播');
    });
    await withCloudFixture(async open => {
      quarkMode = 'hls'; const { page: p } = await open(); await installRealHls(p);
      const video = await startCloudHls(p);
      await video.click({ position: { x: 160, y: 120 } }); await until(() => video.evaluate(v => v.paused), '官方HLS先明确暂停');
      const plays = quarkCount('/api/quark/playback'), jobs = transcodeStarts.length;
      await p.evaluate(() => {
        const instance = window.interactionHls.at(-1); instance.stopLoad();
        window.interactionFailedHls = instance; window.interactionFailedLoads = instance.startLoads;
        instance.trigger(window.Hls.Events.ERROR, { fatal: true, type: 'networkError', details: 'fragLoadError', response: { code: 503 } });
      });
      await p.locator('.player-note').getByText(/夸克播放中断/).waitFor();
      assert.equal(quarkCount('/api/quark/playback'), plays, '暂停期间致命错误不能自行刷新');
      assert.equal(transcodeStarts.length, jobs, '暂停期间致命错误不能自行转码');
      await video.click({ position: { x: 160, y: 120 } });
      await until(() => p.evaluate(() => window.interactionHls.at(-1) !== window.interactionFailedHls || window.interactionFailedHls.startLoads > window.interactionFailedLoads), '明确继续必须恢复被致命错误停止的HLS加载');
      await until(() => video.evaluate(v => v.readyState >= 2 && !v.paused && v.videoWidth > 0), '官方HLS故障后明确点击继续');
      await assertVideoFrames(video, '官方HLS故障后恢复');
    });
    await withCloudFixture(async open => {
      quarkMode = 'hls'; transcodeMode = 'enabled'; transcodeDuration = 1200;
      const { page: p } = await open(); await installRealHls(p);
      const video = await startCloudHls(p), jobs = transcodeStarts.length;
      let refreshes = 0;
      await p.route('**/api/quark/playback', route => { refreshes++; return route.fulfill({ status: 503, json: { error: '固定官方播放地址刷新失败' } }); });
      await p.evaluate(() => window.interactionHls.at(-1).trigger(window.Hls.Events.ERROR, { fatal: true, type: 'networkError', details: 'fragLoadError', response: { code: 503 } }));
      await until(async () => transcodeStarts.length === jobs + 1 && await video.evaluate(v => v.readyState >= 2 && v.videoWidth > 0 && !v.paused), '官方HLS致命网络错误且刷新失败后自动兼容');
      await assertVideoFrames(video, '官方刷新失败后自动兼容');
      assert.equal(refreshes, 1, '官方地址只自动刷新一次');
      await p.evaluate(() => {
        const instance = window.interactionHls.at(-1); instance.stopLoad();
        for (let count = 0; count < 2; count++) instance.trigger(window.Hls.Events.ERROR, { fatal: true, type: 'networkError', details: 'fragLoadError', response: { code: 503 } });
      });
      await p.locator('.player-note').getByText(/兼容播放中断/).waitFor();
      await p.clock.install(); await p.clock.fastForward(30000);
      assert.equal(transcodeStarts.length, jobs + 1, '兼容也失败时不能自动无限重启');
      assert.equal(refreshes, 1, '兼容失败不再循环刷新官方地址');
    });
    await withCloudFixture(async open => {
      quarkMode = 'requires'; transcodeMode = 'enabled'; transcodeDuration = 1200;
      const { page: p } = await open(); await installRealHls(p);
      let attempts = 0;
      await p.route('**/api/transcode/start', route => {
        attempts++;
        if (attempts === 1) return route.fulfill({ status: 503, json: { error: '固定杜比转码节点暂时不可用' } });
        return route.fallback();
      });
      const video = await startCloudHls(p);
      assert.equal(attempts, 2, '临时兼容启动失败只自动重试一次');
      await assertVideoFrames(video, '兼容启动一次点击自动恢复');
      await p.getByRole('button', { name: '暂停', exact: true }).click();
      const stops = transcodeStops.length;
      await until(() => transcodeStops.length > stops || p.locator('.player-note').getByText('已暂停', { exact: true }).isVisible(), '暂停当前兼容任务');
      await p.unroute('**/api/transcode/start');
      let rejected = 0;
      await p.route('**/api/transcode/start', route => { rejected++; return route.fulfill({ status: 502, json: { error: '夸克接口连接失败（域名未能通过系统或备用 DNS 解析到公网地址），请稍后重试' } }); });
      const offset = await video.evaluate(v => v.currentTime);
      const frame = p.locator('.player-frame');
      await frame.getByRole('button', { name: '全屏', exact: true }).click();
      await until(() => frame.evaluate(el => document.fullscreenElement === el), '进入全屏测试重连失败');
      await p.getByRole('button', { name: '播放', exact: true }).click();
      await frame.getByText('兼容播放中断，点击播放重试', { exact: true }).waitFor();
      assert.match(await p.locator('.player-note').textContent(), /兼容播放已中断.*备用 DNS/);
      assert.equal(await video.evaluate(v => v.paused), true);
      assert.equal(rejected, 2, '连续启动失败达到两次后停止');
      await p.clock.install(); await p.clock.fastForward(30000);
      assert.equal(rejected, 2, '不能在后台无限启动杜比转码');
      assert.equal(await video.evaluate(v => v.currentTime), offset);
      await p.unroute('**/api/transcode/start');
      await frame.getByRole('button', { name: '播放', exact: true }).click();
      await until(() => video.evaluate(v => v.readyState >= 2 && !v.paused), 'DNS 恢复后全屏点播放继续');
      await assertVideoFrames(video, '全屏手动重试恢复解码');
      assert.equal(await frame.evaluate(el => document.fullscreenElement === el), true);
      assert.doesNotMatch(await p.locator('.player-note').textContent(), /兼容播放已中断|备用 DNS/);
    });
    await withCloudFixture(async open => {
      quarkMode = 'requires'; transcodeMode = 'enabled';
      const { page: p } = await open({ clock: true }); let attempts = 0;
      await p.route('**/api/transcode/start', route => { attempts++; return route.fulfill({ status: 503, json: { error: '固定启动暂时失败' } }); });
      await prepareCloudFile(p); await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).click();
      await p.locator('.player-note').getByText(/正在重试一次/).waitFor();
      assert.equal(await p.getByLabel('当前播放方式', { exact: true }).textContent(), '正在重试兼容播放', '第一次启动失败的重试期间不能显示夸克官方播放');
      await p.screenshot({ path: join(output, 'compatibility-mode-retrying.png'), fullPage: true });
      await p.getByRole('button', { name: '暂停', exact: true }).click(); await p.clock.fastForward(1000);
      await p.locator('.player-note').getByText('已暂停', { exact: true }).waitFor();
      assert.equal(await p.getByLabel('当前播放方式', { exact: true }).textContent(), '兼容播放已暂停');
      await p.screenshot({ path: join(output, 'compatibility-mode-paused.png'), fullPage: true });
      assert.equal(attempts, 1, '重试等待期间手动暂停取消第二次启动');
      await p.unroute('**/api/transcode/start');
      await p.route('**/api/transcode/start', route => { attempts++; return route.fulfill({ status: 401, json: { error: '固定账号凭证失效', quarkAuth: true } }); });
      await p.getByRole('button', { name: '播放', exact: true }).click();
      await p.locator('.player-note').getByText(/固定账号凭证失效/).waitFor(); await p.clock.fastForward(30000);
      assert.equal(await p.getByLabel('当前播放方式', { exact: true }).textContent(), '兼容播放未启动');
      assert.equal(attempts, 2, '显式恢复可尝试启动，但认证失败不自动重试');
      await p.unroute('**/api/transcode/start'); quarkMode = 'hls';
      await p.locator('#quark-resources').getByRole('button', { name: '重试夸克播放', exact: true }).click();
      await until(() => p.locator('video').evaluate(v => v.readyState >= 2 && !v.paused).catch(() => false), '切回官方线路恢复播放');
      await assertVideoFrames(p.locator('video'), '兼容失败后切回官方');
      assert.match(await p.getByLabel('当前播放方式', { exact: true }).textContent(), /^夸克官方播放 · \d+×\d+$/, '新官方任务不能沿用旧兼容失败状态');
    });
    await withCloudFixture(async open => {
      quarkMode = 'hls'; quarkQualityFixture = 'official'; transcodeMode = 'enabled'; transcodeDuration = 1200;
      const { page: p } = await open(); await installRealHls(p); await prepareCloudFile(p); await playCloudFile(p);
      assert.match(await p.getByLabel('当前播放方式', { exact: true }).textContent(), /^夸克官方播放/);
      const video = p.locator('video'); let held = false, releaseMedia;
      const mediaGate = new Promise(resolve => { releaseMedia = resolve; });
      await p.route(/\/api\/quark\/media\/[^/?]+\?token=q0$/, async route => { held = true; await mediaGate; await route.fulfill({ contentType: 'video/mp4', body: videoMedia }); });
      try {
        await p.getByLabel('播放画质', { exact: true }).selectOption('q0');
        await until(async () => held && await video.evaluate(v => v.readyState < 2), '新官方4K档仍未触发loadeddata');
        holdTranscode = true; const starts = transcodeStarts.length, stops = transcodeStops.length;
        await video.evaluate(v => { Object.defineProperty(v, 'error', { configurable: true, value: { code: 4 } }); v.dispatchEvent(new Event('error')); delete v.error; });
        await until(() => typeof releaseTranscode === 'function', '官方切档首帧前失败已自动进入兼容启动');
        assert.equal(transcodeStarts.length, starts + 1); assert.equal(transcodeStarts.at(-1).quality, 2160, '自动兼容继承手选官方4K上限');
        await video.scrollIntoViewIfNeeded(); const box = await video.boundingBox(), point = { x: box.x + 160, y: box.y + 120 };
        await p.mouse.click(point.x, point.y);
        assert.equal(await p.getByRole('button', { name: '播放', exact: true }).isEnabled(), true, '兼容在途暂停保留可用播放按钮');
        await p.mouse.click(point.x, point.y);
        assert.equal(await p.getByRole('button', { name: '暂停', exact: true }).isEnabled(), true, '旧官方切档状态不能截断最新恢复意图');
        holdTranscode = false; releaseTranscode(); releaseTranscode = null;
        await until(() => video.evaluate(v => v.currentSrc.startsWith('blob:') && v.readyState >= 2 && v.videoWidth > 0 && !v.paused), '兼容结果放行后按最新播放意图恢复');
        await assertVideoFrames(video, '官方切档失败后兼容在途暂停再播放');
        assert.equal(transcodeStarts.length, starts + 1, '切档失败后的在途暂停播放不重复创建兼容任务');
        assert.equal(transcodeStops.length, stops, '最新意图为播放时不能停止刚返回的兼容任务');
      } finally { releaseMedia(); }
    });
    await withCloudFixture(async open => {
      quarkMode = 'hls'; const { page: p } = await open(); await installRealHls(p);
      const video = await startCloudHls(p), instances = await p.evaluate(() => window.interactionHls.length);
      holdQuarkPlayback = true;
      await p.evaluate(() => window.interactionHls.at(-1).trigger(window.Hls.Events.ERROR, { fatal: true, type: 'networkError', details: 'fragLoadError', response: { code: 503 } }));
      await until(() => typeof releaseQuarkPlayback === 'function', '官方地址刷新响应保持在途');
      await video.scrollIntoViewIfNeeded(); const box = await video.boundingBox(), point = { x: box.x + 160, y: box.y + 120 };
      await p.mouse.click(point.x, point.y); await until(() => video.evaluate(v => v.paused), '刷新在途点击暂停');
      await p.mouse.click(point.x, point.y);
      await until(() => p.evaluate(count => window.interactionHls.length === count + 1, instances), '取消刷新后明确继续重建被停止的HLS加载');
      await until(() => video.evaluate(v => v.readyState >= 2 && v.videoWidth > 0 && !v.paused), '不等待旧刷新响应也能明确继续');
      await assertVideoFrames(video, '取消在途官方刷新后明确恢复');
      const staleResponse = p.waitForResponse(response => new URL(response.url()).pathname === '/api/quark/playback');
      holdQuarkPlayback = false; releaseQuarkPlayback(); releaseQuarkPlayback = null; await staleResponse;
      await assertVideoFrames(video, '迟到旧刷新响应不能覆盖正在播放的新媒体');
      assert.equal(await p.evaluate(() => window.interactionHls.length), instances + 1, '取消的旧刷新响应继续失效，不再替换播放器');
    });
    console.log('PASS 真实Hls.js/MSE：鼠标/焦点即时显示，中心/黑边/渐变空白暂停继续，迟到pause、取消刷新、切档失败后在途暂停恢复及自动兼容边界，验证新帧和时间推进');
  }

  async function verifyQuarkSubtitles() {
    await withCloudFixture(async open => {
      quarkSubtitleFixture = true; transcodeMode = 'enabled'; transcodeDuration = 30;
      const { page: p } = await open();
      await p.evaluate(() => {
        const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL); window.subtitleBlobs = new Set();
        URL.createObjectURL = value => { const url = create(value); if (value.type === 'text/vtt') window.subtitleBlobs.add(url); return url; };
        URL.revokeObjectURL = url => { window.subtitleBlobs.delete(url); return revoke(url); };
      });
      await prepareCloudFile(p); await p.locator('#quark-resources .subtitle-warning').getByText('字幕未全部就绪：固定字幕转存失败', { exact: true }).waitFor();
      let panel = p.locator('.player-subtitles');
      if (!await panel.evaluate(el => el.open)) await panel.locator('summary').click();
      const choose = name => subtitleChoice(panel, name);
      await choose('关联字幕.srt').waitFor();
      assert.equal(await panel.locator('select').count(), 0, '字幕候选使用可直接点击的行');
      assert.equal(await choose('外站字幕').count(), 0, '外站字幕不展示');
      assert.equal(await choose('别的影片字幕').count(), 0, '其他资产字幕不展示');
      await choose('关联字幕.srt').click(); await panel.getByText('字幕已加载。', { exact: true }).waitFor();
      quarkSubtitleFixture = false;
      await panel.getByRole('button', { name: '刷新夸克目录字幕', exact: true }).click();
      await panel.getByText('当前视频目录没有匹配的字幕。', { exact: true }).waitFor();
      assert.equal(await choose('关联字幕.srt').count(), 0);
      assert.equal(await subtitleOff(panel).getAttribute('aria-pressed'), 'true', '目录移除的字幕不保留失效选择');
      quarkSubtitleFixture = true;
      await panel.getByRole('button', { name: '刷新夸克目录字幕', exact: true }).click();
      await choose('关联字幕.srt').click(); await panel.getByText('字幕已加载。', { exact: true }).waitFor();
      assert.equal(await p.locator('video').count(), 0, '可先选关联字幕，不自动播放');
      quarkMode = 'hls'; await playCloudFile(p); panel = await openPlaybackSubtitles(p);
      assert.equal(await p.locator('#quark-resources .subtitle-warning').textContent(), '字幕未全部就绪：固定字幕转存失败', '字幕部分转存失败单独提示，不覆盖正在播放状态');
      const cues = () => p.locator('video track').evaluate(track => [...(track.track.cues || [])].map(cue => ({ start: cue.startTime, end: cue.endTime, text: cue.text })));
      await until(() => cues().then(rows => rows.length === 3), '关联SRT实际加载原生字幕轨道');
      assert.equal(await p.locator('video track').evaluate(track => track.track.mode), 'showing', 'Hls清单清理后恢复外挂字幕显示');
      assert.equal(await choose('关联字幕.srt').getAttribute('aria-pressed'), 'true'); assert.deepEqual((await cues())[0], { start: 0, end: 4, text: '开头字幕' });
      await p.locator('video').evaluate(video => { video.pause(); video.currentTime = 1; });
      await until(() => p.locator('video track').evaluate(track => track.track.activeCues?.[0]?.text === '开头字幕'), '原生字幕在视频对应时间显示');

      const source = await p.locator('video').evaluate(video => video.currentSrc), starts = playerRequests.length;
      for (const type of ['vtt', 'ass', 'srt']) {
        const file = { name: `本机字幕.${type}`, mimeType: 'text/plain', buffer: Buffer.from(subtitleFixtures[type]) };
        if (type === 'vtt') {
          const [chooser] = await Promise.all([p.waitForEvent('filechooser'), subtitleChoice(panel, '本机文件').click()]);
          await chooser.setFiles(file);
        } else await panel.getByLabel('添加字幕文件', { exact: true }).setInputFiles(file);
        await panel.getByText('本机字幕已添加。', { exact: true }).waitFor();
        await until(() => cues().then(rows => rows.length === (type === 'srt' ? 3 : 1)), `本机${type}实际字幕轨道`);
        const row = (await cues())[0]; assert.equal(row.start, 0); assert.equal(row.end, 4);
        assert.equal(row.text, type === 'ass' ? 'ASS 字幕,含逗号\n第二行' : type === 'vtt' ? 'VTT 第一行\n第二行' : '开头字幕');
      }
      const gbk = Buffer.concat([Buffer.from('1\n00:00:00,000 --> 00:00:04,000\n'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xd7, 0xd6, 0xc4, 0xbb]), Buffer.from('\n')]);
      await p.getByLabel('添加字幕文件', { exact: true }).setInputFiles({ name: 'GBK中文字幕.srt', mimeType: 'text/plain', buffer: gbk });
      await until(() => cues().then(rows => rows[0]?.text === '中文字幕'), 'GBK按GB18030正确解码中文');
      await p.getByLabel('添加字幕文件', { exact: true }).setInputFiles({ name: 'UTF16字幕.srt', mimeType: 'text/plain', buffer: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(subtitleFixtures.srt, 'utf16le')]) });
      await until(() => cues().then(rows => rows.length === 3 && rows[0].text === '开头字幕'), 'UTF16带BOM正确解码中文');
      await panel.getByRole('button', { name: '刷新夸克目录字幕', exact: true }).click();
      await panel.getByText('夸克目录字幕 5 个', { exact: true }).waitFor();
      assert.equal(await choose('UTF16字幕.srt').getAttribute('aria-pressed'), 'true', '刷新目录保留本机字幕选择');
      assert.equal((await cues())[0].text, '开头字幕', '刷新目录不替换正在显示的本机字幕');
      await p.getByLabel('添加字幕文件', { exact: true }).setInputFiles({ name: `${'中英文长字幕名称'.repeat(15)}.srt`, mimeType: 'text/plain', buffer: Buffer.from(subtitleFixtures.srt) });
      await p.setViewportSize({ width: 390, height: 844 }); assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, '长字幕名在手机不撑破页面');
      await p.setViewportSize({ width: 1440, height: 1000 });
      assert.equal(await p.locator('video').evaluate(video => video.currentSrc), source, '添加字幕不重启当前视频'); assert.equal(playerRequests.length, starts);
      await p.getByLabel('添加字幕文件', { exact: true }).setInputFiles({ name: '损坏.srt', mimeType: 'text/plain', buffer: Buffer.from('这不是字幕') });
      await panel.getByText(/没有读取到有效字幕/).waitFor(); assert.equal((await cues()).length, 3, '坏字幕不覆盖已有有效字幕');
      await p.getByLabel('添加字幕文件', { exact: true }).setInputFiles({ name: '过大.srt', mimeType: 'text/plain', buffer: Buffer.alloc(2 * 1024 * 1024 + 1) });
      await panel.getByText('字幕文件不能超过 2 MiB。', { exact: true }).waitFor();

      await choose('关联字幕.bad').click(); await panel.getByText(/字幕读取失败（502）/).waitFor();
      assert.equal(await p.locator('video').evaluate(video => video.currentSrc), source, '字幕接口错误不触发播放回退');
      await choose('关联字幕.late').click(); await until(() => Boolean(releaseQuarkSubtitle), '旧字幕请求等待中');
      await choose('关联字幕.vtt').click(); await until(() => cues().then(rows => rows[0]?.text === 'VTT 第一行\n第二行'), '后选字幕立即生效');
      releaseQuarkSubtitle(); releaseQuarkSubtitle = null; await p.waitForTimeout(100);
      assert.equal((await cues())[0].text, 'VTT 第一行\n第二行', '迟到旧字幕不覆盖新选择');
      await choose('关联字幕.srt').click(); await until(() => cues().then(rows => rows.length === 3), '恢复关联SRT');
      await p.locator('video').evaluate(video => { video.pause(); video.currentTime = 5; });
      await p.locator('.player-toolbar').getByRole('button', { name: '兼容播放', exact: true }).click();
      await until(() => transcodeStarts.at(-1)?.position >= 5, '兼容播放保留原片位置');
      await until(() => cues().then(rows => rows.length === 2 && rows[0].start === 0 && rows[0].text === '续播字幕'), '兼容字幕减去起播offset，已结束字幕消失');
      await openPlaybackSubtitles(p);
      assert.ok(Math.abs((await cues())[0].end - 5) < 0.2);
      await assertVideoFrames(p.locator('video'), '字幕加载后的兼容视频');
      const playingSource = await p.locator('video').evaluate(video => video.currentSrc);
      await p.locator('#quark-resources .quark-saved-file').getByText('网盘样例第1集.mp4', { exact: true }).waitFor();
      if (!await p.locator('#quark-resources .quark-discovery').evaluate(el => el.open)) await p.locator('#quark-resources .quark-discovery > summary').click();
      await p.getByLabel('夸克视频文件', { exact: true }).selectOption('file-2'); assert.equal(await p.locator('video track').count(), 1); assert.equal(await p.locator('video').evaluate(video => video.currentSrc), playingSource, '播放旧资产时重选文件不清除正确字幕或重启视频');
      await p.getByLabel('夸克视频文件', { exact: true }).selectOption('file-1'); await p.getByRole('button', { name: '转存所选单集', exact: true }).click(); await p.locator('#quark-resources').getByRole('button', { name: '正在夸克播放', exact: true }).waitFor();
      await subtitleOff(panel).click(); assert.equal(await p.locator('video track').count(), 0); assert.equal(await p.evaluate(() => window.subtitleBlobs.size), 0, '关闭字幕撤销blob');
      await choose('关联字幕.srt').click(); await until(() => p.evaluate(() => window.subtitleBlobs.size === 1), '重新启用字幕仅保留一个blob');
      await p.getByRole('button', { name: '返回夸克资源', exact: true }).click(); assert.equal(await p.locator('video').count(), 0); assert.equal(await p.evaluate(() => window.subtitleBlobs.size), 0, '停止播放撤销字幕blob');
      await p.locator('#quark-resources .quark-saved-file').getByText('网盘样例第1集.mp4', { exact: true }).waitFor();
      if (!await p.locator('#quark-resources .quark-discovery').evaluate(el => el.open)) await p.locator('#quark-resources .quark-discovery > summary').click();
      await p.getByLabel('夸克分享资源', { exact: true }).selectOption('share-fixture'); assert.equal(await p.locator('.player-subtitles').count(), 0, '未播放时重选分享立即清除旧资产字幕菜单');
      await prepareCloudFile(p);
      await p.getByLabel('夸克视频文件', { exact: true }).selectOption('file-2'); assert.equal(await p.locator('.player-subtitles').count(), 0, '未播放时重选文件立即清除旧资产字幕菜单');
      await p.getByLabel('夸克当前集数', { exact: true }).selectOption('1'); await prepareCloudFile(p, 'file-2');
      panel = p.locator('.player-subtitles');
      if (!await panel.evaluate(el => el.open)) await panel.locator('summary').click();
      assert.equal(await subtitleOff(panel).getAttribute('aria-pressed'), 'true', '换集的新视频不继承旧字幕');
      console.log('PASS 关联字幕与本机SRT/VTT/ASS实际TextTrack显示、同资产先选后播、兼容offset校准、坏文件/2MiB/502不影响视频、迟到响应和外站/其他资产隔离、关闭停止换集撤销blob');
    });
  }

  async function verifyAutomaticQuarkSubtitles() {
    await withCloudFixture(async open => {
      const start = async (mode, openMenu = true) => {
        automaticSubtitleFixture = mode;
        const { page: p } = await open();
        const discovery = p.locator('#quark-resources .quark-discovery');
        if (!await discovery.evaluate(section => section.open)) await discovery.locator('summary').first().click();
        await prepareCloudFile(p); await playCloudFile(p);
        const panel = openMenu ? await openPlaybackSubtitles(p) : p.locator('.player-frame .player-subtitles');
        return { p, panel, track: p.locator('video track') };
      };
      const onlineRequests = () => quarkRequests.filter(entry => entry.path === '/api/quark/subtitles/auto').length;
      const before = onlineRequests();
      const directory = await start('directory');
      await until(() => directory.track.evaluate(track => track.track.mode === 'showing' && track.track.cues?.[0]?.text === 'VTT 第一行\n第二行'), '自动加载夸克目录简体字幕');
      const directoryGroup = directory.panel.getByRole('group', { name: '夸克目录字幕', exact: true });
      assert.equal(await subtitleChoice(directoryGroup, '影片.简体.vtt').getAttribute('aria-pressed'), 'true', '自动选中简体目录字幕');
      const backup = await start('bad-simplified');
      await backup.panel.getByText('已自动加载夸克目录字幕。', { exact: true }).waitFor();
      assert.equal(await subtitleChoice(backup.panel, '影片.繁体.srt').getAttribute('aria-pressed'), 'true', '简体文件损坏时继续加载唯一的其他中文字幕');
      assert.equal(onlineRequests(), before, '目录有可靠简体字幕时无需在线搜索');

      const online = await start('broken');
      await online.panel.getByText('已自动加载在线字幕。', { exact: true }).waitFor();
      await until(() => online.track.evaluate(track => track.track.mode === 'showing' && track.track.cues?.[0]?.text === '在线简体字幕'), '目录加载失败后在线字幕显示');
      const onlineGroup = online.panel.getByRole('group', { name: '在线字幕', exact: true });
      assert.equal(await subtitleChoice(onlineGroup, '在线简体.srt（在线字幕）').getAttribute('aria-pressed'), 'true');
      assert.equal(onlineRequests(), before + 1);

      const generic = await start('generic');
      await generic.panel.getByText('已自动加载夸克目录字幕。', { exact: true }).waitFor();
      assert.equal(await subtitleChoice(generic.panel, '关联字幕.srt').getAttribute('aria-pressed'), 'true', '未配置在线匹配时自动加载唯一安全目录字幕');

      automaticSubtitleFixture = 'cached';
      savedDirectoryWait = new Promise(resolve => { releaseSavedDirectory = resolve; });
      const { page: saved } = await open({ tv: true });
      const file = saved.locator('.quark-saved-file').first();
      await file.getByText(/NAS 字幕已下载/).waitFor();
      await file.locator('summary').click();
      await file.getByText('已保存的简体.srt · 已保存到 NAS', { exact: true }).waitFor();
      await file.getByRole('button', { name: '播放此文件', exact: true }).click();
      await until(() => saved.locator('video').evaluate(video => video.readyState >= 2 && !video.paused), '转存文件开始播放');
      await assertVideoFrames(saved.locator('video'), '已下载字幕的转存文件');
      await saved.locator('video').focus(); await saved.keyboard.press('ArrowDown');
      await saved.keyboard.press('ArrowRight');
      assert.equal(await subtitleToolbarButton(saved).evaluate(el => el === document.activeElement), true, '遥控可从播放画面进入字幕键');
      await saved.keyboard.press('Enter');
      const savedPanel = saved.locator('.player-frame .player-subtitles'), savedTrack = saved.locator('video track');
      await savedPanel.getByText('已加载 NAS 中的字幕。', { exact: true }).waitFor();
      await until(() => savedTrack.evaluate(el => el.track.cues?.[0]?.text === 'NAS 简体字幕'), '夸克目录缓慢时也能显示 NAS 已下载的字幕');
      releaseSavedDirectory();
      await savedPanel.getByText('影片.简体.vtt', { exact: true }).waitFor();
      assert.equal(await subtitleChoice(savedPanel, '已保存的简体.srt（NAS 字幕）').getAttribute('aria-pressed'), 'true', '已下载的字幕优先于其他目录字幕');
      const lastAuto = () => quarkRequests.findLast(entry => entry.path === '/api/quark/subtitles/auto').body;
      assert.equal(lastAuto().refresh, undefined, '初次加载使用 NAS 已下载的字幕');
      await saved.keyboard.press('ArrowDown');
      assert.equal(await subtitleChoice(savedPanel, '重新匹配').evaluate(el => el === document.activeElement), true, '遥控可从已下载的字幕向下移动到重新匹配');
      await saved.keyboard.press('Enter');
      await savedPanel.getByText(/已保留当前字幕/).waitFor();
      assert.equal(lastAuto().refresh, true, '点重新匹配可以绕过 NAS 已下载的版本');
      assert.equal(await savedTrack.evaluate(el => el.track.cues?.[0]?.text), 'NAS 简体字幕', '重新匹配失败仍显示已下载的字幕');
      automaticSubtitleFixture = 'candidates';
      await saved.keyboard.press('Enter');
      const alternate = subtitleChoice(savedPanel, `OpenSubtitles · 简体 · ${onlineSubtitleChoices[1].label}`);
      await alternate.waitFor();
      await saved.keyboard.press('ArrowUp');
      assert.equal(await alternate.evaluate(el => el === document.activeElement), true, '重新匹配后遥控可直接向上选其他字幕');
      await saved.keyboard.press('Enter');
      await until(() => savedTrack.evaluate(el => el.track.cues?.[0]?.text === '在线候选简体字幕'), '从 NAS 字幕切换到另一个在线版本');

      const beforeTemporary = onlineRequests(), temporary = await start('temporary');
      await temporary.panel.getByText('已自动加载在线字幕。', { exact: true }).waitFor();
      assert.equal(onlineRequests(), beforeTemporary + 2, '在线服务暂时不可用时自动重试一次');
      assert.equal(lastAuto().refresh, undefined, '自动恢复可直接加载已下载字幕');

      const held = await start('held');
      await until(() => Boolean(releaseAutomaticSubtitle), '在线字幕请求等待中');
      const originalSource = await held.p.locator('video').evaluate(video => video.currentSrc);
      await subtitleChoice(held.panel, '关联字幕.srt').click();
      await held.panel.getByText('字幕已加载。', { exact: true }).waitFor();
      await subtitleOff(held.panel).click();
      releaseAutomaticSubtitle(); releaseAutomaticSubtitle = null;
      await held.p.waitForTimeout(100);
      assert.equal(await subtitleOff(held.panel).getAttribute('aria-pressed'), 'true', '迟到的在线结果不覆盖手动关闭');
      assert.equal(await held.track.count(), 0);
      assert.equal(await held.p.locator('video').evaluate(video => video.currentSrc), originalSource, '自动匹配不重启当前视频');

      const selection = await start('candidates', false), toggle = subtitleToolbarButton(selection.p);
      const { p: candidatePage, panel: candidatePanel, track: candidateTrack } = selection;
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false', '播放器字幕面板默认关闭');
      assert.equal(await candidatePanel.isVisible(), false);
      await openPlaybackSubtitles(candidatePage);
      assert.equal(await toggle.getAttribute('aria-controls'), await candidatePanel.getAttribute('id'), '工具栏按钮明确关联字幕面板');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      await candidatePanel.getByText('当前视频目录没有匹配的字幕。', { exact: true }).waitFor();
      await candidatePanel.getByText('找到可选的在线字幕，请从「在线字幕」选择。', { exact: true }).waitFor();
      assert.equal(await candidateTrack.count(), 0, '有多个在线结果时不猜选字幕');
      await candidatePanel.getByText('在线字幕', { exact: true }).waitFor();
      const [firstChoice, secondChoice] = [
        subtitleChoice(candidatePanel, `ASSRT · 繁体 · ${onlineSubtitleChoices[0].label}`),
        subtitleChoice(candidatePanel, `OpenSubtitles · 简体 · ${onlineSubtitleChoices[1].label}`),
      ];
      assert.equal(await firstChoice.count(), 1, '在线候选显示来源、语言和发行版本');
      assert.equal(await secondChoice.count(), 1);
      await candidatePage.getByRole('button', { name: '全屏', exact: true }).click();
      await until(() => candidatePanel.evaluate(el => document.fullscreenElement?.contains(el)), '字幕面板随播放器进入真实全屏');
      await openPlaybackSubtitles(candidatePage);
      assert.equal(await toggle.evaluate(el => document.fullscreenElement.contains(el)), true);
      const chooseRequests = quarkCount('/api/quark/subtitles/choose');
      await firstChoice.click();
      await until(() => Boolean(releaseSubtitleChoice), '第一个在线候选等待下载');
      assert.equal(await firstChoice.getAttribute('aria-pressed'), 'false', '等待读取时仍未应用字幕');
      assert.equal(await firstChoice.getAttribute('aria-busy'), 'true');
      await secondChoice.click();
      await until(() => candidateTrack.evaluate(el => el.track.mode === 'showing' && el.track.cues?.[0]?.text === '在线候选简体字幕'), '全屏手动选择的在线字幕已载入真实轨道');
      assert.equal(quarkCount('/api/quark/subtitles/choose'), chooseRequests + 2);
      assert.deepEqual(quarkRequests.filter(entry => entry.path === '/api/quark/subtitles/choose').slice(-2).map(entry => entry.body.candidateId), onlineSubtitleChoices.map(choice => choice.id));
      releaseSubtitleChoice(); releaseSubtitleChoice = null;
      await candidatePage.waitForTimeout(100);
      assert.equal(await candidateTrack.evaluate(el => el.track.cues?.[0]?.text), '在线候选简体字幕', '旧在线候选的迟到响应不替换新选择');
      await candidatePage.getByRole('button', { name: '退出全屏', exact: true }).click();
      await until(() => candidatePage.evaluate(() => !document.fullscreenElement), '退出全屏后字幕轨道仍可用');
      assert.equal(await candidateTrack.evaluate(el => el.track.cues?.[0]?.text), '在线候选简体字幕');

      const beforeExpiry = onlineRequests(), beforeExpiryChoices = quarkCount('/api/quark/subtitles/choose');
      const expired = await start('expired-choice');
      const refreshedChoice = subtitleChoice(expired.panel, `OpenSubtitles · 简体 · ${onlineSubtitleChoices[1].label}`);
      await refreshedChoice.click();
      await until(() => expired.track.evaluate(el => el.track.mode === 'showing' && el.track.cues?.[0]?.text === '在线候选简体字幕'), '在线候选过期后自动刷新并应用同来源同语言同版本字幕');
      assert.equal(onlineRequests(), beforeExpiry + 2, '过期候选只触发一次重新匹配');
      assert.equal(lastAuto().refresh, true, '候选过期后跳过已下载字幕以获取新候选');
      assert.deepEqual(quarkRequests.filter(entry => entry.path === '/api/quark/subtitles/choose').slice(beforeExpiryChoices).map(entry => entry.body.candidateId),
        [onlineSubtitleChoices[1].id, refreshedSubtitleChoices[1].id], '同名的其他来源候选不会替换用户选择');
      assert.equal(await refreshedChoice.getAttribute('aria-pressed'), 'true');
      await refreshedChoice.focus(); await expired.p.keyboard.press('Escape');
      assert.equal(await subtitleToolbarButton(expired.p).getAttribute('aria-expanded'), 'false');
      assert.equal(await subtitleToolbarButton(expired.p).evaluate(el => document.activeElement === el), true);

      expiredSubtitleMatches = 0;
      const beforeDuplicates = quarkCount('/api/quark/subtitles/choose'), duplicates = await start('expired-duplicate');
      await duplicates.panel.getByLabel('添加字幕文件', { exact: true }).setInputFiles({ name: '当前字幕.srt', mimeType: 'text/plain', buffer: Buffer.from(subtitleFixtures.srt) });
      await until(() => duplicates.track.evaluate(el => el.track.cues?.[0]?.text === '开头字幕'), '选在线候选前已有可用字幕');
      await subtitleChoice(duplicates.panel, `OpenSubtitles · 简体 · ${onlineSubtitleChoices[1].label}`).click();
      await duplicates.panel.getByText('在线字幕已更新，请重新选择。', { exact: true }).waitFor();
      assert.equal(quarkCount('/api/quark/subtitles/choose'), beforeDuplicates + 1, '同来源、同语言、同版本的多个候选不得自动选取');
      assert.equal(await subtitleChoice(duplicates.panel, '当前字幕.srt').getAttribute('aria-pressed'), 'true');
      assert.equal(await duplicates.track.evaluate(el => el.track.cues?.[0]?.text), '开头字幕', '候选过期和重复时保留已应用字幕');
      const beforeMissing = onlineRequests();
      await subtitleChoice(duplicates.panel, `SubDL · 简体 · ${onlineSubtitleChoices[1].label}`).click();
      await duplicates.panel.getByText('字幕源未返回这份文件，可选择另一项。', { exact: true }).waitFor();
      assert.equal(onlineRequests(), beforeMissing, '字幕源没有文件时不会当作选项过期');
      assert.equal(await duplicates.track.evaluate(el => el.track.cues?.[0]?.text), '开头字幕');

      expiredSubtitleMatches = 0;
      const beforeOriginal = quarkCount('/api/quark/subtitles/choose'), originals = await start('expired-original-duplicate');
      await originals.panel.locator(`[data-subtitle-choice="online:${onlineSubtitleChoices[1].id}"]`).click();
      await originals.panel.getByText('在线字幕已更新，请重新选择。', { exact: true }).waitFor();
      assert.equal(quarkCount('/api/quark/subtitles/choose'), beforeOriginal + 1, '原来同名的候选即使刷新后只剩一个也不自动选择');
      assert.equal(await originals.track.count(), 0);

      expiredSubtitleMatches = 0;
      const beforePublic = quarkCount('/api/quark/subtitles/choose'), found = await start('expired-found');
      const main = subtitleChoice(found.panel, '在线简体.srt（在线字幕）');
      const alternative = subtitleChoice(found.panel, `OpenSubtitles（公开） · 简体 · ${publicSubtitleChoice.label}`);
      await until(() => found.track.evaluate(el => el.track.mode === 'showing' && el.track.cues?.[0]?.text === '在线简体字幕'), '自动应用在线字幕并保留备选版本');
      assert.equal(await main.getAttribute('aria-pressed'), 'true');
      await alternative.click();
      await until(() => found.track.evaluate(el => el.track.mode === 'showing' && el.track.cues?.[0]?.text === '在线候选简体字幕'), '公开备选过期后即使刷新也返回默认字幕，仍按手选版本加载');
      assert.equal(await alternative.getAttribute('aria-pressed'), 'true');
      await main.click();
      await until(() => found.track.evaluate(el => el.track.mode === 'showing' && el.track.cues?.[0]?.text === '在线简体字幕'), '手选后仍能切回自动匹配的字幕');
      assert.deepEqual(quarkRequests.filter(entry => entry.path === '/api/quark/subtitles/choose').slice(beforePublic).map(entry => entry.body.candidateId),
        [publicSubtitleChoice.id, refreshedSubtitleChoices[1].id], '公开备选过期只重试一次，切回原字幕无需再次下载');

      const { page: settings } = await open({ hash: '#settings' });
      await openSettingsSection(settings, '夸克网盘');
      await settings.getByText(/OpenSubtitles（公开）作为备用源.*公开片名或 IMDb 编号/).waitFor();
      const download = settings.getByLabel('转存后自动下载中文字幕', { exact: true });
      assert.equal(await download.isChecked(), false, '旧配置缺少开关时默认关闭');
      await download.check();
      const key = settings.getByLabel('SubDL API Key', { exact: true });
      const assrt = settings.getByLabel('ASSRT Token', { exact: true });
      const openSubtitles = settings.getByLabel('OpenSubtitles API Key', { exact: true });
      const clear = settings.getByLabel('清除 SubDL API Key', { exact: true });
      const save = settings.getByRole('button', { name: '保存夸克设置', exact: true });
      assert.equal(await key.getAttribute('type'), 'password');
      assert.equal(await settings.getByRole('link', { name: '申请 SubDL API Key' }).getAttribute('href'), 'https://subdl.com/panel/api');
      await key.fill('browser-test-subdl-key');
      await assrt.fill('A'.repeat(32));
      await openSubtitles.fill('browser-test-opensubtitles-key');
      await save.click();
      await until(() => key.getAttribute('placeholder').then(value => value === '已配置，留空保留'), '保存字幕配置后显示配置状态');
      assert.equal(quarkSettings.autoDownloadSubtitles, true);
      assert.equal(await download.isChecked(), true);
      assert.equal(await key.inputValue(), '');
      assert.equal(await assrt.inputValue(), '');
      assert.equal(await openSubtitles.inputValue(), '');
      assert.equal(await assrt.getAttribute('placeholder'), '已配置，留空保留');
      assert.equal(await openSubtitles.getAttribute('placeholder'), '已配置，留空保留');
      await save.click();
      const lastSettingsSave = () => quarkRequests.findLast(entry => entry.path === '/api/quark/settings' && entry.method === 'PUT');
      await until(() => !Object.hasOwn(lastSettingsSave().body, 'subtitleApiKey'), '留空保存时保留已配置密钥');
      await download.uncheck(); await clear.check(); await save.click();
      await until(() => clear.isHidden(), '清除字幕配置后隐藏清除操作');
      assert.equal(lastSettingsSave().body.autoDownloadSubtitles, false);
      assert.equal(lastSettingsSave().body.subtitleApiKey, '');
      assert.equal(Object.hasOwn(lastSettingsSave().body, 'assrtApiKey'), false);
      assert.equal(Object.hasOwn(lastSettingsSave().body, 'openSubtitlesApiKey'), false);
      console.log('PASS 夸克自动下载开关、NAS 字幕不等待目录、电视遥控重新匹配和保留当前字幕、损坏简中回退、临时中断重试、手选保留和过期续选');
    });
  }

  async function verifyQuarkCleanupFeedback() {
    await withCloudFixture(async open => {
      const { page: p } = await open({ hash: '#settings' }); await openSettingsSection(p, '夸克网盘');
      const panel = p.locator('.quark-settings'), retention = p.getByLabel('夸克看完后保留天数', { exact: true });
      quarkCleanupReply = { deleted: 0, errors: 0, retentionDays: 7, notDue: 1, notWatched: 2, leased: 0, nextEligibleAt: Date.now() + 86400000 };
      await panel.getByRole('button', { name: '清理到期已看完文件', exact: true }).click();
      await panel.getByText(/1 个仍在保留期内（7 天）.*下次最早可清理/).waitFor();
      await retention.fill('0'); await panel.getByRole('button', { name: '保存夸克设置', exact: true }).click();
      await until(() => quarkSettings.retentionDays === 0, '可明确选择看完后保留0天');
      await panel.getByRole('button', { name: '刷新夸克状态', exact: true }).click(); await until(() => retention.inputValue().then(value => value === '0'), '0天读取后不回退成7天');
      quarkCleanupReply = { deleted: 0, errors: 0, retentionDays: 0, notDue: 0, notWatched: 0, leased: 1, leaseRemainingMs: 120000, nextEligibleAt: null };
      await panel.getByRole('button', { name: '清理到期已看完文件', exact: true }).click();
      await panel.getByText(/1 个正在播放或刚停止，约 120 秒后重试/).waitFor();
      quarkCleanupReply = { deleted: 1, errors: 0, retentionDays: 0, notDue: 0, notWatched: 0, leased: 0, nextEligibleAt: null };
      await panel.getByRole('button', { name: '清理到期已看完文件', exact: true }).click(); await panel.getByText('已清理 1 个管理文件', { exact: true }).waitFor();
      quarkCleanupReply = { deleted: 0, errors: 1, recycled: 1, retentionDays: 0 };
      await panel.getByRole('button', { name: '清理到期已看完文件', exact: true }).click();
      await panel.getByText(/1 个已送入回收站，将继续核验释放容量.*1 个清理失败/).waitFor();
      console.log('PASS 手动清理显示保留期、未看完和播放租约原因，0天设置保存回读及实际清理数量反馈');
    });
  }

  async function verifyAutomaticDanmaku() {
    await withCloudFixture(async open => {
      automaticDanmakuFixture = true;
      preferences.set(cloudFilm.key, { introSeconds: 0, outroSeconds: 0, speed: 1, autoNext: true, danmakuEnabled: true, skipAds: false, adRanges: [] });
      const { page: p } = await open(); await prepareCloudFile(p); await playCloudFile(p);
      const video = p.locator('video'), rows = p.getByLabel('弹幕行数', { exact: true }), active = p.locator('.danmaku-comment');
      assert.equal(await p.getByLabel('显示弹幕', { exact: true }).isChecked(), true, '默认启用弹幕');
      assert.equal(await rows.inputValue(), '1', '旧偏好未存行数时默认一行');
      assert.deepEqual(await rows.locator('option').evaluateAll(options => options.map(option => option.value)), Array.from({ length: 10 }, (_value, index) => String(index + 1)));
      await p.locator('.danmaku-status').getByText('已加载弹幕：B站 1 条、腾讯视频 1 条', { exact: true }).waitFor();
      const automatic = danmakuRequests.filter(row => row.method === 'GET' && row.query?.title === cloudFilm.title).at(-1);
      assert.ok(automatic); assert.equal(automatic.query.year, cloudFilm.year); assert.equal(automatic.query.type, cloudFilm.type); assert.ok(automatic.query.episodeName); assert.ok(Array.isArray(JSON.parse(automatic.query.aliases)));
      await video.evaluate(async video => { video.pause(); video.currentTime = 2.1; await video.play(); });
      await until(() => active.count().then(count => count === 1), '默认密集弹幕只有一行');
      const firstTop = await active.evaluate(element => element.getBoundingClientRect().top - element.parentElement.getBoundingClientRect().top);
      assert.ok(firstTop >= 0 && firstTop < 24, '默认行固定在视频顶部');
      await video.evaluate(video => video.pause());
      await rows.selectOption('3'); await until(() => preferences.get(cloudFilm.key)?.danmakuRows === 3, '行数改变立即保存');
      await video.evaluate(async video => { video.currentTime = 2.1; await video.play(); });
      await until(() => active.count().then(count => count === 3), '选择三行同时显示三条弹幕');
      const offsets = await active.evaluateAll(elements => elements.map(element => element.getBoundingClientRect().top - element.parentElement.getBoundingClientRect().top));
      assert.equal(new Set(offsets).size, 3); assert.ok(offsets.every(top => top >= 0 && top < 80), '三行位于不同顶部位置');
      await p.locator('.danmaku-overlay').getByText('自动匹配B站弹幕', { exact: true }).waitFor(); await p.locator('.danmaku-overlay').getByText('自动匹配腾讯弹幕', { exact: true }).waitFor();
      await video.evaluate(video => video.pause()); await rows.selectOption('1');
      assert.ok(await active.count() <= 1, '减少行数立即清除超出范围的弹幕');
      await until(() => preferences.get(cloudFilm.key)?.danmakuRows === 1, '减少行数持久化');
      holdPreferences = true; await rows.selectOption('3'); await until(() => typeof releasePreferences === 'function', '行数保存请求在途');
      await p.getByLabel('跳过片头（秒）', { exact: true }).fill('1');
      await p.getByRole('button', { name: '保存播放偏好', exact: true }).click(); await rows.selectOption('2');
      holdPreferences = false; releasePreferences(); releasePreferences = null;
      await until(() => preferences.get(cloudFilm.key)?.danmakuRows === 2 && preferences.get(cloudFilm.key)?.introSeconds === 1 && p.getByRole('button', { name: '保存播放偏好', exact: true }).isEnabled(), '旧保存响应与手动保存不能覆盖最新行数或片头设置');
      assert.equal(await rows.inputValue(), '2');
      await p.getByRole('button', { name: '返回夸克资源', exact: true }).click(); await playCloudFile(p);
      assert.equal(await p.getByLabel('弹幕行数', { exact: true }).inputValue(), '2', '重新打开影片保留已保存行数');
      await p.getByLabel('显示弹幕', { exact: true }).uncheck(); await until(() => preferences.get(cloudFilm.key)?.danmakuEnabled === false, '关闭开关立即保存，不依赖另点保存');
      assert.equal(await p.locator('.danmaku-comment').count(), 0); assert.equal(await p.getByLabel('家庭弹幕', { exact: true }).isVisible(), false);
      const reads = danmakuRequests.filter(row => row.method === 'GET').length; await p.clock.install(); await p.clock.fastForward(20000); assert.equal(danmakuRequests.filter(row => row.method === 'GET').length, reads, '关闭时停止自动请求');
      await p.getByLabel('显示弹幕', { exact: true }).check(); await until(() => preferences.get(cloudFilm.key)?.danmakuEnabled === true, '重新启用开关持久化');
      await p.locator('.danmaku-status').getByText('已加载弹幕：B站 1 条、腾讯视频 1 条', { exact: true }).waitFor();
      console.log('PASS 弹幕默认顶部一行、1至10行选择/三行多来源/减少即清屏、自动保存与旧响应竞争/重新打开保留、关闭停止请求并重新启用');
    });
  }

  async function verifyQuarkPublicSearch() {
    await withCloudFixture(async open => {
      app.store.setConfig({ ...app.store.config(), sources: [] });
      const ordinary = playerRequests.length, probes = playabilityRequests.length, prepares = quarkCount('/api/quark/prepare'), directPosters = cloudPosterDirectReads.length;
      const { page: p } = await open({ hash: '#quark' });
      const nav = await p.locator('nav a').allTextContents(); assert.ok(nav.findIndex(text => text.includes('夸克影院')) === nav.findIndex(text => text.includes('我的收藏')) + 1);
      await p.getByRole('button', { name: '查看 夸克电影样例', exact: true }).waitFor();
      const sort = quarkFilter(p, '影片排序'), year = quarkFilter(p, '上映年份');
      const requestSort = () => quarkRequests.filter(row => row.path === '/api/quark/library').at(-1)?.query.sort;
      const defaultOrder = ['夸克新片样例', '夸克同年样例', '夸克电影样例', '夸克下一页样例'];
      assert.equal(requestSort(), 'latest-hot');
      assert.equal(await sort.getByRole('button', { pressed: true }).count(), 0, '默认按年份和热度排序，无显式标签选中');
      assert.deepEqual(await p.locator('#quark-library-results .card-title').allTextContents(), defaultOrder, '默认年份优先且同年热度在前');
      await until(() => p.locator('#quark-library-results .poster-link img').evaluateAll(images => images.length === 4 && images.every(image => image.complete && image.naturalWidth > 0)), '同源目录海报实际完成解码');
      assert.ok((await p.locator('#quark-library-results .poster-link img').evaluateAll(images => images.map(image => image.src))).every(src => new URL(src).origin === base && new URL(src).pathname === '/api/quark/library/poster'));
      await p.locator('.filter-note').getByText(/上映年份从新到旧，同年按热度排列/).waitFor();
      assert.ok(await p.getByRole('button', { name: '查看 夸克新片样例', exact: true }).locator('.netflix-badge').isVisible(), '混合目录标注奈飞影片');
      assert.match(await p.locator('#quark-library-results').textContent(), /豆瓣 7.2/);
      await filterTag(sort, '最新').click(); await until(() => p.locator('#quark-library-results .card-title').first().textContent().then(text => text === '夸克同年样例'), '热门候选按上映年份排列');
      assert.deepEqual(await p.locator('#quark-library-results .card-title').allTextContents(), ['夸克同年样例', '夸克新片样例', '夸克电影样例', '夸克下一页样例'], '无精确日期时同年保留热门候选原顺序');
      await filterTag(sort, '高分好评').click(); await until(() => p.locator('#quark-library-results .card-title').first().textContent().then(text => text === '夸克新片样例'), '评分排序交给公开目录');
      assert.deepEqual(await p.locator('#quark-library-results .card-title').allTextContents(), ['夸克新片样例', '夸克电影样例', '夸克同年样例', '夸克下一页样例'], '纯评分顺序独立于年份');
      assert.equal(await filterTag(sort, '高分好评').getAttribute('aria-pressed'), 'true');
      await filterTag(sort, '高分好评').click();
      await until(async () => requestSort() === 'latest-hot' && (await p.locator('#quark-library-results .card-title').allTextContents()).join() === defaultOrder.join(), '再次点击已选排序标签恢复默认年份和热度排序');
      assert.equal(await sort.getByRole('button', { pressed: true }).count(), 0);
      await filterTag(quarkFilter(p, '影片类型'), '动作').click(); await until(() => quarkRequests.filter(row => row.path === '/api/quark/library').at(-1).query.genre === '动作', '类型筛选传给目录');
      await filterTag(year, '2025').click(); await p.getByRole('button', { name: '查看 夸克电影样例', exact: true }).waitFor();
      await filterTag(year, '全部年份').click(); await p.getByRole('button', { name: '查看 夸克下一页样例', exact: true }).waitFor();
      for (const category of ['电视剧', '动漫', '综艺']) { await p.locator('.category-tabs').getByRole('button', { name: category, exact: true }).click(); await p.getByRole('button', { name: `查看 ${cloudFilm.title}`, exact: true }).waitFor(); }
      await p.getByRole('button', { name: `查看 ${cloudFilm.title}`, exact: true }).click();
      await until(() => p.locator('.detail-poster').evaluate(image => image.complete && image.naturalWidth > 0).catch(() => false), '同源详情海报实际完成解码'); assert.match(await p.locator('.detail-poster').getAttribute('src'), /\/api\/quark\/library\/poster\?id=1234567$/);
      await p.getByText('暂无中文简介。2025年电视剧，剧情类型。', { exact: true }).waitFor(); assert.equal(await p.locator('.detail-original-description').evaluate(element => element.open), false); assert.equal(await p.getByText('An official English synopsis.', { exact: true }).isVisible(), false);
      await p.getByLabel('夸克视频文件', { exact: true }).locator('option[value="file-1"]').waitFor({ state: 'attached' });
      assert.equal(await p.locator('video').count(), 0); assert.equal(await p.getByLabel('夸克视频文件', { exact: true }).inputValue(), ''); assert.equal(await p.getByRole('button', { name: '转存所选单集', exact: true }).isDisabled(), true);
      assert.equal(quarkCount('/api/quark/prepare'), prepares, '关闭自动转存时必须手动选文件和转存'); assert.equal(playerRequests.length, ordinary); assert.equal(playabilityRequests.length, probes, '独立目录和详情不调用普通播放或来源验证');
      await p.getByRole('button', { name: '☆ 收藏', exact: true }).click(); await p.locator('nav a[href="#favorites"]').click(); await p.getByRole('button', { name: `查看 ${cloudFilm.title}`, exact: true }).click();
      await until(() => p.evaluate(() => location.hash === '#quark-detail?id=1234567'), '收藏回到独立夸克路由');
      await p.setViewportSize({ width: 390, height: 844 }); assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1); await p.screenshot({ path: join(output, 'mobile-quark-library-detail.png'), fullPage: true });
      const tv = await open({ tv: true, viewport: { width: 1920, height: 1080 }, hash: '#quark' }); await tv.page.locator('nav a[href="#favorites"]').focus(); await tv.page.keyboard.press('ArrowDown'); assert.equal(await tv.page.evaluate(() => document.activeElement.getAttribute('href')), '#quark'); await tv.page.keyboard.press('Enter');
      await tv.page.getByRole('button', { name: '查看 夸克电影样例', exact: true }).waitFor(); await tv.page.screenshot({ path: join(output, 'tv-quark-library.png') });
      const searchRequests = [];
      await p.route(url => url.origin === base && url.pathname === '/api/quark/library' && url.searchParams.has('q'), async route => {
        const { q, category, year } = Object.fromEntries(new URL(route.request().url()).searchParams);
        searchRequests.push({ q, category, year });
        const items = q === 'World' && (!year || year === '2025')
          ? [cloudMovie, { ...cloudFilm, category: 'tv' }].filter(item => category === 'all' || item.category === category) : [];
        return route.fulfill({ json: { items, hasMore: false, facets: { years: ['2025'] }, errors: [] } });
      });
      await p.locator('nav a[href="#quark"]').click();
      await p.getByRole('button', { name: '返回夸克影院', exact: true }).click();
      const search = p.getByRole('searchbox', { name: '夸克影院片名' });
      const results = p.locator('#quark-library-results');
      const searchForm = p.getByRole('search', { name: '搜索夸克片库' });
      await search.fill('World'); await search.press('Enter');
      await results.getByRole('button', { name: `查看 ${cloudMovie.title}`, exact: true }).waitFor();
      await results.getByRole('button', { name: `查看 ${cloudFilm.title}`, exact: true }).waitFor();
      assert.equal(await results.locator('.media-card').count(), 2);
      assert.deepEqual(searchRequests.at(-1), { q: 'World', category: 'all', year: '' });
      await p.locator('.category-tabs').getByRole('button', { name: '电视剧', exact: true }).click();
      await filterTag(quarkFilter(p, '上映年份'), '2025').click();
      await results.getByRole('button', { name: `查看 ${cloudFilm.title}`, exact: true }).click();
      assert.deepEqual(searchRequests.at(-1), { q: 'World', category: 'tv', year: '2025' });
      await p.getByRole('button', { name: '返回夸克影院', exact: true }).click();
      assert.equal(await search.inputValue(), 'World');
      assert.equal(await results.locator('.media-card').count(), 1);
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, '手机宽度可容纳搜索及清除按钮');
      await search.fill('无匹配片名'); await searchForm.getByRole('button', { name: '搜索', exact: true }).click();
      await results.getByText('没有找到匹配的片目', { exact: true }).waitFor();
      await searchForm.getByRole('button', { name: '清除搜索', exact: true }).click();
      await results.getByRole('button', { name: `查看 ${cloudMovie.title}`, exact: true }).waitFor();
      assert.equal(await search.inputValue(), '');
      const fallback = [
        { ...cloudMovie, id: '7654399', title: '豆瓣封面回退', poster: 'https://img3.doubanio.com/view/photo/m_ratio_poster/public/p7654399.jpg' },
        { ...cloudMovie, id: 'tmdb:movie:7654399', title: 'TMDB 封面回退', poster: 'https://image.tmdb.org/t/p/w342/back-up.jpg' },
      ];
      const proxyFailures = [], cdnReads = [];
      await p.route(url => url.origin === base && url.pathname === '/api/quark/library' && url.searchParams.get('q') === '封面回退', route => route.fulfill({ json: { items: fallback, hasMore: false, errors: [] } }));
      await p.route(url => url.origin === base && url.pathname === '/api/quark/library/poster' && fallback.some(item => item.id === url.searchParams.get('id')), route => {
        proxyFailures.push(new URL(route.request().url()).searchParams.get('id'));
        return route.fulfill({ status: 504, body: 'proxy timed out' });
      });
      for (const item of fallback) await p.route(item.poster, route => {
        assert.equal(route.request().headers().referer, undefined);
        cdnReads.push(item.id);
        return route.fulfill({ contentType: 'image/png', body: cloudPosterPng });
      });
      await search.fill('封面回退'); await search.press('Enter');
      await until(() => results.locator('.poster-link img').evaluateAll(images => images.length === 2 && images.every(image => image.complete && image.naturalWidth > 0)), '代理超时后两家 CDN 的海报实际解码');
      assert.deepEqual(proxyFailures.sort(), cdnReads.sort());
      const slowPoster = { ...cloudFilm, id: '7654400', title: '海报暂缓的电视剧', poster: '', category: 'tv' };
      const posterReply = Promise.withResolvers();
      let posterReads = 0;
      await p.route(url => url.origin === base && url.pathname === '/api/quark/library' && url.searchParams.get('q') === slowPoster.title, route => route.fulfill({ json: { items: [slowPoster], hasMore: false, errors: [] } }));
      await p.route(url => url.origin === base && url.pathname === '/api/quark/library/poster' && url.searchParams.get('id') === slowPoster.id, async route => {
        if (++posterReads === 1) {
          await posterReply.promise;
          return route.fulfill({ status: 503, body: 'temporary image backlog', headers: { 'Cache-Control': 'no-store' } });
        }
        return route.fulfill({ contentType: 'image/png', body: cloudPosterPng });
      });
      try {
        await search.fill(slowPoster.title); await search.press('Enter');
        const card = results.getByRole('button', { name: `查看 ${slowPoster.title}`, exact: true });
        await card.scrollIntoViewIfNeeded();
        await until(() => posterReads === 1, '首个海报代理请求仍在处理');
        const placeholder = card.locator('.poster-fallback');
        assert.ok(await placeholder.evaluate(element => {
          const { left, top, width, height } = element.getBoundingClientRect();
          return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
        }), '海报请求未完成时，片名占位仍显示在卡片上');
        posterReply.resolve();
        await until(() => card.locator('img').evaluate(image => image.complete && image.naturalWidth > 0), '当前视口的海报代理暂时失败后重试一次并解码');
        assert.equal(posterReads, 2);
        assert.ok(await placeholder.isHidden(), '海报加载完成后才隐藏片名占位');
      } finally { posterReply.resolve(); }
      app.store.setConfig({ ...app.store.config(), sources: ['first', 'second'].map(id => ({ id, name: id, api: `https://api.example.com/${id}`, enabled: true })) });
      const normal = await open({ hash: '#detail?source=first&id=movie' }); await until(() => normal.page.locator('.detail-poster').evaluate(image => image.complete && image.naturalWidth > 0).catch(() => false), '普通外源海报仍直连并实际解码'); assert.equal(await normal.page.locator('.detail-poster').getAttribute('src'), movie.poster); assert.equal(await normal.page.locator('#quark-resources').count(), 0);
      await normal.page.locator('#source-row').getByRole('button', { name: 'second', exact: true }).waitFor(); await normal.page.getByText('正在验证可播放来源…', { exact: true }).waitFor({ state: 'hidden' });
      await until(() => normal.page.locator('video').evaluate(video => video.readyState >= 2).catch(() => false), '普通页面后台请求完成后恢复测试配置');
      assert.equal(cloudPosterDirectReads.length, directPosters); assert.ok(cloudPosterReads.includes(cloudFilm.id));
      console.log('PASS 夸克影院筛选、排序、分页、跨分类片名搜索、返回搜索列表、双来源封面恢复、手机与 TV 布局');
    });
  }

  async function verifyQuarkCatalogStatus() {
    await withCloudFixture(async open => {
      const { page: p } = await open({ hash: '#home', clock: true, viewport: { width: 1200, height: 900 } });
      const counts = { movie: 1234, tv: 800, anime: 200, variety: 100, 'motion-comic': 11 };
      const catalogLabel = '已收录 1,234 部电影 · 共 2,345 部';
      const updatedAt = Date.UTC(2026, 10, 28);
      const status = {
        total: 2345, counts,
        douban: { syncing: true, categories: {
          movie: { state: 'ready', updatedAt }, tv: { state: 'indexing' }, anime: { state: 'waiting' },
          variety: { state: 'retrying' }, 'motion-comic': { state: 'ready', updatedAt },
        } },
        netflix: { configured: true, syncing: true, completed: 3, total: 17 },
        expanded: { configured: true, syncing: true, total: 1282207, checked: 1200, eligible: 884 },
      };
      let statusReads = 0, failed = false;
      await p.route('**/api/quark/library/status', route => {
        assert.equal(route.request().method(), 'GET');
        statusReads++;
        return route.fulfill(failed ? { status: 503, json: { error: '模拟片库状态暂不可读取' } } : { json: status });
      });
      const films = Array.from({ length: 101 }, (_, i) => {
        const id = String(9600000 + i);
        return { ...cloudMovie, id, key: `quark-library:${id}`, title: `片库数量样例 ${i + 1}` };
      });
      await p.route('**/api/quark/library?*', route => {
        const query = new URL(route.request().url()).searchParams, page = Number(query.get('page')), country = query.get('country') || '';
        const rows = country === '日本' ? films.slice(0, 1) : films;
        return route.fulfill({ json: { country, items: rows.slice((page - 1) * 100, page * 100), hasMore: page * 100 < rows.length,
          facets: { genres: quarkMovieGenres, years: ['2025'], countries: quarkCountries }, errors: [] } });
      });
      const count = p.locator('#quark-catalog-count[role="status"]');
      const results = p.locator('#quark-library-results'), cards = results.locator('.media-card');
      const poster = number => results.getByRole('button', { name: `查看 片库数量样例 ${number}`, exact: true });
      await p.locator('nav a[href="#quark"]').click();
      await poster(100).waitFor();
      await until(() => count.textContent().then(text => text === catalogLabel), '影院标题显示汇总片库数量');
      assert.equal(await count.evaluate(el => el.previousElementSibling?.textContent), '夸克影院');
      await p.getByRole('navigation', { name: '夸克影院顶部分页', exact: true }).getByRole('button', { name: '下一页', exact: true }).click();
      await poster(101).waitFor();
      assert.equal(await count.textContent(), catalogLabel, '翻页不改变片库总数');
      await filterTag(quarkFilter(p, '制片国家/地区'), '日本').click();
      await poster(1).waitFor();
      assert.equal(await cards.count(), 1);
      await until(() => count.textContent().then(text => text === catalogLabel), '筛选结果数不替代片库总数');

      await p.locator('nav a[href="#settings"]').click();
      const panel = await openSettingsSection(p, '夸克片库收录进度');
      assert.equal(await panel.getAttribute('id'), 'quark-catalog-status');
      await until(() => panel.locator('.settings-summary-info').textContent().then(text => text === catalogLabel), '资源设置显示同一片库总数');
      await panel.getByRole('heading', { name: '豆瓣目录', exact: true }).waitFor();
      await panel.getByRole('heading', { name: '奈飞片库（TMDB / JustWatch）', exact: true }).waitFor();
      await panel.getByText(/已完成 3\/17 个地区/).waitFor();
      await panel.getByRole('heading', { name: '全球电影目录（TMDB）', exact: true }).waitFor();
      await panel.getByText(/已检查 1,200\/1,282,207 条候选.*资料齐全 884 部/).waitFor();
      const category = name => panel.getByRole('listitem').filter({ hasText: name });
      assert.match(await category('电影').innerText(), /1,234 部\s+已就绪/);
      assert.match(await category('电视剧').innerText(), /正在收录/);
      assert.match(await category('动漫').innerText(), /等待收录/);
      assert.match(await category('综艺').innerText(), /等待重试/);
      assert.match(await category('漫剧').innerText(), /已就绪/);
      status.douban.syncing = false;
      status.douban.categories.tv = { state: 'ready', updatedAt };
      Object.assign(status.netflix, { syncing: false, completed: 17, updatedAt });
      Object.assign(status.expanded, { checked: 1234, eligible: 912 });
      await p.clock.fastForward(15000);
      await until(() => category('电视剧').innerText().then(value => value.includes('已就绪')), '资源设置轮询后显示豆瓣完成状态');
      await panel.getByText(/已完成 17\/17 个地区.*上次完成同步/).waitFor();
      await panel.getByText(/已检查 1,234\/1,282,207 条候选.*资料齐全 912 部/).waitFor();
      assert.match(await category('电视剧').innerText(), /上次成功检查/);

      await p.locator('nav a[href="#home"]').click();
      await p.locator('#browse-results').waitFor();
      const readsBeforeLeaving = statusReads;
      await p.clock.fastForward(60000);
      assert.equal(statusReads, readsBeforeLeaving, '离开片库及设置后停止状态轮询');
      failed = true;
      const failure = p.waitForResponse(response => response.url().endsWith('/api/quark/library/status') && response.status() === 503);
      await p.locator('nav a[href="#quark"]').click();
      await poster(1).waitFor();
      assert.equal(await cards.count(), 1, '切回影院仍保留日本筛选');
      await failure;
      await until(() => count.textContent().then(text => text === '收录数量暂不可用'), '状态接口故障时仍可浏览影片，不显示假零');
    });
    console.log('PASS 夸克影院片库总数、资源设置豆瓣与奈飞进度、轮询及状态接口故障');
  }

  async function verifyTabMemory() {
    const firstError = errors.length, previous = app.store.get('history', summary.key);
    for (const tv of [false, true]) await withCloudFixture(async open => {
      app.store.setConfig({ ...app.store.config(), sources: ['first', 'second'].map(id => ({ id, name: id, api: `https://api.example.com/${id}`, enabled: true })) });
      app.store.save('favorites', cloudFilm);
      app.store.save('history', { ...cloudFilm, episode: 0, position: 5, duration: 1200 });
      const { page: p } = await open({ tv, hash: '#quark?category=tv&year=2025', viewport: { width: 1280, height: 720 } });
      const nav = async name => {
        const link = p.locator(`nav a[href="#${name}"]`);
        if (tv) { await link.focus(); await p.keyboard.press('Enter'); } else await link.click();
        await p.locator(`nav a[href="#${name}"].active`).waitFor();
        await p.locator('#content[aria-busy="false"]').waitFor();
      };
      const poster = p.locator('#quark-library-results .poster-link').first();
      await poster.waitFor();
      const listUrl = p.url(), reads = quarkCount('/api/quark/library');
      await poster.evaluate(el => { el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'center' }); });
      const top = await poster.evaluate(el => el.getBoundingClientRect().top);
      await p.keyboard.press('Enter');
      const episode = p.locator('select[aria-label="夸克当前集数"]');
      await episode.evaluate(el => { el.value = '1'; el.dispatchEvent(new Event('change', { bubbles: true })); });
      const files = p.locator('select[aria-label="夸克视频文件"] option[value="file-2"]');
      await files.waitFor({ state: 'attached' });
      const prepares = quarkCount('/api/quark/prepare'), plays = quarkCount('/api/quark/playback');
      quarkSettings.autoSave = true;
      const back = p.getByRole('button', { name: '返回夸克影院', exact: true });
      await back.focus();
      await nav('home');
      await nav('quark');
      await files.waitFor({ state: 'attached' });
      assert.equal(await episode.inputValue(), '1', '切回影片时保留未播放的集数');
      assert.equal(await back.evaluate(el => el === document.activeElement), true, '恢复详情操作焦点');
      assert.equal(quarkCount('/api/quark/prepare'), prepares, '切回详情不会触发自动转存');
      assert.equal(quarkCount('/api/quark/playback'), plays);
      assert.equal(await p.locator('video').count(), 0);
      if (tv) await p.keyboard.press('Escape'); else await back.click();
      await p.waitForURL(listUrl);
      await until(() => poster.evaluate((el, previous) => el === document.activeElement && Math.abs(el.getBoundingClientRect().top - previous) <= 2, top), '恢复夸克列表海报和滚动位置');
      assert.equal(quarkCount('/api/quark/library'), reads, '跨栏目保留已加载目录');
      await nav('favorites');
      await p.getByLabel('筛选我的收藏').fill('2025');
      await nav('history');
      await p.getByLabel('筛选观看记录').fill(cloudFilm.title);
      await nav('favorites');
      assert.equal(await p.getByLabel('筛选我的收藏').inputValue(), '2025');
      await p.goBack();
      assert.equal(await p.getByLabel('筛选观看记录').inputValue(), cloudFilm.title, '浏览器后退恢复前一栏筛选');
      await nav('search');
      const input = p.getByLabel('影片名称', { exact: true });
      await input.fill('星海'); await input.press('Enter');
      await p.getByRole('button', { name: '播放 星海旅途', exact: true }).click();
      await p.locator('video').waitFor();
      const started = playerRequests.length;
      await nav('home');
      assert.equal(await p.locator('video').count(), 0);
      await nav('search');
      await p.getByRole('button', { name: '返回搜索结果', exact: true }).click();
      assert.equal(await input.inputValue(), '星海');
      assert.equal(playerRequests.length, started, '恢复搜索详情不自动播放');
      await p.locator('#logout').click();
      await p.locator('#password').fill('browser-test-password');
      await p.locator('#login-form button').click();
      await p.locator('#app-view').waitFor();
      await nav('search');
      assert.equal(await input.inputValue(), '');
      await nav('history');
      assert.equal(await p.getByLabel('筛选观看记录').inputValue(), '');
      await nav('quark');
      assert.equal(await p.locator('.category-tabs .selected').innerText(), '电影');
      if (previous) app.store.save('history', previous); else app.store.remove('history', summary.key);
      console.log('PASS ' + (tv ? 'TV' : '桌面') + ' 分栏返回详情、集数、列表筛选与焦点、浏览器后退、停止播放、不重复转存和注销清理');
    });
    assert.deepEqual(errors.slice(firstError), []);
  }

  async function verifyQuarkReturnState() {
    await withCloudFixture(async open => {
      const { page: p } = await open({ hash: '#quark', viewport: { width: 1920, height: 900 } });
      const films = Array.from({ length: 220 }, (_, index) => {
        const id = String(9300000 + index);
        return { ...cloudMovie, id, key: `quark-library:${id}`, title: `影院回返样例 ${index + 1}` };
      });
      const requests = [];
      const facets = { genres: quarkMovieGenres, years: ['2025', '2024'], countries: quarkCountries };
      await p.route('**/api/quark/library?*', route => {
        const query = new URL(route.request().url()).searchParams;
        if (query.get('genre') !== '动作' || query.get('country') !== '日本') return route.fallback();
        assert.equal(query.has('subtitles'), false);
        requests.push(Object.fromEntries(query));
        const page = Number(query.get('page'));
        return route.fulfill({ json: { items: films.slice((page - 1) * 50, page * 50), hasMore: page < 5, facets, errors: [] } });
      });
      const target = films[145];
      await p.route('**/api/quark/library/detail?*', route => new URL(route.request().url()).searchParams.get('id') === target.id
        ? route.fulfill({ json: target }) : route.fallback());
      const filters = new URLSearchParams({ category: 'movie', genre: '动作', year: '2025', country: '日本', sort: 'score' });
      const hash = `#quark?${filters}`;
      await p.evaluate(hash => { location.hash = hash; }, hash);
      await p.getByRole('button', { name: `查看 ${films[97].title}`, exact: true }).waitFor();
      const pager = p.getByRole('navigation', { name: '夸克影院分页', exact: true });
      const topPager = p.getByRole('navigation', { name: '夸克影院顶部分页', exact: true });
      const more = pager.getByRole('button', { name: '下一页', exact: true }), previous = pager.getByRole('button', { name: '上一页', exact: true });
      const topMore = topPager.getByRole('button', { name: '下一页', exact: true });
      const backToTop = p.getByRole('button', { name: '回到顶部', exact: true });
      const cards = p.locator('#quark-library-results .media-card');
      const titles = cards.locator('.card-title');
      const expectTitles = async (first, end) => {
        const expected = films.slice(first, end).map(item => item.title);
        await until(async () => {
          const actual = await titles.allTextContents();
          return actual.length === expected.length && actual[0] === expected[0] && actual.at(-1) === expected.at(-1);
        }, `完整显示第 ${first + 1} 到 ${end} 部影片`);
        assert.deepEqual(await titles.allTextContents(), expected);
      };
      await expectTitles(0, 98);
      const [lastCategory, top, firstCard, bottom] = await Promise.all([
        p.locator('.category-tabs button').last().boundingBox(), topPager.boundingBox(), cards.first().boundingBox(), pager.boundingBox(),
      ]);
      assert.ok(top && lastCategory && firstCard && bottom && top.x >= lastCategory.x + lastCategory.width - 1
        && Math.abs(top.y + top.height / 2 - lastCategory.y - lastCategory.height / 2) <= 2
        && top.y + top.height <= firstCard.y && bottom.y > firstCard.y, '桌面顶部分页与分类同行靠右，底部分页仍在列表后');
      async function assertPage(number) {
        const label = `第 ${number} 页`;
        assert.equal(await topPager.getByRole('status').textContent(), label);
        assert.ok(await pager.getByText(label, { exact: true }).isVisible(), '顶底页码保持一致');
      }
      await assertPage(1);
      assert.equal(await pager.getByRole('status').count(), 0, '页码变更只由顶部分页播报');
      assert.ok(await previous.isDisabled());
      assert.ok(await topPager.getByRole('button', { name: '上一页', exact: true }).isDisabled());
      await topMore.click();
      await expectTitles(98, 196);
      await assertPage(2);
      const selected = p.getByRole('button', { name: `查看 ${target.title}`, exact: true });
      await p.evaluate(() => document.addEventListener('click', event => {
        if (event.target.closest('#quark-library-results .poster-link')) window.quarkOpeningScroll = window.scrollY;
      }, true));
      for (const browserBack of [false, true]) {
        await selected.click();
        await p.getByRole('heading', { level: 2, name: target.title, exact: true }).waitFor();
        assert.ok(await backToTop.isHidden(), '悬浮按钮只出现在夸克影院列表');
        assert.ok(await p.evaluate(() => window.quarkOpeningScroll > 200), '从滚动后的第二批影片打开详情');
        if (browserBack) await p.goBack();
        else await p.getByRole('button', { name: '返回夸克影院', exact: true }).click();
        await p.waitForURL(`**/${hash}`);
        await until(() => selected.evaluate(el => el === document.activeElement && Math.abs(window.scrollY - window.quarkOpeningScroll) <= 2), '恢复海报焦点及打开详情前的滚动位置');
        await expectTitles(98, 196);
        await assertPage(2);
        assert.deepEqual(requests.map(row => row.page), ['1', '2', '3', '4'], '返回不重新请求已经加载的目录页');
      }
      await p.setViewportSize({ width: 390, height: 844 });
      await expectTitles(99, 198);
      await p.evaluate(() => window.scrollTo(0, 1200));
      await backToTop.waitFor();
      assert.ok(await backToTop.evaluate(button => {
        const bounds = button.getBoundingClientRect(), nav = document.querySelector('.sidebar').getBoundingClientRect();
        return getComputedStyle(button).position === 'fixed' && bounds.top >= 0 && bounds.bottom <= nav.top
          && bounds.left >= 0 && bounds.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth + 1;
      }), '手机悬浮按钮位于底部导航上方，页面无横向溢出');
      await backToTop.click();
      const activeCategory = p.locator('.category-tabs button[aria-pressed="true"]');
      await until(() => activeCategory.evaluate(button => Math.abs(window.scrollY) <= 2 && document.activeElement === button), '回到顶部并聚焦当前分类');
      await backToTop.waitFor({ state: 'hidden' });
      await assertPage(2);
      await expectTitles(99, 198);
      assert.deepEqual(requests.map(row => row.page), ['1', '2', '3', '4'], '回到顶部保留已加载影片且不重查');
      await more.click();
      await p.getByRole('button', { name: `查看 ${films.at(-1).title}`, exact: true }).waitFor();
      await assertPage(3);
      assert.deepEqual(requests.map(row => row.page), ['1', '2', '3', '4', '5'], '返回后从原分页继续');
      await expectTitles(198, 220);
      assert.ok(await more.isDisabled() && await topMore.isDisabled());
      await previous.click(); await selected.waitFor();
      await assertPage(2);
      assert.equal(requests.length, 5, '上一页直接显示已读取影片');
      await p.evaluate(() => {
        window.quarkResizeSuppressed = false;
        window.addEventListener('resize', event => {
          window.quarkResizeSuppressed = true;
          event.stopImmediatePropagation();
        }, { capture: true });
      });
      await p.setViewportSize({ width: 1440, height: 900 });
      await expectTitles(96, 192);
      await assertPage(2);
      assert.ok(await p.evaluate(() => window.quarkResizeSuppressed), '缺少普通窗口缩放回调时仍按实际列数重新分页');
      assert.equal(requests.length, 5, '从窄屏调宽只重排已经读取的影片');
      await filterTag(quarkFilter(p, '上映年份'), '2024').click();
      await until(() => requests.at(-2)?.year === '2024' && requests.at(-2)?.page === '1' && topPager.getByRole('status').textContent().then(text => text === '第 1 页'), '更改筛选后开启新目录');
    });
    console.log('PASS 夸克影院顶底分页同步、手机回到顶部、返回时恢复筛选和分页以及滚动焦点');
  }

  async function verifyQuarkChronology() {
    await withCloudFixture(async open => {
      const { page: p } = await open({ hash: '#home', viewport: { width: 1200, height: 900 } });
      const revision = '364f2b4c-f152-42fb-acef-ddabf934713f';
      const films = Array.from({ length: 201 }, (_, i) => {
        const id = String(9400000 + i);
        return { ...cloudMovie, id, key: `quark-library:${id}`, title: `上映顺序样例 ${i + 1}`, year: '2026',
          genres: [i === 0 ? '青春' : '动作'], releaseDate: new Date(Date.UTC(2026, 10, 28 - i)).toISOString().slice(0, 10), catalogOrder: [i, ''] };
      });
      const requests = [];
      await p.route('**/api/quark/library?*', route => {
        const query = new URL(route.request().url()).searchParams, page = Number(query.get('page'));
        assert.equal(query.get('sort'), 'release');
        requests.push({ page, revision: query.get('catalogRevision'), genre: query.get('genre') });
        const genre = quarkMovieGenres.includes(query.get('genre')) ? query.get('genre') : '';
        if (requests.length === 1 || genre === '青春' && requests.filter(row => row.genre === genre).length === 1) {
          return route.fulfill({ json: { indexing: true, genre } });
        }
        if (page === 3) return route.fulfill({ status: 409, json: { error: '上映时间排序的片库已更新，请重新加载。' } });
        const matching = genre ? films.filter(item => item.genres.includes(genre)) : films;
        return route.fulfill({ json: { items: matching.slice((page - 1) * 100, page * 100), hasMore: page * 100 < matching.length,
          genre, catalogRevision: revision, sortLabel: '按上映时间从新到旧', facets: { genres: quarkMovieGenres, years: ['2026'], countries: quarkCountries }, errors: [] } });
      });
      await p.evaluate(() => { location.hash = '#quark?category=movie&sort=release&genre=纪录片'; });
      const results = p.locator('#quark-library-results'), titles = results.locator('.card-title');
      const genre = quarkFilter(p, '影片类型');
      const top = p.getByRole('navigation', { name: '夸克影院顶部分页', exact: true });
      const next = top.getByRole('button', { name: '下一页', exact: true });
      const expectPage = async (page, first, end) => {
        await top.getByText(`第 ${page} 页`, { exact: true }).waitFor();
        assert.deepEqual(await titles.allTextContents(), films.slice(first, end).map(item => item.title));
      };
      await results.getByText('正在整理片库，完成后会自动显示影片…', { exact: true }).waitFor();
      await expectPage(1, 0, 100);
      assert.equal(await filterTag(genre, '全部类型').getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await genre.getByRole('button').allTextContents(), ['全部类型', ...quarkMovieGenres], '电影类型按指定顺序显示，旧类型从选项与筛选移除');
      assert.equal(await p.locator('p.filter-note').textContent(), '按上映时间从新到旧');
      await next.click();
      await expectPage(2, 100, 200);
      await next.click();
      await results.getByText('上映时间排序的片库已更新，请重新加载。', { exact: true }).waitFor();
      assert.ok(await next.isDisabled());
      await expectPage(2, 100, 200);
      assert.deepEqual(requests, [
        { page: 1, revision: null, genre: '纪录片' },
        { page: 1, revision: null, genre: '' },
        { page: 2, revision, genre: '' },
        { page: 3, revision, genre: '' },
      ]);
      await results.getByRole('button', { name: '重新加载', exact: true }).click();
      await until(() => requests.length === 5, '重载从第一页请求新快照');
      await expectPage(1, 0, 100);
      assert.equal(requests[4].revision, null);
      await filterTag(genre, '青春').click();
      await results.getByText('正在整理片库，完成后会自动显示影片…', { exact: true }).waitFor();
      await expectPage(1, 0, 1);
      assert.equal(await filterTag(genre, '青春').getAttribute('aria-pressed'), 'true');
      assert.deepEqual(requests.slice(5), [{ page: 1, revision: null, genre: '青春' }, { page: 1, revision: null, genre: '青春' }]);
    });
    console.log('PASS 夸克影院上映排序快照准备、首次分页前排序、类型规范化及快照过期重载');
  }

  async function verifyQuarkIndexWait() {
    await withCloudFixture(async open => {
      const { page: p } = await open({ hash: '#quark' });
      await p.getByRole('button', { name: '查看 夸克下一页样例', exact: true }).waitFor();
      await p.clock.install();
      const countries = quarkFilter(p, '制片国家/地区'), genres = quarkFilter(p, '影片类型');
      const results = p.locator('#quark-library-results');
      const preparing = results.getByText('正在整理片库，完成后会自动显示影片…', { exact: true });
      const unavailable = results.getByRole('heading', { name: '夸克影院暂时不可用', exact: true });
      const canada = [], usSciFi = [];
      let canadaReady = false, usReady = false;
      const facets = { genres: quarkMovieGenres, years: ['2026'], countries: quarkCountries };
      await p.route('**/api/quark/library?*', route => {
        const query = new URL(route.request().url()).searchParams;
        const country = query.get('country'), genre = query.get('genre') || '';
        if (country === '加拿大') {
          canada.push([query.get('page'), query.get('catalogRevision'), query.get('snapshot')]);
          if (!canadaReady) return route.fulfill({ json: { country, genre, indexing: true, facets } });
          return route.fulfill({ json: { country, genre, items: [{ ...cloudMovie, title: '加拿大目录样例', countries: [country] }],
            hasMore: false, catalogRevision: '364f2b4c-f152-42fb-acef-ddabf934713f', facets, errors: [] } });
        }
        if (country === '美国' && genre === '科幻') {
          usSciFi.push([query.get('page'), query.get('sort'), query.get('snapshot'), query.get('year') || '']);
          if (usReady) return route.fulfill({ json: { country, genre, items: [{ ...cloudMovie, title: '美国科幻预热样例', year: '2026', genres: [genre], countries: [country] }],
            hasMore: false, catalogRevision: 'd1db0b09-773f-47d7-afce-7af53dd94d58', facets, errors: [] } });
          return route.fulfill({ json: { country, genre, indexing: true, facets } });
        }
        if (country === '德国') return route.fulfill({ json: { unavailable: true, items: [], errors: ['模拟来源暂不可读取'], facets } });
        return route.fallback();
      });
      await filterTag(countries, '加拿大').click();
      await until(async () => canada.length >= 7 || await unavailable.isVisible(), '加拿大目录超过旧轮询上限后仍在准备', 20000);
      assert.ok(canada.length >= 7);
      assert.ok(await preparing.isVisible() && await unavailable.isHidden());
      const pendingPolls = canada.length;
      canadaReady = true;
      await results.getByRole('button', { name: '查看 加拿大目录样例', exact: true }).waitFor();
      assert.ok(canada.length > pendingPolls);
      assert.deepEqual(canada, Array.from({ length: canada.length }, () => ['1', null, '1']), '无需重载便自动取得同一页的目录');
      await preparing.waitFor({ state: 'hidden' });
      await filterTag(countries, '美国').click();
      await filterTag(genres, '科幻').click();
      await preparing.waitFor();
      await p.locator('nav a[href="#home"]').click();
      await p.locator('#browse-results').waitFor();
      const polls = usSciFi.length;
      assert.ok(polls > 0);
      assert.deepEqual(usSciFi, Array.from({ length: polls }, () => ['1', 'latest-hot', '1', '']));
      await p.clock.fastForward(10000);
      assert.equal(usSciFi.length, polls, '离开夸克影院后不再轮询美国科幻目录');
      assert.ok(await preparing.isHidden());
      usReady = true;
      await p.evaluate(() => { location.hash = '#quark?category=movie&country=美国&genre=科幻'; });
      await results.getByRole('button', { name: '查看 美国科幻预热样例', exact: true }).waitFor();
      assert.deepEqual(usSciFi.slice(polls), [['1', 'latest-hot', '1', '']], '返回已预热的国家类型，默认排序只读一次准备好的目录');
      assert.ok(await preparing.isHidden());
      await filterTag(quarkFilter(p, '上映年份'), '2026').click();
      await until(() => usSciFi.length > polls + 1, '更改上映年份后读取预热目录');
      await filterTag(quarkFilter(p, '影片排序'), '高分好评').click();
      await until(() => usSciFi.at(-1)?.[1] === 'score', '高分排序也使用预热目录');
      await results.getByRole('button', { name: '查看 美国科幻预热样例', exact: true }).waitFor();
      assert.deepEqual(usSciFi.slice(polls + 1), [['1', 'latest-hot', '1', '2026'], ['1', 'score', '1', '2026']]);
      await p.evaluate(() => { location.hash = '#quark?category=movie&country=德国'; });
      await unavailable.waitFor();
      assert.ok(await results.getByText('模拟来源暂不可读取', { exact: true }).isVisible());
      assert.ok(await preparing.isHidden(), '真实来源故障仍显示错误');
    });
    console.log('PASS 夸克影院索引持续准备、自动展示结果、离开停止轮询、预热后重开和来源错误反馈');
  }

  async function verifyQuarkScopeExpansion() {
    await withCloudFixture(async open => {
      for (const paged of [false, true]) {
        const { page: p } = await open({ hash: '#home', clock: true, viewport: { width: 1200, height: 900 } });
        const initial = '364f2b4c-f152-42fb-acef-ddabf934713f', expanded = 'd1db0b09-773f-47d7-afce-7af53dd94d58';
        const country = '美国', genre = '科幻';
        const film = (id, title) => ({ ...cloudMovie, id, key: `quark-library:${id}`, title, countries: [country], genres: [genre] });
        const cached = Array.from({ length: paged ? 101 : 1 }, (_, i) => film(String(9401000 + i), `美国科幻缓存样例 ${i + 1}`));
        const added = film('9401999', '美国科幻补充样例');
        const facets = { genres: quarkMovieGenres, years: ['2026'], countries: quarkCountries };
        const requests = [];
        let finished = false;
        await p.route('**/api/quark/library?*', route => {
          const query = new URL(route.request().url()).searchParams;
          if (query.get('country') !== country || query.get('genre') !== genre) return route.fallback();
          const page = Number(query.get('page')), revision = query.get('catalogRevision'), status = query.get('scopeStatus');
          requests.push([page, revision, status, query.get('sort'), query.get('snapshot')]);
          if (status) {
            finished = true;
            return route.fulfill({ json: { catalogRevision: initial, scopePending: false, scopeUpdated: true } });
          }
          const useExpanded = finished && !revision, rows = useExpanded ? [added, ...cached] : cached;
          return route.fulfill({ json: { country, genre, items: rows.slice((page - 1) * 100, page * 100), hasMore: page * 100 < rows.length,
            catalogRevision: useExpanded ? expanded : initial, scopePending: !useExpanded, facets, errors: [] } });
        });
        await p.evaluate(() => { location.hash = '#quark?category=movie&country=美国&genre=科幻'; });
        const results = p.locator('#quark-library-results');
        const pager = p.getByRole('navigation', { name: '夸克影院顶部分页', exact: true });
        await results.getByRole('button', { name: '查看 美国科幻缓存样例 1', exact: true }).waitFor();
        await p.getByText('正在后台补查更多符合条件的影片…', { exact: true }).waitFor();
        assert.equal(requests.length, 1, '展示缓存不等待背景补查');
        if (paged) {
          await pager.getByRole('button', { name: '下一页', exact: true }).click();
          await results.getByRole('button', { name: '查看 美国科幻缓存样例 101', exact: true }).waitFor();
        } else await p.evaluate(() => window.scrollTo(0, 0));
        await p.clock.fastForward(4000);
        const refresh = p.getByRole('button', { name: '查看新补充的影片', exact: true });
        if (paged) {
          await refresh.waitFor();
          assert.equal(await pager.getByRole('status').textContent(), '第 2 页');
          assert.ok(await results.getByRole('button', { name: '查看 美国科幻缓存样例 101', exact: true }).isVisible());
          assert.equal(requests.length, 3, '翻页后补查完成不会自动换版本');
          await refresh.click();
        }
        await results.getByRole('button', { name: '查看 美国科幻补充样例', exact: true }).waitFor();
        assert.deepEqual(requests, [
          [1, null, null, 'latest-hot', '1'],
          ...(paged ? [[2, initial, null, 'latest-hot', '1']] : []),
          [1, initial, '1', 'latest-hot', '1'],
          [1, null, null, 'latest-hot', '1'],
        ], '状态查询只读旧版本，展示新增片目时才取得新版本');
      }
    });
    console.log('PASS 夸克影院后台补查保留旧片目、首页自动补充、翻页后手动换版本');
  }

  async function verifyQuarkMotionComics() {
    await withCloudFixture(async open => {
      const { page: p } = await open({ hash: '#quark' });
      const item = (id, title, category, year = '2025', type = 'series') => ({ ...cloudFilm, id, key: `quark-library:${id}`, title, category, year, type });
      const series = (row, name, seasonLabel) => ({ ...row, seriesKey: name.replace(/\s+/g, ''), seriesTitle: name, seasonLabel });
      const first = series(item('9100000', '远星档案 第一季', 'anime'), '远星档案', '第一季');
      const firstPage = [first, ...Array.from({ length: 28 }, (_, index) => item(String(9100001 + index), `动漫分页样例 ${index + 1}`, 'anime'))];
      const season = series(item('9100030', '远星档案 第二季', 'anime', '2026'), '远星档案', '第二季');
      const edition = series(item('9100031', '远星档案 重制版 第二季', 'anime'), '远星档案 重制版', '第二季');
      const older = item('9100032', firstPage[1].title, 'anime', '2024'), movie = item('9100033', first.title, 'anime', '2025', 'movie');
      const comic = series(item('9200000', '星船日志 第七季', 'motion-comic'), '星船日志', '第七季');
      const comicSeason = series(item('9200002', '星船日志第八季', 'motion-comic', '2026'), '星船日志', '第八季');
      const requests = [];
      await p.route('**/api/quark/library?*', route => {
        const params = new URL(route.request().url()).searchParams;
        const category = params.get('category'), page = Number(params.get('page'));
        if (category !== 'anime' && category !== 'motion-comic') return route.fallback();
        requests.push(Object.fromEntries(params));
        const items = category === 'anime' ? page === 1 ? firstPage : [series(item('9100029', '远星档案　第一季', category), '远星档案', '第一季'), season, edition, older, movie]
          : page === 1 ? [comic] : [series(item('9200001', '星船 日志第七季', category), '星船日志', '第七季'), comicSeason];
        return route.fulfill({ json: { items, hasMore: page === 1, updatedAt: Date.UTC(2026, 10, 27), coverageRegions: ['JP'],
          facets: { genres: ['动画'], countries: quarkCountries, years: ['2025'] }, errors: [] } });
      });
      const filters = new URLSearchParams({ category: 'anime', country: '中国', sort: 'score' });
      await p.evaluate(hash => { location.hash = hash; }, `#quark?${filters}`);
      const cards = p.locator('#quark-library-results .card-title');
      await until(() => cards.count().then(count => count === 32), '动漫跨来源页聚合且保留同名不同年份及类型');
      assert.deepEqual(await cards.allTextContents(), [...firstPage, edition, older, movie].map(row => row.title));
      const firstCard = p.locator('#quark-library-results article').first();
      const picker = firstCard.locator('.card-seasons');
      assert.equal(await firstCard.getAttribute('data-focus-scope'), `film:${first.key}`, '按季合并后保留在先的播放标识');
      await picker.locator('summary').click();
      assert.deepEqual(await picker.getByRole('button').allTextContents(), ['第一季 · 2025', '第二季 · 2026'], '同季重复片目去重并保留不同季');
      assert.ok(await p.getByRole('navigation', { name: '夸克影院分页', exact: true }).getByRole('button', { name: '下一页', exact: true }).isDisabled(), '源已结束时分页禁用下一页');
      const tab = p.locator('.category-tabs').getByRole('button', { name: '动态漫 / AI 漫剧', exact: true });
      await tab.click();
      await p.getByRole('button', { name: `查看 ${comic.title}`, exact: true }).waitFor();
      const selected = requests.filter(row => row.category === 'motion-comic');
      assert.deepEqual(selected.map(row => [row.page, row.platform, row.subtitles, row.country, row.sort]),
        [['1', 'all', undefined, '中国', 'score'], ['2', 'all', undefined, '中国', 'score']]);
      assert.deepEqual(await cards.allTextContents(), [comic.title]);
      assert.equal(await tab.getAttribute('aria-pressed'), 'true');
      await p.setViewportSize({ width: 390, height: 844 });
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, '第五个分类不造成手机横向溢出');
      await p.route('**/api/quark/library/detail?*', route => new URL(route.request().url()).searchParams.get('id') === comicSeason.id
        ? route.fulfill({ json: comicSeason }) : route.fallback());
      await p.setViewportSize({ width: 1280, height: 720 });
      await p.evaluate(() => { localStorage.setItem('vipvideo-tv-mode', 'tv'); });
      await p.reload();
      const summary = p.locator('#quark-library-results .card-seasons summary');
      await summary.focus(); await p.keyboard.press('Enter');
      const eighth = p.getByRole('button', { name: '第八季 · 2026', exact: true });
      await eighth.waitFor();
      await p.keyboard.press('ArrowDown'); await p.keyboard.press('ArrowDown');
      assert.ok(await eighth.evaluate(el => el === document.activeElement), '电视遥控可打开合并卡片的季数选项并移到第八季');
      const beforeReturn = requests.length, scroll = await p.evaluate(() => window.scrollY);
      await p.keyboard.press('Enter');
      await p.waitForURL(`**/#quark-detail?id=${comicSeason.id}`);
      await p.getByRole('heading', { name: comicSeason.title, exact: true }).waitFor();
      await p.keyboard.press('Escape');
      await until(() => eighth.evaluate(el => el === document.activeElement && el.closest('details').open), '电视返回恢复展开的选季列表与原季数焦点');
      assert.ok(Math.abs(await p.evaluate(() => window.scrollY) - scroll) <= 2, '电视返回恢复滚动位置');
      assert.equal(requests.length, beforeReturn, '电视返回无需重新读取列表');
    });
    console.log('PASS 夸克影院动态漫/AI漫剧分类和动漫跨页按季合并、30部批次、独立版与播放标识、筛选、手机布局和电视选季');
  }

  async function verifyQuarkSearchRetry() {
    await withCloudFixture(async open => {
      Object.assign(quarkSettings, { configured: false, enabled: false, account: { connected: false } }); quarkMode = 'search-empty';
      const { page: p } = await open(); const panel = p.locator('#quark-resources'); await panel.getByText(/API 返回非 JSON/).waitFor();
      await panel.getByRole('button', { name: '连接夸克账号', exact: true }).waitFor(); const count = quarkCount('/api/quark/resources'); quarkMode = 'webm';
      await panel.getByRole('button', { name: '重试搜索', exact: true }).click(); await p.getByLabel('夸克视频文件', { exact: true }).locator('option[value="file-1"]').waitFor({ state: 'attached' });
      assert.equal(quarkCount('/api/quark/resources'), count + 1); await p.getByLabel('夸克视频文件', { exact: true }).selectOption('file-1'); assert.equal(await panel.getByRole('button', { name: '转存所选单集', exact: true }).isDisabled(), true);
      const google = new URL(await panel.getByRole('link', { name: '用浏览器查 Google ↗', exact: true }).getAttribute('href')); assert.equal(google.searchParams.get('q'), `${cloudFilm.title} ${cloudFilm.year} 夸克 网盘`); assert.equal(google.searchParams.get('tbs'), 'sbd:1'); assert.equal(google.searchParams.get('hl'), 'zh-CN'); assert.equal(google.searchParams.has('udm'), false); assert.equal(google.searchParams.has('num'), false);
      await panel.getByText(/找到新增3条可用分享/).waitFor();
      const retry = quarkRequests.filter(row => row.path === '/api/quark/resources').at(-1);
      assert.equal(retry.query.web, '1'); assert.equal(retry.query.restart, '1');
      await panel.getByRole('button', { name: '查找更多公开资源', exact: true }).click();
      await panel.getByText(/本轮未发现新增可用资源/).waitFor();
      assert.equal(quarkCount('/api/quark/resources'), count + 2, '更多搜索请求下一批，重复分享不计作新增');
      assert.equal(await p.getByLabel('夸克视频文件', { exact: true }).inputValue(), 'file-1');
      assert.equal(await p.locator('video').count(), 0);
      console.log('PASS 未连接账号仍查匿名分享/文件、失败可手动重试和更多搜索、Google日期参数；个人转存保持禁用且不加载播放器');
    });
  }

  async function verifyQuarkAutomaticWebFallback() {
    const fresh = { id: 'share-web', name: '补查确认的可用视频', url: 'https://pan.quark.cn/s/webfixture' };
    const pending = { resources: [], resourceSnapshot: true, pending: true, retryAfterMs: 500 };
    for (const reason of ['暂未找到分享', '已隐藏 2 条当前无法读取或不含视频的分享']) {
      await withCloudFixture(async open => {
        quarkSettings.autoSave = true;
        const before = quarkRequests.length, prepares = quarkCount('/api/quark/prepare'), plays = quarkCount('/api/quark/playback');
        const reads = () => quarkRequests.slice(before).filter(row => row.path === '/api/quark/resources');
        quarkResourceReply = parsed => !parsed.searchParams.has('web')
          ? { resources: [], resourceSnapshot: true, reason }
          : parsed.searchParams.has('poll') ? { resources: [fresh], resourceSnapshot: true } : pending;
        const { page: p } = await open({ clock: true }), panel = p.locator('#quark-resources');
        await panel.getByText(/正在继续查找公开资源/).waitFor();
        assert.deepEqual(reads().map(row => [row.query.web, row.query.poll]), [[undefined, undefined], ['1', undefined]], reason);
        // A slow normal search and its follow-up can exceed the first 60 seconds.
        await p.clock.fastForward(reason.startsWith('已隐藏') ? 61500 : 500);
        await p.getByLabel('夸克视频文件', { exact: true }).locator('option[value="file-1"]').waitFor({ state: 'attached' });
        await until(() => panel.getByRole('button', { name: '查找更多公开资源', exact: true }).isEnabled(), '自动补查返回');
        assert.deepEqual(reads().map(row => [row.query.web, row.query.poll]), [[undefined, undefined], ['1', undefined], ['1', '1']]);
        await p.clock.fastForward(5000);
        assert.equal(reads().length, 3); assert.equal(quarkCount('/api/quark/prepare'), prepares); assert.equal(quarkCount('/api/quark/playback'), plays);
        assert.equal(await p.locator('video').count(), 0, '有账号和唯一匹配文件也不自动转存播放');
      });
    }
    await withCloudFixture(async open => {
      const before = quarkRequests.length;
      quarkResourceReply = { resources: [fresh], resourceSnapshot: true };
      const { page: p } = await open({ clock: true });
      await p.getByLabel('夸克视频文件', { exact: true }).locator('option[value="file-1"]').waitFor({ state: 'attached' });
      await p.clock.fastForward(60000);
      const reads = quarkRequests.slice(before).filter(row => row.path === '/api/quark/resources');
      assert.equal(reads.length, 1); assert.equal(reads[0].query.web, undefined, '已有可用资源不补查');
    });
    await withCloudFixture(async open => {
      const before = quarkRequests.length;
      quarkResourceReply = { ...pending, pending: false, validationPending: true };
      const { page: p } = await open({ clock: true });
      await p.locator('#quark-resources').getByText(/正在继续查找公开资源/).waitFor();
      assert.equal(quarkRequests.slice(before).filter(row => row.path === '/api/quark/resources').length, 1);
      quarkResourceReply = { resources: [fresh], resourceSnapshot: true };
      await p.clock.fastForward(500);
      await p.getByLabel('夸克视频文件', { exact: true }).locator('option[value="file-1"]').waitFor({ state: 'attached' });
      assert.ok(quarkRequests.slice(before).filter(row => row.path === '/api/quark/resources').every(row => !row.query.web), '核验未完成不提前补查');
    });
    await withCloudFixture(async open => {
      const before = quarkRequests.length;
      quarkResourceReply = { resources: [], resourceSnapshot: true, reason: '暂无可用视频' };
      const { page: p } = await open({ clock: true }), panel = p.locator('#quark-resources');
      await panel.getByText(/本轮未发现新增可用资源/).waitFor();
      const reads = () => quarkRequests.slice(before).filter(row => row.path === '/api/quark/resources');
      assert.deepEqual(reads().map(row => row.query.web), [undefined, '1']);
      await p.clock.fastForward(100000); assert.equal(reads().length, 2, '补查仍为零不循环');
      await panel.getByRole('button', { name: '查找更多公开资源', exact: true }).click();
      await until(() => reads().length === 3 && panel.getByRole('button', { name: '查找更多公开资源', exact: true }).isEnabled(), '手动更多完成');
      assert.equal(reads()[2].query.web, '1');
      await panel.getByRole('button', { name: '重试搜索', exact: true }).click();
      await until(() => reads().length === 4 && panel.getByRole('button', { name: '查找更多公开资源', exact: true }).isEnabled(), '手动重试直接刷新一次');
      assert.equal(reads()[3].query.web, '1');
      assert.deepEqual(reads().map(row => row.query.restart), [undefined, undefined, undefined, '1']);
    });
    for (const success of [true, false]) await withCloudFixture(async open => {
      const before = quarkRequests.length, prepares = quarkCount('/api/quark/prepare');
      quarkAssets.set(cloudAssetId('saved-expand', 'version-1'), { name: '已转存版本.mkv', body: { source: cloudFilm.source, id: cloudFilm.id, line: 0, episode: 0 } });
      let attempts = 0;
      const reads = () => quarkRequests.slice(before).filter(row => row.path === '/api/quark/resources');
      quarkResourceReply = url => {
        if (!url.searchParams.has('poll')) attempts++;
        if (attempts === 1 && !url.searchParams.has('poll')) return { resources: [], pending: true, hiddenCount: 17, retryAfterMs: 1500 };
        if (attempts === 2 && success) return { resources: [{ id: 'share-new', name: '当前片新增公开资源', url: 'https://pan.quark.cn/s/new123456' }] };
        return { resources: [], resourceSnapshot: true, hiddenCount: 30, reason: '已隐藏 30 条分享' };
      };
      const { page: p } = await open({ clock: true }), panel = p.locator('#quark-resources');
      await panel.getByRole('button', { name: '播放此文件', exact: true }).waitFor();
      assert.equal(reads().length, 0);
      const summary = panel.locator('.quark-discovery > summary');
      await summary.click();
      await panel.getByText(/已排除 17 条不可用分享/).waitFor();
      await p.clock.fastForward(1600);
      await panel.getByText(success ? /找到新增1条可用分享/ : /未找到可用版本，已检查 30 条分享/).waitFor();
      if (success) assert.equal(await p.getByLabel('夸克分享资源', { exact: true }).isVisible(), true);
      await summary.click(); await summary.click(); await p.clock.fastForward(100000);
      assert.deepEqual(reads().map(row => row.query.poll), [undefined, '1', undefined]);
      assert.ok(reads().every(row => row.query.web === '1' && !row.query.qas && !row.query.restart));
      assert.equal(quarkCount('/api/quark/prepare'), prepares);
    });
    await withCloudFixture(async open => {
      const prepares = quarkCount('/api/quark/prepare');
      quarkAssets.set(cloudAssetId('saved-search', 'version-1'), { name: '已转存版本.mkv', body: { source: cloudFilm.source, id: cloudFilm.id, line: 0, episode: 0 } });
      const { page: p } = await open(), panel = p.locator('#quark-resources');
      await panel.getByRole('button', { name: '播放此文件', exact: true }).click();
      await until(() => p.locator('video').evaluate(v => v.readyState >= 2).catch(() => false), '播放已转存文件');
      const plays = quarkCount('/api/quark/playback');
      quarkResourceReply = { resources: [], resourceSnapshot: true, reason: '已配置搜索接口正在暂缓重试' };
      await panel.locator('.quark-discovery > summary').click();
      await panel.getByRole('button', { name: '查找更多公开资源', exact: true }).click();
      await panel.getByText(/已配置搜索接口正在暂缓重试/).waitFor();
      const before = quarkCount('/api/quark/resources');
      quarkResourceReply = null;
      await panel.getByRole('button', { name: '重试搜索', exact: true }).click();
      await panel.getByText(/找到新增.*条可用分享/).waitFor();
      assert.equal(quarkCount('/api/quark/resources'), before + 1);
      assert.equal(quarkCount('/api/quark/prepare'), prepares);
      assert.equal(quarkCount('/api/quark/playback'), plays);
    });
    await withCloudFixture(async open => {
      const before = quarkRequests.length;
      quarkResourceReply = { resources: [], resourceSnapshot: true, reason: '已失效' }; holdQuarkResources = true;
      const { page: p } = await open({ clock: true });
      await until(() => Boolean(releaseQuarkResources), '普通搜索响应在途');
      const release = releaseQuarkResources; releaseQuarkResources = null; holdQuarkResources = false;
      await p.locator('nav a[href="#home"]').click(); await p.locator('#quark-resources').waitFor({ state: 'detached' }); release();
      await p.clock.fastForward(60000);
      const reads = quarkRequests.slice(before).filter(row => row.path === '/api/quark/resources');
      assert.equal(reads.length, 1); assert.equal(reads[0].query.web, undefined, '切页后的旧零结果不补查');
    });
    await withCloudFixture(async open => {
      const before = quarkCount('/api/quark/resources');
      quarkResourceReply = { ...pending, retryAfterMs: 5000 };
      const { page: p } = await open({ clock: true }), panel = p.locator('#quark-resources');
      await panel.getByText(/正在继续查找公开资源/).waitFor();
      for (let index = 1; index <= 10; index++) {
        await p.clock.fastForward(5000);
        await until(() => quarkCount('/api/quark/resources') === before + index + 1, '原预算内普通轮询');
        await until(() => panel.getByRole('button', { name: '查找更多公开资源', exact: true }).isEnabled(), '普通快照完成');
      }
      quarkResourceReply = parsed => parsed.searchParams.has('web') ? { ...pending, retryAfterMs: 5000 } : { resources: [], resourceSnapshot: true };
      holdQuarkResources = true; await p.clock.fastForward(5000); await until(() => Boolean(releaseQuarkResources), '55秒终态响应在途');
      const release = releaseQuarkResources; releaseQuarkResources = null; holdQuarkResources = false;
      await p.clock.fastForward(4000); release(); await panel.getByText(/正在继续查找公开资源/).waitFor();
      await until(() => quarkCount('/api/quark/resources') === before + 13, '剩余预算内补查一次');
      await until(() => panel.getByRole('button', { name: '查找更多公开资源', exact: true }).isEnabled(), '补查快照完成');
      await p.clock.fastForward(5000);
      await until(() => quarkCount('/api/quark/resources') === before + 14, '普通查询后，补查能在第64秒继续轮询');
      await until(() => panel.getByRole('button', { name: '查找更多公开资源', exact: true }).isEnabled(), '补查轮询完成');
      await p.clock.fastForward(36000); await panel.getByText(/已暂停自动检查/).waitFor();
      await p.clock.fastForward(60000); assert.equal(quarkCount('/api/quark/resources'), before + 14, '两轮合计不超过100秒');
    });
    console.log('PASS 零资源或失效分享补查一次、轮询模式和总时限、切页取消、不自动转存');
  }

  async function verifyQuarkPendingSearch() {
    await withCloudFixture(async open => {
      const old = { id: 'share-fixture', name: '已选分享', url: 'https://pan.quark.cn/s/fixture123' }, fresh = { id: 'share-new', name: '新增分享', url: 'https://pan.quark.cn/s/new123456', publishedAt: Date.UTC(2026, 8, 20) };
      const pending = extra => ({ resources: [], pending: true, retryAfterMs: 1500, ...extra });
      quarkResourceReply = pending(); const { page: p } = await open({ clock: true }); const panel = p.locator('#quark-resources'); await panel.getByText(/正在继续查找/).waitFor(); const reads = quarkCount('/api/quark/resources'), prepares = quarkCount('/api/quark/prepare');
      await p.clock.fastForward(1499); assert.equal(quarkCount('/api/quark/resources'), reads); quarkResourceReply = { resources: [old], pending: false }; await p.clock.fastForward(1);
      await p.getByLabel('夸克视频文件', { exact: true }).locator('option[value="file-1"]').waitFor({ state: 'attached' }); assert.equal(quarkCount('/api/quark/prepare'), prepares); assert.equal(await p.getByLabel('夸克视频文件', { exact: true }).inputValue(), '');
      await chooseCloudFile(p); const files = p.getByLabel('夸克视频文件', { exact: true }), shares = p.getByLabel('夸克分享资源', { exact: true }); await files.evaluate(element => { window.__cloudFiles = element; }); const fileReads = quarkCount('/api/quark/files');
      quarkResourceReply = pending(); await panel.getByRole('button', { name: '查找更多公开资源', exact: true }).click(); await panel.getByText(/正在继续查找/).waitFor();
      quarkResourceReply = { resources: [fresh], pending: false }; await p.clock.fastForward(1500); await panel.getByText(/找到新增1条可用分享/).waitFor(); assert.equal(await shares.inputValue(), old.id); assert.equal(await files.inputValue(), 'file-1'); assert.equal(await files.evaluate(element => element === window.__cloudFiles), true); assert.equal(quarkCount('/api/quark/files'), fileReads);
      await panel.getByRole('button', { name: '转存所选单集', exact: true }).click(); await panel.getByRole('button', { name: '夸克播放', exact: true }).waitFor(); assert.equal(await p.locator('video').count(), 0); await playCloudFile(p); const source = await p.locator('video').evaluate(video => video.currentSrc);
      await panel.locator('.quark-discovery > summary').click();
      quarkResourceReply = { resourceSnapshot: true, resources: [fresh], pending: false, reason: '旧分享已取消' }; await panel.getByRole('button', { name: '查找更多公开资源', exact: true }).click(); await panel.getByText(/旧分享已取消/).waitFor();
      assert.equal(await shares.inputValue(), ''); assert.equal(await files.isDisabled(), true); assert.equal(await panel.getByRole('button', { name: '转存所选单集', exact: true }).isDisabled(), true); assert.equal(await p.locator('video').evaluate(video => video.currentSrc), source); await panel.getByRole('button', { name: '正在夸克播放', exact: true }).waitFor();
      assert.equal(quarkCount('/api/quark/prepare'), prepares + 1); await shares.selectOption(fresh.id); await until(() => files.isEnabled(), '手选替代分享后恢复文件'); assert.equal(await files.inputValue(), '', '替代文件仍需手选');
      quarkResourceReply = pending(); await panel.getByRole('button', { name: '查找更多公开资源', exact: true }).click(); await panel.getByText(/正在继续查找/).waitFor(); quarkResourceReply = { resources: [old], pending: false }; holdQuarkResources = true; await p.clock.fastForward(1500); await until(() => Boolean(releaseQuarkResources), '旧轮询在途');
      const release = releaseQuarkResources; releaseQuarkResources = null; holdQuarkResources = false; quarkResourceReply = { resources: [], reason: '新集暂无资源' }; await p.getByLabel('夸克当前集数', { exact: true }).selectOption('1'); release(); await panel.getByText(/^新集暂无资源/).waitFor(); assert.equal(await p.locator('video').count(), 0); assert.equal(await panel.locator('option[value="share-fixture"]').count(), 0);
      for (const [validation, limit] of [[false, 60000], [true, 100000]]) {
        quarkResourceReply = pending({ validationPending: validation, retryAfterMs: 5000 }); const c = await open({ clock: true });
        await c.page.locator('.quark-discovery > summary').filter({ hasText: '搜索其他版本' }).click();
        const more = c.page.getByRole('button', { name: '查找更多公开资源', exact: true }); await more.click();
        await c.page.locator('#quark-resources').getByText(/正在继续查找/).waitFor(); await until(() => more.isEnabled(), '主动搜索首轮快照完成'); const before = quarkCount('/api/quark/resources');
        for (let i = 1; i < limit / 5000; i++) { await c.page.clock.fastForward(5000); await until(() => quarkCount('/api/quark/resources') === before + i, '有界快照轮询'); await until(() => c.page.getByRole('button', { name: '查找更多公开资源', exact: true }).isEnabled(), '快照返回'); }
        await c.page.clock.fastForward(5000); await c.page.getByText(/已暂停自动检查/).waitFor(); await c.page.clock.fastForward(60000); assert.equal(quarkCount('/api/quark/resources'), before + limit / 5000 - 1);
        assert.ok(quarkRequests.filter(row => row.path === '/api/quark/resources').slice(before).every(row => row.query.web === '1'), '手动更多的后续轮询保持web模式');
      }
      assert.ok(quarkRequests.filter(row => row.path === '/api/quark/resources' && row.query.poll).every(row => row.query.poll === '1')); assert.equal(quarkCount('/api/quark/prepare'), prepares + 1);
      console.log('PASS 独立夸克pending只读poll/60秒与验证100秒上限、后台命中仍手选、更多保留选择DOM、不重复准备；失效分享清旧文件但保留已存播放、切集取消迟到响应');
    });
  }

  async function verifyQuarkTelegramSearch() {
    await withCloudFixture(async open => {
      const normal = { id: 'share-fixture', name: '现有公开分享', url: 'https://pan.quark.cn/s/fixture123' };
      const telegramShare = { id: 'share-telegram', name: 'Telegram 新分享', url: 'https://pan.quark.cn/s/telegram123' };
      const action = p => p.getByRole('button', { name: '查找 Telegram 资源', exact: true });
      const before = quarkRequests.length;
      const telegramRequests = () => quarkRequests.slice(before).filter(row => row.path === '/api/quark/resources' && (row.body?.qas === true || row.query.qas));
      quarkResourceReply = { resources: [normal] };
      const unconfigured = await open();
      await unconfigured.page.getByLabel('夸克分享资源', { exact: true }).waitFor();
      assert.ok(await action(unconfigured.page).isHidden(), '未配置 Telegram 时不显示入口');

      quarkSettings.qasTelegramConfigured = true;
      quarkResourceReply = (url, method) => method === 'POST' ? { resources: [], pending: true, retryAfterMs: 1500 }
        : url.searchParams.get('qas') ? { resourceSnapshot: true, resources: [telegramShare], reason: 'Telegram 归档搜索完成，返回 0 条，匹配 0 条候选' }
          : { resources: [normal], channelProgress: { attempted: 12, total: 40, failed: 2 } };
      const { page: p } = await open({ clock: true });
      const panel = p.locator('#quark-resources'), telegram = action(p), shares = p.getByLabel('夸克分享资源', { exact: true }), files = p.getByLabel('夸克视频文件', { exact: true });
      await chooseCloudFile(p);
      assert.ok(await panel.getByText(/可能向 Telegram 资源机器人发送 \/start/).isVisible());
      await panel.getByRole('button', { name: '查找更多公开资源', exact: true }).click();
      await until(() => telegram.isEnabled(), '普通公开搜索结束');
      assert.ok(await panel.getByText('Telegram 公开频道已查询 12/40 个，其中 2 个暂时无法读取').isVisible());
      assert.equal(telegramRequests().length, 0, '自动与手动普通公开搜索均不发起 Telegram 请求');
      const prepares = quarkCount('/api/quark/prepare');
      await telegram.click();
      await panel.getByText('正在等待 Telegram 资源结果…', { exact: true }).waitFor();
      assert.ok(await panel.getByText(/Telegram 公开频道已查询/).isHidden());
      const [first] = telegramRequests();
      assert.equal(first.method, 'POST'); assert.equal(first.body.qas, true);
      assert.deepEqual([first.body.source, first.body.id, first.body.line, first.body.episode], ['quark-library', cloudFilm.id, 0, 0]);
      assert.equal(first.query.poll, undefined); assert.ok(await telegram.isDisabled());
      await p.clock.fastForward(1500);
      await panel.getByText(/Telegram 归档搜索完成，返回 0 条.*本轮各渠道共新增 1 条可用分享/).waitFor();
      assert.equal(await panel.getByText(/Telegram 找到 1 条/).count(), 0);
      assert.deepEqual(telegramRequests().map(row => [row.method, row.query.poll]), [['POST', undefined], ['GET', '1']]);
      assert.equal(telegramRequests()[1].query.qas, '1'); assert.equal(telegramRequests()[1].query.web, undefined);
      assert.equal(await shares.inputValue(), normal.id); assert.equal(await files.inputValue(), 'file-1');
      assert.deepEqual(await shares.locator(`option[value="${telegramShare.id}"]`).allTextContents(), [telegramShare.name]);
      assert.equal(quarkCount('/api/quark/prepare'), prepares, '等待和合并 Telegram 结果时保持现有手选文件');

      quarkSettings.autoSave = true;
      quarkResourceReply = (url, method) => method === 'POST' ? { resources: [telegramShare] } : { resources: [], reason: '普通公开资源暂未找到' };
      const { page: emptyPage } = await open();
      await until(() => action(emptyPage).isEnabled(), '普通查找无结果后可选择 Telegram');
      assert.equal(telegramRequests().length, 2, '普通搜索自动补查不会发起 Telegram 请求');
      await action(emptyPage).click();
      await emptyPage.getByLabel('夸克视频文件', { exact: true }).locator('option[value="file-1"]').waitFor({ state: 'attached' });
      assert.equal(quarkCount('/api/quark/prepare'), prepares, '即使已启用自动转存，也不会自动转存 Telegram 查找结果');
      quarkResourceReply = { resources: [], reason: 'Telegram 归档搜索失败，Telegram 暂时限制查询' };
      await action(emptyPage).click();
      await emptyPage.getByText(/Telegram 归档搜索失败，Telegram 暂时限制查询/).waitFor();
      assert.equal(await emptyPage.getByText(/Telegram 未返回新增可用资源|Telegram 归档搜索完成/).count(), 0);
    });
    console.log('PASS Telegram 资源按钮仅在已配置时显示、显式 POST 与只读轮询、追加资源保留当前选择且不自动转存');
  }

  async function verifyQuarkChoices() {
    // Both layouts start without a saved file. A previous transfer would
    // intentionally suppress automatic search and the held file request.
    for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
      await withCloudFixture(async open => {
        quarkChoicesFixture = true;
        quarkFilesFixture = 'hold'; const { page: p } = await open({ viewport }); const share = p.getByLabel('夸克分享资源', { exact: true }), files = p.getByLabel('夸克视频文件', { exact: true }), transfer = p.getByRole('button', { name: '转存所选单集', exact: true });
        await until(() => heldQuarkFileReads.has('share-first'), '首分享文件加载中');
        if (!await p.locator('.quark-discovery').evaluate(el => el.open)) await p.locator('.quark-discovery > summary').click();
        assert.equal(await files.isDisabled(), true); quarkFilesFixture = 'forbidden'; await share.selectOption('share-second'); await p.getByRole('button', { name: '重试读取文件', exact: true }).waitFor(); assert.equal(await transfer.isDisabled(), true);
        heldQuarkFileReads.get('share-first')(); heldQuarkFileReads.delete('share-first'); quarkFilesFixture = 'matched'; await p.getByRole('button', { name: '重试读取文件', exact: true }).click(); await files.locator('option[value="share-second-video"]').waitFor({ state: 'attached' }); assert.equal(await files.inputValue(), '');
        await files.selectOption('share-second-video'); assert.equal(await transfer.isEnabled(), true); assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1); await p.screenshot({ path: join(output, `${viewport.width < 640 ? 'mobile' : 'desktop'}-quark-choices.png`), fullPage: true });
        const playCalls = quarkCount('/api/quark/playback'); await transfer.click(); await p.getByRole('button', { name: '夸克播放', exact: true }).waitFor(); assert.equal(quarkCount('/api/quark/playback'), playCalls); assert.equal(await p.locator('video').count(), 0); await playCloudFile(p);
        assert.deepEqual({ source: quarkRequests.filter(row => row.path === '/api/quark/prepare').at(-1).body.source, auto: quarkRequests.filter(row => row.path === '/api/quark/prepare').at(-1).body.auto }, { source: 'quark-library', auto: false });
        await p.getByLabel('夸克当前集数', { exact: true }).selectOption('1'); await until(() => files.isEnabled(), '切集重新列文件'); quarkFilesFixture = 'account'; await share.selectOption('share-first'); await p.getByText(/夸克账号登录已失效/).waitFor(); assert.equal(await p.locator('#app-view').isVisible(), true);
      });
    }
    console.log('PASS 独立手选文件加载/403重试/旧响应隔离、切集账号401不退出家庭登录、长标题手机桌面无溢出、手动转存完成仍须明确播放');
  }

  async function verifyQuarkAutoplay() {
    await withCloudFixture(async open => {
      quarkMode = 'pending'; quarkPendingChecks = 0; const { page: p } = await open({ clock: true }); await chooseCloudFile(p); const playCalls = quarkCount('/api/quark/playback'); await p.getByRole('button', { name: '转存所选单集', exact: true }).click(); await p.getByRole('button', { name: '刷新准备状态', exact: true }).waitFor(); const prepares = quarkCount('/api/quark/prepare');
      await p.getByRole('button', { name: '查找更多公开资源', exact: true }).click(); await until(() => p.getByRole('button', { name: '查找更多公开资源', exact: true }).isEnabled(), '更多查询完成'); assert.equal(quarkCount('/api/quark/prepare'), prepares);
      await p.clock.fastForward(4999); assert.equal(quarkCount('/api/quark/prepare'), prepares); await p.clock.fastForward(1); await p.getByRole('button', { name: '夸克播放', exact: true }).waitFor(); assert.equal(quarkCount('/api/quark/prepare'), prepares + 1); assert.equal(quarkCount('/api/quark/playback'), playCalls); assert.equal(await p.locator('video').count(), 0);
      quarkMode = 'webm'; await playCloudFile(p); const endPrepares = quarkCount('/api/quark/prepare'); await p.locator('video').evaluate(video => { video.pause(); video.currentTime = video.duration - 0.1; video.dispatchEvent(new Event('ended')); }); assert.equal(quarkCount('/api/quark/prepare'), endPrepares, '结束不自动准备下一集');
      await p.getByLabel('夸克当前集数', { exact: true }).selectOption('1'); await chooseCloudFile(p, 'file-2'); holdQuarkPrepare = true; await p.getByRole('button', { name: '转存所选单集', exact: true }).click(); await until(() => Boolean(releaseQuarkPrepare), '手动转存在途');
      const latePrepared = p.waitForResponse(response => new URL(response.url()).pathname === '/api/quark/prepare' && response.request().postDataJSON().episode === 1);
      await p.getByLabel('夸克当前集数', { exact: true }).selectOption('0'); holdQuarkPrepare = false; releaseQuarkPrepare(); releaseQuarkPrepare = null; await (await latePrepared).finished();
      await p.locator('.quark-saved-file').getByText('网盘样例第1集.mp4', { exact: true }).waitFor();
      assert.equal(await p.getByLabel('夸克当前集数', { exact: true }).inputValue(), '0'); assert.equal(await p.locator('video').count(), 0); assert.equal((await p.locator('.quark-ready').textContent()).trim(), '', '显式搜索前迟到的第2集转存也不能恢复准备入口');
      await p.locator('.quark-discovery > summary').click(); await p.getByRole('button', { name: '查找更多公开资源', exact: true }).click();
      await p.getByLabel('夸克视频文件', { exact: true }).locator('option[value="file-1"]').waitFor({ state: 'attached' }); assert.equal(await p.getByLabel('夸克当前集数', { exact: true }).inputValue(), '0', '迟到转存不覆盖当前选集'); assert.equal(await p.locator('video').count(), 0); assert.equal(await p.getByRole('button', { name: '夸克播放', exact: true }).count(), 0);
      quarkMode = 'folder-missing'; await chooseCloudFile(p); await p.getByRole('button', { name: '转存所选单集', exact: true }).click(); await p.getByRole('button', { name: '恢复专用目录并重试', exact: true }).click(); await p.getByRole('button', { name: '夸克播放', exact: true }).waitFor(); assert.equal(await p.locator('video').count(), 0);
      console.log('PASS 手动转存pending每5秒幂等复查、更多不打断准备、完成不自动播放；结束不自动转存下一集、切集隔离在途转存、目录恢复后仍须明确播放');
    });
  }

  async function verifyQuarkFlow() {
    await withCloudFixture(async open => {
      const { page: p } = await open(); await prepareCloudFile(p); await playCloudFile(p); const asset = cloudAssetId('share-fixture', 'file-1');
      await p.locator('video').evaluate(video => { video.pause(); video.currentTime = 5; video.dispatchEvent(new Event('pause')); }); await until(() => quarkProgress.some(row => row.assetId === asset && row.position === 5), '保存已选资产的真实进度');
      const beforeSeek = quarkProgress.length;
      await p.locator('video').evaluate(video => { video.currentTime = video.duration - 0.2; });
      await until(() => quarkProgress.slice(beforeSeek).some(row => row.assetId === asset && row.position >= row.duration - 0.3), '暂停时拖到片尾也立即同步进度，不等待10秒计时器或ended');
      const afterTail = quarkProgress.length; await p.locator('video').evaluate(video => { video.currentTime = 5; });
      await until(() => quarkProgress.slice(afterTail).some(row => row.assetId === asset && row.position === 5), '继续测试前恢复已保存的5秒位置');
      await until(() => app.store.get('history', cloudFilm.key)?.quarkAsset === asset, '云端历史持久化资产'); const history = app.store.get('history', cloudFilm.key); assert.equal(history.source, 'quark-library'); assert.ok(history.url === undefined || history.url === '', '历史不保存临时播放URL'); assert.match(history.episodeName, /第1集/);
      await p.locator('nav a[href="#history"]').click(); await p.getByRole('button', { name: `继续观看 ${cloudFilm.title}`, exact: true }).click(); await p.getByRole('button', { name: '继续播放已转存文件', exact: true }).waitFor(); assert.equal(await p.locator('video').count(), 0); const prepares = quarkCount('/api/quark/prepare'); await p.getByRole('button', { name: '继续播放已转存文件', exact: true }).click(); await until(() => p.locator('video').evaluate(video => video.readyState >= 2 && video.currentTime >= 5).catch(() => false), '跨路由显式继续已转存文件'); assert.equal(quarkCount('/api/quark/prepare'), prepares);
      const reports = playabilityReports.length; await p.locator('video').evaluate(video => { video.pause(); Object.defineProperty(video, 'error', { configurable: true, value: { code: 2 } }); video.dispatchEvent(new Event('error')); }); await p.locator('#quark-resources').getByRole('button', { name: '重试夸克播放', exact: true }).waitFor(); assert.equal(playabilityReports.length, reports, '云端失败不报告普通影视源');
      await p.locator('.player-toolbar').getByRole('button', { name: '返回夸克资源', exact: true }).click(); assert.equal(await p.locator('video').count(), 0); await p.getByRole('button', { name: '夸克播放', exact: true }).waitFor();
      console.log('PASS 独立夸克真实进度/32hex已存资产历史与空URL、历史显式续播不重新转存、媒体失败保留重试且不影响普通源、返回独立资源保留准备状态');
    });
  }

  async function verifyPlaybackSettings() {
    const film = fixture('适用范围验证', 'series', 'playback-prefs', '国产剧').items[0];
    const defaults = '@vipvideo/household';
    app.store.save('favorites', film);
    let isolated;
    try {
      isolated = await context({ width: 390, height: 844 }, true, true, '#settings');
      const p = isolated.page;
      const panel = await openSettingsSection(p, '播放偏好');
      const intro = panel.getByLabel('跳过片头（秒）', { exact: true });
      const scope = panel.getByLabel('适用范围', { exact: true });
      await intro.fill('45');
      await panel.getByLabel('自动下一集', { exact: true }).uncheck();
      await panel.getByLabel('默认倍速', { exact: true }).selectOption('1.5');
      assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), '手机偏好不溢出');
      const previous = await panel.elementHandle();
      await p.getByRole('button', { name: '保存全部设置', exact: true }).click();
      await until(() => previous.evaluate(element => !element.isConnected), '偏好随设置目录一起重绘');
      assert.equal(app.store.get('player-defaults', defaults)?.introSeconds, 45, '保存全部设置包含偏好');
      await until(() => intro.inputValue().then(v => v === '45'), '保存后仍能读取家庭默认');
      await p.setViewportSize({ width: 1440, height: 900 });
      await scope.selectOption(film.key);
      await panel.getByText(/当前沿用家庭默认/).waitFor();
      assert.equal(await panel.getByLabel('自动下一集').isChecked(), false);
      assert.equal(await panel.getByLabel('默认倍速').inputValue(), '1.5');
      await intro.fill('36');
      await panel.getByRole('button', { name: '保存播放偏好' }).click();
      await panel.getByText(/本片单独设置/).waitFor();
      assert.equal(app.store.get('player-preferences', film.key).introSeconds, 36);
      await panel.getByRole('button', { name: '恢复家庭默认' }).click();
      await panel.getByText(/当前沿用家庭默认/).waitFor();
      assert.equal(await intro.inputValue(), '45');
      // Old NAS builds return a placeholder without "updated" and ignore the scope parameter.
      const legacy = new Map([[defaults, { ...app.store.get('player-defaults', defaults), introSeconds: 60 }]]);
      await p.route(base + '/api/player/preferences*', async route => {
        const key = new URL(route.request().url()).searchParams.get('key');
        return route.fulfill({ json: legacy.get(key) || { key, introSeconds: 0 } });
      });
      await scope.selectOption(defaults);
      await until(() => intro.inputValue().then(v => v === '60'), '旧版 NAS 的家庭偏好');
      await scope.selectOption(film.key);
      await panel.getByText(/当前沿用家庭默认/).waitFor();
      assert.equal(await intro.inputValue(), '60');
      assert.equal(await panel.getByRole('button', { name: '恢复家庭默认' }).count(), 0);
      legacy.set(film.key, { key: film.key, updated: 1, introSeconds: 0 });
      await scope.selectOption(defaults);
      await scope.selectOption(film.key);
      await panel.getByText(/本片单独设置/).waitFor();
      assert.equal(await intro.inputValue(), '0', '单片主动关闭跳过时，旧版 NAS 不应用家庭默认');
      console.log('PASS 手机与桌面播放偏好，家庭默认、单片覆盖、恢复继承');
    } finally {
      await isolated?.value.close();
      app.store.remove('favorites', film.key);
      app.store.remove('player-preferences', film.key);
      app.store.remove('player-defaults', defaults);
    }
  }

  async function verifyCompactSettings() {
    const before = app.store.config(); let isolated;
    try {
      isolated = await context({ width: 1440, height: 1000 }, true, false, '#settings'); const p = isolated.page;
      const panels = p.locator('details.settings-section'); await panels.first().waitFor();
      assert.deepEqual(await panels.locator(':scope > summary > h2').allTextContents(), [
        '播放偏好', '分类显示', '导入资源配置', '夸克片库收录进度', '影视源维护', '夸克网盘',
        '影视源', '影视源订阅', '电视直播源', '平台入口', '解析线路',
      ], '设置目录包含片库收录进度和全部配置入口');
      assert.equal(await p.locator('details.settings-section[open]').count(), 0, '长列表默认收起');
      const desktopHeight = await p.locator('.settings-directory').evaluate(element => element.getBoundingClientRect().height); assert.ok(desktopHeight < 650, '桌面首屏为简短设置目录');
      await p.screenshot({ path: join(output, 'desktop-settings-compact.png'), fullPage: true });
      await p.setViewportSize({ width: 390, height: 844 }); const phoneHeight = await p.locator('.settings-directory').evaluate(element => element.getBoundingClientRect().height); assert.ok(phoneHeight < 850, '手机设置目录无需翻多页'); assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1);
      await p.screenshot({ path: join(output, 'mobile-settings-compact.png'), fullPage: true });
      await panels.evaluateAll(elements => elements.forEach(element => { element.open = true; })); await p.waitForTimeout(50);
      const expandedHeight = await p.locator('.settings-directory').evaluate(element => element.getBoundingClientRect().height); assert.ok(expandedHeight > phoneHeight * 3, '折叠后高度明显少于完整展开列表');
      await panels.evaluateAll(elements => elements.forEach(element => { element.open = false; })); await p.waitForTimeout(50);
      const sources = panels.filter({ has: p.getByRole('heading', { name: '影视源', exact: true }) }); await sources.locator(':scope > summary').focus(); await p.keyboard.press('Enter'); await until(() => sources.evaluate(element => element.open), '遥控器Enter展开源分区');
      await sources.getByRole('button', { name: '＋ 添加', exact: true }).click(); const index = before.sources.length + 1;
      await p.getByLabel(`影视源 ${index} 唯一标识`, { exact: true }).fill('settings-fold-fixture'); await p.getByLabel(`影视源 ${index} 显示名称`, { exact: true }).fill('设置展开样例'); await p.getByLabel(`影视源 ${index} 地址`, { exact: true }).fill('https://api.example.com/settings-fold'); assert.equal(await sources.evaluate(element => element.open), true, '新增仍留在当前展开分区');
      await p.getByRole('button', { name: '保存全部设置', exact: true }).click(); await until(() => app.store.config().sources.some(item => item.id === 'settings-fold-fixture'), '展开分区新增正常保存'); await p.getByLabel(`影视源 ${index} 显示名称`, { exact: true }).waitFor(); assert.equal(await sources.evaluate(element => element.open), true, '保存重绘保留源分区展开'); assert.equal(await p.locator('details.settings-section[open]').count(), 1);
      await openSettingsSection(p, '影视源维护'); await sources.evaluate(element => { window.__settingsPanelBeforeRefresh = element; }); await p.getByRole('button', { name: '发现新订阅', exact: true }).click(); await until(() => sources.evaluate(element => element !== window.__settingsPanelBeforeRefresh), '后端配置刷新实际重绘设置分区'); await p.locator('.maintenance-status').getByText(/验证通过，已自动加入订阅/).waitFor(); assert.equal(await sources.evaluate(element => element.open), true, '后端配置刷新保留正在编辑分区展开'); assert.equal(await p.locator('details.settings-section[open]').count(), 2);
      await openSettingsSection(p, '夸克网盘'); await p.getByText(/Request Headers 的 Cookie 完整值，支持 Cookie: 前缀/).waitFor(); assert.equal(await p.getByLabel('夸克账号 Cookie', { exact: true }).getAttribute('type'), 'password'); assert.equal(await p.getByLabel('夸克账号 Cookie', { exact: true }).inputValue(), '');
      await p.locator('nav a[href="#home"]').click(); await p.locator('nav a[href="#settings"]').click(); await sources.locator(':scope > summary').waitFor(); assert.equal(await sources.evaluate(element => element.open), true, '返回设置保留展开选择');
      console.log(`PASS 设置目录默认折叠/按需展开、遥控Enter、新增保存与维护刷新保留展开、Cookie完整请求头帮助及手机桌面明显减高 ${JSON.stringify({ desktopHeight, phoneHeight, expandedHeight })}`);
    } finally { await isolated?.value.close(); app.store.setConfig(before); }
  }

  async function verifyLowLoadLive() {
    const previous = liveProgress; let isolated; liveProgress = { backgroundMode: 'low', probing: true, checkedStreams: 2, totalStreams: 7, reads: 0 };
    try {
      isolated = await context({ width: 1440, height: 1000 }); const p = isolated.page; await p.clock.install();
      await p.locator('nav a[href="#live"]').click(); await p.locator('.resource-progress').filter({ hasText: '已检查 2/7' }).waitFor();
      const reads = () => apiReads.filter(item => item.contextId === isolated.contextId && item.path === '/api/live').length;
      const probes = () => apiReads.filter(item => item.contextId === isolated.contextId && item.path === '/api/live/probe').length;
      const card = p.locator('.channel-card').first(); await card.waitFor(); await card.evaluate(element => { window.__lowLiveCard = element; }); assert.equal(reads(), 1); assert.equal(probes(), 0);
      await p.clock.fastForward(4000); assert.equal(reads(), 1, '低负载即使pending也不每1/3秒请求');
      await p.clock.fastForward(26000); await until(() => reads() === 2, '低负载30秒同步'); assert.equal(await card.evaluate(element => element === window.__lowLiveCard), true, '低频同步仍保留频道卡片DOM');
      await p.getByRole('button', { name: '刷新频道', exact: true }).click(); await until(() => probes() === 1, '低负载手动探测仍即时'); await until(() => p.getByRole('button', { name: '刷新频道', exact: true }).isEnabled(), '手动探测完成');
      await p.clock.fastForward(4000); assert.equal(reads(), 2, '手动刷新后仍使用30秒巡检');
      const stopped = reads(); await p.locator('nav a[href="#home"]').click(); await p.clock.fastForward(30000); assert.equal(reads(), stopped, '离开低负载直播取消同步');
      console.log('PASS 低负载直播pending仍30秒同步、首4秒单请求、保留卡片DOM、手动刷新即时与离页取消（独立时钟）');
    } finally { liveProgress = previous; await isolated?.value.close(); }
  }

  async function verifyQuarkProgressReadiness() {
    await withCloudFixture(async open => {
      quarkMode = 'hls';
      const { page: p } = await open({ clock: true });
      await prepareCloudFile(p);
      await playCloudFile(p);
      const video = p.locator('video'), progress = quarkProgress.length;
      await until(() => video.evaluate(v => v.currentTime > .25 && !v.paused), 'HLS 已播放部分正片');
      const { position, duration, detached } = await video.evaluate(v => {
        const instance = window.cloudHlsInstances.at(-1), destroy = instance.destroy.bind(instance);
        // Model Hls.js releasing the media source synchronously on destroy.
        instance.destroy = () => { destroy(); v.removeAttribute('src'); v.load(); };
        const position = v.currentTime, duration = v.duration;
        window.dispatchEvent(new PageTransitionEvent('pagehide'));
        return { position, duration, detached: v.readyState === 0 };
      });
      assert.equal(detached, true);
      await until(() => quarkProgress.slice(progress).some(row => row.position === position && row.duration === duration), '离页前保留夸克 HLS 的时间与原片时长');
      await until(() => {
        const saved = app.store.get('history', cloudFilm.key);
        return saved?.position === position && saved.duration === duration;
      }, '家庭记录与离页时的视频进度一致');
    });
    await withCloudFixture(async open => {
      quarkMode = 'requires'; quarkAssetPosition = 5; transcodeMode = 'enabled'; transcodeDuration = null; holdTranscode = true;
      const { page: p } = await open({ clock: true }); await prepareCloudFile(p); const progress = quarkProgress.length;
      assert.equal(await p.locator('video').count(), 0); await p.getByRole('button', { name: '夸克播放', exact: true }).click(); await until(() => typeof releaseTranscode === 'function', '手动兼容启动在途');
      assert.equal(transcodeStarts.at(-1).position, 5); assert.equal(quarkProgress.length, progress, '真实playing前不发duration0进度'); assert.equal(await p.getByRole('button', { name: '正在夸克播放', exact: true }).count(), 0);
      holdTranscode = false; releaseTranscode(); releaseTranscode = null; const video = p.locator('video'); const playing = () => video.evaluate(video => video.readyState >= 2 && !video.paused && video.currentSrc.includes('/api/transcode/')).catch(() => false);
      await until(playing, '未知原时长仍可真实播放'); await p.getByRole('button', { name: '正在夸克播放', exact: true }).waitFor(); await p.clock.fastForward(10000); await video.evaluate(video => { video.currentTime = 2; video.pause(); video.dispatchEvent(new Event('pause')); });
      await p.locator('.player-clock').getByText(/总时长未知/).waitFor(); assert.equal(quarkProgress.length, progress, '不能以HLS局部片长伪造原总时长');
      transcodeDuration = 1200; await p.locator('.player-toolbar').getByRole('button', { name: '重新兼容播放', exact: true }).click(); await until(playing, '原时长已知后真实播放'); const offset = transcodeStarts.at(-1).position; assert.equal(offset, 7);
      await video.evaluate(video => { video.currentTime = 2; video.pause(); video.dispatchEvent(new Event('pause')); }); await until(() => quarkProgress.slice(progress).some(body => body.position === 9 && body.duration === 1200 && body.ended === false), '本地2秒只加一次原7秒偏移');
      assert.doesNotMatch(await p.locator('#toast').textContent(), /夸克观看状态未同步|观看进度无效/);
      console.log('PASS 独立手动播放仅按所选资产续播、真实playing前不报占位进度、未知原时长不伪造HLS总长、已知时长只加一次原偏移');
    });
  }

  async function verifyCompatibilityPauseCycles(p, playing, pressPlay, clockInstalled = false) {
    if (!clockInstalled) await p.clock.install();
    const video = p.locator('video'), starts = transcodeStarts.length, stops = transcodeStops.length;
    for (let cycle = 0; cycle < 2; cycle++) {
      await video.evaluate(v => v.pause());
      await until(() => transcodeStops.length === stops + cycle + 1, '每轮暂停释放对应兼容任务');
      await p.clock.fastForward(120001);
      assert.equal(transcodeStarts.length, starts + cycle, '暂停静置不能自动重启兼容任务');
      await pressPlay();
      await until(async () => transcodeStarts.length === starts + cycle + 1 && await playing() && !await video.evaluate(v => v.paused), '每次明确恢复只启动一个兼容任务');
      await p.clock.fastForward(10000);
      assert.equal(transcodeStarts.length, starts + cycle + 1, '每次恢复不能无限自动重启');
    }
  }

  async function verifyOrdinaryCompatibilityPauseCycles() {
    await withCloudFixture(async open => {
      app.store.setConfig({ ...app.store.config(), sources: ['first', 'second'].map((id, index) => ({ id, name: ['第一源', '第二源'][index], api: `https://api.example.com/${id}`, enabled: true })) });
      transcodeMode = 'enabled'; transcodeDuration = 1200;
      const { page: p } = await open({ hash: '#search' });
      await p.getByLabel('影片名称', { exact: true }).fill(movie.title); await p.getByRole('button', { name: '搜索', exact: true }).click(); await p.getByRole('button', { name: `播放 ${movie.title}`, exact: true }).click();
      const video = p.locator('video'); await until(() => video.evaluate(v => v.readyState >= 1).catch(() => false), '普通影片兼容暂停样例');
      await p.getByRole('button', { name: '兼容播放', exact: true }).click();
      const playing = () => video.evaluate(v => v.readyState >= 2 && !v.paused && v.currentSrc.includes('/api/transcode/')).catch(() => false);
      await until(playing, '普通兼容初次播放');
      await verifyCompatibilityPauseCycles(p, playing, () => p.getByRole('button', { name: '播放', exact: true }).click());
    });
    console.log('PASS 普通兼容连续两轮暂停释放、静置不重启、每次明确播放仅恢复一个任务');
  }

  async function verifyCompatibilityPauseRelease() {
    for (const tv of [false, true]) await withCloudFixture(async open => {
      quarkMode = 'requires'; quarkAssetPosition = 5375; transcodeMode = 'enabled'; transcodeDuration = 7116.05;
      const { page: p } = await open({ tv, clock: true }); await p.evaluate(() => { window.pauseReloadFixture = true; });
      await prepareCloudFile(p); await playCloudFile(p);
      const video = p.locator('video'), timeline = p.getByLabel('原片进度', { exact: true });
      const playing = () => video.evaluate(v => v.readyState >= 2 && !v.paused).catch(() => false);
      const pressPlay = async () => { const play = p.getByRole('button', { name: '播放', exact: true }); if (tv) { await play.focus(); await p.keyboard.press('Enter'); } else await play.click(); };
      await assertVideoFrames(video, '暂停释放前真实兼容画面');
      await p.clock.fastForward(2100); assert.ok(await p.evaluate(() => window.cloudHlsInstances.at(-1).reloads) >= 1);
      const starts = transcodeStarts.length, stops = transcodeStops.length;
      await video.evaluate(v => { v.currentTime = 2; v.dispatchEvent(new Event('timeupdate')); v.pause(); });
      await until(() => transcodeStops.length === stops + 1, '暂停立即请求停止当前兼容任务');
      assert.equal(transcodeStops.at(-1).id, `fixture-${starts}`);
      assert.equal(await p.evaluate(() => window.cloudHlsInstances.at(-1).stopLoads), 1);
      const reloads = await p.evaluate(() => window.cloudHlsInstances.at(-1).reloads);
      await until(() => quarkProgress.some(row => row.position === 5377 && row.duration === 7116.05), '暂停保存真实原片位置');
      await video.evaluate(v => { v.dispatchEvent(new Event('playing')); v.dispatchEvent(new Event('loadeddata')); v.dispatchEvent(new Event('play')); });
      await p.evaluate(() => window.cloudHlsInstances.at(-1).handlers.error?.('error', { fatal: true, type: 'networkError' }));
      await p.clock.fastForward(130000);
      assert.equal(transcodeStarts.length, starts, '暂停及迟到媒体错误不会自动重启');
      assert.equal(transcodeStops.length, stops + 1, '重复媒体事件不重复停止任务');
      assert.equal(await p.evaluate(() => window.cloudHlsInstances.at(-1).reloads), reloads, '暂停停止HLS清单重载');
      assert.equal(await video.evaluate(v => v.paused), true);
      await p.getByLabel('播放速度', { exact: true }).selectOption('1.5');
      await p.clock.fastForward(1000);
      assert.equal(transcodeStarts.length, starts, '兼容播放已暂停时修改倍速不能自动重启');
      assert.equal(await p.getByRole('button', { name: '播放', exact: true }).isEnabled(), true);
      await p.getByLabel('播放速度', { exact: true }).selectOption('1');
      await pressPlay(); await until(() => transcodeStarts.length === starts + 1 && playing(), '长时间暂停后明确恢复仅启动一次');
      assert.equal(transcodeStarts.at(-1).position, 5377);
      await until(playing, '恢复后的新媒体真正播放');

      holdTranscodeStop = true;
      const delayedStarts = transcodeStarts.length, delayedStops = transcodeStops.length;
      await video.evaluate(v => { v.currentTime = 3; v.pause(); });
      await until(() => typeof releaseTranscodeStop === 'function', '旧停止请求保持在途');
      await pressPlay();
      await timeline.evaluate(input => { input.value = '6000'; input.dispatchEvent(new Event('input')); input.dispatchEvent(new Event('change')); });
      await video.focus();
      for (const key of ['MediaPause', 'MediaPlay']) await video.evaluate((v, key) => v.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })), key);
      await p.clock.fastForward(1000); assert.equal(transcodeStarts.length, delayedStarts, '停止未确认前不并发启动新任务');
      holdTranscodeStop = false; releaseTranscodeStop(); releaseTranscodeStop = null;
      await until(() => transcodeStarts.length === delayedStarts + 1, '快速播放加定位只提交最新目标');
      assert.equal(transcodeStarts.at(-1).position, 6000, '等待旧停止时暂停后播放保留最新定位目标');
      await until(playing, '最新定位的新任务开始播放');
      await video.evaluate(v => v.dispatchEvent(new Event('pause')));
      assert.equal(transcodeStops.length, delayedStops + 1, 'seek和新媒体程序暂停不能误停新任务');

      holdTranscode = true; const resumedStarts = transcodeStarts.length, resumedStops = transcodeStops.length;
      await timeline.evaluate(input => { input.value = '6200'; input.dispatchEvent(new Event('input')); input.dispatchEvent(new Event('change')); });
      await until(() => typeof releaseTranscode === 'function', '新定位请求保持在途以检查最新播放意图');
      assert.equal(await p.getByRole('button', { name: '暂停', exact: true }).isEnabled(), true, '慢启动时仍可按最新意图暂停');
      await video.click();
      const pendingPlay = p.getByRole('button', { name: '播放', exact: true });
      assert.equal(await pendingPlay.isEnabled(), true, '启动中点击画面暂停后播放按钮不变灰');
      await p.getByLabel('播放速度', { exact: true }).selectOption('1.5');
      await p.clock.fastForward(1000); assert.equal(transcodeStarts.length, resumedStarts + 1, '启动中暂停后修改倍速不会并发请求新任务');
      assert.equal(await pendingPlay.isEnabled(), true, '启动中修改倍速保留用户暂停意图');
      if (tv) { await pendingPlay.focus(); await p.keyboard.press('Enter'); } else await pendingPlay.click();
      assert.equal(await p.getByRole('button', { name: '暂停', exact: true }).isEnabled(), true, '启动中恢复意图显示可用暂停按钮');
      holdTranscode = false; releaseTranscode(); releaseTranscode = null;
      await until(playing, '新启动在途暂停后播放仍按最新意图播放');
      assert.equal(transcodeStarts.length, resumedStarts + 2, '原启动完成后串行应用最新倍速');
      assert.equal(transcodeStarts.at(-1).speed, 1.5, '实际转码任务和浏览器播放倍速一致');
      assert.equal(transcodeStarts.at(-1).position, 6200);
      assert.equal(transcodeStops.length, resumedStops, '恢复的在途任务不被迟到暂停误停');

      holdTranscode = true; const cancelledStarts = transcodeStarts.length, cancelledStops = transcodeStops.length;
      await timeline.evaluate(input => { input.value = '6500'; input.dispatchEvent(new Event('input')); input.dispatchEvent(new Event('change')); });
      await until(() => typeof releaseTranscode === 'function', '定位启动在途');
      await video.evaluate(v => v.dispatchEvent(new KeyboardEvent('keydown', { key: 'MediaPlay', bubbles: true })));
      assert.equal(await video.evaluate(v => v.paused), true, '启动在途重复播放键不能重新拉起旧媒体');
      await p.getByRole('button', { name: '暂停', exact: true }).click();
      assert.equal(await p.getByRole('button', { name: '播放', exact: true }).isEnabled(), true, '取消在途启动后仍可主动继续');
      holdTranscode = false; releaseTranscode(); releaseTranscode = null;
      await until(() => transcodeStops.length === cancelledStops + 1, '用户再次暂停后停止迟到的新任务');
      assert.equal(transcodeStarts.length, cancelledStarts + 1);
      assert.equal(await video.evaluate(v => v.paused), true, '迟到启动结果不能恢复播放');
      assert.equal(await p.locator('#full-film-preview').isHidden(), true, '取消在途启动后隐藏定位预览');
      await pressPlay(); await until(playing, '明确播放可在取消后恢复');

      failTranscodeStop = true; const failedStarts = transcodeStarts.length, failedStops = transcodeStops.length;
      await video.evaluate(v => v.pause());
      await p.locator('.player-note').getByText(/后台任务停止失败/).waitFor();
      await p.clock.fastForward(10000); assert.equal(transcodeStops.length, failedStops + 1); assert.equal(transcodeStarts.length, failedStarts, '停止失败不假装释放或自动重试');
      failTranscodeStop = false;
      await pressPlay(); await until(() => transcodeStarts.length === failedStarts + 1 && playing(), '停止失败后仅明确播放重新创建任务');
      await until(playing, '停止失败后的新播放成功');
      await verifyCompatibilityPauseCycles(p, playing, pressPlay, true);

      holdTranscode = true; const leavingStops = transcodeStops.length, leavingStarts = transcodeStarts.length;
      const leavingJob = await video.evaluate(v => new URL(v.currentSrc).pathname.split('/')[3]);
      const cancelledStart = p.waitForEvent('requestfailed', { predicate: request => new URL(request.url()).pathname === '/api/transcode/start' });
      await timeline.evaluate(input => { input.value = '5000'; input.dispatchEvent(new Event('input')); input.dispatchEvent(new Event('change')); });
      await until(() => typeof releaseTranscode === 'function', '离开前启动在途');
      await p.locator('nav a[href="#home"]').click(); holdTranscode = false; releaseTranscode(); releaseTranscode = null;
      assert.match((await cancelledStart).failure()?.errorText || '', /ABORTED/, '离开后取消定位中的兼容启动请求');
      await until(() => transcodeStops.slice(leavingStops).some(value => value.id === leavingJob), '离开后停止已知的旧兼容任务');
      assert.equal(transcodeStarts.length, leavingStarts + 1, '取消定位后不再创建兼容任务');
      assert.equal(await p.locator('video').count(), 0, '旧响应不能重建已离开的播放器');
    });
    console.log('PASS 兼容播放暂停停止HLS及旧转码、长暂停原片位置单次恢复、迟到事件隔离、停止延迟快速play/seek合并、旧stop/新start在途暂停后播放以最新意图单次恢复、暂停取消迟到启动、停止失败保真和路由清理（桌面/TV）');
  }

  async function verifyFullFilmTimeline() {
    const time = value => { const seconds = Math.floor(value), hours = Math.floor(seconds / 3600); return `${hours ? hours + ':' : ''}${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`; };
    for (const tv of [false, true]) await withCloudFixture(async open => {
      quarkMode = 'requires'; quarkAssetPosition = 5375; transcodeMode = 'enabled'; transcodeDuration = 7116.05;
      const { page: p } = await open({ tv, clock: true }); await prepareCloudFile(p);
      await p.evaluate(() => {
        const add = window.addEventListener; window.filmListenerProbe = { registered: 0, afterStop: 0, stopped: false };
        window.addEventListener = function(type, listener, options) {
          if (options?.signal && ['pointerup', 'pointercancel', 'lostpointercapture', 'blur'].includes(type)) {
            window.filmListenerProbe.registered++;
            const original = listener; listener = function(event) { if (window.filmListenerProbe.stopped) window.filmListenerProbe.afterStop++; return original.call(this, event); };
          }
          return add.call(this, type, listener, options);
        };
        window.restoreFilmListenerProbe = () => { window.addEventListener = add; };
      });
      await playCloudFile(p);
      const video = p.locator('video'), frame = p.locator('.player-frame'), controls = p.locator('#full-film-controls'), timeline = p.getByLabel('原片进度', { exact: true }), volume = p.getByLabel('音量', { exact: true });
      const seekBadge = p.locator('#full-film-preview');
      const checkRemote = async fullscreen => {
        const tvOutput = resolve(process.env.TV_TEST_OUTPUT || '.test-output'); await mkdir(tvOutput, { recursive: true });
        const press = async (key, selector) => {
          await p.keyboard.press(key);
          const focus = await p.evaluate(selector => ({ expected: document.activeElement.matches(selector), actual: document.activeElement.outerHTML.slice(0, 130) }), selector);
          assert.ok(focus.expected, `电视遥控 ${key} 应聚焦 ${selector}，实际 ${focus.actual}`);
        };
        const back = async () => {
          if (fullscreen) assert.equal(await p.evaluate(() => window.__vipTvBack()), true, '电视系统返回优先收起播放器子层');
          else await p.keyboard.press('Escape');
        };
        const play = '.player-film-controls > .player-toolbar > button:first-child', subtitle = '[aria-controls="player-subtitle-menu"]';
        const quality = p.getByLabel('播放画质', { exact: true }), before = await quality.inputValue();
        await video.focus(); await press('ArrowDown', play);
        await press('ArrowRight', '[aria-label="播放画质"]');
        await press('Enter', '.tv-quark-picker button[aria-pressed=true]');
        assert.ok(await p.locator('.tv-quark-picker').evaluate(el => !document.fullscreenElement || document.fullscreenElement.contains(el)), '选项在全屏元素内');
        await press('ArrowUp', '.tv-quark-option'); await back();
        assert.ok(await quality.evaluate(el => el === document.activeElement), '取消选择恢复画质焦点');
        await press('ArrowRight', subtitle);
        assert.equal(await quality.inputValue(), before, '横向经过画质选择不会触发重新转码');
        const name = `${fullscreen ? 'full' : 'inline'}-${p.viewportSize().width}`;
        assert.ok(await controls.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1), '电视播放控制条无需内层滚动');
        await frame.screenshot({ path: join(tvOutput, `tv-remote-${name}.png`) });
        await press('Enter', '.subtitle-choice[aria-pressed=true]');
        await frame.screenshot({ path: join(tvOutput, `tv-subtitles-${name}.png`) });
        await press('ArrowUp', '.subtitle-close'); await press('ArrowDown', '.subtitle-choice');
        await press('ArrowDown', '.subtitle-choice,.subtitle-actions button');
        await back();
        assert.ok(await p.evaluate(selector => document.activeElement.matches(selector), subtitle), '关闭字幕面板回到字幕键');
        await press('ArrowRight', 'button');
        assert.equal(await p.evaluate(() => document.activeElement.textContent), fullscreen ? '退出全屏' : '全屏');
        await press('ArrowRight', 'select[aria-label="播放速度"]');
        await press('Enter', '.tv-quark-option'); await press('ArrowDown', '.tv-quark-option');
        await back(); await press('ArrowRight', '.tv-mute');
        await press('ArrowUp', 'input[aria-label="音量"]'); await press('ArrowDown', '.tv-mute');
        await press('ArrowLeft', 'select[aria-label="播放速度"]'); await press('ArrowLeft', 'button');
        await press('ArrowUp', '#full-film-progress'); await press('ArrowDown', play);
        await back();
        assert.ok(await video.evaluate(v => document.activeElement === v), '收起控制条应恢复视频焦点');
        await video.dispatchEvent('pause');
        await frame.dispatchEvent('pointerenter', { pointerType: 'mouse', clientX: 140, clientY: 130 });
        assert.equal(await controls.isVisible(), false, '返回可立即收起遥控控制条');
        assert.equal(await p.evaluate(() => Boolean(document.fullscreenElement)), fullscreen, '关闭控制条不提前退出全屏');
        await press('ArrowDown', play); await press('ArrowUp', '#full-film-progress'); await press('ArrowUp', 'video');
      };
      const seekGeometry = () => timeline.evaluate(input => {
        const badge = document.querySelector('#full-film-preview'), panel = input.closest('#full-film-controls');
        return { range: input.getBoundingClientRect().toJSON(), badge: badge.getBoundingClientRect().toJSON(), panel: panel.getBoundingClientRect().toJSON(), pageOverflow: document.documentElement.scrollWidth - innerWidth, panelOverflow: panel.scrollWidth - panel.clientWidth, verticalOverflow: panel.scrollHeight - panel.clientHeight };
      });
      const assertSeekPreview = async (before, label) => {
        assert.equal(await seekBadge.isVisible(), true, `${label}浮动预览可见`);
        assert.equal(await seekBadge.textContent(), `跳转至 ${time(Number(await timeline.inputValue()))}`, `${label}浮动预览显示目标时间`);
        assert.doesNotMatch(await p.locator('#full-film-time').textContent(), /跳转至/, `${label}正常时钟不包含预览文案`);
        const after = await seekGeometry();
        for (const key of ['x', 'width']) assert.ok(Math.abs(after.range[key] - before.range[key]) <= 1, `${label}预览不能改变轨道${key} ${JSON.stringify({ before: before.range, after: after.range })}`);
        assert.ok(after.badge.left >= after.panel.left - 1 && after.badge.right <= after.panel.right + 1 && after.badge.top >= after.panel.top - 1 && after.badge.bottom <= after.panel.bottom + 1, `${label}浮动预览不能被控件容器裁切 ${JSON.stringify(after)}`);
        assert.ok(after.pageOverflow <= 1 && after.panelOverflow <= before.panelOverflow + 1, `${label}浮动预览不能产生横向滚动 ${JSON.stringify(after)}`);
        assert.ok(after.verticalOverflow <= before.verticalOverflow + 1, `${label}浮动预览不能增加控件内部滚动`);
      };
      const previewBounds = async label => {
        await timeline.scrollIntoViewIfNeeded(); await timeline.focus();
        const before = await seekGeometry(), clock = await p.locator('#full-film-time').textContent(), starts = transcodeStarts.length;
        assert.equal(await seekBadge.getAttribute('aria-hidden'), 'true', '定位预览由进度条aria-valuetext提供辅助说明');
        assert.equal(await seekBadge.evaluate(el => getComputedStyle(el).pointerEvents), 'none', '浮动预览不能拦截进度条指针');
        for (const position of [0, 3599, 3600, Number(await timeline.getAttribute('max'))]) {
          await timeline.evaluate((input, position) => { input.value = String(position); input.dispatchEvent(new Event('input', { bubbles: true })); }, position);
          await assertSeekPreview(before, `${label} ${position}秒`);
          assert.equal(await p.locator('#full-film-time').textContent(), clock, '未提交预览不改写实际播放时间');
        }
        await p.screenshot({ path: join(output, `seek-preview-${tv ? 'tv' : 'desktop'}-${label}.png`) });
        await timeline.dispatchEvent('pointercancel', { pointerId: 101, pointerType: 'touch' });
        assert.equal(await seekBadge.isHidden(), true, '取消几何检查预览后隐藏标签');
        assert.equal(transcodeStarts.length, starts, '浮动预览不提交定位任务');
      };
      await video.evaluate(v => { window.filmPlayingCount = 0; v.addEventListener('playing', () => window.filmPlayingCount++); });
      await frame.evaluate(frame => {
        window.filmFullscreenCount = 0; window.filmControlEvents = [];
        const record = event => { if (event.type === 'fullscreenchange') window.filmFullscreenCount++; window.filmControlEvents.push({ type: event.type, at: Date.now(), idle: frame.classList.contains('player-controls-idle'), active: document.activeElement?.tagName }); if (window.filmControlEvents.length > 40) window.filmControlEvents.shift(); };
        for (const name of ['pointermove', 'focusin', 'focusout', 'fullscreenchange']) frame.addEventListener(name, record);
        for (const name of ['playing', 'waiting', 'pause', 'canplay']) frame.querySelector('video').addEventListener(name, record);
        new MutationObserver(() => record({ type: 'class' })).observe(frame, { attributes: true, attributeFilter: ['class'] });
      });
      const playControl = async (keyboard = false) => {
        const before = await p.evaluate(() => window.filmPlayingCount), play = p.getByRole('button', { name: '播放', exact: true });
        if (keyboard) { await play.focus(); await p.keyboard.press('Enter'); } else await play.click();
        await until(() => p.evaluate(before => window.filmPlayingCount > before && !document.querySelector('video').paused, before), '控件激活后收到真实playing再开始闲置计时');
      };
      const rangeEdges = async (range, label) => {
        const saved = await range.inputValue(), cdp = await p.context().newCDPSession(p), measured = [];
        try {
          const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
          const find = (node, predicate) => {
            if (predicate(node)) return node;
            for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) { const found = find(child, predicate); if (found) return found; }
          };
          const attr = (node, name) => { const i = node.attributes?.indexOf(name); return i >= 0 ? node.attributes[i + 1] : undefined; };
          const input = find(root, node => node.nodeName === 'INPUT' && attr(node, 'aria-label') === label);
          const thumb = input && find(input, node => attr(node, 'id') === 'thumb');
          assert.ok(thumb, `${label}必须测量真实Chromium滑块`);
          for (const edge of ['min', 'max']) {
            await range.evaluate((input, edge) => { input.value = input[edge]; }, edge);
            const box = await range.boundingBox(), { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: thumb.backendNodeId });
            const borders = await range.evaluate(input => { const s = getComputedStyle(input); return { left: parseFloat(s.borderLeftWidth), right: parseFloat(s.borderRightWidth) }; });
            const xs = model.border.filter((_value, index) => index % 2 === 0);
            const gap = edge === 'min' ? Math.min(...xs) - box.x - borders.left : box.x + box.width - borders.right - Math.max(...xs);
            measured.push({ edge, gap, input: box, thumb: model.border });
          }
          const mode = await p.evaluate(() => document.fullscreenElement ? 'fullscreen' : 'window');
          await writeFile(join(output, `range-edges-${tv ? 'tv' : 'desktop'}-${p.viewportSize().width}-${mode}-${label}.json`), JSON.stringify(measured, null, 2));
          for (const { edge, gap } of measured) assert.ok(Math.abs(gap) <= 2, `${label} ${edge}滑块应到达轨道边缘，实际内缩${gap}px`);
          return measured;
        } finally { await range.evaluate((input, value) => { input.value = value; }, saved); await cdp.detach(); }
      };
      const shown = async label => { assert.equal(await frame.evaluate(el => el.classList.contains('player-controls-idle')), false, label); assert.equal(await controls.isVisible(), true, label); };
      const hidden = async label => {
        const state = await video.evaluate(v => ({ paused: v.paused, ended: v.ended, readyState: v.readyState, time: v.currentTime, active: document.activeElement?.outerHTML?.slice(0, 240) }));
        const idle = await frame.evaluate(el => el.classList.contains('player-controls-idle'));
        if (!idle) await writeFile(join(output, `compatible-control-events-${tv ? 'tv' : 'desktop'}.json`), JSON.stringify(await p.evaluate(() => window.filmControlEvents), null, 2));
        assert.equal(idle, true, `${label} ${JSON.stringify(state)}`); await until(() => controls.isHidden(), label);
      };
      const overlay = async () => {
        const boxes = await frame.evaluate(el => ({ surface: el.querySelector('.player-surface').getBoundingClientRect().toJSON(), controls: el.querySelector('#full-film-controls').getBoundingClientRect().toJSON() }));
        await writeFile(join(output, `compatible-overlay-${tv ? 'tv' : 'desktop'}-${p.viewportSize().width}.json`), JSON.stringify(boxes, null, 2));
        assert.ok(boxes.controls.top >= boxes.surface.top && boxes.controls.bottom <= boxes.surface.bottom + 1, `完整控件悬浮在视频底部，不挤占画面高度 ${JSON.stringify(boxes)}`);
      };
      // Reproduce a newly generated two-second HLS window while the original movie is almost two hours.
      await video.evaluate(v => { Object.defineProperty(v, 'duration', { configurable: true, get: () => 2.021333 }); v.currentTime = 1; v.dispatchEvent(new Event('timeupdate')); });
      await p.getByRole('button', { name: '暂停', exact: true }).click();
      await controls.waitFor(); assert.equal(await video.evaluate(v => v.controls), false, '完整时间轴替代原生两秒短条');
      assert.equal(await timeline.getAttribute('max'), '7116.05');
      assert.match(await p.locator('#full-film-time').textContent(), /1:29:36 \/ 1:58:36/);
      assert.ok(Number(await timeline.inputValue()) >= 5375);
      assert.equal(await video.evaluate(v => v.duration), 2.021333, '不伪造原生媒体时长');
      await video.focus(); await p.keyboard.press(tv ? 'Enter' : 'Space'); await until(() => video.evaluate(v => !v.paused), '完整控件保留视频键盘播放');
      await p.getByRole('button', { name: '暂停', exact: true }).click();
      await p.getByRole('button', { name: '静音', exact: true }).click(); assert.equal(await video.evaluate(v => v.muted), true);
      await p.getByRole('button', { name: '取消静音', exact: true }).click();
      await p.getByLabel('音量', { exact: true }).fill('0.35'); await p.getByLabel('音量', { exact: true }).dispatchEvent('input');
      assert.ok(Math.abs(await video.evaluate(v => v.volume) - .35) < .001); assert.equal(await video.evaluate(v => v.muted), false);
      await rangeEdges(timeline, '原片进度'); await rangeEdges(volume, '音量'); await overlay();
      {
        const box = await volume.boundingBox(), y = box.y + box.height / 2;
        await p.mouse.click(box.x + 1, y); assert.equal(await video.evaluate(v => v.volume), 0, '真实点击音量左端为零');
        await p.mouse.click(box.x + box.width - 1, y); assert.equal(await video.evaluate(v => v.volume), 1, '真实点击音量右端为最大');
        await p.mouse.move(box.x + 1, y); await p.mouse.down(); await p.mouse.move(box.x + box.width - 1, y, { steps: 8 }); await p.mouse.up();
        assert.equal(await video.evaluate(v => v.volume), 1, '真实拖动音量到右端为最大');
        await volume.focus(); await p.keyboard.press('Home'); assert.equal(await video.evaluate(v => v.volume), 0);
        await p.keyboard.press('End'); assert.equal(await video.evaluate(v => v.volume), 1);
        await p.keyboard.press('ArrowLeft'); assert.ok(Math.abs(await video.evaluate(v => v.volume) - .95) < .001);
        await p.keyboard.press('ArrowRight'); assert.equal(await video.evaluate(v => v.volume), 1); assert.equal(await video.evaluate(v => v.muted), false);
      }
      if (tv) {
        const original = p.viewportSize();
        await p.setViewportSize({ width: 1024, height: 576 }); await checkRemote(false);
        await p.setViewportSize(original); await checkRemote(false);
      } else {
        await openPlaybackSubtitles(p);
        await p.getByLabel('添加字幕文件', { exact: true }).setInputFiles({ name: 'timeline.srt', mimeType: 'text/plain', buffer: Buffer.from('1\n01:40:00,000 --> 01:40:03,000\n全片定位字幕\n') });
        await p.getByText('本机字幕已添加。', { exact: true }).waitFor();
        await subtitleToolbarButton(p).click();
      }
      await p.getByRole('button', { name: '全屏', exact: true }).click();
      await until(() => p.evaluate(() => document.fullscreenElement?.classList.contains('player-frame')), '完整时间轴与基本控件共同进入全屏');
      assert.equal(await controls.evaluate(el => document.fullscreenElement.contains(el)), true);
      await overlay(); await rangeEdges(timeline, '原片进度'); await rangeEdges(volume, '音量');
      await previewBounds('fullscreen');
      {
        await playControl();
        const box = await frame.boundingBox(); await p.mouse.move(box.x + box.width / 3, box.y + box.height / 3);
        for (let i = 0; i < 3; i++) { await p.clock.fastForward(1000); await video.evaluate(v => v.dispatchEvent(new Event('timeupdate'))); }
        await p.clock.fastForward(1); await hidden('播放timeupdate不能反复唤醒全屏悬浮控件');
        await p.screenshot({ path: join(output, `compatible-controls-idle-${tv ? 'tv' : 'desktop'}.png`) });
        await p.mouse.move(box.x + box.width / 2, box.y + box.height / 3); await shown('鼠标移动唤醒兼容控件');
        await p.clock.fastForward(3001); await hidden('鼠标停止后兼容控件再次自动隐藏');
        await video.focus();
        if (tv) {
          await video.evaluate(v => v.blur()); assert.equal(await p.evaluate(() => document.activeElement === document.body), true);
          await p.keyboard.press('ArrowDown'); await shown('TV隐藏控件且焦点丢失到body时首个方向键立即唤醒');
          await timeline.focus();
        }
        await p.keyboard.press('Tab');
        assert.equal(await controls.evaluate(el => el.contains(document.activeElement)), true, '键盘或TV方向键唤醒并进入控件');
        await p.clock.fastForward(5000); await shown('键盘焦点停留控件时保持可操作');
        await p.mouse.move(box.x + box.width * .6, box.y + box.height / 3);
        await p.clock.fastForward(3001); await hidden('真实鼠标移动恢复鼠标模式，不被旧键盘焦点永久锁住');
        await p.mouse.move(box.x + box.width * .55, box.y + box.height / 3);
        await p.getByRole('button', { name: '静音', exact: true }).click();
        assert.equal(await video.evaluate(v => v.paused), false, '兼容全屏静音点击不能误暂停');
        await p.clock.fastForward(3001); await hidden('全屏鼠标点击后静止在按钮上也隐藏控制条');
        await p.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
        await p.clock.fastForward(3001); await hidden('离开控件后鼠标点击留下的焦点不能永久阻止隐藏');
        const fullscreenSurface = frame.locator('.player-surface');
        await fullscreenSurface.click(); await until(() => video.evaluate(v => v.paused), '兼容全屏单击画面暂停'); await shown('暂停立即显示兼容控件');
        assert.equal(await p.getByRole('button', { name: '播放', exact: true }).isEnabled(), true, '兼容暂停后播放按钮可用');
        await p.clock.fastForward(5000); await hidden('全屏暂停后鼠标静止隐藏控制条');
        await p.mouse.move(box.x + box.width / 2 + 2, box.y + box.height / 3); await shown('全屏暂停后移动唤醒');
        await p.getByRole('button', { name: '取消静音', exact: true }).click();
        assert.equal(await video.evaluate(v => v.paused), true, '暂停中取消静音不能误恢复');
        await p.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
        await fullscreenSurface.click(); await until(() => video.evaluate(v => !v.paused), '兼容全屏再次单击画面恢复');
        await fullscreenSurface.click(); await until(() => video.evaluate(v => v.paused), '重复画面暂停不触发双次切换');
        await playControl(true);
        await p.clock.fastForward(3001); await hidden('键盘激活播放后仍按闲置时间隐藏');
        await video.evaluate(v => v.pause());
        await video.dispatchEvent('pause');
        await hidden('迟到的暂停事件不能在鼠标静止时唤醒控件');
        await p.mouse.move(box.x + box.width * .45, box.y + box.height / 3); await shown('暂停后移动鼠标唤醒控件');
      }
      if (tv) {
        const tvOutput = resolve(process.env.TV_TEST_OUTPUT || '.test-output'); await mkdir(tvOutput, { recursive: true });
        const fullscreenLayouts = [];
        for (const viewport of [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }]) {
          await p.setViewportSize(viewport);
          await rangeEdges(timeline, '原片进度'); await rangeEdges(volume, '音量'); await overlay();
          await checkRemote(true);
          for (const button of await controls.getByRole('button').all()) for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) {
            await button.focus(); await p.keyboard.press(key);
            assert.equal(await p.evaluate(() => document.fullscreenElement.contains(document.activeElement)), true, `TV全屏${key}不把焦点移到屏外控件`);
          }
          await video.focus(); await p.keyboard.press('ArrowDown');
          assert.equal(await controls.evaluate(el => el.contains(document.activeElement)), true, 'TV全屏下键进入完整播放控件');
          assert.equal(await video.evaluate(v => { v.focus(); v.blur(); return document.activeElement === document.body; }), true, '模拟全屏原生焦点丢失到body');
          await p.keyboard.press('ArrowDown');
          await until(() => p.evaluate(() => document.fullscreenElement.contains(document.activeElement)), 'TV全屏body焦点由方向键恢复到屏内');
          await p.evaluate(() => {
            const control = document.createElement('button'); control.textContent = '临时全屏控件';
            document.fullscreenElement.append(control); control.focus(); control.remove();
          });
          await until(() => p.evaluate(() => document.fullscreenElement.contains(document.activeElement)), 'TV全屏移除当前末端控件后MutationObserver恢复屏内焦点');
          const layout = await controls.evaluate(el => ({ width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth - innerWidth, controls: el.getBoundingClientRect().toJSON() }));
          assert.ok(layout.overflow <= 1 && layout.controls.top >= 0 && layout.controls.bottom <= layout.height, 'TV全屏完整控制条在视口内且不溢出');
          assert.equal(await controls.evaluate(el => el.scrollHeight <= el.clientHeight + 1), true, '正常TV全屏控件无需内部滚动');
          fullscreenLayouts.push(layout); await p.screenshot({ path: join(tvOutput, `tv-${viewport.width}-fullscreen.png`) });
        }
        await writeFile(join(tvOutput, 'tv-fullscreen-layouts.json'), JSON.stringify(fullscreenLayouts, null, 2));
        await p.getByRole('button', { name: '退出全屏', exact: true }).focus();
        await p.keyboard.press('Enter');
      } else await p.getByRole('button', { name: '退出全屏', exact: true }).click();
      await until(() => p.evaluate(() => !document.fullscreenElement), '完整播放器退出全屏');
      await shown('退出全屏保留可操作的兼容控件'); await overlay();
      await playControl();
      let fullscreenEvents = await p.evaluate(() => window.filmFullscreenCount);
      await p.getByRole('button', { name: '全屏', exact: true }).focus(); await p.keyboard.press('Enter');
      await until(() => p.evaluate(before => window.filmFullscreenCount > before && document.fullscreenElement?.classList.contains('player-frame'), fullscreenEvents), '键盘Enter激活后收到真实fullscreenchange');
      await frame.locator('.player-surface').hover({ position: { x: 100, y: 100 } });
      await p.clock.fastForward(3001); await hidden('键盘激活全屏后仍按闲置时间隐藏');
      fullscreenEvents = await p.evaluate(() => window.filmFullscreenCount);
      await p.evaluate(() => document.exitFullscreen());
      await until(() => p.evaluate(before => window.filmFullscreenCount > before && !document.fullscreenElement, fullscreenEvents), '退出后收到真实fullscreenchange');
      await shown('退出全屏立即显示窗口控件');
      await p.clock.fastForward(3001); await hidden('窗口模式兼容控件同样闲置隐藏');
      await frame.dispatchEvent('pointerdown', { pointerId: 99, pointerType: 'touch', bubbles: true }); await shown('触摸视频唤醒窗口控件');
      await frame.dispatchEvent('pointercancel', { pointerId: 99, pointerType: 'touch', bubbles: true });
      await video.evaluate(v => v.pause());
      const before = transcodeStarts.length, progress = quarkProgress.length;
      holdTranscode = true;
      await timeline.evaluate(input => { input.focus(); input.value = '6000'; input.dispatchEvent(new Event('input', { bubbles: true })); input.blur(); });
      await video.evaluate(v => v.dispatchEvent(new Event('timeupdate')));
      assert.equal(await timeline.inputValue(), '6000', '失焦和播放进度更新不能覆盖尚未提交的定位');
      assert.equal(await timeline.getAttribute('max'), '7116.05', '拖动期间保留原时间轴范围');
      await timeline.dispatchEvent('change');
      await until(() => transcodeStarts.length === before + 1, '超出当前HLS窗口的完整影片定位');
      assert.equal(transcodeStarts.at(-1).position, 6000); assert.ok(transcodeStarts.at(-1).quarkAsset);
      assert.equal(await timeline.isDisabled(), true, '定位在途不能反复拖动');
      await p.clock.fastForward(4000); await shown('定位加载在途时控件不能自动隐藏');
      assert.equal(await p.locator('#full-film-preview').textContent(), '跳转至 1:40:00');
      assert.equal(await p.locator('#full-film-preview').isVisible(), true);
      assert.notEqual(app.store.get('history', cloudFilm.key)?.position, 6000, '定位成功前不能把目标当作已观看历史');
      holdTranscode = false; releaseTranscode(); releaseTranscode = null;
      await until(() => video.evaluate(v => v.readyState >= 2 && !v.paused && v.currentSrc.includes('/api/transcode/')).catch(() => false), '绝对定位后重新解码');
      await assertVideoFrames(video, '完整影片定位后真实画面');
      await video.evaluate(v => { v.currentTime = 1; v.dispatchEvent(new Event('timeupdate')); [...document.querySelectorAll('#full-film-controls button')].find(button => button.textContent === '暂停').click(); });
      await until(() => quarkProgress.slice(progress).some(row => row.position === 6001 && row.duration === 7116.05), '完整影片定位后只加一次offset并同步原始时长');
      assert.match(await p.locator('#full-film-time').textContent(), /1:40:01 \/ 1:58:36/);
      assert.equal(await p.locator('#full-film-preview').isHidden(), true, '实际定位成功后隐藏预览');
      if (!tv) await until(() => video.evaluate(v => [...v.textTracks].some(t => [...(t.activeCues || [])].some(c => c.text === '全片定位字幕'))), '完整时间轴定位保持字幕原片时间');
      {
        const keys = transcodeStarts.length; holdTranscode = true; await timeline.focus(); await p.keyboard.press('ArrowRight');
        await until(() => transcodeStarts.length === keys + 1, '键盘与TV方向键调整完整影片进度');
        assert.equal(transcodeStarts.at(-1).position, 6002, '方向键按原片秒数定位而非片段时间');
        assert.equal(await p.locator('#full-film-preview').textContent(), '跳转至 1:40:02', '键盘与TV输入同样显示异步定位目标');
        assert.equal(await p.locator('#full-film-preview').isVisible(), true);
        holdTranscode = false; releaseTranscode(); releaseTranscode = null;
        await until(() => video.evaluate(v => v.readyState >= 2 && !v.paused).catch(() => false), '方向键定位后继续播放');
      }
      if (!tv) for (const target of [0, .35, .65]) {
        const drag = target === .65;
        if (!drag) await p.getByRole('button', { name: '暂停', exact: true }).click();
        await timeline.scrollIntoViewIfNeeded(); const box = await timeline.boundingBox(), beforePreview = await seekGeometry(); assert.ok(box);
        const count = transcodeStarts.length, duration = Number(await timeline.getAttribute('max'));
        holdTranscode = true; let selected;
        if (drag) {
          const position = Number(await timeline.inputValue());
          await p.mouse.move(box.x + box.width * position / duration, box.y + box.height / 2); await p.mouse.down();
          for (const fraction of [0, .49, .51, 1, .65]) {
            await p.mouse.move(box.x + (fraction === 0 ? 1 : fraction === 1 ? box.width - 1 : box.width * fraction), box.y + box.height / 2, { steps: 4 });
            await assertSeekPreview(beforePreview, `真实拖动${fraction}`);
          }
          await p.clock.fastForward(4000); await shown('播放中持续拖动进度条时保持显示');
          selected = Number(await timeline.inputValue());
          assert.equal(await p.locator('#full-film-preview').textContent(), `跳转至 ${time(selected)}`, '真实拖动实时显示将跳转的原片时间');
          assert.equal(await timeline.getAttribute('aria-valuetext'), `跳转至 ${time(selected)} / 1:58:36`);
          assert.equal(transcodeStarts.length, count, '拖动预览阶段不提交定位');
          await timeline.evaluate(input => input.blur()); await video.evaluate(v => v.dispatchEvent(new Event('timeupdate')));
          assert.equal(Number(await timeline.inputValue()), selected, '真实拖动后的失焦进度更新保留所选时间');
          assert.equal(await p.locator('#full-film-preview').textContent(), `跳转至 ${time(selected)}`, '失焦和旧视频时间更新不能清除拖动预览');
          await assertSeekPreview(beforePreview, '拖动失焦与timeupdate后');
          await p.mouse.up();
        } else {
          await timeline.evaluate(input => input.addEventListener('input', () => { input.blur(); document.querySelector('video').dispatchEvent(new Event('timeupdate')); }, { once: true }));
          await p.mouse.click(box.x + (target === 0 ? 1 : box.width * target), box.y + box.height / 2);
        }
        await until(() => transcodeStarts.length === count + 1, drag ? '真实鼠标拖动提交一次定位' : '真实鼠标点击提交一次定位');
        const requested = transcodeStarts.at(-1).position;
        if (target === 0) assert.equal(requested, 0, '点击进度条最左端真实提交原片零秒');
        else assert.ok(Math.abs(requested / duration - target) < .03, '点击或拖动保留原片绝对时间而非回到0');
        if (drag) assert.equal(requested, selected, '拖动提交捕获的时间');
        assert.equal(await timeline.isDisabled(), true);
        await assertSeekPreview(beforePreview, '鼠标定位请求在途');
        if (drag) {
          await video.evaluate(v => v.dispatchEvent(new Event('timeupdate')));
          assert.equal(await p.locator('#full-film-preview').textContent(), `跳转至 ${time(selected)}`, '异步定位在途保留目标时间');
          assert.equal(await timeline.getAttribute('aria-valuetext'), `跳转至 ${time(selected)} / 1:58:36`);
          assert.equal(quarkProgress.slice(progress).some(row => row.position === selected), false, '预览目标不能冒充已播放进度');
        }
        holdTranscode = false; releaseTranscode(); releaseTranscode = null;
        await until(() => video.evaluate(v => v.readyState >= 2 && !v.paused && v.currentSrc.includes('/api/transcode/')).catch(() => false), '鼠标定位后继续解码播放');
        if (drag) {
          await video.evaluate(v => { v.currentTime = 1; v.dispatchEvent(new Event('timeupdate')); v.pause(); v.dispatchEvent(new Event('pause')); });
          await until(() => quarkProgress.slice(progress).some(row => row.position === selected + 1 && row.duration === 7116.05), '拖动确认后仅加一次原片offset');
          assert.equal(await p.locator('#full-film-time').textContent(), `${time(selected + 1)} / 1:58:36`);
          assert.equal(await p.locator('#full-film-preview').isHidden(), true, '拖动定位确认后隐藏预览');
        }
      }
      await video.evaluate(v => { v.pause(); v.dispatchEvent(new Event('timeupdate')); });
      const prior = await p.locator('#full-film-time').textContent(), failedProgress = quarkProgress.length;
      holdTranscode = true;
      await timeline.evaluate(input => { input.value = input.max; input.dispatchEvent(new Event('input', { bubbles: true })); });
      assert.equal(await p.locator('#full-film-preview').textContent(), '跳转至 1:58:36');
      assert.equal(await p.locator('#full-film-preview').isVisible(), true);
      await timeline.dispatchEvent('change'); await until(() => typeof releaseTranscode === 'function', '末尾定位挂起');
      assert.ok(transcodeStarts.at(-1).position > 7115 && transcodeStarts.at(-1).position < 7116.05);
      transcodeMode = 'timeout'; holdTranscode = false; releaseTranscode(); releaseTranscode = null;
      await p.locator('.player-note').getByText(/正在重试一次/).waitFor(); await p.clock.fastForward(700);
      await p.locator('.player-note').getByText(/兼容播放已中断.*兼容播放启动超时/).waitFor();
      assert.equal(await p.locator('#full-film-time').textContent(), prior, '定位失败撤回预览并保留实际播放位置');
      assert.equal(await p.locator('#full-film-preview').isHidden(), true, '定位失败隐藏浮动预览');
      assert.equal(quarkProgress.slice(failedProgress).some(row => row.position > 7115), false, '失败目标不写入观看进度');
      transcodeMode = 'enabled';
      await timeline.evaluate(input => { input.value = '0'; input.dispatchEvent(new Event('input', { bubbles: true })); });
      assert.equal(await p.locator('#full-film-preview').textContent(), '跳转至 00:00');
      assert.equal(await p.locator('#full-film-preview').isVisible(), true, '零秒目标也显示浮动预览');
      await timeline.dispatchEvent('pointercancel', { pointerId: 100, pointerType: 'touch' });
      assert.equal(await p.locator('#full-film-time').textContent(), prior, '取消触摸拖动撤回零秒预览');
      assert.equal(await p.locator('#full-film-preview').isHidden(), true, '取消触摸拖动隐藏浮动预览');
      await video.evaluate(v => v.pause());
      await shown('切换手机视口前暂停控件可见');
      await p.setViewportSize({ width: 390, height: 844 }); assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, '完整控件手机无横向溢出');
      await rangeEdges(timeline, '原片进度'); await rangeEdges(volume, '音量'); await overlay();
      await previewBounds('mobile');
      const fullButton = p.getByRole('button', { name: '全屏', exact: true });
      await fullButton.focus();
      const lastControl = await fullButton.evaluate(button => {
        const toolbar = button.closest('#full-film-controls');
        return { controls: toolbar.getBoundingClientRect().toJSON(), button: button.getBoundingClientRect().toJSON(), needsScroll: toolbar.scrollHeight > toolbar.clientHeight + 1 };
      });
      assert.ok(lastControl.button.top >= lastControl.controls.top - 1 && lastControl.button.bottom <= lastControl.controls.bottom + 1, '窄窗口末尾全屏按钮聚焦后自动滚入控件可见区域');
      if (!tv) assert.equal(lastControl.needsScroll, false, '普通手机完整控件无需内部滚动');
      await p.screenshot({ path: join(output, `full-film-timeline-${tv ? 'tv' : 'mobile'}.png`), fullPage: true });
      transcodeDuration = null; await p.locator('.player-toolbar').getByRole('button', { name: '重新兼容播放', exact: true }).click();
      await until(() => video.evaluate(v => v.readyState >= 2 && !v.paused).catch(() => false), '未知原总长仍能播放');
      assert.equal(await timeline.isHidden(), true, '未知总长不展示伪造完整时间轴'); assert.equal(await video.evaluate(v => v.controls), false);
      assert.equal(await p.locator('#full-film-preview').isHidden(), true, '未知总长不显示定位预览');
      await p.locator('.player-frame').hover({ position: { x: 10, y: 10 } }); assert.equal(await controls.isVisible(), true, '未知总长仍可使用统一播放和音量控件');
      quarkMode = 'webm'; await p.locator('.player-toolbar').getByRole('button', { name: '重试夸克播放', exact: true }).click();
      await until(() => p.locator('video').evaluate(v => v.readyState >= 2 && v.currentSrc.includes('/api/quark/media/')).catch(() => false), '切回直接播放');
      assert.equal(await p.locator('video').evaluate(v => v.controls), false, '切回直放继续使用统一控件'); assert.equal(await p.locator('#full-film-controls').isVisible(), true);
      await p.evaluate(() => { window.previousFilmVideo = document.querySelector('video'); window.previousFilmTimeline = document.querySelector('#full-film-progress'); });
      const stoppedStarts = transcodeStarts.length;
      await p.locator('nav a[href="#home"]').click(); await until(() => p.locator('video').count().then(count => count === 0), '离开路由卸载播放器');
      await p.evaluate(() => {
        window.previousFilmTimeline.value = '100'; window.previousFilmTimeline.dispatchEvent(new Event('input')); window.previousFilmTimeline.dispatchEvent(new Event('change'));
        window.previousFilmVideo.dispatchEvent(new Event('timeupdate')); window.previousFilmVideo.dispatchEvent(new Event('seeked'));
        window.filmListenerProbe.stopped = true;
        for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) window.dispatchEvent(new PointerEvent(type, { pointerId: 1 }));
        window.dispatchEvent(new Event('blur'));
      });
      await p.clock.fastForward(10000);
      const listeners = await p.evaluate(() => window.filmListenerProbe);
      assert.equal(transcodeStarts.length, stoppedStarts, '旧播放器迟到的拖动与媒体事件不能提交新定位');
      assert.ok(listeners.registered >= 4); assert.equal(listeners.afterStop, 0, '退出路由移除兼容控件的window监听器');
      await p.evaluate(() => window.restoreFilmListenerProbe());
    });
    console.log('PASS 完整7116.05秒/5375偏移、原生滑块端点与浮动预览不挤压轨道/零秒跨小时末尾/全屏手机TV不裁切、音量/进度真实交互、兼容悬浮控件闲置隐藏/唤醒/暂停/加载/拖动/TV键盘焦点/路由清理、字幕与未知时长/直放回退');
  }

  async function verifyQuarkPlaybackQuality() {
    for (const tv of [false, true]) await withCloudFixture(async open => {
      quarkQualityFixture = 'official'; const { page: p } = await open({ tv, clock: true }); await prepareCloudFile(p); await playCloudFile(p);
      const video = p.locator('video'), quality = p.getByLabel('播放画质', { exact: true }), mode = p.getByLabel('当前播放方式', { exact: true }), jobs = transcodeStarts.length, plays = quarkCount('/api/quark/playback');
      await video.evaluate(v => { window.qualityVideo = v; window.qualityEvents = []; for (const type of ['pause', 'play', 'loadedmetadata', 'loadeddata', 'playing', 'seeking', 'seeked']) v.addEventListener(type, () => window.qualityEvents.push({ type, token: new URL(v.currentSrc || location.href).searchParams.get('token'), time: v.currentTime, paused: v.paused, ready: v.readyState })); v.currentTime = 4; });
      await openPlaybackSubtitles(p); await p.getByLabel('添加字幕文件', { exact: true }).setInputFiles({ name: 'quality.srt', mimeType: 'text/plain', buffer: Buffer.from('1\n00:00:00,000 --> 00:00:10,000\n画质切换字幕\n') });
      await p.getByText('本机字幕已添加。', { exact: true }).waitFor();
      if (tv) await p.getByRole('button', { name: '关闭字幕面板' }).click();
      else await subtitleToolbarButton(p).click();
      assert.deepEqual(await quality.locator('option').allTextContents(), ['4K', '1080p', '720p']); assert.equal(await quality.inputValue(), 'q1', '默认保持服务端选中的1080而非最高4K'); assert.match(await mode.textContent(), /夸克官方播放/);
      await p.locator('.player-frame').evaluate(frame => { frame.requestFullscreen = () => Promise.reject(new Error('本次全屏被浏览器拒绝')); });
      await p.getByRole('button', { name: '全屏', exact: true }).click(); await p.getByText('本次全屏被浏览器拒绝', { exact: true }).waitFor();
      assert.equal(await quality.evaluate(el => Boolean(el.closest('#full-film-controls'))), true, '全屏被拒后画质控件仍留在可用的统一控制条');
      await p.locator('.player-frame').evaluate(frame => { delete frame.requestFullscreen; });
      await p.getByRole('button', { name: '全屏', exact: true }).click(); await until(() => p.evaluate(() => document.fullscreenElement?.classList.contains('player-frame')), '官方画质控件可在全屏访问');
      await p.clock.runFor(100); await quality.focus(); await until(() => quality.evaluate(el => document.activeElement === el), '全屏画质控件实际获得焦点');
      if (tv) {
        await p.keyboard.press('Enter');
        const dialog = p.locator('.player-frame:fullscreen .tv-choice-dialog');
        assert.equal(await dialog.locator(':focus').innerText(), '1080p');
        await p.keyboard.press('ArrowUp');
        assert.equal(await dialog.locator(':focus').innerText(), '4K');
        assert.equal(await quality.inputValue(), 'q1', '确认之前不切换夸克视频');
        await p.keyboard.press('Enter');
        assert.ok(await quality.evaluate(el => el === document.activeElement));
      } else {
        assert.deepEqual(await quality.evaluate(select => ['ArrowDown', 'Enter'].map(key => { const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }); select.dispatchEvent(event); return event.defaultPrevented; })), [false, false], '电脑键盘交给画质select');
        await quality.selectOption('q0');
      }
      try { await until(() => video.evaluate(v => v.currentSrc.includes('token=q0') && v.readyState >= 2 && !v.seeking && !v.paused && v.currentTime >= 4).catch(() => false), '官方MP4切档保留实际位置并继续播放'); }
      catch (error) { console.error('官方切档诊断', { tv, errors: errors.slice(-5), media: await p.evaluate(() => ({ focus: document.activeElement.tagName, events: window.qualityEvents.map(e => e.type + '@' + e.time), note: document.querySelector('.player-note')?.textContent, selected: document.querySelector('[aria-label="播放画质"]').value, time: window.qualityVideo.currentTime, duration: window.qualityVideo.duration, paused: window.qualityVideo.paused, ready: window.qualityVideo.readyState })) }); throw error; }
      const fullscreenSurface = p.locator('.player-frame .player-surface');
      await fullscreenSurface.hover({ position: { x: 100, y: 100 } }); await video.evaluate(v => v.focus()); await p.keyboard.press('Shift'); await p.clock.fastForward(4000); assert.equal(await quality.isVisible(), false, '官方全屏播放闲置时隐藏画质控件'); await fullscreenSurface.hover({ position: { x: 120, y: 100 } }); await quality.waitFor();
      assert.equal(await video.evaluate(v => v === window.qualityVideo), true, '切档保留同一播放器及全屏'); assert.equal(await p.evaluate(() => Boolean(document.fullscreenElement)), true);
      const subtitlePanel = await openPlaybackSubtitles(p);
      assert.equal(await subtitleChoice(subtitlePanel, 'quality.srt').getAttribute('aria-pressed'), 'true');
      if (tv) {
        assert.equal(await subtitleChoice(subtitlePanel, 'quality.srt').evaluate(el => el === document.activeElement), true, '遥控重开字幕回到已选字幕');
        await p.keyboard.press('ArrowUp'); assert.ok(await subtitleOff(subtitlePanel).evaluate(el => el === document.activeElement));
        await p.keyboard.press('ArrowDown'); assert.ok(await subtitleChoice(subtitlePanel, 'quality.srt').evaluate(el => el === document.activeElement));
        assert.equal(await p.evaluate(() => window.__vipTvBack()), true);
      } else await subtitleToolbarButton(p).click();
      await until(() => p.locator('video track').evaluate(t => t.track.cues?.[0]?.text === '画质切换字幕'), '切档恢复外挂字幕');
      await video.evaluate(v => { v.currentTime = 5; v.pause(); }); await until(() => video.evaluate(v => v.paused && !v.seeking && Math.abs(v.currentTime - 5) < .1), '原档实际暂停并完成定位'); await quality.selectOption('q2');
      try { await until(() => video.evaluate(v => v.currentSrc.includes('token=q2') && v.readyState >= 2 && v.paused && Math.abs(v.currentTime - 5) < .1).catch(() => false), '暂停中切官方HLS档保留暂停和位置'); }
      catch (error) { console.error('暂停切档诊断', { errors: errors.slice(-5), media: await p.evaluate(() => ({ events: window.qualityEvents, note: document.querySelector('.player-note')?.textContent, selected: document.querySelector('[aria-label="播放画质"]').value, time: window.qualityVideo.currentTime, paused: window.qualityVideo.paused, ready: window.qualityVideo.readyState })) }); throw error; }
      await p.clock.fastForward(20000); assert.equal(await video.evaluate(v => v.paused), true); assert.equal(transcodeStarts.length, jobs); assert.equal(quarkCount('/api/quark/playback'), plays, '官方切档不重新转存/刷新账号播放或启动转码');
      await p.mouse.move(160, 120);
      await p.getByRole('button', { name: '退出全屏', exact: true }).click(); await until(() => p.evaluate(() => !document.fullscreenElement), '退出官方画质全屏');
      quarkQualityFixture = 'single'; await p.locator('.player-toolbar').getByRole('button', { name: '重试夸克播放', exact: true }).click(); await until(() => quality.locator('option').count().then(n => n === 1), '单个官方档位如实可见');
      // Retry is outside the frame. Wake the new controls before checking the single rendition.
      await fullscreenSurface.hover({ position: { x: 100, y: 100 } });
      await quality.waitFor({ state: 'visible' });
      assert.equal(await quality.isVisible(), true); assert.deepEqual(await quality.locator('option').allTextContents(), ['720p']);
    });
    await withCloudFixture(async open => {
      quarkQualityFixture = 'master'; const { page: p } = await open(); await p.evaluate(() => { window.qualityMasterFixture = true; }); await prepareCloudFile(p); await playCloudFile(p);
      const quality = p.getByLabel('播放画质', { exact: true }), video = p.locator('video'), source = await video.evaluate(v => v.currentSrc), count = await p.evaluate(() => window.cloudHlsInstances.length);
      await quality.selectOption('q0'); assert.equal(await p.evaluate(() => window.cloudHlsInstances.at(-1).currentLevel), 0, '官方master复用Hls当前层');
      await quality.selectOption('-1'); assert.equal(await p.evaluate(() => window.cloudHlsInstances.at(-1).currentLevel), -1);
      assert.equal(await video.evaluate(v => v.currentSrc), source); assert.equal(await p.evaluate(() => window.cloudHlsInstances.length), count, 'master切档不重建Hls或播放器');
      await video.evaluate(v => { v.currentTime = 4; }); await until(() => video.evaluate(v => v.readyState >= 2 && !v.seeking), '快速切档前定位');
      await quality.evaluate(select => {
        window.cloudHlsInstances.at(-1).levels = window.cloudHlsInstances.at(-1).levels.filter(level => level.height !== 2160);
        select.value = 'q0'; select.dispatchEvent(new Event('change'));
        select.value = '-1'; select.dispatchEvent(new Event('change'));
      });
      await until(() => video.evaluate(v => v.currentSrc.includes('token=master') && v.readyState >= 2 && !v.seeking && !v.paused && v.currentTime >= 4), '快速切回自动画质以最后选择为准');
      assert.equal(await quality.inputValue(), '-1', '旧切档的迟到pause不能覆盖最后选择');
    });
    for (const tv of [false, true]) await withCloudFixture(async open => {
      quarkMode = 'requires'; quarkAssetPosition = 5; transcodeMode = 'enabled'; transcodeDuration = 1200;
      const { page: p } = await open({ tv }); await prepareCloudFile(p); await playCloudFile(p);
      const video = p.locator('video'), quality = p.getByLabel('播放画质', { exact: true });
      assert.deepEqual(await quality.locator('option').allTextContents(), ['最高4K', '最高1080p', '最高720p']); assert.equal(await quality.inputValue(), 'transcode-720'); assert.equal(transcodeStarts.at(-1).quality, undefined, '默认保持原720上限');
      await video.evaluate(v => { v.currentTime = 2; v.pause(); }); const before = transcodeStarts.length;
      await quality.selectOption('transcode-2160'); assert.equal(transcodeStarts.length, before, '暂停选更高上限不浪费NAS转码');
      const play = p.getByRole('button', { name: '播放', exact: true }); if (tv) { await play.focus(); await p.keyboard.press('Enter'); } else await play.click();
      await until(() => transcodeStarts.length === before + 1 && video.evaluate(v => !v.paused).catch(() => false), '明确恢复后才应用新上限');
      assert.equal(transcodeStarts.at(-1).quality, 2160); assert.equal(transcodeStarts.at(-1).position, 7);
      await until(() => p.getByLabel('当前播放方式', { exact: true }).textContent().then(text => /软件兼容播放.*\d+×\d+/.test(text)), '兼容播放显示实际尺寸');
      assert.doesNotMatch(await p.getByLabel('当前播放方式', { exact: true }).textContent(), /4K/, '低分辨率样例不能冒充4K输出');
      const previousStarts = transcodeStarts.length, previousStops = transcodeStops.length;
      holdTranscodeStop = true;
      await quality.selectOption('transcode-1080');
      await until(() => typeof releaseTranscodeStop === 'function', '播放中切档先停止旧任务');
      assert.equal(transcodeStarts.length, previousStarts, '旧任务停止前不能并发探测下一档');
      assert.equal(transcodeStops.length, previousStops + 1);
      assert.equal(await p.evaluate(() => window.cloudHlsInstances.at(-1).stopLoads), 1, '切档停止旧清单轮询');
      holdTranscodeStop = false; releaseTranscodeStop(); releaseTranscodeStop = null;
      await until(() => transcodeStarts.at(-1).quality === 1080, '播放中明确切换1080上限');
      await until(() => video.evaluate(v => v.readyState >= 2 && !v.paused), '新画质从切换位置恢复播放');
    });
    await withCloudFixture(async open => {
      quarkQualityFixture = 'official'; transcodeMode = 'enabled'; const { page: p } = await open({ clock: true }); await prepareCloudFile(p); await playCloudFile(p);
      const quality = p.getByLabel('播放画质', { exact: true }), video = p.locator('video'), jobs = transcodeStarts.length;
      await quality.selectOption('q1'); await until(() => video.evaluate(v => v.currentSrc.includes('token=q1') && !v.paused), '手动官方档准备');
      await quality.selectOption('q0'); await until(() => video.evaluate(v => v.currentSrc.includes('token=q0') && !v.paused), '手动官方4K准备');
      await video.evaluate(v => { Object.defineProperty(v, 'error', { configurable: true, value: { code: 4 } }); v.dispatchEvent(new Event('error')); delete v.error; });
      await until(() => transcodeStarts.length === jobs + 1, '官方4K解码失败自动兼容'); assert.equal(transcodeStarts.at(-1).quality, 2160, '自动兼容保留所选4K上限');
      await until(() => p.getByLabel('当前播放方式', { exact: true }).textContent().then(text => /软件兼容播放/.test(text)), '自动回退明确显示播放方式');
      await p.clock.fastForward(30000); assert.equal(transcodeStarts.length, jobs + 1, '自动兼容不循环启动');
    });
    await withCloudFixture(async open => {
      quarkSavedFixture = true;
      for (const index of [1, 2]) quarkAssets.set(cloudAssetId('saved-quality', `version-${index}`), { name: `已存版本${index}.mkv`, body: { source: cloudFilm.source, id: cloudFilm.id, line: 0, episode: 0 } });
      const { page: p } = await open(); const saved = p.locator('.quark-saved'); await saved.locator('summary').filter({ hasText: '已转存文件（2）' }).waitFor(); assert.equal(await saved.evaluate(el => el.open), true, '已有转存文件默认展开'); assert.equal(await p.locator('.quark-discovery').evaluate(el => el.open), false, '已有可用文件时折叠搜索其他版本');
      const second = saved.locator('.quark-saved-file').filter({ hasText: '已存版本2.mkv' }); await second.getByText('已存版本2.mkv', { exact: true }).waitFor();
      await second.getByText('原始名称与字幕', { exact: true }).click(); await second.getByText(/版本2.srt/).waitFor();
      const prepares = quarkCount('/api/quark/prepare'); await second.getByRole('button', { name: '播放此文件', exact: true }).click(); await until(() => p.locator('video').evaluate(v => v.readyState >= 2).catch(() => false), '直接播放已存第二版本');
      assert.equal(quarkRequests.filter(row => row.path === '/api/quark/playback').at(-1).body.assetId, cloudAssetId('saved-quality', 'version-2')); assert.equal(quarkCount('/api/quark/prepare'), prepares, '已存切换不重复转存');
      const ready = p.locator('.quark-ready'), discovery = p.locator('.quark-discovery'), refresh = saved.getByRole('button', { name: '刷新已转存文件', exact: true });
      await ready.getByRole('button', { name: '正在夸克播放', exact: true }).waitFor();
      const playing = await p.locator('video').elementHandle(), playingAsset = cloudAssetId('saved-quality', 'version-2'), playbackCount = quarkCount('/api/quark/playback');
      let savedReadFails = true, listing = [1, 2].map(index => ({ assetId: cloudAssetId('saved-quality', `version-${index}`), name: `已存版本${index}.mkv`, available: true, status: 'ready', saved: true, size: 10485760 }));
      await p.route('**/api/quark/saved?*', route => route.fulfill(savedReadFails ? { status: 503, json: { error: '固定目录读取失败' } } : { json: { files: listing } }));
      await refresh.click(); await saved.getByText('已转存文件读取失败：固定目录读取失败', { exact: true }).waitFor();
      assert.match(await ready.textContent(), /已存版本2/); assert.equal(await ready.getByRole('button', { name: '正在夸克播放', exact: true }).count(), 1, '目录暂时读取失败不清除已准备文件');
      savedReadFails = false; listing = listing.filter(file => file.assetId !== playingAsset);
      await refresh.click(); await saved.locator('summary').filter({ hasText: '已转存文件（1）' }).waitFor();
      assert.deepEqual(await saved.locator('.quark-saved-file strong').allTextContents(), ['已存版本1.mkv'], '成功刷新移除已删除条目并同步数量');
      assert.equal((await ready.textContent()).trim(), '', '已删除的 ready 文件和续播按钮一并清除');
      assert.equal(await refresh.evaluate(button => document.activeElement === button), true, '仍有文件时刷新按钮保持焦点');
      assert.equal(await playing.evaluate((video, id) => video.isConnected && !video.paused && video.currentSrc.includes(id), playingAsset), true, '刷新列表不会停止或替换正在播放的实例');
      listing = []; await refresh.click(); await until(() => saved.isHidden(), '最后一个已转存文件删除后隐藏列表');
      assert.equal(await discovery.evaluate(el => el.open), true, '刷新后没有可播放文件时展开搜索');
      assert.equal(await discovery.locator('summary').first().evaluate(el => document.activeElement === el), true, '隐藏刷新按钮后焦点移至搜索入口');
      assert.equal((await ready.textContent()).trim(), ''); assert.equal(quarkCount('/api/quark/playback'), playbackCount, '刷新不自动重启播放'); assert.equal(quarkCount('/api/quark/prepare'), prepares, '刷新不重复转存');
      assert.equal(await playing.evaluate(video => video.isConnected && !video.paused), true, '空列表仍不终止当前播放');
      await p.evaluate(() => { location.hash = '#quark'; }); await until(() => p.locator('.quark-resources').count().then(count => count === 0), '离开已删除文件的影片页');
      await until(() => app.store.get('history', cloudFilm.key)?.quarkAsset === playingAsset, '保存原有续播记录以验证重新进入');
      const refreshed = p.waitForResponse(response => new URL(response.url()).pathname === '/api/quark/saved' && response.status() === 200);
      await p.evaluate(hash => { location.hash = hash; }, cloudPath); await refreshed;
      await until(() => p.locator('.quark-discovery').evaluate(el => el.open).catch(() => false), '返回影片后无已存文件仍展开搜索');
      assert.equal(await p.locator('.quark-saved').isHidden(), true); assert.equal((await p.locator('.quark-ready').textContent()).trim(), '', '历史续播记录不会让已删除文件重新出现');
      assert.equal(await p.getByRole('button', { name: '继续播放已转存文件', exact: true }).count(), 0); assert.equal(quarkCount('/api/quark/playback'), playbackCount);
      await p.screenshot({ path: resolve(output, 'saved-files-refreshed-empty.png') });
    });
    await withCloudFixture(async open => {
      quarkMode = 'requires'; transcodeMode = 'enabled'; transcodeDuration = 1200;
      const { page: p } = await open({ tv: true }); let held = false, released = false, release;
      const gate = new Promise(resolve => { release = resolve; });
      await p.route('**/api/transcode/**', async route => { if (!released && route.request().method() === 'GET' && route.request().url().includes('index.mp4')) { held = true; await gate; } await route.fallback(); });
      try {
        await prepareCloudFile(p); const stops = transcodeStops.length;
        await p.getByRole('button', { name: '夸克播放', exact: true }).click(); await until(() => held, '兼容任务已返回但首帧仍等待');
        const video = p.locator('video'), quality = p.getByLabel('播放画质', { exact: true }), starts = transcodeStarts.length;
        await p.getByRole('button', { name: '暂停', exact: true }).click();
        assert.equal(await p.getByRole('button', { name: '播放', exact: true }).isEnabled(), true, '首帧等待中暂停也保留可用播放按钮');
        await until(() => transcodeStops.length === stops + 1, '首帧前显式暂停也释放转码任务');
        await quality.selectOption('transcode-2160'); assert.equal(transcodeStarts.length, starts, '首帧前暂停后切档不重启转码');
        released = true; release(); await p.waitForTimeout(100); assert.equal(await video.evaluate(v => v.paused), true, '迟到的媒体响应不会推翻暂停');
        await p.getByRole('button', { name: '播放', exact: true }).click(); await until(() => transcodeStarts.length === starts + 1 && video.evaluate(v => v.readyState >= 2 && !v.paused), '明确播放才按新画质恢复');
        assert.equal(transcodeStarts.at(-1).quality, 2160);
      } finally { released = true; release(); }
    });
    for (const savedState of [false, 'missing']) await withCloudFixture(async open => {
      if (savedState) quarkAssets.set(cloudAssetId('saved-missing', 'version-1'), { name: '已失效版本.mkv', body: { source: cloudFilm.source, id: cloudFilm.id, line: 0, episode: 0 } });
      quarkSavedFixture = savedState; const searches = quarkCount('/api/quark/resources'); const { page: p } = await open();
      await until(() => quarkCount('/api/quark/resources') > searches, '没有可用已存文件时自动搜索');
      assert.equal(await p.locator('.quark-discovery').evaluate(el => el.open), true, '没有可用已存文件时优先展开搜索');
      if (!savedState) assert.equal(await p.locator('.quark-saved').isHidden(), true, '无文件不显示空的转存区');
      else assert.equal(await p.locator('.quark-saved-file').count(), 1, '仍登记但暂不可播放的文件保留在列表');
    });
    console.log('PASS 官方MP4/HLS多档及单档、真实Hls层切换、位置/暂停/字幕/全屏/TV确认保留、最高720/1080/4K按需转码与实际尺寸、解码失败自动兼容且保留画质上限、已存两版本和字幕直播');
  }

  async function verifyQuarkPictureReadiness() {
    for (const mode of ['audio-only', 'zero-frame']) await withCloudFixture(async open => {
      quarkMode = mode; transcodeMode = 'enabled'; transcodeDuration = 1200;
      const { page: p } = await open({ clock: true });
      if (mode === 'zero-frame') await p.evaluate(() => { const quality = HTMLVideoElement.prototype.getVideoPlaybackQuality; HTMLVideoElement.prototype.getVideoPlaybackQuality = function() { return this.currentSrc.includes('/api/quark/media/') ? { totalVideoFrames: 0 } : quality.call(this); }; });
      await prepareCloudFile(p); const progress = quarkProgress.length, jobs = transcodeStarts.length, plays = quarkCount('/api/quark/playback'), panel = p.locator('#quark-resources');
      await panel.getByRole('button', { name: '夸克播放', exact: true }).click();
      await until(() => p.locator('video').evaluate(video => video.readyState >= 2 && !video.paused).catch(() => false), '音频事件已触发但尚无可验证视频帧');
      assert.equal(await panel.getByRole('button', { name: '正在夸克播放', exact: true }).count(), 0);
      assert.equal(quarkProgress.length, progress, '原流无视频帧不能写入观看进度');
      await p.clock.fastForward(15000);
      await until(() => transcodeStarts.length === jobs + 1, `${mode}没有MediaError也自动尝试一次兼容`);
      await panel.getByRole('button', { name: '正在夸克播放', exact: true }).waitFor();
      await assertVideoFrames(p.locator('video'), '无画面原流兼容后真实视频帧');
      assert.equal(quarkCount('/api/quark/playback'), plays + 1, '有数据但无画面直接兼容，不先刷新原流地址');
      await p.locator('video').evaluate(video => { Object.defineProperty(video, 'error', { configurable: true, value: { code: 3 } }); video.dispatchEvent(new Event('error')); });
      await p.clock.fastForward(30000); assert.equal(transcodeStarts.length, jobs + 1, '兼容输出再次解码失败也不递归启动转码');
    });
    await withCloudFixture(async open => {
      const { page: p } = await open({ clock: true });
      await p.evaluate(() => { window.__actualVideoQuality = HTMLVideoElement.prototype.getVideoPlaybackQuality; HTMLVideoElement.prototype.getVideoPlaybackQuality = () => ({ totalVideoFrames: 0 }); });
      await prepareCloudFile(p); const panel = p.locator('#quark-resources'); await panel.getByRole('button', { name: '夸克播放', exact: true }).click();
      await until(() => p.locator('video').evaluate(video => video.readyState >= 2 && !video.paused).catch(() => false), '首轮媒体事件先于画面计数');
      assert.equal(await panel.getByRole('button', { name: '正在夸克播放', exact: true }).count(), 0);
      await p.evaluate(() => { HTMLVideoElement.prototype.getVideoPlaybackQuality = window.__actualVideoQuality; delete window.__actualVideoQuality; document.querySelector('video').dispatchEvent(new Event('timeupdate')); });
      await panel.getByRole('button', { name: '正在夸克播放', exact: true }).waitFor();
      await assertVideoFrames(p.locator('video'), '延迟确认的视频画面');
    });
    await withCloudFixture(async open => {
      quarkMode = 'playback-error'; const { page: p } = await open(); await prepareCloudFile(p);
      const panel = p.locator('#quark-resources'); await panel.getByRole('button', { name: '夸克播放', exact: true }).click();
      await p.locator('#player-host > .player-note.error-message').getByText('夸克播放未启动：固定夸克播放链接错误', { exact: true }).waitFor();
      assert.equal(await panel.getByRole('button', { name: '重试夸克播放', exact: true }).isEnabled(), true);
      assert.equal(await p.locator('video').count(), 0);
    });
    console.log('PASS 音频only与零视频帧不冒充夸克画面、15秒后单次兼容且真实画面才playing、不递归重试，具体错误显示在播放器上方');
  }

  async function verifyQuarkPlaybackRecovery() {
    const ordinary = playerRequests.length, reports = playabilityReports.length;
    const instrument = (p, startup = false) => p.evaluate(startup => {
        const Hls = window.Hls; window.quarkHlsFixtures = [];
        window.Hls = class extends Hls {
          constructor(...args) { super(...args); this.blocked = startup && window.quarkHlsFixtures.length === 0; this.levels = [{ height: 720, bitrate: 2000000 }, { height: 1080, bitrate: 4000000 }, { height: 2160, bitrate: 12000000 }]; this.startLevel = -1; this.currentLevel = -1; window.quarkHlsFixtures.push(this); }
          attachMedia(video) { if (this.blocked) this.media = video; else super.attachMedia(video); }
          on(name, callback) { if (name === Hls.Events.ERROR) this.fail = data => callback(name, data); if (!this.blocked || name !== Hls.Events.MANIFEST_PARSED) super.on(name, name === Hls.Events.MANIFEST_PARSED ? event => callback(event, { levels: this.levels }) : callback); }
        };
    }, startup);
    const fail = (p, code = 0) => p.evaluate(code => window.quarkHlsFixtures.at(-1).fail({ fatal: true, type: 'networkError', details: 'fragLoadError', response: { code } }), code);
    const recovered = async p => {
      await until(() => p.locator('video').evaluate(video => video.readyState >= 2 && !video.paused && video.currentTime >= 1.9 && video.currentTime < 4).catch(() => false), '刷新后保留原片位置而不归零或重复加偏移');
      await p.locator('#quark-resources').getByRole('button', { name: '正在夸克播放', exact: true }).waitFor();
      await assertVideoFrames(p.locator('video'), '官方地址刷新后真实画面');
    };
    for (const kind of ['network', 'decode', 'startup']) await withCloudFixture(async open => {
      quarkMode = 'hls'; transcodeMode = 'enabled';
      const { page: p } = await open({ clock: true }); await instrument(p); let releaseMedia;
      const reads = [], held = new Promise(resolve => { releaseMedia = resolve; });
      if (kind === 'startup') await p.route('**/api/quark/media/**', route => {
        const read = held.then(() => route.fulfill({ contentType: 'video/mp4', body: videoMedia, headers: { 'Accept-Ranges': 'bytes' } })); reads.push(read); return read;
      });
      try {
        await prepareCloudFile(p);
        if (kind === 'startup') {
          await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).click();
          await until(() => p.locator('video').evaluate(video => !video.paused && video.readyState < 2), '原流已真实请求播放但媒体数据仍挂起');
        } else { await playCloudFile(p); await assertVideoFrames(p.locator('video'), '用户暂停前真实画面'); }
        await p.locator('video').evaluate(video => new Promise(resolve => { video.addEventListener('pause', () => resolve(), { once: true }); video.pause(); }));
        const plays = quarkCount('/api/quark/playback'), jobs = transcodeStarts.length;
        // Count requests synchronously, including those still in transit to Playwright.
        await p.evaluate(() => {
          const send = window.fetch;
          window.refreshesWhilePaused = 0;
          window.fetch = (...args) => {
            if (args[0] === '/api/quark/playback') window.refreshesWhilePaused++;
            return send(...args);
          };
        });
        if (kind === 'network') await fail(p);
        else if (kind === 'decode') await p.locator('video').evaluate(video => { Object.defineProperty(video, 'error', { configurable: true, value: { code: 3 } }); video.dispatchEvent(new Event('error')); });
        await p.clock.fastForward(30000);
        assert.equal(await p.evaluate(() => window.refreshesWhilePaused), 0, '暂停期间不启动地址刷新');
        assert.equal(quarkCount('/api/quark/playback'), plays, `用户先暂停后${kind}故障不能自动刷新地址`);
        assert.equal(transcodeStarts.length, jobs, `用户先暂停后${kind}故障不能自动启动兼容`);
        assert.equal(await p.locator('video').evaluate(video => video.paused), true, `用户先暂停后${kind}故障不能自动恢复播放`);
        if (kind === 'startup') {
          await p.locator('video').evaluate(video => new Promise(resolve => {
            video.addEventListener('play', () => resolve(), { once: true });
            void video.play().catch(() => {});
          }));
          await p.clock.fastForward(16000);
          await until(() => quarkCount('/api/quark/playback') === plays + 1, '恢复播放后才重新检查首帧超时');
        }
      } finally { releaseMedia(); await Promise.all(reads); }
    });
    for (const kind of ['http-401', 'http-403', 'http-410', 'http-412', 'hls-network', 'native-network', 'startup-timeout', 'server-error']) await withCloudFixture(async open => {
      quarkMode = kind === 'native-network' ? 'webm' : 'hls'; quarkAssetPosition = 2; transcodeMode = 'enabled';
      const { page: p } = await open({ clock: true }); await instrument(p, kind === 'startup-timeout'); await prepareCloudFile(p);
      if (kind === 'startup-timeout') {
        await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).click();
        await until(() => p.evaluate(() => window.quarkHlsFixtures.length === 1), '原HLS启动无数据');
      } else {
        await playCloudFile(p); await assertVideoFrames(p.locator('video'), '网络故障前原流真实画面');
        await p.locator('video').evaluate(video => { video.pause(); video.currentTime = 2; return video.play(); });
      }
      if (kind === 'hls-network') {
        assert.equal(await p.evaluate(() => window.quarkHlsFixtures.at(-1).startLevel), -1, '夸克原HLS由带宽测量自适应起播，不强制1080p');
        const quality = p.getByLabel('播放画质', { exact: true }); assert.deepEqual(await quality.locator('option').allTextContents(), ['自动画质', '720p', '1080p', '4K']);
        await quality.selectOption('2'); assert.equal(await p.evaluate(() => window.quarkHlsFixtures.at(-1).currentLevel), 2);
        await quality.selectOption('-1'); assert.equal(await p.evaluate(() => window.quarkHlsFixtures.at(-1).currentLevel), -1, '手选清晰度后仍可回到ABR');
      }
      const plays = quarkCount('/api/quark/playback'), prepares = quarkCount('/api/quark/prepare'), files = quarkCount('/api/quark/files'), jobs = transcodeStarts.length;
      holdQuarkPlayback = true;
      if (kind === 'startup-timeout') { await p.clock.fastForward(14999); assert.equal(quarkCount('/api/quark/playback'), plays); await p.clock.fastForward(1); }
      else if (kind === 'native-network') await p.locator('video').evaluate(video => { Object.defineProperty(video, 'error', { configurable: true, value: { code: 2 } }); video.dispatchEvent(new Event('error')); });
      else await fail(p, kind.startsWith('http-') ? Number(kind.slice(5)) : kind === 'server-error' ? 503 : 0);
      await until(() => typeof releaseQuarkPlayback === 'function', `${kind}只刷新一次官方播放地址`);
      assert.equal(quarkCount('/api/quark/playback'), plays + 1);
      if (kind === 'hls-network') { await fail(p); assert.equal(quarkCount('/api/quark/playback'), plays + 1, '刷新在途重复error不并发重发'); }
      holdQuarkPlayback = false; releaseQuarkPlayback(); releaseQuarkPlayback = null; await recovered(p);
      if (['http-401', 'http-403'].includes(kind)) {
        if (kind === 'http-403') await p.locator('video').evaluate(video => { Object.defineProperty(video, 'getVideoPlaybackQuality', { configurable: true, value: () => ({ totalVideoFrames: 0 }) }); });
        const status = Number(kind.slice(5)); await fail(p, status);
        await p.locator('#player-host > .player-note.error-message').filter({ hasText: new RegExp('HTTP ' + status) }).waitFor();
        assert.equal(await p.locator('#app-view').isVisible(), true, '媒体认证失败不退出家庭登录');
        assert.equal(await p.locator('#quark-resources').getByRole('button', { name: '重试夸克播放', exact: true }).isEnabled(), true);
        await p.clock.fastForward(60000);
        assert.equal(quarkCount('/api/quark/playback'), plays + 1, `${status} after the fresh descriptor does not loop or consume another refresh`);
      }
      if (['hls-network', 'http-410', 'http-412'].includes(kind)) {
        await fail(p, kind.startsWith('http-') ? Number(kind.slice(5)) : 0);
        await until(() => transcodeStarts.length === jobs + 1 && p.locator('video').evaluate(v => v.readyState >= 2 && !v.paused), '刷新后仍失败自动兼容');
        await assertVideoFrames(p.locator('video'), '自动兼容确实产生画面');
        await p.clock.fastForward(60000); assert.equal(quarkCount('/api/quark/playback'), plays + 1, '自动刷新预算跨新player保留');
        assert.equal(transcodeStarts.length, jobs + 1, '兼容回退仅一次');
      }
      if (kind === 'hls-network') {
        await p.locator('.player-toolbar').getByRole('button', { name: '重试夸克播放', exact: true }).click(); await recovered(p);
        assert.equal(quarkCount('/api/quark/playback'), plays + 2);
        await fail(p); await until(() => quarkCount('/api/quark/playback') === plays + 3, '用户手动重试重新获得一次自动刷新预算'); await recovered(p);
      }
      assert.equal(quarkCount('/api/quark/prepare'), prepares); assert.equal(quarkCount('/api/quark/files'), files);
      assert.equal(transcodeStarts.length, jobs + (['hls-network', 'http-410', 'http-412'].includes(kind) ? 1 : 0), '持续媒体错误只回退一次；认证错误不转码；不重新转存');
    });
    await withCloudFixture(async open => {
      quarkMode = 'hls'; const { page: p } = await open({ clock: true }); await instrument(p); await prepareCloudFile(p); await playCloudFile(p);
      const plays = quarkCount('/api/quark/playback'), jobs = transcodeStarts.length, panel = p.locator('#quark-resources');
      await p.locator('video').evaluate(video => { Object.defineProperty(video, 'getVideoPlaybackQuality', { configurable: true, value: () => ({ totalVideoFrames: 0 }) }); });
      await fail(p, 429); await p.locator('#player-host > .player-note.error-message').filter({ hasText: /HTTP 429.*过于频繁/ }).waitFor();
      assert.equal(quarkCount('/api/quark/playback'), plays); assert.equal(transcodeStarts.length, jobs);
      await p.locator('video').evaluate(video => { delete video.getVideoPlaybackQuality; });
      await p.locator('video').evaluate(video => { video.pause(); return video.play(); });
      await panel.getByRole('button', { name: '正在夸克播放', exact: true }).waitFor(); await assertVideoFrames(p.locator('video'), '错误后迟到playing有真实画面');
      await fail(p, 404); await p.locator('#player-host > .player-note.error-message').filter({ hasText: /HTTP 404/ }).waitFor();
      await p.clock.fastForward(60000); assert.equal(quarkCount('/api/quark/playback'), plays); assert.equal(transcodeStarts.length, jobs, '显式4xx不循环刷新或尝试转码');
    });
    for (const kind of ['stalled', 'progress', 'pause']) await withCloudFixture(async open => {
      quarkMode = 'hls'; const { page: p } = await open({ clock: true }); await instrument(p); await prepareCloudFile(p); await playCloudFile(p); await assertVideoFrames(p.locator('video'), '卡顿前已确认画面');
      const plays = quarkCount('/api/quark/playback');
      await p.locator('video').evaluate(video => { window.quarkStallPosition = 2; Object.defineProperty(video, 'currentTime', { configurable: true, get: () => window.quarkStallPosition }); video.getVideoPlaybackQuality = () => ({ totalVideoFrames: 10 }); video.dispatchEvent(new Event('waiting')); });
      if (kind === 'stalled') {
        for (let i = 0; i < 3; i++) { await p.clock.fastForward(5000); await p.locator('video').dispatchEvent('waiting'); }
        await p.clock.fastForward(4999); assert.equal(quarkCount('/api/quark/playback'), plays);
        await p.clock.fastForward(1); await until(() => quarkCount('/api/quark/playback') === plays + 1, '重复waiting不能延长20秒无进展恢复时限'); await recovered(p);
      } else {
        await p.clock.fastForward(10000);
        if (kind === 'progress') { await p.locator('video').evaluate(video => { window.quarkStallPosition = 3; video.dispatchEvent(new Event('timeupdate')); }); await p.clock.fastForward(10001); assert.equal(quarkCount('/api/quark/playback'), plays, '原片时间真实进展取消旧卡顿计时'); }
        await p.locator('video').evaluate(video => video.pause()); await p.clock.fastForward(30000);
        assert.equal(quarkCount('/api/quark/playback'), plays, '用户暂停期间不自动恢复播放');
      }
    });
    for (const cancel of ['pause', 'navigation']) await withCloudFixture(async open => {
      quarkMode = 'hls'; const { page: p } = await open({ clock: true }); await instrument(p); await prepareCloudFile(p); await playCloudFile(p);
      const plays = quarkCount('/api/quark/playback'), jobs = transcodeStarts.length;
      holdQuarkPlayback = true; await fail(p); await until(() => typeof releaseQuarkPlayback === 'function', '自动刷新API在途');
      if (cancel === 'pause') await p.locator('video').evaluate(video => new Promise(resolve => { video.addEventListener('pause', () => resolve(), { once: true }); video.pause(); }));
      else { await p.locator('nav a[href="#home"]').click(); await until(() => p.locator('video').count().then(count => count === 0), '导航离开取消自动恢复'); }
      const progress = quarkProgress.length;
      holdQuarkPlayback = false; releaseQuarkPlayback(); releaseQuarkPlayback = null; await p.clock.fastForward(35000);
      if (cancel === 'pause') assert.equal(await p.locator('video').evaluate(video => video.paused), true, '暂停后迟到刷新响应不能自动播放');
      else assert.equal(await p.locator('video').count(), 0, '导航后迟到刷新响应不能重建播放器');
      assert.equal(quarkCount('/api/quark/playback'), plays + 1); assert.equal(transcodeStarts.length, jobs); assert.equal(quarkProgress.length, progress, '取消后迟到响应不写观看进度');
    });
    await withCloudFixture(async open => {
      quarkMode = 'hls'; transcodeMode = 'enabled'; const { page: p } = await open({ clock: true }); await prepareCloudFile(p);
      await p.evaluate(() => { window.Hls.isSupported = () => false; const supports = HTMLVideoElement.prototype.canPlayType; HTMLVideoElement.prototype.canPlayType = function(type) { return /mpegurl/i.test(type) ? '' : supports.call(this, type); }; });
      const jobs = transcodeStarts.length, plays = quarkCount('/api/quark/playback'); await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).click();
      await until(() => transcodeStarts.length === jobs + 1, 'HLS两种播放能力均不支持时仅尝试一次兼容');
      await p.clock.fastForward(60000); assert.equal(transcodeStarts.length, jobs + 1); assert.equal(quarkCount('/api/quark/playback'), plays + 1);
      assert.equal(await p.locator('#quark-resources').getByRole('button', { name: '正在夸克播放', exact: true }).count(), 0, '无HLS能力不能伪称转换后已成功播放');
    });
    assert.equal(playerRequests.length, ordinary); assert.equal(playabilityReports.length, reports);
    console.log('PASS 夸克网络/启动超时/20秒卡顿最多刷新一次、完整位置/手动预算/4xx/迟到playing、waiting/进展/暂停/导航取消、无HLS能力不循环、不访问普通影视源');
  }

  async function verifyQuarkStartupFailure() {
    await withCloudFixture(async open => {
      quarkSavedFixture = true; quarkMode = 'requires'; holdTranscode = true; transcodeMode = 'enabled';
      const assetId = cloudAssetId('saved-startup', 'retry');
      const name = '已转存待重试.mkv';
      quarkAssets.set(assetId, { name, body: { source: cloudFilm.source, id: cloudFilm.id, line: 0, episode: 0 } });
      const { page: p } = await open();
      const saved = p.locator('.quark-saved-file').filter({ hasText: name }), ready = p.locator('.quark-ready');
      await saved.getByRole('button', { name: '播放此文件', exact: true }).click();
      await until(() => typeof releaseTranscode === 'function', '已转存文件兼容启动在途');
      assert.equal(await saved.getByRole('button', { name: '正在准备播放', exact: true }).isDisabled(), true);
      assert.equal(await saved.getByRole('button', { name: '正在播放', exact: true }).count(), 0);
      transcodeMode = 'timeout'; holdTranscode = false; releaseTranscode(); releaseTranscode = null;
      const retry = saved.getByRole('button', { name: '重试播放此文件', exact: true });
      await retry.waitFor();
      await ready.getByRole('status').getByText('兼容播放未启动：兼容播放启动超时', { exact: true }).waitFor();
      assert.equal(await retry.isEnabled(), true, '启动失败后文件行可直接重试');
      const plays = quarkCount('/api/quark/playback'), prepares = quarkCount('/api/quark/prepare');
      transcodeMode = 'enabled'; await retry.click();
      const video = p.locator('video');
      await until(() => video.evaluate(v => v.readyState >= 2 && !v.paused).catch(() => false), '已转存行重试后开始播放');
      await assertVideoFrames(video, '已转存行重试');
      assert.equal(await saved.getByRole('button', { name: '正在播放', exact: true }).isDisabled(), true);
      assert.equal(quarkCount('/api/quark/playback'), plays + 1, '手动重试取得新的播放令牌');
      assert.equal(quarkCount('/api/quark/prepare'), prepares, '播放已转存版本无须重新转存');
    });
    await withCloudFixture(async open => {
      quarkMode = 'requires-dolby'; quarkAssetPosition = 281; transcodeMode = 'enabled'; transcodeDuration = 1200; holdTranscode = true;
      const { page: p } = await open({ clock: true }); await prepareCloudFile(p);
      const panel = p.locator('#quark-resources'), jobs = transcodeStarts.length, plays = quarkCount('/api/quark/playback'), progress = quarkProgress.length, mediaReads = quarkRequests.filter(request => request.path.startsWith('/api/quark/media/')).length, failed = [];
      p.on('requestfailed', request => { if (new URL(request.url()).pathname === '/api/transcode/start') failed.push(request.failure()?.errorText); });
      await panel.getByRole('button', { name: '夸克播放', exact: true }).click();
      await until(() => typeof releaseTranscode === 'function', '杜比原片首次自动进入兼容启动');
      assert.equal(await p.getByLabel('当前播放方式', { exact: true }).textContent(), '正在准备兼容播放');
      assert.equal(transcodeStarts.length, jobs + 1); assert.equal(transcodeStarts.at(-1).position, 281);
      await p.clock.fastForward(36000);
      assert.equal(transcodeStarts.length, jobs + 1, '色彩检查和兼容准备超过旧35秒窗口时继续等待，不重复建任务');
      assert.deepEqual(failed, [], '准备中的兼容请求不在35秒被前端取消');
      assert.equal(quarkCount('/api/quark/playback'), plays + 1, '原片只获取一次播放描述');
      assert.equal(quarkProgress.length, progress, '兼容输出就绪前不保存虚假的播放进度');
      assert.equal(await panel.getByRole('button', { name: '正在夸克播放', exact: true }).count(), 0, '等待色彩检查不能显示已播放');
      assert.doesNotMatch(await p.locator('.player-note').textContent(), /未启动|请求超时/);
      assert.equal(await p.getByLabel('当前播放方式', { exact: true }).textContent(), '正在准备兼容播放', '延迟任务尚无实际分辨率，不能显示官方或兼容已播放');
      await p.screenshot({ path: join(output, 'compatibility-mode-preparing.png'), fullPage: true });
      holdTranscode = false; releaseTranscode(); releaseTranscode = null;
      const video = p.locator('video');
      await until(() => video.evaluate(v => v.readyState >= 2 && !v.paused).catch(() => false), '超过35秒后兼容响应仍能开始真实播放');
      await assertVideoFrames(video, '延迟色彩检查后的兼容视频');
      assert.match(await p.getByLabel('当前播放方式', { exact: true }).textContent(), /^软件兼容播放 · \d+×\d+$/);
      await panel.getByRole('button', { name: '正在夸克播放', exact: true }).waitFor();
      assert.equal(transcodeStarts.length, jobs + 1);
      assert.equal(quarkRequests.filter(request => request.path.startsWith('/api/quark/media/')).length, mediaReads, '需要兼容的原片MP4不能被浏览器直接读取播放');
      await video.evaluate(v => { v.currentTime = 2; v.pause(); });
      await until(() => quarkProgress.slice(progress).some(body => body.position === 283 && body.duration === 1200), '慢启动后仍按281秒偏移和完整时长保存进度');
    });
    for (const phase of ['playback', 'transcode']) await withCloudFixture(async open => {
      quarkMode = 'requires-dolby'; transcodeMode = 'enabled'; holdQuarkPlayback = phase === 'playback'; holdTranscode = phase === 'transcode';
      const { page: p } = await open({ clock: true }); await prepareCloudFile(p);
      const path = phase === 'playback' ? '/api/quark/playback' : '/api/transcode/start', failed = [], jobs = transcodeStarts.length, progress = quarkProgress.length;
      p.on('requestfailed', request => { if (new URL(request.url()).pathname === path) failed.push(request.failure()?.errorText); });
      await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).click();
      await until(() => typeof (phase === 'playback' ? releaseQuarkPlayback : releaseTranscode) === 'function', `${phase}启动请求在途`);
      const historySaved = phase === 'transcode' ? p.waitForResponse(response => new URL(response.url()).pathname === '/api/history' && response.request().method() === 'POST') : null;
      await p.evaluate(() => { location.hash = '#quark'; });
      await until(() => p.locator('#quark-resources').count().then(count => count === 0), '离开待启动的影片');
      holdQuarkPlayback = holdTranscode = false;
      if (phase === 'playback') { releaseQuarkPlayback(); releaseQuarkPlayback = null; }
      else { releaseTranscode(); releaseTranscode = null; }
      await until(() => failed.some(message => /ABORTED/i.test(message || '')), `${phase}离开页面实际取消浏览器请求`);
      if (historySaved) {
        const response = await historySaved; assert.equal(response.ok(), true, '推进虚拟时间前先完成导航保存');
        assert.equal(await response.finished(), null);
      }
      await p.waitForLoadState('networkidle'); await p.evaluate(() => Promise.resolve());
      await p.clock.fastForward(120000);
      assert.equal(transcodeStarts.length, jobs + (phase === 'transcode' ? 1 : 0), `${phase}取消后不重试或创建新任务`);
      assert.equal(await p.locator('video').count(), 0, '迟到响应不能重新挂载旧播放器');
      assert.equal(await p.getByLabel('当前播放方式', { exact: true }).count(), 0, '离开页面不会留下或恢复旧任务状态');
      assert.equal(quarkProgress.length, progress, '取消未播放任务不写观看进度');
      assert.doesNotMatch(await p.locator('#toast').textContent(), /未启动|请求超时|AbortError/);
    });
    await withCloudFixture(async open => {
      quarkMode = 'requires-dolby'; transcodeMode = 'unsupported-dolby';
      const { page: p } = await open({ clock: true }); await prepareCloudFile(p); const jobs = transcodeStarts.length;
      await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).click();
      await p.locator('.player-note').getByText('兼容播放未启动：此杜比版本无法安全转换，请选择其他版本', { exact: true }).waitFor();
      assert.equal(await p.getByLabel('当前播放方式', { exact: true }).textContent(), '兼容播放未启动');
      await p.screenshot({ path: join(output, 'compatibility-mode-failed.png'), fullPage: true });
      await p.clock.fastForward(1500);
      assert.equal(transcodeStarts.length, jobs + 1, '不支持的杜比409不能被当作暂时失败自动重试');
      assert.doesNotMatch(await p.locator('.player-note').textContent(), /另一台设备|另一会话/);
      assert.equal(await p.getByRole('button', { name: '正在夸克播放', exact: true }).count(), 0);
    });
    for (const verified of [true, false]) await withCloudFixture(async open => {
      quarkMode = 'requires-dolby'; transcodeMode = 'enabled'; quarkAssetPosition = 2;
      const { page: p } = await open({ clock: true }); await prepareCloudFile(p);
      const jobs = transcodeStarts.length, stops = transcodeStops.length, fallbackRequests = [];
      await p.route('**/api/transcode/**/index.mp4', route => route.fulfill({ contentType: 'audio/wav', body: media }));
      await p.route('**/api/quark/playback', route => {
        const body = route.request().postDataJSON();
        if (!body.officialSdrFallback) return route.fallback();
        fallbackRequests.push(body);
        return route.fulfill({ json: { assetId: body.assetId, url: `/api/quark/media/${body.assetId}/index.mp4`, type: 'mp4', colorSpace: verified ? 'sdr' : 'unknown', requiresCompatibility: false } });
      });
      await p.locator('#quark-resources').getByRole('button', { name: '夸克播放', exact: true }).click();
      const video = p.locator('video');
      await until(() => video.evaluate(v => v.readyState >= 2 && v.videoWidth === 0 && v.currentSrc.includes('/api/transcode/')).catch(() => false), '兼容任务返回可读媒体但无法显示首帧');
      await p.getByRole('slider', { name: '音量', exact: true }).fill('0.35');
      await p.getByRole('button', { name: '静音', exact: true }).click();
      await p.clock.fastForward(15000);
      if (verified) {
        await until(() => video.evaluate(v => v.readyState >= 2 && v.videoWidth > 0 && v.currentTime >= 2 && v.currentSrc.includes('/api/quark/media/')).catch(() => false), '仅从已核验的官方流恢复原进度');
        await assertVideoFrames(video, '官方 SDR 备用线路');
        assert.match(await p.getByLabel('当前播放方式', { exact: true }).textContent(), /^夸克官方播放 · \d+×\d+$/);
        assert.deepEqual(await video.evaluate(v => ({ muted: v.muted, volume: v.volume })), { muted: true, volume: 0.35 });
      } else await p.locator('.player-note').getByText(/等待首帧超时.*未返回可直接播放的已核验 SDR 线路/).waitFor();
      await until(() => transcodeStops.slice(stops).some(body => body.id === `fixture-${jobs + 1}`), '释放未出画的兼容任务');
      assert.equal(transcodeStarts.length, jobs + 1);
      assert.equal(fallbackRequests.length, 1);
    });
    console.log('PASS 杜比原片准备、401/409和导航取消；兼容没有首帧时只尝试一次已核验官方 SDR，保留播放位置和失败原因');
    await withCloudFixture(async open => {
      quarkMode = 'requires'; quarkAssetPosition = 281; transcodeMode = 'enabled'; transcodeDuration = 1200; holdTranscode = true;
      const ordinary = playerRequests.length, reports = playabilityReports.length, progress = quarkProgress.length, jobs = transcodeStarts.length;
      const { page: p } = await open(); await prepareCloudFile(p); const panel = p.locator('#quark-resources'); await panel.getByRole('button', { name: '夸克播放', exact: true }).click();
      await until(() => typeof releaseTranscode === 'function', '所选文件281秒兼容启动在途'); assert.equal(transcodeStarts.at(-1).position, 281); assert.equal(await panel.getByRole('button', { name: '正在夸克播放', exact: true }).count(), 0);
      transcodeMode = 'timeout'; holdTranscode = false; releaseTranscode(); releaseTranscode = null; await p.locator('.player-note').getByText(/兼容播放启动超时/).waitFor(); await panel.getByRole('button', { name: '重试夸克播放', exact: true }).waitFor();
      await p.locator('#player-host > .player-note.error-message').getByText('兼容播放未启动：兼容播放启动超时', { exact: true }).waitFor();
      assert.equal(await p.getByLabel('当前播放方式', { exact: true }).textContent(), '兼容播放未启动');
      assert.equal(transcodeStarts.length, jobs + 2, '持续504只尝试两次后停止');
      assert.equal(await panel.getByRole('button', { name: '返回夸克资源', exact: true }).isEnabled(), true); assert.equal(quarkProgress.length, progress);
      transcodeMode = 'enabled'; await panel.getByRole('button', { name: '重试夸克播放', exact: true }).click(); const video = p.locator('video'); await until(() => video.evaluate(video => video.readyState >= 2 && !video.paused).catch(() => false), '明确重试只新增一次启动且真实playing'); await panel.getByRole('button', { name: '正在夸克播放', exact: true }).waitFor(); assert.equal(transcodeStarts.length, jobs + 3);
      await assertVideoFrames(video, '夸克兼容重试');
      assert.match(await p.getByLabel('当前播放方式', { exact: true }).textContent(), /^软件兼容播放 · \d+×\d+$/);
      await video.evaluate(video => { video.currentTime = 2; video.pause(); video.dispatchEvent(new Event('pause')); }); await until(() => quarkProgress.slice(progress).some(body => body.position === 283 && body.duration === 1200), '281秒续播本地2秒只加一次偏移');
      await video.evaluate(video => { video.currentTime = 0; }); await p.locator('.player-toolbar').getByRole('button', { name: '返回夸克资源', exact: true }).click(); assert.equal(await p.locator('video').count(), 0); await panel.getByRole('button', { name: '夸克播放', exact: true }).waitFor();
      assert.equal(app.store.get('history', cloudFilm.key).position, 283, '暂停释放后旧媒体回零不能倒退真实进度');
      transcodeMode = 'not-seekable'; await panel.getByRole('button', { name: '夸克播放', exact: true }).click(); const fromBeginning = panel.getByRole('button', { name: '从头兼容播放', exact: true }); await fromBeginning.waitFor(); assert.equal(transcodeStarts.at(-1).position, 283, '重新播放按已确认的283秒续播'); assert.doesNotMatch(await p.locator('.player-note').textContent(), /另一台设备/);
      await p.locator('#player-host > .player-note.error-message').getByText('兼容播放未启动：原文件暂不支持定位续播，请从头播放或换官方在线线路', { exact: true }).waitFor();
      const beforeReset = quarkProgress.length; transcodeMode = 'enabled'; holdTranscode = true; await fromBeginning.click(); await until(() => typeof releaseTranscode === 'function', '显式从头启动挂起'); assert.equal(transcodeStarts.at(-1).position, 0);
      await video.evaluate(video => video.dispatchEvent(new Event('pause'))); assert.equal(quarkProgress.slice(beforeReset).some(body => body.position < 283), false); assert.ok(app.store.get('history', cloudFilm.key).position >= 283, 'playing前不清零历史');
      holdTranscode = false; releaseTranscode(); releaseTranscode = null; await until(() => video.evaluate(video => video.readyState >= 2 && !video.paused).catch(() => false), '显式从头后实际playing'); await video.evaluate(video => { video.currentTime = 1; video.pause(); video.dispatchEvent(new Event('pause')); }); await until(() => quarkProgress.slice(beforeReset).some(body => body.position === 1), 'playing后才存从头进度');
      if (!await panel.locator('.quark-discovery').evaluate(el => el.open)) await panel.locator('.quark-discovery > summary').click();
      const prepares = quarkCount('/api/quark/prepare'), reads = quarkCount('/api/quark/files'); quarkMode = 'unverified'; await panel.getByRole('button', { name: '查找更多公开资源', exact: true }).click(); await panel.getByText(/固定搜索服务连接失败.*找到2条待确认链接/).waitFor(); const unknown = panel.locator('.quark-unverified'); await unknown.locator('summary').click(); assert.equal(await unknown.locator('a').count(), 2); assert.equal(await unknown.locator('img').count(), 0); assert.equal(await unknown.getByRole('link', { name: '未标注片名的分享', exact: true }).getAttribute('href'), 'https://pan.quark.cn/s/unknown123?pwd=A1b2');
      assert.equal(quarkCount('/api/quark/prepare'), prepares); assert.equal(quarkCount('/api/quark/files'), reads); assert.equal(await p.getByLabel('夸克视频文件', { exact: true }).inputValue(), 'file-1'); assert.equal(playerRequests.length, ordinary); assert.equal(playabilityReports.length, reports);
      console.log('PASS 独立281秒起播并保留283秒暂停进度、兼容挂起不冒充playing、504重试/返回资源、进度offset一次、409需显式从头且playing前不清零；更多保留已存文件/安全待确认链接且不触普通影视源');
    });
  }

  async function verifyTvPasswordPad({ width = 960, height = 540, projector = false, legacy = true } = {}) {
    const userAgent = 'Mozilla/5.0 (Linux; Android) Chrome/' + (legacy ? '66' : '120') +
      '.0.0.0 VIPVideoWebTV/1.1.10 VIPVideoRemotePad' + (projector ? ' VIPVideoHaQuK2Pro' : '');
    const box = await browser.newContext({ viewport: { width, height }, userAgent });
    try {
      if (legacy) await box.addInitScript(() => { delete Object.hasOwn; });
      // Installing the projector package over the phone build preserves local storage.
      if (projector) await box.addInitScript(() => localStorage.setItem('vipvideo-tv-mode', 'standard'));
      const attempts = [];
      await box.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== base) return route.abort();
        if (url.pathname === '/api/auth') return route.fulfill({ json: { authenticated: false } });
        if (url.pathname === '/api/auth/login') {
          attempts.push(route.request().postDataJSON().password);
          return route.fulfill({ status: 401, json: { error: '测试密码不正确' } });
        }
        return route.continue();
      });
      const p = await box.newPage(), pad = p.locator('#tv-password-pad'), field = p.locator('#password');
      const press = async (...keys) => { for (const key of keys) await p.keyboard.press(key); };
      const focused = () => pad.locator('button:focus').innerText({ timeout: 2000 });
      await p.goto(base); await pad.waitFor();
      assert.equal(await p.locator('html').getAttribute('data-tv'), 'true');
      if (projector) assert.equal(await p.evaluate(() => localStorage.getItem('vipvideo-tv-mode')), 'standard');
      assert.equal(await focused(), '1');
      assert.ok(await pad.locator('button').evaluateAll(keys => keys.every(key => {
        const r = key.getBoundingClientRect();
        return key.type === 'button' && r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
      })), `${width}×${height} 下遥控键盘完整可见`);
      await press('Escape');
      assert.ok(await pad.isHidden() && await field.evaluate(el => el.readOnly && document.activeElement === el));
      await press('Enter', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'Enter');
      assert.equal(await focused(), '小写');
      await press('ArrowUp', 'ArrowUp', 'ArrowUp', 'Enter', 'ArrowUp', 'ArrowRight', 'Enter');
      await press('ArrowDown', 'ArrowDown', ...Array(8).fill('ArrowRight'), 'Enter');
      assert.equal(await field.inputValue(), 'Q2.');
      assert.equal(await field.getAttribute('type'), 'password');
      assert.ok(!(await p.locator('#login-view').innerText()).includes('Q2.'));
      await press('ArrowDown', 'ArrowDown', 'ArrowLeft', 'Enter');
      assert.equal(await field.inputValue(), 'Q2');
      assert.equal(attempts.length, 0, '遥控输入及删除不触发登录');
      await press('ArrowRight', 'Enter');
      await p.locator('#login-error').getByText('测试密码不正确').waitFor();
      assert.deepEqual(attempts, ['Q2'], '一次确定只提交一次');
      assert.ok(await pad.isVisible());
      await p.locator('#tv-input-toggle').click();
      assert.ok(await pad.isHidden() && await field.isEditable(), '仍可切回系统输入法');
    } finally { await box.close(); }
  }

  async function verifyTvQuarkSelection() {
    // All selection and confirmation is through D-pad input, including a device
    // whose WebView cannot show a native select popup.
    for (const viewport of [{ width: 1280, height: 720 }, { width: 1920, height: 1080 }]) await withCloudFixture(async open => {
      const { page: p } = await open({ tv: true, hash: '#quark?category=tv', viewport });
      if (viewport.width === 1280) {
        await p.waitForURL('**/#quark?category=tv');
        await p.addInitScript(() => { delete Object.hasOwn; });
        await p.reload();
        await p.locator('script[src^="/app-legacy.js"]').waitFor({ state: 'attached' });
      }
      const press = async (...keys) => { for (const key of keys) await p.keyboard.press(key); };
      const expectFocus = async selector => assert.equal(await p.evaluate(s => document.activeElement.matches(s), selector), true, '遥控焦点应在 ' + selector);
      const episode = '.quark-episode-choice .tv-quark-trigger', share = '.quark-choice:first-child .tv-quark-trigger';
      const file = '.quark-choice:nth-child(2) .tv-quark-trigger', picker = '.tv-quark-picker[role="dialog"]';
      const option = value => picker + ' [data-value="' + value + '"]';
      const before = quarkRequests.length;
      const requests = path => quarkRequests.slice(before).filter(row => row.path === '/api/quark/' + path);
      const resources = ['first', 'second'].map(id => ({ id: 'share-' + id, name: id + '分享 · ' + '高清长标题'.repeat(16), url: 'https://pan.quark.cn/s/' + id }));
      quarkResourceReply = { resources };
      const episodes = Array.from({ length: 36 }, (_, i) => ({ name: '第' + (i + 1) + '集' }));
      await p.route('**/api/quark/library/detail?*', route => route.fulfill({ json: { ...cloudFilm, episodeCount: viewport.width === 1280 ? null : episodes.length, lines: [{ name: '夸克网盘', episodes }] } }));
      await p.locator('.media-card').filter({ hasText: cloudFilm.title }).locator('.poster-link').first().waitFor();
      await press('ArrowDown', 'Enter');
      await p.locator('.quark-choice select option[value="file-2"]').waitFor({ state: 'attached' });
      await expectFocus(episode);
      await press('Enter');
      await expectFocus(option('0'));
      await press('ArrowRight');
      assert.ok(Number(await p.locator(picker + ' :focus').getAttribute('data-value')) > 1, '右键翻页');
      assert.ok(await p.locator(picker + ' :focus').evaluate(el => {
        const r = el.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth;
      }), '翻页后焦点可见');
      assert.equal(await p.evaluate(() => window.__vipTvBack()), true, 'Android 返回只收起选集');
      await expectFocus(episode);
      assert.equal(requests('saved').length, 1, '取消不重新读取或切换集数');
      await press('Enter', 'ArrowDown', 'Enter');
      await expectFocus(episode);
      await p.locator('.quark-choice select option[value="file-2"]').waitFor({ state: 'attached' });
      assert.equal(requests('files').at(-1).query.episode, '1');
      assert.match(await p.locator(episode).innerText(), /第2集/);
      await press('ArrowDown');
      await expectFocus('.quark-discovery > summary');
      await press('ArrowDown', 'Enter', 'ArrowDown');
      await expectFocus(option('share-second'));
      assert.ok(await p.locator(picker).evaluate(el => el.scrollWidth <= el.clientWidth), '资源长标题不撑宽弹层');
      assert.equal(await p.locator(share).getAttribute('aria-expanded'), 'true');
      await press('Escape');
      await expectFocus(share);
      assert.equal(await p.locator(share).getAttribute('aria-expanded'), 'false');
      assert.equal(requests('files').length, 2, '取消分享选择不加载其他文件');
      let releaseFiles;
      const gate = new Promise(resolve => { releaseFiles = resolve; });
      await p.route('**/api/quark/files?*', async route => { await gate; await route.fallback(); }, { times: 1 });
      try {
        await press('Enter', 'ArrowDown', 'Enter');
        await expectFocus(share);
        await press('ArrowRight', 'ArrowDown');
        await expectFocus(share); // Don't jump to the external link while video files are loading.
      } finally { releaseFiles(); }
      await p.locator('.quark-choice select option[value="file-2"]').waitFor({ state: 'attached' });
      assert.equal(requests('files').at(-1).query.shareId, 'share-second');
      await press('ArrowRight');
      await expectFocus(file);
      await press('Enter');
      await expectFocus(option('file-1'));
      await press('ArrowDown', 'Enter');
      await expectFocus(file);
      assert.match(await p.locator(file).innerText(), /第2集/);
      assert.equal(requests('prepare').length, 0, '手动转存模式不会因浏览或选择而转存');
      await press('ArrowDown');
      await expectFocus('.quark-actions > button');
      await press('Enter');
      await p.locator('.quark-ready .primary').waitFor();
      assert.equal(requests('prepare').length, 1);
      const { episode: number, shareId, fileId, auto } = requests('prepare')[0].body;
      assert.deepEqual([number, shareId, fileId, auto], [1, 'share-second', 'file-2', false]);
    });

    await withCloudFixture(async open => {
      const ids = ['one', 'two'].map(name => cloudAssetId('tv-saved', name));
      for (const assetId of ids) quarkAssets.set(assetId, { name: assetId + '.mkv', body: { source: cloudFilm.source, id: cloudFilm.id, line: 0, episode: 0 } });
      const { page: p } = await open({ tv: true, viewport: { width: 960, height: 540 } });
      const press = async (...keys) => { for (const key of keys) await p.keyboard.press(key); };
      const saved = p.locator('.quark-saved-file > button');
      await saved.nth(1).waitFor();
      const prepares = quarkCount('/api/quark/prepare'), plays = quarkCount('/api/quark/playback');
      await press('ArrowDown', 'ArrowDown', 'ArrowDown');
      assert.ok(await saved.nth(1).evaluate(el => document.activeElement === el), '已转存列表向下选择第二个播放按钮');
      await press('ArrowDown', 'ArrowDown', 'Enter');
      await p.locator('.quark-choice .tv-quark-trigger').first().waitFor();
      await press('ArrowDown', 'Enter', 'ArrowDown', 'Enter');
      await until(() => quarkRequests.filter(row => row.path === '/api/quark/files').at(-1)?.query.shareId === 'share-old', '折叠的搜索其他版本支持展开并切换');
      await press('ArrowUp', 'ArrowUp', 'ArrowUp', 'Enter');
      await until(() => quarkCount('/api/quark/playback') === plays + 1, '播放第二个已转存文件');
      assert.equal(quarkRequests.filter(row => row.path === '/api/quark/playback').at(-1).body.assetId, ids[1]);
      assert.equal(quarkCount('/api/quark/prepare'), prepares, '切换到已存文件不重复转存');
    });
    console.log('PASS 电视遥控夸克选集、返回取消、分享与文件选择、精确转存、展开搜索其他版本和已转存文件切换');
  }
  async function verifyTvRemote() {
    const before = app.store.config(), savedQuark = structuredClone(quarkSettings); let isolated;
    const tvChannel = { id: 'tv-remote-fixture', name: '遥控直播样例', group: '测试频道', streams: [{ name: '测试直连', type: 'mp4', status: 'ok', url: 'https://fixtures.example/tv-remote.mp4?token=fixture' }] };
    channels.push(tvChannel);
    const tvOutput = resolve(process.env.TV_TEST_OUTPUT || '.test-output'); await mkdir(tvOutput, { recursive: true });
    const layouts = [];
    app.store.setConfig({ ...before, sources: ['first', 'second'].map(id => ({ id, name: id, api: `https://api.example.com/${id}`, enabled: true })), liveSources: [{ id: 'fixture-live', name: '测试直播源', url: 'https://live.example/test.m3u', enabled: true }] });
    Object.assign(quarkSettings, { enabled: true, configured: true, autoSave: false, account: { connected: true, label: '测试账号' } });
    try {
      const loginContext = await browser.newContext({ viewport: { width: 1280, height: 720 }, userAgent: 'VIPVideoWebTV/1.0' });
      try {
        await loginContext.route('**/*', async route => {
          const url = new URL(route.request().url());
          if (url.origin !== base) return route.abort();
          if (url.pathname === '/api/auth') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ authenticated: false }) });
          if (url.pathname === '/api/auth/login') { await new Promise(done => setTimeout(done, 40)); return route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: '测试密码不正确' }) }); }
          return route.continue();
        });
        const loginPage = await loginContext.newPage(); await loginPage.goto(base);
        await loginPage.locator('#password').fill('fixture-invalid-password'); await loginPage.locator('#password').focus();
        await loginPage.keyboard.press('ArrowDown'); await loginPage.keyboard.press('Enter');
        await loginPage.locator('#login-error').getByText('测试密码不正确').waitFor();
        assert.equal(await loginPage.locator('#password').evaluate(el => el === document.activeElement), true, 'TV登录失败把焦点还给密码输入框');
        await loginPage.keyboard.press('ArrowDown'); assert.equal(await loginPage.locator('#login-form button').evaluate(el => el === document.activeElement), true, '失败后仍可用方向键到登录按钮');
        await loginPage.keyboard.press('ArrowUp'); assert.equal(await loginPage.locator('#password').evaluate(el => el === document.activeElement), true);
      } finally { await loginContext.close(); }
      await verifyTvPasswordPad();
      await verifyTvPasswordPad({ width: 1280, height: 720, projector: true });
      await verifyTvPasswordPad({ width: 1920, height: 1080, projector: true, legacy: false });
      console.log('PASS 哈趣投影版 720p/1080p 遥控键盘、旧手机偏好兼容、返回和删除');
      await verifyTvQuarkSelection();
      isolated = await context({ width: 1920, height: 1080 }, true, false, '#home', 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 VIPVideoWebTV/1.0'); const p = isolated.page;
      await p.locator('.poster-link').first().waitFor(); assert.equal(await p.locator('html').getAttribute('data-tv'), 'true');
      assert.equal(await p.evaluate(() => window.__vipTvFocus), true, '既有APK不重复安装方向键处理');
      await p.locator('nav a[href="#home"]').focus(); await p.keyboard.press('ArrowDown');
      assert.equal(await p.evaluate(() => document.activeElement.getAttribute('href')), '#live'); await p.keyboard.press('ArrowDown');
      assert.equal(await p.evaluate(() => document.activeElement.getAttribute('href')), '#search'); await p.keyboard.press('Enter');
      const search = p.locator('.search-form input'); await search.waitFor(); await until(() => search.evaluate(element => element === document.activeElement), '搜索路由把焦点交给输入框');
      await p.keyboard.type('播放器样例'); const caret = await search.evaluate(element => element.selectionStart); await p.keyboard.press('ArrowLeft');
      assert.equal(await search.evaluate(element => element === document.activeElement && element.selectionStart), caret - 1, '文字输入左右保留光标'); await p.keyboard.press('End'); await p.keyboard.press('Enter');
      const poster = p.getByRole('button', { name: '播放 播放器样例', exact: true }); await poster.waitFor(); if (!(await poster.evaluate(element => element === document.activeElement))) await p.keyboard.press('ArrowDown');
      try { await until(() => poster.evaluate(element => element === document.activeElement), '搜索结果方向键直达海报'); }
      catch (error) { console.error('TV_FOCUS_DIAGNOSTIC', await p.evaluate(() => ({ active: [document.activeElement.tagName, document.activeElement.className, document.activeElement.getAttribute('aria-label'), document.activeElement.textContent.slice(0, 60)], controls: [...document.querySelectorAll('#content button,#content input')].slice(0, 8).map(element => ({ text: element.getAttribute('aria-label') || element.textContent, box: element.getBoundingClientRect().toJSON() })) }))); throw error; }
      await p.keyboard.press('Enter');
      await until(() => p.locator('video').evaluate(video => video.readyState >= 2).catch(() => false), 'TV播放固定媒体');
      const video = p.locator('video'); await video.evaluate(video => { video.pause(); video.currentTime = 3; }); await video.focus();
      await p.keyboard.press('ArrowRight'); assert.ok(Math.abs(await video.evaluate(video => video.currentTime) - 13) < 0.5);
      await p.keyboard.press('ArrowLeft'); assert.equal(Math.round(await video.evaluate(video => video.currentTime)), 3);
      await p.keyboard.press('Enter'); await until(() => video.evaluate(video => !video.paused), '遥控确定继续播放'); await p.keyboard.press('Enter'); assert.equal(await video.evaluate(video => video.paused), true);
      await p.keyboard.press('ArrowDown'); assert.equal(await p.evaluate(() => document.activeElement.closest('#full-film-controls') !== null), true, '下键进入画面内播放控制');
      await p.getByRole('button', { name: '播放', exact: true }).focus();
      const position = await video.evaluate(video => video.currentTime); await p.keyboard.press('ArrowRight'); assert.equal(await video.evaluate(video => video.currentTime), position, '按钮间左右导航不快进');
      await video.focus(); await p.screenshot({ path: join(tvOutput, 'tv-player.png') });
      await p.setViewportSize({ width: 1280, height: 720 }); assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, '1280电视无横向溢出');
      await p.locator('nav a[href="#home"]').focus(); await p.keyboard.press('ArrowDown'); assert.equal(await p.evaluate(() => document.activeElement.getAttribute('href')), '#live', '1280电视侧栏仍可遥控');
      await video.focus(); await p.keyboard.press('ArrowDown'); assert.equal(await p.evaluate(() => document.activeElement.closest('#full-film-controls') !== null), true, '1280电视画面内控件可达');
      const line = p.locator('.line-tabs button').first();
      for (let i = 0; i < 10 && !await line.evaluate(el => el === document.activeElement); i++) await p.keyboard.press('ArrowRight');
      assert.ok(await line.evaluate(el => el === document.activeElement), '控制条最右侧可以直接进入线路和选集');
      await p.keyboard.press('ArrowDown');
      assert.equal(await p.evaluate(() => document.activeElement.closest('.episode-grid') !== null), true, '线路到剧集方向键可达');
      await p.keyboard.press('Enter'); await until(() => video.evaluate(video => video.readyState >= 2).catch(() => false), '遥控选集后恢复播放'); assert.equal(await p.evaluate(() => document.activeElement === document.body), false, '选集重绘后保留可操作焦点');
      assert.equal(await p.locator('#quark-resources').count(), 0, '普通影片详情不再加载夸克面板');
      await p.setViewportSize({ width: 1920, height: 1080 });
      await video.focus(); await p.keyboard.press('Escape'); await poster.waitFor(); await until(() => poster.evaluate(element => element === document.activeElement), '返回保留原海报焦点');
      await p.locator('nav a[href="#home"]').focus(); await p.keyboard.press('Enter'); await p.locator('.poster-link').first().waitFor();
      await p.locator('.category-tabs button').first().focus(); await p.keyboard.press('ArrowRight'); assert.equal(await p.evaluate(() => document.activeElement.textContent), '电视剧'); await p.keyboard.press('Enter');
      await p.locator('#browse-results').getByRole('button', { name: '播放 星海旅途', exact: true }).waitFor(); await p.screenshot({ path: join(tvOutput, 'tv-home.png') });
      await p.locator('nav a[href="#home"]').focus();
      for (const hash of ['#live', '#search', '#favorites', '#quark', '#history', '#settings']) {
        await p.keyboard.press('ArrowDown');
        assert.equal(await p.evaluate(() => document.activeElement.hash), hash, '主导航遥控顺序');
      }
      await p.keyboard.press('Enter');
      await p.getByLabel('本机界面模式', { exact: true }).waitFor();
      const prefs = p.locator('.playback-settings');
      await prefs.locator('summary').focus(); await p.keyboard.press('Enter');
      const reachPref = async (direction, label) => {
        await p.keyboard.press(direction);
        assert.equal(await p.evaluate(() => document.activeElement.getAttribute('aria-label') || document.activeElement.textContent), label);
      };
      await reachPref('ArrowDown', '适用范围');
      await prefs.getByLabel('跳过片头（秒）').waitFor();
      await reachPref('ArrowDown', '跳过片头（秒）');
      await p.keyboard.press('Enter'); await p.keyboard.press('ArrowRight'); await p.keyboard.press('ArrowUp');
      assert.equal(await p.locator('.tv-number-dialog output').innerText(), '11');
      assert.ok(await p.evaluate(() => window.__vipTvBack()));
      assert.equal(await prefs.getByLabel('跳过片头（秒）').inputValue(), '0', '返回不改秒数');
      await reachPref('ArrowRight', '跳过片尾（秒）');
      await p.keyboard.press('Enter'); await p.keyboard.press('ArrowRight'); await p.keyboard.press('Enter');
      assert.equal(await prefs.getByLabel('跳过片尾（秒）').inputValue(), '10');
      await reachPref('ArrowDown', '显示弹幕'); await reachPref('ArrowLeft', '自动下一集');
      await reachPref('ArrowDown', '弹幕行数'); await reachPref('ArrowRight', '默认倍速');
      await reachPref('ArrowDown', '保存播放偏好');
      await p.keyboard.press('Escape');
      assert.ok(await prefs.locator('summary').evaluate(el => el === document.activeElement && !el.parentElement.open));
      const summary = p.locator('details.settings-section > summary').filter({ hasText: '分类显示' }); await summary.focus(); await p.keyboard.press('Enter');
      assert.equal(await summary.evaluate(element => element.parentElement.open), true); await p.keyboard.press('ArrowDown'); assert.equal(await p.evaluate(() => document.activeElement.tagName), 'INPUT');
      const sourcesPanel = p.locator('details.settings-section').filter({ has: p.getByRole('heading', { name: '影视源', exact: true }) });
      if (!await sourcesPanel.evaluate(el => el.open)) { await sourcesPanel.locator(':scope > summary').focus(); await p.keyboard.press('Enter'); }
      await sourcesPanel.getByRole('button', { name: '＋ 添加', exact: true }).focus(); await p.keyboard.press('Enter');
      const movingRow = sourcesPanel.locator('[data-focus-scope="sources:first"]');
      await movingRow.getByRole('button', { name: '↓ 下移', exact: true }).focus(); await p.keyboard.press('Enter');
      await until(() => movingRow.getByRole('button', { name: '↓ 下移', exact: true }).evaluate(el => el === document.activeElement), '同名排序按钮重绘后仍聚焦刚移动的资源');
      assert.equal(await sourcesPanel.locator('.config-row').nth(1).getAttribute('data-focus-scope'), 'sources:first');
      const mode = p.getByLabel('本机界面模式', { exact: true }); await mode.selectOption('standard'); assert.equal(await p.locator('html').getAttribute('data-tv'), 'false');
      await p.reload(); await mode.waitFor(); assert.equal(await p.locator('html').getAttribute('data-tv'), 'false', '本机模式重启保留'); await mode.selectOption('auto'); assert.equal(await p.locator('html').getAttribute('data-tv'), 'true');
      await p.evaluate(() => {
        window.__tvHls = [];
        class TvFixtureHls {
          static isSupported() { return true; } static Events = { ERROR: 'error', MANIFEST_PARSED: 'manifest' };
          constructor(options) { this.options = options; this.levels = [{ height: 720, bitrate: 2000000 }, { height: 1080, bitrate: 4000000 }, { height: 2160, bitrate: 12000000 }]; this.handlers = new Map(); this.selected = -1; window.__tvHls.push(this); }
          loadSource(url) { this.url = url; } attachMedia(video) { this.video = video; setTimeout(() => this.handlers.get('manifest')?.('manifest', { levels: this.levels }), 0); }
          on(event, handler) { this.handlers.set(event, handler); } startLoad(position) { this.startPosition = position; this.video.src = this.url.replace('.m3u8', '.mp4'); }
          get currentLevel() { return this.selected; } set currentLevel(level) { this.selected = level; } get autoLevelEnabled() { return this.selected === -1; } destroy() { this.destroyed = true; }
        }
        window.Hls = TvFixtureHls;
      });
      await p.evaluate(() => { location.hash = '#detail?source=first&id=ad-hls'; });
      const quality = p.getByLabel('播放画质', { exact: true }); await quality.waitFor();
      assert.deepEqual(await quality.locator('option').allTextContents(), ['自动画质', '720p', '1080p', '4K']);
      assert.equal(await p.evaluate(() => window.__tvHls.at(-1).startLevel), 1); assert.equal(await p.evaluate(() => window.__tvHls.at(-1).autoLevelEnabled), true, '1080起播保持ABR自动');
      assert.equal(await p.evaluate(() => window.__tvHls.at(-1).options.maxBufferSize), 32 * 1024 * 1024); assert.equal(await p.evaluate(() => window.__tvHls.at(-1).options.backBufferLength), 20);
      await quality.focus(); await p.keyboard.press('Enter');
      for (let index = 0; index < 3; index++) await p.keyboard.press('ArrowDown');
      assert.equal(await p.evaluate(() => window.__tvHls.at(-1).autoLevelEnabled), true, '移动光标不能切画质');
      await p.keyboard.press('Enter'); assert.equal(await p.evaluate(() => window.__tvHls.at(-1).currentLevel), 2);
      await quality.dispatchEvent('keydown', { key: 'Select', bubbles: true, cancelable: true });
      await p.keyboard.press('Home'); await p.keyboard.press('Enter'); assert.equal(await p.evaluate(() => window.__tvHls.at(-1).autoLevelEnabled), true);
      await p.locator('nav a[href="#home"]').focus(); await p.keyboard.press('Enter'); await p.locator('.poster-link').first().waitFor();
      assert.equal(await p.getByLabel('播放画质', { exact: true }).count(), 0); assert.equal(await p.evaluate(() => window.__tvHls.at(-1).destroyed), true);
      await p.evaluate(() => { delete window.Hls; }); await p.locator('nav a[href="#live"]').focus(); await p.keyboard.press('Enter'); const channel = p.locator('.channel-card[data-channel="tv-remote-fixture"]'); await channel.waitFor(); await channel.focus(); await p.keyboard.press('Enter');
      await until(() => p.locator('video').evaluate(video => video.readyState >= 2 && !video.paused && video.currentSrc.includes('/tv-remote.mp4')).catch(() => false), 'TV频道列表确定后直接播放');
      assert.ok(await channel.locator('.channel-caption strong').evaluate(element => parseFloat(getComputedStyle(element).fontSize)) >= 18, '直播频道名称保持电视端可读字号');
      await p.waitForFunction(() => document.fullscreenElement?.matches('.live-frame'));
      assert.equal(await p.evaluate(() => window.__vipTvBack()), true, '电视遥控返回退出直播全屏');
      await until(() => channel.evaluate(el => !document.fullscreenElement && el === document.activeElement), '退出全屏回到本台');
      const captureLayout = async name => {
        const layout = await p.evaluate(() => {
          const active = document.activeElement, focus = active.getBoundingClientRect(), style = getComputedStyle(active);
          const controls = [...document.querySelectorAll('button,select,summary')].filter(el => !el.disabled && el.getClientRects().length);
          return { width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth - innerWidth, scrollY, focus: { label: active.getAttribute('aria-label') || active.textContent.trim().slice(0, 80), top: focus.top, bottom: focus.bottom, outline: style.outlineStyle, outlineWidth: parseFloat(style.outlineWidth) }, smallTargets: controls.filter(el => el.getBoundingClientRect().height < 47).map(el => ({ label: el.getAttribute('aria-label') || el.textContent.trim().slice(0, 80), height: el.getBoundingClientRect().height })), clippedButtons: controls.filter(el => el.matches('button') && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === 'visible').map(el => el.textContent.trim().slice(0, 80)) };
        });
        assert.ok(layout.overflow <= 1, `${name}无横向溢出`);
        assert.deepEqual(layout.smallTargets, [], `${name}遥控按钮和选择器高度至少48px`);
        assert.deepEqual(layout.clippedButtons, [], `${name}按钮文字不溢出`);
        assert.ok(layout.focus.top >= 0 && layout.focus.bottom <= layout.height, `${name}焦点滚动到可见区域`);
        assert.notEqual(layout.focus.outline, 'none', `${name}焦点清晰可见`); assert.ok(layout.focus.outlineWidth >= 3);
        layouts.push({ name, ...layout }); await p.screenshot({ path: join(tvOutput, `${name}.png`) });
      };
      for (const viewport of [{ width: 1920, height: 1080 }, { width: 1280, height: 720 }]) {
        await p.setViewportSize(viewport);
        await p.locator('nav a[href="#home"]').focus(); await p.keyboard.press('Enter');
        const toggle = p.locator('.tv-filter-toggle');
        // The previous viewport ends in Quark, which also uses .tv-catalog.
        const firstHome = p.locator('.home-page .tv-catalog .poster-link').first();
        await firstHome.waitFor();
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        await p.locator('.category-tabs .selected').focus(); await p.keyboard.press('ArrowDown');
        assert.ok(await firstHome.evaluate(el => el === document.activeElement),
          `${viewport.width} 分类下一步直达海报，当前焦点 ${await p.evaluate(() => document.activeElement.className)}`);
        await captureLayout(`tv-${viewport.width}-home`);
        await p.keyboard.press('ArrowLeft');
        assert.equal(await p.evaluate(() => document.activeElement.getAttribute('href')), '#home');
        await p.keyboard.press('ArrowRight');
        assert.ok(await firstHome.evaluate(el => el === document.activeElement), '侧栏右键回到刚才的海报');
        await p.keyboard.press('ArrowUp');
        assert.ok(await p.locator('.category-tabs .selected').evaluate(el => el === document.activeElement));
        await toggle.focus(); await p.keyboard.press('Enter');
        const genre = homeFilter(p, '影片类型'), sort = homeFilter(p, '影片排序');
        await genre.waitFor();
        assert.ok(await sort.evaluate(group => group.contains(document.activeElement)), '遥控展开首页筛选后聚焦排序行');
        await p.keyboard.press('ArrowDown');
        assert.ok(await genre.evaluate(group => group.contains(document.activeElement)), '向下进入类型行');
        await p.keyboard.press('ArrowRight');
        const genreName = await p.evaluate(() => document.activeElement.textContent);
        assert.notEqual(genreName, '全部类型');
        await p.keyboard.press('Enter');
        await until(() => filterTag(genre, genreName).evaluate(el => el === document.activeElement && el.getAttribute('aria-pressed') === 'true'), 'TV遥控切换类型后保留标签焦点');
        await p.keyboard.press('ArrowDown');
        assert.ok(await homeFilter(p, '上映年份').evaluate(group => group.contains(document.activeElement)), '切换筛选后可继续下移到年份');
        await captureLayout(`tv-${viewport.width}-home-filters`);
        const source = p.getByLabel('浏览影视源', { exact: true });
        const lastRow = p.locator('.tv-filter-panel .quark-filter-group').last();
        await lastRow.locator('[aria-pressed="true"]').focus();
        await p.keyboard.press('ArrowDown');
        assert.ok(await source.evaluate(el => el === document.activeElement), '标签行向下可选择影视源');
        await p.keyboard.press('ArrowDown');
        assert.ok(await p.locator('.tv-filter-done').evaluate(el => el === document.activeElement), '影视源向下到查看影片');
        await p.keyboard.press('ArrowUp');
        assert.ok(await source.evaluate(el => el === document.activeElement), '查看影片向上回到影视源');
        await p.keyboard.press('ArrowUp');
        assert.ok(await lastRow.evaluate(group => group.contains(document.activeElement)), '影视源向上回到最后一行标签');
        assert.equal(await p.evaluate(() => window.__vipTvBack()), true);
        assert.ok(await toggle.evaluate(el => el === document.activeElement && el.getAttribute('aria-expanded') === 'false'));
        assert.equal(await p.evaluate(() => window.__vipTvBack()), false, '首页返回交还应用菜单');
        await p.locator('nav a[href="#settings"]').focus(); await p.keyboard.press('Enter');
        const summaries = p.locator('details.settings-section > summary'); await summaries.first().waitFor();
        await summaries.first().focus();
        const settingsTrace = [];
        for (let index = 0; index < 25 && !await summaries.last().evaluate(el => document.activeElement.getBoundingClientRect().top >= el.getBoundingClientRect().top - 1); index++) {
          settingsTrace.push(await p.evaluate(() => ({ label: document.activeElement.getAttribute('aria-label') || document.activeElement.textContent.trim().slice(0, 60), tag: document.activeElement.tagName, top: document.activeElement.getBoundingClientRect().top })));
          await p.keyboard.press('ArrowDown');
        }
        if (!await summaries.last().evaluate(el => el === document.activeElement)) await p.keyboard.press(await summaries.last().evaluate(el => el.getBoundingClientRect().left > document.activeElement.getBoundingClientRect().left ? 'ArrowRight' : 'ArrowLeft'));
        if (!await summaries.last().evaluate(el => el === document.activeElement)) {
          console.error('TV_SETTINGS_FOCUS', JSON.stringify({ trace: settingsTrace, ...await p.evaluate(() => ({ active: { tag: document.activeElement.tagName, label: document.activeElement.textContent.trim().slice(0, 80), box: document.activeElement.getBoundingClientRect().toJSON() }, summaries: [...document.querySelectorAll('details.settings-section > summary')].map(el => ({ label: el.textContent.trim().slice(0, 80), open: el.parentElement.open, box: el.getBoundingClientRect().toJSON() })) })) }));
          await p.screenshot({ path: join(tvOutput, 'settings-navigation-failure.png') });
        }
        assert.equal(await summaries.last().evaluate(el => el === document.activeElement), true, 'TV可用方向键滚动到设置目录末尾');
        if (!await summaries.last().evaluate(el => el.parentElement.open)) await p.keyboard.press('Enter');
        await until(() => summaries.last().evaluate(el => el.parentElement.open), '末尾设置确定展开'); await p.keyboard.press('ArrowDown');
        assert.equal(await p.evaluate(() => Boolean(document.activeElement.closest('details.settings-section[open]'))), true, `末尾设置展开后控件可达 ${await p.evaluate(() => JSON.stringify({ width: innerWidth, active: document.activeElement.outerHTML.slice(0, 300) }))}`);
        await captureLayout(`tv-${viewport.width}-settings-scroll`);
        await p.locator('nav a[href="#quark"]').focus(); await p.keyboard.press('Enter');
        await p.locator('.quark-library-section .tv-filter-toggle').waitFor();
        await p.locator('.category-tabs .selected').focus(); await p.keyboard.press('ArrowUp'); await p.keyboard.press('ArrowRight');
        assert.ok(await p.locator('.quark-search-form button[type=submit]').evaluate(el => el === document.activeElement), '输入框末尾可右移到搜索按钮');
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        await toggle.focus(); await p.keyboard.press('Enter');
        const cinemaSort = quarkFilter(p, '影片排序');
        const release = filterTag(cinemaSort, '最新'), score = filterTag(cinemaSort, '高分好评');
        await filterTag(cinemaSort, '最热').focus(); await p.keyboard.press('ArrowRight');
        assert.ok(await release.evaluate(el => el === document.activeElement), 'TV影院遥控可横向切换排序标签');
        await p.keyboard.press('Enter');
        await until(() => release.evaluate(el => el === document.activeElement && el.getAttribute('aria-pressed') === 'true'), 'TV影院切换上映时间并保留标签焦点');
        await p.keyboard.press('ArrowRight'); await p.keyboard.press('Enter');
        await until(() => score.getAttribute('aria-pressed').then(value => value === 'true'), 'TV影院保留豆瓣高分筛选');
        const cinemaHash = await p.evaluate(() => location.hash);
        const cloudPoster = p.getByRole('button', { name: `查看 ${cloudMovie.title}`, exact: true }); await cloudPoster.waitFor();
        await p.locator('.category-tabs button').first().focus(); await p.keyboard.press('ArrowDown');
        assert.equal(await p.evaluate(() => Boolean(document.activeElement.closest('.quark-filter-tags'))), true, 'TV影院分类下键进入筛选');
        await captureLayout(`tv-${viewport.width}-cinema-filters`);
        await p.keyboard.press('Escape');
        assert.ok(await toggle.evaluate(el => el === document.activeElement && el.getAttribute('aria-expanded') === 'false'));
        await p.keyboard.press('ArrowDown');
        assert.ok(await p.locator('#quark-library-results .poster-link').first().evaluate(el => el === document.activeElement));
        await cloudPoster.focus(); await captureLayout(`tv-${viewport.width}-cinema`); await p.keyboard.press('Enter');
        await p.locator('#quark-resources').waitFor();
        const moreResources = p.getByRole('button', { name: '查找更多公开资源', exact: true });
        await until(() => moreResources.isEnabled(), 'TV影院资源面板就绪'); await moreResources.focus();
        await captureLayout(`tv-${viewport.width}-cinema-detail`);
        if (viewport.width === 1920) await p.keyboard.press('Escape');
        else await p.locator(':focus').dispatchEvent('keydown', { key: 'BrowserBack', bubbles: true, cancelable: true });
        await cloudPoster.waitFor(); await until(() => cloudPoster.evaluate(el => el === document.activeElement), 'TV影院返回键保留原海报焦点');
        assert.equal(await p.evaluate(() => location.hash), cinemaHash, 'TV影院返回保留来时的筛选地址');
      }
      for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
        const ordinary = await context(viewport); try { assert.equal(await ordinary.page.locator('html').getAttribute('data-tv'), 'false'); assert.ok(await ordinary.page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1); } finally { await ordinary.value.close(); }
      }
      await writeFile(join(tvOutput, 'tv-layouts.json'), JSON.stringify(layouts, null, 2));
      console.log('PASS 既有Android TV UA自动适配、1080p/720p筛选/影院/设置目录遥控和滚动、48px控件/焦点/文字溢出、搜索/选集/播放器/返回焦点、本机切换与手机桌面；HLS有限缓冲/1080起播ABR/实际清晰度切换与释放');
    } finally { await isolated?.value.close(); app.store.setConfig(before); Object.assign(quarkSettings, savedQuark); channels.splice(channels.indexOf(tvChannel), 1); }
  }

  async function verifyCatalogFilterStates(p) {
    const home = p.locator('#browse-results'), progress = home.locator('.resource-progress');
    let showMatch = false, complete = false, resumeComplete = false;
    const resumeRequests = [], remaining = [{ source: 'second', name: '第二源' }];
    await p.route('**/api/browse?*', route => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get('category') !== 'tv' || params.get('platform') !== 'netflix') return route.fallback();
      if (params.get('resume') || resumeRequests.length) {
        resumeRequests.push([params.get('page'), params.get('resume')]);
        return route.fulfill({ json: { category: 'tv', page: 1, groups: resumeComplete ? [facetNew] : [], complete: resumeComplete,
          pendingSources: resumeComplete ? [] : remaining, deferredSources: [], failedSources: [], hasMore: false, facets: fixtureFacets } });
      }
      return route.fulfill({ json: { category: 'tv', page: 1, groups: showMatch ? [facetEarly] : [], complete,
        pendingSources: complete ? [] : remaining, deferredSources: complete ? remaining : [], failedSources: [], hasMore: false, facets: fixtureFacets } });
    });
    await p.locator('nav a[href="#home"]').click();
    await home.waitFor();
    await p.getByRole('button', { name: '电视剧', exact: true }).click();
    await p.getByRole('button', { name: '电视剧', exact: true, pressed: true }).waitFor();
    await chooseHomeFilter(p, '影片平台', '奈飞（Netflix）');
    await progress.waitFor();
    assert.doesNotMatch(await home.innerText(), /已显示|没有符合条件的影片/, '等待剩余源时不宣称已有结果或全无匹配');
    assert.equal(await home.locator('.empty-state').count(), 0);
    showMatch = true;
    await home.getByRole('button', { name: '播放 喜剧春日样例', exact: true }).waitFor();
    assert.ok(await progress.isVisible(), '部分影视源返回后即可显示匹配卡片');
    complete = true;
    await progress.waitFor({ state: 'hidden' });
    await p.getByRole('button', { name: '继续检查剩余影视源', exact: true }).click();
    await until(() => resumeRequests.length !== 0, '在当前页继续检查');
    assert.ok(await home.getByRole('button', { name: '播放 喜剧春日样例', exact: true }).isVisible(), '续查时保留已有结果');
    resumeComplete = true;
    await home.getByRole('button', { name: '播放 喜剧新片样例', exact: true }).waitFor();
    assert.ok(await home.getByRole('button', { name: '播放 喜剧春日样例', exact: true }).isVisible());
    assert.deepEqual(resumeRequests[0], ['1', '1']);
    assert.ok(resumeRequests.slice(1).every(([page, resume]) => page === '1' && resume === null), '只有首个请求提交续查，其后轮询同一页');

    await p.setViewportSize({ width: 1200, height: 900 });
    const cloud = p.locator('#quark-library-results'), pager = p.getByRole('navigation', { name: '夸克影院分页', exact: true });
    const next = pager.getByRole('button', { name: '下一页', exact: true }), previous = pager.getByRole('button', { name: '上一页', exact: true });
    const indicator = p.getByRole('navigation', { name: '夸克影院顶部分页', exact: true }).getByRole('status'), titles = cloud.locator('.card-title');
    const films = Array.from({ length: 210 }, (_, index) => ({ ...cloudMovie, id: String(7900000 + index), title: `混合目录分页样例 ${index + 1}` }));
    const slices = [films.slice(0, 46), [], films.slice(44, 94), films.slice(94, 143), films.slice(143, 193), films.slice(193)];
    const requests = [], netflixCursors = [];
    await p.evaluate(() => {
      const now = performance.now.bind(performance);
      window.catalogScanTime = 0;
      performance.now = () => now() + window.catalogScanTime;
    });
    await p.route('**/api/quark/library?*', async route => {
      const params = new URL(route.request().url()).searchParams;
      assert.equal(params.get('platform'), 'all');
      assert.equal(params.has('subtitles'), false);
      assert.equal(params.get('sort'), 'release-score');
      const page = Number(params.get('page'));
      requests.push(page);
      netflixCursors.push([params.get('netflixPage'), params.get('netflixRevision')]);
      if (page <= 2) await p.evaluate(() => { window.catalogScanTime += 11000; });
      if (page === 4 && requests.filter(value => value === 4).length === 1) {
        return route.fulfill({ json: { items: [], unavailable: true, errors: ['模拟目录暂时不可用'], facets: fixtureFacets } });
      }
      return route.fulfill({ json: { items: slices[page - 1], hasMore: page < slices.length, facets: fixtureFacets,
        netflixPage: page < 3 ? 1 : page - 1, netflixRevision: page < 3 ? '' : 'fixture-1',
        incomplete: page === 1, errors: page === 1 ? ['部分片目信息暂不可读取'] : [] } });
    });
    const expectPage = async (number, first, end) => {
      await until(async () => await indicator.textContent() === `第 ${number} 页` && await titles.count() === end - first, `第${number}页显示${end - first}部影片`);
      assert.deepEqual(await titles.allTextContents(), films.slice(first, end).map(row => row.title));
    };
    await p.evaluate(() => { location.hash = '#quark?sort=release-score'; });
    await expectPage(1, 0, 44);
    assert.deepEqual(requests, [1], '预算结束先展示本页已取得的影片');
    assert.ok(await cloud.getByRole('button', { name: '重新加载', exact: true }).isVisible(), '目录返回部分影片时提供重试入口');
    await next.click();
    await until(() => requests.length === 2 && next.isEnabled(), '空来源页扫描结束');
    await expectPage(1, 0, 44);
    await next.click();
    await expectPage(2, 44, 92);
    assert.deepEqual(requests, [1, 2, 3, 4], '跨源页去重且暂时故障时保留已取得的影片');
    await previous.click(); await expectPage(1, 0, 44);
    await next.click(); await expectPage(2, 44, 92);
    assert.deepEqual(requests, [1, 2, 3, 4], '前后移动已读页无需重新请求');
    await next.click(); await expectPage(3, 92, 192);
    assert.deepEqual(requests, [1, 2, 3, 4, 4, 5], '下一页从失败源页继续，满100部后保留未读源页');
    assert.deepEqual(netflixCursors.slice(0, 5), [['1', ''], ['1', ''], ['1', ''], ['2', 'fixture-1'], ['2', 'fixture-1']], '奈飞独立游标随成功返回推进，失败源页重试保持游标');
    await next.click(); await expectPage(4, 192, 210);
    assert.ok(await next.isDisabled(), '最后一页可直接显示前面留下的影片');
    assert.deepEqual(requests, [1, 2, 3, 4, 4, 5, 6], '跨过100部的溢出影片不会丢失或重新请求');
  }

  async function verifyHomeDuplicateBatches(open) {
    const { page: p } = await open({ hash: '#quark' });
    const film = (title, id, source = 'first') => fixture(title, 'movie', id, '剧情片', '正片', [source]);
    function indexed(title, id, source, year = '2025', subject) {
      const { items: [item] } = film(title, id, source);
      Object.assign(item, { year, key: JSON.stringify([title, year, 'movie']) });
      if (subject) item.douban = { id: subject };
      return { ...item, ...indexHomeItems([item]).get(item), items: [item] };
    }
    const original = indexed('海风来信', 'movie'), formatted = indexed('海风 来信', 'movie');
    const alias = indexed('海风·来信', 'movie-page2', 'second'), remake = indexed('海风来信', 'remake', 'third', '1998');
    const untagged = indexed('回家的路', 'road', 'first', '2026');
    const tagged = indexed('回家的路（国语版）', 'road2', 'second', '2026', '902');
    const conflict = indexed('回家的路', 'road3', 'third', '2026', '903');
    const premiere = indexed('长昼', 'day', 'first', '2026', '901');
    const festival = indexed('A Summer Day', 'day2', 'second', '2025', '901');
    const later = indexed('漫长白日', 'day3', 'third', '2027', '901');
    const plain = film('林中小屋', 'cabin'), plainAlt = film('林中小屋', 'cabin2', 'second');
    const middle = film('边境', 'border'), last = film('山丘', 'hill');
    const batches = [
      [original, formatted, plain, plain, remake, untagged, premiere],
      [alias, plainAlt, tagged, festival], [alias],
      [original, middle, plainAlt, conflict, later],
      [middle], [alias], [plain],
      [middle, last],
      [film('山丘', 'hill2', 'second'), film('林中小屋', 'cabin3', 'third')],
    ];
    const reads = [];
    await p.route('**/api/browse?*', route => {
      const page = Number(new URL(route.request().url()).searchParams.get('page'));
      reads.push(page);
      return route.fulfill({ json: { category: 'movie', page, groups: batches[page - 1], complete: true, hasMore: page < batches.length } });
    });
    // Exclude search enrichment and history so the only way to switch is via
    // the homeKey found on another page. Each detail retains its own raw key.
    await p.route('**/api/search?*', route => route.fulfill({ json: { groups: [], complete: true } }));
    await p.route('**/api/state', route => route.fulfill({ json: { history: [], favorites: [] } }));
    await p.route('**/api/history*', route => route.fulfill({ json: { ok: true } }));
    await p.route('**/api/detail?*', async route => {
      const query = new URL(route.request().url()).searchParams;
      const data = await catalog.detail(app.store.config(), query.get('source'), query.get('id'));
      const group = query.get('source') === 'second' ? alias : original;
      return route.fulfill({ json: { ...data, ...group.items[0], items: group.items } });
    });
    const list = p.locator('#browse-results'), cards = list.locator('.media-card');
    const titles = () => list.locator('.card-title').allTextContents();
    const firstPage = [original.title, plain.title, remake.title, untagged.title, premiere.title];
    const secondPage = [middle.title, conflict.title, later.title];
    async function expectTitles(expected) {
      await until(async () => (await titles()).join('|') === expected.join('|'), '跨批去重后当前页只显示 ' + expected.join('、'));
    }
    await p.locator('nav a[href="#home"]').click();
    await expectTitles(firstPage);
    await nextBrowse(p).click(); await expectTitles(secondPage);
    assert.match(await cards.nth(1).innerText(), /1 个来源/, '同名同年但豆瓣编号冲突时不可并入前页');
    assert.match(await cards.nth(2).innerText(), /2027 .*1 个来源/, '同一编号的2026和2025合并后不可再把2027合入');
    assert.deepEqual(reads, [1, 2, 3, 4], '自动跳过连续两批重复影片');
    await nextBrowse(p).click();
    await until(async () => reads.includes(7) && await nextBrowse(p).isEnabled(), '连续三批重复后仍可继续翻页');
    assert.equal(reads.at(-1), 7, '单次翻页至多检查三批');
    assert.deepEqual(await titles(), secondPage, '连续三批重复时不清空本页');
    await nextBrowse(p).click(); await expectTitles([last.title]);
    await nextBrowse(p).click();
    await until(async () => await nextBrowse(p).isDisabled() && (await cards.first().innerText()).includes('2 个来源'), '纯重复末批留在有影片的末页并合入新来源');
    assert.deepEqual(await titles(), [last.title]);
    await prevBrowse(p).click(); await expectTitles(secondPage);
    await prevBrowse(p).click(); await expectTitles(firstPage);
    assert.match(await cards.nth(0).innerText(), /2 个来源/, '首页标识一致的不同原始 key 合并');
    assert.match(await cards.nth(1).innerText(), /3 个来源/, '未提供首页标识时按原始 key 跨批合并');
    assert.match(await cards.nth(2).innerText(), /1998 .*1 个来源/, '不同首页标识的同名影片保留独立卡片');
    assert.match(await cards.nth(3).innerText(), /2 个来源/, '同年别名按 homeTitleKeys 补齐带编号的来源');
    assert.match(await cards.nth(4).innerText(), /2 个来源/, '同一 homeIdKey 的2026、2025跨年别名可合并');
    const opener = cards.first().locator('.poster-link');
    await opener.click();
    const playing = source => until(() => p.locator('video').evaluate((video, src) => video.readyState >= 2 && video.currentSrc.includes(src), source).catch(() => false), '切换到' + source);
    await playing('movie-first');
    const source = name => p.locator('#source-row').getByRole('button', { name, exact: true });
    await source('second').click(); await playing('movie-page2-second');
    await source('first').click(); await playing('movie-first');
    await p.getByRole('button', { name: '返回首页列表', exact: true }).click();
    await expectTitles(firstPage);
    await until(() => opener.evaluate(el => document.activeElement === el), '切换不同原始 key 的来源后返回同一张首页海报');
    await nextBrowse(p).click(); await expectTitles(secondPage);
    await nextBrowse(p).click(); await expectTitles([last.title]);
    assert.ok(await nextBrowse(p).isDisabled());
    console.log('PASS 首页跨批按 homeKey 和原始 key 去重，补齐来源、切换播放、返回原卡片、连续重复批跳过和末批回退');
  }

  async function verifyHomePagination() {
    await withCloudFixture(async open => {
      const sources = ['first', 'second', 'third', 'fourth'].map(id => ({ id, name: id, api: 'https://api.example.com/' + id, enabled: true }));
      app.store.setConfig({ ...app.store.config(), sources, showAdult: true });
      const recent = prefix => Array.from({ length: 13 }, (_, index) => {
        const title = prefix + (index + 1);
        return { ...movie.items[0], poster: '', title, key: title, id: title, position: 2, duration: 30 };
      });
      for (const tv of [false, true]) {
        const { page: p } = await open({ tv, hash: '#quark', viewport: { width: 1280, height: 720 } });
        const pages = [];
        const history = recent('最近'), favorites = recent('收藏');
        history[8] = { ...movie.items[0], poster: '', position: 2, duration: 30 };
        favorites[12] = moviePage2.items[0];
        if (tv) {
          // Emulate one missing script and one supported script independently of host fonts.
          await p.evaluate(() => {
            const paint = CanvasRenderingContext2D.prototype.fillText;
            CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
              const label = text.replace(/[\u0b80-\u0bff]/g, 'X').replace(/[\u0c00-\u0c7f]/g, c => String(c.charCodeAt(0)));
              return paint.call(this, label, ...args);
            };
          });
          Object.assign(history[1], { source: 'quark-library', title: 'அக', aliases: ['Example', '清晨'] });
          Object.assign(history[2], { source: 'quark-library', title: 'అక', aliases: ['原名可显示'] });
          Object.assign(history[3], { source: 'quark-library', title: 'கஅ', aliases: [], originalTitle: 'Sunrise' });
        }
        await p.route('**/api/state', route => route.fulfill({ json: { history, favorites } }));
        await p.route('**/api/history*', route => route.fulfill({ json: { ok: true } }));
        await p.route('**/api/browse?*', route => {
          const query = new URL(route.request().url()).searchParams;
          const category = query.get('category'), page = Number(query.get('page'));
          assert.equal(query.get('snapshot'), '1', '前台只读后台快照');
          assert.equal(query.get('progressive'), '1', '等待后台数据时支持渐进更新');
          pages.push([category, page]);
          const oversized = category === 'motion-comic';
          const groups = Array.from({ length: oversized ? 101 : 24 }, (_, i) => {
            const title = `${homeCategories[category]}第${i === 100 ? 2 : page}页影片${i % 100 + 1}`;
            const item = { ...movie.items[0], poster: '', title, key: title, category, id: title };
            return { ...item, items: [item] };
          });
          if (category === 'movie' && page === 2) groups[20] = moviePage2;
          return route.fulfill({ json: { category, page, groups, failedSources: [], complete: true, hasMore: !oversized && page === 1, facets: fixtureFacets } });
        });
        const listing = p.locator('#browse-results');
        const selected = listing.getByRole('button', { name: '播放 晴天笔记', exact: true });
        const categoryTab = key => p.locator('.category-tabs').getByRole('button', { name: homeCategories[key], exact: true });
        const showPage = async (category, page) => {
          await listing.getByRole('button', { name: `播放 ${homeCategories[category]}第${page}页影片1`, exact: true }).waitFor();
          const visible = category === 'motion-comic' ? (page === 1 ? 100 : 1) : 24;
          assert.equal(await listing.locator('.media-card').count(), visible, '分类翻页后整页替换且最多显示100部');
          assert.equal(await prevBrowse(p).isDisabled(), page === 1);
          assert.equal(await nextBrowse(p).isDisabled(), page === 2);
        };
        await p.locator('nav a[href="#home"]').click();
        await showPage('movie', 1);
        if (tv) {
          const recent = p.locator('.tv-shelf[data-collection="recent"] .poster-link');
          const saved = p.locator('.tv-shelf[data-collection="favorites"] .poster-link');
          await recent.nth(8).waitFor({ state: 'attached' });
          const names = await p.locator('.tv-shelf[data-collection="recent"] .card-title').allTextContents();
          assert.deepEqual(names.slice(1, 4), ['清晨', 'అక', 'Sunrise'], '缺字时优先中文别名或可读原名，已有字形时保留片名');
          assert.equal(await recent.nth(1).getAttribute('aria-label'), '继续观看 清晨');
          await p.locator('.tv-shelf .media-card').evaluateAll(cards => {
            for (const card of cards) {
              card.scrollIntoView = function (options) {
                const row = this.closest('.poster-grid'), x = row.scrollLeft;
                Element.prototype.scrollIntoView.call(this, options);
                row.scrollLeft = x; // WebView 74 can leave a partly visible horizontal card clipped.
              };
            }
          });
          await categoryTab('movie').focus(); await p.keyboard.press('ArrowDown');
          assert.ok(await recent.first().evaluate(el => el === document.activeElement), '分类下一步到继续观看');
          const visible = el => {
            const rect = el.getBoundingClientRect(), row = el.closest('.poster-grid');
            const bounds = row.getBoundingClientRect();
            return el === document.activeElement && row.scrollLeft > 0
              && rect.left >= Math.max(0, bounds.left) + 7 && rect.right <= Math.min(innerWidth, bounds.right) - 7;
          };
          for (let i = 1; i <= 8; i++) {
            await p.keyboard.press('ArrowRight');
            if (i >= 5) await until(() => recent.nth(i).evaluate(visible), '继续观看第' + (i + 1) + '张焦点边框完整可见');
          }
          await p.keyboard.press('Enter');
          await p.getByRole('heading', { name: '海风来信', exact: true }).first().waitFor();
          assert.equal(await p.evaluate(() => window.__vipTvBack()), true);
          await showPage('movie', 1);
          await until(() => recent.nth(8).evaluate(visible), '遥控返回后继续观看横排恢复原卡片并完整显示焦点边框');
          await p.keyboard.press('ArrowDown');
          await until(() => saved.nth(8).evaluate(visible), '向下直达收藏同一列并保持可见');
          await p.keyboard.press('ArrowDown');
          assert.ok(await listing.locator('.poster-link').first().evaluate(el => el === document.activeElement), '收藏下一步进入当前影片列表');
          await listing.locator('.poster-link').last().focus(); await p.keyboard.press('ArrowDown');
          assert.ok(await nextBrowse(p).evaluate(el => el === document.activeElement), '从最后一行海报下移到下一页');
          await p.keyboard.press('Enter');
        } else {
          await p.getByRole('navigation', { name: '首页顶部分页', exact: true }).getByRole('button', { name: '下一页', exact: true }).click();
        }
        await showPage('movie', 2);
        if (!tv) {
          for (const key of ['tv', 'anime', 'variety', 'motion-comic', 'adult']) {
            await categoryTab(key).click(); await showPage(key, 1);
            await nextBrowse(p).click(); await showPage(key, 2);
          }
          assert.deepEqual(pages.filter(([key]) => key === 'motion-comic'), [['motion-comic', 1]], '101部片的同一份快照拆成100+1，不额外读取新源页');
          await categoryTab('anime').click(); await showPage('anime', 2);
          await prevBrowse(p).click(); await showPage('anime', 1);
          await categoryTab('movie').click(); await showPage('movie', 2);
          const collections = p.locator('.home-collections');
          const change = name => collections.getByRole('navigation', { name, exact: true }).getByRole('button', { name: '下一页', exact: true }).click();
          await collections.getByRole('button', { name: '继续观看 最近1', exact: true }).waitFor();
          assert.equal(await collections.locator('.media-card').count(), 12);
          await change('继续观看分页'); await change('我的收藏分页'); await change('我的收藏分页');
          assert.deepEqual(await collections.locator('.card-title').allTextContents(), ['最近7', '最近8', '海风来信', '最近10', '最近11', '最近12', '晴天笔记']);
          await showPage('movie', 2);
        }
        const before = pages.length;
        const listUrl = p.url();
        async function roundTrip(opener, heading, back, returnTarget = opener) {
          await opener.evaluate(el => {
            el.scrollIntoView({ block: 'center' }); el.focus({ preventScroll: true });
          });
          const offset = await returnTarget.evaluate(el => ({ top: el.getBoundingClientRect().top, y: scrollY }));
          if (heading !== '电视直播') assert.ok(offset.y > 200, '从翻页后滚动较深的位置进入影片详情');
          if (tv) await p.keyboard.press('Enter'); else await opener.click();
          await p.getByRole('heading', { name: heading, exact: true }).first().waitFor();
          if (heading === '海风来信') history.unshift(...history.splice(8, 1));
          if (back === 'remote') assert.equal(await p.evaluate(() => window.__vipTvBack()), true);
          else if (back === 'browser') await p.goBack();
          else if (back === 'home') await p.locator('nav a[href="#home"]').click();
          else await p.getByRole('button', { name: '返回首页列表', exact: true }).click();
          await p.waitForURL(listUrl);
          await showPage('movie', 2);
          await until(() => returnTarget.evaluate((el, top) => document.activeElement === el && Math.abs(el.getBoundingClientRect().top - top) <= 2, offset.top), '从' + heading + '返回恢复原焦点和视口偏移');
          assert.equal(pages.length, before, '返回保留页面，不重新加载已浏览的快照');
        }
        for (const back of tv ? ['remote'] : ['button', 'browser']) await roundTrip(selected, '晴天笔记', back);
        assert.equal(await p.locator('.category-tabs').getByRole('button', { name: '电视直播', exact: true }).count(), 0, '直播独立到主导航');
        const live = p.locator('nav a[href="#live"]');
        await roundTrip(live, '电视直播', tv ? 'remote' : 'home', categoryTab('movie'));
        if (!tv) {
          const collections = p.locator('.home-collections');
          await roundTrip(collections.getByRole('button', { name: '播放 晴天笔记', exact: true }), '晴天笔记', 'button');
          await roundTrip(collections.getByRole('button', { name: '继续观看 海风来信', exact: true }), '海风来信', 'browser');
          await p.setViewportSize({ width: 390, height: 844 });
          assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), '手机端首页分页不撑破视口');
        }
      }
      await verifyHomeDuplicateBatches(open);
      await verifyProgressiveMetadata();
    });
    console.log('PASS 首页分类分别记忆页码、快照101部拆成100+1、继续观看和收藏独立每页六部、详情按钮/浏览器后退/电视遥控返回定位，前台仅查快照');
  }

  async function verifyCategoryRecovery() {
    await withCloudFixture(async open => {
      const source = id => ({ id, name: id, api: 'https://api.example.com/' + id, enabled: true });
      app.store.setConfig({ ...app.store.config(), sources: [source('first')], showAdult: true, liveSources: [] });
      const { page: p } = await open({ hash: '#quark', clock: true });
      await p.locator('.quark-filter-tags').waitFor();
      const comic = fixture('动态漫样例', 'series', 'comic', '动态漫');
      comic.category = 'motion-comic'; comic.items.forEach(item => { item.category = comic.category; });
      const films = { movie, tv: { ...summary, items }, anime, variety, 'motion-comic': comic, adult };
      const reads = new Map();
      let recovering = true;
      await p.route('**/api/browse?*', route => {
        const query = new URL(route.request().url()).searchParams;
        const category = query.get('category'), count = (reads.get(category) || 0) + 1;
        if (recovering) {
          recovering = false;
          return route.fulfill({ json: { category, groups: [], allSourcesQuarantined: true, complete: false } });
        }
        reads.set(category, count);
        const groups = count === 1 ? [] : [count > 2 ? moviePage2 : films[category]];
        const failedSources = count === 1 && category !== 'anime' ? [{ source: 'first', error: '影视源暂不可用' }] : [];
        return route.fulfill({ json: { category, page: 1, groups, failedSources, complete: true, hasMore: false,
          allSourcesQuarantined: count === 1 && category === 'movie' } });
      });
      const tab = name => p.locator('.category-tabs').getByRole('button', { name, exact: true });
      const listing = p.locator('#browse-results');
      const card = film => listing.getByRole('button', { name: '播放 ' + film.title, exact: true });
      await p.locator('nav a[href="#home"]').click();
      await listing.locator('.resource-progress').filter({ hasText: '正在重新检测' }).waitFor();
      await p.clock.fastForward(1000);
      await listing.getByText('所有影视源暂不可用', { exact: true }).waitFor();
      assert.match(await listing.innerText(), /后台正在等待重试.*立即检测影视源/);
      assert.doesNotMatch(await listing.innerText(), /其他来源不受影响/);
      for (const [category, label] of Object.entries(homeCategories)) {
        if (category !== 'movie') await tab(label).click();
        await listing.locator('.empty-state').waitFor();
        await tab(label).click();
        await card(films[category]).waitFor();
        assert.equal(reads.get(category), 2, '空响应后立即重查 ' + label);
      }
      await tab('电影').click();
      await card(movie).waitFor();
      assert.equal(reads.get('movie'), 2, '非空分类仍复用成功缓存');
      const foreground = () => p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      app.store.setConfig({ ...app.store.config(), sources: [source('second')] });
      await foreground();
      await card(moviePage2).waitFor();
      assert.equal(reads.get('movie'), 3, '前台恢复时使用变更后的影视源');
      await p.locator('nav a[href="#live"]').click();
      await p.locator('.channel-list').getByText('没有可用频道。').waitFor();
      const live = { id: 'list', name: '直播列表', url: 'https://fixtures.example/list.m3u', enabled: true };
      app.store.setConfig({ ...app.store.config(), liveSources: [live] });
      await foreground();
      await p.getByRole('button', { name: '播放频道 测试电视一', exact: true }).click();
      await until(() => p.locator('video').evaluate(video => video.readyState >= 2).catch(() => false), '直播源重载后可播放');
      const activeVideo = await p.locator('video').elementHandle();
      app.store.setConfig({ ...app.store.config(), liveSources: [] });
      await foreground();
      await p.locator('.channel-list').getByText('没有可用频道。').waitFor();
      assert.ok(await activeVideo.evaluate(video => video.isConnected), '刷新直播列表不重建当前播放器');
      await p.route('**/api/search?*', route => route.fulfill({ json: { groups: [], allSourcesQuarantined: true,
        complete: true, failedSources: [{ source: 'second', error: '影视源暂不可用' }] } }));
      await p.evaluate(() => { location.hash = '#search?q=sample'; });
      await p.getByRole('heading', { name: '所有影视源暂不可用' }).waitFor();
      await p.getByRole('button', { name: '前往资源设置', exact: true }).click();
      await p.getByRole('button', { name: '立即检测影视源', exact: true }).waitFor();
      assert.equal(await p.locator('.settings-section[open]').filter({ hasText: '影视源维护' }).count(), 1);
    });
    console.log('PASS 首页六类空响应可直接重查，成功缓存复用，前台恢复更新点播和直播源且保留直播播放器');
  }

  async function verifyCatalogFilters() {
    await verifyCategoryRecovery();
    const wasEnabled = facetScenario; facetScenario = true;
    try {
      await withCloudFixture(async open => {
        app.store.setConfig({ ...app.store.config(), sources: ['first', 'second'].map(id => ({ id, name: id, api: 'https://api.example.com/' + id, enabled: true })) });
        const { page: p } = await open({ hash: '#home' });
        const year = homeFilter(p, '上映年份'), country = homeFilter(p, '制片国家/地区');
        await p.getByRole('button', { name: '播放 喜剧老片样例', exact: true }).waitFor();
        assert.ok(await filterTag(year, '全部年份').isVisible());
        assert.ok(await filterTag(country, '全部国家/地区').isVisible());
        for (const sort of ['最热', '最新', '高分好评', '年份']) assert.ok(await filterTag(homeFilter(p, '影片排序'), sort).isVisible());
        await nextBrowse(p).click();
        await p.getByRole('button', { name: '播放 喜剧新片样例', exact: true }).waitFor();
        await chooseHomeFilter(p, '制片国家/地区', '韩国');
        await until(() => p.locator('#browse-results .card-title').allTextContents().then(titles => titles.join() === '喜剧新片样例'), '新筛选第一页包含此前第二页发现的匹配影片');
        await nextBrowse(p).click();
        await until(() => catalogRequests.some(row => row.country === '韩国' && row.page === 2), '筛选后读取下一批');
        await browsePager(p).waitFor({ state: 'hidden' });
        assert.deepEqual(await p.locator('#browse-results .card-title').allTextContents(), ['喜剧新片样例'], '缓存和新页返回同一影片只显示一次');
        await chooseHomeFilter(p, '制片国家/地区', '美国'); await chooseHomeFilter(p, '上映年份', '2025');
        await chooseHomeFilter(p, '影片平台', '奈飞（Netflix）');
        await until(() => catalogRequests.at(-1)?.country === '美国' && catalogRequests.at(-1)?.platform === 'netflix' && catalogRequests.at(-1)?.year === '2025', '首页提交组合筛选');
        await nextBrowse(p).click();
        await p.getByRole('button', { name: '播放 喜剧新片样例', exact: true }).waitFor();
        assert.equal(catalogRequests.at(-1).page, 2); assert.equal(catalogRequests.at(-1).platform, 'netflix');
        await p.getByLabel('浏览影视源').selectOption('second');
        await until(() => catalogRequests.at(-1)?.source === 'second' && catalogRequests.at(-1)?.country === '美国' && catalogRequests.at(-1)?.platform === 'netflix' && catalogRequests.at(-1)?.page === 1, '换源保留组合筛选并重置分页');
        await p.reload(); await p.getByRole('button', { name: '播放 喜剧春日样例', exact: true }).waitFor();
        assert.equal(await filterTag(homeFilter(p, '影片平台'), '奈飞（Netflix）').getAttribute('aria-pressed'), 'true');
        assert.equal(await filterTag(country, '美国').getAttribute('aria-pressed'), 'true');
        assert.equal(await p.getByLabel('字幕语言', { exact: true }).count(), 0, '首页不显示夸克专用的字幕筛选');

        const quarkStart = quarkRequests.length;
        const quarkPages = () => quarkRequests.slice(quarkStart).filter(r => r.path === '/api/quark/library');
        await p.locator('nav a[href="#quark"]').click();
        const cloudYear = quarkFilter(p, '上映年份'), cloudCountry = quarkFilter(p, '制片国家/地区');
        const foreign = p.getByRole('button', { name: '查看 外语字幕样例', exact: true });
        await p.getByRole('button', { name: '查看 夸克下一页样例', exact: true }).waitFor();
        assert.ok(await foreign.isVisible(), '默认全部字幕状态均可浏览');
        assert.equal(await p.getByLabel('夸克影片平台').count(), 0, '夸克影院不再单独筛选平台');
        assert.equal(await p.getByText('字幕语言', { exact: true }).count(), 0, '夸克影院不再显示字幕筛选');
        const tags = p.locator('.quark-filter-tags');
        assert.equal(await tags.getByRole('group').count(), 4);
        assert.equal(await tags.locator('select').count(), 0);
        assert.deepEqual(await quarkFilter(p, '影片排序').getByRole('button').allTextContents(), ['最热', '最新', '高分好评']);
        assert.deepEqual(await quarkFilter(p, '影片类型').getByRole('button').allTextContents(), ['全部类型', ...quarkMovieGenres]);
        assert.deepEqual(await cloudCountry.getByRole('button').allTextContents(), ['全部国家/地区', ...quarkCountries]);
        assert.deepEqual(await cloudYear.getByRole('button').allTextContents(), ['全部年份', ...quarkYears.slice(0, 8), '更多年份']);
        await filterTag(cloudYear, '更多年份').click();
        assert.deepEqual(await cloudYear.getByRole('button').allTextContents(), ['全部年份', ...quarkYears, '收起年份']);
        await filterTag(cloudYear, '收起年份').click();
        assert.ok(await filterTag(cloudYear, quarkYears.at(-1)).isHidden());
        const legacyStart = quarkPages().length;
        const legacy = new URLSearchParams({ category: 'movie', country: '中国大陆', year: quarkYears.at(-1), subtitles: 'foreign' });
        await p.evaluate(query => { location.hash = `#quark?${query}`; }, legacy.toString());
        await until(() => filterTag(cloudCountry, '中国').getAttribute('aria-pressed').then(value => value === 'true'), '旧地区值显示为中国');
        assert.ok(await filterTag(cloudCountry, '中国大陆').isHidden());
        assert.equal(await filterTag(cloudYear, quarkYears.at(-1)).getAttribute('aria-pressed'), 'true', '折叠时仍显示当前选择的较早年份');
        assert.ok(quarkPages().slice(legacyStart).every(row => !Object.hasOwn(row.query, 'subtitles')), '旧地址的字幕筛选不会提交给目录');
        await filterTag(cloudYear, '全部年份').click();
        await filterTag(cloudCountry, '其他').click();
        await foreign.waitFor();
        assert.equal(await filterTag(cloudCountry, '其他').getAttribute('aria-pressed'), 'true');
        await filterTag(cloudCountry, '全部国家/地区').click();
        await p.getByRole('button', { name: '查看 夸克下一页样例', exact: true }).waitFor();
        await filterTag(cloudCountry, '日本').click();
        await p.getByRole('button', { name: '查看 夸克下一页样例', exact: true }).waitFor();
        const previousRequests = quarkRequests.length;
        await filterTag(cloudYear, '2026').click();
        const yearRequest = () => quarkRequests.slice(previousRequests).find(r => r.path === '/api/quark/library' && r.query.year === '2026');
        await until(yearRequest, '夸克组合筛选重置页码');
        const { query } = yearRequest();
        assert.deepEqual([query.country, query.platform, query.page, query.subtitles], ['日本', 'all', '1', undefined]);
        await p.setViewportSize({ width: 390, height: 844 });
        assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, '手机组合筛选不溢出');
        const { page: tv } = await open({ hash: '#quark', tv: true, viewport: { width: 1280, height: 720 } });
        await tv.getByRole('button', { name: '查看 夸克新片样例', exact: true }).waitFor();
        const tvCountry = quarkFilter(tv, '制片国家/地区'), china = filterTag(tvCountry, '中国');
        await tv.locator('.tv-filter-toggle').focus(); await tv.keyboard.press('Enter');
        for (let i = 0; i < 3; i++) await tv.keyboard.press('ArrowDown');
        assert.ok(await filterTag(tvCountry, '全部国家/地区').evaluate(el => el === document.activeElement));
        await tv.keyboard.press('ArrowRight');
        assert.ok(await china.evaluate(el => el === document.activeElement), '遥控右键可导航至中国标签');
        await tv.keyboard.press('Enter');
        await until(() => china.evaluate(el => el === document.activeElement && el.getAttribute('aria-pressed') === 'true'), '遥控确定地区后保留选择和焦点');
        await tv.keyboard.press('ArrowDown'); await tv.keyboard.press('Enter');
        assert.ok(await tv.locator('.tv-filter-panel').isHidden(), '查看影片收起筛选');
        await verifyCatalogFilterStates(p);
      });
    } finally { facetScenario = wasEnabled; }
    console.log('PASS 首页平台筛选、夸克国家地区及年份标签、遥控焦点和每页100部分页');
  }
  if (process.argv.includes('--tab-memory-only')) await verifyTabMemory();
  else if (process.argv.includes('--library-interactions-only')) await verifyLibraryInteractions();
  else if (process.argv.includes('--live-directory-only')) await verifyLiveDirectory();
  else if (process.argv.includes('--iptv-only')) await verifyManagedIptv();
  else if (process.argv.includes('--tv-lounge-only')) await verifyTvLounge();
  else if (process.argv.includes('--live-remote-only')) await verifyLiveRemote();
  else if (process.argv.includes('--home-pagination-only')) await verifyHomePagination();
  else if (process.argv.includes('--category-recovery-only')) await verifyCategoryRecovery();
  else if (process.argv.includes('--catalog-filters-only')) await verifyCatalogFilters();
  else if (process.argv.includes('--quark-library-only')) { await verifyQuarkPublicSearch(); await verifyQuarkCatalogStatus(); await verifyQuarkReturnState(); await verifyQuarkChronology(); await verifyQuarkIndexWait(); await verifyQuarkScopeExpansion(); await verifyQuarkMotionComics(); }
  else if (process.argv.includes('--quark-only')) { for (const verify of [verifyQuarkAutomaticTransfer, verifyQuarkPublicSearch, verifyQuarkMotionComics, verifyQuarkSearchRetry, verifyQuarkAutomaticWebFallback, verifyQuarkPendingSearch, verifyQuarkTelegramSearch, verifyQuarkChoices, verifyQuarkAutoplay, verifyQuarkFlow, verifyQuarkProgressReadiness, verifyQuarkPictureReadiness, verifyQuarkPlaybackRecovery, verifyQuarkStartupFailure, verifyQuarkSubtitles, verifyAutomaticQuarkSubtitles]) await verify(); }
  else if (process.argv.includes('--quark-qas-only')) await verifyQuarkTelegramSearch();
  else if (process.argv.includes('--quark-web-fallback-only')) await verifyQuarkAutomaticWebFallback();
  else if (process.argv.includes('--quark-auto-transfer-only')) await verifyQuarkAutomaticTransfer();
  else if (process.argv.includes('--quark-playback-only')) { for (const verify of [verifyQuarkFlow, verifyQuarkProgressReadiness, verifyQuarkPictureReadiness, verifyQuarkPlaybackRecovery, verifyQuarkStartupFailure]) await verify(); }
  else if (process.argv.includes('--quark-http-status-only')) await verifyQuarkPlaybackRecovery();
  else if (process.argv.includes('--quark-quality-only')) await verifyQuarkPlaybackQuality();
  else if (process.argv.includes('--quark-progress-only')) await verifyQuarkProgressReadiness();
  else if (process.argv.includes('--full-film-timeline-only')) await verifyFullFilmTimeline();
  else if (process.argv.includes('--compatibility-pause-only')) await verifyCompatibilityPauseRelease();
  else if (process.argv.includes('--compatibility-pause-cycles-only')) await verifyOrdinaryCompatibilityPauseCycles();
  else if (process.argv.includes('--ad-skipping-only')) { app.store.setConfig({ ...app.store.config(), sources: ['first', 'second'].map((id, index) => ({ id, name: ['第一源', '第二源'][index], api: `https://api.example.com/${id}`, enabled: true })) }); await verifyAdSkipping(); }
  else if (process.argv.includes('--fullscreen-controls-only')) await verifyNativeFullscreenControls();
  else if (process.argv.includes('--fullscreen-compatibility-only')) { await verifyInteractionResume({ fullscreenControlsOnly: true }); console.log('PASS 真实HLS全屏兼容控制条的鼠标进出、缓冲和字幕面板'); }
  else if (process.argv.includes('--interaction-resume-only')) await verifyInteractionResume();
  else if (process.argv.includes('--playback-controls-only')) { await verifyNativeFullscreenControls(); await verifyInteractionResume(); await verifyFullFilmTimeline(); await verifyCompatibilityPauseRelease(); await verifyQuarkPlaybackQuality(); }
  else if (process.argv.includes('--danmaku-rows-only')) await verifyAutomaticDanmaku();
  else if (process.argv.includes('--quark-search-only')) {
    app.store.setConfig({ ...app.store.config(), sources: ['first', 'second'].map((id, index) => ({ id, name: ['第一源', '第二源'][index], api: `https://api.example.com/${id}`, enabled: true })) });
    for (const verify of [verifyQuarkPublicSearch, verifyQuarkAutomaticWebFallback, verifyQuarkPendingSearch, verifyQuarkTelegramSearch, verifyQuarkAutoplay]) { app.store.remove('history', cloudFilm.key); await verify(); }
  }
  else if (process.argv.includes('--bitmap-subtitles-only')) await verifyBitmapSubtitleSelection();
  else if (process.argv.includes('--embedded-subtitles-only')) await verifyEmbeddedQuarkSubtitles();
  else if (process.argv.includes('--quark-startup-only')) { await verifyQuarkPlaybackRecovery(); await verifyQuarkPictureReadiness(); await verifyQuarkStartupFailure(); await verifyBitmapSubtitleSelection(); }
  else if (process.argv.includes('--quark-tail-only')) { for (const verify of [verifyQuarkStartupFailure, verifyQuarkSubtitles, verifyFullFilmTimeline, verifyCompatibilityPauseRelease, verifyNativeFullscreenControls, verifyQuarkCleanupFeedback, verifyAutomaticDanmaku]) await verify(); }
  else if (process.argv.includes('--quark-subtitles-only')) { await verifyQuarkSubtitles(); await verifyAutomaticQuarkSubtitles(); await verifyEmbeddedQuarkSubtitles(); }
  else if (process.argv.includes('--playback-fixes-only')) { for (const verify of [verifyQuarkAutomaticTransfer, verifyQuarkFlow, verifyQuarkProgressReadiness, verifyFullFilmTimeline, verifyCompatibilityPauseRelease, verifyQuarkSubtitles, verifyQuarkCleanupFeedback, verifyAutomaticDanmaku]) await verify(); }
  else if (process.argv.includes('--playback-settings-only')) { await verifyPlaybackSettings(); await verifyCompactSettings(); }
  else if (process.argv.includes('--tv-quark-only')) await verifyTvQuarkSelection();
  else if (process.argv.includes('--tv-only')) { await verifyTvRemote(); await verifyFullFilmTimeline(); await verifyCompatibilityPauseRelease(); }
  else {
  const { page } = await context({ width: 1440, height: 1000 });
  await page.locator('.notice').filter({ hasText: '还没有影视源' }).waitFor();
  assert.equal(vendorReads.length, 0, '首页不预加载HLS组件');
  assert.equal(apiReads.filter(item => item.contextId === 1 && item.path === '/api/config').length, 1, '登录启动不重复读取配置');
  assert.equal(apiReads.filter(item => item.contextId === 1 && item.path === '/api/state').length, 1, '登录启动不重复读取共享记录');
  assert.equal(await page.getByRole('button', { name: '三级', exact: true }).count(), 0, '默认隐藏三级分类');
  await page.screenshot({ path: join(output, 'desktop-home.png'), fullPage: true });
  console.log('PASS 桌面登录与初始空配置');
  const release = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.ok((await page.locator('.page-footer').textContent()).includes('VipVideo Web ' + release));
  assert.deepEqual(await page.locator('.client-downloads a').evaluateAll(links => links.map(a => a.href)), [
    'https://github.com/loren1997/vipvideo-web/releases/download/windows-latest/VipVideo-Windows.msi',
    'https://github.com/loren1997/vipvideo-web/releases/download/android-latest/VIPVideo-Web.apk',
  ]);

  await page.locator('nav a[href="#settings"]').click();
  await openSettingsSection(page, '导入资源配置');
  await page.locator('textarea[aria-label="配置 JSON"]').fill(JSON.stringify({ api_site: {
    first: { name: '第一源', api: 'https://api.example.com/first' }, second: { name: '第二源', api: 'https://api.example.com/second' },
    third: { name: '第三源', api: 'https://api.example.com/third' }, fourth: { name: '第四源', api: 'https://api.example.com/fourth' },
  } }));
  const jsonInput = page.locator('textarea[aria-label="配置 JSON"]');
  await jsonInput.fill('\uFEFF```json\n' + await jsonInput.inputValue() + '\n```');
  fixtureImportWarnings = true;
  await page.getByRole('button', { name: '校验并导入', exact: true }).click();
  await until(() => app.store.config().sources.length === 4, '配置导入');
  await page.locator('.import-warnings').getByText('不支持的蜘蛛源样例已跳过。', { exact: true }).waitFor();
  assert.match(await page.locator('.import-warnings').textContent(), /2 条/);
  assert.equal(await page.locator('.import-warnings img').count(), 0, '导入提示只显示纯文字');
  await page.getByRole('button', { name: '保存全部设置', exact: true }).click();
  await until(() => savedConfigBodies.length > 0, '保存导入后的配置');
  assert.equal(Object.hasOwn(savedConfigBodies.at(-1), 'importWarnings'), false, '导入提示不混入持久配置');
  console.log('PASS 导入警告数量/文本回显、textContent防注入、警告不写入配置');
  await page.getByRole('button', { name: '添加内置影视源', exact: true }).click();
  await until(() => page.locator('#toast').textContent().then(text => text.includes('内置影视源已添加')), '添加内置源反馈');
  assert.equal(await page.locator('.import-warnings').count(), 0, '无警告的新导入清除上次提示');
  assert.equal(app.store.config().sources.length, 4, '添加内置源应按标识合并，保留其它自定义源');
  await openSettingsSection(page, '影视源'); await page.getByLabel('影视源 1 地址', { exact: true }).fill('api.example.com/first?tag=1&amp;x=2');
  await page.getByRole('button', { name: '保存全部设置', exact: true }).click();
  await until(() => app.store.config().sources[0].api === 'https://api.example.com/first?tag=1&x=2', '服务端修复无协议地址及HTML参数转义');
  await until(() => page.getByLabel('影视源 1 地址', { exact: true }).inputValue().then(value => value === 'https://api.example.com/first?tag=1&x=2'), '修复地址回填设置表单');
  await page.getByLabel('影视源 1 地址', { exact: true }).fill('http://127.0.0.1:3000/api.php');
  const privateSave = page.waitForResponse(response => response.url() === base + '/api/config' && response.request().method() === 'PUT');
  await page.getByRole('button', { name: '保存全部设置', exact: true }).click();
  assert.ok([400, 403].includes((await privateSave).status()), '私网地址经实际后端拒绝');
  assert.equal(app.store.config().sources[0].api, 'https://api.example.com/first?tag=1&x=2');
  await page.getByLabel('影视源 1 地址', { exact: true }).fill('javascript:alert(1)');
  const unsafeSave = page.waitForResponse(response => response.url() === base + '/api/config' && response.request().method() === 'PUT');
  await page.getByRole('button', { name: '保存全部设置', exact: true }).click();
  assert.ok([400, 403].includes((await unsafeSave).status()), '不安全协议仍拒绝');
  await page.locator('#toast.error').waitFor({ state: 'visible' });
  assert.equal(app.store.config().sources[0].api, 'https://api.example.com/first?tag=1&x=2');
  await page.getByLabel('影视源 1 地址', { exact: true }).fill('https://api.example.com/first');
  await page.getByRole('button', { name: '保存全部设置', exact: true }).click();
  await until(() => app.store.config().sources[0].api === 'https://api.example.com/first', '恢复样例影视源地址');
  await page.locator('textarea[aria-label="配置 JSON"]').fill('{"api_site":');
  await page.getByRole('button', { name: '校验并导入', exact: true }).click();
  await until(() => page.locator('#toast').textContent().then(text => text.includes('导入失败')), '无效JSON仍拒绝');
  assert.equal(app.store.config().sources.length, 4, '无效格式不覆盖原配置');
  console.log('PASS 原始文本由实际后端修复BOM/代码块JSON与无协议/HTML参数地址，私网/不安全协议/坏JSON仍拒绝');
  await page.locator('nav a[href="#home"]').click();
  await page.getByRole('button', { name: '播放 海风来信', exact: true }).waitFor();
  assert.equal(await page.locator('#browse-results .media-card').count(), 2);
  assert.match(await page.locator('#browse-results').textContent(), /剧情片/);
  assert.match(await page.locator('#browse-results').textContent(), /正片/);
  await nextBrowse(page).click();
  await page.getByRole('button', { name: '播放 晴天笔记', exact: true }).waitFor();
  assert.deepEqual(await page.locator('#browse-results .card-title').allTextContents(), ['晴天笔记'], '下一页整体替换且不重复展示上一页的海风来信');
  assert.equal(await page.locator('#browse-results').getByRole('button', { name: '播放 详情重试', exact: true }).count(), 0);
  assert.equal(await page.getByLabel('浏览影视源', { exact: true }).locator('option[value="third"]').count(), 0, '尚无成功API结果的源不显示');
  assert.equal(await page.getByLabel('浏览影视源', { exact: true }).locator('option[value="fourth"]').count(), 0);
  await page.evaluate(() => { location.hash = '#home?category=movie&source=third'; });
  await page.getByRole('heading', { name: '本页暂无匹配影片', exact: true }).waitFor();
  await nextBrowse(page).click();
  await page.getByRole('heading', { name: '这个分类暂时没有影片', exact: true }).waitFor();
  await page.evaluate(() => { location.hash = '#home?category=movie&source=fourth'; });
  await page.getByRole('heading', { name: '分类内容暂时不可用', exact: true }).waitFor();
  assert.equal(await page.getByLabel('浏览影视源', { exact: true }).inputValue(), 'fourth', '当前故障源仍可切回全部');
  await page.getByLabel('浏览影视源', { exact: true }).selectOption('second');
  await until(() => catalogRequests.some(row => row.kind === 'browse' && row.source === 'second'), '手动选择浏览源');
  await page.getByRole('button', { name: '播放 海风来信', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1).catch(() => false), '卡片自动选择直连播放');
  assert.equal(await page.locator('iframe').count(), 0, '有MP4线路时优先直连而非原始网页');
  await page.locator('nav a[href="#home"]').click();
  const restoredSource = page.getByLabel('浏览影视源', { exact: true });
  assert.equal(await restoredSource.inputValue(), 'second', '侧边首页返回时保留选择的影视源');
  await restoredSource.selectOption('');
  await page.waitForURL(/#home\?category=movie$/);
  await page.getByRole('button', { name: '动漫', exact: true }).click();
  await page.getByRole('button', { name: '播放 动画旅人', exact: true }).waitFor();
  assert.equal(await page.locator('#browse-results .media-card').count(), 1);
  assert.match(await page.locator('#browse-results .failure-list').textContent(), /固定测试超时/);
  await page.getByRole('button', { name: '电视剧', exact: true }).click();
  await page.getByRole('button', { name: '播放 星海旅途', exact: true }).waitFor();
  await page.screenshot({ path: join(output, 'desktop-categories.png'), fullPage: true });
  await page.getByRole('button', { name: '播放 星海旅途', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1).catch(() => false), '电视剧分类自动播放');
  console.log('PASS 分类海报、元数据、分页去重、选择来源、点击自动优先直连');

  await page.locator('nav a[href="#search"]').click();
  await page.locator('input[aria-label="影片名称"]').fill('星海');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await page.getByRole('button', { name: '播放 星海旅途', exact: true }).click();
  await page.locator('.detail-summary h2').waitFor();
  await page.getByRole('button', { name: '☆ 收藏', exact: true }).click();
  await until(() => app.store.list('favorites').length === 1, '收藏保存');
  console.log('PASS 源导入、聚合搜索、详情与收藏');

  await page.locator('video').waitFor();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1), '原生媒体解码');
  await page.locator('video').evaluate(video => { video.muted = true; video.currentTime = 8; video.pause(); });
  await until(() => app.store.list('history')[0]?.position >= 7.5, '暂停进度同步');
  await page.locator('select[aria-label="播放速度"]').selectOption('1.5');
  assert.equal(await page.locator('video').evaluate(video => video.playbackRate), 1.5);
  await page.getByRole('button', { name: '下一集 →', exact: true }).click();
  await until(() => app.store.list('history')[0]?.episode === 1, '下一集');
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1), '第二集解码');
  await page.locator('video').evaluate(video => { video.currentTime = 12; video.pause(); });
  await until(() => app.store.list('history')[0]?.position >= 11.5, '第二集进度');
  await page.locator('#source-row').getByRole('button', { name: '第二源', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentTime >= 11), '换源保留进度');
  await until(() => app.store.list('history')[0]?.position >= 20, '每十秒自动保存', 13000);
  await page.locator('video').evaluate(video => video.pause());
  await until(() => app.store.list('history')[0]?.source === 'second', '换源记录');
  await page.screenshot({ path: join(output, 'desktop-player.png'), fullPage: true });
  console.log('PASS 选集、播放事件、倍速、下一集、换源续播');

  const mobile = await context({ width: 390, height: 844 });
  await mobile.page.locator('nav a[href="#favorites"]').click();
  await mobile.page.getByRole('button', { name: '播放 星海旅途', exact: true }).waitFor();
  await mobile.page.locator('nav a[href="#home"]').click();
  await mobile.page.locator('#browse-results').getByRole('button', { name: '播放 海风来信', exact: true }).waitFor();
  const overflow = await mobile.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `手机页面横向溢出 ${overflow}px`);
  await mobile.page.screenshot({ path: join(output, 'mobile-home.png'), fullPage: true });
  await mobile.page.getByRole('button', { name: '继续观看 星海旅途', exact: true }).click();
  await until(() => mobile.page.locator('video').evaluate(video => video.readyState >= 1 && video.currentTime >= 11).catch(() => false), '另一设备自动续播');
  await mobile.page.locator('video').evaluate(video => video.pause());
  await mobile.page.locator('nav a[href="#history"]').click();
  await until(() => mobile.page.locator('#content').getByRole('button', { name: /清空/ }).count(), '观看记录页');
  console.log('PASS 手机布局、跨会话收藏和进度同步');

  await page.request.post(base + '/api/history', { data: { ...broken.items[0], line: 1, episode: 0, position: 9, duration: 30, url: 'https://fixtures.example/fail-broken-first-1.m3u8?token=fixture', mode: 'direct' } });
  await page.locator('nav a[href="#home"]').click();
  await page.getByRole('button', { name: '返回首页列表', exact: true }).click();
  await page.getByRole('button', { name: '电视剧', exact: true }).click();
  const fallbackNetworkStart = network.length;
  await page.locator('#browse-results').getByRole('button', { name: '播放 故障换源', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentTime >= 8.5 && video.currentSrc.includes('broken-second-1')).catch(() => false), 'HLS失败经代理再换源续播', 20000);
  await page.locator('video').evaluate(video => video.pause());
  await until(() => app.store.list('history').find(row => row.key === broken.key)?.source === 'second', '自动换源保存');
  const recovered = app.store.list('history').find(row => row.key === broken.key);
  assert.equal(recovered.episode, 1, '换源优先按剧集名匹配，不能错误复用序号');
  assert.ok(recovered.position >= 8.5, '自动换源应保留进度');
  const fallbackNetwork = network.slice(fallbackNetworkStart);
  const proxyIndex = fallbackNetwork.findIndex(url => url.includes('/api/media?'));
  const recoveredIndex = fallbackNetwork.findIndex(url => url.includes('broken-second-1.mp4'));
  assert.ok(proxyIndex >= 0 && recoveredIndex > proxyIndex, '失败直链必须先经已有签名代理再换源');
  assert.equal(fallbackNetwork.filter(url => url.includes('/api/media?')).length, 1, '代理自动尝试一次');
  console.log('PASS HLS故障→签名代理→其他源，按集名换序并保留进度');

  await page.locator('nav a[href="#home"]').click();
  await page.getByRole('button', { name: '电影', exact: true }).click();
  await page.locator('#browse-results').getByRole('button', { name: '播放 详情重试', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('bad-detail-second')).catch(() => false), '详情失败自动尝试其他源');
  await page.locator('video').evaluate(video => video.pause());
  await page.locator('nav a[href="#home"]').click();
  await page.getByRole('button', { name: '电视剧', exact: true }).click();
  holdDoomedProbe = holdDoomedMedia = true;
  try {
    await page.locator('#browse-results').getByRole('button', { name: '播放 有限重试', exact: true }).click();
    await until(() => releaseDoomedProbes.length > 0 && typeof releaseDoomedMedia === 'function', '第四源验证在途，首源媒体暂缓失败');
    assert.equal(await page.locator('#source-row').getByRole('button', { name: '第四源', exact: true }).count(), 0, '未验证来源不提前显示');
    holdDoomedMedia = false; releaseDoomedMedia(); releaseDoomedMedia = null;
    await until(() => page.locator('.player-note').textContent().then(text => text.includes('自动尝试已结束')).catch(() => false), '失败源有限自动重试', 20000);
    const attempted = new Set(playerRequests.filter(url => new URL(url).searchParams.get('id') === 'doomed').map(url => new URL(url).searchParams.get('source')));
    assert.deepEqual([...attempted], ['first', 'second', 'third'], '每轮自动最多三个源，每个源一次');
    assert.ok(transcodeStarts.some(request => request.id === 'doomed'), '兼容请求已创建新播放代次并失败');
    holdDoomedProbe = false; for (const release of releaseDoomedProbes.splice(0)) release();
    await page.locator('#source-row').getByRole('button', { name: '第四源', exact: true }).waitFor();
    console.log('PASS 详情接口失败换源、最多三个源自动尝试、兼容失败换代后迟到验证仍保留手动来源');
  } catch (error) {
    console.error('第四源验证诊断', JSON.stringify({ sourceRow: await page.locator('#source-row').evaluate(element => element.outerHTML).catch(cause => cause.message), note: await page.locator('.player-note').textContent().catch(cause => cause.message), probes: playabilityRequests.filter(request => request.id === 'doomed'), reports: playabilityReports.filter(request => request.id === 'doomed'), probeActive, probeMax, transcodes: transcodeStarts.filter(request => request.id === 'doomed') }));
    throw error;
  } finally { holdDoomedProbe = holdDoomedMedia = false; releaseDoomedMedia?.(); releaseDoomedMedia = null; for (const release of releaseDoomedProbes.splice(0)) release(); }

  await page.locator('nav a[href="#home"]').click();
  await page.getByRole('button', { name: '电视剧', exact: true }).click();
  holdVerifiedProbe = true;
  await page.locator('#browse-results').getByRole('button', { name: '播放 可播放验证样例', exact: true }).click();
  await until(() => releaseVerifiedProbes.length > 0, '固定片段探测进行中');
  assert.equal(await page.locator('#source-row').getByRole('button', { name: '第一源', exact: true }).count(), 0, '待探测来源先隐藏');
  assert.equal(await page.locator('#episodes .line-tabs button').count(), 0, '待探测线路先隐藏');
  assert.equal(await page.locator('video').count(), 0, '片段验证通过前不挂载播放器');
  await page.locator('nav a[href="#home"]').click();
  holdVerifiedProbe = false; for (const release of releaseVerifiedProbes.splice(0)) release();
  await page.waitForTimeout(200);
  assert.equal(await page.locator('video').count(), 0, '离开后旧探测不能接管首页');
  await page.getByRole('button', { name: '电视剧', exact: true }).click();
  await page.locator('#browse-results').getByRole('button', { name: '播放 可播放验证样例', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('verified-first-alt-1')).catch(() => false), '先验证失败线路，再选择可用备用线路');
  await page.locator('#source-row').getByRole('button', { name: '第二源', exact: true }).waitFor();
  await page.getByText('正在验证可播放来源…', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#source-row').getByRole('button', { name: '第三源', exact: true }).count(), 0, '片段验证失败来源隐藏');
  assert.equal(await page.locator('#episodes .line-tabs').getByRole('button', { name: '原始网页', exact: true }).count(), 0);
  assert.equal(await page.locator('#episodes .line-tabs').getByRole('button', { name: '直连', exact: true }).count(), 0, '当前剧集验证失败线路隐藏');
  assert.equal(await page.locator('#episodes .line-tabs').getByRole('button', { name: '备用', exact: true }).count(), 1);
  await until(() => playabilityReports.some(item => item.id === 'verified' && item.source === 'first' && item.line === 2 && item.status === 'ok'), '实际解码报告覆盖片段验证状态');
  assert.ok(probeMax <= 2, '浏览器并行验证最多两个请求');
  assert.ok(playabilityRequests.filter(item => item.id === 'verified').every(item => item.episode === 0), '不逐集批量探测');
  await page.locator('#source-row').getByRole('button', { name: '第二源', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('verified-second')).catch(() => false), '已验证来源可以手动换源');
  await page.locator('video').evaluate(video => video.pause());
  console.log('PASS 待验证/失败源线路隐藏、备用线路预检、片段通过前不播放、两并发仅当前集、真实结果上报与旧探测取消');

  await page.locator('nav a[href="#home"]').click();
  await page.getByRole('button', { name: '电视剧', exact: true }).click();
  await page.locator('#browse-results').getByRole('button', { name: '播放 慢响应', exact: true }).click();
  await page.locator('nav a[href="#home"]').click();
  await page.locator('#browse-results').getByRole('button', { name: '播放 慢响应', exact: true }).waitFor();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('video').count(), 0, '旧详情请求不能接管新的首页');
  assert.equal(await page.locator('#page-title').textContent(), '首页');

  const policy = await context({ width: 390, height: 844 });
  await policy.page.locator('#browse-results').getByRole('button', { name: '播放 海风来信', exact: true }).waitFor();
  await policy.page.evaluate(() => { HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError')); });
  const policyRequestStart = playerRequests.length;
  await policy.page.locator('#browse-results').getByRole('button', { name: '播放 海风来信', exact: true }).click();
  await until(() => policy.page.locator('.player-note').textContent().then(text => text.includes('需要你点击播放器')).catch(() => false), '浏览器自动播放政策反馈');
  assert.equal(new Set(playerRequests.slice(policyRequestStart).filter(url => new URL(url).searchParams.get('id') === 'movie').map(url => new URL(url).searchParams.get('source'))).size, 1, '探测可读其它详情，但自动播放政策不能引起实际换源');
  assert.ok(await policy.page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, '手机播放器不能横向溢出');
  await policy.value.close();
  console.log('PASS 导航取消旧请求、自动播放被禁止时保留播放按钮、手机播放器布局');

  const priority = await context({ width: 1440, height: 1000 }, false);
  await priority.page.evaluate(() => {
    window.__hlsLoads = [];
    let constructor;
    Object.defineProperty(window, 'Hls', { configurable: true, get: () => constructor, set: RealHls => {
      window.__actualHlsSupported = RealHls.isSupported();
      constructor = class extends RealHls { loadSource(url) { window.__hlsLoads.push(url); super.loadSource(url); } };
    } });
    const nativeCanPlayType = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = function (type) { return type === 'application/vnd.apple.mpegurl' ? 'maybe' : nativeCanPlayType.call(this, type); };
  });
  assert.equal(vendorReads.filter(item => item.contextId === priority.contextId).length, 0, '普通页面不下载HLS组件');
  holdVendor = true;
  await priority.page.evaluate(() => { location.hash = '#detail?source=first&id=hls-priority'; });
  await until(() => releaseVendor, '首次HLS按需加载组件');
  await priority.page.locator('#episodes .episode-grid').getByRole('button', { name: '第2集', exact: true }).click();
  await until(() => playerRequests.some(url => new URL(url).searchParams.get('id') === 'hls-priority' && new URL(url).searchParams.get('episode') === '1'), '组件加载时第二个播放请求');
  holdVendor = false; releaseVendor(); releaseVendor = null;
  try { await until(() => priority.page.evaluate(() => window.__hlsLoads.some(url => url.includes('hls-priority-first-2.m3u8'))), 'MSE可用时优先Hls.js'); }
  catch (error) { console.error('LAZY_HLS_DEBUG', JSON.stringify({ page: await priority.page.evaluate(() => ({ hls: typeof window.Hls, loads: window.__hlsLoads, supported: window.__actualHlsSupported, note: document.querySelector('.player-note')?.textContent, scripts: [...document.scripts].map(script => script.src), src: document.querySelector('video')?.currentSrc })), requests: playerRequests.filter(url => new URL(url).searchParams.get('id') === 'hls-priority'), vendor: vendorReads, errors })); throw error; }
  assert.equal(await priority.page.evaluate(() => window.__hlsLoads.some(url => url.includes('hls-priority-first-1.m3u8'))), false, '旧播放请求不能在组件加载后接管');
  assert.equal(await priority.page.evaluate(() => window.__actualHlsSupported), true, '此回归需要真实MSE支持');
  assert.equal(vendorReads.filter(item => item.contextId === priority.contextId).length, 1, '首次HLS播放只下载一次组件');
  assert.equal(await priority.page.locator('video').evaluate(video => video.canPlayType('application/vnd.apple.mpegurl')), 'maybe');
  assert.ok(!(await priority.page.locator('video').getAttribute('src') || '').includes('.m3u8'), '不能把native maybe当作优先直连HLS的依据');
  await priority.value.close();
  console.log('PASS native HLS声明maybe时仍优先真实Hls.js分支（仅选择逻辑）');

  async function setAdultVisible(target, enabled) {
    await target.locator('nav a[href="#settings"]').click();
    await openSettingsSection(target, '分类显示');
    await target.getByLabel('显示“三级”分类', { exact: true }).setChecked(enabled);
    await target.getByRole('button', { name: '保存全部设置', exact: true }).click();
    await until(() => app.store.config().showAdult === enabled, '家庭三级显示设置保存');
  }
  await page.clock.install();
  await setAdultVisible(page, true);
  await page.locator('nav a[href="#search"]').click();
  await page.getByLabel('影片名称', { exact: true }).fill('分类边界样例');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  const mixedRequestStart = catalogRequests.length;
  await page.getByRole('button', { name: '播放 分类边界样例', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('category-adult-third')).catch(() => false), '混合搜索组按组分类选择三级来源');
  assert.deepEqual([...new Set(catalogRequests.slice(mixedRequestStart).filter(row => row.kind === 'detail').map(row => row.source))], ['third'], '混合组首个普通条目不能抢先打开');
  assert.equal(await page.locator('#source-row').getByRole('button', { name: '第一源', exact: true }).count(), 0, '三级影片不显示普通换源候选');
  await page.locator('video').evaluate(video => { video.currentTime = 4; video.pause(); });
  await until(() => app.store.list('history').some(row => row.key === categoryBoundary.key && row.category === 'adult'), '同key三级记录保存');
  await page.locator('nav a[href="#home"]').click();
  const boundaryRequestStart = catalogRequests.length;
  await page.locator('#browse-results').getByRole('button', { name: '播放 分类边界样例', exact: true }).click();
  await page.getByRole('heading', { name: '自动尝试已结束', exact: true }).waitFor();
  assert.equal(await page.locator('video').count(), 0, '候选标记普通但实际详情三级时拒绝播放');
  assert.deepEqual([...new Set(catalogRequests.slice(boundaryRequestStart).filter(row => row.kind === 'detail').map(row => row.source))], ['first', 'second'], '普通失败不尝试同key三级源，也不续播三级记录');
  assert.equal(await page.locator('#source-row').getByRole('button', { name: '第三源', exact: true }).count(), 0, '普通影片不显示三级手动换源按钮');
  await page.getByText('正在验证可播放来源…', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#source-row').getByRole('button', { name: '第二源', exact: true }).count(), 0, '实际详情跨分类来源不显示手动按钮');
  assert.equal(await page.locator('video').count(), 0, '跨分类详情保持停止播放');
  assert.ok(!catalogRequests.slice(boundaryRequestStart).some(row => row.kind === 'detail' && row.source === 'third'), '自动或手动均不得跨普通与三级分类');
  console.log('PASS 同key混合搜索组选同类来源、候选和实际详情隔离、续播与手动换源分类保护');
  await page.locator('nav a[href="#home"]').click();
  await page.getByRole('button', { name: '三级', exact: true }).waitFor();
  for (const category of ['电影', '电视剧', '动漫']) {
    await page.getByRole('button', { name: category, exact: true }).click();
    await until(() => page.getByRole('button', { name: category, exact: true }).getAttribute('aria-pressed').then(value => value === 'true'), '分类切换完成');
    await page.locator('#content[aria-busy="false"]').waitFor();
    assert.equal(await page.locator('#browse-results').getByRole('button', { name: '播放 限制级样例', exact: true }).count(), 0, '普通分类不能混入三级内容');
  }
  await page.getByRole('button', { name: '三级', exact: true }).click();
  await page.locator('#browse-results').getByRole('button', { name: '播放 限制级样例', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1).catch(() => false), '中性限制级fixture自动播放');
  await page.getByRole('button', { name: '☆ 收藏', exact: true }).click();
  await page.locator('video').evaluate(video => { video.currentTime = 5; video.pause(); });
  await until(() => app.store.list('history').some(row => row.key === adult.key && row.category === 'adult' && row.position >= 4.5), '分类随共享记录持久保存');
  await page.locator('video').evaluate(video => video.play());
  await setAdultVisible(mobile.page, false);
  await page.clock.fastForward(10000);
  await until(async () => await page.locator('#page-title').textContent() === '首页' && await page.locator('video').count() === 0, '原有10秒定时器同步另一设备关闭并停止三级播放');
  await page.locator('#content[aria-busy="false"]').waitFor();
  assert.equal(await page.getByRole('button', { name: '三级', exact: true }).count(), 0);
  await page.locator('nav a[href="#favorites"]').click();
  await page.locator('#content[aria-busy="false"]').waitFor();
  assert.equal(await page.getByRole('button', { name: '播放 限制级样例', exact: true }).count(), 0);
  await page.locator('nav a[href="#history"]').click();
  await page.locator('#content[aria-busy="false"]').waitFor();
  assert.equal(await page.getByRole('button', { name: '继续观看 限制级样例', exact: true }).count(), 0);
  assert.ok(app.store.list('favorites').some(row => row.key === adult.key), '隐藏分类保留收藏数据');
  await setAdultVisible(mobile.page, true);
  await page.locator('nav a[href="#favorites"]').click();
  await page.getByRole('button', { name: '播放 限制级样例', exact: true }).waitFor();
  await page.locator('nav a[href="#history"]').click();
  await page.getByRole('button', { name: '继续观看 限制级样例', exact: true }).waitFor();
  console.log('PASS 三级默认隐藏、开关全家庭同步、普通分类隔离、收藏历史隐藏后恢复');

  delayAdultDetail = true;
  await page.locator('nav a[href="#home"]').click();
  await page.getByRole('button', { name: '三级', exact: true }).click();
  await page.locator('#browse-results').getByRole('button', { name: '播放 限制级样例', exact: true }).click();
  await mobile.page.request.put(base + '/api/config', { data: { ...app.store.config(), showAdult: false } });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.locator('#browse-results').getByRole('button', { name: '播放 海风来信', exact: true }).waitFor();
  await page.waitForTimeout(900);
  assert.equal(await page.locator('video').count(), 0, '隐藏时旧详情请求不能重新接管播放器');
  assert.ok(!(await page.locator('#content').textContent()).includes('限制级样例'), '旧请求不能回填隐藏内容');
  delayAdultDetail = false;
  const forbidden = page.waitForResponse(response => response.url().includes('/api/detail?') && response.status() === 403);
  await page.evaluate(() => { location.hash = '#detail?source=first&id=adult'; });
  await forbidden;
  await until(() => page.url().includes('#home?category=movie'), '隐藏三级的详情403明确返回电影页');
  await page.request.delete(base + '/api/favorites?' + new URLSearchParams({ key: adult.key }));
  console.log('PASS 隐藏三级取消进行中的详情、清分类缓存、403显示设置同步');

  await page.locator('nav a[href="#home"]').click();
  await page.getByRole('button', { name: '综艺', exact: true }).click();
  await page.locator('#browse-results').getByRole('button', { name: '播放 周末栏目样例', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('variety-first')).catch(() => false), '综艺栏目点播');
  await page.getByRole('link', { name: '在豆瓣查找 ↗', exact: true }).waitFor();
  assert.match(await page.locator('.film-ratings').textContent(), /暂无豆瓣评分/);
  assert.equal(new URL(await page.getByRole('link', { name: '在豆瓣查找 ↗', exact: true }).getAttribute('href')).hostname, 'search.douban.com');
  await page.locator('nav a[href="#home"]').click();
  await page.getByRole('button', { name: '电影', exact: true }).click();
  assert.match(await page.locator('#browse-results .rating-badge').first().textContent(), /豆瓣 7.7/);
  holdMovieRatings = true;
  await page.locator('#browse-results').getByRole('button', { name: '播放 海风来信', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1).catch(() => false), '评分请求未完成时照常自动播放');
  await until(() => Boolean(releaseMovieRatings), '评分请求被固定样例挂起');
  assert.match(await page.locator('.film-ratings').textContent(), /正在读取评分/);
  holdMovieRatings = false; releaseMovieRatings(); releaseMovieRatings = null;
  const scoreLink = page.getByRole('link', { name: '豆瓣 7.7', exact: true }); await scoreLink.waitFor();
  assert.equal(new URL(await scoreLink.getAttribute('href')).hostname, 'movie.douban.com');
  assert.match(await page.locator('.rating-attribution').textContent(), /由影视源提供/);
  assert.equal(await page.getByLabel('TMDB Read Token', { exact: true }).count(), 0);
  console.log('PASS 综艺栏目点播、无凭证豆瓣评分和出处、评分不阻塞播放、缺评分官方搜索');

  await page.locator('nav a[href="#settings"]').click();
  await openSettingsSection(page, '影视源订阅');
  const subscriptions = page.locator('.settings-section').filter({ has: page.getByRole('heading', { name: '影视源订阅', exact: true }) });
  for (const [index, id, name] of [[1, 'main-subscription', '测试订阅'], [2, 'extra-subscription', '备用订阅']]) {
    await subscriptions.getByRole('button', { name: '＋ 添加', exact: true }).click();
    await page.getByLabel(`影视源订阅 ${index} 唯一标识`, { exact: true }).fill(id);
    await page.getByLabel(`影视源订阅 ${index} 显示名称`, { exact: true }).fill(name);
    await page.getByLabel(`影视源订阅 ${index} 地址`, { exact: true }).fill(`https://subscriptions.example/${id}.json`);
  }
  await subscriptions.locator('.config-row').nth(1).getByRole('button', { name: '↑ 上移', exact: true }).click();
  await subscriptions.locator('.config-row').nth(0).getByRole('checkbox').uncheck();
  const liveSources = page.locator('.settings-section').filter({ has: page.getByRole('heading', { name: '电视直播源', exact: true }) });
  await openSettingsSection(page, '电视直播源');
  await liveSources.getByRole('button', { name: '＋ 添加', exact: true }).click();
  await page.getByLabel('电视直播源 1 唯一标识', { exact: true }).fill('fixture-live');
  await page.getByLabel('电视直播源 1 显示名称', { exact: true }).fill('测试直播源');
  await page.getByLabel('电视直播源 1 地址', { exact: true }).fill('https://live.example/test.m3u');
  await page.getByRole('button', { name: '保存全部设置', exact: true }).click();
  await until(() => app.store.config().liveSources?.length === 1 && app.store.config().subscriptions?.length === 2, '直播源与订阅持久配置');
  assert.deepEqual(app.store.config().subscriptions.map(item => [item.id, item.enabled]), [['extra-subscription', false], ['main-subscription', true]]);
  assert.equal(app.store.config().showAdult, false, '新增配置不能覆盖共享显示偏好');
  await openSettingsSection(page, '影视源维护');
  const sourceStatus = page.locator('.settings-section').filter({ has: page.getByRole('heading', { name: '影视源维护', exact: true }) }).locator('.maintenance-status');
  await page.getByRole('button', { name: '立即检测影视源', exact: true }).click();
  await until(() => sourceStatus.textContent().then(text => text.includes('固定检测失败')), '检测结果持久展示');
  assert.equal(maintenance.probeCount, 1);
  await page.getByRole('button', { name: '立即更新订阅', exact: true }).click();
  await until(() => app.store.config().sources.some(item => item.id === 'subscription-imported'), '订阅按标识新增影视源');
  await until(() => page.getByLabel('影视源 5 显示名称', { exact: true }).inputValue().then(value => value === '订阅导入源').catch(() => false), '订阅更新后刷新可编辑配置');
  await sourceStatus.getByText(/最近订阅更新/).waitFor();
  assert.match(await sourceStatus.textContent(), /最近订阅更新/);
  await page.getByRole('button', { name: '发现新订阅', exact: true }).click();
  await until(() => app.store.config().subscriptions.some(item => item.id === 'discovered-fixture'), '公开订阅发现自动加入配置');
  await until(() => page.getByLabel('影视源订阅 3 显示名称', { exact: true }).inputValue().then(value => value === '新发现订阅样例').catch(() => false), '发现后刷新设置草稿');
  assert.equal(maintenance.discoverCount, 1);
  await sourceStatus.getByText(/新增 1 个订阅/).waitFor();
  assert.match(await sourceStatus.textContent(), /新增 1 个订阅/);
  const reads = maintenance.statusReads; await page.waitForTimeout(250); assert.equal(maintenance.statusReads, reads, '设置页不启用常驻状态轮询');
  console.log('PASS 订阅和直播源新增编辑排序停用、手动检测失败状态、订阅更新刷新配置');

  await page.locator('nav a[href="#home"]').click();
  await page.locator('nav a[href="#live"]').click();
  const beforeLiveHistory = app.store.list('history').length;
  const liveStart = liveRequests.length;
  await page.getByRole('button', { name: '播放频道 测试电视一', exact: true }).click();
  assert.match(await page.locator('.channel-card[data-channel="test-tv-unknown"] .channel-badge').innerText(), /待检测/, '未验证频道先显示检测状态');
  assert.equal(await page.locator('#live-lines').getByRole('button', { name: '故障线路', exact: true }).count(), 0, '失败直播线路隐藏');
  assert.equal(await page.locator('#live-lines').getByRole('button', { name: '未知测试线路', exact: true }).count(), 0, '未知直播线路隐藏');
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('live-second')).catch(() => false), '直播首选已检测可用线路');
  assert.equal(new URL(liveRequests.slice(liveStart).find(url => url.includes('/api/live/playback'))).searchParams.get('line'), '1', '可用线路优先且保持原数组索引');
  await until(() => liveReports.some(report => report.id === 'test-tv-one' && report.line === 1 && report.status === 'ok'), '实际媒体解码后报告成功');
  const reportStart = liveReports.length;
  channels[0].streams[0].status = 'ok';
  await page.getByRole('button', { name: '刷新频道', exact: true }).click();
  await until(async () => !(await page.getByRole('button', { name: '刷新频道', exact: true }).isDisabled()), '新一轮探测结束');
  await page.getByRole('button', { name: '播放频道 测试电视一', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('live-second')).catch(() => false), '手动故障直播线路经代理后自动备用');
  await until(() => liveReports.slice(reportStart).some(report => report.line === 0 && report.status === 'error'), '直连及代理均失败后报告');
  assert.equal(liveReports.slice(reportStart).filter(report => report.line === 0 && report.status === 'error').length, 1);
  assert.equal(await page.getByRole('button', { name: '下一集 →', exact: true }).count(), 0, '直播不展示点播下一集');
  await page.locator('#live-lines').getByRole('button', { name: '备用测试线路', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('live-third')).catch(() => false), '直播手动切换线路');
  await page.locator('video').evaluate(video => video.pause());
  liveFailures = [{ source: 'test-live', name: '测试直播', error: '临时不可用，使用最近可用列表', stale: true, cachedAt: Date.now() }];
  await page.getByRole('button', { name: '刷新频道', exact: true }).click();
  assert.ok(liveRequests.filter(url => new URL(url).pathname === '/api/live/probe').length >= 2, '手动刷新探测下一批线路');
  assert.ok(liveRequests.some(url => new URL(url).pathname === '/api/live' && new URL(url).searchParams.get('catalog') === '1'), '进入直播先快速读取频道目录');
  await page.getByText('临时不可用，使用最近可用列表', { exact: false }).waitFor();
  assert.equal(await page.getByRole('button', { name: '播放频道 测试电视一', exact: true }).count(), 1, '最近可用频道与刷新故障提示同时显示');
  liveFailures = [];
  assert.equal(app.store.list('history').length, beforeLiveHistory, '直播播放和暂停不写影片续播记录');
  assert.ok(!app.store.list('history').some(record => record.source === 'live'));
  await page.getByRole('button', { name: '播放频道 测试电视二', exact: true }).click();
  await page.locator('nav a[href="#home"]').click();
  await page.locator('#browse-results').getByRole('button', { name: '播放 海风来信', exact: true }).waitFor();
  await page.waitForTimeout(450); assert.equal(await page.locator('video').count(), 0, '直播旧播放请求不能接管首页');
  await mobile.page.locator('nav a[href="#home"]').click();
  await mobile.page.locator('nav a[href="#live"]').click();
  await mobile.page.getByRole('button', { name: '播放频道 测试电视一', exact: true }).waitFor();
  assert.ok(await mobile.page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, '手机直播布局不能溢出');
  await mobile.page.locator('nav a[href="#home"]').click();
  console.log('PASS 电视直播状态选线及解码/失败上报、代理备用与手动换线、无影片记录、导航取消和手机布局');

  await page.getByRole('button', { name: '电视剧', exact: true }).click();
  await page.locator('#browse-results').getByRole('button', { name: '播放 播放器样例', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1).catch(() => false), '播放器增强样例');
  await page.locator('video').evaluate(video => { video.currentTime = 3; video.pause(); });
  assert.equal(await page.getByLabel('跳过片头（秒）', { exact: true }).inputValue(), '0');
  assert.equal(await page.getByLabel('跳过片尾（秒）', { exact: true }).inputValue(), '0');
  await page.getByRole('button', { name: '快进 10 秒', exact: true }).click();
  assert.ok(Math.abs(await page.locator('video').evaluate(video => video.currentTime) - 13) < 0.5);
  await page.getByRole('button', { name: '快退 10 秒', exact: true }).click();
  assert.ok(Math.abs(await page.locator('video').evaluate(video => video.currentTime) - 3) < 0.5);
  await page.getByLabel('播放速度', { exact: true }).selectOption('3');
  assert.equal(await page.locator('video').evaluate(video => video.playbackRate), 3);
  const forward = page.getByRole('button', { name: '快进 10 秒', exact: true }); await forward.focus(); await forward.press('ArrowLeft');
  assert.equal(await page.locator('video').evaluate(video => video.currentTime), 0);
  await forward.press('ArrowRight'); assert.ok(Math.abs(await page.locator('video').evaluate(video => video.currentTime) - 10) < 0.5);
  await forward.press('ArrowDown'); assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), '播放速度');
  const intro = page.getByLabel('跳过片头（秒）', { exact: true }); await intro.fill('5'); await intro.focus(); await intro.press('ArrowRight');
  assert.ok(Math.abs(await page.locator('video').evaluate(video => video.currentTime) - 10) < 0.5, '输入框方向键不能被播放器拦截');
  await page.getByLabel('跳过片尾（秒）', { exact: true }).fill('6'); await page.getByLabel('自动下一集', { exact: true }).uncheck();
  await page.getByRole('button', { name: '保存播放偏好', exact: true }).click();
  await until(() => preferences.get(controlsFilm.key)?.introSeconds === 5 && preferences.get(controlsFilm.key)?.autoNext === false, '本影片偏好持久保存');
  await page.locator('video').evaluate(video => { video.currentTime = 3; video.pause(); });
  await page.locator('nav a[href="#home"]').click();
  await page.getByRole('button', { name: '继续观看 播放器样例', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentTime >= 2.9).catch(() => false), '片头偏好尊重已保存续播');
  await page.locator('video').evaluate(video => video.pause());
  assert.ok(await page.locator('video').evaluate(video => video.currentTime) < 5, '续播3秒不能被片头5秒覆盖');
  await page.locator('video').evaluate(video => { video.currentTime = 0; return video.play(); }); await page.waitForTimeout(200); await page.locator('video').evaluate(video => video.pause());
  assert.ok(await page.locator('video').evaluate(video => video.currentTime) < 3, '手动回到片头不能再次自动跳过');
  await page.getByRole('button', { name: '下一集 →', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentTime >= 4.9 && video.currentSrc.includes('controls-first-2')).catch(() => false), '新一集片头跳过一次');
  await page.locator('video').evaluate(video => video.pause());
  await page.locator('#episodes .episode-grid').getByRole('button', { name: '第1集', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('controls-first-1')).catch(() => false), '回第一集验证片尾开关');
  await page.locator('video').evaluate(video => { video.currentTime = 26; return video.play(); }); await page.waitForTimeout(200);
  assert.match(await page.locator('video').evaluate(video => video.currentSrc), /controls-first-1/, '自动下一集关闭时不跳片尾');
  await page.locator('video').evaluate(video => video.pause()); await page.getByLabel('自动下一集', { exact: true }).check();
  const autoNextStart = playerRequests.length;
  await page.locator('video').evaluate(async video => { video.currentTime = 26; await video.play(); video.dispatchEvent(new Event('timeupdate')); video.dispatchEvent(new Event('timeupdate')); });
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('controls-first-2')).catch(() => false), '片尾阈值自动进入下一集');
  assert.equal(playerRequests.slice(autoNextStart).filter(url => new URL(url).searchParams.get('id') === 'controls' && new URL(url).searchParams.get('episode') === '1').length, 1, '重复timeupdate不能重复下一集请求');
  await page.locator('video').evaluate(video => video.pause());
  console.log('PASS 快进快退、3倍速、遥控方向键与输入隔离、偏好保存、续播优先、片头一次和片尾next去重');

  await page.getByLabel('跳过片头（秒）', { exact: true }).fill('0'); await page.getByLabel('跳过片尾（秒）', { exact: true }).fill('0');
  await page.getByLabel('自动下一集', { exact: true }).uncheck(); await page.getByLabel('播放速度', { exact: true }).selectOption('1');
  await page.getByRole('button', { name: '保存播放偏好', exact: true }).click();
  await until(() => preferences.get(controlsFilm.key)?.introSeconds === 0 && preferences.get(controlsFilm.key)?.speed === 1, '弹幕样例偏好');
  await page.locator('#episodes .episode-grid').getByRole('button', { name: '第1集', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('controls-first-1')).catch(() => false), '本集家庭弹幕加载');
  await page.locator('video').evaluate(video => { video.currentTime = 1.9; return video.play(); });
  await until(() => page.locator('.danmaku-overlay').getByText('家庭样例', { exact: true }).count(), '按影片时间显示家庭弹幕');
  await page.locator('video').evaluate(video => video.pause());
  await page.locator('.danmaku-binding summary').click();
  await page.getByLabel('外部弹幕链接', { exact: true }).fill('https://comment.bilibili.com/123.xml');
  await page.getByLabel('弹幕时间偏移（秒）', { exact: true }).fill('-2');
  await page.getByRole('button', { name: '保存本集弹幕绑定', exact: true }).click();
  await until(() => bindings.get(episodeKey(controlsFilm.key, '第1集'))?.offset === -2, '本集官方外部弹幕绑定');
  await page.locator('video').evaluate(video => { video.currentTime = 4.1; return video.play(); });
  await until(() => page.locator('.danmaku-overlay').getByText('外部样例 <img src=x onerror=alert(1)>', { exact: true }).count(), '外部弹幕偏移及纯文字渲染');
  assert.equal(await page.locator('.danmaku-overlay img').count(), 0, '弹幕不能创建HTML');
  await page.getByLabel('家庭弹幕', { exact: true }).fill('<b>家庭文本</b>');
  await page.getByRole('button', { name: '发送弹幕', exact: true }).click();
  await until(() => (comments.get(episodeKey(controlsFilm.key, '第1集')) || []).some(comment => comment.text === '<b>家庭文本</b>' && comment.origin === 'family'), '家庭评论只写本服务');
  assert.equal(await page.locator('.danmaku-overlay b').count(), 0);
  await page.locator('video').evaluate(video => video.pause());
  await page.locator('#source-row').getByRole('button', { name: '第二源', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('controls-second-1')).catch(() => false), '换源重排仍选择同名第1集');
  assert.equal(await page.locator('#episodes .episode-grid button[aria-pressed="true"]').textContent(), '第1集');
  await page.locator('video').evaluate(video => video.pause());
  await page.locator('.danmaku-binding summary').click();
  await until(() => page.getByLabel('外部弹幕链接', { exact: true }).inputValue().then(value => value === 'https://comment.bilibili.com/123.xml'), '重排源按集名保留绑定');
  assert.equal(await page.getByLabel('弹幕时间偏移（秒）', { exact: true }).inputValue(), '-2');
  await page.locator('video').evaluate(video => { video.currentTime = 2.1; return video.play(); });
  await until(() => page.locator('.danmaku-overlay').getByText('家庭样例', { exact: true }).count(), '重排源按集名保留家庭弹幕');
  await page.locator('video').evaluate(video => video.pause());
  await page.locator('#source-row').getByRole('button', { name: '第一源', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('controls-first-1')).catch(() => false), '换回原源集名仍不变');
  await page.locator('.danmaku-binding summary').click();
  await page.locator('video').evaluate(video => { video.pause(); video.currentTime = 8.1; return video.play(); });
  await until(() => page.locator('.danmaku-comment').count().then(count => count > 0), '密集固定弹幕');
  assert.ok(await page.locator('.danmaku-comment').count() <= 12, '弹幕同屏最多12条');
  await page.locator('video').evaluate(video => { video.pause(); video.currentTime = 2.1; return video.play(); });
  await until(() => page.locator('.danmaku-overlay').getByText('家庭样例', { exact: true }).count(), 'seek后重置弹幕索引');
  await page.locator('video').evaluate(video => video.pause());
  const pausedReads = danmakuRequests.filter(request => request.method === 'GET' && request.key === episodeKey(controlsFilm.key, '第1集')).length;
  await page.clock.fastForward(20000); assert.equal(danmakuRequests.filter(request => request.method === 'GET' && request.key === episodeKey(controlsFilm.key, '第1集')).length, pausedReads, '暂停取消20秒同步');
  await page.locator('video').evaluate(video => video.play()); await page.clock.fastForward(20000);
  await until(() => danmakuRequests.filter(request => request.method === 'GET' && request.key === episodeKey(controlsFilm.key, '第1集')).length > pausedReads, '播放中20秒轻量同步');
  await page.getByLabel('显示弹幕', { exact: true }).uncheck(); assert.equal(await page.locator('.danmaku-comment').count(), 0, '关闭弹幕即清overlay');
  await page.getByLabel('显示弹幕', { exact: true }).check();
  await page.getByRole('button', { name: '清除本集弹幕绑定', exact: true }).click();
  await until(() => bindings.get(episodeKey(controlsFilm.key, '第1集'))?.url === '', '清除仅本集外部绑定');
  assert.ok((comments.get(episodeKey(controlsFilm.key, '第1集')) || []).some(comment => comment.origin === 'family'), '清外部绑定保留家庭评论');
  await page.locator('video').evaluate(video => video.pause());
  await page.evaluate(() => { window.scrollTo(0, 0); document.activeElement?.blur(); });
  await page.screenshot({ path: join(output, 'desktop-enhanced-player.png'), fullPage: true });
  await page.locator('nav a[href="#home"]').click();
  await page.locator('#browse-results').getByRole('button', { name: '播放 播放器样例', exact: true }).waitFor();
  const stoppedReads = danmakuRequests.length; await page.clock.fastForward(20000); assert.equal(danmakuRequests.length, stoppedReads, '离开播放器取消同步');
  await mobile.page.locator('nav a[href="#history"]').click();
  await mobile.page.locator('nav a[href="#home"]').click();
  await mobile.page.getByRole('button', { name: '继续观看 播放器样例', exact: true }).click();
  await until(() => mobile.page.locator('video').evaluate(video => video.readyState >= 1).catch(() => false), '手机读取共享偏好');
  assert.equal(await mobile.page.getByLabel('自动下一集', { exact: true }).isChecked(), false);
  assert.ok(await mobile.page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, '手机增强播放器不能溢出');
  await mobile.page.screenshot({ path: join(output, 'mobile-enhanced-player.png'), fullPage: true });
  await mobile.page.locator('nav a[href="#home"]').click();
  console.log('PASS 家庭/本集外部弹幕绑定与偏移、重排源集名一致、textContent防注入、同屏限流、seek索引、暂停停止同步、共享偏好和手机布局');

  const real = await context({ width: 1440, height: 1000 }, true, true);
  await real.page.getByRole('button', { name: '继续观看 播放器样例', exact: true }).click();
  await until(() => real.page.locator('video').evaluate(video => video.readyState >= 1).catch(() => false), '实际服务器播放器启动');
  await real.page.locator('video').evaluate(video => video.pause());
  await real.page.getByLabel('跳过片头（秒）', { exact: true }).fill('2');
  await real.page.getByLabel('跳过片尾（秒）', { exact: true }).fill('1');
  await real.page.getByLabel('自动下一集', { exact: true }).uncheck();
  await real.page.getByLabel('播放速度', { exact: true }).selectOption('1.25');
  const savedPreferences = real.page.waitForResponse(response => response.url().endsWith('/api/player/preferences') && response.request().method() === 'PUT');
  await real.page.getByRole('button', { name: '保存播放偏好', exact: true }).click();
  assert.equal((await savedPreferences).status(), 200);
  const actualPreferences = await real.page.request.get(`${base}/api/player/preferences?${new URLSearchParams({ key: controlsFilm.key })}`);
  assert.equal((await actualPreferences.json()).introSeconds, 2);
  assert.equal((await actualPreferences.json()).speed, 1.25);
  await real.page.getByLabel('家庭弹幕', { exact: true }).fill('真实路由家庭样例');
  const postedComment = real.page.waitForResponse(response => response.url().endsWith('/api/danmaku') && response.request().method() === 'POST');
  await real.page.getByRole('button', { name: '发送弹幕', exact: true }).click();
  assert.equal((await postedComment).status(), 200);
  const scope = { key: controlsFilm.key, episode: '第1集' };
  const actualComments = await real.page.request.get(`${base}/api/danmaku?${new URLSearchParams(scope)}`);
  assert.equal(actualComments.status(), 200);
  assert.ok((await actualComments.json()).comments.some(comment => comment.text === '真实路由家庭样例' && comment.origin === 'family'));
  await real.page.getByLabel('显示弹幕', { exact: true }).uncheck();
  const cidBinding = await real.page.request.put(`${base}/api/danmaku/binding`, { data: { ...scope, url: 'https://comment.bilibili.com/123.xml', offset: 1.5 } });
  assert.equal(cidBinding.status(), 200, '实际CID绑定只保存，不抓取外部XML');
  const actualBinding = await real.page.request.get(`${base}/api/danmaku/binding?${new URLSearchParams(scope)}`);
  assert.deepEqual(await actualBinding.json(), { url: 'https://comment.bilibili.com/123.xml', offset: 1.5 });
  assert.equal((await real.page.request.put(`${base}/api/danmaku/binding`, { data: { ...scope, url: '', offset: 0 } })).status(), 200);
  assert.equal((await real.page.request.post(`${base}/api/danmaku`, { data: { ...scope, episode: null, time: 1, text: '无效集数样例' } })).status(), 400);
  assert.equal((await real.page.request.get(`${base}/api/danmaku?${new URLSearchParams({ key: controlsFilm.key, episode: '0' })}`)).status(), 200, '保留旧数字集数兼容');
  await real.value.close();
  console.log('PASS 实际服务器路由保存偏好、家庭弹幕POST/GET、集名CID绑定保存清除与非法集数拒绝');

  transcodeMode = 'enabled';
  preferences.set(compatibilityFilm.key, { introSeconds: 60, outroSeconds: 10, autoNext: true, speed: 1, danmakuEnabled: true });
  comments.set(episodeKey(compatibilityFilm.key, '第1集'), [{ id: 'offset-comment', time: 62, text: '原片六十二秒样例', origin: 'family' }]);
  const compat = await context({ width: 1440, height: 1000 }); const cp = compat.page;
  // 此适配器仅将固定任务URL交给原生WAV媒体事件；真实HLS解码由独立Hls.js/FFmpeg验收覆盖。
  await cp.evaluate(() => {
    const realHls = window.Hls;
    window.Hls = class FixtureHls {
      static Events = realHls.Events;
      static isSupported() { return true; }
      loadSource(url) { this.url = url; }
      attachMedia(video) { video.src = this.url.replace(/(\/api\/transcode\/fixture-\d+\/index)\.m3u8$/, '$1.mp4'); }
      on(event, callback) { if (event === realHls.Events.MANIFEST_PARSED) queueMicrotask(() => callback(event)); }
      destroy() {}
    };
  });
  const searchCompat = async title => {
    // Clicking an already active tab on a detail screen starts the return itself.
    if (!await cp.locator('nav a[href="#search"].active').count()) await cp.locator('nav a[href="#search"]').click();
    await cp.locator('nav a[href="#search"].active').waitFor();
    await cp.locator('#content[aria-busy="false"]').waitFor();
    if (await cp.locator('.detail-summary').count()) await cp.getByRole('button', { name: '返回搜索结果', exact: true }).click();
    await cp.getByLabel('影片名称', { exact: true }).fill(title);
    await cp.getByRole('button', { name: '搜索', exact: true }).click(); await cp.getByRole('button', { name: `播放 ${title}`, exact: true }).click();
  };
  const decodedCompat = async () => !await cp.locator('.player-note').textContent().then(value => value.includes('正在准备兼容播放')).catch(() => true) && cp.locator('video').evaluate((video, id) => video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 && video.getVideoPlaybackQuality().totalVideoFrames > 0 && video.currentSrc.includes(`/api/transcode/${id}/`), `fixture-${transcodeStarts.length}`).catch(() => false);
  const compatStart = transcodeStarts.length;
  await searchCompat(compatibilityFilm.title);
  try { await until(decodedCompat, '直连/代理失败后自动兼容播放', 20000); }
  catch (error) { console.error('COMPAT_DEBUG', JSON.stringify({ starts: transcodeStarts.slice(compatStart), stops: transcodeStops, note: await cp.locator('.player-note').textContent(), video: await cp.locator('video').evaluate(video => ({ src: video.currentSrc, ready: video.readyState, error: video.error?.message, time: video.currentTime })).catch(() => null) })); throw error; }
  assert.equal(transcodeStarts.length, compatStart + 1, '自动转码仅一次');
  await assertVideoFrames(cp.locator('video'), '普通影片兼容播放');
  assert.equal(transcodeStarts.at(-1).position, 60, '首个兼容任务直接跳过片头');
  assert.equal(transcodeStarts.at(-1).speed, 1);
  assert.ok(playabilityReports.some(value => value.id === 'compatibility' && value.status === 'error'), '原流全部失败仍允许受限转码');
  const originalReports = playabilityReports.length;
  await cp.locator('video').evaluate(async video => { video.currentTime = 2; video.dispatchEvent(new Event('timeupdate')); });
  await cp.getByText('原片六十二秒样例', { exact: true }).waitFor();
  await cp.getByLabel('家庭弹幕', { exact: true }).fill('兼容原片时间'); await cp.getByRole('button', { name: '发送弹幕', exact: true }).click();
  await until(() => comments.get(episodeKey(compatibilityFilm.key, '第1集')).some(value => value.text === '兼容原片时间' && value.time >= 62 && value.time < 65), '兼容弹幕按原片绝对时间');
  assert.match(await cp.locator('.player-note').textContent(), /软件兼容播放/);
  await cp.locator('video').evaluate(video => video.pause());
  await until(() => app.store.list('history').some(value => value.key === compatibilityFilm.key && value.position >= 62 && value.duration === 1200), '兼容保存原片进度和总时长');
  assert.match(await cp.locator('.player-note').textContent(), /已暂停/);
  assert.match(await cp.locator('.player-clock').textContent(), /^\d{2}:\d{2} \/ 20:00$/);
  assert.equal(await cp.locator('video').evaluate(video => video.controls), false, '完整原片时间轴关闭原生短窗口控件');
  assert.equal(playabilityReports.length, originalReports, '转码成功不报告原始URL可播');
  await cp.screenshot({ path: join(output, 'desktop-compatible-player.png'), fullPage: true });
  await cp.setViewportSize({ width: 390, height: 844 });
  assert.ok(await cp.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, '手机兼容播放控件不能横向溢出');
  await cp.screenshot({ path: join(output, 'mobile-compatible-player.png'), fullPage: true });
  await cp.setViewportSize({ width: 1440, height: 1000 });
  await cp.getByRole('button', { name: '快进 10 秒', exact: true }).click(); await until(decodedCompat, '兼容快进重新启动');
  assert.ok(transcodeStarts.at(-1).position >= 72 && transcodeStarts.at(-1).position < 75, '快进使用offset+当前时间');
  await cp.locator('video').evaluate(video => video.pause());
  await cp.getByRole('button', { name: '快退 10 秒', exact: true }).click(); await until(decodedCompat, '兼容快退重新启动');
  assert.ok(transcodeStarts.at(-1).position >= 62 && transcodeStarts.at(-1).position < 66);
  await cp.locator('video').evaluate(video => video.pause());
  const beforePausedSpeed = transcodeStarts.length;
  await cp.getByLabel('播放速度', { exact: true }).selectOption('3');
  assert.equal(transcodeStarts.length, beforePausedSpeed, '暂停时改倍速等待明确播放');
  await cp.getByRole('button', { name: '播放', exact: true }).click();
  await until(() => transcodeStarts.at(-1).speed === 3 && decodedCompat(), '继续时按原片位置与最新倍速重启');
  assert.equal(transcodeStarts.at(-1).speed, 3); assert.equal(await cp.locator('video').evaluate(video => video.playbackRate), 3);
  await cp.getByLabel('原片进度', { exact: true }).fill('100'); await until(decodedCompat, '原片进度条重新定位');
  assert.equal(transcodeStarts.at(-1).position, 100);
  await cp.locator('video').evaluate(video => { video.currentTime = 4; video.pause(); });
  await until(() => app.store.list('history').some(value => value.key === compatibilityFilm.key && value.position >= 104 && value.position < 108), '原生控件relative seek不重复加offset');
  const stoppedJob = await cp.locator('video').evaluate(video => new URL(video.currentSrc).pathname.split('/')[3]);
  await cp.locator('nav a[href="#home"]').click(); await until(() => transcodeStops.some(value => value.id === stoppedJob), '离开兼容播放器停止任务');
  await cp.getByRole('button', { name: `继续观看 ${compatibilityFilm.title}`, exact: true }).click(); await until(decodedCompat, '兼容影片续播');
  assert.ok(transcodeStarts.at(-1).position >= 104, '续播不从片段4秒开始');
  console.log('PASS 兼容自动回退仅一次、原片offset进度/总时长/弹幕/原生seek/续播、片头和3倍速、原流状态隔离');

  await cp.locator('nav a[href="#home"]').click();
  transcodeAcceleration = 'vaapi'; transcodeDuration = null;
  await searchCompat(controlsFilm.title); await until(() => cp.locator('video').evaluate(video => video.readyState >= 2).catch(() => false), '正常影片手动兼容前');
  await cp.locator('video').evaluate(video => { video.currentTime = 8; video.pause(); });
  const manualReports = playabilityReports.length;
  await cp.getByRole('button', { name: '兼容播放', exact: true }).click(); await until(decodedCompat, '手动硬件兼容播放');
  assert.ok(transcodeStarts.at(-1).position >= 8 && transcodeStarts.at(-1).position < 10);
  assert.match(await cp.locator('.player-clock').textContent(), /总时长未知/);
  assert.match(await cp.locator('.playback-mode').textContent(), /硬件兼容播放/);
  assert.equal(await cp.getByLabel('原片进度', { exact: true }).isVisible(), false);
  await cp.getByLabel('自动下一集', { exact: true }).check(); await cp.getByLabel('跳过片尾（秒）', { exact: true }).fill('10');
  const unknownEpisode = transcodeStarts.at(-1).episode;
  await cp.locator('video').evaluate(async video => { video.currentTime = 25; await video.play(); video.dispatchEvent(new Event('timeupdate')); }); await cp.waitForTimeout(150); await cp.locator('video').evaluate(video => video.pause());
  assert.equal(transcodeStarts.at(-1).episode, unknownEpisode, '未知总时长不能把HLS窗口当片尾');
  await until(() => app.store.list('history').some(value => value.key === controlsFilm.key && value.duration === 0 && value.position >= 33), '未知原片时长保存0');
  assert.equal(playabilityReports.length, manualReports, '手动兼容不更新原流可播状态');
  await cp.locator('#source-row').getByRole('button', { name: '第二源', exact: true }).click();
  await until(() => cp.locator('video').evaluate(video => video.readyState >= 1 && video.currentSrc.includes('controls-second')).catch(() => false), '兼容后仍可按集名手动换源');
  assert.equal(await cp.locator('video').evaluate(video => video.controls), false, '兼容播放切回普通直放保留统一控件');
  assert.ok(app.store.list('history').some(value => value.key === controlsFilm.key && value.source === 'second'), '换源恢复正常线路记录');
  console.log('PASS 手动硬件兼容、未知时长不跳片尾/不误保存HLS窗口、按集名换源与任务清理');

  await cp.locator('video').evaluate(video => video.pause());
  transcodeMode = 'busy'; const busyCount = transcodeStarts.length;
  await cp.getByRole('button', { name: '兼容播放', exact: true }).click(); await cp.getByText('兼容播放未启动：兼容任务已被另一会话占用', { exact: true }).waitFor();
  await cp.waitForTimeout(150); assert.equal(transcodeStarts.length, busyCount + 1, '409不自动重复任务');
  transcodeMode = 'enabled'; holdTranscode = true; const pendingStart = transcodeStarts.length;
  const cancelledStart = cp.waitForEvent('requestfailed', { predicate: request => new URL(request.url()).pathname === '/api/transcode/start' });
  await cp.getByRole('button', { name: '兼容播放', exact: true }).click(); await until(() => transcodeStarts.length > pendingStart && releaseTranscode, '兼容启动请求在途');
  await cp.locator('nav a[href="#home"]').click(); holdTranscode = false; releaseTranscode(); releaseTranscode = null;
  assert.match((await cancelledStart).failure()?.errorText || '', /ABORTED/, '离开页面实际断开尚未返回任务id的兼容请求');
  // 断连后迟到任务的清理由 server.test.mjs 验证，前端已收不到该任务id。
  assert.equal(transcodeStarts.length, pendingStart + 1, '取消启动后不能自动创建另一个任务');
  assert.equal(await cp.locator('video').count(), 0, '旧转码请求不能接管首页');
  await searchCompat(movie.title); await until(() => cp.locator('video').evaluate(video => video.readyState >= 1).catch(() => false), 'pagehide兼容样例');
  await cp.getByRole('button', { name: '兼容播放', exact: true }).click(); await until(decodedCompat, 'pagehide前任务');
  const pagehideJob = `fixture-${transcodeStarts.length}`; await cp.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  await until(() => transcodeStops.some(value => value.id === pagehideJob), 'pagehide keepalive停止兼容任务');
  transcodeDuration = 1200;
  await searchCompat(movie.title); await until(() => cp.locator('video').evaluate(video => video.readyState >= 1).catch(() => false), '暂停恢复样例');
  await cp.getByRole('button', { name: '兼容播放', exact: true }).click(); await until(decodedCompat, '暂停恢复前任务');
  await verifyCompatibilityPauseCycles(cp, decodedCompat, () => cp.getByRole('button', { name: '播放', exact: true }).click());
  await cp.locator('video').evaluate(video => video.pause());
  await cp.request.delete(`${base}/api/history?${new URLSearchParams({ key: broken.key })}`);
  await cp.locator('nav a[href="#home"]').click(); await cp.getByRole('button', { name: '电视剧', exact: true }).click();
  playableResults.delete(JSON.stringify(['first', 'broken', 1, 0])); playableResults.delete(JSON.stringify(['first', 'broken', 2, 0]));
  holdCandidateSearch = true; const pendingFallbackRequests = playerRequests.length;
  await cp.getByRole('button', { name: `播放 ${broken.title}`, exact: true }).click();
  await until(async () => releaseCandidateSearch && (await cp.locator('.player-note').textContent()).includes('正在查找其他影视源'), '旧自动换源搜索等待中');
  await cp.getByRole('button', { name: '兼容播放', exact: true }).click(); await until(decodedCompat, '旧搜索等待时手动兼容');
  holdCandidateSearch = false; releaseCandidateSearch(); releaseCandidateSearch = null;
  await cp.waitForTimeout(250); assert.equal(await decodedCompat(), true, '旧自动换源响应不能接管兼容播放器');
  assert.equal(playerRequests.slice(pendingFallbackRequests).some(url => new URL(url).searchParams.get('source') === 'second'), false, '旧换源请求已失效');
  console.log('PASS 兼容占用409不循环、导航取消在途任务、pagehide停止、重复暂停静置不重启且每次明确恢复仅一个任务与旧响应隔离');

  await cp.locator('nav a[href="#home"]').click(); await cp.locator('nav a[href="#live"]').click();
  const beforeLiveDecode = liveReports.length;
  await cp.getByRole('button', { name: '播放频道 测试电视一', exact: true }).click();
  await until(async () => liveReports.length > beforeLiveDecode && await cp.locator('video').evaluate(video => video.readyState >= 2).catch(() => false), '直播手动兼容前');
  const liveRecordCount = app.store.list('history').length, liveReportCount = liveReports.length;
  await cp.getByRole('button', { name: '兼容播放', exact: true }).click(); await until(decodedCompat, '直播手动兼容播放');
  await assertVideoFrames(cp.locator('video'), '直播兼容播放');
  assert.deepEqual(transcodeStarts.at(-1), { liveId: 'test-tv-one', line: 1, position: 0, speed: 1 });
  assert.equal(await cp.getByLabel('播放速度', { exact: true }).isDisabled(), true);
  assert.equal(await cp.getByRole('button', { name: '快进 10 秒', exact: true }).isDisabled(), true);
  assert.equal(await cp.locator('.danmaku-form').count(), 0);
  assert.equal(liveReports.length, liveReportCount, '转码成功不更新直播原流可播状态');
  assert.equal(app.store.list('history').length, liveRecordCount, '兼容直播不写影视续播记录');
  channels[1].streams[0].url = 'https://fixtures.example/fail-live-two.m3u8'; channels[1].streams[0].type = 'hls'; channels[1].streams[0].status = 'ok';
  const liveFallbackCount = transcodeStarts.length;
  await cp.locator('.channel-button').filter({ hasText: '测试电视二' }).click(); await until(() => transcodeStarts.length === liveFallbackCount + 1 && decodedCompat(), '直播直连和代理均失败后兼容');
  assert.deepEqual(transcodeStarts.at(-1), { liveId: 'test-tv-two', line: 0, position: 0, speed: 1 });
  assert.ok(liveReports.some(value => value.id === 'test-tv-two' && value.status === 'error'));
  assert.equal(app.store.list('history').length, liveRecordCount);
  const logoutJob = `fixture-${transcodeStarts.length}`; await cp.locator('#logout').click(); await cp.locator('#login-view').waitFor({ state: 'visible' });
  await until(() => transcodeStops.some(value => value.id === logoutJob), '退出登录停止直播兼容任务');
  await compat.value.close(); transcodeDuration = 1200; transcodeAcceleration = 'software'; transcodeMode = 'disabled';
  console.log('PASS 直播手动/最后兼容回退、稳定线路编号与0起点1倍速、原流状态隔离、无影视进度/弹幕、退出停止');

  holdState = true;
  await page.evaluate(() => { location.hash = '#home?category=movie&source=first'; });
  await page.locator('#browse-results').getByRole('button', { name: '播放 海风来信', exact: true }).waitFor();
  await until(() => releaseStates.length > 0, '共享记录请求等待中');
  const movieReads = () => apiReads.filter(item => item.contextId === 1 && item.path === '/api/browse' && new URL(item.url).searchParams.get('category') === 'movie' && new URL(item.url).searchParams.get('source') === 'first').length;
  const browseBeforeReturn = movieReads();
  const firstPoster = page.locator('#browse-results img').first();
  assert.equal(await firstPoster.getAttribute('loading'), 'eager'); assert.equal(await firstPoster.getAttribute('decoding'), 'async');
  await page.locator('nav a[href="#favorites"]').click();
  await page.locator('nav a[href="#home"]').click();
  await page.evaluate(() => { location.hash = '#home?category=movie&source=first'; });
  await page.locator('#browse-results').getByRole('button', { name: '播放 海风来信', exact: true }).waitFor();
  assert.equal(movieReads(), browseBeforeReturn, '短时返回同一分类复用结果，不重复请求');
  holdState = false; for (const release of releaseStates.splice(0)) release();
  await page.locator('.home-collections').getByRole('button', { name: '播放 星海旅途', exact: true }).waitFor();
  assert.equal(vendorReads.filter(item => item.contextId === 1).length, 0, '原生MP4与普通页面无需HLS组件');
  console.log('PASS 首页分类不等待共享记录、登录无重复配置/记录请求、短时分类缓存与首屏异步海报优先、MP4零HLS下载');

  await page.clock.fastForward(31000); progressiveBrowse = { reads: 0, complete: false };
  await page.evaluate(() => { location.hash = '#home?category=anime'; });
  await page.locator('#browse-results').getByRole('button', { name: '播放 动画旅人', exact: true }).waitFor();
  await page.locator('.resource-progress').waitFor();
  await page.clock.fastForward(1000); await until(() => progressiveBrowse.reads >= 2, '分类共用任务继续渐进返回');
  const pendingBrowseReads = progressiveBrowse.reads;
  await page.locator('nav a[href="#home"]').click(); await page.locator('#browse-results').getByRole('button', { name: '播放 海风来信', exact: true }).waitFor(); await page.clock.fastForward(3000);
  assert.equal(progressiveBrowse.reads, pendingBrowseReads, '离开分类不继续轮询');
  progressiveBrowse.complete = true;
  await page.evaluate(() => { location.hash = '#home?category=anime'; });
  await page.getByRole('button', { name: '播放 动画后到样例', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '播放 动画旅人', exact: true }).count(), 1, '渐进分组合并不重复');
  assert.equal(await page.locator('.resource-progress').count(), 0);
  progressiveSearch = { reads: 0, complete: false };
  await page.locator('nav a[href="#search"]').click(); await page.getByLabel('影片名称', { exact: true }).fill('渐进'); await page.getByRole('button', { name: '搜索', exact: true }).click();
  await page.getByRole('button', { name: '播放 渐进先到样例', exact: true }).waitFor(); await page.locator('.resource-progress').waitFor();
  await page.getByRole('button', { name: '播放 渐进先到样例', exact: true }).click();
  await until(() => page.locator('video').evaluate(video => video.readyState >= 2 && video.currentSrc.includes('progressive-fast')).catch(() => false), '慢源完成前先到影片即可播放');
  const pendingSearchReads = progressiveSearch.reads; await page.locator('nav a[href="#home"]').click(); await page.clock.fastForward(3000);
  assert.equal(progressiveSearch.reads, pendingSearchReads, '进入播放器或离开搜索取消渐进轮询');
  progressiveSearch.complete = true;
  await page.evaluate(() => { location.hash = '#search?q=%E6%B8%90%E8%BF%9B'; });
  await page.getByRole('button', { name: '播放 渐进后到样例', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '播放 渐进先到样例', exact: true }).count(), 1);
  progressiveBrowse = null; progressiveSearch = null;
  console.log('PASS 分类/搜索先显示快源、pending提示、后续结果去重合并、慢源完成前可播放、离页停止渐进请求');

  facetScenario = true;
  const facetsContext = await context({ width: 1440, height: 1000 }, true, false, '#home?category=movie&genre=%E5%96%9C%E5%89%A7'); const fp = facetsContext.page;
  await fp.getByRole('button', { name: '播放 喜剧春日样例', exact: true }).waitFor();
  assert.equal(await filterTag(homeFilter(fp, '影片类型'), '喜剧').getAttribute('aria-pressed'), 'true');
  await chooseHomeFilter(fp, '影片排序', '最新');
  await fp.locator('.filter-note').waitFor();
  const facetTitles = () => fp.locator('#browse-results .card-title').allTextContents();
  await until(async () => (await facetTitles()).join('|') === '喜剧春日样例|喜剧老片样例|喜剧日期未知样例', '首批按真实上映日期排序，未知日期末尾');
  await nextBrowse(fp).click();
  await until(async () => (await facetTitles()).join('|') === '喜剧新片样例', '第二页只显示本页匹配影片');
  await chooseHomeFilter(fp, '上映年份', '2025');
  await until(async () => (await facetTitles()).join('|') === '喜剧春日样例', '更改年份重置分页');
  assert.equal(new URLSearchParams(new URL(fp.url()).hash.split('?')[1]).get('year'), '2025');
  for (const category of ['电视剧', '动漫']) {
    await fp.getByRole('button', { name: category, exact: true }).click();
    await fp.getByRole('button', { name: '播放 喜剧春日样例', exact: true }).waitFor();
    for (const [label, selected] of [['影片类型', '喜剧'], ['上映年份', '2025'], ['影片排序', '最新']]) {
      assert.equal(await filterTag(homeFilter(fp, label), selected).getAttribute('aria-pressed'), 'true', '跨分类保留' + label);
    }
  }
  await fp.getByLabel('浏览影视源', { exact: true }).selectOption('second');
  await until(() => fp.locator('#browse-results .card-meta').first().textContent().then(text => text.includes('1 个来源')), '换影视源保留筛选且缩至指定来源');
  assert.equal(catalogRequests.at(-1).page, 1); assert.equal(catalogRequests.at(-1).genre, '喜剧'); assert.equal(catalogRequests.at(-1).year, '2025'); assert.equal(catalogRequests.at(-1).sort, 'release');
  await chooseHomeFilter(fp, '上映年份', '全部年份'); await chooseHomeFilter(fp, '影片排序', '年份');
  await until(async () => (await facetTitles()).join('|') === '喜剧日期未知样例|喜剧春日样例|喜剧老片样例', '按年份降序且不依赖完整上映日期');
  for (const [genre, title] of [['惊悚', '惊悚旧片样例'], ['恐怖', '恐怖旧片样例']]) {
    await chooseHomeFilter(fp, '影片类型', genre);
    await until(async () => (await facetTitles()).join('|') === title, `${genre}类型筛选`);
    assert.ok(!await nextBrowse(fp).isVisible() || await nextBrowse(fp).isDisabled(), '没有更多影片时不能翻到下一页');
  }
  await chooseHomeFilter(fp, '影片类型', '喜剧'); await chooseHomeFilter(fp, '上映年份', '1960');
  await fp.getByRole('button', { name: '电影', exact: true }).click(); await fp.getByRole('button', { name: '播放 喜剧老片样例', exact: true }).waitFor();
  await fp.screenshot({ path: join(output, 'desktop-catalog-filters.png'), fullPage: true });
  await fp.setViewportSize({ width: 390, height: 844 }); assert.ok(await fp.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, '手机筛选布局无横向溢出'); await fp.screenshot({ path: join(output, 'mobile-catalog-filters.png'), fullPage: true });
  await fp.getByRole('button', { name: '播放 喜剧老片样例', exact: true }).click();
  await until(() => fp.locator('video').evaluate(video => video.readyState >= 2 && video.currentSrc.includes('facet-classic-second')).catch(() => false), '筛选卡片沿用单击自动播放');
  await fp.locator('video').evaluate(video => video.pause()); await until(() => app.store.list('history').some(row => row.key === facetClassic.key && row.year === '1960'), '筛选不改变影片key和续播记录');
  await facetsContext.value.close();
  console.log('PASS 类型喜剧/惊悚/恐怖与早期年份筛选、网址/分类/来源保留条件、分页重排与未知日期末尾、手机桌面和卡片自动播放');

  facetProgress = { reads: 0, complete: false };
  const progressiveFacets = await context({ width: 1440, height: 1000 }, true, false, '#home?category=movie&genre=%E5%96%9C%E5%89%A7&sort=release'); const pfp = progressiveFacets.page;
  await pfp.clock.install(); await pfp.getByRole('button', { name: '播放 喜剧春日样例', exact: true }).waitFor(); await pfp.locator('.resource-progress').waitFor();
  await homeFilter(pfp, '影片类型').evaluate(group => { window.__genreOptions = [...group.querySelectorAll('button')]; });
  facetProgress.complete = true; await pfp.clock.fastForward(1000); await pfp.getByRole('button', { name: '播放 喜剧新片样例', exact: true }).waitFor();
  assert.deepEqual(await pfp.locator('#browse-results .card-title').allTextContents(), ['喜剧新片样例', '喜剧春日样例', '喜剧日期未知样例'], '渐进后到的新片插入最前，重复组去重');
  assert.equal(await homeFilter(pfp, '影片类型').evaluate(group => window.__genreOptions.every((option, i) => option === group.querySelectorAll('button')[i])), true, '相同facets不重建正在使用的类型标签');
  await pfp.locator('.media-card').filter({ hasText: '喜剧日期未知样例' }).getByText('上映日期未知', { exact: true }).waitFor();
  assert.equal(await pfp.locator('.resource-progress').count(), 0);
  await progressiveFacets.value.close(); facetProgress = null; facetScenario = false;
  console.log('PASS 渐进类型结果按已加载真实日期重新排序、重复影片去重、未知日期如实显示和稳定筛选DOM');

  liveProgress = { reads: 0, probing: true };
  await page.locator('nav a[href="#home"]').click(); const liveProbeBeforeCards = apiReads.filter(item => item.contextId === 1 && item.path === '/api/live/probe').length;
  await page.locator('nav a[href="#live"]').click();
  const liveCard = page.getByRole('button', { name: '播放频道 测试电视一', exact: true }); await liveCard.waitFor();
  assert.equal(await liveCard.locator('.channel-cover').count(), 1, '频道封面可点击');
  await until(() => liveCard.locator('img').count().then(count => count === 0), '频道logo错误回退');
  await liveCard.locator('.channel-fallback').getByText('TV', { exact: true }).waitFor();
  await liveCard.locator('.channel-caption').getByText('测试电视一', { exact: true }).waitFor();
  assert.match(await page.locator('.channel-card[data-channel="test-tv-unknown"] .channel-badge').innerText(), /待检测/, '后台探测时保留待检测卡片');
  await page.locator('.resource-progress').filter({ hasText: '后台正在探测' }).waitFor();
  await page.getByLabel('频道分组', { exact: true }).selectOption('测试频道');
  await page.getByLabel('频道分组', { exact: true }).evaluate(element => { window.__liveGroupOptions = [...element.options]; });
  await liveCard.evaluate(element => { window.__liveCard = element; });
  await page.clock.fastForward(1000); await until(() => liveProgress.reads >= 2, '直播后台探测进度刷新');
  assert.equal(await liveCard.evaluate(element => element === window.__liveCard), true, '进度更新保留卡片DOM和图片');
  assert.equal(await page.getByLabel('频道分组', { exact: true }).evaluate(element => [...element.options].every((option, index) => option === window.__liveGroupOptions[index])), true, '轮询保留正在使用的分组选项节点');
  assert.equal(await page.getByLabel('频道分组', { exact: true }).inputValue(), '测试频道');
  assert.equal(apiReads.filter(item => item.contextId === 1 && item.path === '/api/live/probe').length, liveProbeBeforeCards, '进入直播无需等待整批探测');
  await liveCard.locator('.channel-cover').click(); await until(() => page.locator('video').evaluate(video => video.readyState >= 2 && video.currentSrc.includes('live-second')).catch(() => false), '海报点击直接自动播放');
  assert.equal(new URL(liveRequests.filter(url => url.includes('/api/live/playback')).at(-1)).searchParams.get('line'), '1');
  await page.locator('video').evaluate(video => video.pause()); await page.screenshot({ path: join(output, 'desktop-live-cards.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 }); assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1); await page.screenshot({ path: join(output, 'mobile-live-cards.png'), fullPage: true }); await page.setViewportSize({ width: 1440, height: 1000 });
  await page.evaluate(() => { window.__originalLivePlay = HTMLMediaElement.prototype.play; HTMLMediaElement.prototype.play = function() { return Promise.reject(new DOMException('fixed policy', 'NotAllowedError')); }; });
  const policyLiveStart = liveRequests.filter(url => url.includes('/api/live/playback')).length;
  await liveCard.locator('.channel-cover').click(); await until(() => page.locator('.player-note').textContent().then(text => text.includes('浏览器需要你点击')), '直播自动播放被拦截时给播放键提示');
  assert.equal(liveRequests.filter(url => url.includes('/api/live/playback')).length, policyLiveStart + 1, '浏览器政策不误换直播源');
  await page.evaluate(() => { HTMLMediaElement.prototype.play = window.__originalLivePlay; });
  liveProgress.probing = false; liveProgress.checkedStreams = 6; liveProgress.totalStreams = 6;
  channels[0].streams[3].status = 'error'; channels[2].streams[0].status = 'error';
  await page.clock.fastForward(1000); await until(() => page.locator('.resource-progress').count().then(count => count === 0), '直播渐进探测完成');
  const stoppedLiveReads = liveProgress.reads; await page.locator('nav a[href="#home"]').click(); await page.clock.fastForward(3000); assert.equal(liveProgress.reads, stoppedLiveReads, '离开直播停止进度轮询');
  const directLive = await context({ width: 1440, height: 1000 }, true, false, '#live');
  await directLive.page.getByRole('button', { name: '播放频道 测试电视一', exact: true }).waitFor();
  await until(() => directLive.page.locator('#login-form button').isEnabled(), '直播深链接启动巡检不挂住登录boot');
  await directLive.value.close();
  const lateChannel = { id: 'test-tv-late', name: '晚到电视样例', group: '测试频道', streams: [{ name: '晚到已验证线路', type: 'mp4', status: 'unknown', url: 'https://fixtures.example/live-late.mp4?token=fixture' }] };
  channels.push(lateChannel); liveProgress = { reads: 0, probing: false, checkedStreams: 6, totalStreams: 7 };
  await page.locator('nav a[href="#live"]').click();
  await page.locator('.resource-progress').filter({ hasText: '已检查 6/7' }).waitFor();
  const lateCard = page.locator('.channel-card[data-channel="test-tv-late"]');
  assert.match(await lateCard.locator('.channel-badge').innerText(), /待检测/, '批次间隙仍显示待检测频道');
  await lateCard.evaluate(element => { window.__lateLiveCard = element; });
  await liveCard.evaluate(element => { window.__gapCard = element; });
  await page.getByLabel('频道分组', { exact: true }).selectOption('测试频道'); await page.getByLabel('频道分组', { exact: true }).evaluate(element => { window.__gapGroupOptions = [...element.options]; });
  await liveCard.locator('.channel-cover').click(); await until(() => page.locator('video').evaluate(video => video.readyState >= 2 && video.currentSrc.includes('live-second')).catch(() => false), '批次间隙已验证频道仍可播放');
  await page.locator('video').evaluate(video => video.pause());
  lateChannel.streams[0].status = 'ok'; await page.clock.fastForward(1000);
  await lateCard.locator('.channel-badge').filter({ hasText: '可播放' }).waitFor();
  assert.equal(await lateCard.evaluate(element => element === window.__lateLiveCard), true, '待检测频道原位更新为可播放');
  assert.equal(await liveCard.evaluate(element => element === window.__gapCard), true, '频道状态变化时保留既有卡片和台标DOM');
  assert.equal(await page.getByLabel('频道分组', { exact: true }).evaluate(element => [...element.options].every((option, index) => option === window.__gapGroupOptions[index])), true, '同组晚来频道不重建分类菜单选项');
  assert.equal(await page.getByLabel('频道分组', { exact: true }).inputValue(), '测试频道');
  const ongoingSource = await page.locator('video').evaluate(video => video.currentSrc);
  channels[0].streams[1].status = 'error'; await page.clock.fastForward(1000);
  await until(() => page.locator('#live-lines button[data-line="1"]').count().then(count => count === 0), '后台失败移除原URL对应线路选项');
  assert.equal(await page.locator('video').evaluate(video => video.currentSrc), ongoingSource, '后台探测不停止正在播放的原流');
  assert.equal(await page.locator('#live-lines button[data-line="2"]').count(), 1, '其余同URL可用线路保留原数组编号');
  const reportsBeforeUrlChange = liveReports.length;
  channels[0].streams[1].url = 'https://fixtures.example/live-replaced.mp4?token=fixture'; channels[0].streams[1].status = 'ok';
  await page.clock.fastForward(1000); await until(() => liveProgress.reads >= 4, '后台URL变更列表同步');
  assert.equal(await page.locator('video').evaluate(video => video.currentSrc), ongoingSource, '新数组URL不能接管正在播放的原流');
  assert.equal(await page.locator('#live-lines button[data-line="1"]').count(), 0, '同编号不同URL不恢复旧线路按钮');
  await page.locator('video').evaluate(video => { Object.defineProperty(video, 'error', { value: { code: 4, message: '固定解码故障' }, configurable: true }); video.dispatchEvent(new Event('error')); delete video.error; });
  await until(() => page.locator('video').evaluate(video => video.readyState >= 2 && video.currentSrc.includes('live-third')).catch(() => false), '实际媒体失败仍使用原编号的可用备用');
  assert.equal(liveReports.slice(reportsBeforeUrlChange).some(report => report.id === 'test-tv-one' && report.line === 1 && report.status === 'error'), false, '原流错误不能报告新数组中另一个URL');
  await page.locator('video').evaluate(video => video.pause());
  liveProgress.checkedStreams = 7; await page.clock.fastForward(3000); await until(() => page.locator('.resource-progress').count().then(count => count === 0), '全部检查完成进入低频同步');
  const idleLiveReads = liveProgress.reads; await page.clock.fastForward(20000); assert.equal(liveProgress.reads, idleLiveReads, '完成状态不持续高频请求');
  await page.clock.fastForward(10000); await until(() => liveProgress.reads > idleLiveReads, '完成后30秒仍同步源新增或状态变化');
  const beforeIdleLeave = liveProgress.reads; await page.locator('nav a[href="#home"]').click(); await page.clock.fastForward(30000); assert.equal(liveProgress.reads, beforeIdleLeave, '离开直播取消30秒巡检');
  channels[0].streams[1].url = 'https://fixtures.example/live-second.mp4?token=fixture'; channels[0].streams[1].status = 'ok';
  channels.splice(channels.indexOf(lateChannel), 1);
  liveProgress = null;
  console.log('PASS 直播海报/批间gap晚来频道、仅ok选项、保持既有卡片与原流URL/编号、后台失败同步、1秒/3秒/30秒巡检、播放政策与离页取消');

  // 质量字段由后端清单/SPS测试证实；此处用固定视频样片验证UI和原线路索引，不声称真实HD解码。
  const qualityChannel = { id: 'quality-satellite', name: '卫视清晰度样例', category: '卫视', group: '上游原始分组', preferredLine: 3, streams: [
    { name: '名字HD但未核实', type: 'mp4', status: 'ok', url: 'https://fixtures.example/quality-nameHD.mp4' },
    { name: '已失败的高清线', type: 'hls', status: 'error', url: 'https://fixtures.example/quality-error.m3u8', quality: { width: 1920, height: 1080, source: 'manifest' } },
    { name: '清单验证线路', type: 'hls', status: 'ok', url: 'https://fixtures.example/quality-master720.m3u8', playbackUrl: 'https://fixtures.example/quality-selected720.m3u8?token=720', quality: { width: 1280, height: 720, bandwidth: 2000000, source: 'manifest' } },
    { name: '码流验证线路', type: 'hls', status: 'ok', url: 'https://fixtures.example/quality-master1080.m3u8', playbackUrl: 'https://fixtures.example/quality-selected1080.m3u8?token=1080', quality: { width: 1920, height: 1080, source: 'bitstream' } },
    { name: '未知超高清线', type: 'hls', status: 'unknown', url: 'https://fixtures.example/quality-unknown.m3u8', quality: { width: 3840, height: 2160, source: 'manifest' } },
  ] };
  const qualityLocal = { id: 'quality-local', name: '地方HD名称样例', category: '地方', group: '上游原始分组', streams: [{ name: '可用未知分辨率', type: 'mp4', status: 'ok', url: 'https://fixtures.example/quality-local.mp4' }] };
  const qualityCctv = { id: 'quality-cctv', name: 'CCTV5栏目样例', category: '体育', group: '体育', streams: [{ name: '央视可用线', type: 'mp4', status: 'ok', url: 'https://fixtures.example/quality-cctv.mp4' }] };
  channels.push(qualityChannel, qualityLocal, qualityCctv);
  const qualityContext = await context({ width: 1440, height: 1000 }, true, false, '#live?category=%E5%8D%AB%E8%A7%86'); const qp = qualityContext.page;
  await qp.evaluate(() => {
    window.__qualityHls = [];
    class QualityFixtureHls {
      static isSupported() { return true; }
      static Events = { ERROR: 'hlsError', MANIFEST_PARSED: 'hlsManifestParsed' };
      constructor(options) { this.options = options; this.handlers = new Map(); this.levels = [{ width: 640, height: 360 }, { width: 1280, height: 720 }, { width: 1920, height: 1080 }]; window.__qualityHls.push(this); }
      loadSource(url) { this.url = url; }
      attachMedia(video) {
        this.video = video;
        if (this.options.autoStartLoad !== false) this.startMedia();
        setTimeout(() => { if (!this.destroyed) this.handlers.get('hlsManifestParsed')?.('hlsManifestParsed', { levels: this.levels }); }, 0);
      }
      startMedia() { this.video.src = this.url.replace('.m3u8', '.mp4'); }
      startLoad() { this.startLoads = (this.startLoads || 0) + 1; this.startMedia(); }
      on(event, handler) { this.handlers.set(event, handler); }
      destroy() { this.destroyed = true; }
    }
    window.Hls = QualityFixtureHls;
  });
  const qualityCard = qp.getByRole('button', { name: '播放频道 卫视清晰度样例', exact: true }); await qualityCard.waitFor();
  assert.equal(await qualityCard.locator('.channel-badge').textContent(), '码流1080p');
  assert.equal(await qp.getByRole('button', { name: '播放频道 地方HD名称样例', exact: true }).count(), 0, '卫视入口使用规范category，非原group或HD名称');
  await qualityCard.locator('.channel-cover').click();
  await until(() => qp.locator('video').evaluate(video => video.readyState >= 2 && video.currentSrc.includes('quality-selected1080')).catch(() => false), '频道自动选择preferredLine的真实派生播放URL');
  assert.equal(new URL(liveRequests.filter(url => url.includes('/api/live/playback') && url.includes('quality-satellite')).at(-1)).searchParams.get('line'), '3', '保留最高质量线路原始编号');
  assert.equal(await qp.locator('#live-lines button[data-line="1"]').count(), 0); assert.equal(await qp.locator('#live-lines button[data-line="4"]').count(), 0, 'failed/unknown即使分辨率更高仍隐藏');
  assert.equal(await qp.locator('#live-lines button[data-line="0"] .line-status').textContent(), '可用', '名称HD不生成分辨率标记');
  assert.equal(await qp.evaluate(() => window.__qualityHls[0].startLevel), undefined, '码流质量在没有明确AVC证据时不猜master层');
  const qualityReportsStart = liveReports.length;
  await qp.locator('video').evaluate(video => { Object.defineProperty(video, 'error', { value: { code: 4, message: '固定解码故障' }, configurable: true }); video.dispatchEvent(new Event('error')); delete video.error; });
  await until(() => qp.locator('video').evaluate(video => video.readyState >= 2 && video.currentSrc.includes('quality-selected720')).catch(() => false), '高清故障及代理失败后选择下一条已知最高质量');
  assert.equal(new URL(liveRequests.filter(url => url.includes('/api/live/playback') && url.includes('quality-satellite')).at(-1)).searchParams.get('line'), '2');
  await until(() => liveReports.slice(qualityReportsStart).some(report => report.id === qualityChannel.id && report.line === 3 && report.status === 'error'), '原master按raw编号上报失败');
  assert.equal(await qualityCard.locator('.channel-badge').textContent(), '清单720p');
  assert.equal(await qp.evaluate(() => window.__qualityHls.at(-1).options.autoStartLoad), false); assert.equal(await qp.evaluate(() => window.__qualityHls.at(-1).startLevel), 1, '匹配已验证720p起始层，不强制1080p且保留ABR');
  assert.equal(await qp.evaluate(() => window.__qualityHls.at(-1).startLoads), 1);
  await qp.locator('video').evaluate(video => video.pause());
  await qp.screenshot({ path: join(output, 'desktop-live-quality.png'), fullPage: true });
  await qp.setViewportSize({ width: 390, height: 844 }); assert.ok(await qp.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1); await qp.screenshot({ path: join(output, 'mobile-live-quality.png'), fullPage: true });
  await qp.getByRole('button', { name: '地方', exact: true }).click(); await qp.getByRole('button', { name: '播放频道 地方HD名称样例', exact: true }).waitFor(); assert.equal(await qp.locator('.channel-badge').textContent(), '可播放');
  assert.equal(await qp.locator('video').evaluate(video => video.currentSrc.includes('quality-selected720')), true, '频道分类不会中断正在播放的原流');
  await qp.getByRole('button', { name: '央视', exact: true }).click(); await qp.getByRole('button', { name: '播放频道 CCTV5栏目样例', exact: true }).waitFor();
  assert.equal(await qp.getByRole('button', { name: '播放频道 卫视清晰度样例', exact: true }).count(), 0);
  await qualityContext.value.close(); channels.splice(channels.indexOf(qualityChannel), 3);
  console.log('PASS 卫视/地方/央视入口、manifest/bitstream可信质量标记、HD名称不冒充质量、最高质量raw选线和故障720p备用、派生URL及Hls起始层、手机桌面');
  await verifyLibraryInteractions();
  await verifyBitstreamInitialLevel();
  await verifyLiveDirectory();
  await verifyManagedIptv();
  await verifyTvLounge();
  await verifyLiveRemote();
  await verifyHomePagination();
  await verifyAdSkipping();
  await verifyQuarantineStatus();
  await verifyQuarkAutomaticTransfer();
  await verifyQuarkAutoplay();
  await verifyQuarkFlow();
  await verifyQuarkProgressReadiness();
  await verifyQuarkPictureReadiness();
  await verifyQuarkPublicSearch();
  await verifyQuarkCatalogStatus();
  await verifyQuarkReturnState();
  await verifyTabMemory();
  await verifyQuarkChronology();
  await verifyQuarkIndexWait();
  await verifyQuarkScopeExpansion();
  await verifyQuarkMotionComics();
  await verifyCatalogFilters();
  await verifyQuarkSearchRetry();
  await verifyQuarkAutomaticWebFallback();
  await verifyQuarkPendingSearch();
  await verifyQuarkTelegramSearch();
  await verifyQuarkChoices();
  await verifyPlaybackSettings();
  await verifyCompactSettings();
  await verifyLowLoadLive();

  // 回到原始独立无界面标签，结束已验收的其他会话，模拟用户实际回到该页操作。
  assert.equal((await (await page.request.get(base + '/api/auth')).json()).authenticated, true, '原会话仍有效，不通过重新登录恢复');
  for (const completed of browser.contexts()) if (completed !== page.context()) await completed.close();
  await page.bringToFront();
  await page.locator('nav a[href="#settings"]').click();
  await page.waitForURL('**/#settings');
  await openSettingsSection(page, '解析线路');
  const parsers = page.locator('.settings-section').filter({ has: page.getByRole('heading', { name: '解析线路', exact: true }) });
  try { await parsers.getByRole('heading', { name: '解析线路', exact: true }).waitFor(); }
  catch (error) { console.error('SETTINGS_RENDER_DIAGNOSTIC', JSON.stringify({ state: await page.evaluate(() => ({ href: location.href, headings: [...document.querySelectorAll('h2')].map(item => item.textContent), content: document.querySelector('#content')?.textContent.slice(0, 1000) })), errors })); throw error; }
  await parsers.getByRole('button', { name: '＋ 添加', exact: true }).click();
  await page.getByLabel('解析线路 1 显示名称', { exact: true }).fill('测试线路');
  await page.getByLabel('解析线路 1 地址', { exact: true }).fill('https://parse.example/player?url={url}');
  await page.getByRole('button', { name: '保存全部设置', exact: true }).click();
  await until(() => app.store.config().parsers.length === 1, '解析线路保存');
  await page.locator('nav a[href="#home"]').click();
  await page.getByLabel('视频链接', { exact: true }).fill('https://video.example/watch?id=123&token=abc');
  await page.getByRole('button', { name: '播放链接 →', exact: true }).click();
  const frame = page.locator('iframe[title="第三方视频解析播放器"]');
  await frame.waitFor();
  const embedded = new URL(await frame.getAttribute('src'));
  assert.equal(embedded.searchParams.get('url'), 'https://video.example/watch?id=123&token=abc');
  assert.ok(!(await frame.getAttribute('sandbox')).includes('allow-top-navigation'));
  assert.match(await page.getByRole('link', { name: '外部打开 ↗', exact: true }).getAttribute('rel'), /noopener/);
  await until(() => app.store.list('history').some(row => row.mode === 'parser' && row.url.includes('id=123')), '解析链接历史');
  await page.locator('nav a[href="#history"]').click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '清空观看记录', exact: true }).click();
  await until(() => app.store.list('history').length === 0, '清空观看记录');
  assert.equal(app.store.list('favorites').length, 1);
  console.log('PASS 解析线路编辑、带参数页面嵌入、链接历史与清空记录');
  assert.deepEqual(errors, [], '页面不能有未处理脚本异常');
  await page.locator('#logout').click();
  await page.locator('#login-view').waitFor({ state: 'visible' });
  console.log('PASS 退出登录；浏览器验收完成');
  await verifyTvRemote();
  await verifyQuarkPlaybackRecovery();
  await verifyQuarkStartupFailure();
  await verifyQuarkSubtitles();
  await verifyAutomaticQuarkSubtitles();
  await verifyEmbeddedQuarkSubtitles();
  await verifyFullFilmTimeline();
  await verifyCompatibilityPauseRelease();
  await verifyNativeFullscreenControls();
  await verifyInteractionResume();
  await verifyQuarkCleanupFeedback();
  await verifyAutomaticDanmaku();
  await verifyQuarkPlaybackQuality();
  }
  // 显式启用联网验收；固定样例保持可离线重复，不把清单200等同于实际解码。
  if (process.env.VIPVIDEO_REAL_LIVE === '1') {
    const file = process.env.VIPVIDEO_REAL_LIVE_M3U;
    assert.ok(file, '请用 VIPVIDEO_REAL_LIVE_M3U 指定联网验收用的本地 M3U 文件');
    const source = fixtureLiveSources[0];
    const samples = parsePlaylist(readFileSync(file, 'utf8'), source).slice(0, 2);
    assert.ok(samples.length, '联网验收需要至少一条可用的绝对播放地址');
    for (const sample of samples) for (const stream of sample.streams) stream.status = 'ok';
    const reports = [];
    const liveApp = createApp({ password: 'browser-test-password', dataDir: join(directory, 'real-live'),
      initialConfig: { ...defaults, sources: [], subscriptions: [], liveSources: [source], parsers: [], showAdult: false },
      live: { list: async () => ({ channels: samples, failedSources: [] }), probe: async () => {}, report: (url, status) => reports.push({ url, status }) },
    });
    await new Promise(ok => liveApp.server.listen(0, '127.0.0.1', ok));
    const liveBase = `http://127.0.0.1:${liveApp.server.address().port}`;
    const liveContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const livePage = await liveContext.newPage();
    livePage.setDefaultTimeout(10000);
    const diagnostics = [];
    livePage.on('pageerror', error => diagnostics.push(error.message));
    livePage.on('requestfailed', request => { if (diagnostics.length < 20) diagnostics.push(request.failure()?.errorText); });
    try {
      await livePage.goto(liveBase);
      await livePage.locator('#password').fill('browser-test-password');
      await livePage.locator('#login-form button').click();
      await livePage.locator('#app-view').waitFor({ state: 'visible' });
      await livePage.locator('nav a[href="#live"]').click();
      let decoded = false;
      for (const sample of samples) {
        const started = Date.now();
        try {
          await livePage.getByRole('button', { name: `播放频道 ${sample.name}`, exact: true }).click();
          await livePage.waitForFunction(() => { const video = document.querySelector('video'); return video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 && !video.paused; }, null, { timeout: 30000 });
          const baseline = await livePage.locator('video').evaluate(video => video.currentTime);
          await livePage.waitForFunction(start => { const video = document.querySelector('video'); return video && video.readyState >= 2 && video.currentTime > start + 2 && !video.paused; }, baseline, { timeout: Math.max(1, 30000 - (Date.now() - started)) });
          const media = await livePage.locator('video').evaluate(video => ({ width: video.videoWidth, height: video.videoHeight, time: video.currentTime, readyState: video.readyState }));
          assert.ok(reports.some(item => item.url === sample.streams[0].url && item.status === 'ok'), '真实解码后线路状态报告');
          assert.equal(liveApp.store.list('history').length, 0, '真实直播仍不写电影历史');
          console.log(`PASS 真实精选直播实际解码 ${sample.name} ${JSON.stringify({ ...media, advanced: media.time - baseline })} elapsedMs=${Date.now() - started}`);
          decoded = true;
          await livePage.locator('video').evaluate(video => video.pause());
          await livePage.screenshot({ path: join(output, 'real-live-player.png'), fullPage: true });
          break;
        } catch (error) {
          const media = await livePage.locator('video').evaluate(video => ({ width: video.videoWidth, height: video.videoHeight, time: video.currentTime, readyState: video.readyState, error: video.error?.message })).catch(() => null);
          console.log(`WARN 真实直播未完成解码 ${sample.name} ${JSON.stringify({ message: error.message.split('\n')[0], media, diagnostics, elapsedMs: Date.now() - started })}`);
          await livePage.locator('nav a[href="#home"]').click();
          await livePage.locator('nav a[href="#live"]').click();
        }
      }
      if (!decoded) console.log('WARN 两个精选直播样例在每个30秒限时内均未完成解码，源和网络可用性不能保证。');
    } finally { await liveContext.close(); await liveApp.close(); }
  }
} finally {
  releaseMovieRatings?.();
  releaseTranscode?.(); releaseCandidateSearch?.();
  releaseVendor?.(); for (const release of releaseStates.splice(0)) release();
  for (const release of releaseVerifiedProbes.splice(0)) release();
  await browser?.close(); await app.close(); await rm(directory, { recursive: true, force: true });
}
