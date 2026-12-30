const regionNames = new Map();
const regions = ['zh-CN', 'zh-Hant', 'en'].map(locale => new Intl.DisplayNames(locale, { type: 'region', fallback: 'none' }));
const display = { CN: '中国大陆', HK: '中国香港', TW: '中国台湾', MO: '中国澳门' };
for (const first of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') for (const last of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
  const code = first + last, name = regions[0].of(code);
  if (!name || code === 'ZZ') continue;
  const canonical = display[code] || name;
  for (const alias of [code, canonical, ...regions.map(region => region.of(code))]) {
    if (alias) regionNames.set(alias.toLowerCase(), canonical);
  }
}
for (const [code, aliases] of Object.entries({
  CN: ['大陆', '大陸', '内地', '內地', '中国内地', '中國大陸', 'Mainland China', 'PRC'],
  HK: ['香港', 'Hong Kong'], TW: ['台湾', '臺灣', '台灣'], MO: ['澳门', '澳門', 'Macau', 'Macao'],
  US: ['美国', 'USA', 'U.S.', 'U.S.A.', 'United States of America'], GB: ['英国', 'UK', 'U.K.', 'Britain'],
  KR: ['韩国', '南韩', '南韓', 'Korea'], RU: ['俄国'], VN: ['Vietnam'],
})) for (const alias of aliases) regionNames.set(alias.toLowerCase(), regionNames.get(code.toLowerCase()));

export function validCountryFilter(value) {
  return typeof value === 'string' && (!value || regionNames.has(value.toLowerCase()));
}

export const QUARK_COUNTRIES = Object.freeze(['中国', '美国', '日本', '韩国', '泰国', '印度', '英国', '法国', '德国', '加拿大', '西班牙', '意大利', '澳大利亚', '其他']);
const chinaRegions = new Set(Object.values(display));

function quarkCountryBucket(region) {
  if (region) return chinaRegions.has(region) ? '中国' : QUARK_COUNTRIES.includes(region) ? region : '其他';
}

export function normalizeQuarkCountry(value = '') {
  if (typeof value !== 'string') return undefined;
  const label = value.normalize('NFKC').trim().toLowerCase();
  if (!label) return '';
  if (['其他', '其它', 'other'].includes(label)) return '其他';
  return quarkCountryBucket(regionNames.get(label));
}

export function matchesQuarkCountry(countries, country) {
  return country === '' || Boolean(country && countries?.some(credit => typeof credit === 'string' && quarkCountryBucket(regionNames.get(credit.toLowerCase())) === country));
}

export function quarkMovieProductionCountries(credits, origins = []) {
  if (!credits.some(credit => {
    const country = normalizeQuarkCountry(credit);
    return country && country !== '中国';
  })) return credits;
  return credits.filter(credit => normalizeQuarkCountry(credit) !== '中国' || origins.includes(credit));
}

const nonMovieGenres = new Set(['纪录片', '短片', '音乐', '歌舞', '真人秀', '脱口秀', '儿童', '新闻', '肥皂剧']);
const quarkMovieGenres = ['动作', '喜剧', '爱情', '科幻', '犯罪', '冒险', '恐怖', '动画', '战争', '悬疑', '灾难', '青春'];
const genreAliases = new Map(Object.entries({
  动作: ['action', '动作片', '動作', '動作片'], 冒险: ['adventure', '冒险片', '冒險', '冒險片'],
  喜剧: ['comedy', '喜剧片', '喜劇', '喜劇片'], 爱情: ['romance', '爱情片', '愛情', '愛情片'],
  科幻: ['science fiction', 'sci-fi', 'sci fi', 'scifi', '科幻片'], 奇幻: ['fantasy', '奇幻片'],
  犯罪: ['crime', '犯罪片'], 恐怖: ['horror', '恐怖片'], 动画: ['animation', '动画片', '動畫', '動畫片'],
  战争: ['war', '战争片', '戰爭', '戰爭片'], 悬疑: ['mystery', 'suspense', '悬疑片', '懸疑', '懸疑片'],
  惊悚: ['thriller', '惊悚片', '驚悚', '驚悚片'], 灾难: ['disaster', '灾难片', '災難', '災難片'], 青春: ['青春片'],
  纪录片: ['documentary', 'documentary film', '纪录', '记录片', '紀錄', '紀錄片', '記錄片', '纪录电影', '紀錄電影'],
  短片: ['short', 'short film', 'short films', 'short film collection', '短片集', '短电影', '短電影'],
  音乐: ['music', '音乐片', '音乐电影', '音樂', '音樂片', '音樂電影', '演唱会', '演唱會', '音乐会', '音樂會', 'concert', 'concert film', 'live concert'],
  歌舞: ['musical', 'musical film', '歌舞片', '歌舞电影', '歌舞電影', '音乐剧', '音樂劇'],
}).flatMap(([genre, aliases]) => aliases.map(alias => [alias, [genre]])));
for (const alias of ['动作冒险', '動作冒險', 'action adventure', 'action & adventure', 'action and adventure']) genreAliases.set(alias, ['动作', '冒险']);
for (const alias of ['科幻与奇幻', 'sci-fi & fantasy']) genreAliases.set(alias, ['科幻', '奇幻']);
for (const alias of ['动画短片', '動畫短片', 'animated short', 'animated short film']) genreAliases.set(alias, ['动画', '短片']);
for (const alias of ['音乐纪录片', '音樂紀錄片', 'music documentary']) genreAliases.set(alias, ['音乐', '纪录片']);

