import assert from 'node:assert/strict';
import test from 'node:test';
import { searchGoogleQuark } from '../lib/quark-google-search.mjs';
import * as webSearch from '../lib/quark-google-search.mjs';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createRequest, readText } from '../lib/network.mjs';

const title = '测试影片', time = Date.parse('2026-10-14T00:00:00Z');
test('year-first film labels preserve the actual release year and title boundaries', () => {
  const query = { title: '我,许可', year: '2026', requireYear: true };
  assert.equal(webSearch.classifyQuarkCandidate('2026年国产电影《我，许可》', query), 'matched');
  for (const title of ['2025年国产电影《我许可》', '2026年国产电影《我许可2》', '更新日期：2026年《我许可》']) {
    assert.equal(webSearch.classifyQuarkCandidate(title, query), 'unrelated');
  }
});
const link = (url, name = title + ' 夸克资源') => `<a href="${url}"><h3>${name}</h3></a>`;
const article = content => `<html><title>${title} 资源分享</title><article>${content}</article></html>`;
function fixture(search, pages = {}) {
  const calls = [];
  const read = async (url, duration, maxBytes, deadline) => {
    calls.push({ url, duration, maxBytes, deadline });
    const value = new URL(url).hostname === 'www.google.com' ? search : pages[url];
    if (value instanceof Error || value === undefined) throw value || new Error('unknown fixture');
    return value;
  };
  return { calls, read, now: () => time };
}

test('Google cooldown admits one SERP and bounds repeated restrictions until a ready response', () => {
  let current = time;
  const cooldown = webSearch.createGoogleSearchCooldown({ now: () => current });
  for (const duration of [60_000, 120_000, 240_000, 480_000, 900_000, 900_000]) {
    assert.equal(cooldown.acquire().allowed, true);
    assert.equal(cooldown.acquire().reason, 'busy');
    cooldown.blocked(); cooldown.release();
    const retryAt = current + duration;
    assert.deepEqual(cooldown.acquire(), { allowed: false, reason: 'cooldown', retryAt });
    current = retryAt - 1;
    assert.equal(cooldown.acquire().allowed, false);
    current++;
  }
  assert.equal(cooldown.acquire().allowed, true);
  current += 900_000;
  assert.equal(cooldown.acquire().reason, 'busy', 'an expired deadline does not admit another in-flight recovery');
  cooldown.ready(); cooldown.release();
  assert.equal(cooldown.acquire().allowed, true);
  cooldown.blocked(); cooldown.release();
  assert.equal(cooldown.acquire().retryAt, current + 60_000, 'ready Google results reset the backoff');
});

test('static Google restrictions share cooldown across films and preserve trusted HTTP status', async t => {
  for (const upstream of ['<title>安全验证</title>', 403, 429]) await t.test(String(upstream), async () => {
    let current = time, calls = 0;
    const cooldown = webSearch.createGoogleSearchCooldown({ now: () => current });
    const input = { now: () => current, cooldown, read: async () => {
      calls++;
      if (typeof upstream === 'number') throw Object.assign(new Error('private upstream body'), { httpStatus: upstream });
      return upstream;
    } };
    await assert.rejects(searchGoogleQuark(title, input), error => {
      assert.match(error.quarkPoolReason, /Google.*暂缓重试/);
      assert.equal(error.httpStatus, typeof upstream === 'number' ? upstream : undefined);
      assert.equal(JSON.stringify(error).includes('private upstream body'), false);
      return true;
    });
    const skipped = await searchGoogleQuark('另一影片', { ...input, page: 1 });
    assert.deepEqual(skipped, []); assert.match(skipped.reason, /暂缓重试/);
    assert.equal(calls, 1);
    current += 60_000;
    const rows = await searchGoogleQuark(title, { ...input, read: async () => { calls++; return link('https://pan.quark.cn/s/ready001'); } });
    assert.equal(rows.length, 1); assert.equal(calls, 2);
  });
});

test('static Google leaves the SERP gate before reading ordinary articles', async () => {
  const cooldown = webSearch.createGoogleSearchCooldown({ now: () => time });
  let started;
  const articleStarted = new Promise(resolve => { started = resolve; });
  let finish;
  const articleWait = new Promise(resolve => { finish = resolve; });
  const first = searchGoogleQuark(title, { now: () => time, cooldown, read: async url => {
    if (url.includes('google.com/search')) return link('https://posts.example/slow');
    started(); await articleWait; throw Object.assign(new Error('private article'), { httpStatus: 403 });
  } });
  await articleStarted;
  let secondReads = 0;
  const second = await searchGoogleQuark('另一影片', { now: () => time, cooldown, read: async () => { secondReads++; return link('https://pan.quark.cn/s/other001', '另一影片 夸克资源'); } });
  assert.equal(second.length, 1); assert.equal(secondReads, 1);
  finish(); await first;
  const permit = cooldown.acquire();
  assert.equal(permit.allowed, true, 'ordinary article HTTP 403 does not pause Google'); cooldown.release();
});

test('Google JS shells, timeouts and address guards do not count as search restrictions', async t => {
  for (const upstream of ['Please enable JavaScript to use Google Search.', Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), Object.assign(new Error('address denied'), { status: 403 })]) await t.test(String(upstream), async () => {
    const cooldown = webSearch.createGoogleSearchCooldown({ now: () => time });
    const input = fixture(upstream);
    await searchGoogleQuark(title, { ...input, cooldown }).catch(error => { assert.match(error.message, /Google 公开搜索暂不可用/); });
    assert.equal(cooldown.acquire().allowed, true); cooldown.release();
  });
  const first = fixture('<title>安全验证</title>'), second = fixture('<title>安全验证</title>');
  await assert.rejects(searchGoogleQuark(title, first));
  await assert.rejects(searchGoogleQuark(title, second));
  assert.equal(first.calls.length, 1); assert.equal(second.calls.length, 1, 'library calls without a supplied cooldown stay independent');
});

const roundupUrl = 'https://www.sina.cn/news/detail/1234567890123456.html';
const roundupQuery = { title: '八仙！', year: '2026' };
const roundup = '<title>多部影片资源</title><article>🔥遮天.HD4K 更180<br/>夸克：https://pan.quark.cn/s/before26<br/><br/>🔥八仙！ (2026)（1080P）【喜剧/动画/奇幻/冒险】<br/>百度：http://t.cn/Baidu001<br/>提取码：8888<br/>百度: http://t.cn/Baidu002 提取码: 8888<br/>夸克：http://t.cn/Quark001<br/><br/>🔥奥德赛（1080P）【历史/奇幻】<br/>夸克：http://t.cn/Other001<br/><br/></article>';

test('roundup extraction isolates a dated film block and only its explicitly labelled Quark link', async () => {
  const plain = webSearch.extractQuarkArticle(roundup, { ...roundupQuery, url: roundupUrl });
  assert.deepEqual(plain, { rows: [], matched: true }, 'the synchronous direct-link API keeps its original shape');
  const calls = [];
  const found = await webSearch.resolveQuarkArticle({ html: roundup, url: roundupUrl }, roundupQuery, {
    now: () => time, deadline: time + 5000,
    read: async (url, options) => { calls.push({ url, options }); return { url: 'https://pan.quark.cn/s/correct26', html: '' }; },
  });
  assert.deepEqual(calls.map(row => row.url), ['http://t.cn/Quark001']);
  assert.equal(found.rows.length, 1); assert.equal(found.rows[0].url, 'https://pan.quark.cn/s/correct26');
  assert.equal(found.rows[0].url.includes('8888'), false);
  assert.equal(webSearch.classifyQuarkCandidate(found.rows[0].name, roundupQuery), 'matched');
  assert.equal(calls[0].options.deadline, time + 1800);
  assert.equal(calls[0].options.signal.aborted, true, 'short-link work is released after resolution');
  assert.deepEqual(webSearch.extractQuarkArticle(roundup.replace('八仙！ (2026)', '八仙！ (2025)'), { ...roundupQuery, url: roundupUrl }), { rows: [], matched: false });
});

test('roundup canonical links stay inside the selected block even when the page title matches', () => {
  const html = roundup.replace('<title>多部影片资源</title>', '<title>八仙！ (2026) 夸克资源</title>')
    .replace('http://t.cn/Quark001', 'https://pan.quark.cn/s/selected26');
  assert.deepEqual(webSearch.extractQuarkArticle(html, { ...roundupQuery, url: roundupUrl }).rows.map(row => row.url), ['https://pan.quark.cn/s/selected26']);
  const ordinary = '<title>希望 (2026)</title><article><h1>希望 (2026)</h1><p>影片介绍</p><br/><br/><a href="https://pan.quark.cn/s/valid2026">夸克下载</a></article>';
  assert.deepEqual(webSearch.extractQuarkArticle(ordinary, { title: '希望', year: '2026', requireYear: true, url: roundupUrl }).rows.map(row => row.url), ['https://pan.quark.cn/s/valid2026']);
  const adjacent = '<article>🔥八仙！ (2026)<br/>夸克：http://t.cn/good001<br/>🔥八仙过海 (2026)<br/>夸克：http://t.cn/wrong01<br/><br/>🔥奥德赛<br/>夸克：http://t.cn/other01</article>';
  assert.deepEqual(webSearch.extractQuarkArticle(adjacent, { ...roundupQuery, url: roundupUrl, includeShortLinks: true }).shortLinks.map(row => row.url), ['http://t.cn/good001']);
  assert.deepEqual(webSearch.extractQuarkArticle(adjacent.replace('🔥八仙过海', '八仙过海'), { ...roundupQuery, url: roundupUrl, includeShortLinks: true }).shortLinks.map(row => row.url), ['http://t.cn/good001']);
});

test('hidden or recommended roundup blocks cannot establish the requested film scope', () => {
  const target = '🔥八仙！ (2026)<br/>夸克：http://t.cn/Quark001<br/><br/>';
  for (const attributes of ['hidden', 'hidden="false"', 'aria-hidden="true"', 'style="display:none"', 'style="visibility: hidden"', 'class="recommendations"']) {
    const html = '<title>影片列表</title><article><div ' + attributes + '>' + target + '</div>🔥其他影片 (2026)<br/>夸克：http://t.cn/Other001<br/><br/>🔥奥德赛<br/>夸克：http://t.cn/Other002<br/><br/></article>';
    assert.deepEqual(webSearch.extractQuarkArticle(html, { ...roundupQuery, url: roundupUrl }), { rows: [], matched: false }, attributes);
  }
});

test('short-link resolution accepts only an actual HTTPS canonical Quark final URL', async () => {
  for (const [url, html] of [
    ['http://pan.quark.cn/s/correct26', ''], ['https://pan.quark.cn.evil.example/s/correct26', ''],
    ['https://public.example/?url=https://pan.quark.cn/s/correct26', ''], ['http://127.0.0.1/private', ''],
    ['https://pan.quark.cn/other/correct26', ''], ['https://pan.quark.cn/s/correct26?token=secret', ''],
    ['https://pan.quark.cn/s/correct26', '<title>登录验证</title>'],
  ]) {
    const found = await webSearch.resolveQuarkArticle({ html: roundup, url: roundupUrl }, roundupQuery, {
      now: () => time, deadline: time + 5000, read: async () => ({ url, html }),
    });
    assert.deepEqual(found.rows, [], url);
  }
});

test('expired and cancelled short-link work cannot publish a late result', async () => {
  let clock = time, calls = 0;
  const found = await webSearch.resolveQuarkArticle({ html: roundup, url: roundupUrl }, roundupQuery, {
    now: () => clock, deadline: time + 100,
    read: async () => { calls++; clock += 101; return { url: 'https://pan.quark.cn/s/toolate26', html: '' }; },
  });
  assert.deepEqual(found.rows, []); assert.equal(calls, 1);
  const controller = new AbortController(); controller.abort(new Error('account-free test cancelled'));
  await assert.rejects(webSearch.resolveQuarkArticle({ html: roundup, url: roundupUrl }, roundupQuery, {
    now: () => time, deadline: time + 1000, signal: controller.signal, read: async () => { throw Error('must not read'); },
  }), /cancelled/);
});

