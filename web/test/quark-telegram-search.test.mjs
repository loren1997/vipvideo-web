import test from 'node:test';
import assert from 'node:assert/strict';
import { createQuarkTelegramSearch as createTelegramSearch, DEFAULT_QUARK_TELEGRAM_CHANNELS, extractQuarkTelegramResults, inspectQuarkTelegramChannel } from '../lib/quark-telegram-search.mjs';
import { quarkPasswordDate } from '../lib/quark-google-search.mjs';

const now = Date.parse('2026-10-15T00:00:00Z'), pageUrl = 'https://t.me/s/Quark_Movies?q=%E5%B8%8C%E6%9C%9B';
const post = (id, heading, body, date = '2026-10-14T00:00:00Z') => `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div data-post="Quark_Movies/${id}" class="js-widget_message tgme_widget_message"><div class="tgme_widget_message_text js-message_text">名称：<b>${heading}</b><br/><br/>${body}</div><div class="tgme_widget_message_footer"><a href="https://t.me/Quark_Movies/${id}"><time datetime="${date}"></time></a></div></div></div>`;
const extract = (html, options = {}) => extractQuarkTelegramResults(html, { url: pageUrl, title: '希望', aliases: ['Hope'], year: 2026, now, ...options });
const link = 'https://pan.quark.cn/s/abc123456789';
const createQuarkTelegramSearch = () => createTelegramSearch({ channels: ['Quark_Movies'] });
const searchTelegramQuark = createQuarkTelegramSearch();

test('extracts same-post Quark links at different positions and sorts real publication dates', () => {
  const old = post(10, '希望 Hope (2026) 1080p', `<div>介绍</div>链接：<a href="${link}">夸克</a><br/>提取码：A1b2`, '2026-10-10T00:00:00Z');
  const recent = post(12, '希望 HOPE（2026）4K', `先提供链接 ${link.replace('abc123456789', 'bbb123456789')}<br/>简介：电影`, '2026-10-14T00:00:00Z');
  const result = extract(old + recent);
  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0].publishedAt, Date.parse('2026-10-14T00:00:00Z'));
  assert.equal(result.rows[1].url, link + '?pwd=A1b2');
  assert.equal(result.nextBefore, '10');
});

test('public channel links retain independent movie folders and never broaden malformed folders to root', () => {
  const folder = suffix => link + '#/list/share/' + suffix;
  const a = folder('a'.repeat(32)), b = folder('b'.repeat(32));
  const html = post(10, '希望 (2026)', a + '<br/><a href="' + b + '">夸克</a><br/>' + folder('bad'));
  assert.deepEqual(new Set(extract(html).rows.map(row => row.url)), new Set([a, b]));
});

test('does not borrow a matching film title from descriptions, other posts or the channel header', () => {
  const html = `<h1>希望 (2026)</h1>` + post(10, '阳光女子合唱团 (2026)', `故事充满希望 ${link}`) + post(11, '希望 (2026)', '暂无链接') + `<aside>${link}</aside>`;
  assert.deepEqual(extract(html).rows, []);
});

test('does not borrow the links beneath another explicit film name in a mixed post', () => {
  const html = post(10, '希望 (2026)', `简介：当前影片<br/>名称：<b>另一个电影 (2026)</b><br/><a href="${link}">夸克</a>`);
  assert.deepEqual(extract(html).rows, []);
});

test('accepts explicit film fields and leading blank lines without looking for a title in a description', () => {
  for (const field of ['片名：', '🎬<b>名称</b>：', '🔥资源名称:', '【影片名称】', '【名称】', '[标题]', '']) {
    const html = post(10, '《我，许可》（2026）', link).replace('名称：', '<br/>&nbsp;\n' + field);
    assert.equal(extract(html, { title: '我,许可', aliases: [] }).rows[0]?.url, link, field);
  }
  for (const line of ['简介：我，许可（2026）', '我，许可（2026）', '剧情：片名：我，许可（2026）', '<strong>我，许可（2026）</strong>', '<noscript><br>片名：我，许可（2026）</noscript>']) {
    const html = post(10, '其他电影 (2026)', line + '<br/>' + link);
    assert.deepEqual(extract(html, { title: '我，许可', aliases: [] }).rows, [], line);
  }
});

test('uses only a standalone year immediately following a heading and rejects conflicting dates', () => {
  for (const line of ['<b>年份：</b>2026年', '年份: 2026', '（2026）', '(2026)']) {
    assert.equal(extract(post(10, '希望<br/>' + line, link)).rows[0]?.url, link, line);
  }
  for (const heading of ['希望<br>年份：2016', '希望 (2016)<br>年份：2026', '希望<br>年份：2026<br>年份：2016', '希望<br>发表于：2026', '希望<br>年份：2026-04-01', '希望<br>简介：2026年', '希望<br><br>年份：2026', '希望<br>其他影片（2026）']) {
    assert.deepEqual(extract(post(10, heading, link)).rows, [], heading);
  }
});

test('binds an explicit film name, bracketed release year and version links to the same Telegram section', () => {
  const options = { title: '我,许可', aliases: [] }, other = link.replace('abc', 'ddd');
  for (const field of ['电影名称：', '【电影名称】', '[电影名称]:', '片名：']) {
    for (const line of ['【年份】2026', '[年份]： 2026年', '年代: 2026', '【年代】2026']) {
      const body = [field + '《我，许可》', line, `<a href="${link}">4K版</a>`, '电影名称：另一部电影（2026）', `<a href="${other}">1080P版</a>`].join('<br>');
      assert.deepEqual(extract(post(10, '前一部 (2026)', body), options).rows.map(row => row.url), [link], field + line);
    }
  }
  for (const line of ['【年份】2025', '【年份】2026<br>年代：2025', '【年份】2026-04-01', '【发布时间】2026', '剧情：年代：2026', '<br>【年份】2026']) {
    assert.deepEqual(extract(post(10, '我许可<br>' + line, link), options).rows, [], line);
  }
});

test('keeps links, years and extraction codes inside each separately labelled film', () => {
  const other = link.replace('abc', 'def');
  const body = [other, '🎬片名：希望', '年份：2026', link, '【资源名称】其他电影 (2026)', '提取码：wrong', other].join('<br/>');
  assert.deepEqual(extract(post(10, '首部影片 (2026)', body)).rows.map(row => row.url), [link]);
  for (const field of ['片名：', '🎬名称：', '【名称】', '资源名称：', '影片名称：', '<a href="https://t.me/s/Quark_Movies">片名：</a>']) {
    assert.deepEqual(extract(post(10, '希望 (2026)', field + '另一部电影 (2026)<br/>' + other)).rows, [], field);
  }
});

