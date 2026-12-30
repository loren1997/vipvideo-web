import { randomUUID } from 'node:crypto';
import { catalogTransportIssue, requestCatalogSource as networkRequest, readText } from './network.mjs';
import { catalogLanguage, catalogPopularity, catalogSeason, compareQuarkItems, isQuarkReleased, knownMotionComicSeries, matchesQuarkCategory, matchesQuarkCountry, matchesQuarkGenre, MOTION_COMIC_SEEDS, motionComicSeriesKey, motionComicTags, motionComicTitle, normalizeCountries, normalizeQuarkCountry, normalizeQuarkSourceGenres, QUARK_COUNTRIES, quarkGenreAvailable, quarkGenreFacets, quarkItemOrder, quarkTitleQuery, quarkTitleNames, shortDramaGenre } from './catalog-filters.mjs';
import { isNetflixId, NETFLIX_GENRES } from './netflix-catalog.mjs';

const ORIGIN = 'https://m.douban.com';
const API = `${ORIGIN}/rexxar/api/v2/`;
const CACHE_KEY = 'quark-library-douban-v1';
const HOUR = 3600000;
const PAGE_SIZE = 20;
// shortcut: group locally within Douban's available recommendation window until it supports country unions.
const doubanCountryTag = country => country === '中国' || country === '其他' ? '' : country;
const WARM_INTERVAL = HOUR / 2, WARM_PAGES = 6;
const RELEASE_PAGE_SIZE = 100, RELEASE_SOURCE_PAGES = 25, RELEASE_TTL = 6 * HOUR;
const RELEASE_INDEX_ROWS = RELEASE_SOURCE_PAGES * 40, RELEASE_INDEX_BYTES = 2 * 1024 * 1024;
const RELEASE_DISCOVERY_COUNTRIES = QUARK_COUNTRIES.map(doubanCountryTag).filter(Boolean);
const LANGUAGE_WARNING = '部分片目暂未核实原声语言，已暂时隐藏';
// Douban's premiere feed leads with upcoming titles, so sort the released candidates locally.
const SORTS = { release: ['U', '已上映片目，首映时间优先'], score: ['S', '已上映片目，豆瓣高分优先'], 'release-score': ['U', '已上映片目，按豆瓣近期热度排序'],
  'latest-hot': ['U', '按上映年份从新到旧，同年按热度排序'] };
const COMIC_WARNING = '部分动画暂未核实节目形态，已暂时隐藏';
const STALE_DETAIL = '豆瓣详情暂不可读取，已显示缓存的片目信息。';
const CATEGORY_NAME = { movie: '电影', tv: '电视剧', anime: '动漫', 'motion-comic': '漫剧', variety: '综艺' };
const markComic = item => Object.assign(item, { category: 'motion-comic', typeName: CATEGORY_NAME['motion-comic'] });
const POSTER_HOSTS = new Set(['img1.doubanio.com', 'img2.doubanio.com', 'img3.doubanio.com', 'img5.doubanio.com', 'img9.doubanio.com']);
const GENRES = ['剧情', '喜剧', '爱情', '动作', '科幻', '动画', '悬疑', '犯罪', '惊悚', '恐怖', '冒险', '奇幻', '家庭', '历史', '战争', '传记', '音乐', '歌舞', '武侠', '古装', '运动', '灾难', '西部', '纪录片', '短片', '真人秀', '脱口秀'];
const supportsDoubanGenre = genre => !genre || genre === '青春' || GENRES.includes(genre);
const ADULT = /^(?:情色|色情|成人|伦理|倫理|三级|三級|限制级|限制級|里番|裏番|hentai|r-?18\+?)$/i;
const failure = (message, status = 502) => Object.assign(new Error(message), { status });
const clone = value => JSON.parse(JSON.stringify(value));
const idOf = value => /^[1-9]\d{0,15}$/.test(String(value ?? '')) && Number.isSafeInteger(Number(value)) ? String(value) : '';
export const validQuarkTitleId = value => Boolean(idOf(value) || isNetflixId(value));
const text = (value, limit = 300) => typeof value === 'string' ? value.replace(/<[^>]*>/g, '').trim().slice(0, limit) : '';
const normalized = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const scoreOf = value => (typeof value === 'number' || typeof value === 'string' && value.trim()) && Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 10 ? Number(value) : null;
const validYear = (year, now) => /^(?:18|19|20)\d{2}$/.test(year) && Number(year) >= 1888 && Number(year) <= new Date(now).getUTCFullYear() + 2;

function posterOf(value) {
  try {
    if (typeof value !== 'string' || value.length > 2048) return '';
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && POSTER_HOSTS.has(url.hostname.toLowerCase()) ? url.href : '';
  } catch { return ''; }
}

function posterFields(...values) {
  const [poster = '', ...posterAlternatives] = [...new Set(values.map(posterOf).filter(Boolean))].slice(0, 3);
  return { poster, ...(posterAlternatives.length ? { posterAlternatives } : {}) };
}

const postersOf = item => item ? [item.poster, ...(Array.isArray(item.posterAlternatives) ? item.posterAlternatives.slice(0, 2) : [])].filter(Boolean) : [];