test('Sina roundup SERP admission selects a strict dated heading rather than an arbitrary title substring', () => {
  const heading = '🔥其他电影 (2026) 夸克资源 🔥八仙！ (2026)（1080P） 🔥奥德赛';
  const results = webSearch.extractQuarkSearchResults(link(roundupUrl, heading), { ...roundupQuery });
  assert.equal(results.length, 1); assert.equal(results[0].name, '八仙！ (2026)（1080P）');
  for (const [url, name] of [
    [roundupUrl, heading.replace('八仙！ (2026)', '八仙！ (2025)')],
    [roundupUrl, heading.replace('八仙！ (2026)', '八仙！')],
    ['https://arbitrary.example/article', heading],
  ]) assert.deepEqual(webSearch.extractQuarkSearchResults(link(url, name), roundupQuery), []);
});

test('Sina roundup titles keep internal colons and never borrow the year of a neighbouring movie', () => {
  const query = { title: '生化危机:爆发夜', aliases: ['Resident Evil'], year: '2026' };
  for (const title of ['生化危机：爆发夜', '生化危机: 爆发夜', '生化危机 ： 爆发夜 Resident Evil']) {
    const wanted = title + '（2026）';
    const heading = '🔥前一部（2026）夸克 🔥' + wanted + ' 夸克 🔥后一部（2026）';
    const rows = webSearch.extractQuarkSearchResults(link(roundupUrl, heading), query);
    assert.deepEqual(rows.map(row => row.name), [wanted]);
  }
  for (const first of ['生化危机：爆发夜', '生化危机：爆发夜 (2025)', '生化危机：另一部 (2026)', '下载：生化危机：爆发夜（2026）']) {
    const heading = '🔥' + first + ' 夸克 🔥其他影片（2026）夸克';
    assert.deepEqual(webSearch.extractQuarkSearchResults(link(roundupUrl, heading), query), [], first);
  }
});

test('a colon in a film heading establishes its own block, including an adjacent unmarked film boundary', () => {
  const query = { title: '生化危机：爆发夜', year: '2026', url: roundupUrl };
  const html = '<title>生化危机：爆发夜（2026）</title><article>🔥上一部<br>夸克：https://pan.quark.cn/s/prev0001<br><br>'
    + '🔥生化危机: 爆发夜（2026）<br>夸克：<a href="https://pan.quark.cn/s/right001">生化危机：爆发夜（2026）</a>'
    + '<br>夸克：<a href="https://pan.quark.cn/s/wrong001">另一部：电影（2026）</a>'
    + '<br>夸克：<a href="https://pan.quark.cn/s/wrong002">生化危机：爆发夜（2021）</a>'
    + '<br>另一部：副标题（2026）<br>夸克：https://pan.quark.cn/s/next0001<br><br>'
    + '🔥后一部<br>夸克：https://pan.quark.cn/s/next0002</article>';
  assert.deepEqual(webSearch.extractQuarkArticle(html, query).rows.map(row => row.url), ['https://pan.quark.cn/s/right001']);
  assert.deepEqual(webSearch.extractQuarkArticle(html.replace('爆发夜（2026）<br>', '爆发夜（2025）<br>'), query).rows, []);
  const undated = '<title>生化危机：爆发夜（2026）</title><article>🔥生化危机：爆发夜<br>夸克：https://pan.quark.cn/s/old00001<br><br>🔥另一部：电影<br>夸克：https://pan.quark.cn/s/next0001</article>';
  assert.deepEqual(webSearch.extractQuarkArticle(undated, query).rows, []);
});

test('static search discovers a roundup and resolves only the selected short link within the shared budget', async () => {
  const f = fixture(link(roundupUrl, '🔥其他电影 (2026) 夸克资源 🔥八仙！ (2026)（1080P）'), {
    [roundupUrl]: roundup, 'http://t.cn/Quark001': { url: 'https://pan.quark.cn/s/static26', html: '' },
  });
  const found = await searchGoogleQuark('八仙！', { ...f, year: '2026', titleOnly: true, deadline: time + 10000 });
  assert.deepEqual(found.map(row => row.url), ['https://pan.quark.cn/s/static26']);
  assert.deepEqual(f.calls.filter(row => new URL(row.url).hostname === 't.cn').map(row => row.url), ['http://t.cn/Quark001']);
  assert.ok(f.calls.every(row => row.deadline === time + 10000));
});

test('one static search bounds short-link reads across all candidate articles', async () => {
  const urls = Array.from({ length: 6 }, (_, index) => 'https://public.example/roundup' + index);
  const f = fixture(urls.map(url => link(url, '八仙！ (2026) 夸克网盘')).join(''), {
    ...Object.fromEntries(urls.map(url => [url, roundup])),
    'http://t.cn/Quark001': { url: 'https://pan.quark.cn/s/limited26', html: '' },
  });
  const found = await searchGoogleQuark('八仙！', { ...f, year: '2026', titleOnly: true });
  assert.equal(found.length, 1);
  assert.equal(f.calls.filter(row => new URL(row.url).hostname === 't.cn').length, 4);
});

test('static short-link errors retain a fixed safe reason instead of claiming no share exists', async () => {
  const f = fixture(link(roundupUrl, '八仙！ (2026) 夸克网盘'), {
    [roundupUrl]: roundup, 'http://t.cn/Quark001': new Error('private upstream detail token=do-not-display'),
  });
  const found = await searchGoogleQuark('八仙！', { ...f, year: '2026', titleOnly: true });
  assert.equal(found.length, 0); assert.equal(found.reason, '公开短链接暂时无法读取');
  assert.ok(!found.reason.includes('do-not-display'));
});

test('short-link redirects keep existing public-DNS guards and never contact a private target', async () => {
  const contacted = [];
  const transport = (url, options, callback) => {
    const outgoing = new EventEmitter();
    outgoing.destroy = error => outgoing.emit('error', error);
    outgoing.end = () => queueMicrotask(() => {
      contacted.push(url.href);
      assert.ok(!Object.keys(options.headers || {}).some(key => /cookie|authorization/i.test(key)));
      const response = Object.assign(Readable.from(['']), { statusCode: 302, headers: { location: 'http://private.example/share' } });
      callback(response);
    });
    return outgoing;
  };
  const safe = createRequest({ lookup: async host => [{ address: host === 'private.example' ? '192.168.1.9' : '8.8.8.8', family: 4 }], httpRequest: transport, httpsRequest: transport });
  const found = await webSearch.resolveQuarkArticle({ html: roundup, url: roundupUrl }, roundupQuery, {
    deadline: Date.now() + 2000,
    read: async (url, { deadline, signal }) => {
      const response = await safe(url, { timeout: deadline - Date.now(), signal });
      return { url: response.finalUrl, html: await readText(response, 512 * 1024) };
    },
  });
  assert.deepEqual(contacted, ['http://t.cn/Quark001']);
  assert.deepEqual(found.rows, []); assert.equal(found.reason, '公开短链接暂时无法读取');
});