test('isolates a dated film with an internal colon in a multi-film Telegram post', () => {
  const options = { title: '生化危机:爆发夜', aliases: ['Resident Evil'] };
  for (const title of ['生化危机：爆发夜', '生化危机: 爆发夜', '生化危机：爆发夜 Resident Evil']) {
    const body = '🔥' + title + '（2026）<br>夸克：' + link
      + '<br><br>🔥生化危机：其他电影（2026）<br>夸克：' + link.replace('abc', 'def');
    const html = post(10, '🔥上一部（2026）', body);
    assert.deepEqual(extract(html, options).rows.map(row => row.url), [link], title);
    assert.deepEqual(extract(html.replace(title + '（2026）', title + '（2021）'), options).rows, [], title);
  }
});

test('single-spaced roundups isolate numbered or marked films, years, and codes', () => {
  const other = link.replace('abc', 'def');
  for (const [first, second] of [['1. ', '2、'], ['🗄 ', '🎬'], ['🔥', '🔥'], ['', '']]) {
    const body = [first + '《生化危机：爆发夜》（2026）4K', '夸克：' + link,
      second + '《其他影片》（2026）', '提取码：ZZ12', '夸克：' + other].join('<br>');
    const html = post(10, '资源汇总', body);
    assert.deepEqual(extract(html, { title: '生化危机:爆发夜' }).rows.map(row => row.url), [link], first);
    assert.deepEqual(extract(html, { title: '生化危机:爆发夜', year: 2025 }).rows, [], first);
    assert.deepEqual(extract(html, { title: '其他影片' }).rows.map(row => row.url), [other], second);
  }
  for (const next of ['2、其他影片 (2026) 4K HDR', '🔥《其他影片》', '《其他影片》', '<br>🔥其他影片']) {
    const body = ['🔥希望 (2026)', '夸克：' + link, next, '夸克：' + other].join('<br>');
    assert.deepEqual(extract(post(10, '资源汇总', body)).rows.map(row => row.url), [link], next);
  }
});

test('recognizes explicit title fields and neutral Quark actions without admitting unrelated link labels', () => {
  const other = link.replace('abc', 'def');
  for (const field of ['电影名：', '剧名：', '【资源名】', '🎬影片名：', '[剧集名称]']) {
    const body = [field + '《我，许可》（2026）', '下载链接：<a href="' + link + '"><b>点这里</b></a>', '提取码：a1B2',
      '其他电影：<a href="' + other + '">点击这里</a>', '<a href="' + other + '">点击获取其他影片</a>',
      field + '另一个电影 (2026)', '夸克：<a href="' + other + '">点此下载</a>'].join('<br>');
    assert.deepEqual(extract(post(10, '资源汇总', body), { title: '我,许可' }).rows.map(row => row.url), [link + '?pwd=a1B2'], field);
  }
});

test('never truncates malformed plain URLs to the first share identifier', () => {
  for (const suffix of ['/other', '_extra', 'z'.repeat(21)]) {
    assert.deepEqual(extract(post(10, '希望 (2026)', link + suffix)).rows, [], suffix);
  }
});

test('requires the film year when provided and rejects wrong titles, sequels and generic names', () => {
  for (const heading of ['希望 (2013)', '希望', 'Hope Returns (2026)', '希望之城 (2026)', '夸克网盘资源 (2026)']) assert.deepEqual(extract(post(10, heading, link)).rows, [], heading);
});

test('keeps bilingual aliases and normalizes highlight markup in the heading', () => {
  const html = post(10, '<mark>希望</mark> HOPE (2026)', `<a href="${link}?pwd=xy12">资源</a>`);
  assert.equal(extract(html).rows[0].url, link + '?pwd=xy12');
});

test('keeps dates from the matching post, ignores future dates and deduplicates by latest post', () => {
  const html = post(10, '希望 (2026)', link, '2026-10-10T00:00:00Z') + post(11, '希望 (2026)', link, '2026-10-14T00:00:00Z') + post(12, '希望 (2026)', link.replace('abc123456789', 'bbb123456789'), '2099-01-01T00:00:00Z');
  const result = extract(html).rows;
  assert.equal(result.length, 2);
  assert.equal(result[0].publishedAt, Date.parse('2026-10-14T00:00:00Z'));
  assert.equal(result[1].publishedAt, undefined);
});

test('keeps a same-post extraction code even when the plain duplicate appears first', () => {
  const html = post(10, '希望 (2026)', `<a href="${link}">夸克</a><br/><a href="${link}?pwd=AB12">夸克</a>`);
  assert.equal(extract(html).rows[0].url, link + '?pwd=AB12');
});

test('retains the newest known code without lending it the newer uncoded post date', () => {
  const html = post(10, '希望 (2026)', link + '?pwd=old1', '2026-10-10T00:00:00Z') + post(12, '希望 (2026)', link + '?pwd=new2', '2026-10-12T00:00:00Z') + post(14, '希望 (2026)', link, '2026-10-14T00:00:00Z') + post(11, '希望 (2026)', link + '?pwd=old3', '2026-10-11T00:00:00Z');
  const row = extract(html).rows[0];
  assert.equal(row.url, link + '?pwd=new2');
  assert.equal(row.publishedAt, Date.parse('2026-10-14T00:00:00Z'));
  assert.equal(row[quarkPasswordDate], Date.parse('2026-10-12T00:00:00Z'));
});

test('takes the dated footer rather than the earlier photo link to the same post', () => {
  const html = post(10, '希望 (2026)', link).replace('<div class="tgme_widget_message_text', '<a href="https://t.me/Quark_Movies/10">海报</a><div class="tgme_widget_message_text');
  assert.equal(extract(html).rows[0].publishedAt, Date.parse('2026-10-14T00:00:00Z'));
});

test('rejects oversized documents, unrelated domains, private links and malformed post identity', () => {
  const html = post(10, '希望 (2026)', `<a href="http://127.0.0.1:8888/s/abc123456789">夸克</a>`);
  assert.deepEqual(extract(html).rows, []);
  for (const url of ['http://t.me/s/Quark_Movies', 'https://t.me.example/s/Quark_Movies', 'https://t.me/s/Other', 'https://t.me:443/s/Other']) assert.deepEqual(extract(post(10, '希望 (2026)', link), { url }).rows, []);
  assert.deepEqual(extract('x'.repeat(512 * 1024 + 1)).rows, []);
  assert.deepEqual(extract(post(10, '希望 (2026)', link).replace('Quark_Movies/10', 'Other/10')).rows, []);
});