export function normalizeQuarkSourceGenres(labels) {
  const genres = new Set();
  for (const label of labels) {
    if (typeof label !== 'string') continue;
    for (const part of label.normalize('NFKC').replace(/\p{Dash_Punctuation}/gu, '-').split(/[,;/、|]/u)) {
      const value = part.trim();
      if (value) for (const genre of genreAliases.get(value.toLowerCase()) || [value]) genres.add(genre);
    }
  }
  return [...genres];
}

export function quarkGenreAvailable(category, genre) {
  return category !== 'movie' || quarkMovieGenres.includes(genre);
}

export function quarkGenreFacets(category, genres = []) {
  return category === 'movie' ? [...quarkMovieGenres] : genres;
}

export function matchesQuarkCategory(item, category) {
  return item.category === category && (category !== 'movie' || !item.genres?.some(genre => nonMovieGenres.has(genre)));
}

export function matchesQuarkGenre(item, genre) {
  return !genre || item.genres?.includes(genre) || item.category === 'movie' && genre === '悬疑' && item.genres?.includes('惊悚');
}

export const quarkTitleKey = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

export function quarkTitleQuery(value) {
  const text = value.normalize('NFKC').trim(), search = quarkTitleKey(text);
  const dated = /^(.+?)(?:\s+|\s*[(【\[])\s*((?:18|19|20)\d{2})[)】\]]?$/u.exec(text);
  const parts = [...new Set((dated?.[1] || text).split(/\s+/u).map(quarkTitleKey).filter(Boolean))];
  if (!parts.length || parts.length > 6 || !dated && parts.length < 2) return { search };
  // Keep the entire query for titles that really end in a year, e.g. Blade Runner 2049.
  return { search, searchParts: parts, ...(dated ? { searchYear: dated[2] } : {}) };
}

export function quarkTitleNames(item) {
  return [...new Set([item.title, item.originalTitle, item.englishTitle, ...(item.aliases || [])].map(quarkTitleKey).filter(Boolean))];
}

export function isQuarkReleased(item, at = Date.now()) {
  if (!['released', 'screened'].includes(item.releaseStatus)) return false;
  const today = new Date(at).toISOString().slice(0, 10);
  if (item.releaseDate) return item.releaseDate <= today;
  return !item.year || Number(item.year) <= Number(today.slice(0, 4));
}

export function normalizeCountries(value) {
  const names = new Set();
  for (const field of (Array.isArray(value) ? value : [value]).slice(0, 32)) {
    const raw = typeof field === 'string' ? field : field?.iso_3166_1 || field?.name;
    if (typeof raw !== 'string') continue;
    for (const token of raw.slice(0, 512).normalize('NFKC').toLowerCase().split(/[,;、/|]+/)) {
      const key = token.trim();
      if (regionNames.has(key)) names.add(regionNames.get(key));
      else for (const part of key.split(/\s+/)) if (regionNames.has(part)) names.add(regionNames.get(part));
    }
  }
  return [...names];
}