test('a short-link read that ignores its deadline is aborted and cannot publish late', async () => {
  let reading, requestedSignal;
  const started = Date.now();
  const work = webSearch.resolveQuarkArticle({ html: roundup, url: roundupUrl }, roundupQuery, {
    deadline: started + 60,
    read: async (url, { signal }) => { requestedSignal = signal; return new Promise(resolve => { reading = resolve; }); },
  });
  const found = await work;
  assert.deepEqual(found.rows, []); assert.equal(found.reason, '公开短链接暂时无法读取');
  assert.equal(requestedSignal.aborted, true); assert.ok(Date.now() - started < 1000);
  reading({ url: 'https://pan.quark.cn/s/toolate26', html: '' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(found.rows, []);
});

test('resource identity requires the primary title or a supplied alias and separates unnamed links', () => {
  const query = { title: '一路平安', aliases: ['Safe Journey'], year: '2026' };
  for (const [label, expected] of [
    ['【电影】一路平安 (2026) 4K HDR', 'matched'], ['Safe Journey (2026) 1080p', 'matched'],
    ['一路平安 · 页面日期 2025/10/14', 'matched'], ['一路平安 (2025) 1080p', 'unrelated'],
    ['一路超平安 (2026)', 'unrelated'], ['出入平安 (2026)', 'unrelated'], ['一路平安归来 (2026)', 'unrelated'],
    ['', 'unknown'], ['网盘资源链接', 'unknown'], ['未提供资源标题', 'unknown'],
  ]) assert.equal(webSearch.classifyQuarkCandidate(label, query), expected, label);
  assert.equal(webSearch.classifyQuarkCandidate('出入平安', { title: '平安' }), 'unrelated');
  assert.equal(webSearch.classifyQuarkCandidate('VITALITY (2017)', { title: '小丑回魂', aliases: ['IT'], year: '2017' }), 'unrelated');
  assert.equal(webSearch.classifyQuarkCandidate('遮天 动画持续更新至185集 全季合集2022-2026', { title: '遮天', year: '2023' }), 'matched');
  assert.equal(webSearch.classifyQuarkCandidate('遮天更新至185集2026年', { title: '遮天', year: '2023' }), 'matched');
  assert.equal(webSearch.classifyQuarkCandidate('银翼杀手2049 (2017)', { title: '银翼杀手 2049', year: '2017' }), 'matched');
});

test('a compact Chinese title and year require independent film-year evidence before matching a translated heading', () => {
  for (const [label, expected] of [
    ['希望2026 高清资源', 'matched'], ['希望 HOPE (2026) 夸克网盘', 'matched'],
    ['2026韩国电影希望Hope！科幻动作！k: 夸克网盘分享', 'matched'],
    ['希望 HOPE (2013) 夸克网盘', 'unrelated'], ['希望 HOPE 页面日期 2026/10/13', 'unrelated'],
    ['希望 HOPE 发布于2026', 'unrelated'], ['希望 HOPE (2013) 页面发布时间2026', 'unrelated'],
    ['希望归来 (2026)', 'unrelated'], ['希望 归来 (2026)', 'unrelated'], ['希望之歌 (2026)', 'unrelated'],
    ['希望：归来 (2026)', 'unrelated'], ['希望 HOPE RETURNS (2026)', 'unrelated'],
    ['希望 HOPE (2013) (2026)', 'unrelated'], ['其他电影介绍，希望 HOPE (2026)', 'unrelated'],
  ]) assert.equal(webSearch.classifyQuarkCandidate(label, { title: '希望2026' }), expected, label);
  assert.equal(webSearch.classifyQuarkCandidate('希望 HOPE (2026)', { title: '希望2026', year: '2013' }), 'unrelated');
  for (const title of ['2012', '1917']) assert.equal(webSearch.classifyQuarkCandidate(`${title} (2009)`, { title }), 'matched');
});

test('canonical Chinese titles accept only supplied English aliases joined in either order with one matching film year', () => {
  const query = { title: '希望', aliases: ['HOPE', '希望：末日血战', '湖浦港'], year: '2026' };
  for (const label of [
    '2026韩国电影希望Hope！科幻动作！k：夸克网盘分享',
    '希望HOPE(2026) （主演：黄政民/赵寅成/郑好娟）[韩国] [剧情/动作/科幻/惊悚/恐怖]1080p',
    '希望 HOPE (2026) 夸克网盘', 'HOPE希望（2026）1080p',
    '希望：末日血战HOPE (2026) 网盘',
  ]) assert.equal(webSearch.classifyQuarkCandidate(label, query), 'matched', label);
  for (const label of [
    '希望HOPE (2013) 夸克网盘', '希望HOPE (2013) 页面日期 2026/10/14',
    '希望HOPE (2013) (2026) 夸克网盘', '希望HOPE 页面发布时间2026',
    '希望HOPE 夸克网盘', '希望HOPE RETURNS (2026)', '希望HOPE归来 (2026)',
    '希望OTHER (2026)', '其他电影介绍，希望HOPE (2026)',
    '希望之歌HOPE (2026)', '2026电影绝望Hope夸克网盘',
  ]) assert.equal(webSearch.classifyQuarkCandidate(label, query), 'unrelated', label);
  assert.equal(webSearch.classifyQuarkCandidate('希望HOPE (2026)', { title: '希望', year: '2026' }), 'unrelated');
  assert.equal(webSearch.classifyQuarkCandidate('VITALITY (2017)', { title: '小丑回魂', aliases: ['IT'], year: '2017' }), 'unrelated');
  assert.equal(webSearch.classifyQuarkCandidate('一路超平安(2026)', { title: '一路平安', aliases: ['Safe Journey'], year: '2026' }), 'unrelated');
  assert.equal(webSearch.classifyQuarkCandidate('希望2026 HOPE', { title: '希望2026', aliases: ['HOPE'], year: '2026' }), 'matched');
  assert.equal(webSearch.classifyQuarkCandidate('希望HOPE (2026)', { title: '希望2026', aliases: ['HOPE'], year: '2026' }), 'matched');
  const resident = { title: '生化危机：爆发夜', aliases: ['Resident Evil', 'Resident Evil 0'], year: '2026' };
  for (const label of ['生化危机：爆发夜Resident Evil (2026) 4K', '生化危机：爆发夜Resident Evil 0（2026）夸克网盘']) assert.equal(webSearch.classifyQuarkCandidate(label, resident), 'matched', label);
  for (const label of ['生化危机：爆发夜Resident Evil (2021)', '生化危机：爆发夜Resident Evil Apocalypse (2026)']) assert.equal(webSearch.classifyQuarkCandidate(label, resident), 'unrelated', label);
});

test('Google SERP and article parsing retain the same canonical bilingual film instead of filtering its public post', async () => {
  const heading = '2026韩国电影希望Hope！科幻动作！k：夸克网盘分享';
  const query = { title: '希望', aliases: ['HOPE'], year: '2026' }, url = 'https://pd.qq.com/g/channel/post/public-post';
  const html = `<title>${heading}</title><meta itemprop="datePublished" content="2026-09-13T11:48:46+08:00"><main><p>${heading}</p><a href="https://pan.quark.cn/s/canonical1">夸克网盘分享</a></main>`;
  assert.deepEqual(webSearch.extractQuarkSearchResults(link(url, heading), { ...query, engine: 'Google' }).map(row => row.url), [url]);
  assert.deepEqual(webSearch.extractQuarkArticle(html, { ...query, url, now: time }), { matched: true, rows: [{ url: 'https://pan.quark.cn/s/canonical1', name: heading, publishedAt: Date.parse('2026-09-13T11:48:46+08:00') }] });
  const input = fixture(link(url, heading), { [url]: html });
  assert.deepEqual((await searchGoogleQuark('希望', { ...input, aliases: query.aliases, year: query.year, titleOnly: true })).map(row => row.url), ['https://pan.quark.cn/s/canonical1']);
});

test('the shared Google URL requests newest web results without imposing a publication date cutoff', () => {
  const url = new URL(webSearch.googleQueryUrl('希望2026 夸克 网盘'));
  assert.equal(url.origin, 'https://www.google.com'); assert.equal(url.pathname, '/search');
  assert.equal(url.searchParams.get('q'), '希望2026 夸克 网盘');
  assert.deepEqual([...url.searchParams.keys()], ['q', 'hl', 'tbs']);
  assert.equal(url.searchParams.get('tbs'), 'sbd:1');
  assert.equal(new URL(webSearch.googleQueryUrl('"希望" 2026 夸克 网盘')).searchParams.get('q'), '希望 2026 夸克 网盘');
});

test('exact title, official aliases and release year plan bounded search variants and later result pages', () => {
  assert.deepEqual(webSearch.quarkSearchQueries({ title: '希望2026', aliases: ['Hope', '호프'], year: '2026' }), ['"希望" 2026 夸克 网盘', '"Hope" 2026 夸克 网盘', '"호프" 2026 夸克 网盘', '"希望" 夸克']);
  assert.equal(webSearch.quarkSearchQueries({ title: '银翼杀手 2049', year: '2017' })[0], '"银翼杀手 2049" 2017 夸克 网盘');
  assert.equal(new URL(webSearch.googleQueryUrl('test', 2)).searchParams.get('start'), '20');
  assert.equal(new URL(webSearch.bingQueryUrl('test', 2)).searchParams.get('first'), '21');
});

test('trailing title punctuation adds a search variant while preserving C++ and internal punctuation', () => {
  const queries = webSearch.quarkSearchQueries({ title: '八仙！', year: '2026' });
  assert.ok(queries.includes('"八仙！" 2026 夸克 网盘'));
  assert.ok(queries.includes('"八仙" 2026 夸克 网盘'));
  for (const title of ['C++', 'C#', 'E.T.', '星际·穿越', 'I, Robot', '午后12:30']) {
    assert.deepEqual(webSearch.quarkSearchQueries({ title, year: '2026' }), [`"${title}" 2026 夸克 网盘`, `"${title}" 夸克`]);
  }
  assert.deepEqual(webSearch.quarkSearchTitleVariants('星际·穿越！？'), ['星际·穿越！？', '星际·穿越']);
  assert.deepEqual(webSearch.quarkSearchTitleVariants('C++!'), ['C++!', 'C++']);
  assert.deepEqual(webSearch.quarkSearchTitleVariants('仙！'), ['仙！'], 'a variant cannot broaden the query to one character');
});

test('Chinese separators keep the full title in at most four spellings, with compact second', () => {
  assert.deepEqual(webSearch.quarkSearchTitleVariants('我，许可'), ['我，许可', '我许可', '我,许可', '我 许可']);
  assert.deepEqual(webSearch.quarkSearchTitleVariants('我, 许可'), ['我, 许可', '我许可', '我，许可', '我 许可']);
  assert.deepEqual(webSearch.quarkSearchTitleVariants('星球：归途'), ['星球：归途', '星球归途', '星球:归途', '星球 归途']);
  assert.deepEqual(webSearch.quarkSearchTitleVariants('风、雨、雪'), ['风、雨、雪', '风雨雪', '风 雨 雪']);
  assert.deepEqual(webSearch.quarkSearchQueries({ title: '我,许可', year: 2026, aliases: ['Alias One', 'Alias Two', 'Too Many'] }),
    ['"我,许可" 2026 夸克 网盘', '"我许可" 2026 夸克 网盘', '"我，许可" 2026 夸克 网盘', '"我 许可" 2026 夸克 网盘', '"Alias One" 2026 夸克 网盘', '"Alias Two" 2026 夸克 网盘', '"我,许可" 夸克']);
});

test('Bing retries a failed HTML transport once on the RSS host and filters titles and years', async () => {
  const calls = [];
  let clock = time;
  const rows = await webSearch.searchBingQuark('我，许可', { page: 1, year: 2026, now: () => clock, deadline: time + 2100,
    read: async (url, duration) => {
      calls.push([url, duration]);
      if (calls.length === 1) {
        clock += duration;
        throw Object.assign(new Error('timeout'), { status: 504, quarkPoolReason: '搜索请求超时' });
      }
      return '<rss><channel>' + ['我许可 (2026)', '我许可 (2025)', '我许可续集 (2026)', '许可 (2026)'].map((name, i) =>
        '<item><title>' + name + '</title><link>https://pan.quark.cn/s/binghit' + i + '</link></item>').join('') + '</channel></rss>';
    } });
  const q = '"我，许可" 2026 夸克 网盘';
  assert.deepEqual(calls, [[webSearch.bingQueryUrl(q, 1), 1500], [webSearch.bingQueryUrl(q, 1, true), 600]]);
  assert.deepEqual(rows.map(row => row.url), ['https://pan.quark.cn/s/binghit0']);
});

test('Bing retains the first readable transport failure if RSS also fails or finds nothing', async () => {
  for (const empty of [true, false]) {
    const calls = [];
    await assert.rejects(webSearch.searchBingQuark('我，许可', { now: () => time, read: async url => {
      calls.push(new URL(url).hostname);
      if (calls.length === 1) throw Object.assign(new Error('ECONNRESET'), { status: 502, quarkPoolReason: '搜索服务连接中断' });
      if (empty) return '<rss><channel></channel></rss>';
      throw Object.assign(new Error('timeout'), { quarkPoolReason: '搜索请求超时' });
    } }), { quarkPoolReason: '搜索服务连接中断' });
    assert.deepEqual(calls, ['cn.bing.com', 'www.bing.com']);
  }
});

test('Bing does not issue another request on blocking responses, local cancellation or short budgets', async () => {
  for (const cause of [{ httpStatus: 403 }, { httpStatus: 429 }, { status: 403 }, { quarkPoolLocal: true }, { name: 'AbortError' }, 'captcha', 'deadline']) {
    let calls = 0;
    await assert.rejects(webSearch.searchBingQuark(title, { now: () => time, deadline: time + (cause === 'deadline' ? 499 : 10000), read: async () => {
      calls++;
      if (cause === 'captcha') return '<title>安全验证</title>';
      throw Object.assign(new Error('test'), cause);
    } }), /Bing 公开搜索暂不可用/);
    assert.equal(calls, 1, JSON.stringify(cause));
  }
});

test('Google and Bing find a punctuated short title through its search variant with strict year and title matching', async t => {
  for (const engine of ['Google', 'Bing']) await t.test(engine, async () => {
    const urls = [], expected = 'https://pan.quark.cn/s/punctuation26';
    const rows = await (engine === 'Google' ? searchGoogleQuark : webSearch.searchBingQuark)('八仙！', { titleOnly: true, year: '2026', now: () => time, read: async value => {
      const url = new URL(value), q = url.searchParams.get('q').replace(/^"([^"]+)"/, '$1'); urls.push(q);
      if (q !== '八仙 2026 夸克 网盘') return url.searchParams.has('format') ? '<rss><channel></channel></rss>' : '<title>Search</title>';
      const candidates = [[expected, '八仙 (2026) 夸克网盘'], ['https://pan.quark.cn/s/unrelated26', '八仙过海 (2026)'], ['https://pan.quark.cn/s/wrongyear26', '八仙 (2025)']];
      return engine === 'Google' ? candidates.map(([url, name]) => link(url, name)).join('') : '<ol>' + candidates.map(([url, name]) => `<li class="b_algo"><h2><a href="${url}">${name}</a></h2></li>`).join('') + '</ol>';
    } });
    assert.deepEqual(rows.map(row => row.url), [expected]);
    assert.ok(urls.includes('八仙 2026 夸克 网盘'));
  });
});

test('later query failures preserve partial unnamed shares without promoting their film identity', async t => {
  for (const engine of ['Google', 'Bing']) await t.test(engine, async () => {
    const expected = 'https://pan.quark.cn/s/partial26'; let reads = 0;
    const rows = await (engine === 'Google' ? searchGoogleQuark : webSearch.searchBingQuark)('八仙！', { titleOnly: true, year: '2026', now: () => time, read: async () => {
      if (++reads > 1) throw Object.assign(new Error('private Cookie=secret'), { quarkPoolReason: '搜索请求超时' });
      return engine === 'Google' ? link(expected, '夸克网盘') : `<li class="b_algo"><h2><a href="${expected}">夸克网盘</a></h2></li>`;
    } });
    assert.deepEqual(rows.map(row => row.url), [expected]);
    assert.equal(webSearch.classifyQuarkCandidate(rows[0].name, { title: '八仙！', year: '2026' }), 'unknown');
    assert.match(rows.reason, /搜索请求超时/);
    assert.doesNotMatch(rows.reason, /private|Cookie|secret/);
  });
});

test('a sanitized Google heading can retain only a same-origin opaque goto with verified film identity', () => {
  const query = { title: '希望', aliases: ['HOPE', '호프'], year: '2026', url: 'https://www.google.com/search?q=hope' };
  const jump = '/goto?url=' + 'A'.repeat(40);
  const heading = '【韩影】《希望HOPE (2026)》【1080P】【内嵌/内封中字】';
  const html = `<div class="MjjYud"><a class="zReHs" href="${jump}"><h3 class="LC20lb">${heading}</h3><cite>腾讯频道 https://pd.qq.com › post</cite></a></div>`;
  assert.deepEqual(webSearch.extractQuarkSearchResults(html, query), [{ url: 'https://www.google.com' + jump, name: heading, googleRedirect: true }]);
  for (const name of ['希望 HOPE (2013)', '希望 HOPE 页面日期 2026/10/14', '希望 HOPE', '希望之歌 (2026)', '其他电影 (2026)', '网盘分享']) {
    assert.deepEqual(webSearch.extractQuarkSearchResults(link(jump, name), query), [], name);
  }
  for (const value of ['/search?q=希望2026', '/sorry/index?url=' + 'A'.repeat(40), jump + '&extra=1', jump + '&url=duplicate', '/goto?url=https%3A%2F%2Fpublic.example%2Fpost', 'https://www.google.com.hk' + jump, 'http://www.google.com' + jump]) {
    assert.deepEqual(webSearch.extractQuarkSearchResults(link(value, heading), query), [], value.split('?')[0]);
  }
  const ordinary = 'https://www.google.com.evil.example' + jump;
  assert.deepEqual(webSearch.extractQuarkSearchResults(link(ordinary, heading), query), [{ url: ordinary, name: heading }]);
  assert.deepEqual(webSearch.extractQuarkSearchResults('<title>安全验证</title>' + html, query), []);
  assert.equal(webSearch.classifyQuarkCandidate('【韩影】《希望HOPE (2013)》', query), 'unrelated');
  assert.equal(webSearch.classifyQuarkCandidate('【韩影】《VITALITY (2017)》', { title: '小丑回魂', aliases: ['IT'], year: '2017' }), 'unrelated');
});

test('an exact Google heading without a year can resolve a safe goto but the article must prove the release year', async () => {
  const query = { title: '遮天 年番1', aliases: ['遮天第一季'], year: '2023' };
  const jump = 'https://www.google.com/goto?url=' + 'N'.repeat(40), heading = '遮天年番1全集高清下载';
  assert.deepEqual(webSearch.extractQuarkSearchResults(link(jump, heading), query), [{ url: jump, name: heading, googleRedirect: true }]);
  for (const title of ['遮天年番1 (2023) 全集高清下载', '遮天年番1 (2025) 全集高清下载', heading]) {
    const calls = [];
    const rows = await searchGoogleQuark(query.title, { ...query, titleOnly: true, now: () => time, read: async url => {
      calls.push(url);
      if (new URL(url).pathname === '/search') return { url, html: link(jump, heading) };
      assert.equal(url, jump);
      return { url: 'https://public.example/shrouding', html: `<title>${title}</title><main><h1>${title}</h1><a href="https://pan.quark.cn/s/series2023">夸克分享</a></main>` };
    } });
    assert.deepEqual(rows.map(row => row.url), title.includes('(2023)') ? ['https://pan.quark.cn/s/series2023'] : []);
    assert.equal(calls.filter(url => url === jump).length, 1);
  }
  for (const name of ['网盘资源', '其他影片 (2023)']) assert.deepEqual(webSearch.extractQuarkSearchResults(link(jump, name), query), []);
});

test('typed Next Flight resources keep each provider, film year and canonical share in the same active object', () => {
  const query = { title: '星际穿越', aliases: ['Interstellar'], year: '2014', requireYear: true, url: 'https://public.example/interstellar', now: time };
  const resource = { provider: 'quark', resourceType: 'cloud_share', status: 'active', title: '星际穿越.Interstellar.2014.2160p.BluRay.REMUX.HEVC.DTS-HD.MA.5.1', shareUrl: 'https://pan.quark.cn/s/next2014', accessCode: 'A1b2' };
  const records = [resource, ...[
    { provider: 'baidu' }, { resourceType: 'web_video' }, { status: 'cancelled' },
    { title: '其他电影 (2014)' }, { title: resource.title.replace('2014', '2015') }, { title: '星际穿越.Interstellar' },
    { shareUrl: 'http://pan.quark.cn/s/next2014' }, { shareUrl: 'https://public.example/redirect?url=https://pan.quark.cn/s/next2014' },
    { shareUrl: 'https://pan.quark.cn/redirect?url=https://pan.quark.cn/s/next2014' },
    { shareUrl: 'https://pan.quark.cn.evil.example/s/next2014' }, { shareUrl: 'https://pan.quark.cn/s/next2014#extra' },
    { shareUrl: 'https://pan.quark.cn/s/next2014?other=1' }, { shareUrl: 'https://pan.quark.cn/s/next2014?pwd=one&pwd=two' },
    { accessCode: 'bad code' }, { shareUrl: { href: resource.shareUrl } },
  ].map(overrides => ({ ...resource, ...overrides })),
  { provider: 'quark', resourceType: 'cloud_share', status: 'active', title: resource.title, nested: { shareUrl: resource.shareUrl } },
  { provider: 'quark', resources: [{ ...resource, provider: undefined }] }];
  const flight = '3d:I[1,[],"ResourcePanel"]\n3c:' + JSON.stringify(['$', '$L3d', null, { providers: [{ provider: 'quark', resources: records }] }]) + '\n';
  const script = `<script>self.__next_f.push(${JSON.stringify([1, flight])})</script>`;
  const html = '<title>星际穿越 (2014) - 影视资源</title><main><h1>星际穿越</h1></main>' + script;
  assert.deepEqual(webSearch.extractQuarkArticle(html, query).rows, [{ url: 'https://pan.quark.cn/s/next2014?pwd=A1b2', name: resource.title }]);
  assert.deepEqual(webSearch.extractQuarkArticle(html.replace('星际穿越 (2014) - 影视资源', '其他电影 (2014)'), query).rows, []);
  assert.deepEqual(webSearch.extractQuarkArticle(html.replace('星际穿越 (2014) - 影视资源', '星际穿越'), query).rows, []);
});

test('Next Flight React children wrappers preserve a resource at the observed ninth nesting level', () => {
  const query = { title: '星际穿越', aliases: ['Interstellar'], year: '2014', requireYear: true, url: 'https://public.example/interstellar', now: time };
  const resource = { provider: 'quark', resourceType: 'cloud_share', status: 'active', title: '星际穿越.Interstellar.2014.2160p', shareUrl: 'https://pan.quark.cn/s/wrapped14' };
  const panel = ['$', '$L3c', null, { providers: [{ provider: 'quark', resources: [resource] }] }];
  const wrapped = ['$', 'div', null, { children: [[['$', 'h2', null, { children: '影片资源' }], panel]] }];
  const flight = '3c:I[1,[],"ResourcePanel"]\n3a:' + JSON.stringify(wrapped) + '\n';
  const html = '<title>星际穿越 (2014)</title><main><h1>星际穿越</h1></main>' + `<script>self.__next_f.push(${JSON.stringify([1, flight])})</script>`;
  assert.deepEqual(webSearch.extractQuarkArticle(html, query).rows, [{ url: resource.shareUrl, name: resource.title }]);
});

test('Next hydration accepts only JSON push arguments and remains within body, depth and traversal budgets', t => {
  const query = { title: '星际穿越', aliases: ['Interstellar'], year: '2014', requireYear: true, url: 'https://public.example/interstellar', now: time };
  const resource = { provider: 'quark', resourceType: 'cloud_share', status: 'active', title: '星际穿越.Interstellar.2014.2160p', shareUrl: 'https://pan.quark.cn/s/bounds14' };
  const frame = 'a:' + JSON.stringify(resource) + '\n', payload = JSON.stringify([1, frame]);
  const head = '<title>星际穿越 (2014)</title><main><h1>星际穿越</h1></main>';
  const script = value => `<script>self.__next_f.push(${JSON.stringify([1, value])})</script>`;
  let deep = resource;
  for (let depth = 0; depth < 13; depth++) deep = { child: deep };
  const wide = Array.from({ length: 100 }, () => Array(100).fill(0));
  globalThis.__quarkHydrationExecuted = false;
  t.after(() => { delete globalThis.__quarkHydrationExecuted; });
  for (const body of [
    `<script>self.__next_f.push(eval(${JSON.stringify(payload)}))</script>`,
    `<script>self.__next_f.push([1,${JSON.stringify(frame)}+""])</script>`,
    `<script>self.__next_f.push(${payload});globalThis.__quarkHydrationExecuted=true;</script>`,
    `<script>const arbitrary=${JSON.stringify(resource)};</script>`,
    script('a:' + JSON.stringify(deep) + '\n'),
    script('a:' + JSON.stringify(wide) + '\n' + frame),
    script('a:null\n'.repeat(128) + frame),
    '<script>const unrelated=1;</script>'.repeat(80) + script(frame),
    'x'.repeat(512 * 1024) + script(frame),
  ]) assert.deepEqual(webSearch.extractQuarkArticle(head + body, query).rows, []);
  assert.equal(globalThis.__quarkHydrationExecuted, false);
  assert.equal(webSearch.extractQuarkArticle(head + script(frame), query).rows.length, 1);
});

test('title continuations cannot hide behind punctuation or spaces before the correct year', () => {
  const query = { title: '希望', aliases: ['Hope'], year: 2026, requireYear: true };
  for (const title of ['Hope Returns (2026)', 'Hope - Returns (2026)', 'Hope: Another Film (2026)', 'Hope - 2 (2026)']) {
    assert.equal(webSearch.classifyQuarkCandidate(title, query), 'unrelated', title);
  }
  for (const title of ['Hope (2026) 1080P 夸克网盘', '【韩影】《希望HOPE (2026)》【1080P】【中字】', '2026韩国电影希望Hope！科幻动作！', '希望 - 4K (2026) 高清资源', '希望 WEB-DL (2026)', '希望 S01E185 (2026)']) {
    assert.equal(webSearch.classifyQuarkCandidate(title, query), 'matched', title);
  }
});

test('static Google goto follows the real safe transport final URL and rejects private redirect DNS', async () => {
  const jump = 'https://www.google.com/goto?url=' + 'B'.repeat(40), publicUrl = 'https://public.example/posts/hope';
  for (const privateRedirect of [false, true]) {
    const calls = [], dns = [], finalUrl = privateRedirect ? 'https://private.example/posts/hope' : publicUrl;
    const request = createRequest({ lookup: async host => { dns.push(host); return [{ address: host === 'private.example' ? '10.0.0.2' : '8.8.8.8', family: 4 }]; }, httpsRequest: (url, options, callback) => {
      const outgoing = new EventEmitter(); outgoing.destroy = error => queueMicrotask(() => outgoing.emit('error', error));
      outgoing.end = () => queueMicrotask(() => options.lookup(url.hostname, { all: true }, (error, addresses) => {
        assert.equal(error, null); assert.equal(addresses[0].address, '8.8.8.8'); calls.push(url.href);
        const redirect = url.href === jump;
        const body = redirect ? '' : url.hostname === 'www.google.com' ? link(jump, '【韩影】希望 HOPE (2026) 夸克网盘') : '<title>希望 HOPE (2026) 夸克网盘</title><main><a href="https://pan.quark.cn/s/gotovalid">夸克网盘分享</a></main>';
        const response = Object.assign(Readable.from([Buffer.from(body)]), { statusCode: redirect ? 302 : 200, headers: redirect ? { location: finalUrl } : {} });
        outgoing.emit('response', response); callback(response);
      })); return outgoing;
    } });
    const rows = await searchGoogleQuark('希望', { aliases: ['HOPE'], year: '2026', titleOnly: true, now: () => time, read: async (url, duration, maxBytes) => {
      const response = await request(url, { timeout: duration });
      try { return { html: await readText(response, maxBytes), url: response.finalUrl }; } finally { response.destroy(); }
    } });
    assert.deepEqual(rows.map(row => row.url), privateRedirect ? [] : ['https://pan.quark.cn/s/gotovalid']);
    assert.deepEqual(calls.map(value => new URL(value).hostname), privateRedirect ? ['www.google.com', 'www.google.com'] : ['www.google.com', 'www.google.com', 'public.example']);
    assert.ok(dns.includes(privateRedirect ? 'private.example' : 'public.example'));
  }
});

test('goto articles need an external final URL and matching content, including legacy string readers', async () => {
  const jump = 'https://www.google.com/goto?url=' + 'C'.repeat(40), heading = '希望 HOPE (2026) 夸克资源';
  const content = '<title>希望 HOPE (2026) 夸克资源</title><main><a href="https://pan.quark.cn/s/finalurl1">夸克下载</a></main>';
  for (const response of [content, { html: content }, { url: jump, html: content }, { url: 'https://accounts.google.com/login', html: content }, { url: 'http://127.0.0.1/post', html: content }, { url: 'https://public.example/post', html: '<title>希望 HOPE (2013)</title>' + content.replace(/希望 HOPE \(2026\)/g, '希望 HOPE (2013)') }, { url: 'https://public.example/post', html: content.replace(/希望 HOPE \(2026\)/g, '希望') }, { url: 'https://public.example/post', html: '<title>登录</title>' + content }]) {
    const rows = await searchGoogleQuark('希望', { aliases: ['HOPE'], year: '2026', titleOnly: true, now: () => time, read: async url => url.includes('/search?') ? link(jump, heading) : response });
    assert.deepEqual(rows, []);
  }
});

test('Chinese Bing only trusts result headings, unwraps safe tracking targets and ignores navigation and snippet share links', () => {
  const encode = url => 'https://www.bing.com/ck/a?u=a1' + Buffer.from(url).toString('base64url');
  const block = (url, heading) => `<li class="b_algo"><h2><a href="${encode(url)}">${heading}</a></h2><p>2026-10-14</p></li>`;
  const raw = `<nav><a href="https://nav.example/">希望 2026 夸克</a></nav><ol>` +
    block('https://posts.example/correct', '2026韩国恐怖片《希望》夸克网盘') +
    block('http://127.0.0.1/secret', '希望 (2026) 资源') +
    block('https://user:password@posts.example/secret', '希望 (2026) 资源') +
    block('https://posts.example/wrong', '希望 (2013) 网盘') + '</ol>';
  assert.deepEqual(webSearch.extractQuarkSearchResults(raw, { engine: 'Bing', title: '希望', year: '2026' }), [{ url: 'https://posts.example/correct', name: '2026韩国恐怖片《希望》夸克网盘' }]);
  const rss = '<rss><channel><item><title>希望 (2026) 夸克网盘</title><link>https://posts.example/correct</link><description>相关推荐其他电影 https://pan.quark.cn/s/unrelated1</description></item></channel></rss>';
  assert.deepEqual(webSearch.extractQuarkSearchResults(rss, { engine: 'Bing', title: '希望', year: '2026' }).map(row => row.url), ['https://posts.example/correct']);
});

test('article links at the end accept generic action labels without borrowing recommendation dates', () => {
  const html = '<title>希望 (2026) 夸克网盘</title><script type="application/ld+json">{"headline":"其他电影","datePublished":"2026-10-14"}</script>' +
    '<article><h1>希望 (2026)</h1>' + '<p>正文介绍</p>'.repeat(100) +
    '<a href="https://pan.quark.cn/s/lastlink1">点击这里获取</a> 提取码：AB12</article><nav><time datetime="2026-10-14"></time><a href="https://pan.quark.cn/s/wrong123">希望 2026</a></nav>';
  assert.deepEqual(webSearch.extractQuarkArticle(html, { url: 'https://posts.example/hope', title: '希望', year: '2026', now: time }), { matched: true, rows: [{ url: 'https://pan.quark.cn/s/lastlink1?pwd=AB12', name: '希望 (2026) 夸克网盘' }] });
});

test('a verified film heading can identify multiple edition links or an exact undated title', () => {
  const options = { url: 'https://posts.example/movie', title: '我,许可', year: '2026', requireYear: true };
  const name = '我，许可（2026）';
  const labels = ['4K版', '【4K WEB-DL】', '1080P 高码率', '2160p 杜比视界', '资源1', '链接二', '我许可'];
  const rows = labels.map((_, i) => ({ url: 'https://pan.quark.cn/s/edition' + i, name }));
  const html = `<article><h1>${name}</h1>` + labels.map((label, i) => `<p><a href="${rows[i].url}">${label}</a></p>`).join('') + '</article>';
  assert.deepEqual(webSearch.extractQuarkArticle(html, options).rows, rows);
  for (const label of labels) assert.equal(webSearch.classifyQuarkCandidate(label, options), 'unrelated', label);
});

test('edition labels cannot establish film identity, override a year or cross to another heading', () => {
  const options = { url: 'https://posts.example/movie', title: '我,许可', year: '2026', requireYear: true };
  const extract = (header, label, query = options) => webSearch.extractQuarkArticle(`<article>${header}<a href="https://pan.quark.cn/s/edition1">${label}</a></article>`, query).rows;
  const heading = '<h1>我，许可（2026）</h1>';
  for (const label of ['我，许可（2025）', '另一影片 4K版', '我，许可2', 'WXK', '1080P 2025', '4K续集']) {
    assert.deepEqual(extract(heading, label), [], label);
  }
  for (const header of ['', '<h1>我许可</h1>', '<h1>我许可（2025）</h1>', heading + '<h2>另一影片（2026）</h2>', heading + '<h2>我许可（2025）</h2>']) {
    assert.deepEqual(extract(header, '4K版'), [], header);
  }
  for (const next of ['<p>其他影片（2026）</p>', '我许可（2025）<br>', '另一影片：', '其他我，许可（2026）<br>']) {
    const prior = '<a href="https://pan.quark.cn/s/first001">1080P版</a><br>';
    assert.deepEqual(extract(heading + prior + next, '4K版').map(row => row.url), ['https://pan.quark.cn/s/first001'], next);
  }
  assert.deepEqual(extract('<h1>我许可</h1>', '4K版', { ...options, requireYear: false }), []);
});

test('rendered Tencent post headings and labeled body hyperlinks bind the expected film to the actual share href', async () => {
  const name = '2026韩国电影希望Hope！科幻动作！k: 夸克网盘分享';
  const url = 'https://pd.qq.com/post/123456789', query = { title: '希望2026', now: time };
  const search = `<a href="${url}"><span>腾讯频道</span><h3>${name}</h3></a>`;
  assert.deepEqual(webSearch.extractQuarkSearchResults(search, query), [{ url, name }]);
  const html = `<title>腾讯频道</title><meta property="article:published_time" content="2026-10-13T12:00:00+08:00"><article><p><a href="https://pan.quark.cn/s/hope2026?utm_source=post">${name}</a> 提取码：A1B2</p><h2>其他电影</h2><a href="https://pan.quark.cn/s/wrong2026">夸克下载</a></article>`;
  const expected = { rows: [{ url: 'https://pan.quark.cn/s/hope2026?pwd=A1B2', name, publishedAt: Date.parse('2026-10-13T12:00:00+08:00') }], matched: true };
  assert.deepEqual(webSearch.extractQuarkArticle(html, { ...query, url }), expected);
  const input = fixture(search, { [url]: html });
  assert.deepEqual(await searchGoogleQuark('希望2026', input), expected.rows);
  const noTitle = `<title>腾讯频道</title><article><p>2026-10-13发布</p><a href="https://pan.quark.cn/s/hope2026">夸克下载</a></article>`;
  assert.deepEqual(webSearch.extractQuarkArticle(noTitle, { ...query, url }), { rows: [], matched: false });
});

test('Tencent post datePublished metadata and generic hyperlinks work at different positions within the actual main-body structure', () => {
  const name = '2026韩国电影希望Hope！科幻动作！k：[链接] 夸克网盘分享｜影视资源库｜腾讯频道';
  const query = { title: '希望2026', year: '2026', url: 'https://pd.qq.com/g/channel/post/public-post', now: time };
  for (const before of ['', '<div class="post-banner">公开帖子</div>', '<section><div>电影说明</div><div>分享请遵守频道规则</div></section>']) {
    const html = `<title>${name}</title><meta property="og:title" content="${name}"><meta itemprop="datePublished" content="2026-09-13T11:48:46+08:00"><main>${before}<div class="feed-content"><div class="short-textcontent-container-right"><span class="feed-detail-text">2026韩国电影希望Hope！科幻动作！k：</span><span class="link-container"><object class="object-height"><a href="https://pan.quark.cn/s/public123" class="link" rel="ugc nofollow">夸克网盘分享</a></object></span></div></div><div class="feed-info__detail__time">2026-09-13</div></main>`;
    assert.deepEqual(webSearch.extractQuarkArticle(html, query), {
      rows: [{ url: 'https://pan.quark.cn/s/public123', name, publishedAt: Date.parse('2026-09-13T11:48:46+08:00') }], matched: true,
    });
  }
});

test('nested recommendations cannot supply a body title, share or publication date', () => {
  const query = { title, url: 'https://posts.example/movie', now: time };
  const recommendation = `<section class="recommendations"><section><h1>${title}</h1></section><time datetime="2026-10-14"></time>${link('https://pan.quark.cn/s/related123', '夸克下载')}</section>`;
  assert.deepEqual(webSearch.extractQuarkArticle(`<title>影视分享站</title><main>${recommendation}<p>其他电影</p></main>`, query), { rows: [], matched: false });
  assert.deepEqual(webSearch.extractQuarkArticle(article(`${recommendation}<time datetime="2026-10-12"></time>${link('https://pan.quark.cn/s/correct123', '夸克下载')}`), query), {
    rows: [{ url: 'https://pan.quark.cn/s/correct123', name: title + ' 资源分享', publishedAt: Date.parse('2026-10-12') }], matched: true,
  });
});

test('a main film article cannot lend its title to recommendations or another film plain-text share', async () => {
  const input = fixture(link('https://posts.example/movie'), { 'https://posts.example/movie': article(`
    ${link('https://pan.quark.cn/s/correct123', '夸克下载')}
    <p>其他电影：https://pan.quark.cn/s/wrong12345</p>
    <section class="related"><h2>其他电影推荐</h2>${link('https://pan.quark.cn/s/related123', '夸克下载')}</section>`),
  });
  assert.deepEqual((await searchGoogleQuark(title, input)).map(row => row.url), ['https://pan.quark.cn/s/correct123']);
});

test('web search distinguishes unindexed titles, unreadable articles and pages without share links', async () => {
  const missing = fixture('<title>Google</title><p>No matching documents</p>');
  assert.match((await searchGoogleQuark(title, missing)).reason, /未找到.*公开网页/);
  const unreadable = fixture(link('https://posts.example/movie'), { 'https://posts.example/movie': Object.assign(new Error(), { quarkPoolReason: '搜索请求超时' }) });
  assert.match((await searchGoogleQuark(title, unreadable)).reason, /资源网页.*超时/);
  const withoutLinks = fixture(link('https://posts.example/movie'), { 'https://posts.example/movie': article('<p>电影介绍</p>') });
  assert.match((await searchGoogleQuark(title, withoutLinks)).reason, /已读取.*未找到.*分享/);
  const javascript = fixture('<title>Google Search</title><noscript><a href="/httpservice/retry/enablejs">Please enable JavaScript to use Google Search.</a></noscript>');
  assert.match((await searchGoogleQuark(title, javascript)).reason, /JavaScript.*未能读取/);
});

test('Google requests newest results without a date cutoff, following only ten first-level results', async () => {
  const ids = Array.from({ length: 11 }, (_value, index) => index + 1);
  const pages = Object.fromEntries(ids.map(id => [`https://posts.example/${id}`, article(link(`https://pan.quark.cn/s/abcdef${id}`))]));
  const input = fixture([
    link('/url?q=' + encodeURIComponent('https://posts.example/1')),
    link('/url?url=' + encodeURIComponent('https://posts.example/2')),
    ...ids.slice(2).map(id => link(`https://posts.example/${id}`)),
  ].join(''), pages);
  const rows = await searchGoogleQuark(title, input);
  assert.equal(rows.length, 10); assert.equal(input.calls.length, 11);
  const query = new URL(input.calls[0].url);
  assert.equal(query.origin, 'https://www.google.com'); assert.equal(query.pathname, '/search');
  assert.equal(query.searchParams.get('q'), `${title} 夸克 网盘`); assert.equal(query.searchParams.get('tbs'), 'sbd:1'); assert.equal(query.searchParams.has('udm'), false); assert.equal(query.searchParams.has('num'), false);
  assert.deepEqual(input.calls.slice(1).map(call => call.url), ids.slice(0, 10).map(id => `https://posts.example/${id}`));
  for (const call of input.calls) { assert.equal(call.maxBytes, 512 * 1024); assert.equal(call.deadline, time + 10000); assert.ok(call.duration <= 2000); }
  assert.equal(input.calls[0].duration, 1500);
});

test('the ninth static article can supply the verified share after eight empty or failed candidates', async t => {
  for (const engine of ['Google', 'Bing']) await t.test(engine, async () => {
    const readPages = [], expected = 'https://pan.quark.cn/s/ninth2026';
    const rows = await (engine === 'Google' ? searchGoogleQuark : webSearch.searchBingQuark)('八仙！', { titleOnly: true, year: '2026', now: () => time, read: async value => {
      const url = new URL(value);
      if (url.hostname.endsWith('.google.com') || url.hostname.endsWith('.bing.com')) {
        return Array.from({ length: 11 }, (_value, index) => {
          const id = index + 1, href = `https://posts.example/${id}`, name = '八仙！ (2026) 夸克资源';
          return engine === 'Google' ? link(href, name) : `<li class="b_algo"><h2><a href="${href}">${name}</a></h2></li>`;
        }).join('');
      }
      const id = Number(url.pathname.slice(1)); readPages.push(id);
      if (id < 9 && id % 2) throw new Error('fixture HTTP 403');
      return `<title>八仙！ (2026)</title><article><h1>八仙！ (2026)</h1>${id === 9 ? link(expected, '八仙 (2026) 夸克网盘') : '<p>暂无分享链接</p>'}</article>`;
    } });
    assert.deepEqual(rows.map(row => row.url), [expected]);
    assert.deepEqual(readPages, Array.from({ length: 10 }, (_value, index) => index + 1));
    assert.ok(!readPages.includes(11));
  });
});

test('generic search candidates do not suppress a later resource query or fill all article slots', async t => {
  for (const engine of ['Google', 'Bing']) await t.test(engine, async () => {
    const queries = [], articles = [], expected = 'https://pan.quark.cn/s/variant2026';
    const rows = await (engine === 'Google' ? searchGoogleQuark : webSearch.searchBingQuark)('八仙!', { titleOnly: true, year: '2026', now: () => time, read: async value => {
      const url = new URL(value);
      if (url.hostname.endsWith('.google.com') || url.hostname.endsWith('.bing.com')) {
        const q = url.searchParams.get('q').replace(/^"([^"]+)"/, '$1'); queries.push(q);
        const candidates = q === '八仙! 夸克' ? [['https://posts.example/resource', '八仙 (2026) 夸克网盘资源']]
          : Array.from({ length: 10 }, (_value, index) => [`https://posts.example/generic${index}`, '八仙 (2026) 电影介绍']);
        return candidates.map(([href, title]) => engine === 'Google' ? link(href, title) : `<li class="b_algo"><h2><a href="${href}">${title}</a></h2></li>`).join('');
      }
      articles.push(url.pathname);
      return `<title>八仙 (2026)</title><article><h1>八仙 (2026)</h1>${url.pathname === '/resource' ? link(expected, '夸克分享') : '<p>只有电影简介</p>'}</article>`;
    } });
    assert.ok(queries.includes('八仙 2026 夸克 网盘'));
    assert.equal(queries.at(-1), '八仙! 夸克', 'the existing broad query remains reachable after generic exact queries');
    assert.deepEqual(rows.map(row => row.url), [expected]);
    assert.equal(articles[0], '/resource', 'resource evidence is read before generic fallbacks');
    assert.equal(articles.length, 10); assert.equal(articles.includes('/generic9'), false);
  });
});