test('first page uses only the primary title and one official alias, with shared bounds', async () => {
  const calls = [];
  const rows = await searchTelegramQuark('希望', { aliases: ['希望', 'Hope', '호프'], year: 2026, now: () => now, deadline: now + 9000, read: async (url, duration, maxBytes, end) => {
    calls.push({ url: new URL(url), duration, maxBytes, end });
    return { html: post(10, '希望 HOPE (2026)', link), url };
  } });
  assert.equal(rows.length, 1);
  assert.deepEqual(calls.map(call => call.url.searchParams.get('q')), ['希望', 'Hope']);
  assert.ok(calls.every(call => call.duration <= 5000 && call.maxBytes === 512 * 1024 && call.end === now + 9000));
});

test('terminal punctuation tries the plain title within two queries without weakening film-year matching', async t => {
  for (const title of ['八仙!', '八仙！']) await t.test(title, async () => {
    const calls = [], search = createQuarkTelegramSearch();
    const rows = await search(title, { aliases: ['Eight Immortals', 'Another Alias'], year: 2026, now: () => now, deadline: now + 9000, read: async (value, duration, maxBytes, end) => {
      const url = new URL(value); calls.push({ q: url.searchParams.get('q'), duration, maxBytes, end });
      if (url.searchParams.get('q') !== '八仙') return '';
      return post(10, '八仙 (2026)', link)
        + post(11, '八仙 (2016)', link.replace('abc123456789', 'old123456789'))
        + post(12, '八仙过海 (2026)', link.replace('abc123456789', 'other1234567'))
        + post(13, '八仙', link.replace('abc123456789', 'nodate123456'));
    } });
    assert.deepEqual(calls.map(call => call.q), [title, '八仙']);
    assert.deepEqual(rows.map(row => row.url), [link]);
    assert.ok(calls.every(call => call.duration <= 3000 && call.maxBytes === 512 * 1024 && call.end === now + 9000));
  });
});

test('internal punctuation uses the compact full title as the second bounded query', async () => {
  const calls = [], search = createQuarkTelegramSearch();
  const rows = await search('我,许可', { aliases: ['Official Alias'], year: 2026, now: () => now, deadline: now + 9000, read: async value => {
    const q = new URL(value).searchParams.get('q'); calls.push(q);
    if (q !== '我许可') return '';
    return post(10, '我许可 (2026)', link) + post(11, '我许可 (2016)', link.replace('abc123456789', 'old123456789'));
  } });
  assert.deepEqual(calls, ['我,许可', '我许可']);
  assert.deepEqual(rows.map(row => row.url), [link]);
});

test('more can reach an official name beyond the first two punctuation variants and restart resets the cursor', async () => {
  const calls = [], search = createQuarkTelegramSearch();
  const options = { aliases: ['Resident Evil'], year: 2026, now: () => now, read: async value => {
    const q = new URL(value).searchParams.get('q'); calls.push(q);
    return q === 'Resident Evil' ? post(10, 'Resident Evil (2026)', link)
      + post(11, 'Resident Evil (2002)', link.replace('abc', 'def')) : '';
  } };
  const title = '生化危机:爆发夜';
  assert.equal((await search(title, options)).length, 0);
  assert.deepEqual(calls, [title, '生化危机爆发夜']);
  const second = await search(title, { ...options, page: 1 });
  assert.deepEqual(second.map(row => row.url), [link]);
  assert.equal(calls[2], 'Resident Evil');
  await search(title, options);
  assert.deepEqual(calls.slice(-2), [title, '生化危机爆发夜']);
});

test('duplicate local names and terminal punctuation leave room for an official name on continuation', async () => {
  const calls = [], search = createQuarkTelegramSearch();
  const options = { aliases: ['八仙!', '八仙', 'Eight Immortals'], year: 2026, now: () => now, read: async value => {
    const params = new URL(value).searchParams, q = params.get('q');
    calls.push([q, params.get('before')]);
    return q === 'Eight Immortals' && !params.has('before') ? post(12, 'Eight Immortals (2026)', link) : '';
  } };
  const first = await search('八仙!', options);
  assert.deepEqual(calls, [['八仙!', null], ['八仙', null]]);
  assert.equal(first.pending, true);
  const second = await search('八仙!', { ...options, page: 1 });
  assert.deepEqual(second.map(row => row.url), [link]);
  assert.deepEqual(calls.slice(2), [['Eight Immortals', null], ['Eight Immortals', '12']]);
});

test('find more follows same-query before cursors instead of rereading only the first page', async () => {
  const calls = [];
  const rows = await createQuarkTelegramSearch()('希望', { year: 2026, page: 2, now: () => now, read: async url => {
    const query = new URL(url); calls.push(query.searchParams.get('before'));
    return post(calls.length === 1 ? 30 : calls.length === 2 ? 20 : 10, '希望 (2026)', link.replace('abc123456789', `${calls.length}bc123456789`));
  } });
  assert.deepEqual(calls, [null, '30', '20']);
  assert.equal(rows.length, 3);
});

test('never follows a cursor from another channel and stops repeated cursors', async () => {
  let count = 0;
  await createQuarkTelegramSearch()('希望', { page: 2, now: () => now, read: async () => { count++; return post(30, '希望 (2026)', link); } });
  assert.equal(count, 2);
  count = 0;
  await createQuarkTelegramSearch()('希望', { page: 2, now: () => now, read: async () => { count++; return post(30, '希望 (2026)', link).replaceAll('Quark_Movies/30', 'Other/30'); } });
  assert.equal(count, 1);
});

test('find more advances both official names and reaches alias-only results on pages two and three', async () => {
  const search = createQuarkTelegramSearch(), calls = [];
  const read = async url => {
    const query = new URL(url), q = query.searchParams.get('q'), before = query.searchParams.get('before');
    calls.push({ q, before });
    const id = before ? Number(before) - 10 : 30;
    return post(id, q === 'Hope' ? 'Hope (2026)' : '其他影片 (2026)', id < 30 ? link.replace('abc123456789', `abc0000000${id}`) : '暂无链接');
  };
  const options = { aliases: ['Hope'], year: 2026, now: () => now, read };
  assert.equal((await search('希望', options)).length, 0);
  assert.equal((await search('希望', { ...options, page: 1 })).length, 1);
  assert.equal((await search('希望', { ...options, page: 2 })).length, 1);
  assert.deepEqual(calls, [{ q: '希望', before: null }, { q: 'Hope', before: null }, { q: '希望', before: '30' }, { q: 'Hope', before: '30' }, { q: '希望', before: '20' }, { q: 'Hope', before: '20' }]);
});