const languageAliases = new Map(Object.entries({
  zh: ['cn', 'cmn', 'yue', 'zho', 'chi', 'zh-cn', 'zh-tw', 'zh-hk', 'zh-mo', 'zh-sg', 'zh-hans', 'zh-hant',
    '中文', '华语', '華語', '汉语', '漢語', '国语', '國語', '普通话', '普通話', '汉语普通话', '漢語普通話',
    '粤语', '粵語', '广东话', '廣東話', '广州话', '廣州話', 'chinese', 'mandarin', 'cantonese', 'mandarin chinese', 'cantonese chinese'],
  en: ['eng', '英语', '英語', '英文', 'english'],
  ja: ['jpn', '日语', '日語', '日文', 'japanese'],
  ko: ['kor', '韩语', '韓語', '韩文', '韓文', '朝鲜语', '朝鮮語', 'korean'],
  fr: ['fra', 'fre', '法语', '法語', '法文', 'french'],
  de: ['deu', 'ger', '德语', '德語', '德文', 'german'],
  es: ['spa', '西班牙语', '西班牙語', 'spanish'],
  it: ['ita', '意大利语', '意大利語', '義大利語', 'italian'],
  pt: ['por', '葡萄牙语', '葡萄牙語', 'portuguese'],
  ru: ['rus', '俄语', '俄語', '俄文', 'russian'],
  ar: ['ara', '阿拉伯语', '阿拉伯語', 'arabic'],
  hi: ['hin', '印地语', '印地語', 'hindi'],
  th: ['tha', '泰语', '泰語', '泰文', 'thai'],
  vi: ['vie', '越南语', '越南語', 'vietnamese'],
  id: ['ind', '印度尼西亚语', '印度尼西亞語', '印尼语', '印尼語', 'indonesian'],
  ms: ['msa', 'may', '马来语', '馬來語', 'malay'],
  tr: ['tur', '土耳其语', '土耳其語', 'turkish'],
  fa: ['fas', 'per', '波斯语', '波斯語', 'persian'],
  he: ['heb', '希伯来语', '希伯來語', 'hebrew'],
  nl: ['nld', 'dut', '荷兰语', '荷蘭語', 'dutch'],
  sv: ['swe', '瑞典语', '瑞典語', 'swedish'],
  da: ['dan', '丹麦语', '丹麥語', 'danish'],
  no: ['nor', '挪威语', '挪威語', 'norwegian'],
  fi: ['fin', '芬兰语', '芬蘭語', 'finnish'],
  pl: ['pol', '波兰语', '波蘭語', 'polish'],
  uk: ['ukr', '乌克兰语', '烏克蘭語', 'ukrainian'],
}).flatMap(([code, aliases]) => aliases.map(alias => [alias, code])));
const unknownLanguages = new Set(['all', 'und', 'mul', 'mis', 'zxx', 'unk', 'xx', 'zz']);

export const motionComicLabel = value => typeof value === 'string' &&
  /^(?:动态漫[画畫]?|動態漫[画畫]?|(?:AI(?:GC)?\s*)?漫[剧劇]|[动動][画畫]短[剧劇]|AI(?:GC)?\s*(?:微)?短[剧劇]|短[剧劇]\(AI(?:GC)?\)|motion comic)$/iu.test(value.normalize('NFKC').trim());

export const shortDramaGenre = value => typeof value === 'string' && /^(?:(?:微|[竖豎][屏熒])?短[剧劇]|[红紅]果短[剧劇])$/u.test(value);

export function motionComicTitle(value) {
  if (typeof value !== 'string') return false;
  const title = value.normalize('NFKC').trim();
  const parts = title.split(/[·:]/u);
  return [parts[0], parts.at(-1), /[\[(【]([^()[\]【】]+)[)\]】]\s*$/u.exec(title)?.[1]].some(motionComicLabel);
}

export function catalogSeason(value, doubanSubjectId) {
  if (typeof value !== 'string') return undefined;
  const match = /^(.+?)(?:\s*(第\s*[零〇一二两兩三四五六七八九十百\d]{1,6}\s*季)|\s+(Season\s+\d{1,3}))$/iu.exec(value.normalize('NFKC').trim());
  const base = match ? undefined : unnumberedMotionComicSeasons.get(doubanSubjectId);
  const seriesTitle = match?.[1].trim() || base?.title;
  if (!seriesTitle) return undefined;
  const keyOf = title => title.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  const seriesKey = keyOf(seriesTitle);
  if (!match && keyOf(value) !== seriesKey) return undefined;
  return { seriesKey, seriesTitle, seasonLabel: match?.[2]?.replace(/\s+/gu, '') || match?.[3] || base?.label };
}