test('a generic article remains available when no resource-labeled query result exists', async t => {
  for (const engine of ['Google', 'Bing']) await t.test(engine, async () => {
    const expected = 'https://pan.quark.cn/s/generic2026'; let articleReads = 0;
    const rows = await (engine === 'Google' ? searchGoogleQuark : webSearch.searchBingQuark)('八仙!', { titleOnly: true, year: '2026', now: () => time, read: async value => {
      const url = new URL(value);
      if (url.hostname.endsWith('.google.com') || url.hostname.endsWith('.bing.com')) return engine === 'Google' ? link('https://posts.example/generic', '八仙 (2026) 电影介绍') : '<li class="b_algo"><h2><a href="https://posts.example/generic">八仙 (2026) 电影介绍</a></h2></li>';
      articleReads++; return `<title>八仙 (2026)</title><article><h1>八仙 (2026)</h1><p>${expected}</p></article>`;
    } });
    assert.deepEqual(rows.map(row => row.url), [expected]); assert.equal(articleReads, 1);
  });
});

test('a later resource label upgrades an existing generic URL without losing its article slot', async t => {
  for (const engine of ['Google', 'Bing']) await t.test(engine, async () => {
    const articles = [], expected = 'https://pan.quark.cn/s/upgraded2026';
    const rows = await (engine === 'Google' ? searchGoogleQuark : webSearch.searchBingQuark)('八仙!', { titleOnly: true, year: '2026', now: () => time, read: async value => {
      const url = new URL(value);
      if (url.hostname.endsWith('.google.com') || url.hostname.endsWith('.bing.com')) {
        const q = url.searchParams.get('q').replace(/^"([^"]+)"/, '$1');
        const candidates = q === '八仙! 夸克' ? [['https://posts.example/generic9', '八仙 (2026) 夸克网盘资源']]
          : Array.from({ length: 10 }, (_value, index) => [`https://posts.example/generic${index}`, '八仙 (2026) 电影介绍']);
        return candidates.map(([href, title]) => engine === 'Google' ? link(href, title) : `<li class="b_algo"><h2><a href="${href}">${title}</a></h2></li>`).join('');
      }
      articles.push(url.pathname);
      return `<title>八仙 (2026)</title><article><h1>八仙 (2026)</h1>${url.pathname === '/generic9' ? link(expected, '夸克分享') : '<p>只有电影简介</p>'}</article>`;
    } });
    assert.deepEqual(rows.map(row => row.url), [expected]);
    assert.equal(articles[0], '/generic9'); assert.equal(articles.length, 10); assert.equal(new Set(articles).size, 10);
  });
});

