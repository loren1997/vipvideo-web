import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { readText } from './network.mjs';
import { quarkSearchTitleVariants } from './quark-google-search.mjs';
import { telegramTitlePrefix } from './quark-telegram-search.mjs';

const SEARCH_URL = 'http://telegram-web:8765/search';
const LIMIT = 20;
const messages = {
  AUTH_REQUIRED: '请在夸克自动转存中重新登录 Telegram Web',
  FLOOD_WAIT: 'Telegram 暂时限制查询，请稍后再试',
  BUSY: 'Telegram Web 正在搜索其他资源，请稍后再试',
  TIMEOUT: 'Telegram Web 搜索超时，请继续搜索',
  UNAVAILABLE: 'Telegram Web 服务暂不可用，请稍后再试',
  BRIDGE_UNAVAILABLE: 'Telegram Web 归档连接暂不可用，请稍后再试',
  SEARCH_FAILED: 'Telegram Web 归档搜索暂时失败',
  BUDGET_EXHAUSTED: '本轮仅返回部分归档结果，可继续搜索',
  PAGINATION_FAILED: '归档列表暂未读完，可继续搜索',
};
const unavailable = '无法连接夸克自动转存的 Telegram Web 服务';
const invalid = 'Telegram Web 搜索响应格式不正确';
const status = (reason, rows = [], partial = false) => Object.assign(rows, { partial }, reason ? { reason } : {});

