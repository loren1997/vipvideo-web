import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createQuarkPublicIndexSearch } from '../lib/quark-public-index.mjs';
import { createQuarkSearchPool } from '../lib/quark-search-pool.mjs';
import { readText } from '../lib/network.mjs';

const query = { title: '我,许可', year: '2026' };
const tv = 'www.quarktv.com', forum = 'quark4k.com', api = 'squark.cc.cd', htp = 'houtupan.com';
const name = '我，许可 (2026)';
const share = 'https://pan.quark.cn/s/abcde1234567';
const item = (title = name, url = share) => ({ title, links: [{ type: 'quark', url }] });
const post = (id, url) => ({ type: 'posts', id, attributes: { contentHtml: '<p><a href="' + url + '">夸克下载</a></p>' } });
const topic = (title, id) => ({ type: 'discussions', attributes: { title }, relationships: { firstPost: { data: { type: 'posts', id } } } });
const card = (title = name, host = tv) => '<article class="excerpt excerpt-1"><header><h2><a href="https://' + host + '/123.html">' + title + '</a></h2></header></article>';
const page = cards => '<html><body>' + cards.join('') + '</body></html>';
const options = { now: () => 0, deadline: 16000 };
const empty = host => host === tv || host === htp ? page([]) : '{"code":200,"data":[]}';
const response = (body, statusCode = 200) => Object.assign(Readable.from([body]), { headers: {}, statusCode });
async function search(reader, { movie = query, ...overrides } = {}, provider = createQuarkPublicIndexSearch()) {
  const reads = [], rows = [];
  const result = await provider(movie, { ...options, ...overrides, onResults: batch => rows.push(...batch),
    read: async url => { const value = new URL(url); reads.push(value); return reader(value) ?? empty(value.host); } });
  return { ...result, rows, reads };
}

test('indexes try full-width and compact names then alternate words within one URL per index per round', async () => {
  const provider = createQuarkPublicIndexSearch();
  const run = async page => {
    const urls = [];
    const result = await provider({ title: '生化危机: 爆发夜', aliases: ['Resident Evil'], year: '2026' },
      { ...options, page, read: async url => { const u = new URL(url); urls.push(u); return empty(u.host); } });
    return [result.more, Object.fromEntries(urls.map(u => [u.host, u.searchParams.get('s') || u.searchParams.get('kw') || u.searchParams.get('filter[q]')]))];
  };
  assert.deepEqual(await run(0), [true, { [tv]: '生化危机爆发夜', [api]: '生化危机：爆发夜', [forum]: '生化危机：爆发夜', [htp]: '生化危机：爆发夜' }]);
  assert.deepEqual(await run(1), [true, { [tv]: '生化危机：爆发夜', [api]: '生化危机爆发夜', [forum]: '生化危机爆发夜', [htp]: '生化危机爆发夜' }]);
  assert.deepEqual(await run(2), [false, { [tv]: 'Resident Evil', [api]: 'Resident Evil', [forum]: 'Resident Evil', [htp]: 'Resident Evil' }]);
});

