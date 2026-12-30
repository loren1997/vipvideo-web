// These identities belong to the home grid only. Source/detail keys must
// remain byte-for-byte identical for playback, favourites and history.
const LANGUAGE = /(?:国粤双语|国粤语|双语|国语|普通话|粤语|英语|日语|韩语|泰语|法语|德语|闽南语|原声|原音|配音|中英双字|中英字幕|中文字幕|简体中文|繁体中文|中字|双字|字幕)(?:版)?$/u;
const FORMAT = /(?:蓝光|高清|超清|杜比视界|60帧|\b(?:web-?dl|bd-?rip|uhd|hdr10|hdr|hd|bd|dvd|60fps|(?:720|1080|2160)p|[48]k))(?:版)?$/u;
const EDITION = /(?:导演剪辑|加长|未删减|无删减|完整|院线|修复|重制|重映)版$/u;
const SEPARATOR = /[\s,./|·_-]{1,16}$/u;
const TRAILING_YEAR = /(?:\(((?:18|19|20)\d{2})\)|【((?:18|19|20)\d{2})】|(?<!\d)((?:18|19|20)\d{2})年?)$/u;

export function homeYear(value) {
  const raw = String(value || '').normalize('NFKC').trim();
  return /^((?:18|19|20)\d{2})(?:年|\s*[-–—至]\s*(?:\d{4}|今)?)?$/.exec(raw)?.[1] || raw;
}

function stripEditions(text) {
  for (let i = 0; i < 10; i++) {
    const next = text.replace(EDITION, '').replace(FORMAT, '').replace(LANGUAGE, '');
    if (text === next) break;
    text = next.replace(SEPARATOR, '');
  }
  return text;
}

function ordinal(value) {
  if (/^\d+$/.test(value)) return Number(value);
  const digit = ch => '零一二三四五六七八九'.indexOf(ch);
  if (value.length === 1 && value !== '十') return digit(value);
  const match = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(value);
  return match ? 10 * (match[1] ? digit(match[1]) : 1) + (match[2] ? digit(match[2]) : 0) : value;
}

function describe(item) {
  const raw = String(item.title || '').normalize('NFKC').toLowerCase().trim();
  let title = raw, year = homeYear(item.year);
  // Keep malformed metadata out of the suffix and season heuristics.
  if (!raw || raw.length > 512 || year.length > 64) {
    return { item, titleKey: JSON.stringify(['r', item.category, item.key, item.douban?.id]), year };
  }
  for (let i = 0; i < 8; i++) {
    const tag = /[(【\[]([^()【】\[\]]{1,80})[)】\]]$/u.exec(title);
    const date = TRAILING_YEAR.exec(title);
    const suffixYear = date && (date[1] || date[2] || date[3]);
    let next;
    if (date?.index && (!year || year === suffixYear)) {
      year = suffixYear;
      next = title.slice(0, date.index);
    } else if (tag && !stripEditions(tag[1].trim())) next = title.slice(0, tag.index);
    else next = stripEditions(title);
    if (!next || next === title) break;
    title = next.replace(SEPARATOR, '');
  }
  const roman = /(?:^|[^a-z])([ivx]{1,5})$/.exec(title)?.[1];
  const name = title.replace(/(?<![a-z])(?:season|s)\s*(\d{1,3})(?!\d)/g, '第$1季')
    .replace(/[\s\u200b\ufeff]+|(?<!\d)\p{P}|\p{P}(?!\d)/gu, '')
    .replace(/第([\d零一二三四五六七八九十]{1,4})([季部篇辑卷章期集])/g, (_, n, unit) => '第' + ordinal(n) + unit) || raw;
  const titleKey = JSON.stringify(['t', item.category, year, name]);
  // Providers sometimes reuse the series ID for every season or sequel.
  const parts = name.match(/第\d+[季部篇辑卷章期集]|\d+|上部|下部|上集|下集|前传|外传|番外|续集|剧场版|真人版|电影版|电视剧版|特别篇|预告|花絮|[一二三四五六七八九十]+$/g) || [];
  if (roman) parts.push(roman);
  const idKey = item.douban?.id && JSON.stringify(['d', item.category, item.douban.id, ...parts]);
  return { item, titleKey, year, idKey };
}

export function indexHomeItems(items) {
  const rows = items.map(describe);
  const years = new Map(), byTitle = new Map(), groups = new Map(), index = new Map();
  for (const { idKey, year } of rows) {
    if (!idKey || !/^\d{4}$/.test(year)) continue;
    const span = years.get(idKey);
    years.set(idKey, span ? [Math.min(span[0], +year), Math.max(span[1], +year)] : [+year, +year]);
  }
  // Permit a one-year festival / general release discrepancy only with
  // matching IDs. Never bridge more distant remakes through a middle year.
  for (const row of rows) {
    if (!row.idKey) continue;
    const span = years.get(row.idKey);
    const year = span && span[1] - span[0] <= 1 && /^\d{4}$/.test(row.year) ? span[0] : row.year;
    row.key = row.idKey + ':' + year;
    if (!byTitle.has(row.titleKey)) byTitle.set(row.titleKey, row.key);
    else if (byTitle.get(row.titleKey) !== row.key) byTitle.set(row.titleKey, null);
  }
  for (const { item, titleKey, year, key, idKey } of rows) {
    const homeKey = key || byTitle.get(titleKey) || titleKey;
    if (!groups.has(homeKey)) groups.set(homeKey, { homeKey, year, homeTitleKeys: new Set() });
    const group = groups.get(homeKey);
    if (idKey) group.homeIdKey = idKey;
    if (year < group.year) group.year = year;
    // An untagged row shared by conflicting IDs cannot safely link either.
    if (byTitle.get(titleKey) !== null || !key) group.homeTitleKeys.add(titleKey);
    index.set(item, group);
  }
  for (const group of groups.values()) group.homeTitleKeys = [...group.homeTitleKeys].sort();
  return index;
}