export function motionComicSeriesKey(value) {
  return typeof value === 'string' ? (catalogSeason(value)?.seriesTitle || value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') : '';
}

// Public subject tags or distributor catalogues corroborate these series.
export const MOTION_COMIC_SEEDS = [
  ['万妖图录传', '38436722'],
  ['满院亲戚全是上古大妖', '38623432', '未标季'],
  ['聚宝仙盆之杂灵根才是真BOSS', '38397487', '未标季'],
  ['重生！丑小鸭逆袭成了万人迷', '39060505'],
  ['糯糯下山，师兄们都慌了', '38636616'],
  ['急诊摸鱼王', '38650036'],
  ['废物垫底皇子，反倒成为千古一帝', '38645867'],
  ['末世度假酒店', '39037636'],
  ['全球死考：刚下刑场你让我去考试', '39001835'],
];
const unnumberedMotionComicSeasons = new Map(MOTION_COMIC_SEEDS.filter(([, , label]) => label).map(([title, id, label]) => [id, { title, label }]));
const motionComicSeries = new Set(MOTION_COMIC_SEEDS.map(([title]) => motionComicSeriesKey(title)));

export const knownMotionComicSeries = value => motionComicSeries.has(motionComicSeriesKey(value));

export function motionComicTags(values, animated) {
  if (values.some(motionComicLabel)) return true;
  if (!animated) return false;
  const labels = values.filter(value => typeof value === 'string').map(value => value.normalize('NFKC').trim());
  return labels.some(value => shortDramaGenre(value) && !/^短[剧劇]$/u.test(value))
    || labels.some(value => /^AI(?:GC)?[剧劇]$/iu.test(value)) && labels.some(value => /^短[剧劇]$/u.test(value));
}

export function catalogLanguage(value) {
  if (typeof value !== 'string' || value.length > 80) return '';
  const label = value.normalize('NFKC').trim().toLowerCase();
  return languageAliases.get(label) || (/^[a-z]{2,3}$/.test(label) && !unknownLanguages.has(label) ? label : '');
}

// Normalize popularity ranks so catalogue providers can be compared.
export const catalogPopularity = rank => 10 / Math.sqrt(1 + rank / 10);

const premiere = ({ releaseDate, year = '' }) => releaseDate && (!year || releaseDate.slice(0, 4) <= year) ? releaseDate : year;
const releaseYear = item => [String(item.year ?? ''), item.releaseDate?.slice(0, 4)].find(year => /^[1-9]\d{3}$/.test(year)) || '';

export function quarkItemOrder(item, sort, scoreProvider = 'douban') {
  const rank = sort === 'score' ? item[scoreProvider]?.score ?? -1 : sort === 'release-score' || sort === 'latest-hot' ? item.catalogPopularity ?? 0 : 0;
  return [rank, premiere(item)];
}

export function compareQuarkItems(a, b, sort, scoreProvider = 'douban') {
  const [aRank, aDate] = quarkItemOrder(a, sort, scoreProvider), [bRank, bDate] = quarkItemOrder(b, sort, scoreProvider);
  if (sort === 'latest-hot') return releaseYear(b).localeCompare(releaseYear(a)) || bRank - aRank || bDate.localeCompare(aDate);
  return bRank - aRank || bDate.localeCompare(aDate);
}

export function hasNetflixLabel(...fields) {
  return fields.some(field => (Array.isArray(field) ? field : [field]).slice(0, 64).some(item => {
    const label = typeof item === 'string' ? item : item?.provider_name || item?.name;
    return typeof label === 'string' && label.slice(0, 1024).normalize('NFKC').split(/[,;、/|]+/).some(tag =>
      /^(?:netflix|奈飞|奈飛|网飞|網飛)(?:\s*(?:originals?|原创|原創|出品|独家|獨家|电影|電影|剧集|劇集))?$/i.test(tag.trim()));
  }));
}