test('more advances validated listings instead of repeating exhausted indexes, and stops after three rounds', async () => {
  const movie = { title: '流浪地球', year: '2019' }, title = '流浪地球 (2019)';
  const encoded = encodeURIComponent(movie.title);
  const reader = u => {
    if (u.host === htp) {
      const current = Number(u.searchParams.get('paged') || 1);
      return page(['<a href="https://houtupan.com/?s=' + encoded + '&#038;paged=' + (current + 1) + '">下页</a>',
        '<article class="excerpt"><h2><a href="https://houtupan.com/?p=12">' + (current === 2 ? title : '流浪地球2 (2023)') +
        '</a></h2><p class="note">[夸克网盘]]' + share + ' 导演</p></article>']);
    }
    if (u.host === tv) {
      if (u.pathname === '/') return page(['<a href="https://www.quarktv.com/page/2?s=' + encoded + '">下一页</a>']);
      if (u.pathname === '/page/2') return page([card(title)]);
      return JSON.stringify({ post_id: 123, resources: [{ url: share + '2' }] });
    }
    if (u.host === forum) {
      const offset = Number(u.searchParams.get('page[offset]'));
      return JSON.stringify({ meta: { page: { offset, total: 70, limit: 20 } }, data: [topic(offset === 40 ? title : '流浪地球 (2014)', 'id')],
        included: [post('id', share + '3')], links: { next: 'https://other.invalid/private' } });
    }
  };
  const run = (page, continuation) => search(reader, { movie, page, continuation });
  const first = await run(0);
  assert.equal(first.more, true);
  assert.deepEqual(first.rows, []);
  const second = await run(1, first.continuation);
  assert.deepEqual(second.rows.map(row => row.url).sort(), [share, share + '2']);
  assert.equal(second.more, true);
  assert.deepEqual(second.reads.map(url => url.host).sort(), [htp, forum, tv, tv]);
  assert.equal(second.reads.find(url => url.host === htp).searchParams.get('paged'), '2');
  assert.equal(second.reads.find(url => url.host === forum).searchParams.get('page[offset]'), '20');
  const third = await run(2, second.continuation);
  assert.deepEqual(third.reads.map(url => url.host).sort(), [htp, forum]);
  assert.deepEqual(third.rows.map(row => row.url), [share + '3']);
  assert.equal(third.more, false);
});

test('unrelated words, off-site URLs, out-of-order offsets and extra parameters never advertise a next page', async () => {
  const result = await search(u => {
    if (u.host === htp) return page(['<a href="https://houtupan.com/?s=other&amp;paged=2">2</a>']);
    if (u.host === tv) return page(['<a href="https://www.quarktv.com.example/page/2?s=Test">2</a>',
      '<a href="https://www.quarktv.com/page/2?s=Test&redirect=other">2</a>']);
    if (u.host === forum) return JSON.stringify({ data: [], meta: { page: { offset: 1, total: 22, limit: 20 } } });
  }, { movie: { title: 'Test' } });
  assert.equal(result.more, false);
  assert.equal(result.reads.length, 4);
});

test('a later round reads additional exact TV matches with at most two detail requests per round', async () => {
  const reader = u => {
    if (u.host !== tv) return;
    if (u.pathname === '/') return page([card(), card(), card().replace('123', '234'), card().replace('123', '345')]);
    const id = u.searchParams.get('post_id');
    return JSON.stringify({ post_id: id, resources: [{ url: share + id }] });
  };
  const first = await search(reader);
  assert.deepEqual(first.rows.map(row => row.url), [share + '123', share + '234']);
  const second = await search(reader, { page: 1, continuation: first.continuation });
  assert.deepEqual(second.rows.map(row => row.url), [share + '345']);
  assert.equal(second.reads.filter(url => url.host === tv).length, 2);
});

test('more resumes a queued listing or detail without losing the skipped index or rereading successful posts', async () => {
  const provider = createQuarkPublicIndexSearch(), movie = { title: '星际穿越', year: '2014' };
  const heading = '星际穿越 (2014)';
  let busy = true;
  const reader = u => {
    if (u.host === tv && u.pathname === '/') return page([card(heading), card(heading).replace('123', '234')]);
    const id = u.searchParams.get('post_id');
    if (busy && (u.host === api || id === '234')) throw Object.assign(new Error('queue'), { quarkPoolLocal: true });
    if (u.host === api) return JSON.stringify({ code: 200, data: [item(heading, share + 'lookup')] });
    if (id) return JSON.stringify({ post_id: Number(id), resources: [{ url: share + id }] });
  };
  const first = await search(reader, { movie }, provider);
  assert.deepEqual(first.rows.map(row => row.url), [share + '123']);
  assert.equal(first.more, true);
  busy = false;
  const second = await search(reader, { movie, page: 1, continuation: first.continuation }, provider);
  assert.deepEqual(second.rows.map(row => row.url).sort(), [share + '234', share + 'lookup']);
  assert.deepEqual(second.reads.map(u => u.host).sort(), [api, tv, tv]);
  assert.equal(second.more, false);
});