test('a cold find-more request bootstraps fairly within three reads and retry resets cursors', async () => {
  const search = createQuarkTelegramSearch(), calls = [];
  const options = { aliases: ['Hope'], year: 2026, now: () => now, read: async url => {
    const query = new URL(url); calls.push({ q: query.searchParams.get('q'), before: query.searchParams.get('before') });
    return post(query.searchParams.has('before') ? 20 : 30, '希望 Hope (2026)', link);
  } };
  await search('希望', { ...options, page: 1 });
  assert.deepEqual(calls, [{ q: '希望', before: null }, { q: 'Hope', before: null }, { q: '希望', before: '30' }]);
  calls.length = 0;
  await search('希望', options);
  assert.deepEqual(calls, [{ q: '希望', before: null }, { q: 'Hope', before: null }]);
});

test('the cross-query merge preserves a known code when a newer alias post omits it', async () => {
  const rows = await createQuarkTelegramSearch()('希望', { aliases: ['Hope'], year: 2026, now: () => now, read: async url => new URL(url).searchParams.get('q') === '希望' ? post(10, '希望 (2026)', link + '?pwd=AB12', '2026-10-10T00:00:00Z') : post(12, 'Hope (2026)', link, '2026-10-12T00:00:00Z') });
  assert.equal(rows[0].url, link + '?pwd=AB12');
  assert.equal(rows[0][quarkPasswordDate], Date.parse('2026-10-10T00:00:00Z'));
  assert.equal(rows[0].publishedAt, Date.parse('2026-10-12T00:00:00Z'));
});

test('same-film concurrent searches serialize cursor updates and cancelled reads do not skip a page', async () => {
  const search = createQuarkTelegramSearch(), calls = []; let release, started;
  const beginning = new Promise(resolve => { started = resolve; });
  const options = { year: 2026, now: () => now, read: async url => {
    const before = new URL(url).searchParams.get('before'); calls.push(before);
    if (calls.length === 1) { started(); await new Promise(resolve => { release = resolve; }); }
    return post(before ? Number(before) - 10 : 30, '希望 (2026)', link);
  } };
  const first = search('希望', options); await beginning;
  const second = search('希望', { ...options, page: 1 });
  await Promise.resolve(); assert.equal(calls.length, 1);
  release(); await Promise.all([first, second]);
  assert.deepEqual(calls, [null, '30']);
  const controller = new AbortController();
  await assert.rejects(search('希望', { ...options, page: 2, signal: controller.signal, read: async url => { calls.push(new URL(url).searchParams.get('before')); controller.abort(); return post(10, '希望 (2026)', link); } }), { name: 'AbortError' });
  await search('希望', { ...options, page: 2 });
  assert.deepEqual(calls.slice(-2), ['20', '20']);
});

test('an aborted queued search releases its turn without letting a later caller overtake an active read', async () => {
  const search = createQuarkTelegramSearch(), calls = []; let release, started;
  const beginning = new Promise(resolve => { started = resolve; });
  const options = { year: 2026, now: () => now, read: async url => {
    const before = new URL(url).searchParams.get('before'); calls.push(before);
    if (calls.length === 1) { started(); await new Promise(resolve => { release = resolve; }); }
    return post(before ? 20 : 30, '希望 (2026)', link);
  } };
  const first = search('希望', options); await beginning;
  const controller = new AbortController(), queued = search('希望', { ...options, page: 1, signal: controller.signal });
  controller.abort(); await assert.rejects(queued, { name: 'AbortError' });
  const last = search('希望', { ...options, page: 1 });
  await Promise.resolve(); assert.equal(calls.length, 1);
  release(); await Promise.all([first, last]);
  assert.deepEqual(calls, [null, '30']);
});

test('cancelling the alias read rolls back the already fetched primary cursor as well', async () => {
  const search = createQuarkTelegramSearch(), calls = [], controller = new AbortController();
  const options = { aliases: ['Hope'], year: 2026, now: () => now, read: async url => {
    const query = new URL(url); calls.push({ q: query.searchParams.get('q'), before: query.searchParams.get('before') });
    return post(query.searchParams.has('before') ? 20 : 30, '希望 Hope (2026)', link);
  } };
  await search('希望', options);
  await assert.rejects(search('希望', { ...options, page: 1, signal: controller.signal, read: async url => {
    const html = await options.read(url);
    if (new URL(url).searchParams.get('q') === 'Hope') controller.abort();
    return html;
  } }), { name: 'AbortError' });
  calls.length = 0; await search('希望', { ...options, page: 1 });
  assert.deepEqual(calls, [{ q: '希望', before: '30' }, { q: 'Hope', before: '30' }]);
});

test('time waiting for the same-film lock counts against the caller deadline', async () => {
  const search = createQuarkTelegramSearch(), calls = []; let clock = now, release, started;
  const beginning = new Promise(resolve => { started = resolve; });
  const options = { year: 2026, now: () => clock, read: async url => {
    const before = new URL(url).searchParams.get('before'); calls.push(before);
    if (calls.length === 1) { started(); await new Promise(resolve => { release = resolve; }); }
    return post(before ? 20 : 30, '希望 (2026)', link);
  } };
  const first = search('希望', options); await beginning;
  const queued = search('希望', { ...options, page: 1, deadline: clock + 1000 });
  clock += 2000; release(); await first;
  assert.equal((await queued).reason, '公开频道搜索超时');
  assert.equal(calls.length, 1);
  await search('希望', { ...options, page: 1 });
  assert.deepEqual(calls, [null, '30']);
});

test('cursor memory expires after two minutes and keeps at most thirty-two film keys', async () => {
  const search = createQuarkTelegramSearch(), calls = []; let clock = now;
  const options = { year: 2026, now: () => clock, read: async url => {
    const query = new URL(url), before = query.searchParams.get('before'); calls.push(before);
    return post(before ? Number(before) - 10 : 30, `${query.searchParams.get('q')} (2026)`, link);
  } };
  for (let index = 0; index < 33; index++) await search(`电影${index}`, options);
  calls.length = 0; await search('电影0', { ...options, page: 1 });
  assert.deepEqual(calls, [null, '30', '20']);
  clock += 120_001; calls.length = 0;
  await search('电影0', { ...options, page: 2 });
  assert.deepEqual(calls, [null, '30', '20']);
});