test('a later search failure still reads collected generic article fallbacks', async t => {
  for (const engine of ['Google', 'Bing']) await t.test(engine, async () => {
    const expected = 'https://pan.quark.cn/s/generic2026'; let queries = 0, articleReads = 0;
    const rows = await (engine === 'Google' ? searchGoogleQuark : webSearch.searchBingQuark)('八仙!', { titleOnly: true, year: '2026', now: () => time, read: async value => {
      const url = new URL(value);
      if (url.hostname.endsWith('.google.com') || url.hostname.endsWith('.bing.com')) {
        if (++queries > 1) throw new Error('later search unavailable');
        return engine === 'Google' ? link('https://posts.example/generic', '八仙 (2026) 电影介绍') : '<li class="b_algo"><h2><a href="https://posts.example/generic">八仙 (2026) 电影介绍</a></h2></li>';
      }
      articleReads++; return `<title>八仙 (2026)</title><article><h1>八仙 (2026)</h1><p>${expected}</p></article>`;
    } });
    assert.deepEqual(rows.map(row => row.url), [expected]); assert.equal(articleReads, 1);
  });
});

test('generic query fallbacks stop at the caller deadline before reading articles', async () => {
  let clock = time; const calls = [];
  const rows = await searchGoogleQuark('八仙!', { titleOnly: true, aliases: ['Eight Immortals', 'Another Alias'], year: '2026', now: () => clock, deadline: time + 3000, read: async (value, duration) => {
    const url = new URL(value); calls.push({ host: url.hostname, duration }); clock += duration;
    return Array.from({ length: 10 }, (_value, index) => link(`https://posts.example/generic${index}`, '八仙 (2026) 电影介绍')).join('');
  } });
  assert.deepEqual(rows, []); assert.equal(clock, time + 3000);
  assert.deepEqual(calls, [{ host: 'www.google.com', duration: 1500 }, { host: 'www.google.com', duration: 1500 }]);
});

