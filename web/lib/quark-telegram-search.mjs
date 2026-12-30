import { validateUrl } from './network.mjs';
import { extractQuarkArticle, quarkPasswordDate, quarkSearchPageState, quarkSearchTitleVariants } from './quark-google-search.mjs';

// Each default has a readable, same-channel post containing Quark links.
// Search the first group with alternate titles as well as the original.
export const DEFAULT_QUARK_TELEGRAM_CHANNELS = Object.freeze([
  'Quark_Movies', 'WFYSFX03', 'panpansou', 'seedhub_pro', 'ucquark', 'QuarkFree', 'xvth5', 'mqte5',
  'wangpan_HD', 'jnjy_5', 'kkwpzy', 'quark_ziyuan',
  'kuakedongman', 'guoman4K', 'PanjClub', 'SharePanFilms', 'fcij5', 'jpnd5', 'yunpanNB', 'phzvip',
  'Netdisk_Movies', 'yunpanquark', 'quark_res', 'baicaoZY', 'tgsearchers7', 'yunpanx', 'yydf_hzl', 'alyp_17362',
  'Aliyun_4K_Movies', 'shareAliyun', 'dianying4k', 'WPpindao', 'Panzi88com', 'zh_vip', 'rbzhwpzy', 'CBduanju',
  'gokuapan', 'jxwpzy', 'TG654TG', 'yoyokuakeduanju', 'Q66Share', 'leoziyuan', 'wpan8', 'zdqxm'
]);
export const QUARK_TELEGRAM_CHANNELS = DEFAULT_QUARK_TELEGRAM_CHANNELS;
const MAX_BODY = 512 * 1024;
const channelNames = values => [...new Map((Array.isArray(values) ? values : []).slice(0, 128).filter(value => typeof value === 'string' && /^[a-z][a-z0-9_]{4,31}$/i.test(value)).map(value => [value.toLowerCase(), value])).values()];
const attribute = (value, name) => new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(value)?.slice(1).find(value => value !== undefined) || '';
const hasClass = (value, name) => attribute(value, 'class').split(/\s+/).includes(name);
const titleField = /(?:片名|标题|剧名|名称|(?:资源|影片|电影|剧集)名(?:称)?)/.source;
export const telegramTitlePrefix = new RegExp(String.raw`^(?:[\p{Extended_Pictographic}\uFE0F\u200D]\s*)*(?:[【\[]\s*${titleField}\s*[】\]]\s*[:：]?|${titleField}\s*[:：])\s*`, 'u');
const yearLine = /^(?:(?:[【\[]\s*(?:年份|年代)\s*[】\]]\s*[:：]?|(?:年份|年代)\s*[:：])\s*((?:19|20)\d{2})年?|[（(]\s*((?:19|20)\d{2})\s*[)）])$/;

// Some upstream gateways return their error or verification page with HTTP 200.
// Match the page heading, never a movie title or a phrase in an actual post.
const errorHeading = /^(?:[45]\d{2}[\s:–-]*)?(?:service (?:temporarily )?unavailable|bad gateway|gateway time-?out|internal server error|too many requests|access denied|forbidden|just a moment|captcha|(?:please )?verify (?:that )?you are (?:a )?human|服务(?:暂时?)?不可用|(?:请完成)?(?:安全|人机)验证)/i;
function unavailablePage(html) {
  const title = /<title\b[^>]*>([^<]*)/i.exec(html)?.[1] || '';
  if (errorHeading.test(title.trim())) return true;
  if (html.includes('tgme_widget_message_wrap')) return false;
  const opening = html.slice(0, 4096).replace(/<head\b[^>]*>[\s\S]*?<\/head>/i, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return quarkSearchPageState(html) === 'blocked' || errorHeading.test(opening);
}

const lineText = line => line.replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').trim();
// A channel roundup can separate films with a single line break. Preserve
// emoji markers for the article parser. A standalone quoted title also ends
// the previous film even when it lacks the year required for a match.
function roundupHeading(line) {
  const item = /^(?:\d{1,2}[.、)]\s*|(?=[🔥🎬🗄🎞📽《]))(.{1,300})$/u.exec(line)?.[1];
  if (!item) return;
  if (/^(?:[🔥🎬🗄🎞📽]\uFE0F?\s*)?《[^《》]{1,180}》$/u.test(item)
    || /^.{1,180}[（(](?:19|20)\d{2}[)）](?:\s*(?:[48]K|(?:720|1080|2160)P|HDR).*)?$/iu.test(item)) return item;
}