test('honors expired deadlines and cancellation without making extra requests', async () => {
  let count = 0;
  assert.deepEqual(await searchTelegramQuark('希望', { now: () => now, deadline: now - 1, read: async () => { count++; } }), []);
  assert.equal(count, 0);
  const controller = new AbortController();
  await assert.rejects(searchTelegramQuark('希望', { aliases: ['Hope'], now: () => now, signal: controller.signal, read: async () => { count++; controller.abort(); return ''; } }), { name: 'AbortError' });
  assert.equal(count, 1);
});

test('does not accept redirects outside the public channel and preserves bounded errors', async () => {
  const rows = await searchTelegramQuark('希望', { now: () => now, read: async () => ({ html: post(10, '希望 (2026)', link), url: 'https://example.com/article' }) });
  assert.deepEqual([...rows], []);
  const failed = await searchTelegramQuark('希望', { now: () => now, read: async () => { throw new Error('request timeout'); } });
  assert.equal(failed.reason, '公开频道搜索超时');
});

const channelPost = (channel, ...args) => post(...args).replaceAll('Quark_Movies', channel);

test('default catalog covers verified film, series and animation channels without duplicate usernames', () => {
  assert.equal(DEFAULT_QUARK_TELEGRAM_CHANNELS.length, 44);
  assert.equal(new Set(DEFAULT_QUARK_TELEGRAM_CHANNELS.map(value => value.toLowerCase())).size, DEFAULT_QUARK_TELEGRAM_CHANNELS.length);
  assert.deepEqual(DEFAULT_QUARK_TELEGRAM_CHANNELS.slice(8, 12), ['wangpan_HD', 'jnjy_5', 'kkwpzy', 'quark_ziyuan']);
  for (const channel of ['Quark_Movies', 'panpansou', 'Netdisk_Movies', 'kuakedongman', 'guoman4K', 'yunpanx', 'WFYSFX03', 'seedhub_pro', 'mqte5', 'jpnd5']) assert.ok(DEFAULT_QUARK_TELEGRAM_CHANNELS.includes(channel));
  assert.ok(Object.isFrozen(DEFAULT_QUARK_TELEGRAM_CHANNELS));
});

test('the first batch can find a dated Chinese title in a new channel without inheriting a different year', async () => {
  const calls = [], search = createTelegramSearch();
  const rows = await search('我,许可', { year: 2026, now: () => now, read: async value => {
    const channel = new URL(value).pathname.split('/').at(-1);
    calls.push(channel);
    return channel === 'WFYSFX03' ? channelPost(channel, 20, '我，许可 (2026)', link)
      + channelPost(channel, 19, '我许可 (2021)', link.replace('abc', 'def')) : '';
  } });
  assert.equal(calls.length, 8);
  assert.deepEqual(rows.map(row => row.url), [link]);
});

test('channel admission inspects only same-channel post text and actual public Quark links', () => {
  const options = { url: 'https://t.me/s/Other_Channel', channel: 'Other_Channel' };
  const html = channelPost('Other_Channel', 10, '希望 (2026)', `<a href="${link}">夸克</a>`);
  assert.deepEqual(inspectQuarkTelegramChannel(html, options), { readable: true, hasQuarkLinks: true });
  const unrelated = `<header>${link}</header>` + channelPost('Other_Channel', 10, '希望 (2026)', `<script>${link}</script><!--${link}--><img data-link="${link}">暂无链接`) + post(20, '希望 (2026)', link);
  assert.deepEqual(inspectQuarkTelegramChannel(unrelated, options), { readable: true, hasQuarkLinks: false });
  for (const url of ['http://t.me/s/Other_Channel', 'https://t.me.evil/s/Other_Channel', 'https://t.me/s/Another_Channel', 'https://user:secret@t.me/s/Other_Channel', 'https://t.me/Other_Channel/10']) assert.equal(inspectQuarkTelegramChannel(html, { ...options, url }).readable, false);
  assert.equal(inspectQuarkTelegramChannel(post(10, '希望 (2026)', link), options).readable, false);
  assert.equal(inspectQuarkTelegramChannel('x'.repeat(512 * 1024 + 1), options).readable, false);
});

test('extraction binds each allowed channel to its own posts, film identity and dated footer', () => {
  const html = channelPost('ucquark', 10, '希望 Hope (2026)', link, '2026-10-12T00:00:00Z') + post(9, '希望 (2026)', link.replace('abc123456789', 'bbb123456789')) + channelPost('ucquark', 8, '另一个电影 (2026)', link.replace('abc123456789', 'ccc123456789'));
  const result = extract(html, { url: 'https://t.me/s/ucquark' });
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].url, link);
  assert.equal(result.rows[0].publishedAt, Date.parse('2026-10-12T00:00:00Z'));
  assert.equal(result.nextBefore, '8');
  assert.deepEqual(extract(html, { url: 'https://t.me/s/Unknown_Channel' }).rows, []);
  assert.equal(extractQuarkTelegramResults(channelPost('Fixture_Channel', 10, '希望 (2026)', link), { url: 'https://t.me/s/Fixture_Channel', title: '希望', year: 2026, now, channels: ['Fixture_Channel'] }).rows.length, 1);
});

test('accepts the observed bracketed title label without borrowing a later differently titled section', () => {
  const html = channelPost('gokuapan', 10, '希望 (2026)', link).replace('名称：', '【标题】：');
  assert.equal(extract(html, { url: 'https://t.me/s/gokuapan' }).rows.length, 1);
  const mixed = channelPost('gokuapan', 10, '希望 (2026)', `暂无资源<br/>【标题】：另一个电影 (2026)<br/>${link}`).replace('名称：', '【标题】：');
  assert.deepEqual(extract(mixed, { url: 'https://t.me/s/gokuapan' }).rows, []);
});

test('standalone category tags on public posts expose only the adjacent dated title and its own links', () => {
  const options = { url: 'https://t.me/s/quark_ziyuan', title: '生化危机:爆发夜', aliases: [] };
  const tag = '<a href="?q=%23%E7%94%B5%E5%BD%B1">#电影</a><br/>';
  const title = '[4K全规格终极合集][<mark>生化危机</mark>：爆发夜 2026][DV+HDR10+]';
  const tagged = heading => channelPost('quark_ziyuan', 11, heading,
    '夸克：' + link + '<br/>' + tag + '另一部电影 (2026)<br/>' + link.replace('abc', 'ddd')).replace('名称：<b>', tag + '<b>');
  assert.deepEqual(extract(tagged(title), options).rows.map(row => row.url), [link]);
  for (const heading of [title.replace('2026', '2025'), title + ' (2025)', '其他电影 (2026) 幕后纪录片 ' + title, '简介：' + title]) {
    assert.deepEqual(extract(tagged(heading), options).rows, []);
  }
});