test('a real-clock caller deadline discards late static articles instead of extending the phase', async () => {
  const deadline = Date.now() + 80, calls = [];
  const rows = await searchGoogleQuark('八仙！', { titleOnly: true, year: '2026', deadline, read: async (url, duration, maxBytes, limit) => {
    calls.push({ url, duration, maxBytes, deadline: limit });
    if (url.includes('google.com')) return link('https://posts.example/late', '八仙！ (2026) 夸克网盘');
    await new Promise(resolve => setTimeout(resolve, Math.max(1, limit - Date.now() + 20)));
    return '<title>八仙！ (2026)</title><article>' + link('https://pan.quark.cn/s/late2026', '八仙 (2026) 夸克网盘') + '</article>';
  } });
  assert.deepEqual(rows, []); assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.deadline === deadline && call.duration <= 80));
});

test('Google result headings are matched independently of their site attribution and breadcrumbs', async () => {
  const input = fixture(`<a href="https://posts.example/movie"><span>电影分享站 https://posts.example / resources / 2026</span><h3>${title} (2026) 4K夸克资源</h3></a>`, { 'https://posts.example/movie': article(link('https://pan.quark.cn/s/abcdef1', '夸克下载')) });
  assert.equal((await searchGoogleQuark(title, input)).length, 1);
  assert.equal(input.calls.length, 2);
});

test('a resource article with a site-wide document title still requires a matching main heading', async () => {
  const input = fixture(link('https://posts.example/movie'), { 'https://posts.example/movie': `<title>高清影视分享站</title><main><h1>${title} (2026) 夸克网盘</h1>${link('https://pan.quark.cn/s/abcdef1', '立即转存')}</main>` });
  assert.deepEqual((await searchGoogleQuark(title, input)).map(row => row.url), ['https://pan.quark.cn/s/abcdef1']);
});

test('an explicit article Open Graph title identifies the work when the document title is generic', async () => {
  const input = fixture(link('https://posts.example/movie'), { 'https://posts.example/movie': `<title>影视分享站</title><meta property="og:title" content="${title} (2026) 4K资源"><article>${link('https://pan.quark.cn/s/abcdef1', '夸克下载')}</article>` });
  assert.equal((await searchGoogleQuark(title, input)).length, 1);
});

test('an article opening can identify the work without trusting an unrelated footer mention', async () => {
  for (const [opening, expected] of [[title + ' (2026) 4K资源', 1], ['其他电影介绍，相关推荐：' + title, 0]]) {
    const input = fixture(link('https://posts.example/movie'), { 'https://posts.example/movie': `<title>高清影视分享站</title><article><p>${opening}</p>${link('https://pan.quark.cn/s/abcdef1', '夸克下载')}</article>` });
    assert.equal((await searchGoogleQuark(title, input)).length, expected);
  }
});