const downloadAction = /^点(?:击)?(?:这里|此)(?:下载|转存|保存|获取|查看)?$/;
const mediaTag = /^#(?:电影|电视剧|动漫|综艺)$/;
const editionPrefix = /^\[(?:[48]K|1080P)全规格(?:终极)?合集\]\s*(?=\[)/i;
const downloadPrefix = /^(?:🔗\uFE0F?\s*)?(?:夸克(?:网盘|云盘)?(?:链接|地址)?|下载(?:链接|地址)?|链接)\s*[:：]\s*/u;

// Treat neutral download buttons as resource labels, but never borrow a
// different film's button or turn a third-party redirect into a direct link.
function downloadButtons(raw, line) {
  if (!line.includes('点')) return raw;
  const action = line.replace(downloadPrefix, '').replace(/\s*(?:提取码|访问码|密码)\s*[:：]?\s*[a-z0-9]{1,16}$/i, '');
  return raw.replace(/(<a\b[^>]*>)([\s\S]*?)<\/a\s*>/gi, (anchor, tag, body) => {
    if (!downloadAction.test(lineText(body))) return anchor;
    if (!downloadAction.test(action) || !/^https:\/\/pan\.quark\.cn\/s\//i.test(attribute(tag, 'href'))) return '';
    return tag + '夸克链接</a>';
  });
}

function postSections(body) {
  const lines = body.replace(/<!--[\s\S]*?-->|<(script|style|template|noscript|svg)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(/<\/?strong\b[^>]*>/gi, '')
    .split(/<br\b[^>]*>|\r?\n/i);
  const labels = lines.map(lineText);
  const sections = [];
  for (const [index, label] of labels.entries()) {
    // Some channels place the category alone before a bracketed title.
    // Only the adjacent line can supply it. Preserve all years and titles.
    if (mediaTag.test(label)) continue;
    const tagged = mediaTag.test(labels[index - 1] || '');
    const line = tagged ? label.replace(editionPrefix, '') : label;
    if (!line && !sections.length) continue;
    const explicit = telegramTitlePrefix.test(line);
    const item = !explicit && roundupHeading(line);
    if (!sections.length || tagged || explicit || item) {
      if (sections.length >= 40) break;
      const year = yearLine.exec(labels[index + 1] || '');
      const heading = (item || line.replace(telegramTitlePrefix, '')) + (year ? ' (' + (year[1] || year[2]) + ')' : '');
      sections.push({ heading: year && yearLine.test(labels[index + 2] || '') ? '' : heading, lines: [] });
    }
    sections.at(-1).lines.push(downloadButtons(lines[index], line));
  }
  return sections;
}

function mergeRow(rows, row) {
  const url = new URL(row.url), key = url.pathname + url.hash, previous = rows.get(key);
  const codeDate = row[quarkPasswordDate] ?? row.publishedAt ?? 0, previousCodeDate = previous?.[quarkPasswordDate] ?? previous?.publishedAt ?? 0;
  const replace = !previous || url.searchParams.has('pwd') && (!new URL(previous.url).searchParams.has('pwd') || codeDate > previousCodeDate);
  const selected = { ...(replace ? row : previous) }, date = Math.max(row.publishedAt || 0, previous?.publishedAt || 0);
  if (new URL(selected.url).searchParams.has('pwd')) selected[quarkPasswordDate] = replace ? codeDate : previousCodeDate;
  if (date) selected.publishedAt = date;
  rows.set(key, selected);
}

function divs(html, name, limit = 100) {
  const found = [], tags = /<\/?div\b[^>]*>/gi;
  let tag;
  while ((tag = tags.exec(html)) && found.length < limit) {
    if (/^<\//.test(tag[0]) || !hasClass(tag[0], name)) continue;
    const start = tags.lastIndex; let depth = 1, end;
    while ((end = tags.exec(html))) {
      depth += /^<\//.test(end[0]) ? -1 : 1;
      if (!depth) { found.push({ attributes: tag[0], html: html.slice(start, end.index) }); break; }
    }
  }
  return found;
}

function publicPage(value, channels = DEFAULT_QUARK_TELEGRAM_CHANNELS) {
  try {
    const url = validateUrl(value);
    const match = /^\/(?:s\/)?([a-z][a-z0-9_]{4,31})(?:\/[1-9]\d{0,12})?\/?$/i.exec(url.pathname);
    const channel = match && channels.find(value => value.toLowerCase() === match[1].toLowerCase());
    return url.protocol === 'https:' && url.hostname === 't.me' && !url.port && channel ? { url, channel } : null;
  } catch { return null; }
}

export function inspectQuarkTelegramChannel(html, { url, channel } = {}) {
  const page = publicPage(url, channelNames([channel]));
  if (!page || !new RegExp(`^/s/${page.channel}/?$`, 'i').test(page.url.pathname) || typeof html !== 'string' || Buffer.byteLength(html) > MAX_BODY) return { readable: false, hasQuarkLinks: false };
  let readable = false, hasQuarkLinks = false;
  for (const post of divs(html, 'tgme_widget_message_wrap')) {
    const message = divs(post.html, 'tgme_widget_message', 1)[0];
    if (!new RegExp(`^${page.channel}/[1-9]\\d{0,12}$`, 'i').test(attribute(message?.attributes || '', 'data-post'))) continue;
    const body = divs(message.html, 'tgme_widget_message_text', 1)[0]?.html;
    if (!body?.trim()) continue;
    readable = true;
    const visible = body.replace(/<!--[\s\S]*?-->|<(?:script|style|template)\b[^>]*>[\s\S]*?<\/(?:script|style|template)\s*>/gi, '');
    const links = [...visible.matchAll(/<a\b([^>]*)>/gi)].map(match => attribute(match[1], 'href')).concat(visible.replace(/<[^>]*>/g, ' ').match(/https:\/\/pan\.quark\.cn\/s\/[^\s<>"'，。]+/gi) || []);
    if (links.some(link => { try { const target = validateUrl(link); return target.protocol === 'https:' && target.hostname === 'pan.quark.cn' && !target.port && /^\/s\/[a-z0-9]{6,32}\/?$/i.test(target.pathname); } catch { return false; } })) hasQuarkLinks = true;
  }
  return { readable, hasQuarkLinks };
}

export function extractQuarkTelegramResults(html, { url, title, aliases = [], year, now = Date.now(), channels = DEFAULT_QUARK_TELEGRAM_CHANNELS } = {}) {
  const rows = new Map(), page = publicPage(url, channelNames(channels)); let nextBefore;
  if (!page || typeof html !== 'string' || Buffer.byteLength(html) > MAX_BODY) return { rows: [], nextBefore };
  for (const post of divs(html, 'tgme_widget_message_wrap')) {
    const message = divs(post.html, 'tgme_widget_message', 1)[0];
    const id = new RegExp(`^${page.channel}/([1-9]\\d{0,12})$`, 'i').exec(attribute(message?.attributes || '', 'data-post'))?.[1];
    if (!id) continue;
    if (!nextBefore || Number(id) < Number(nextBefore)) nextBefore = id;
    const body = divs(message.html, 'tgme_widget_message_text', 1)[0]?.html;
    if (!body) continue;
    const postUrl = `https://t.me/${page.channel}/${id}`;
    const dateAnchor = [...message.html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)].find(match => attribute(match[1], 'href').toLowerCase() === postUrl.toLowerCase() && /<time\b/i.test(match[2]));
    const date = dateAnchor && /<time\b[^>]*>/i.exec(dateAnchor[2])?.[0] || '';
    const postRows = [];
    for (const { heading, lines } of postSections(body)) {
      if (!heading) continue;
      // Hand the complete URL to the shared validator. A truncated path or
      // overlong ID must not accidentally turn into a different valid share.
      const links = lines.join('<br/>').replace(/<a\b[^>]*>[\s\S]*?<\/a\s*>|<[^>]*>|https?:\/\/pan\.quark\.cn\/s\/[^\s<>"'，。；、）】)]+/gi, value => value.startsWith('<') ? value : `<a href="${value}">夸克链接</a>`);
      const result = extractQuarkArticle(`<article><h1>${heading}</h1>${links}${date}</article>`, { url: postUrl, title, aliases, year, requireYear: /^(?:19|20)\d{2}$/.test(String(year)), now });
      postRows.push(...result.rows);
      if (postRows.length >= 40) break;
    }
    for (const row of postRows.slice(0, 40)) mergeRow(rows, row);
  }
  return { rows: [...rows.values()].sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0)), nextBefore };
}

// Complete Telegram search pages signal older results with rel=prev. A
// canonical page without it is terminal. Fragments without this metadata
// retain the decreasing post-ID fallback. Never follow a supplied URL.
function olderPage(html, address, oldest) {
  if (!oldest) return;
  const end = html.slice(0, 65536).search(/<\/head>/i);
  if (end < 0) return;
  const head = html.slice(0, end);
  if (!/<head\b/i.test(head)) return;
  const requested = new URL(address);
  let canonical = false;
  for (const [tag] of head.matchAll(/<link\b[^<>]{1,4096}>/gi)) {
    const rel = attribute(tag, 'rel').toLowerCase(), href = attribute(tag, 'href');
    if (!href || !['canonical', 'prev'].includes(rel)) continue;
    let url;
    try { url = new URL(href.replace(/&amp;/gi, '&'), requested); } catch { continue; }
    if (url.origin !== requested.origin || url.username || url.password || url.hash
      || url.pathname.toLowerCase() !== requested.pathname.toLowerCase()
      || url.searchParams.get('q') !== requested.searchParams.get('q')
      || url.searchParams.size !== (url.searchParams.has('before') ? 2 : 1)) continue;
    if (rel === 'canonical') canonical = true;
    else if (url.searchParams.get('before') === oldest) return true;
  }
  if (canonical) return false;
}

export function createQuarkTelegramSearch({ channels = DEFAULT_QUARK_TELEGRAM_CHANNELS, resolveChannels } = {}) {
  const cache = new Map(), allowed = new Map(channelNames(channels).map(channel => [channel.toLowerCase(), channel]));
  let activeChannels = [...allowed.values()];
  return async function searchTelegramQuark(keyword, { aliases = [], year, page = 0, read, deadline, now = Date.now, signal, onResults } = {}) {
    const rows = new Map(), end = Math.min(Number.isFinite(deadline) ? deadline : Infinity, now() + 35_000);
    if (typeof keyword !== 'string' || !keyword.trim() || keyword.length > 1000 || typeof read !== 'function' || now() >= end) return [];
    signal?.throwIfAborted();
    const title = keyword.trim(), variants = quarkSearchTitleVariants(title);
    const alternate = (Array.isArray(aliases) ? aliases.slice(0, 10) : [])
      .filter(value => typeof value === 'string' && value.trim() && value.length <= 300 && !/[\u0000-\u001f\u007f]/.test(value))
      .map(value => value.trim());
    // Keep the first two lookups stable. Further batches can reach official
    // names even when punctuation has already used both slots.
    const official = [...new Set(alternate)].filter(name => !variants.includes(name)).slice(0, 2);
    const names = [...variants.slice(0, 2), ...official, ...variants.slice(2)].slice(0, 6);
    const key = JSON.stringify([title, names, year]);
    for (const [key, value] of cache) if (!value.users && value.expires <= now()) cache.delete(key);
    let entry = cache.get(key);
    if (!entry) {
      if (cache.size >= 32) {
        const idle = [...cache].find(([, value]) => !value.users);
        if (!idle) return Object.assign([], { reason: '公开频道搜索繁忙，请稍后重试' });
        cache.delete(idle[0]);
      }
      entry = { queries: [], failed: [], active: [], expires: now() + 120_000, users: 0, tail: Promise.resolve() };
      cache.set(key, entry);
    }
    const previous = entry.tail; let release, timer, onAbort, reason = '', pending = false, progress, interrupted;
    const gate = new Promise(resolve => { release = resolve; });
    entry.tail = previous.then(() => gate); entry.users++;
    try {
      interrupted = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('公开频道搜索超时')), Math.max(1, end - now()));
        onAbort = () => reject(signal.reason); signal?.addEventListener('abort', onAbort, { once: true });
      });
      await Promise.race([previous, interrupted]);
      signal?.throwIfAborted();
      if (now() >= end) return Object.assign([], { reason: '公开频道搜索超时' });
      let channels = activeChannels;
      if (typeof resolveChannels === 'function') {
        try {
          const discovered = await Promise.race([resolveChannels({ read, deadline: end, signal }), interrupted]);
          signal?.throwIfAborted();
          if (!Array.isArray(discovered)) throw new Error('公开频道目录格式不兼容');
          for (const channel of channelNames(discovered)) if (allowed.size < 128 && !allowed.has(channel.toLowerCase())) allowed.set(channel.toLowerCase(), channel);
          channels = activeChannels = channelNames(discovered).map(channel => allowed.get(channel.toLowerCase())).filter(Boolean);
        } catch (error) { signal?.throwIfAborted(); reason = '公开频道目录暂时无法更新'; }
      }
      const active = new Set(channels);
      const reset = !(Number(page) > 0) || entry.expires <= now() || !entry.queries.length;
      const queries = reset ? [] : entry.queries.map(value => ({ ...value })), failed = new Set(reset ? [] : entry.failed);
      for (const channel of active) if (!entry.active.includes(channel)) failed.delete(channel);
      for (const [index, name] of names.entries()) for (const channel of active) {
        if (!queries.some(query => query.channel === channel && query.name === name)) queries.push({ channel, name, index, depth: 0, before: undefined, exhausted: false, attempted: false });
      }
      const maximum = active.size === 1 ? Number(page) > 0 && reset ? 3 : Math.min(2, names.length) : 8;
      const available = () => queries.filter(query => active.has(query.channel) && !query.exhausted && !failed.has(query.channel));
      // Six batches cover 40 primary searches and eight alternate lookups.
      // A long discovered list must not crowd out the compact title or alias.
      const primary = new Set(channels.slice(0, 40));
      const snapshot = () => [...rows.values()].sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
      let readFailure = '', queueBlocked = false;
      const fetchQuery = async query => {
        const duration = Math.max(1, Math.min(3000, end - now())), controller = new AbortController();
        const abort = () => controller.abort(signal.reason), expire = () => controller.abort(new Error('公开频道搜索超时'));
        let timeout = setTimeout(expire, duration), queued = false;
        // Pool readers share two slots with the APIs. Only the overall deadline
        // runs in the queue. Standalone readers keep their immediate timeout.
        const deferTimer = () => {
          queued = true;
          clearTimeout(timeout);
          timeout = setTimeout(expire, Math.max(1, end - now()));
          return remaining => {
            queued = false;
            clearTimeout(timeout);
            timeout = setTimeout(expire, Math.min(duration, remaining));
          };
        };
        let onReadAbort;
        signal?.addEventListener('abort', abort, { once: true });
        const address = `https://t.me/s/${query.channel}?` + new URLSearchParams({ q: query.name, ...(query.before ? { before: query.before } : {}) });
        try {
          const result = await Promise.race([Promise.resolve().then(() => {
            signal?.throwIfAborted();
            return read(address, duration, MAX_BODY, end, controller.signal, deferTimer);
          }), new Promise((_, reject) => {
            onReadAbort = () => reject(controller.signal.reason);
            controller.signal.addEventListener('abort', onReadAbort, { once: true });
          })]);
          signal?.throwIfAborted();
          if (now() >= end) throw new Error('公开频道搜索超时');
          const resultUrl = typeof result === 'string' ? address : result?.url || address, final = publicPage(resultUrl, [query.channel]);
          if (!final) throw new Error('公开频道跳转不可用');
          const html = typeof result === 'string' ? result : result?.html;
          if (typeof html !== 'string' || Buffer.byteLength(html) > MAX_BODY || unavailablePage(html)) throw new Error('公开频道响应不可用');
          const parsed = extractQuarkTelegramResults(html, { url: resultUrl, title, aliases, year, now: now(), channels: [query.channel] });
          for (const row of parsed.rows) mergeRow(rows, row);
          query.attempted = true; query.depth++;
          query.older = olderPage(html, address, parsed.nextBefore);
          query.exhausted = !parsed.nextBefore || query.older === false || query.before !== undefined && Number(parsed.nextBefore) >= Number(query.before);
          if (!query.exhausted) query.before = parsed.nextBefore;
          if (parsed.rows.length && typeof onResults === 'function') onResults(snapshot());
        } catch (error) {
          signal?.throwIfAborted();
          if (queued) {
            // No request was sent. Leave this cursor available for "more".
            queueBlocked = true;
            reason = now() >= end ? '公开频道搜索排队超时' : '公开频道搜索排队繁忙，请稍后重试';
            return;
          }
          query.attempted = true; failed.add(query.channel);
          readFailure = /超时|timeout|timed out/i.test(error?.message || '') ? '公开频道搜索超时' : '公开频道暂时无法读取';
        } finally {
          clearTimeout(timeout); signal?.removeEventListener('abort', abort);
          controller.signal.removeEventListener('abort', onReadAbort);
        }
      };
      for (let requests = 0; requests < maximum && !queueBlocked && now() < end;) {
        signal?.throwIfAborted();
        const remaining = available();
        // A slow shared queue may leave no time for the final alias batch.
        // Reserve up to two waves on responsive channels, then resume breadth.
        const tried = queries.filter(query => !query.index && query.attempted && active.has(query.channel));
        const healthy = tried.filter(query => !failed.has(query.channel)).map(query => query.channel);
        const sample = new Set(healthy.slice(0, names.length > 2 ? 4 : 8));
        const early = new Set(tried.length >= 8 && end - now() <= 15000 ? healthy.slice(0, 2) : []);
        const rank = query => {
          // Explore one confirmed older page before speculative extra aliases.
          if (query.depth === 1 && query.older) return 0.5;
          if (query.depth) return query.depth * names.length + query.index;
          if (!query.index) return primary.has(query.channel) ? -3 : 0;
          if (query.index <= 2 && early.has(query.channel)) return query.index - 6;
          if (query.index <= 2 && sample.has(query.channel)) return query.index - 3;
          return query.index;
        };
        const first = Math.min(...remaining.map(rank)), wave = remaining.filter(query => rank(query) === first).slice(0, Math.min(2, maximum - requests));
        if (!wave.length) break;
        requests += wave.length;
        await Promise.all(wave.map(fetchQuery));
      }
      signal?.throwIfAborted();
      pending = available().length > 0;
      const current = queries.filter(query => active.has(query.channel));
      progress = { totalChannels: active.size, attemptedChannels: new Set(current.filter(query => query.attempted).map(query => query.channel)).size, totalQueries: current.length, attemptedQueries: current.filter(query => query.attempted).length, failedChannels: [...failed].filter(channel => active.has(channel)).length };
      // Failed channels are skipped on later pages. Use their saved state even
      // when no new read ran, without labelling a partial failure as an outage.
      if (!active.size) reason ||= '暂无可用的公开频道，请稍后重试';
      else if (progress.failedChannels === active.size) reason = readFailure || '公开频道暂时无法读取';
      else if (readFailure && now() >= end) reason = '公开频道搜索超时';
      entry.queries = queries; entry.failed = [...failed]; entry.active = channels; entry.expires = now() + 120_000;
    } catch (error) {
      signal?.throwIfAborted();
      reason = '公开频道搜索超时';
    } finally {
      clearTimeout(timer); signal?.removeEventListener('abort', onAbort); release(); entry.users--;
    }
    const results = [...rows.values()].sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
    if (reason) results.reason = reason;
    if (progress) { results.pending = pending; results.progress = progress; }
    return results;
  };
}

export const searchTelegramQuark = createQuarkTelegramSearch();