test('a complete canonical Telegram page stops at the last page and ignores foreign or malformed cursors', async () => {
  for (const href of ['', 'https://other.invalid/s/Quark_Movies?q=希望&before=21',
    '/s/Other_Channel?q=希望&before=21', '/s/Quark_Movies?q=其他&before=21',
    '/s/Quark_Movies?q=希望&before=20', '/s/Quark_Movies?q=希望&before=21&before=3']) {
    const search = createQuarkTelegramSearch(), calls = [];
    const options = { year: 2026, now: () => now, read: async url => {
      calls.push(url);
      return '<head><link rel="canonical" href="/s/Quark_Movies?q=希望&before=99">'
        + (href ? '<link rel="prev" href="' + href + '">' : '') + '</head>' + post(21, '希望 (2026)', link);
    } };
    const first = await search('希望', options);
    assert.deepEqual(first.map(row => row.url), [link]);
    assert.equal(first.pending, false);
    await search('希望', { ...options, page: 1 });
    assert.deepEqual(calls, [pageUrl]);
  }
});

test('a confirmed older page follows the first alias sample and uses only the oldest same-channel post', async () => {
  const channels = [...DEFAULT_QUARK_TELEGRAM_CHANNELS.slice(0, 10)], calls = [];
  const search = createTelegramSearch({ channels });
  const options = { aliases: ['Hope'], year: 2026, now: () => now, read: async value => {
    const url = new URL(value), channel = url.pathname.split('/').at(-1);
    calls.push(value);
    const canonical = '<link rel="canonical" href="' + value + '&before=99">';
    if (url.searchParams.has('before')) return '<head><link rel="canonical" href="' + value + '"></head>' + post(10, '希望 (2026)', link);
    const prev = value === pageUrl ? '<link rel="prev" href="/s/Quark_Movies?q=希望&amp;before=21">' : '';
    return '<head>' + canonical + prev + '</head>' + channelPost(channel, 21, '希望 (2021)', link)
      + channelPost('Other_Channel', 1, '希望 (2026)', link);
  } };
  let result;
  for (let page = 0; page < 3; page++) result = await search('希望', { ...options, page });
  assert.equal(calls.length, 21);
  assert.equal(calls[18], pageUrl + '&before=21');
  assert.deepEqual(result.map(row => row.url), [link]);
  assert.equal(result.pending, false);
});

test('more searches untouched channels before aliases or older pages even after useful results', async () => {
  const search = createTelegramSearch(), calls = []; let active = 0, maximumActive = 0;
  const options = { aliases: ['Hope'], year: 2026, now: () => now, read: async (url, duration, maxBytes, end, signal) => {
    const address = new URL(url), channel = address.pathname.split('/').at(-1);
    calls.push({ channel, q: address.searchParams.get('q'), before: address.searchParams.get('before') });
    assert.ok(duration <= 3000 && maxBytes === 512 * 1024 && end === now + 35000 && signal instanceof AbortSignal);
    maximumActive = Math.max(maximumActive, ++active); await new Promise(resolve => setImmediate(resolve)); active--;
    return channelPost(channel, 30, '希望 Hope (2026)', link.replace('abc123456789', String(DEFAULT_QUARK_TELEGRAM_CHANNELS.indexOf(channel) + 100).padEnd(12, '0')));
  } };
  const first = await search('希望', options);
  assert.equal(first.length, 8); assert.equal(first.pending, true);
  assert.equal(first.progress.attemptedChannels, 8);
  for (let batch = 1; batch < 6; batch++) await search('希望', { ...options, page: 1 });
  assert.equal(calls.length, 48); assert.equal(maximumActive, 2);
  const channels = 40;
  assert.deepEqual(calls.slice(0, channels).map(call => call.channel), DEFAULT_QUARK_TELEGRAM_CHANNELS.slice(0, channels));
  assert.ok(calls.slice(0, channels).every(call => call.q === '希望' && call.before === null));
  assert.ok(calls.slice(channels).every(call => call.q === 'Hope' && call.before === null));
  await search('希望', { ...options, page: 1 });
  assert.deepEqual(calls.slice(48, 52).map(call => call.channel), DEFAULT_QUARK_TELEGRAM_CHANNELS.slice(channels));
});

test('a large discovered list leaves room for compact and official aliases before resuming untouched channels', async () => {
  const extras = Array.from({ length: 128 - DEFAULT_QUARK_TELEGRAM_CHANNELS.length }, (_, i) => 'OtherChannel' + i), calls = [];
  const search = createTelegramSearch({ resolveChannels: async () => [...DEFAULT_QUARK_TELEGRAM_CHANNELS, ...extras] });
  const title = '生化危机:爆发夜', options = { aliases: ['Resident Evil'], year: 2026, now: () => now, read: async value => {
    const url = new URL(value), channel = url.pathname.split('/').at(-1), q = url.searchParams.get('q');
    calls.push({ channel, q });
    return q === 'Resident Evil' && channel === 'WFYSFX03' ? channelPost(channel, 20, 'Resident Evil (2026)', link) : '';
  } };
  let results;
  for (let batch = 0; batch < 6; batch++) results = await search(title, { ...options, page: batch });
  assert.equal(results.progress.totalChannels, 128);
  assert.equal(calls.length, 48);
  assert.deepEqual(calls.slice(0, 40).map(row => row.channel), DEFAULT_QUARK_TELEGRAM_CHANNELS.slice(0, 40));
  assert.equal(calls.filter(row => row.q === '生化危机爆发夜').length, 4);
  assert.equal(calls.filter(row => row.q === 'Resident Evil').length, 4);
  assert.deepEqual(results.map(row => row.url), [link]);
  await search(title, { ...options, page: 1 });
  assert.deepEqual(calls.slice(48).map(row => row.channel), [...DEFAULT_QUARK_TELEGRAM_CHANNELS.slice(40), ...extras].slice(0, 8));
  assert.ok(calls.slice(48).every(row => row.q === title));
});