test('an empty canonical query tries one supplied alias within the original request budget', async () => {
  const calls = [];
  const rows = await searchGoogleQuark(title, { aliases: ['Winter and Summer', 'unused alias'], now: () => time, read: async (url, duration, maxBytes, deadline) => {
    calls.push({ url, deadline });
    if (new URL(url).hostname === 'www.google.com') return new URL(url).searchParams.get('q') === 'Winter and Summer 夸克 网盘' ? link('https://posts.example/movie', 'Winter and Summer 资源') : '<title>Google</title>';
    return '<title>Winter and Summer 资源</title><a href="https://pan.quark.cn/s/abcdef1">夸克下载</a>';
  } });
  assert.equal(rows.length, 1); assert.equal(calls.length, 3);
  assert.deepEqual(calls.slice(0, 2).map(call => new URL(call.url).searchParams.get('q')), [`${title} 夸克 网盘`, 'Winter and Summer 夸克 网盘']);
  assert.ok(calls.every(call => call.deadline === time + 10000));
});

test('an empty exact Google query falls back to the title and Quark without requiring cloud-drive wording', async () => {
  const calls = [];
  const rows = await searchGoogleQuark(title, { now: () => time, read: async (url, duration, maxBytes, deadline) => {
    calls.push({ url, deadline });
    const query = new URL(url).searchParams.get('q');
    if (query) return query === `${title} 夸克` ? link('https://posts.example/movie') : '<title>Google</title>';
    return article(link('https://pan.quark.cn/s/abcdef1'));
  } });
  assert.equal(rows.length, 1);
  assert.deepEqual(calls.slice(0, 2).map(call => new URL(call.url).searchParams.get('q')), [`${title} 夸克 网盘`, `${title} 夸克`]);
  assert.ok(calls.every(call => call.deadline === time + 10000));
});

test('multiple official aliases retain three exact queries and a broad Google fallback with film-year verification', async () => {
  const query = { title: '希望2026', aliases: ['Hope', '호프', '湖浦港', '希望：末日血战'], year: '2026' };
  const expected = ['"希望" 2026 夸克 网盘', '"Hope" 2026 夸克 网盘', '"호프" 2026 夸克 网盘', '"希望" 夸克'], calls = [];
  assert.deepEqual(webSearch.quarkSearchQueries(query), expected);
  const rows = await searchGoogleQuark(query.title, { ...query, titleOnly: true, now: () => time, read: async (url, duration, maxBytes, deadline) => {
    calls.push({ url, duration, deadline });
    const target = new URL(url);
    if (target.hostname === 'www.google.com') return target.searchParams.get('q') === '希望 夸克'
      ? link('https://posts.example/correct', '希望 HOPE (2026) 夸克资源') + link('https://posts.example/wrong', '希望 HOPE (2013) 夸克资源')
      : '<title>Google</title>';
    assert.equal(url, 'https://posts.example/correct');
    return '<title>希望 HOPE (2026) 夸克资源</title><article><a href="https://pan.quark.cn/s/fallback1">夸克资源</a></article>';
  } });
  assert.deepEqual(calls.slice(0, 4).map(call => new URL(call.url).searchParams.get('q')), ['希望 2026 夸克 网盘', 'Hope 2026 夸克 网盘', '호프 2026 夸克 网盘', '希望 夸克']);
  assert.deepEqual(rows.map(row => row.url), ['https://pan.quark.cn/s/fallback1']);
  assert.equal(calls.length, 5);
  assert.ok(calls.every(call => call.deadline === time + 10000 && call.duration <= 1800));
});

test('Bing searches resource articles and follows relevant first-level pages as well as direct shares', async () => {
  const calls = [];
  const rows = await webSearch.searchBingQuark('一路超平安', { now: () => time, read: async (url, duration, maxBytes, deadline) => {
    calls.push({ url, duration, maxBytes, deadline });
    if (new URL(url).hostname.endsWith('.bing.com')) return '<rss><channel><item><title><![CDATA[一路超平安 (2026) 4K资源]]></title><link>https://posts.example/movie?from=bing&amp;id=1</link></item><item><title>其他电影</title><link>https://posts.example/other</link></item></channel></rss>';
    assert.equal(url, 'https://posts.example/movie?from=bing&id=1');
    return '<title>一路超平安 (2026) 4K资源</title><article><time datetime="2026-10-13"></time><a href="https://pan.quark.cn/s/abcdef1">夸克下载</a> 提取码: A1B2</article>';
  } });
  assert.deepEqual(rows, [{ url: 'https://pan.quark.cn/s/abcdef1?pwd=A1B2', name: '一路超平安 (2026) 4K资源', publishedAt: Date.parse('2026-10-13') }]);
  assert.equal(new URL(calls[0].url).searchParams.get('q'), '"一路超平安" 夸克 网盘');
  assert.equal(calls.length, 2); assert.ok(calls.every(call => call.deadline === time + 10000));
});

test('visible resource buttons can encode a canonical Quark share without crawling redirect services', async () => {
  const input = fixture(link('https://posts.example/movie'), { 'https://posts.example/movie': article('<a href="/go?url=https%3A%2F%2Fpan.quark.cn%2Fs%2Fabcdef1%3Fpwd%3DA1B2">夸克下载</a><a href="/go?url=http%3A%2F%2F127.0.0.1%2Fprivate">查看</a>') });
  assert.deepEqual((await searchGoogleQuark(title, input)).map(row => row.url), ['https://pan.quark.cn/s/abcdef1?pwd=A1B2']);
  assert.equal(input.calls.length, 2);
});

test('short English aliases cannot match a longer unrelated title', async () => {
  const input = fixture(link('https://posts.example/movie', 'VITALITY 资源') + link('https://posts.example/it', 'IT (2017) 资源'), {
    'https://posts.example/it': '<title>IT (2017) 网盘</title><a href="https://pan.quark.cn/s/abcdef1">夸克下载</a>',
  });
  assert.equal((await searchGoogleQuark('小丑回魂', { ...input, aliases: ['IT'] })).length, 1);
  assert.deepEqual(input.calls.slice(1).map(call => call.url), ['https://posts.example/it']);
});

test('Bing bounds article reads and refuses private pages, recursive crawling and XML entities', async () => {
  const calls = [], pages = [1, 2, 3, 4].map(id => `<item><title>${title}</title><link>https://posts.example/${id}</link></item>`).join('');
  const read = async url => {
    calls.push(url);
    if (new URL(url).hostname.endsWith('.bing.com')) return `<rss><channel><item><title>${title}</title><link>http://127.0.0.1/private</link></item>${pages}</channel></rss>`;
    return article(link('https://posts.example/child') + link('https://pan.quark.cn/s/abcdef1'));
  };
  assert.equal((await webSearch.searchBingQuark(title, { read, now: () => time })).length, 1);
  assert.equal(calls.filter(url => new URL(url).hostname.endsWith('.bing.com')).length, 2);
  assert.equal(calls.filter(url => new URL(url).hostname === 'posts.example').length, 4);
  assert.ok(calls.every(url => !/127\.0\.0\.1|\/child$/.test(url)));
  await assert.rejects(webSearch.searchBingQuark(title, { now: () => time, read: async () => '<!DOCTYPE rss [<!ENTITY secret SYSTEM "file:///etc/passwd">]><rss><channel></channel></rss>' }), /Bing 公开搜索暂不可用/);
});

test('a release-year hint never removes matching Google resources which omit that year', async () => {
  const input = fixture(link('https://posts.example/movie'), { 'https://posts.example/movie': article(link('https://pan.quark.cn/s/abcdef1')) });
  const rows = await searchGoogleQuark(title + ' 2026', input);
  assert.equal(rows.length, 1, 'previously the strict title-plus-year filter discarded this fixture before reading the page');
  assert.equal(input.calls.length, 2);
  assert.equal(new URL(input.calls[0].url).searchParams.get('q'), `${title} 2026 夸克 网盘`);
});

test('clean titles discover ongoing series collections without confusing publication dates with release years', async t => {
  for (const [keyword, queryTitle, pageTitle] of [
    ['遮天 2023', '遮天', '遮天 动漫合集 更新至160集 2026'],
    ['一念永恒', '一念永恒', '一念永恒 完结季 全季合集 2026'],
    ['希望2026', '希望2026', '希望2026 高清资源'],
  ]) await t.test(keyword, async () => {
    const input = fixture(link('https://posts.example/series', pageTitle), { 'https://posts.example/series': `<title>${pageTitle}</title><article><time datetime="2026-10-13"></time>${link('https://pan.quark.cn/s/abcdef1', queryTitle + ' 夸克全集')}</article>` });
    const rows = await searchGoogleQuark(keyword, input);
    assert.equal(new URL(input.calls[0].url).searchParams.get('q'), webSearch.quarkSearchQueries({ title: queryTitle, year: /\s+((?:19|20)\d{2})$/.exec(keyword)?.[1] })[0].replace(/^"([^"]+)"/, '$1'));
    assert.equal(rows.length, 1); assert.equal(rows[0].publishedAt, Date.parse('2026-10-13'));
  });
});

test('explicit aliases can match public page titles while unrelated titles remain excluded', async () => {
  const input = fixture(link('https://posts.example/movie', 'Test Movie 资源') + link('https://posts.example/unrelated', 'Unrelated Movie 资源'), {
    'https://posts.example/movie': '<title>Test Movie 全集</title><a href="https://pan.quark.cn/s/abcdef1">Test Movie 下载</a>',
  });
  const rows = await searchGoogleQuark(title + ' 2026', { ...input, aliases: ['Test Movie', '', null] });
  assert.equal(rows.length, 1); assert.equal(rows[0].name, 'Test Movie 下载');
  assert.deepEqual(input.calls.slice(1).map(call => call.url), ['https://posts.example/movie']);
});

test('a canonical title containing a spaced year-like number is preserved without confusing its release year', async () => {
  const input = fixture(link('https://posts.example/2049', '银翼杀手 2049（2017）夸克资源') + link('https://posts.example/1982', '银翼杀手（1982）夸克资源'), {
    'https://posts.example/2049': '<title>银翼杀手 2049（2017）4K资源</title><article><a href="https://pan.quark.cn/s/abcdef1">银翼杀手2049 夸克高清</a></article>',
  });
  const rows = await searchGoogleQuark(' 银翼杀手 2049 ', { ...input, titleOnly: true });
  assert.equal(new URL(input.calls[0].url).searchParams.get('q'), '银翼杀手 2049 夸克 网盘');
  assert.equal(rows.length, 1); assert.equal(rows[0].name, '银翼杀手2049 夸克高清');
  assert.deepEqual(input.calls.slice(1).map(call => call.url), ['https://posts.example/2049']);
});

test('HTML entities, direct Google links, visible share text and nearby extraction codes produce canonical shares', async () => {
  const input = fixture(link('https://pan.quark.cn/s/direct1?pwd=A1B2&amp;utm_source=google') + link('https://posts.example/movie'), {
    'https://posts.example/movie': article(`<meta property="article:published_time" content="2026-10-13T12:00:00+08:00">
      <a href="https:&#x2f;&#x2f;pan.quark.cn/s/abcdef1?utm_source=post">夸克下载链接</a> 提取码：X9Y8
      <p>https://pan.quark.cn/s/abcdef2?pwd=ABCD&amp;track=1</p>
      <p>http://pan.quark.cn/s/abcdef3 提取码: E5F6</p>`),
  });
  const rows = await searchGoogleQuark(title, input);
  assert.deepEqual(rows.map(row => row.url), ['https://pan.quark.cn/s/direct1?pwd=A1B2', 'https://pan.quark.cn/s/abcdef1?pwd=X9Y8', 'https://pan.quark.cn/s/abcdef2?pwd=ABCD', 'https://pan.quark.cn/s/abcdef3?pwd=E5F6']);
  assert.equal(rows[0].publishedAt, undefined);
  for (const row of rows.slice(1)) assert.equal(row.publishedAt, Date.parse('2026-10-13T12:00:00+08:00'));
});