function dateOf(values) {
  const dates = (Array.isArray(values) ? values : [values]).slice(0, 30).map(value => {
    const found = String(value ?? '').match(/^((?:18|19|20)\d{2})-(\d{2})-(\d{2})(?:$|T|\s|\()/);
    if (!found) return '';
    const date = found.slice(1).join('-'), parsed = new Date(`${date}T00:00:00Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : '';
  }).filter(Boolean);
  return dates.sort()[0] || '';
}

function metadata(raw, detailed = false, now = Date.now(), confirmedComic = false) {
  if (!raw || typeof raw !== 'object' || !['movie', 'tv'].includes(raw.type)) return null;
  const id = idOf(raw.id), originalTitle = text(raw.title), subtitle = text(raw.card_subtitle, 1500);
  const names = [originalTitle, ...(Array.isArray(raw.aka) ? raw.aka.slice(0, 20).map(value => text(value)) : [])];
  const title = names.find(value => /\p{Script=Han}/u.test(value)) || originalTitle;
  if (!id || !title || raw.is_restrictive === true) return null;
  const subtitleGenres = subtitle.split(' / ')[2] || '';
  const parts = Array.isArray(raw.genres) && raw.genres.length ? raw.genres.map(value => text(value?.name || value, 80)) : [subtitleGenres, ...subtitleGenres.split(/\s+/)];
  if (parts.some(value => ADULT.test(value))) return null;
  const tags = Array.isArray(raw.tags) ? raw.tags.slice(0, 24).map(tag => tag?.name || tag?.title || tag) : [];
  const normalizedGenres = normalizeQuarkSourceGenres(parts);
  const genres = normalizedGenres.filter(value => GENRES.includes(value));
  if (raw.type === 'movie' && (normalizedGenres.includes('青春') || tags.includes('青春'))) genres.push('青春');
  const animated = genres.includes('动画');
  const comic = confirmedComic || motionComicTitle(title) || motionComicTitle(raw.original_title) || motionComicTags([...parts, ...tags], animated)
    || animated && (parts.some(shortDramaGenre) || [title, raw.original_title].some(knownMotionComicSeries));
  const category = raw.type === 'movie' ? 'movie' : comic ? 'motion-comic' : animated ? 'anime'
    : raw.is_show === true || genres.some(value => ['真人秀', '脱口秀'].includes(value)) ? 'variety' : 'tv';
  const type = raw.type === 'movie' ? 'movie' : 'series';
  const card = subtitle.split(/\s+\/\s+/);
  let year = [String(raw.year ?? ''), card[0]].find(y => /^(?:18|19|20)\d{2}$/.test(y)) || '';
  let countries = [...new Set([...normalizeCountries(raw.countries), ...normalizeCountries(raw.production_countries)])];
  if (!countries.length && /^\d{4}$/.test(card[0])) countries = normalizeCountries(card[1]);
  const languageLabels = Array.isArray(raw.languages) ? raw.languages.slice(0, 24)
    : typeof raw.languages === 'string' ? raw.languages.slice(0, 600).split(/[,，/、]+/) : undefined;
  const languages = languageLabels && [...new Set(languageLabels.map(catalogLanguage).filter(Boolean))];
  const premiereDates = [...(Array.isArray(raw.pubdate) ? raw.pubdate : [raw.pubdate]), raw.release_date]
    .filter(value => !/(?:重映|重播|再上映|\bre[ -]?release\b)/i.test(String(value ?? '')));
  const releaseDate = dateOf(premiereDates);
  const aliases = [], seen = new Set([normalized(title)]);
  for (const value of [raw.original_title, ...names].map(value => text(value))) {
    const key = normalized(value);
    if (!key || seen.has(key)) continue;
    seen.add(key); aliases.push(value);
  }
  const score = raw.rating?.count === 0 || raw.rating?.max !== undefined && raw.rating.max !== 10 ? null : scoreOf(raw.rating?.value ?? raw.rate);
  const votes = Number.isSafeInteger(raw.rating?.count) && raw.rating.count >= 0 ? raw.rating.count : undefined;
  const today = new Date(now).toISOString().slice(0, 10), availableDate = dateOf(raw.playable_date);
  if (releaseDate && releaseDate <= today && year > today.slice(0, 4)) year = releaseDate.slice(0, 4);
  const releaseStatus = raw.is_released === false ? 'upcoming' : raw.is_released === true ? 'released'
    : (releaseDate ? releaseDate > today : year && Number(year) > Number(today.slice(0, 4))) ? 'upcoming'
    : releaseDate && releaseDate <= today || availableDate && availableDate <= today ? 'released'
      : score !== null && votes > 0 ? 'screened' : 'unknown';
  const synopsis = text(raw.intro, 1600), han = [...synopsis.matchAll(/\p{Script=Han}/gu)].length;
  const foreignScript = [...synopsis.matchAll(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)].length;
  const chineseSynopsis = han >= 3 && han >= [...synopsis.matchAll(/\p{L}/gu)].length * 0.2 && foreignScript < Math.max(4, han * 0.2);
  const typeName = CATEGORY_NAME[category];
  const description = chineseSynopsis ? synopsis : `豆瓣暂无中文剧情简介。${year ? `${year}年` : ''}${typeName}${genres.length ? `，类型：${genres.join('、')}` : ''}。`;
  const count = [raw.episodes_count, raw.last_episode_number].find(value => Number.isSafeInteger(value) && value > 0 && value <= 1000);
  const episodes = type === 'movie' ? [{ name: '正片' }] : Array.from({ length: count || 1 }, (_, index) => ({ name: `第${index + 1}集` }));
  return { source: 'quark-library', id, key: `quark-library:${id}`, title, year, type, category, countries, ...(languages ? { languages } : {}),
    ...(type === 'series' ? catalogSeason(title, id) : undefined),
    ...posterFields(raw.pic?.large, raw.pic?.normal, raw.cover), genres, releaseDate, aliases, originalTitle: text(raw.original_title),
    description, descriptionLanguage: chineseSynopsis ? 'zh' : 'unavailable', ...(synopsis && !chineseSynopsis ? { originalDescription: synopsis } : {}), typeName, releaseStatus,
    episodeCount: type === 'movie' ? 1 : count || null,
    douban: { id, score, ...(votes === undefined ? {} : { votes }), url: `https://movie.douban.com/subject/${id}/`, attribution: detailed ? '豆瓣公开条目' : '豆瓣公开列表' },
    lines: [{ name: '夸克网盘', episodes }] };
}

function restoreItem(item, now, version) {
  if (!item || item.source !== 'quark-library' || typeof item.category !== 'string' || !Object.hasOwn(CATEGORY_NAME, item.category)) return null;
  const normalized = metadata({ id: item.id, title: item.title, type: item.type === 'movie' ? 'movie' : item.type === 'series' ? 'tv' : '',
    year: item.year, countries: item.countries, genres: item.genres, languages: item.languages, pubdate: item.releaseDate, aka: item.aliases, original_title: item.originalTitle, intro: item.originalDescription || (item.descriptionLanguage === 'unavailable' ? '' : item.description),
    is_released: item.releaseStatus === 'released' ? true : item.releaseStatus === 'upcoming' ? false : undefined, is_show: version >= 9 && item.category === 'variety',
    pic: { large: item.poster }, rating: { value: item.douban?.score, count: item.douban?.votes }, episodes_count: item.episodeCount }, item.douban?.attribution === '豆瓣公开条目', now, version >= 10 && item.category === 'motion-comic');
  if (normalized) {
    Object.assign(normalized, posterFields(...postersOf(item)));
    if (typeof item.catalogPopularity === 'number' && item.catalogPopularity >= 0 && item.catalogPopularity <= 10) normalized.catalogPopularity = item.catalogPopularity;
  }
  return normalized;
}

function mergeReleaseItem(previous, item) {
  if (!previous || previous.type !== item.type || previous.category !== item.category) return item;
  return { ...item, ...(idOf(item.id) ? posterFields(...postersOf(item), ...postersOf(previous)) : { poster: item.poster || previous.poster }), year: item.year || previous.year,
    releaseDate: item.releaseDate || (!item.year || item.year === previous.year ? previous.releaseDate : ''),
    countries: [...new Set([...item.countries, ...previous.countries])], genres: [...new Set([...item.genres, ...previous.genres])],
    douban: item.douban?.score === null && previous.douban?.score != null ? previous.douban : item.douban,
    catalogPopularity: item.catalogPopularity ?? previous.catalogPopularity };
}

const releaseCatalogueYear = item => item.year || item.releaseDate?.slice(0, 4) || '';
const releaseCategoryKey = category => JSON.stringify([category, '', '', '']);
const releaseStorageKey = category => `quark-release-douban-v1:${category}`;

function countReleaseCards(items, category) {
  const groupSeries = category === 'anime' || category === 'motion-comic';
  const ids = new Set(), titles = new Map(), cards = new Set();
  const folded = value => (value || '').normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  let count = 0;
  for (const item of items) {
    if (ids.has(item.id)) continue;
    ids.add(item.id);
    const title = folded(item.title), year = releaseCatalogueYear(item);
    const identity = title && /^\d{4}$/.test(year) && item.type ? JSON.stringify([title, year, item.type]) : '';
    if (identity) {
      const source = isNetflixId(item.id), original = folded(item.originalTitle);
      const matches = titles.get(identity) || [];
      if (matches.some(other => other.source !== source && (!other.original || !original || other.original === original))) continue;
      matches.push({ source, original });
      titles.set(identity, matches);
    }
    if (groupSeries) {
      const duplicate = identity && JSON.stringify([identity, item.seriesKey || folded(item.originalTitle || item.title)]);
      if (duplicate && cards.has(duplicate)) continue;
      if (duplicate) cards.add(duplicate);
      if (item.type === 'series' && item.seriesKey && item.seasonLabel) {
        const series = `series:${item.seriesKey}`;
        if (cards.has(series)) continue;
        cards.add(series);
      }
    }
    count++;
  }
  return count;
}

export function createQuarkCatalog({ store, request = networkRequest, now = Date.now, netflix, expanded } = {}) {
  if (!store?.meta || !store?.setMeta) throw new Error('夸克影院需要 SQLite 存储');
  const pages = new Map(), subjects = new Map(), flights = new Map(), controllers = new Set(), waiting = [], failures = new Map();
  const releaseIndexes = new Map(), storedReleaseIndexes = new Map(), releaseJobs = new Map(), releaseViews = new Map();
  const learnedComicFamilies = new Set(), checkedComicTags = new Map(), comicDiscoveryUntil = new Map();
  let active = 0, stopped = false;
  let warmTimer, warmJob, warmNextAt;
  let comicIds = new Set(), shortComicItems = [], shortComicFamilies = new Set(), comicIndexUntil = -Infinity;
  const saved = store.meta(CACHE_KEY);
  if (typeof saved === 'string' && saved.length <= 2 * 1024 * 1024) {
    try {
      const data = JSON.parse(saved);
      const withFacets = [5, 6, 7, 8, 9, 10, 11, 12, 13].includes(data.version);
      for (const [id, entry] of Array.isArray(data.subjects) ? data.subjects.slice(-300) : []) {
        const oldCategory = entry?.item?.category;
        const item = restoreItem(entry?.item, now(), data.version);
        if (item && item.id === id && Number.isFinite(entry.at) && entry.at <= now() && entry.at > now() - 7 * 24 * HOUR) subjects.set(id, { item, at: entry.at, detailed: withFacets && entry.detailed === true && (oldCategory !== 'variety' || item.category === 'variety'), comicDiscovery: data.version >= 10 && (entry.comicDiscovery === true || oldCategory === 'anime' && item.category === 'motion-comic') });
        if (data.version >= 11 && item?.category === 'motion-comic' && subjects.has(id)) learnedComicFamilies.add(motionComicSeriesKey(item.title));
      }
      for (const [key, entry] of withFacets && Array.isArray(data.pages) ? data.pages.slice(-32) : []) {
        if (typeof key !== 'string' || key.length > 200 || !Number.isFinite(entry?.at) || entry.at > now() || entry.at <= now() - 7 * 24 * HOUR || !Array.isArray(entry.items)) continue;
        if (key.includes('"platform":"netflix"')) continue;
        if (data.version < 12 && (key.includes('"category":"anime"') || key.includes('"category":"motion-comic"'))) continue;
        if (data.version < 9 && key.includes('"category":"variety"')) continue;
        if (data.version < 13 && key.includes('"sort":"release-score"')) continue;
        const items = entry.items.slice(0, 40).map(id => subjects.get(idOf(id))?.item).filter(Boolean);
        const errors = Array.isArray(entry.errors) ? entry.errors.slice(0, 4).map(value => text(value, 200)).filter(Boolean) : [];
        const languageIncomplete = entry.languageIncomplete === true || entry.unavailable === true || errors.some(error => error.startsWith('部分片目暂未核实原声语言'));
        const popularity = Array.isArray(entry.popularity) && entry.popularity.length === items.length ? entry.popularity.map(value => scoreOf(value) ?? 0) : undefined;
        if (items.length === entry.items.length) pages.set(key, { at: entry.at, category: entry.category, items, hasMore: entry.hasMore === true,
          errors: errors.map(error => error.startsWith('部分片目暂未核实原声语言') ? LANGUAGE_WARNING : error), stale: entry.stale === true, languageIncomplete, popularity });
      }
    } catch { console.error('夸克影院目录缓存无法读取，已重新建立缓存'); }
  }

  function persist() {
    while (pages.size > 32) pages.delete(pages.keys().next().value);
    while (subjects.size > 300) subjects.delete(subjects.keys().next().value);
    const serialize = () => JSON.stringify({
      version: 13,
      pages: [...pages].map(([key, entry]) => [key, { ...entry, items: entry.items.map(item => item.id) }]),
      subjects: [...subjects].map(([id, entry]) => { const { lines, ...item } = entry.item; return [id, { ...entry, item }]; }),
    });
    let saved = serialize();
    while (Buffer.byteLength(saved) > 2 * 1024 * 1024) {
      if (pages.size) pages.delete(pages.keys().next().value);
      else if (subjects.size) subjects.delete(subjects.keys().next().value);
      else break;
      saved = serialize();
    }
    store.setMeta(CACHE_KEY, saved);
  }

  function register(item, detailed, comicDiscovery = false) {
    const old = subjects.get(item.id);
    const merged = !detailed && old?.detailed ? { ...old.item, douban: item.douban.score === null ? old.item.douban : item.douban } : item;
    if (old) Object.assign(merged, posterFields(...postersOf(item), ...postersOf(old.item)));
    if (item.category === 'motion-comic' && merged.type === 'series') markComic(merged);
    if (merged.type === 'movie' && !merged.genres.includes('青春') && (item.genres.includes('青春') || old?.item.genres.includes('青春'))) merged.genres = [...merged.genres, '青春'];
    if (old && old.at + 6 * HOUR > now()) {
      if (!merged.countries.length) merged.countries = item.countries.length ? item.countries : old.item.countries;
      if (!merged.languages?.length) merged.languages = item.languages?.length ? item.languages : old.item.languages ?? item.languages;
    }
    if (!detailed && item.releaseStatus === 'unknown' && ['released', 'screened'].includes(old?.item.releaseStatus)) merged.releaseStatus = old.item.releaseStatus;
    subjects.delete(item.id);
    subjects.set(item.id, { item: merged, at: detailed || !old?.detailed ? now() : old.at, detailed: detailed || old?.detailed === true,
      comicDiscovery: comicDiscovery || old?.comicDiscovery === true });
    return merged;
  }

  async function limited(work, signal) {
    signal.throwIfAborted();
    if (active < 2) active++;
    else {
      if (waiting.length >= 32) throw failure('夸克影院请求较多，请稍后再试', 503);
      await new Promise((resolve, reject) => {
        const entry = { resolve, reject, signal, abort: () => { const index = waiting.indexOf(entry); if (index >= 0) waiting.splice(index, 1); reject(signal.reason); } };
        waiting.push(entry);
        signal.addEventListener('abort', entry.abort, { once: true });
      });
    }
    try { signal.throwIfAborted(); return await work(); }
    finally {
      const next = waiting.shift();
      if (next) { next.signal.removeEventListener('abort', next.abort); next.resolve(); }
      else active--;
    }
  }

  async function load(key, work) {
    if (stopped) throw failure('夸克影院已停止', 503);
    if (flights.has(key)) return clone(await flights.get(key));
    if (flights.size >= 32) throw failure('夸克影院请求较多，请稍后再试', 503);
    const controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(failure('豆瓣目录读取超时，请稍后再试', 504)), 8000);
    let abort;
    const job = Promise.race([work(controller.signal), new Promise((_, reject) => {
      abort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', abort, { once: true });
    })]);
    flights.set(key, job);
    try { return clone(await job); }
    finally { clearTimeout(timer); controller.signal.removeEventListener('abort', abort); controllers.delete(controller); flights.delete(key); }
  }

  async function fetchJson(path, signal) {
    return limited(async () => {
      let response;
      try {
        response = await request(new URL(path, API).href, { timeout: 8000, followRedirects: false, addressFallback: true, signal,
          headers: { accept: 'application/json', 'accept-encoding': 'gzip, br', referer: `${ORIGIN}/`, 'user-agent': 'Mozilla/5.0 VipVideoWeb/1.0' } });
        response.on('error', () => {});
        signal.throwIfAborted();
        const movieId = path.match(/^movie\/([1-9]\d*)$/)?.[1];
        if (movieId && [301, 302, 307, 308].includes(response.statusCode) && response.headers?.location) {
          const target = new URL(response.headers.location, API);
          if (target.href === `${API}tv/${movieId}`) throw failure('该豆瓣条目属于电视剧', 404);
        }
        if (response.statusCode === 400 && /^(?:movie|tv)\/[1-9]\d*$/u.test(path)) throw failure('豆瓣详情暂不可读取，请稍后再试');
        if (response.statusCode !== 200) throw failure([403, 429].includes(response.statusCode) ? '豆瓣目录暂需验证或访问受限，请稍后再试' : `豆瓣目录返回 HTTP ${response.statusCode}`, response.statusCode === 404 ? 404 : 502);
        if (response.finalUrl && (new URL(response.finalUrl).origin !== ORIGIN || new URL(response.finalUrl).pathname !== new URL(path, API).pathname)) throw failure('豆瓣目录暂需验证，请稍后再试');
        const abort = () => response.destroy(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        try {
          const body = await readText(response, 512 * 1024);
          signal.throwIfAborted();
          let json;
          try { json = JSON.parse(body); } catch { throw failure('豆瓣目录格式暂不可读取，请稍后再试'); }
          if (!json || typeof json !== 'object' || Array.isArray(json)) throw failure('豆瓣目录格式暂不可读取，请稍后再试');
          return json;
        } finally { signal.removeEventListener('abort', abort); }
      } catch (error) {
        // 安全传输会先拒绝 301；只允许下一步查询同 ID 的固定电视剧接口。
        if (/^movie\/[1-9]\d*$/.test(path) && error.message === '此请求不允许重定向') throw failure('该豆瓣条目可能属于电视剧', 404);
        const issue = catalogTransportIssue(error);
        if (issue) throw failure(`豆瓣目录${issue}，请稍后再试`);
        throw error.status ? error : failure('豆瓣目录连接失败，请稍后再试');
      }
      finally { response?.destroy(); }
    }, signal);
  }

  async function comicChart(tags, count, signal) {
    const query = new URLSearchParams({ refresh: '0', start: '0', count, uncollect: 'false', tags, sort: 'U' });
    const { items } = await fetchJson(`tv/recommend?${query}`, signal);
    if (!Array.isArray(items) || items.length > 100) throw failure('豆瓣动画目录格式暂不可读取');
    return items.map(raw => metadata(raw, false, now())).filter(item => item?.type === 'series' && item.releaseStatus !== 'upcoming');
  }

  function learnComicFamily(item) {
    const family = motionComicSeriesKey(item.title);
    if (family) learnedComicFamilies.add(family);
    while (learnedComicFamilies.size > 300) learnedComicFamilies.delete(learnedComicFamilies.values().next().value);
  }

  async function resolveComicTags(item, signal) {
    const family = motionComicSeriesKey(item.title);
    if (learnedComicFamilies.has(family)) return true;
    const known = checkedComicTags.get(item.id);
    if (known?.until > now()) return known.comic;
    try {
      const { tags } = await fetchJson(`tv/${item.id}/tags?count=50`, AbortSignal.any([signal, AbortSignal.timeout(1400)]));
      if (!Array.isArray(tags) || !tags.length) return undefined;
      const comic = motionComicTags(tags.slice(0, 50).map(tag => text(tag?.name || tag?.title || tag)), true);
      checkedComicTags.set(item.id, { comic, until: now() + 6 * HOUR });
      while (checkedComicTags.size > 200) checkedComicTags.delete(checkedComicTags.keys().next().value);
      if (comic) learnComicFamily(item);
      return comic;
    } catch { return undefined; }
  }

  function saveComicDiscoveries(items, detailed = false) {
    let changed = false;
    for (const entry of subjects.values()) {
      if (entry.item.category !== 'anime' || !learnedComicFamilies.has(motionComicSeriesKey(entry.item.title))) continue;
      markComic(entry.item);
      entry.comicDiscovery = changed = true;
    }
    for (const item of items) {
      const old = subjects.get(item.id);
      if (!old?.comicDiscovery || detailed && !old.detailed) {
        register(markComic(item), detailed, true);
        changed = true;
      }
    }
    if (changed) {
      for (const [key, page] of pages) if (page.category === 'motion-comic') pages.delete(key);
      persist();
    }
  }

  async function refreshComicIndex() {
    if (comicIndexUntil > now()) return;
    try {
      await load('motion-comic-index', async signal => {
        // shortcut: index the first 100 entries per source; Anime browse also verifies candidate subjects on later pages.
        const probe = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
        const [tagged, distributor, short] = await Promise.allSettled([comicChart('漫剧', '100', probe), comicChart('动画,红果短剧', '100', probe), comicChart('动画,短剧', '100', probe)]);
        signal.throwIfAborted();
        const animated = item => item.category === 'anime' || item.category === 'motion-comic';
        if (tagged.status === 'fulfilled') comicIds = new Set(tagged.value.filter(animated).map(item => item.id));
        if (short.status === 'fulfilled') {
          shortComicItems = short.value;
          shortComicFamilies = new Set(shortComicItems.filter(animated).map(item => motionComicSeriesKey(item.title)));
        }
        const distributed = (distributor.value || []).filter(animated);
        for (const item of distributed) learnComicFamily(item);
        saveComicDiscoveries(distributed);
        comicIndexUntil = now() + ([tagged, distributor, short].every(result => result.status === 'fulfilled') ? HOUR : 60000);
        return true;
      });
    } catch { comicIndexUntil = now() + 60000; }
  }

  async function discoverComics(year) {
    if (comicDiscoveryUntil.get(year) > now()) return;
    let fresh = false;
    try {
      fresh = await load(`motion-comic-discovery:${year}`, async signal => {
        const probe = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        const recent = await comicChart(`动画,${year}`, '100', probe).catch(() => null);
        const listed = [...(recent || []), ...shortComicItems];
        signal.throwIfAborted();
        for (const item of listed) if (item.category === 'motion-comic') learnComicFamily(item);
        const families = new Set([...listed, ...[...subjects.values()].map(({ item }) => item)]
          .filter(item => item.category === 'motion-comic').map(item => motionComicSeriesKey(item.title)));
        const missing = MOTION_COMIC_SEEDS.filter(([title]) => !families.has(motionComicSeriesKey(title)));
        const seeded = await Promise.allSettled(missing.map(async ([title, id]) => {
          const raw = await fetchJson(`tv/${id}`, probe);
          if (idOf(raw.id) !== id || raw.type !== 'tv') return false;
          const item = metadata(raw, true, now(), true);
          if (!item || item.releaseStatus === 'upcoming' || motionComicSeriesKey(item.title) !== motionComicSeriesKey(title)) return false;
          signal.throwIfAborted();
          register(item, true, true);
          return true;
        }));
        const candidates = new Map();
        for (const item of shortComicItems) {
          const family = motionComicSeriesKey(item.title);
          if (item.category === 'anime' && family && !learnedComicFamilies.has(family) && !candidates.has(family) && !(checkedComicTags.get(item.id)?.until > now())) candidates.set(family, item);
        }
        // shortcut: corroborate at most six new families per discovery; known families and explicit labels need no additional calls.
        const checks = [...candidates.values()].slice(0, 6);
        let finished = 0;
        await Promise.all([0, 1].map(async offset => {
          for (let i = offset; i < checks.length && !probe.aborted; i += 2) {
            if (await resolveComicTags(checks[i], probe) !== undefined) finished++;
          }
        }));
        signal.throwIfAborted();
        if (seeded.some(row => row.value === true)) {
          for (const [key, page] of pages) if (page.category === 'motion-comic') pages.delete(key);
          persist();
        }
        saveComicDiscoveries(listed.filter(item => item.category === 'motion-comic' || item.category === 'anime' && learnedComicFamilies.has(motionComicSeriesKey(item.title))));
        return recent !== null && finished === candidates.size && seeded.every(row => row.value === true);
      });
    } catch { /* The already known motion comics and dedicated feed remain usable. */ }
    comicDiscoveryUntil.set(year, now() + (fresh ? HOUR : 60000));
    while (comicDiscoveryUntil.size > 6) comicDiscoveryUntil.delete(comicDiscoveryUntil.keys().next().value);
  }

  function filters(options, titleSearch = false) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw failure('夸克影院筛选条件无效', 400);
    const category = options.category || 'movie', year = String(options.year || ''), sort = options.sort || 'release', page = Number(options.page ?? 1);
    const requestedGenre = options.genre || '';
    const obsolete = category === 'movie' && !quarkGenreAvailable(category, requestedGenre) && (GENRES.includes(requestedGenre) || NETFLIX_GENRES.has(requestedGenre));
    const genre = obsolete ? '' : requestedGenre;
    const { platform = '', language: selectedLanguage = 'all' } = options;
    const country = normalizeQuarkCountry(options.country);
    const language = selectedLanguage === 'all' ? 'all' : catalogLanguage(selectedLanguage);
    if (country === undefined || !['', 'netflix', 'all'].includes(platform) || !language) throw failure('夸克影院国家、平台或语言筛选条件无效', 400);
    const validGenre = !genre || (category === 'movie' ? quarkGenreAvailable(category, genre) : platform !== 'netflix' && GENRES.includes(genre) || platform && NETFLIX_GENRES.has(genre));
    const maxPage = titleSearch ? Math.floor(Number.MAX_SAFE_INTEGER / RELEASE_PAGE_SIZE) : platform ? Math.floor(Number.MAX_SAFE_INTEGER / 30) : 25;
    const validCategory = Object.hasOwn(CATEGORY_NAME, category) || titleSearch && category === 'all';
    if (typeof category !== 'string' || !validCategory || !validGenre || year && !validYear(year, now()) || typeof sort !== 'string' || !Object.hasOwn(SORTS, sort) || !Number.isSafeInteger(page) || page < 1 || page > maxPage) throw failure('夸克影院筛选条件无效', 400);
    return { category, genre, year, country, platform, sort, page, language };
  }

  function result(entry, values, errors = entry.errors || [], stale = entry.stale === true) {
    const resolve = item => subjects.get(item.id)?.item || item;
    const eligible = item => isQuarkReleased(item, now()) &&
      matchesQuarkCategory(item, values.category) && (values.category !== 'anime' || !comicIds.has(item.id) && !learnedComicFamilies.has(motionComicSeriesKey(item.title))) &&
      matchesQuarkGenre(item, values.genre);
    const inCountry = item => matchesQuarkCountry(item.countries, values.country);
    const inYear = item => !values.year || item.year === values.year;
    const inLanguage = item => values.language === 'all' || item.languages?.includes(values.language);
    const items = entry.items.map((row, index) => entry.popularity ? { ...resolve(row), catalogPopularity: entry.popularity[index] } : resolve(row))
      .filter(item => eligible(item) && inYear(item) && inCountry(item) && inLanguage(item)).sort((a, b) => compareQuarkItems(a, b, values.sort));
    const observed = [entry, ...[...pages.values()].filter(p => p !== entry && p.category === values.category && p.at + HOUR > now())]
      .flatMap(p => p.items).map(resolve).filter(eligible);
    const languages = [...new Set(observed.filter(item => inCountry(item) && inYear(item)).flatMap(item => item.languages ?? []))].sort();
    const years = [...new Set(observed.filter(item => inCountry(item) && inLanguage(item)).map(item => item.year).filter(year => validYear(year, now())))].sort().reverse();
    return { ...values, items: clone(items), hasMore: entry.hasMore, facets: { genres: quarkGenreFacets(values.category, [...GENRES]), years, countries: [...QUARK_COUNTRIES], languages }, errors: [...errors], stale,
      attribution: '豆瓣公开目录', sortLabel: SORTS[values.sort][1] };
  }

  function fallback(entry, values, errors) {
    const response = result(entry || { items: [], hasMore: false }, values, errors, !!entry);
    if (!response.items.length) response.unavailable = true;
    return response;
  }

  function cachedSubject(id) {
    const subject = subjects.get(id);
    if (subject) return subject;
    for (const page of [...pages.values()].reverse()) {
      const item = page.items.find(item => item.id === id);
      if (item) return { item, at: page.at };
    }
    for (const index of releaseIndexes.values()) {
      const item = index.items.find(item => item.id === id);
      if (item) return { item, at: index.at };
    }
  }

  function collectReleaseRows(rows, items, keepHeat = true) {
    const at = now();
    for (const item of items) {
      if (!idOf(item?.id) || !isQuarkReleased(item, at)) continue;
      const { catalogPopularity, catalogOrder, subtitleStatus, netflix, ...record } = item;
      if (keepHeat && catalogPopularity !== undefined) record.catalogPopularity = catalogPopularity;
      const combined = mergeReleaseItem(rows.get(item.id), record);
      rows.delete(item.id);
      rows.set(item.id, combined);
    }
  }

  function saveReleaseIndex(key, storageKey, index) {
    const items = index.items.slice(-RELEASE_INDEX_ROWS);
    const errors = (index.errors || []).slice(0, 8).map(error => text(error, 200)).filter(Boolean);
    let saved;
    do {
      if (saved) items.splice(0, RELEASE_PAGE_SIZE);
      index = { ...index, items, errors, facets: { years: [...new Set(items.map(item => item.year).filter(Boolean))].sort().reverse() } };
      if (!storageKey || index.partial) break;
      saved = JSON.stringify({ ...index, items: items.map(({ lines, ...item }) => item) });
    } while (Buffer.byteLength(saved) > RELEASE_INDEX_BYTES);
    retain(releaseIndexes, key, index, 20);
    if (saved) {
      try {
        store.setMeta(storageKey, saved);
        storedReleaseIndexes.set(storageKey, index);
      }
      catch (error) { console.warn('夸克影院上映时间目录缓存无法保存', error.message); }
    }
    return index;
  }

  function readStoredReleaseIndex(category) {
    const storageKey = releaseStorageKey(category);
    if (storedReleaseIndexes.has(storageKey)) return storedReleaseIndexes.get(storageKey);
    const raw = store.meta(storageKey);
    let index;
    try {
      const at = now();
      const saved = typeof raw === 'string' && Buffer.byteLength(raw) <= RELEASE_INDEX_BYTES ? JSON.parse(raw) : null;
      if (Number.isFinite(saved?.at) && saved.at <= at && Array.isArray(saved.items) && saved.items.length <= RELEASE_INDEX_ROWS) {
        const items = saved.items.map(item => restoreItem(item, at, 13)).filter(item => item && matchesQuarkCategory(item, category));
        const errors = Array.isArray(saved.errors) ? saved.errors.slice(0, 8).map(error => text(error, 200)).filter(Boolean) : [];
        index = { at: saved.at, items, errors, facets: { years: [...new Set(items.map(item => item.year).filter(Boolean))].sort().reverse() } };
      }
    } catch { console.warn('夸克影院上映时间目录缓存无法读取'); }
    storedReleaseIndexes.set(storageKey, index);
    return index;
  }

  function archiveReleaseScope(category, items) {
    const key = releaseCategoryKey(category);
    const index = releaseIndexes.get(key);
    if (!index || index.partial || !items.length) return;
    const rows = new Map(index.items.map(item => [item.id, item]));
    collectReleaseRows(rows, items, false);
    saveReleaseIndex(key, releaseStorageKey(category), { ...index, items: [...rows.values()] });
  }

  function releaseIndex(values, warm, scopeSort = 'release-score') {
    const { category, genre, year } = values;
    const country = doubanCountryTag(values.country);
    const key = JSON.stringify([category, genre, year, country, ...(scopeSort === 'score' ? [scopeSort] : [])]);
    const storageKey = !genre && !year && !country && releaseStorageKey(category);
    let previous = releaseIndexes.get(key) || (storageKey ? readStoredReleaseIndex(category) : undefined);
    if (previous) retain(releaseIndexes, key, previous, 20);
    if (previous && warm?.items.length) {
      const rows = new Map(previous.items.map(item => [item.id, item]));
      collectReleaseRows(rows, warm.items);
      previous = saveReleaseIndex(key, storageKey, { ...previous, items: [...rows.values()] });
    }
    const refresh = !previous || now() >= (previous.retryAt ?? previous.at + RELEASE_TTL);
    let job = releaseJobs.get(key);
    if (!stopped && !job && releaseJobs.size < 2 && (refresh || warm && !previous.retryAt)) {
      job = (async () => {
        const discovered = new Map(), errors = new Set();
        async function scan(query, limit, keepHeat = false, recordErrors = false) {
          for (let page = 1; page <= limit && !stopped; page++) {
            const feed = await catalog.browse({ category, sort: 'release-score', ...query, page }, false, false);
            collectReleaseRows(discovered, feed.items, keepHeat);
            if (recordErrors) for (const error of feed.errors) errors.add(error);
            if (feed.stale || feed.unavailable) return false;
            if (!feed.hasMore) break;
          }
          return true;
        }
        const failed = refresh && !await scan({ genre, year, country, sort: scopeSort }, RELEASE_SOURCE_PAGES, scopeSort !== 'score', true);
        if (warm && !failed && !stopped) {
          if (!previous && storageKey) saveReleaseIndex(key, storageKey, { at: now(), items: [...discovered.values()], errors: [...errors] });
          // Supplement the category pool without ranking regional or high-score charts as overall heat.
          await scan({ sort: 'score' }, 2);
          if (category === 'movie') await scan({ genre: '青春' }, 2);
          for (const tag of warm.countries) await scan({ country: tag }, 1);
        }
        if (stopped) return;
        const at = now();
        const prior = releaseIndexes.get(key) || previous;
        if (storageKey) {
          const rows = new Map();
          collectReleaseRows(rows, prior?.items || [], failed || !refresh);
          for (const entry of pages.values()) if (entry.category === category) collectReleaseRows(rows, entry.items, false);
          collectReleaseRows(rows, discovered.values());
          saveReleaseIndex(key, storageKey, { at: refresh && !failed ? at : prior?.at ?? at, items: [...rows.values()],
            errors: refresh ? [...errors] : prior?.errors || [], ...(failed ? { partial: !prior || prior.partial, retryAt: at + 5 * 60000 } : {}) });
        } else {
          const current = failed && prior && (!prior.partial || prior.items.length >= discovered.size) ? prior : { at, items: [...discovered.values()], errors: [...errors] };
          saveReleaseIndex(key, storageKey, failed ? { ...current, partial: current === prior ? prior.partial : true, retryAt: at + 5 * 60000 } : current);
          if (!failed || current !== prior) archiveReleaseScope(category, current.items);
        }
      })().catch(error => {
        if (!stopped) {
          console.warn('夸克影院上映时间目录刷新失败', error.message);
          const prior = releaseIndexes.get(key) || previous;
          retain(releaseIndexes, key, { ...(prior || { at: now(), items: [], partial: true }), retryAt: now() + 5 * 60000 }, 20);
        }
      }).finally(() => releaseJobs.delete(key));
      releaseJobs.set(key, job);
    }
    return { index: previous, job };
  }

  function retain(map, key, value, limit) {
    map.delete(key);
    map.set(key, value);
    while (map.size > limit) map.delete(map.keys().next().value);
  }

  function subtitleIds(coverage, subtitles) {
    return [...coverage].filter(([id, state]) => state === subtitles && validQuarkTitleId(id)).map(([id]) => id).sort();
  }

  async function confirmedSubtitles(ids, values) {
    const { category, genre, year, country } = values;
    if (category === 'anime' || category === 'motion-comic') await refreshComicIndex();
    const items = [], deadline = Date.now() + 6500;
    let missed = 0, verifiedYouth = false;
    await Promise.all([0, 1].map(async offset => {
      for (let i = offset; i < ids.length; i += 2) {
        const id = ids[i];
        try {
          let item = cachedSubject(id)?.item || netflix?.item?.(id);
          if (!item && Date.now() < deadline) item = await catalog.detail(id);
          if (!item) { missed++; continue; }
          if (item.category === 'anime' && (comicIds.has(id) || learnedComicFamilies.has(motionComicSeriesKey(item.title)))) item = markComic({ ...item });
          if (!matchesQuarkCategory(item, category) || !isQuarkReleased(item, now()) || year && item.year !== year || !matchesQuarkCountry(item.countries, country)) continue;
          if (genre === '青春' && item.douban && !item.genres.includes(genre)) {
            const budget = Math.min(1400, deadline - Date.now());
            if (budget <= 0) { missed++; continue; }
            const { tags } = await load(`youth-tags:${id}`, signal => fetchJson(`movie/${id}/tags?count=50`, AbortSignal.any([signal, AbortSignal.timeout(budget)])));
            if (!Array.isArray(tags)) { missed++; continue; }
            if (tags.slice(0, 50).some(tag => (tag?.name || tag?.title || tag) === genre)) {
              item = register({ ...item, genres: [...item.genres, genre] }, subjects.get(id)?.detailed === true);
              verifiedYouth = true;
            }
          }
          if (matchesQuarkGenre(item, genre)) items.push(item);
        } catch { missed++; }
      }
    }));
    if (verifiedYouth) persist();
    return { items, facets: { years: items.map(item => item.year).filter(Boolean) }, incomplete: missed > 0,
      unavailable: missed > 0 && missed === ids.length, errors: missed ? ['部分已核实字幕的影片目录暂不可读取，可稍后重新加载。'] : [] };
  }

  function cachedTitleRows(category) {
    const categories = category === 'all' ? Object.keys(CATEGORY_NAME) : [category];
    const items = new Map();
    for (const key of categories) {
      const base = releaseIndexes.get(releaseCategoryKey(key)) || readStoredReleaseIndex(key);
      collectReleaseRows(items, base?.items || []);
    }
    for (const index of releaseIndexes.values()) collectReleaseRows(items, index.items);
    for (const entry of pages.values()) collectReleaseRows(items, entry.items);
    collectReleaseRows(items, [...subjects.values()].map(entry => entry.item));
    return [...items.values(), ...(netflix?.status?.().items || [])];
  }

  async function browseRelease(values, coverage, subtitles, revision, snapshot = false, statusOnly = false) {
    if (revision && !/^[0-9a-f-]{36}$/u.test(revision)) throw failure('上映时间目录版本无效', 400);
    const { category, genre, year, country, page, sort, search } = values;
    const ids = subtitles === 'all' ? [] : subtitleIds(coverage, subtitles);
    const { searchParts, searchYear } = values;
    const key = JSON.stringify([category, genre, year, country, subtitles, ids, sort, snapshot, search, searchParts, searchYear]);
    function matchesTitle(item) {
      if (!search) return true;
      const names = quarkTitleNames(item);
      return names.some(name => name.includes(search)) || ((!searchYear || item.year === searchYear)
        && searchParts?.every(part => names.some(name => name.includes(part))));
    }
    let view = releaseViews.get(revision);
    if (revision && view?.key !== key) throw failure('上映时间目录已刷新，请重新打开列表。', 409);
    const expandedThrough = view ? view.expandedThrough : snapshot && (category === 'movie' || category === 'all') && subtitles === 'all' ? expanded?.index.watermark() : undefined;
    if (search && expandedThrough && expanded.index.searchReady?.() === false) return { indexing: true, items: [], hasMore: false };
    const douban = !search && subtitles === 'all' && supportsDoubanGenre(genre);
    const source = !view && douban ? releaseIndex(snapshot ? { category, genre: '', year: '', country: '' } : values) : undefined;
    if (source && !source.index && !expandedThrough) return { ...values, subtitles, indexing: true, ...(!source.job ? { queued: true } : {}), items: [], hasMore: false,
      facets: { genres: quarkGenreFacets(category), countries: [...QUARK_COUNTRIES] } };
    const scopeEnabled = view ? view.scopeEnabled : snapshot && Boolean(source?.index) && Boolean(genre || year || doubanCountryTag(country)) && !(source.index.partial && !source.index.items.length);
    const scope = scopeEnabled ? releaseIndex(values, undefined, sort === 'score' ? 'score' : 'release-score') : undefined;
    const scopePending = Boolean(scope && (!scope.index || scope.job));
    if (!view) {
      const at = now();
      const feeds = [];
      if (search) feeds.push({ items: cachedTitleRows(category) });
      else if (subtitles !== 'all') feeds.push(await confirmedSubtitles(ids, values));
      else {
        if (source?.index) {
          const { index } = source;
          const errors = [...(index.errors || [])];
          if (index.retryAt) errors.push('豆瓣目录暂未能完整刷新，已显示可用片目。');
          const years = index.items.filter(item => matchesQuarkCategory(item, category) && isQuarkReleased(item, at) && matchesQuarkGenre(item, genre) && matchesQuarkCountry(item.countries, country))
            .map(releaseCatalogueYear).filter(Boolean);
          feeds.push({ ...index, facets: { years }, incomplete: !!index.retryAt, unavailable: index.partial === true && !index.items.length, errors });
        }
        if (scope?.index) feeds.push({ ...scope.index, incomplete: !!scope.index.retryAt });
        if (netflix && (!genre || NETFLIX_GENRES.has(genre))) {
          try {
            const feed = await netflix.browse({ ...values, sort: sort === 'latest-hot' ? 'release-score' : sort === 'score' ? 'release' : sort }, { whole: true });
            if (!feed.unconfigured) feeds.push({ ...feed, incomplete: feed.unavailable || feed.provisional || feed.syncing && !feed.updatedAt });
          } catch { feeds.push({ incomplete: true, errors: ['奈飞片库暂时无法读取。'] }); }
        }
      }
      const merged = new Map();
      for (const item of feeds.flatMap(feed => feed.items || [])) merged.set(item.id, mergeReleaseItem(merged.get(item.id), item));
      const items = [...merged.values()]
        .map(item => {
          const current = subjects.get(item.id)?.item;
          const record = current ? mergeReleaseItem(item, current) : item;
          return { ...record, ...(snapshot ? { year: releaseCatalogueYear(record) } : {}) };
        })
        .filter(item => matchesQuarkCategory(item, category === 'all' ? item.category : category) && Object.hasOwn(CATEGORY_NAME, item.category)
          && isQuarkReleased(item, at) && matchesQuarkGenre(item, genre) && matchesTitle(item)
          && (!year || item.year === year) && matchesQuarkCountry(item.countries, country)
          && (item.category !== 'anime' || !comicIds.has(item.id) && !learnedComicFamilies.has(motionComicSeriesKey(item.title))))
        .sort((a, b) => compareQuarkItems(a, b, sort) || a.id.localeCompare(b.id));
      const facet = name => [...new Set(feeds.flatMap(feed => feed.facets?.[name] || []))];
      const years = search ? [...new Set(items.map(item => item.year).filter(Boolean))] : facet('years');
      view = { key, items, expandedThrough, scopeEnabled, scopeIndex: scope?.index, incomplete: feeds.some(feed => feed.incomplete), unavailable: !items.length && feeds.some(feed => feed.unavailable), errors: [...new Set(feeds.flatMap(feed => feed.errors || []))],
        facets: { genres: quarkGenreFacets(category, [...new Set([...GENRES, ...NETFLIX_GENRES, ...facet('genres')])]), years: years.sort().reverse(), countries: [...QUARK_COUNTRIES] } };
      revision = randomUUID();
    }
    retain(releaseViews, revision, view, 12);
    const scopeUpdated = Boolean(scope?.index && !scopePending && scope.index !== view.scopeIndex && (!scope.index.retryAt || !view.scopeIndex && scope.index.items.length));
    if (statusOnly) return { catalogRevision: revision, scopePending, scopeUpdated };
    const start = (page - 1) * RELEASE_PAGE_SIZE;
    const indexed = expandedThrough ? expanded.index.page({ items: view.items, values, watermark: expandedThrough }) : undefined;
    const items = (indexed?.items ?? view.items.slice(start, start + RELEASE_PAGE_SIZE)).map(item => ({ ...item, netflix: item.netflix === true || netflix?.matchesTitle?.(item) === true,
      subtitleStatus: coverage.get(item.id) || 'unknown', catalogOrder: quarkItemOrder(item, sort) }));
    const sortLabel = sort === 'release' ? '按片库上映时间从新到旧，缺少日期的片目按年份排列' : sort === 'latest-hot' ? SORTS[sort][1]
      : sort === 'score' ? '豆瓣高分优先，未收录豆瓣评分的影片排在后面' : '按片库热度排序';
    const facets = indexed?.years?.length ? { ...view.facets, years: [...new Set([...view.facets.years, ...indexed.years])].sort().reverse() } : view.facets;
    return { ...values, subtitles, catalogRevision: revision, items, hasMore: indexed?.hasMore ?? start + RELEASE_PAGE_SIZE < view.items.length,
      ...(scope ? { scopePending, scopeUpdated } : {}), errors: view.errors, incomplete: view.incomplete, unavailable: !items.length && view.unavailable && !scopePending, facets,
      sortLabel };
  }

  const expandedItem = value => value.startsWith('tmdb:movie:') && expanded?.index.get(Number(value.slice(11)));

  const catalog = {
    status() {
      const at = now(), categories = Object.keys(CATEGORY_NAME);
      const rows = Object.fromEntries(categories.map(category => [category, []]));
      const doubanCategories = {};
      const { items: netflixRows = [], ...netflixStatus } = netflix?.status?.() || { configured: false, syncing: false };
      function collect(item, category) {
        if (matchesQuarkCategory(item, category) && isQuarkReleased(item, at)
          && (category !== 'anime' || !comicIds.has(item.id) && !learnedComicFamilies.has(motionComicSeriesKey(item.title)))) rows[category].push(item);
      }
      for (const category of categories) {
        const key = releaseCategoryKey(category);
        const index = releaseIndexes.get(key) || readStoredReleaseIndex(category);
        const state = releaseJobs.has(key) ? 'indexing' : index?.retryAt ? 'retrying' : index ? 'ready' : 'waiting';
        doubanCategories[category] = { state, ...(index && !index.partial ? { updatedAt: index.at } : {}),
          ...(state === 'retrying' && index.errors?.length ? { error: index.errors.at(-1) } : {}) };
        for (const item of index?.items || []) {
          const current = subjects.get(item.id)?.item;
          collect(current ? mergeReleaseItem(item, current) : item, category);
        }
      }
      for (const item of netflixRows) if (Object.hasOwn(rows, item.category)) collect(item, item.category);
      const counts = Object.fromEntries(categories.map(category => [category, countReleaseCards(rows[category], category)]));
      if (expanded) counts.movie += expanded.index.additionalCount(rows.movie);
      return { total: Object.values(counts).reduce((sum, count) => sum + count, 0), counts,
        douban: { syncing: !!warmJob || releaseJobs.size > 0, categories: doubanCategories, ...(warmNextAt !== undefined ? { nextAt: warmNextAt } : {}) }, netflix: netflixStatus,
        ...(expanded ? { expanded: { ...expanded.index.status(), ...expanded.importer.status() } } : {}) };
    },

    poster(value) {
      return catalog.posterCandidates(value)[0];
    },

    posterCandidates(value) {
      if (stopped) return [];
      if (isNetflixId(value)) return [...new Set([netflix?.poster?.(value), expandedItem(value)?.poster].filter(Boolean))];
      const id = idOf(value);
      return id ? postersOf(cachedSubject(id)?.item) : [];
    },

    async refreshPoster(value, { signal } = {}) {
      signal?.throwIfAborted();
      const item = await catalog.detail(value, { refreshPoster: true });
      signal?.throwIfAborted();
      return { id: item.id, posters: postersOf(item) };
    },

    async browse(options = {}, warm = false, keepPage = true) {
      if (stopped) throw failure('夸克影院已停止', 503);
      const values = filters(options);
      if (values.platform === 'all') return catalog.browseCombined(options, undefined, warm);
      if (values.platform) {
        const selected = netflix ? await netflix.browse(values) : { items: [], hasMore: false, unconfigured: true };
        return { ...values, ...selected, facets: { ...selected.facets, countries: [...QUARK_COUNTRIES] } };
      }
      const sourceCountry = doubanCountryTag(values.country);
      if (sourceCountry !== values.country) {
        const feed = await catalog.browse({ ...values, country: sourceCountry }, warm, keepPage);
        const items = feed.items.filter(item => matchesQuarkCountry(item.countries, values.country));
        const years = [...new Set(items.map(item => item.year).filter(Boolean))].sort().reverse();
        const languages = [...new Set(items.flatMap(item => item.languages ?? []))].sort();
        return { ...feed, country: values.country, items, facets: { ...feed.facets, years, languages } };
      }
      const filterLanguage = values.language !== 'all';
      const key = JSON.stringify({ ...values, language: filterLanguage ? values.language : undefined }), cached = pages.get(key);
      if (cached && cached.at + (cached.languageIncomplete ? 15000 : cached.errors?.length ? 60000 : HOUR) > now() + (warm ? WARM_INTERVAL : 0)) return result(cached, values);
      if (values.category === 'motion-comic') {
        await refreshComicIndex();
        await discoverComics(values.year || String(new Date(now()).getUTCFullYear()));
      }
      const comicIndex = values.category === 'anime' ? refreshComicIndex() : undefined;
      const extra = values.category === 'motion-comic' ? [...subjects.values()].filter(({ item, comicDiscovery }) => comicDiscovery && item.category === 'motion-comic'
        && (!values.year || item.year === values.year) && matchesQuarkGenre(item, values.genre)
        && (!item.countries.length || matchesQuarkCountry(item.countries, values.country))
        && (!filterLanguage || !item.languages?.length || item.languages.includes(values.language)))
        .sort((a, b) => Number(a.item.id) - Number(b.item.id)) : [];
      const offset = (values.page - 1) * PAGE_SIZE;
      const extraPage = extra.slice(offset, offset + PAGE_SIZE);
      const moreExtra = extra.length > offset + PAGE_SIZE;
      const fallbackPage = cached || (extraPage.length ? { items: extraPage.map(entry => entry.item), hasMore: moreExtra } : undefined);
      const recentFailure = failures.get(key);
      if (recentFailure && recentFailure.until > now()) {
        await comicIndex;
        return fallback(fallbackPage, values, recentFailure.errors);
      }
      return load(`browse:${key}`, async signal => {
        const started = Date.now();
        const kind = values.category === 'movie' ? 'movie' : 'tv';
        const errors = [], rows = [], unconfirmed = new Map();
        const genreTag = kind === 'movie' && values.genre === '悬疑' ? '' : values.genre;
        const tags = values.category === 'motion-comic' ? ['漫剧'] : [...new Set([values.category === 'anime' ? '动画' : values.category === 'variety' ? '综艺' : kind === 'tv' ? '电视剧' : '', genreTag, values.year, values.country, values.language === 'zh' ? '华语' : ''].filter(Boolean))];
        const query = new URLSearchParams({ refresh: '0', start: String(offset), count: String(PAGE_SIZE), uncollect: 'false', tags: tags.join(','), sort: SORTS[values.sort][0] });
        let data;
        try {
          data = await fetchJson(`${kind}/recommend?${query}`, signal);
          await comicIndex;
          if (!Array.isArray(data.items) || data.items.length > 100) throw failure('豆瓣目录格式暂不可读取，请稍后再试');
        } catch (error) {
          signal.throwIfAborted();
          errors.push(error.status ? error.message : '豆瓣目录暂不可读取，请稍后再试');
          failures.set(key, { until: now() + 60000, errors });
          while (failures.size > 32) failures.delete(failures.keys().next().value);
          return fallback(fallbackPage, values, errors);
        }
        const total = Number(data.total ?? NaN);
        const hasMore = moreExtra || (Number.isFinite(total) && total >= 0 ? values.page * PAGE_SIZE < total : data.items.length >= PAGE_SIZE);
        const considered = new Set();
        function consider(item, known, hasShowFlag) {
          if (!item || considered.has(item.id) || item.releaseStatus === 'upcoming') return;
          considered.add(item.id);
          if (item.category === 'motion-comic' && values.category !== 'motion-comic') {
            if (known?.item.category !== 'motion-comic') {
              register(item, false, !comicIds.has(item.id));
              for (const [pageKey, page] of pages) if (page.category === 'motion-comic') pages.delete(pageKey);
            }
            return;
          }
          if (values.year && item.year !== values.year || !matchesQuarkGenre(item, values.genre)) return;
          const fresh = known && known.at + 6 * HOUR > now();
          const category = fresh && known.detailed && item.category !== 'motion-comic' ? known.item.category : item.category;
          const needsCategory = values.category === 'variety' && category === 'tv' && !hasShowFlag && !(fresh && known.detailed);
          if (category !== values.category && !needsCategory || category === 'movie' && !matchesQuarkCategory(item, 'movie')) return;
          if (item.releaseStatus === 'unknown' && known?.item.releaseStatus === 'upcoming' && known.at + 6 * HOUR > now()) return;
          const releaseUnknown = item.releaseStatus === 'unknown' && (!known || !['released', 'screened'].includes(known.item.releaseStatus));
          if (fresh) {
            if (!item.countries.length) item.countries = known.item.countries;
            item.languages ??= known.item.languages;
            if (item.releaseStatus === 'unknown') item.releaseStatus = known.item.releaseStatus;
          }
          const needsCountry = values.country && !item.countries.length && !(fresh && known.detailed);
          const needsLanguage = filterLanguage && (!item.languages?.length && !(fresh && known.detailed && item.languages));
          if (releaseUnknown || needsCountry || needsLanguage || needsCategory) unconfirmed.set(item.id, { item, releaseUnknown, needsCountry, needsLanguage, needsCategory });
          else { const registered = register(item, false); if (isQuarkReleased(registered, now())) rows.push(registered); }
        }
        const entries = [];
        for (const raw of data.items) {
          if (raw?.type !== kind) continue;
          const id = idOf(raw.id), known = subjects.get(id);
          const item = metadata(raw, false, now(), comicIds.has(id) || known?.item.category === 'motion-comic');
          if (!item || item.releaseStatus === 'upcoming') continue;
          // Douban indexes 青春 as a subject tag rather than a structured movie genre.
          if (kind === 'movie' && values.genre === '青春' && !item.genres.includes('青春')) item.genres.push('青春');
          if (item.category === 'anime' && (values.category === 'motion-comic' || learnedComicFamilies.has(motionComicSeriesKey(item.title)))) markComic(item);
          entries.push({ item, hasShowFlag: typeof raw.is_show === 'boolean' });
        }
        const pendingComic = new Set();
        if (values.category === 'anime') {
          const recentYear = new Date(now()).getUTCFullYear() - 2;
          const checks = [];
          for (const { item } of entries) {
            if (item.category !== 'anime' || values.year && item.year !== values.year || values.genre && !item.genres.includes(values.genre)) continue;
            const recentDomestic = Number(item.year) >= recentYear && item.countries.includes('中国大陆');
            const uncertain = shortComicFamilies.has(motionComicSeriesKey(item.title)) || recentDomestic && !item.douban.votes;
            if (!uncertain && !recentDomestic && !item.genres.includes('短片')) continue;
            if (uncertain) pendingComic.add(item.id);
            checks.push({ item, uncertain });
          }
          const probeBudget = Math.min(2500, 7000 - (Date.now() - started));
          if (checks.length && probeBudget >= 250) {
            const probe = AbortSignal.any([signal, AbortSignal.timeout(probeBudget)]);
            checks.sort((a, b) => Number(b.uncertain) - Number(a.uncertain));
            await Promise.all([0, 1].map(async offset => {
              for (let i = offset; i < checks.length && !probe.aborted; i += 2) {
                const { item } = checks[i], comic = await resolveComicTags(item, probe);
                if (comic === true) markComic(item);
                if (comic !== undefined) pendingComic.delete(item.id);
              }
            }));
          }
          signal.throwIfAborted();
          for (const { item } of entries) if (item.category === 'motion-comic') learnComicFamily(item);
          const discovered = [];
          for (const { item } of entries) {
            if (item.category === 'anime' && learnedComicFamilies.has(motionComicSeriesKey(item.title))) markComic(item);
            if (item.category === 'motion-comic') {
              pendingComic.delete(item.id);
              if (!comicIds.has(item.id)) discovered.push(item);
            }
          }
          saveComicDiscoveries(discovered);
          if (pendingComic.size) errors.push(COMIC_WARNING);
        }
        for (const { item, hasShowFlag } of entries) {
          if (!pendingComic.has(item.id)) consider(item, subjects.get(item.id), hasShowFlag);
        }
        for (const entry of extraPage) consider({ ...entry.item }, entry, false);
        signal.throwIfAborted();
        const verifyPage = filterLanguage || values.category === 'variety' || values.category === 'motion-comic';
        const budget = Math.min(verifyPage ? 6000 : 2000, 7000 - (Date.now() - started));
        const queued = [...unconfirmed.values()];
        const candidates = verifyPage ? queued : queued.slice(0, 4);
        let unverified = queued.filter(row => row.releaseUnknown).length;
        let pendingCountries = queued.filter(row => row.needsCountry).length;
        let pendingLanguages = queued.filter(row => row.needsLanguage).length;
        let pendingCategories = queued.filter(row => row.needsCategory).length;
        const verifiedComics = [];
        if (candidates.length && budget >= 250) {
          const verification = AbortSignal.any([signal, AbortSignal.timeout(budget)]);
          async function verify({ item, releaseUnknown, needsCountry, needsLanguage, needsCategory }) {
            try {
              const raw = await fetchJson(`${kind}/${item.id}`, verification);
              signal.throwIfAborted();
              if (idOf(raw.id) !== item.id || raw.type !== kind) return;
              const checked = metadata(raw, true, now(), item.category === 'motion-comic');
              if (!checked) return;
              if (item.genres.includes('青春') && !checked.genres.includes('青春')) checked.genres.push('青春');
              if (!checked.countries.length) checked.countries = item.countries;
              checked.languages ??= item.languages ?? [];
              if (checked.releaseStatus === 'unknown' && !releaseUnknown) checked.releaseStatus = item.releaseStatus;
              if (releaseUnknown && checked.releaseStatus !== 'unknown') unverified--;
              if (needsCountry && checked.countries.length) pendingCountries--;
              if (needsLanguage) pendingLanguages--;
              if (needsCategory) pendingCategories--;
              if (values.category !== 'motion-comic' && checked.category === 'motion-comic' && checked.releaseStatus !== 'upcoming') verifiedComics.push(checked);
              const matches = isQuarkReleased(checked, now()) && matchesQuarkCategory(checked, values.category) && (!values.year || checked.year === values.year) && matchesQuarkGenre(checked, values.genre);
              if (matches || needsCategory || checked.releaseStatus === 'upcoming') register(checked, true);
              if (matches) rows.push(checked);
            } catch { /* 汇总到下方可重试提示，不让单条核验失败阻塞已确认的片目。 */ }
          }
          await Promise.all([0, 1].map(async offset => {
            for (let i = offset; i < candidates.length && !verification.aborted; i += 2) await verify(candidates[i]);
          }));
        }
        signal.throwIfAborted();
        if (verifiedComics.length) {
          for (const item of verifiedComics) learnComicFamily(item);
          saveComicDiscoveries(verifiedComics, true);
        }
        if (unverified) errors.push('部分未评分片目暂未核实上映状态，已隐藏；可稍后重试或继续翻页');
        if (pendingCountries) errors.push('部分片目暂未核实制作国家或地区，可继续翻页');
        if (pendingCategories) errors.push('部分片目暂未核实是否为综艺，可稍后重试或继续翻页');
        if (pendingLanguages) errors.push(LANGUAGE_WARNING);
        const items = [...new Map(rows.map(item => [item.id, item])).values()];
        const heat = (values.sort === 'release-score' || values.sort === 'latest-hot') && new Map(data.items.map((item, index) => [idOf(item?.id), catalogPopularity(offset + index)]));
        const popularity = heat ? items.map(item => heat.get(item.id) ?? 0) : undefined;
        const entry = { at: now(), category: values.category, items, hasMore, errors, languageIncomplete: pendingLanguages > 0, popularity };
        if (keepPage) {
          pages.delete(key);
          pages.set(key, entry);
          persist();
        } else while (subjects.size > 300) subjects.delete(subjects.keys().next().value);
        return result(entry, values, [...new Set(errors)]);
      }).catch(error => {
        if (stopped) throw error;
        return fallback(fallbackPage, values, [error.status ? error.message : '豆瓣目录暂不可读取，请稍后再试']);
      });
    },

    async browseCombined(options, coverage = new Map(), warm = false) {
      if (options?.q !== undefined && options.q !== '') {
        if (typeof options.q !== 'string' || options.q.length > 120 || options.subtitles !== undefined && options.subtitles !== 'all') throw failure('夸克影院搜索条件无效', 400);
        const values = filters({ ...options, category: options.category || 'all', platform: 'all', language: 'all' }, true);
        const query = quarkTitleQuery(options.q);
        if (!query.search) return { ...values, items: [], hasMore: false, errors: [], facets: { genres: quarkGenreFacets(values.category), countries: [...QUARK_COUNTRIES] } };
        return browseRelease({ ...values, ...query }, coverage, 'all', options.catalogRevision, true);
      }
      const values = filters({ ...options, platform: 'all', language: 'all' });
      const subtitles = options.subtitles ?? 'all';
      if (!['all', 'zh', 'foreign'].includes(subtitles)) throw failure('夸克影院字幕筛选条件无效', 400);
      const snapshot = options.snapshot === '1' && subtitles === 'all';
      if (options.scopeStatus !== undefined && (options.scopeStatus !== '1' || !snapshot || !options.catalogRevision)) throw failure('筛选片库读取状态参数无效', 400);
      if (snapshot) return browseRelease(values, coverage, subtitles, options.catalogRevision, true, options.scopeStatus === '1');
      if (options.sort === 'release' || options.sort === 'latest-hot') return browseRelease(values, coverage, subtitles, options.catalogRevision);
      const { page, genre, year, country, category, sort } = values;
      const errors = [], groups = [];
      let hasMore = false, unavailable = false, incomplete = false;
      let netflixPage = options.netflixPage === undefined ? page : Number(options.netflixPage), netflixRevision = '';
      if (!Number.isSafeInteger(netflixPage) || netflixPage < 1 || netflixPage > Math.floor(Number.MAX_SAFE_INTEGER / 30)
        || options.netflixRevision !== undefined && !/^(?:\d{1,16}:[01])?$/.test(options.netflixRevision)) throw failure('奈飞片库分页参数无效', 400);
      if (subtitles === 'all') {
        const feeds = [];
        if (page <= 25 && supportsDoubanGenre(genre)) feeds.push(() => catalog.browse({ ...values, platform: '' }, warm));
        if (netflix && (!genre || NETFLIX_GENRES.has(genre))) feeds.push(async () => {
          const query = { ...values, platform: 'netflix', sort: sort === 'score' ? 'release' : sort };
          let feed = await netflix.browse({ ...query, page: netflixPage });
          netflixRevision = feed.updatedAt ? `${feed.updatedAt}:${Number(Boolean(feed.provisional))}` : '';
          if (netflixPage > 1 && options.netflixRevision !== undefined && options.netflixRevision !== netflixRevision) {
            netflixPage = 1;
            feed = await netflix.browse({ ...query, page: netflixPage });
            netflixRevision = feed.updatedAt ? `${feed.updatedAt}:${Number(Boolean(feed.provisional))}` : '';
          }
          if (!feed.unavailable && (netflixRevision || feed.items?.length)) netflixPage++;
          return feed;
        });
        const results = await Promise.allSettled(feeds.map(async fetchPage => fetchPage()));
        let usable = false, failed = false;
        for (const result of results) {
          if (result.status === 'rejected') { failed = true; errors.push('部分片库暂时无法读取'); continue; }
          const feed = result.value;
          if (feed.unconfigured) continue;
          groups.push(feed);
          hasMore ||= !!feed.hasMore;
          errors.push(...(feed.errors || []));
          failed ||= !!feed.unavailable;
          usable ||= !feed.unavailable;
        }
        unavailable = failed && !usable;
      } else {
        // Use confirmed titles directly, including older films outside the public recommendation window.
        const ids = subtitleIds(coverage, subtitles);
        const first = (page - 1) * 30, batch = ids.slice(first, first + 30);
        hasMore = first + 30 < ids.length;
        const feed = await confirmedSubtitles(batch, values);
        incomplete = feed.incomplete;
        unavailable = feed.unavailable;
        errors.push(...feed.errors);
        groups.push(feed);
      }
      const items = groups.flatMap(feed => feed.items || []).filter(item => matchesQuarkCategory(item, category) && matchesQuarkCountry(item.countries, country) && isQuarkReleased(item, now())).map(item => ({ ...item, netflix: item.netflix === true || netflix?.matchesTitle?.(item) === true,
        subtitleStatus: coverage.get(item.id) || 'unknown', catalogOrder: quarkItemOrder(item, sort) }));
      items.sort((a, b) => compareQuarkItems(a, b, sort));
      const facet = key => [...new Set(groups.flatMap(feed => feed.facets?.[key] || []))];
      return { ...values, subtitles, items, hasMore, netflixPage, netflixRevision, errors: [...new Set(errors)], unavailable, ...(incomplete ? { incomplete: true } : {}),
        facets: { genres: quarkGenreFacets(category, [...new Set([...GENRES, ...NETFLIX_GENRES, ...facet('genres')])]), years: facet('years'), countries: [...QUARK_COUNTRIES] },
        sortLabel: { score: '豆瓣高分优先，未收录豆瓣评分的影片排在后面', release: '按上映时间从新到旧', 'release-score': '按片库热度排序' }[sort] };
    },

    cachedTitle(value) {
      if (stopped || !validQuarkTitleId(value)) return;
      const item = isNetflixId(value) ? netflix?.item?.(value) || expandedItem(value) : cachedSubject(idOf(value))?.item;
      if (item?.id === value) return clone(item);
    },
    async detail(value, { refreshPoster = false } = {}) {
      if (stopped) throw failure('夸克影院已停止', 503);
      if (isNetflixId(value)) {
        const item = expandedItem(value);
        if (item && (!refreshPoster || typeof netflix?.detail !== 'function')) return { ...item, netflix: netflix?.matchesTitle?.(item) === true || netflix?.item?.(value)?.netflix === true, errors: [], stale: false };
        if (!netflix) throw failure('奈飞片库未配置', 503);
        return netflix.detail(value, { refresh: refreshPoster });
      }
      const id = idOf(value);
      if (!id) throw failure('豆瓣条目标识无效', 400);
      const key = `detail:${id}`;
      const cached = cachedSubject(id);
      if (cached?.item.type === 'series' && (comicIds.has(id) || cached.item.category === 'anime' && learnedComicFamilies.has(motionComicSeriesKey(cached.item.title)))) markComic(cached.item);
      if (!refreshPoster && cached?.detailed && cached.at + 6 * HOUR > now()) return clone({ ...cached.item, errors: [], stale: false });
      if (cached && failures.get(key)?.until > now()) return clone({ ...cached.item, errors: [STALE_DETAIL], stale: true });
      return load(key, async signal => {
        const kinds = cached ? [cached.item.type === 'movie' ? 'movie' : 'tv'] : ['movie', 'tv'];
        let last;
        for (const kind of kinds) {
          try {
            const raw = await fetchJson(`${kind}/${id}`, signal);
            if (idOf(raw.id) !== id || raw.type !== kind) throw failure('豆瓣条目信息不匹配，暂不可读取');
            const item = metadata(raw, true, now(), cached?.item.category === 'motion-comic' || comicIds.has(id));
            if (!item) throw Object.assign(failure('此豆瓣条目不在夸克影院展示范围', 404), { excluded: true });
            if (item.category === 'anime' && learnedComicFamilies.has(motionComicSeriesKey(item.title))) markComic(item);
            item.languages ??= [];
            const registered = register(item, true);
            failures.delete(key);
            persist();
            return { ...registered, errors: [], stale: false };
          } catch (error) {
            last = error;
            if (error.excluded) throw error;
            if (error.status !== 404 || signal.aborted) break;
          }
        }
        throw last || failure('豆瓣条目暂不可读取');
      }).catch(error => {
        const backup = cachedSubject(id) || cached;
        if (stopped || !backup || error.excluded) throw error;
        failures.set(key, { until: now() + 60000 });
        while (failures.size > 32) failures.delete(failures.keys().next().value);
        return clone({ ...backup.item, errors: [STALE_DETAIL], stale: true });
      });
    },

    start() {
      if (stopped || warmTimer || warmJob) return warmJob;
      expanded?.importer.start();
      warmNextAt = undefined;
      warmJob = (async () => {
        const categories = new Set(Object.keys(CATEGORY_NAME));
        const warmed = new Map();
        for (let page = 1; page <= WARM_PAGES && categories.size; page++) {
          for (const category of categories) {
            if (stopped) return;
            const result = await catalog.browseCombined({ category, sort: 'release-score', subtitles: 'all', page }, undefined, true);
            const rows = warmed.get(category) || new Map();
            collectReleaseRows(rows, result.items);
            warmed.set(category, rows);
            if (!result.hasMore || result.unavailable) categories.delete(category);
          }
        }
        const firstCountry = Math.floor(now() / WARM_INTERVAL) * 2;
        const countries = [0, 1].map(offset => RELEASE_DISCOVERY_COUNTRIES[(firstCountry + offset) % RELEASE_DISCOVERY_COUNTRIES.length]);
        for (const category of Object.keys(CATEGORY_NAME)) {
          if (stopped) return;
          const items = [...(warmed.get(category)?.values() || [])];
          await releaseIndex({ category, genre: '', year: '', country: '' }, { items, countries }).job;
        }
      })().catch(error => {
        if (!stopped) console.warn('夸克影院预加载暂时失败', error.message);
      }).finally(() => {
        warmJob = undefined;
        if (stopped) return;
        warmNextAt = now() + WARM_INTERVAL;
        warmTimer = setTimeout(() => { warmTimer = undefined; catalog.start(); }, WARM_INTERVAL);
        warmTimer.unref?.();
      });
      return warmJob;
    },

    async stop() {
      stopped = true;
      clearTimeout(warmTimer);
      warmNextAt = undefined;
      for (const controller of controllers) controller.abort(failure('夸克影院已停止', 503));
      await Promise.allSettled([...flights.values(), ...releaseJobs.values(), netflix?.stop?.(), expanded?.importer.stop(), warmJob]);
      expanded?.index.close();
    },
  };
  return catalog;
}