test('slow shared deadlines reserve early compact and official queries for responsive channels only', async () => {
  const search = createTelegramSearch(), calls = [], title = '生化危机：爆发夜';
  let time = now;
  const options = { aliases: ['Resident Evil'], year: 2026, deadline: now + 35000, now: () => time, read: async value => {
    const url = new URL(value), channel = url.pathname.split('/').at(-1), q = url.searchParams.get('q');
    calls.push({ channel, q });
    if (DEFAULT_QUARK_TELEGRAM_CHANNELS.slice(0, 4).includes(channel)) throw new Error('timeout');
    if (q === 'Resident Evil') return channelPost(channel, 22, 'Resident Evil (2026)', link);
    return '';
  } };
  await search(title, options);
  assert.deepEqual(calls.map(call => call.channel), DEFAULT_QUARK_TELEGRAM_CHANNELS.slice(0, 8));
  time += 25000; // Slow providers consumed most of the shared 35 second search.
  const rows = await search(title, { ...options, page: 1 });
  assert.equal(calls.length, 16);
  assert.deepEqual(rows.map(row => row.url), [link]);
  assert.deepEqual(calls.slice(8, 12).map(call => call.q), ['生化危机爆发夜', '生化危机爆发夜', 'Resident Evil', 'Resident Evil']);
  assert.deepEqual(calls.slice(12).map(call => call.channel), DEFAULT_QUARK_TELEGRAM_CHANNELS.slice(8, 12));
  assert.equal(rows.progress.failedChannels, 4);
});

test('publishes partial results while another channel is still being read and deduplicates cross-channel dates and codes', async () => {
  const search = createTelegramSearch({ channels: ['Alpha_Channel', 'Bravo_Channel'] });
  let release, notified;
  const partial = new Promise(resolve => { notified = resolve; });
  const pending = search('希望', { year: 2026, now: () => now, onResults: rows => notified(rows), read: async url => {
    const address = new URL(url), channel = address.pathname.split('/').at(-1);
    if (address.searchParams.has('before')) return '';
    if (channel === 'Bravo_Channel') await new Promise(resolve => { release = resolve; });
    return channelPost(channel, 30, '希望 (2026)', link + (channel === 'Alpha_Channel' ? '?pwd=AB12' : ''), channel === 'Alpha_Channel' ? '2026-10-10T00:00:00Z' : '2026-10-14T00:00:00Z');
  } });
  assert.equal((await partial)[0].url, link + '?pwd=AB12');
  release();
  const result = await pending;
  assert.equal(result.length, 1); assert.equal(result[0].url, link + '?pwd=AB12');
  assert.equal(result[0].publishedAt, Date.parse('2026-10-14T00:00:00Z'));
  assert.equal(result[0][quarkPasswordDate], Date.parse('2026-10-10T00:00:00Z'));
});

test('failed channels are isolated while normal empty searches retain their alias and other sources finish', async () => {
  const search = createTelegramSearch({ channels: ['Alpha_Channel', 'Bravo_Channel', 'Charlie_Channel'] }), calls = [];
  const result = await search('希望', { aliases: ['Hope'], year: 2026, now: () => now, read: async url => {
    const address = new URL(url), channel = address.pathname.split('/').at(-1), q = address.searchParams.get('q'); calls.push({ channel, q });
    if (channel === 'Alpha_Channel') throw new Error('request timeout');
    return channel === 'Bravo_Channel' ? '' : channelPost(channel, 30, '希望 Hope (2026)', link);
  } });
  assert.equal(result.length, 1); assert.equal(result.pending, false); assert.equal(result.progress.failedChannels, 1);
  assert.equal(result.reason, undefined);
  assert.equal(calls.filter(call => call.channel === 'Alpha_Channel').length, 1);
  assert.deepEqual(calls.filter(call => call.channel === 'Bravo_Channel').map(call => call.q), ['希望', 'Hope']);
  assert.ok(calls.filter(call => call.channel === 'Charlie_Channel').length > 1);
  const more = await search('希望', { aliases: ['Hope'], year: 2026, page: 1, now: () => now, read: async () => assert.fail('finished and failed sources must not restart') });
  assert.equal(more.pending, false);
  assert.equal(more.reason, undefined);
});

test('recognizes successful HTTP responses containing outage or verification pages without exposing their contents', async () => {
  for (const html of ['Service Unavailable', '<title>503 Service Temporarily Unavailable</title>', '<html><body><h1>502 Bad Gateway</h1></body></html>', '<title>Just a moment...</title>', '<h1>人机验证</h1>', '<div class="g-recaptcha"></div>']) {
    const search = createQuarkTelegramSearch();
    const rows = await search('希望', { now: () => now, read: async url => ({ url, html: html + '\nprivate upstream detail' }) });
    assert.equal(rows.reason, '公开频道暂时无法读取', html);
    assert.equal(rows.progress.failedChannels, 1);
    assert.equal(rows.pending, false);
  }
});

test('real empty pages and posts discussing verification are not treated as channel errors', async () => {
  for (const html of ['', '<html><title>Telegram</title><body>No results found</body></html>', post(10, 'Service Unavailable (2026)', '人机验证 g-recaptcha ' + link)]) {
    const rows = await createQuarkTelegramSearch()('希望', { year: 2026, now: () => now, read: async () => html });
    assert.equal(rows.length, 0);
    assert.equal(rows.reason, undefined);
    assert.equal(rows.progress.failedChannels, 0);
  }
});

test('all failed channels still report an outage on continuation without extra reads, and retry resets the state', async () => {
  const search = createTelegramSearch({ channels: ['Alpha_Channel', 'Bravo_Channel'] });
  const calls = [];
  const options = { now: () => now, read: async url => {
    calls.push(new URL(url).pathname);
    if (calls.length === 1) throw new Error('private upstream detail');
    return 'Service Unavailable';
  } };
  for (const page of [0, 1]) {
    const rows = await search('希望', { ...options, page });
    assert.equal(rows.reason, '公开频道暂时无法读取');
    assert.equal(rows.progress.failedChannels, 2);
    assert.equal(rows.pending, false);
  }
  assert.deepEqual(calls, ['/s/Alpha_Channel', '/s/Bravo_Channel']);
  const retry = await search('希望', { ...options, page: 0, read: async () => '' });
  assert.equal(retry.reason, undefined);
  assert.equal(retry.progress.failedChannels, 0);
});