test('a late response does not consume an index page or extend the three-round budget', async () => {
  const provider = createQuarkPublicIndexSearch();
  const movie = { title: '星际穿越', year: '2014' };
  let time = 0, continuation;
  for (let n = 0; n < 3; n++) {
    time = 0;
    const run = await search(u => { time = 16000; return empty(u.host); },
      { movie, page: n, now: () => time, continuation }, provider);
    assert.equal(run.more, n !== 2);
    assert.equal(run.reads[0]?.searchParams.get('s'), movie.title);
    continuation = run.continuation;
  }
});

test('the pool deduplicates TV post IDs across query spellings and clears them for a fresh retry', async () => {
  const posts = [];
  const pool = createQuarkSearchPool({
    store: { meta: () => undefined, setMeta() {} },
    request: async () => response('{"results":[]}'), googleSearch: async () => [],
    publicIndexSearch: createQuarkPublicIndexSearch(),
    webRequest: async url => {
      const u = new URL(url);
      if (u.host !== tv) return response(empty(u.host));
      if (u.pathname === '/') return response(page([card()]));
      posts.push(u.searchParams.get('post_id'));
      return response(JSON.stringify({ post_id: 123, resources: [{ url: share }] }));
    },
  });
  const round = async opts => {
    const url = 'https://manual.example/api/search?kw=' + encodeURIComponent(query.title);
    await readText(await pool.request(url, { year: query.year, ...opts }));
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
  };
  try {
    await round({});
    assert.deepEqual(posts, ['123']);
    await round({ webSearch: true, forceRefresh: true });
    assert.deepEqual(posts, ['123']);
    await round({ webSearch: true, forceRefresh: true, restart: true });
    assert.deepEqual(posts, ['123', '123']);
  } finally { await pool.stop(); }
});

test('third round can use a second alias instead of repeating the first spelling', async () => {
  const movie = { title: '片名', aliases: ['第一别名', 'Second Alias'], year: '2026' };
  const result = await search(u => u.host === api ? JSON.stringify({ code: 200, data: [item('Second Alias (2026)')] }) : undefined,
    { page: 2, movie });
  assert.deepEqual(result.rows.map(row => row.url), [share]);
  assert.ok(result.reads.every(u => [...u.searchParams.values()].includes('Second Alias')));
});

test('a punctuated film title can try both common spellings and still reach the next listing', async () => {
  const reader = u => u.host === tv ? page(['<a href="https://www.quarktv.com/page/2?s=' + encodeURIComponent('我许可') + '">2</a>']) : undefined;
  const first = await search(reader);
  const second = await search(reader, { page: 1, continuation: first.continuation });
  const third = await search(reader, { page: 2, continuation: second.continuation });
  assert.deepEqual([first, second, third].map(result => {
    const url = result.reads.find(u => u.host === tv);
    return [url.pathname, url.searchParams.get('s')];
  }), [['/', '我许可'], ['/', '我，许可'], ['/page/2', '我许可']]);
});