test('only explicitly published page dates are returned, never copyright years or search snippets', async t => {
  for (const [label, metadata, expected] of [
    ['time', '<time datetime="2026-10-12">最近发布</time>', Date.parse('2026-10-12')],
    ['JSON-LD', '<script type="application/ld+json">{"@graph":[{"datePublished":"2026-10-11T11:22:33Z"}]}</script>', Date.parse('2026-10-11T11:22:33Z')],
    ['datePublished metadata', '<meta itemprop="datePublished" content="2026-09-13T11:48:46+08:00">', Date.parse('2026-09-13T11:48:46+08:00')],
    ['malformed JSON-LD', '<script type="application/ld+json">{"datePublished":</script>', undefined],
    ['copyright', '<footer>Copyright 2026. 2026-10-13发布资源</footer>', undefined],
    ['impossible day', '<time datetime="2026-02-31">日期</time>', undefined],
    ['future', '<time datetime="2099-10-12">日期</time>', undefined],
  ]) await t.test(label, async () => {
    const input = fixture(link('https://posts.example/movie') + '2026-10-14', { 'https://posts.example/movie': article(metadata + link('https://pan.quark.cn/s/abcdef1')) });
    const rows = await searchGoogleQuark(title, input);
    assert.equal(rows.length, 1); assert.equal(rows[0].publishedAt, expected);
  });
});

test('navigation, account pages, URL credentials, private targets, scripts and unrelated titles are ignored', async () => {
  const search = [
    link('https://accounts.google.com/Login'), link('/search?q=' + encodeURIComponent(title)),
    link('https://webcache.googleusercontent.com/a'), link('https://127.0.0.1/a'), link('http://localhost/a'), link('http://pansou:8888/api/search'),
    link('https://user:password@posts.example/a'), link('javascript:alert(1)'),
    link('https://posts.example/a?api_key=secret'), link('https://posts.example/unrelated', '别的电影'),
    `<script>${link('https://posts.example/script')}</script>`, link('https://posts.example/movie'),
  ].join('');
  const input = fixture(search, { 'https://posts.example/movie': article(`
    <script>const url = 'https://pan.quark.cn/s/script1';</script>
    <template>${link('https://pan.quark.cn/s/hidden1')}</template>
    <!-- ${link('https://pan.quark.cn/s/comment1')} -->
    ${link('https://pan.quark.cn/s/other12', '其他电影分享')}
    ${link('https://pan.quark.cn.evil.example/s/fake123')}
    ${link('https://pan.quark.cn/s/abcdef1')}`) });
  const rows = await searchGoogleQuark(title, input);
  assert.deepEqual(input.calls.slice(1).map(call => call.url), ['https://posts.example/movie']);
  assert.deepEqual(rows.map(row => row.url), ['https://pan.quark.cn/s/abcdef1']);
});

test('a misleading search result cannot supply shares from an unrelated page title', async () => {
  const input = fixture(link('https://posts.example/movie'), { 'https://posts.example/movie': `<title>其他电影资源</title>${link('https://pan.quark.cn/s/abcdef1')}` });
  assert.deepEqual(await searchGoogleQuark(title, input), []);
});

test('Google CAPTCHA and transport errors fail safely without retries or exposing upstream errors', async t => {
  for (const value of ['<div class="g-recaptcha">verify</div>', 'Our systems have detected unusual traffic', new Error('Cookie=secret private-url')]) await t.test(String(value), async () => {
    const input = fixture(value);
    await assert.rejects(searchGoogleQuark(title, input), error => error.message === 'Google 公开搜索暂不可用，请稍后重试');
    assert.equal(input.calls.length, 1);
  });
  const empty = fixture('<html><title>Google</title><p>No matching documents</p></html>');
  assert.deepEqual(await searchGoogleQuark(title, empty), []);
});

test('Google preserves classified reader failures and error codes while keeping unknown messages private', async t => {
  for (const upstream of [
    Object.assign(new Error('private Cookie=secret'), { quarkPoolReason: '搜索请求超时' }),
    Object.assign(new Error('private Cookie=secret'), { code: 'ENOTFOUND' }),
    new Error('private Cookie=secret', { cause: Object.assign(new Error('private URL'), { code: 'ENETUNREACH' }) }),
    new Error('private Cookie=secret'),
  ]) await t.test(upstream.quarkPoolReason || upstream.code || upstream.cause?.code || 'unknown', async () => {
    const input = fixture(upstream);
    await assert.rejects(searchGoogleQuark(title, input), error => {
      assert.equal(error.message, 'Google 公开搜索暂不可用，请稍后重试');
      assert.equal(error.cause, upstream);
      assert.equal(error.quarkPoolReason, upstream.quarkPoolReason);
      assert.equal(/private|Cookie|secret/.test(JSON.stringify(error)), false);
      return true;
    });
    assert.equal(input.calls.length, 1);
  });
});

test('Google validation pages report a fixed reason without parsing hidden resources', async () => {
  const input = fixture('<title>安全验证</title>private Cookie=secret ' + link('https://pan.quark.cn/s/hidden1'));
  await assert.rejects(searchGoogleQuark(title, input), error => {
    assert.equal(error.quarkPoolReason, 'Google 搜索要求验证或限制访问，已暂缓重试并继续其他公开渠道');
    assert.equal(/private|Cookie|secret|hidden1/.test(JSON.stringify(error)), false);
    return true;
  });
  assert.equal(input.calls.length, 1);
});

test('a slower search page shares the ten-second budget with follow-up pages', async () => {
  let current = time;
  const input = fixture(link('https://posts.example/movie'), { 'https://posts.example/movie': article(link('https://pan.quark.cn/s/abcdef1')) });
  const rows = await searchGoogleQuark(title, { now: () => current, read: async (...args) => {
    const html = await input.read(...args);
    if (input.calls.length === 1) { assert.equal(args[1], 1500); current += 1400; }
    return html;
  } });
  assert.equal(rows.length, 1);
  assert.equal(input.calls[1].duration, 1800);
  assert.ok(input.calls.every(call => call.deadline === time + 10000));
});

test('individual public-page failures and login challenges preserve other results without recursive crawling', async () => {
  const input = fixture(link('https://posts.example/error') + link('https://posts.example/login') + link('https://posts.example/movie'), {
    'https://posts.example/error': new Error('HTTP 403'),
    'https://posts.example/login': '<title>登录才能查看</title>' + link('https://pan.quark.cn/s/hidden1'),
    'https://posts.example/movie': article(link('https://posts.example/child') + link('https://pan.quark.cn/s/abcdef1')),
  });
  assert.deepEqual((await searchGoogleQuark(title, input)).map(row => row.url), ['https://pan.quark.cn/s/abcdef1']);
  assert.equal(input.calls.length, 4); assert.equal(input.calls.some(call => call.url.endsWith('/child')), false);
});

test('a supplied deadline bounds every request and results after expiration are discarded', async () => {
  let current = time;
  const input = fixture(link('https://posts.example/movie'), { 'https://posts.example/movie': article(link('https://pan.quark.cn/s/abcdef1')) });
  const read = async (...args) => { const html = await input.read(...args); current += 600; return html; };
  const rows = await searchGoogleQuark(title, { read, now: () => current, deadline: time + 1000 });
  assert.deepEqual(rows, []); assert.equal(input.calls.length, 2);
  assert.equal(input.calls[0].duration, 1000); assert.equal(input.calls[1].duration, 400);
  assert.ok(input.calls.every(call => call.deadline === time + 1000));
  assert.deepEqual(await searchGoogleQuark(title, { read, now: () => current, deadline: time }), []);
});

test('oversized HTML cannot be parsed as a successful page', async () => {
  const huge = 'a'.repeat(512 * 1024 + 1), search = fixture(huge);
  await assert.rejects(searchGoogleQuark(title, search), /Google 公开搜索暂不可用/);
  const input = fixture(link('https://posts.example/movie'), { 'https://posts.example/movie': huge + link('https://pan.quark.cn/s/abcdef1') });
  assert.deepEqual(await searchGoogleQuark(title, input), []);
});

test('duplicates retain an extraction code and invalid inputs cause no network request', async () => {
  const input = fixture(link('https://pan.quark.cn/s/abcdef1') + link('https://pan.quark.cn/s/abcdef1?pwd=X1Y2') + link('https://posts.example/movie'), {
    'https://posts.example/movie': article('<time datetime="2026-10-13"></time>' + link('https://pan.quark.cn/s/abcdef1')),
  });
  const rows = await searchGoogleQuark(title, input);
  assert.deepEqual(rows.map(row => row.url), ['https://pan.quark.cn/s/abcdef1?pwd=X1Y2']);
  assert.equal(rows[0].publishedAt, Date.parse('2026-10-13'), 'a verified page date augments a duplicate direct Google link');
  input.calls.length = 0;
  for (const value of ['', '   ', '!!!', null, 'a'.repeat(1001)]) assert.deepEqual(await searchGoogleQuark(value, input), []);
  assert.equal(input.calls.length, 0);
});

test('duplicate dated pages keep the latest publication and password independently of completion order', async t => {
  for (const [label, order, olderDate, olderPwd, newerPwd, expectedPwd] of [
    ['older then newer, both protected', ['old', 'new'], '2026-10-12', 'OLD1', 'NEW2', 'NEW2'],
    ['newer then older, both protected', ['new', 'old'], '2026-10-12', 'OLD1', 'NEW2', 'NEW2'],
    ['newer without password retains old code', ['old', 'new'], '2026-10-12', 'OLD1', '', 'OLD1'],
    ['older password fills latest unprotected link', ['new', 'old'], '2026-10-12', 'OLD1', '', 'OLD1'],
    ['dated code replaces unverified code', ['old', 'new'], '', 'OLD1', 'NEW2', 'NEW2'],
    ['unverified code cannot replace dated code', ['new', 'old'], '', 'OLD1', 'NEW2', 'NEW2'],
  ]) await t.test(label, async () => {
    const page = (date, pwd, name) => article((date ? `<time datetime="${date}"></time>` : '') + link(`https://pan.quark.cn/s/abcdef1${pwd ? '?pwd=' + pwd : ''}`, name));
    const input = fixture(order.map(key => link('https://posts.example/' + key)).join(''), {
      'https://posts.example/old': page(olderDate, olderPwd, title + ' 旧资源'),
      'https://posts.example/new': page('2026-10-13', newerPwd, title + ' 新资源'),
    });
    const rows = await searchGoogleQuark(title, input);
    assert.equal(rows.length, 1); assert.equal(rows[0].publishedAt, Date.parse('2026-10-13'));
    assert.equal(rows[0].url, 'https://pan.quark.cn/s/abcdef1?pwd=' + expectedPwd);
    assert.equal(rows[0].name, title + ' 新资源');
  });
});

test('a newer password is compared with the password own date instead of a later unprotected post', async () => {
  const page = (date, pwd) => article(`<time datetime="${date}"></time>` + link('https://pan.quark.cn/s/abcdef1' + (pwd ? '?pwd=' + pwd : ''), title + ' ' + date));
  const input = fixture(['old', 'latest', 'middle'].map(key => link('https://posts.example/' + key)).join(''), {
    'https://posts.example/old': page('2026-10-11', 'OLD1'),
    'https://posts.example/latest': page('2026-10-13', ''),
    'https://posts.example/middle': page('2026-10-12', 'NEW2'),
  });
  const rows = await searchGoogleQuark(title, input);
  assert.deepEqual(rows, [{ url: 'https://pan.quark.cn/s/abcdef1?pwd=NEW2', name: title + ' 2026-10-13', publishedAt: Date.parse('2026-10-13') }]);
});