test('a healthy empty channel clears the all-failed state after a catalog update', async () => {
  let channels = ['Alpha_Channel'];
  const search = createTelegramSearch({ channels, resolveChannels: async () => channels });
  const options = { now: () => now, read: async url => url.includes('Alpha_Channel') ? '<title>安全验证</title>' : '' };
  assert.equal((await search('希望', options)).reason, '公开频道暂时无法读取');
  channels = ['Alpha_Channel', 'Bravo_Channel'];
  const partial = await search('希望', { ...options, page: 1 });
  assert.equal(partial.progress.failedChannels, 1);
  assert.equal(partial.reason, undefined);
  channels = ['Alpha_Channel'];
  assert.equal((await search('希望', { ...options, page: 1 })).reason, '公开频道暂时无法读取');
});

test('read timeout aborts only the slow channel and preserves already found results for more', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const search = createTelegramSearch({ channels: ['Alpha_Channel', 'Bravo_Channel'] }); let readSignal, notified;
  const partial = new Promise(resolve => { notified = resolve; });
  const started = Date.now();
  const pending = search('希望', { year: 2026, deadline: started + 50, onResults: notified, read: async (url, duration, bytes, end, signal) => {
    const channel = new URL(url).pathname.split('/').at(-1);
    if (channel === 'Alpha_Channel') { readSignal = signal; return new Promise(() => {}); }
    return channelPost(channel, 30, '希望 (2026)', link);
  } });
  assert.equal((await partial).length, 1);
  t.mock.timers.tick(49); assert.equal(readSignal.aborted, false);
  t.mock.timers.tick(1);
  const result = await pending;
  assert.equal(result.length, 1); assert.equal(readSignal.aborted, true); assert.equal(result.pending, true);
  assert.equal(result.reason, '公开频道搜索超时'); assert.ok(Date.now() - started < 1000);
});

test('redirects to another allowed channel never lend its posts or pagination to the requested channel', async () => {
  const search = createTelegramSearch({ channels: ['Alpha_Channel', 'Bravo_Channel'] }), calls = [];
  const result = await search('希望', { year: 2026, now: () => now, read: async url => {
    const channel = new URL(url).pathname.split('/').at(-1); calls.push(channel);
    return channel === 'Alpha_Channel' ? { url: 'https://t.me/s/Bravo_Channel', html: channelPost('Bravo_Channel', 10, '希望 (2026)', link) } : '';
  } });
  assert.equal(result.length, 0); assert.equal(result.progress.failedChannels, 1);
  assert.deepEqual(calls, ['Alpha_Channel', 'Bravo_Channel']);
});

test('trusted channel updates preserve cursors, prioritize the new primary task and reject invalid usernames', async () => {
  let refresh = 0;
  const search = createTelegramSearch({ channels: ['Alpha_Channel'], resolveChannels: async ({ read, deadline, signal }) => {
    assert.equal(typeof read, 'function'); assert.equal(deadline, now + 35000); assert.equal(signal, undefined);
    return ++refresh === 1 ? ['Alpha_Channel'] : ['alpha_channel', 'Bravo_Channel', '../Other', 'https://evil.example', 'x', 'Bravo_Channel'];
  } }), calls = [];
  const options = { year: 2026, now: () => now, read: async url => {
    const address = new URL(url), channel = address.pathname.split('/').at(-1), before = address.searchParams.get('before'); calls.push({ channel, before });
    return before ? '' : channelPost(channel, 30, '希望 (2026)', link);
  } };
  await search('希望', options);
  const result = await search('希望', { ...options, page: 1 });
  assert.equal(result.progress.totalChannels, 2);
  assert.deepEqual(calls.slice(0, 3), [{ channel: 'Alpha_Channel', before: null }, { channel: 'Bravo_Channel', before: null }, { channel: 'Alpha_Channel', before: '30' }]);
  assert.equal(calls.filter(call => call.channel.toLowerCase() === 'alpha_channel' && call.before === null).length, 1);
});

test('failed catalog refresh retains static channels and a successful empty result does not import body channels', async () => {
  const calls = [], search = createTelegramSearch({ channels: ['Alpha_Channel'], resolveChannels: async () => { throw new Error('private upstream detail'); } });
  const result = await search('希望', { year: 2026, now: () => now, read: async url => {
    calls.push(new URL(url).pathname);
    return channelPost('Other_Channel', 30, '希望 (2026)', link) + '<a href="https://t.me/s/Injected_Channel">频道</a>';
  } });
  assert.equal(result.length, 0); assert.equal(result.pending, false);
  assert.equal(result.reason, '公开频道目录暂时无法更新');
  assert.deepEqual(calls, ['/s/Alpha_Channel']);
});

test('authoritative channel health disables a source and restoration resumes its original cursor', async () => {
  const revisions = [['Alpha_Channel', 'Bravo_Channel'], ['Bravo_Channel'], ['Alpha_Channel', 'Bravo_Channel']], calls = [];
  const search = createTelegramSearch({ channels: revisions[0], resolveChannels: async () => revisions.shift() });
  const options = { year: 2026, now: () => now, read: async url => {
    const address = new URL(url), channel = address.pathname.split('/').at(-1), before = address.searchParams.get('before');
    calls.push({ channel, before });
    return channelPost(channel, before ? Number(before) - 10 : 1000, '希望 (2026)', link);
  } };
  await search('希望', options);
  const disabledAt = calls.length, inactive = await search('希望', { ...options, page: 1 }), restoredAt = calls.length;
  assert.equal(inactive.progress.totalChannels, 1);
  assert.ok(calls.slice(disabledAt).every(call => call.channel === 'Bravo_Channel'));
  const restored = await search('希望', { ...options, page: 1 });
  assert.equal(restored.progress.totalChannels, 2);
  assert.deepEqual(calls[restoredAt], { channel: 'Alpha_Channel', before: '970' });
  assert.equal(calls.filter(call => call.channel === 'Alpha_Channel' && call.before === null).length, 1);
});

test('an empty active catalog dispatches nothing and refresh failure never revives inactive defaults', async () => {
  let refresh = 0, calls = 0;
  const search = createTelegramSearch({ channels: ['Alpha_Channel', 'Bravo_Channel'], resolveChannels: async () => {
    if (++refresh === 2) throw new Error('catalog refresh unavailable');
    return [];
  } });
  const options = { now: () => now, read: async () => { calls++; assert.fail('inactive channels must not be read'); } };
  for (let index = 0; index < 3; index++) {
    const rows = await search('希望', { ...options, page: index });
    assert.equal(rows.length, 0); assert.equal(rows.pending, false);
    assert.equal(rows.progress.totalChannels, 0);
    assert.equal(rows.reason, index === 1 ? '公开频道目录暂时无法更新' : '暂无可用的公开频道，请稍后重试');
  }
  assert.equal(calls, 0);
});