test('Houtupan binds a single explicit Quark excerpt to its own matching heading and never requests a result URL', async () => {
  const own = 'https://houtupan.com/?p=582';
  const entry = (title, note, target = own) => '<article class="excerpt"><header><h2><a href="' + target +
    '">[夸克网盘]' + title + '</a></h2></header><p class="note">\n[夸克网盘]' + note + ' 导演: 测试</p></article>';
  const folder = share + '?pwd=code#/list/share/' + 'a'.repeat(32);
  const html = page([
    entry('我，许可 (2025)', share), entry('其他电影 (2026)', share), entry('我，许可', share),
    entry(name, share, 'https://houtupan.com.example/?p=582'), entry(name, share.replace('.cn', '.cn.example')),
    entry(name, share + ' ' + share + '2'), entry(name, share + '...'), entry(name, share + '#/other'),
    entry('我，<em>许可</em> (2026)剧情 / 喜剧 3.1G', folder), '<aside>' + share + '</aside>',
  ]);
  const result = await search(u => u.host === htp ? html : undefined);
  assert.deepEqual(result.reads.filter(u => u.host === htp).map(u => u.href), ['https://houtupan.com/?s=' + encodeURIComponent('我，许可')]);
  assert.deepEqual(result.rows, [{ name: '[夸克网盘]我，许可 (2026)剧情 / 喜剧 3.1G', url: folder }]);
});

test('TV index only requests a fixed same-site numeric post ID from a matching card and verifies it', async () => {
  const listing = page([card('我，许可 2025'), card(name, tv + '.example'), card('我，许可'), card('我，<em>许可</em>.2026.高清')]);
  const run = id => search(u => {
    if (u.host !== tv) return;
    if (u.pathname === '/') return listing;
    return JSON.stringify({ post_id: id, resources: [{ url: share }, { url: 'https://untrusted.example/' }, { url: share.replace('pan.quark.cn', 'pan.quark.cn.example') }] });
  });
  const good = await run(123);
  assert.deepEqual(good.reads.filter(u => u.host === tv).map(u => u.pathname + u.search), ['/?s=' + encodeURIComponent('我许可'), '/wp-json/postkit/v1/pan_view?post_id=123']);
  assert.equal(good.reads.length, 5);
  assert.deepEqual(good.rows, [{ url: share, name: '我，许可.2026.高清' }]);
  assert.deepEqual((await run(456)).rows, []);
});

test('a missing or empty TV detail does not pause other titles or hide the second version', async () => {
  const provider = createQuarkPublicIndexSearch();
  for (const failure of ['missing', 'empty', 'invalid']) {
    const run = await search(u => {
      if (u.host !== tv) return;
      if (u.pathname === '/') return page([card(), card(), card().replace('123', '234'), card().replace('123', '345')]);
      const id = u.searchParams.get('post_id');
      if (id === '123') {
        if (failure === 'missing') throw Object.assign(new Error('missing'), { httpStatus: 404 });
        return failure === 'empty' ? '{"post_id":123,"resources":[]}' : 'invalid';
      }
      return JSON.stringify({ post_id: id, resources: [{ url: share }] });
    }, {}, provider);
    assert.deepEqual(run.rows.map(row => row.url), [share]);
    assert.equal(run.reads.filter(u => u.host === tv).length, 3);
  }
});

test('discussion index rejects hidden posts and conflicting reverse relationships', async () => {
  const data = ['a', 'b', 'c'].map(id => ({ ...topic(name, id), id: '1' }));
  const included = [post('a', share), post('b', share + 'b'), post('c', share + 'c')];
  included[2].attributes.contentHtml = '<p>另一部影片 (2026)</p>' + included[2].attributes.contentHtml;
  included[0].attributes.isHidden = true;
  included[1].relationships = { discussion: { data: { type: 'discussions', id: '2' } } };
  const result = await search(u => u.host === forum ? JSON.stringify({ data, included }) : undefined);
  assert.deepEqual(result.rows, []);
});

test('discussion index binds included first posts by ID, excludes unrelated years and ignores missing references', async () => {
  const data = [topic('我，许可 2025', 'a'), topic(name, 'b'), topic('另一部 (2026)', 'c'), topic(name, 'd'), topic(name)];
  const included = [post('c', share + 'c'), post('a', share + 'a'), post('b', share), post(undefined, share + 'd')];
  const result = await search(u => u.host === forum ? JSON.stringify({ data, included }) : undefined);
  assert.deepEqual(result.rows.map(r => r.url), [share]);
});