function archiveQueries(title, aliases, year) {
  const variants = quarkSearchTitleVariants(title);
  const names = new Set(variants.slice(0, 2));
  for (const value of (Array.isArray(aliases) ? aliases.slice(0, 10) : [])) {
    if (typeof value !== 'string' || value.length > 300 || /[\u0000-\u001f\u007f]/.test(value)) continue;
    const alias = value.trim();
    if (alias.length < 2 || !/\p{L}/u.test(alias) || /^(?:\/|@)|:\/\/|t\.me\//i.test(alias)) continue;
    names.add(alias);
    if (names.size >= Math.min(variants.length, 2) + 2) break;
  }
  for (const variant of variants.slice(2)) names.add(variant);
  if (year && title.length <= 295 && !title.includes(year)) names.add(title + ' ' + year);
  return [...names];
}

function archiveShare(value) {
  if (typeof value !== 'string' || value.length > 2048) return;
  let url;
  try { url = new URL(value.replace(/&amp;/gi, '&')); } catch { return; }
  if (url.origin !== 'https://pan.quark.cn' || url.username || url.password || !/^\/s\/[a-z0-9]{6,32}\/?$/i.test(url.pathname)) return;
  const codes = url.searchParams.getAll('pwd');
  if (codes.length > 1 || !/^[a-z0-9]{0,16}$/i.test(codes[0] || '')) return;
  // Never broaden an invalid folder link to the whole share or forward unrelated query fields.
  const folder = /^#\/list\/share\/(0|[a-f0-9]{32})\/?$/i.exec(url.hash)?.[1];
  if (url.hash && !folder) return;
  return url.origin + url.pathname.replace(/\/$/, '') + (codes[0] ? '?pwd=' + codes[0] : '') +
    (folder && folder !== '0' ? '#/list/share/' + folder.toLowerCase() : '');
}

function archiveDate(value) {
  if (typeof value === 'string' && value.length <= 100) {
    if (/^\d{10}(?:\d{3})?$/.test(value)) value = Number(value);
    else if (/^(?:\d{4}-\d{2}-\d{2}(?:[T\s]|$)|(?:[A-Za-z]{3},?\s+)?\d{1,2}\s+[A-Za-z]{3}\s+\d{4}(?:\s|$))/.test(value)) value = Date.parse(value);
  }
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function archiveResults(result) {
  if (typeof result?.success !== 'boolean' || result.data?.scope !== 'archived') return status(invalid);
  const reason = typeof result.code === 'string' && Object.hasOwn(messages, result.code) ? messages[result.code] : '';
  // Worker errors can be returned before the login state is known.
  if (result.code === 'AUTH_REQUIRED') return status(messages.AUTH_REQUIRED);
  if (result.data.authorized !== true) {
    if (!result.success && reason) return status(reason);
    return status(result.data.authorized === false ? messages.AUTH_REQUIRED : invalid);
  }
  if (result.partial !== undefined && typeof result.partial !== 'boolean') return status(invalid);
  const partial = result.partial === true;
  if (!partial && (!result.success || reason)) return status(reason || messages.SEARCH_FAILED);
  if (!Array.isArray(result.results)) return status(invalid);
  const rows = [];
  for (const row of result.results.slice(0, LIMIT)) {
    if (row?.source_type !== 'telegram_web' || typeof row.title !== 'string') continue;
    const url = archiveShare(row.url);
    const name = row.title.replace(/[\u0000-\u001f\u007f\s]+/gu, ' ').trim().replace(telegramTitlePrefix, '').slice(0, 240);
    if (name && url) rows.push({ name, url, publishedAt: archiveDate(row.datetime) });
  }
  if (result.results.length && !rows.length) return status(invalid);
  return status(partial ? reason || messages.BUDGET_EXHAUSTED : '', rows, partial);
}

export function createQuarkQasTelegramSearch({ tokenFile = process.env.QAS_TELEGRAM_TOKEN_FILE, request = httpRequest, readToken = readFile, now = Date.now } = {}) {
  if (!tokenFile) return undefined;
  const cursors = new Map();
  return async (title, { aliases, year, signal, deadline = now() + 27000 } = {}) => {
    signal?.throwIfAborted();
    const exact = typeof title === 'string' ? title.trim().slice(0, 300) : '';
    const budget = Math.min(25000, deadline - now() - 1000);
    if (!exact || budget < 1000) return status(messages.TIMEOUT);
    const date = /^(?:19|20)\d{2}$/.test(String(year)) ? String(year) : '';
    const names = archiveQueries(exact, aliases, date), key = JSON.stringify([names, date]);
    for (const [id, cursor] of cursors) if (cursor.expires <= now()) cursors.delete(id);
    const index = cursors.get(key)?.index ?? 0, query = names[index];
    const timeout = AbortSignal.timeout(budget + 1000);
    const searchSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response;
    try {
      let token;
      try { token = (await readToken(tokenFile, { encoding: 'utf8', signal: searchSignal })).trim(); }
      catch { searchSignal.throwIfAborted(); return status('Telegram Web 认证文件无法读取'); }
      searchSignal.throwIfAborted();
      if (!/^[a-f0-9]{64}$/.test(token)) return status('Telegram Web 认证文件无效');
      const body = JSON.stringify({ query, limit: LIMIT, timeout: budget / 1000 });
      response = await new Promise((resolve, reject) => {
        // Use a one-request direct agent so the shared credential never reaches a proxy.
        const outgoing = request(SEARCH_URL, { method: 'POST', agent: false, signal: searchSignal, headers: {
          authorization: 'Bearer ' + token, accept: 'application/json', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        } }, incoming => { incoming.on('error', () => {}); resolve(incoming); });
        outgoing.once('error', reject);
        outgoing.end(body);
      });
      if (response.statusCode === 401 || response.statusCode === 403) return status('Telegram Web 服务认证失败，请检查共享认证文件');
      if (response.statusCode === 429) return status(messages.FLOOD_WAIT);
      if (response.statusCode === 408 || response.statusCode === 504) return status(messages.TIMEOUT);
      if (response.statusCode !== 200) return status(unavailable);
      const rows = archiveResults(JSON.parse(await readText(response, 2 * 1024 * 1024)));
      searchSignal.throwIfAborted();
      // QAS may contact a bot. A different spelling must wait for another explicit click.
      if (!rows.reason && !rows.partial && names.length > 1) {
        cursors.delete(key);
        if (index + 1 < names.length) cursors.set(key, { index: index + 1, expires: now() + 120000 });
        if (cursors.size > 32) cursors.delete(cursors.keys().next().value);
      }
      return rows;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof SyntaxError) return status(invalid);
      return status(timeout.aborted ? messages.TIMEOUT : unavailable);
    } finally { response?.destroy(); }
  };
}