test('resource index accepts bare exact titles, never borrows a year from metadata or reads other drive links', async () => {
  const data = [item('我许可'), item('我许可 (2025)', share + 'a'), item('另一部 2026', share + 'b'), item('我许可 2', share + 'd'),
    { title: name, links: [{ type: 'other', url: share + 'c' }] }, item(name, 'http://pan.quark.cn/s/abc123')];
  const result = await search(u => u.host === api ? JSON.stringify({ code: 200, data }) : undefined);
  assert.deepEqual(result.rows.map(r => [r.name, r.url]), [['我许可', share]]);
});

test('failures stay local to the index, observe cooldown and cancellation and do not expose upstream text', async () => {
  const provider = createQuarkPublicIndexSearch();
  let time = 0;
  const run = signal => search(u => {
    if (u.host === api) throw Object.assign(new Error('sensitive'), { httpStatus: 429 });
    if (u.host === tv) return '<html><title>安全验证</title></html>';
    return 'invalid';
  }, { now: () => time, deadline: 500000, signal }, provider);
  assert.doesNotMatch((await run()).reason, /sensitive/);
  assert.equal((await run()).reads.length, 0);
  time = 31000;
  assert.deepEqual((await run()).reads.map(u => u.host).sort(), [htp, forum, tv]);
  await assert.rejects(run(AbortSignal.abort()), { name: 'AbortError' });
  time = 301000;
  assert.equal((await run()).reads.length, 4);
});

test('public indexes share pool slots, stream results, preserve code and folder, and never fire for archived-only queries', async () => {
  const meta = new Map(), calls = [], scoped = share + '#/list/share/' + 'a'.repeat(32);
  let unblock, active = 0, peak = 0;
  const wait = new Promise(resolve => { unblock = resolve; });
  const pool = createQuarkSearchPool({
    store: { meta: k => meta.get(k), setMeta: (k,v) => meta.set(k,v) },
    request: async () => response('{"results":[]}'), googleSearch: async () => [],
    publicIndexSearch: createQuarkPublicIndexSearch(),
    webRequest: async (url, opts) => {
      const u = new URL(url);
      if (![tv, forum, api, htp].includes(u.host)) return response('<html></html>');
      calls.push({ u, opts }); active++; peak = Math.max(peak, active);
      try {
        if (u.host === forum) await wait;
        if (u.host === tv) return response('', 429);
        if (u.host === api) return response(JSON.stringify({ code: 200, data: [
          { title: name, links: [{ type: 'quark', url: scoped, password: 'good' }, { type: 'quark', url: share + '#invalid' }] },
        ] }));
        return response(empty(u.host));
      } finally { active--; }
    },
  });
  const read = async opts => JSON.parse(await readText(await pool.request('https://manual.example/api/search?kw=' + encodeURIComponent(query.title), { year: query.year, ...opts })));
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
  try {
    await read({ qasTelegram: true });
    await flush();
    assert.equal(calls.length, 0);
    await read({});
    await flush();
    const first = await read({ poll: true });
    assert.equal(first.pending, true);
    assert.equal(first.results.length, 1);
    assert.equal(first.results[0].url, scoped.replace('#', '?pwd=good#'));
    unblock(); await flush();
    const complete = await read({ poll: true });
    assert.equal(complete.pending, undefined);
    assert.equal(complete.moreAvailable, true);
    assert.equal(calls.length, 4);
    assert.ok(peak <= 2);
    for (const { u, opts } of calls) {
      assert.equal(u.protocol, 'https:');
      assert.equal(opts.followRedirects, false);
      assert.equal(opts.method, 'GET');
      assert.equal(opts.headers.cookie, undefined);
      assert.equal(opts.headers.authorization, undefined);
    }
  } finally { unblock(); await pool.stop(); }
});
