import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createCatalog } from '../lib/catalog.mjs';

const config = { sources: [{ id: 'a', name: '甲源', api: 'https://a.example/api.php?token=keep&ids=stale&wd=old', enabled: true }, { id: 'b', name: '乙源', api: 'https://b.example/api.php', enabled: true }] };
function response(list, extra = {}) { return Object.assign(Readable.from([Buffer.from(JSON.stringify({ list, ...extra }))]), { statusCode: 200, headers: {} }); }
function video(id, title = '影片', year = '2026', extra = {}) { return { vod_id: id, vod_name: title, vod_year: year, vod_play_from: '直链', vod_play_url: '正片$https://cdn.example/v.mp4?token=a%2Fb&dollar=$keep', ...extra }; }

test('detail extracts bounded public Quark shares without treating arbitrary URLs as resources', async () => {
  const catalog = createCatalog({ request: async () => response([video(1, '影片', '2026', {
    vod_content: '<a href="https://pan.quark.cn/s/ABC123456?pwd=test&amp;entry=source">资源</a> https://pan.quark.cn.evil/s/ABC123456 http://127.0.0.1/s/ABC123456',
    vod_down_url: 'https://pan.quark.cn/s/ABC123456',
  })]) });
  assert.deepEqual((await catalog.detail(config, 'a', '1')).quarkShares, ['https://pan.quark.cn/s/ABC123456?pwd=test']);
});

test('detail preserves only bounded explicit aliases for public resource searches', async () => {
  const catalog = createCatalog({ request: async () => response([
    video(1, '影片', '2026', { vod_sub: '影片 / <b>正式别名</b> / 正式别名 | Film Alias；其它别名', vod_en: 'film-url-slug' }),
    video(2, '无别名', '2026', { vod_en: 'not-a-real-alias' }),
    video(3, '无效别名', '2026', { vod_sub: 'https://example.com/link / ' + '长'.repeat(301) }),
  ]) });
  assert.deepEqual((await catalog.detail(config, 'a', '1')).aliases, ['正式别名', 'Film Alias']);
  assert.equal((await catalog.detail(config, 'a', '2')).aliases, undefined);
  assert.equal((await catalog.detail(config, 'a', '3')).aliases, undefined);
});

test('genre uses each source category ID and enforces year even when the source ignores its filter', async () => {
  const calls = [];
  const single = { sources: [{ ...config.sources[0], api: 'https://a.example/api?token=keep&year=1990&class=stale&sort_direction=asc' }] };
  const catalog = createCatalog({ request: async url => {
    calls.push(new URL(url));
    if (url.searchParams.get('ac') === 'list') return response([], { class: [
      { type_id: 1, type_name: '电影' }, { type_id: 77, type_name: '喜剧片', type_pid: 1 }, { type_id: 78, type_name: '恐怖片', type_pid: 1 },
    ] });
    return response([video(1, '符合筛选', '2024', { type_id: 77, type_name: '电影' }),
      video(2, '年份错误', '2023', { type_id: 77, type_name: '喜剧片' }),
      video(3, '类型错误', '2024', { type_id: 78, type_name: '恐怖片' }),
      video(4, '受限内容', '2024', { type_id: 77, type_name: '喜剧片', vod_class: '三级' })], { pagecount: 2 });
  } });
  const options = { genre: '喜剧', year: '2024' };
  const result = await catalog.browse(single, options);
  assert.deepEqual(result.groups.map(group => group.title), ['符合筛选']);
  assert.deepEqual(result.groups[0].genres, ['喜剧']); assert.equal(result.hasMore, true);
  assert.equal(calls[1].searchParams.get('t'), '77'); assert.equal(calls[1].searchParams.get('year'), '2024');
  assert.equal(calls[1].searchParams.get('token'), 'keep'); assert.equal(calls[1].searchParams.has('class'), false);
  assert.equal(calls[1].searchParams.has('sort_direction'), false); assert.equal(calls[0].searchParams.has('year'), false);
  assert.deepEqual(result.filters, { genre: '喜剧', year: '2024', country: '', platform: '', sort: 'updated' });
  result.facets.genres.length = 0;
  assert((await catalog.browse(single, options)).facets.genres.includes('恐怖')); assert.equal(calls.length, 2);
  await catalog.browse(single, { ...options, year: '2023' }); assert.equal(calls.length, 3);
});

for (const [category, root, typeName] of [['tv', '连续剧', '国产剧'], ['anime', '动漫', '日韩动漫']]) test(`${category} genres come from tags without searching the title or leaking adult items`, async () => {
  const catalog = createCatalog({ request: async url => url.searchParams.get('ac') === 'list' ? response([], { class: [{ type_id: 1, type_name: root }] }) : response([
    video(1, '正片', '2025', { type_id: 1, type_name: typeName, vod_class: '剧情,惊悚,恐怖' }),
    video(2, '恐怖惊悚只在标题', '2025', { type_id: 1, type_name: typeName, vod_class: '爱情' }),
    video(3, '受限正片', '2025', { type_id: 1, type_name: typeName, vod_class: '恐怖,限制级' }),
  ], { pagecount: 1 }) });
  for (const genre of ['恐怖', '惊悚']) {
    const result = await catalog.browse({ sources: [config.sources[0]] }, { category, genre });
    assert.deepEqual(result.groups.map(group => group.title), ['正片']);
    assert(result.groups[0].genres.includes(genre)); assert.equal(result.groups[0].category, category);
  }
});

test('release ordering uses validated premiere dates and never confuses resource updates with release dates', async () => {
  const catalog = createCatalog({ request: async url => url.searchParams.get('ac') === 'list' ? response([], { class: [{ type_id: 1, type_name: '电影' }] }) : response([
    video(1, '未知上映日期', '2026', { type_id: 1, vod_time: '2026-10-13 00:00:00', vod_pubdate: '2025-02-30' }),
    video(2, '较早', '2024', { type_id: 1, vod_pubdate: '2024-05-01(中国)/2024-04-03(海外)' }),
    video(3, '较新', '2025', { type_id: 1, vod_pubdate: '2025/6/7', vod_class: '喜剧,冒险' }),
    video(4, '老片', '1970', { type_id: 1, vod_pubdate: '1970-01-02' }),
  ], { pagecount: 3 }) });
  const state = { sources: [config.sources[0]] };
  const result = await catalog.browse(state, { sort: 'release' });
  assert.deepEqual(result.groups.map(group => group.title), ['较新', '较早', '老片', '未知上映日期']);
  assert.equal(result.groups[0].releaseDate, '2025-06-07'); assert.equal(result.groups[1].releaseDate, '2024-04-03');
  assert.equal(result.groups[3].releaseDate, ''); assert.equal(result.sortScope, 'loaded'); assert.equal(result.hasMore, true);
  assert(result.facets.years.includes('1970')); assert(result.facets.genres.includes('惊悚'));
  assert.deepEqual((await catalog.browse(state, { sort: 'year' })).groups.map(group => group.year), ['2026', '2025', '2024', '1970']);
});

test('validates browse filters before making an upstream request', async () => {
  let calls = 0;
  const catalog = createCatalog({ request: async () => { calls++; return response([]); } });
  for (const genre of ['任意', null, {}, ['喜剧']]) await assert.rejects(catalog.browse(config, { genre }), { status: 400 });
  for (const year of ['1899', '2024,2025', '2024<script>', '9999', 2024, null, []]) await assert.rejects(catalog.browse(config, { year }), { status: 400 });
  for (const sort of ['title', '', null, {}, ['release']]) await assert.rejects(catalog.browse(config, { sort }), { status: 400 });
  for (const country of [null, [], {}, '未知', '<img>']) await assert.rejects(catalog.browse(config, { country }), { status: 400 });
  for (const platform of [null, [], {}, 'Netfliix']) await assert.rejects(catalog.browse(config, { platform }), { status: 400 });
  assert.equal(calls, 0);
});

test('facets use currently cached source pages, merge co-productions, and require explicit Netflix metadata', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  let calls = 0, replace = false;
  const catalog = createCatalog({ request: async url => {
    calls++;
    if (url.searchParams.get('ac') === 'list') return response([], { class: [{ type_id: 1, type_name: '电影' }] });
    if (replace) return response([video(4, '新收录影片', '2025', { type_id: 1, vod_area: '加拿大' })], { pagecount: 1 });
    if (url.searchParams.get('pg') === '2') return response([video(3, '老片', '1974', { type_id: 1, vod_area: 'JP' })], { pagecount: 2 });
    return response([
      video(1, '合拍电影', '2024', { type_id: 1, ...(url.hostname === 'a.example' ? { vod_area: '韩国 / United States' } : { vod_tag: '剧情,Netflix Original', vod_area: '美国' }) }),
      video(2, 'Netflix 工作纪实', '2019', { type_id: 1, vod_area: '英国', vod_play_from: 'Netflix', vod_pubdate: '2019-01-01(日本)' }),
      video(9, '隐藏影片', '2027', { type_id: 1, vod_class: '限制级', vod_area: '瑞典' }),
    ], { pagecount: 2 });
  } });
  const page = await catalog.browse(config);
  assert.deepEqual(page.facets.years, ['2024', '2019']);
  assert.deepEqual(new Set(page.facets.countries), new Set(['韩国', '美国', '英国']));
  const count = calls;
  const selected = await catalog.browse(config, { country: 'KR', platform: 'netflix' });
  assert.deepEqual(selected.groups.map(group => group.title), ['合拍电影']);
  assert.equal(selected.groups[0].items.length, 2);
  assert.deepEqual(selected.facets.years, ['2024']);
  assert.deepEqual(new Set(selected.facets.countries), new Set(['美国', '韩国']));
  assert.equal(calls, count, 'changing local facets uses the same source results');
  const second = await catalog.browse(config, { page: 2 });
  assert.deepEqual(second.facets.years, ['2024', '2019', '1974']);
  assert(second.facets.countries.includes('日本'));
  const switched = await catalog.browse(config, { country: '日本' });
  assert.deepEqual(switched.groups, []);
  assert.deepEqual(switched.cachedMatches.map(group => group.title), ['老片']);
  assert.equal(switched.cachedMatches[0].items.length, 2);
  assert.equal(switched.hasMore, true);
  assert.deepEqual((await catalog.browse(config, { country: '日本', platform: 'netflix' })).cachedMatches, undefined);
  assert.deepEqual((await catalog.browse(config, { year: '1974', page: 2 })).facets.countries, ['日本']);
  assert.deepEqual((await catalog.browse(config, { source: 'a', platform: 'netflix' })).groups, []);
  replace = true; t.mock.timers.tick(180001);
  const fresh = await catalog.browse(config);
  assert.deepEqual(fresh.facets.years, ['2025']);
  assert.deepEqual(fresh.facets.countries, ['加拿大']);
});

test('grouped films retain genre labels from all sources and use the earliest reported premiere', async () => {
  const catalog = createCatalog({ request: async url => response([video(1, '同一影片', '2024', {
    type_name: '电影', vod_class: url.hostname === 'a.example' ? '喜剧' : '冒险',
    vod_pubdate: url.hostname === 'a.example' ? '2024-06-01' : '2024-03-02',
  })]) });
  const result = await catalog.search(config, '同一影片');
  assert.equal(result.groups.length, 1); assert.equal(result.groups[0].releaseDate, '2024-03-02');
  assert.deepEqual(result.groups[0].genres, ['喜剧', '冒险']);
  assert.equal(result.groups[0].items[0].releaseDate, '2024-06-01');
});

test('an explicitly restricted animation subtype stays out of normal animation genre results', async () => {
  const catalog = createCatalog({ request: async url => url.searchParams.get('ac') === 'list' ? response([], { class: [
    { type_id: 1, type_name: '动漫' }, { type_id: 2, type_name: '日本动漫', type_pid: 1 }, { type_id: 3, type_name: '里番动漫', type_pid: 1 },
  ] }) : response([video(1, '正常动漫', '2024', { type_id: 2, vod_class: '喜剧' }),
    video(2, '受限动漫', '2024', { type_id: 3, type_name: '动漫', vod_class: '喜剧' })], { pagecount: 1 }) });
  const result = await catalog.browse({ sources: [config.sources[0]] }, { category: 'anime', genre: '喜剧' });
  assert.deepEqual(result.groups.map(group => group.title), ['正常动漫']);
  const search = await catalog.search({ sources: [config.sources[0]] }, '动漫');
  assert.deepEqual(search.groups.map(group => group.title), ['正常动漫']);
});

test('oversized source taxonomy fails closed instead of scheduling unbounded child requests', async () => {
  let calls = 0;
  const catalog = createCatalog({ request: async () => { calls++; return response([], { class: Array.from({ length: 257 }, (_, index) => ({ type_id: index + 1, type_name: '喜剧片' })) }); } });
  const result = await catalog.browse({ sources: [config.sources[0]] }, { genre: '喜剧' });
  assert.deepEqual(result.groups, []); assert.match(result.failedSources[0].error, /安全上限/); assert.equal(calls, 1);
});

test('progressive lists retain in-flight results as quarantined sources return, dropping removed sources immediately', async () => {
  for (const mode of ['browse', 'search']) {
    const [a, b] = config.sources;
    const c = { ...a, id: 'c', api: 'https://c.example/api.php' };
    const configuredSources = [a, b, c];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const calls = [];
    const catalog = createCatalog({ request: async url => {
      if (url.searchParams.get('ac') === 'list') return response([], { class: [{ type_id: 1, type_name: '电影' }] });
      calls.push(url.hostname);
      if (url.hostname === 'c.example') await gate;
      return response([video(1, url.hostname, '2026', { type_name: '电影' })], { pagecount: 1 });
    } });
    const read = sources => {
      const state = { sources, configuredSources };
      return mode === 'browse' ? catalog.browse(state, { progressive: true }) : catalog.search(state, '影片', { progressive: true });
    };
    const initial = await read([b, c]);
    assert.equal(initial.complete, false);
    assert.deepEqual(initial.groups.map(row => row.title), ['b.example']);
    const next = await read(configuredSources);
    assert.equal(next.complete, false);
    assert.deepEqual(next.groups.map(row => row.title), ['b.example']);
    assert.deepEqual(next.pendingSources.map(row => row.source).sort(), ['a', 'c']);
    release();
    let done;
    for (let i = 0; i < 4; i++) {
      await new Promise(setImmediate);
      done = await read(configuredSources);
      if (done.complete) break;
    }
    assert.equal(done.complete, true);
    assert.deepEqual(done.groups.map(row => row.title), ['a.example', 'b.example', 'c.example']);
    assert.deepEqual(calls.sort(), ['a.example', 'b.example', 'c.example']);
    const reduced = await read([b]);
    assert.deepEqual(reduced.groups.map(row => row.title), ['b.example']);
  }
});

test('progressive browse displays a ready source while a slow source continues, sharing the same work', async () => {
  let release, calls = 0;
  const slow = new Promise(resolve => { release = resolve; });
  const catalog = createCatalog({ request: async url => {
    calls++;
    if (url.searchParams.get('ac') === 'list') return response([], { class: [{ type_id: 1, type_name: '电影' }] });
    if (url.hostname === 'b.example') await slow;
    return response([video(1, url.hostname, '2026', { type_id: 1, type_name: '电影' })], { pagecount: 1 });
  } });
  const first = await catalog.browse(config, { progressive: true });
  assert.equal(first.complete, false);
  assert.deepEqual(first.groups.map(group => group.title), ['a.example']);
  assert.deepEqual(first.pendingSources, [{ source: 'b', name: '乙源' }]);
  first.groups[0].title = 'mutated';
  assert.equal((await catalog.browse(config, { progressive: true })).groups[0].title, 'a.example');
  assert.equal(calls, 4);
  release();
  await catalog.browse(config);
  const complete = await catalog.browse(config, { progressive: true });
  assert.equal(complete.complete, true); assert.deepEqual(complete.pendingSources, []);
  assert.equal(complete.groups.length, 2); assert.equal(calls, 4);
});

test('search polling reuses merged groups until a source completes and isolates each response', async t => {
  let release, calls = 0;
  const slow = new Promise(resolve => { release = resolve; });
  const catalog = createCatalog({ request: async url => {
    calls++;
    if (url.hostname === 'b.example') await slow;
    return response([video(1, '同名作品', '2026', { vod_class: url.hostname === 'a.example' ? '喜剧' : '科幻' })]);
  } });
  const clone = globalThis.structuredClone, snapshots = [];
  t.mock.method(globalThis, 'structuredClone', value => {
    if (value?.groups) snapshots.push(value.groups);
    return clone(value);
  });
  const poll = () => catalog.search(config, '同名', { progressive: true });
  const first = await poll();
  assert.equal(first.complete, false);
  first.groups[0].items[0].title = 'mutated';
  first.groups[0].genres.push('错误标签');
  const second = await poll();
  assert.equal(second.groups[0].items[0].title, '同名作品');
  assert.deepEqual(second.groups[0].genres, ['喜剧']);
  assert.deepEqual(second.pendingSources.map(item => item.source), ['b']);
  assert.equal(snapshots[0], snapshots[1]);
  release();
  const complete = await catalog.search(config, '同名');
  assert.notEqual(snapshots[1], snapshots[2]);
  assert.deepEqual(complete.groups[0].genres, ['喜剧', '科幻']);
  assert.deepEqual(complete.groups[0].items.map(item => item.source), ['a', 'b']);
  assert.equal('pendingSources' in complete, false);
  assert.equal((await poll()).complete, true);
  assert.equal(snapshots[2], snapshots[3]);
  assert.equal(calls, 2);
});

test('progressive request returns its loading state after 150ms even when all sources are stalled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release;
  const stalled = new Promise(resolve => { release = resolve; });
  const catalog = createCatalog({ request: async () => { await stalled; return response([]); } });
  const pending = catalog.search(config, '搜索', { progressive: true });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(150);
  const first = await pending;
  assert.equal(first.complete, false); assert.equal(first.pendingSources.length, 2); assert.deepEqual(first.groups, []);
  release(); await catalog.search(config, '搜索');
});

test('browse stops at its shared deadline and resumes skipped sources without refetching finished sources', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const sources = Array.from({length: 10}, (_, i) => ({id: String(i), name: String(i), api: 'https://s'+i+'.example/api'}));
  const calls = [], active = new Set();
  let peak = 0, fast = false;
  const catalog = createCatalog({request: async (url, {signal}) => {
    calls.push(url.hostname);
    if (!fast && url.hostname !== 's0.example') await new Promise((resolve, reject) => {
      active.add(signal); peak = Math.max(peak, active.size);
      const finish = () => { active.delete(signal); signal.removeEventListener('abort', cancel); };
      const timer = setTimeout(() => { finish(); resolve(); }, 6000);
      const cancel = () => { clearTimeout(timer); finish(); reject(signal.reason); };
      signal.addEventListener('abort', cancel, {once:true});
    });
    if (url.searchParams.get('ac') === 'list') return response([], {class:[{type_id:1, type_name:'连续剧'}]});
    return response([video(1, url.hostname, '2025', {type_id:1})], {pagecount:1});
  }});
  const browse = (options={}) => catalog.browse({sources},{category:'tv', progressive:true, ...options});
  const first = await browse();
  assert.equal(first.complete,false);
  assert.deepEqual(first.groups.map(g=>g.title),['s0.example']);
  for (const interval of [6000,6000,4000]) {
    t.mock.timers.tick(interval);
    await new Promise(resolve=>setImmediate(resolve));
  }
  const partial = await browse();
  assert.equal(partial.complete,true); assert.equal(active.size,0); assert.equal(peak,3);
  assert.deepEqual(partial.failedSources,[]); assert.deepEqual(partial.pendingSources,[]);
  assert.equal(partial.groups.length,4);
  assert.deepEqual(partial.deferredSources.map(s=>s.source), ['4','5','6','7','8','9']);
  const count = calls.length;
  assert.equal((await browse()).complete,true); assert.equal(calls.length,count);
  fast = true;
  await browse({resume:true});
  const done = await catalog.browse({sources},{category:'tv'});
  assert.equal(done.groups.length,sources.length); assert.deepEqual(done.deferredSources,[]);
  assert(!calls.slice(count).some(host=>/^s[0-3]\./.test(host)));
  assert.match(calls[count],/^s[7-9]\./,'never-attempted sources get the next slots on resume');
});

test('country, year and Netflix combine matching cached pages with current results while a slow source is pending', async () => {
  let release;
  const slow = new Promise(resolve=>{release=resolve;});
  const catalog = createCatalog({request: async url=>{
    if (url.searchParams.get('ac')==='list') return response([], {class:[{type_id:1,type_name:'电影'}]});
    const page = url.searchParams.get('pg');
    if (url.searchParams.has('year') && url.hostname==='b.example') await slow;
    return response([video(page, '第'+page+'页', '2024', {type_id:1, vod_area:'日本',vod_tag:'Netflix Original'})],{pagecount:3});
  }});
  await catalog.browse(config,{page:2}); await catalog.browse(config,{page:3});
  const options={year:'2024',country:'日本',platform:'netflix'};
  const partial = await catalog.browse(config,{...options,progressive:true});
  assert.equal(partial.complete,false);
  assert.deepEqual(partial.groups.map(g=>g.title),['第1页']);
  assert.deepEqual(partial.cachedMatches.map(g=>g.title),['第2页','第3页']);
  release(); await catalog.browse(config, options);
});

test('resuming a partial source keeps completed subcategories and cancels queued subcategory reads', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
  const sources = ['a','b','c'].map(id=>({id,name:id,api:'https://'+id+'.example/api'}));
  const classes = Array.from({length:10},(_,i)=>({type_id:i+1,type_name:'国产剧'}));
  let fast = false;
  const completed = [], afterDeadline = [];
  const parsed = [];
  const split = String.prototype.split;
  t.mock.method(String.prototype, 'split', function (separator, ...args) {
    if (separator === '$$$' && this.startsWith('正片$https://leaf.example/')) parsed.push(String(this));
    return split.call(this, separator, ...args);
  });
  const catalog = createCatalog({request: async (url,{signal})=>{
    if (url.searchParams.get('ac')==='list') return response([], {class:classes});
    const id = url.searchParams.get('t');
    const title = url.hostname + '/' + id;
    if (fast) afterDeadline.push(title);
    else await new Promise((resolve,reject)=>{
      const timer = setTimeout(resolve,6000);
      signal.addEventListener('abort',()=>{clearTimeout(timer);reject(signal.reason);},{once:true});
    });
    completed.push(title);
    return response([video(id,title,'2024',{type_id:id, vod_play_url:'正片$https://leaf.example/'+title, vod_content:'long-description'.repeat(1000)})],{pagecount:1});
  }});
  const first = catalog.browse({sources},{category:'tv'});
  await new Promise(resolve=>setImmediate(resolve));
  for (const interval of [6000,6000,4000]) {
    t.mock.timers.tick(interval); await new Promise(resolve=>setImmediate(resolve));
  }
  const partial = await first;
  const known = [...completed];
  assert.equal(partial.groups.length,6); assert.deepEqual(partial.failedSources,[]); assert.equal(partial.deferredSources.length,3);
  assert.equal(parsed.length,6);
  fast = true;
  const done = await catalog.browse({sources},{category:'tv',resume:true});
  assert.equal(done.groups.length,30); assert.deepEqual(done.deferredSources,[]);
  assert.equal(afterDeadline.length,24); assert(!afterDeadline.some(title=>known.includes(title)));
  assert.equal(parsed.length,30,'successful leaves reuse compact catalog items without parsing playback addresses again');
  assert(!JSON.stringify(done).includes('long-description')); assert(!JSON.stringify(done).includes('https://leaf.example/'));
});

test('a continued non-progressive browse reaches healthy leaves beyond failed and interrupted leaves', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
  const state = {sources:[config.sources[0]]};
  const attempted = [];
  const classes = Array.from({length:9},(_,i)=>({type_id:i+1,type_name:'国产剧'}));
  const catalog = createCatalog({request: async (url,{signal})=>{
    if (url.searchParams.get('ac')==='list') return response([],{class:classes});
    const id = Number(url.searchParams.get('t')); attempted.push(id);
    if (id<=6) await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    return response([video(id,'可读'+id,'2024',{type_id:id})],{pagecount:1});
  }});
  const turn = () => new Promise(resolve=>setImmediate(resolve));
  const first = catalog.browse(state,{category:'tv'}); await turn();
  t.mock.timers.tick(8000); await turn(); t.mock.timers.tick(8000); await turn();
  const partial = await first;
  assert.deepEqual(attempted,[1,2,3,4,5,6]); assert.equal(partial.failedSources.length,1); assert.equal(partial.deferredSources.length,1);
  t.mock.timers.tick(16000);
  const second = catalog.browse(state,{category:'tv',resume:true}); await turn();
  assert.deepEqual(attempted.slice(6,9),[7,8,9]);
  t.mock.timers.tick(8000); await turn();
  const done = await second;
  assert.deepEqual(done.groups.map(g=>g.title),['可读7','可读8','可读9']);
  assert.equal(done.failedSources.length,1); assert.deepEqual(done.deferredSources,[]);
});

test('search deduplicates in-flight requests and short cache, then invalidates expiry and configuration', async t => {
  let now = 1000, calls = 0;
  t.mock.method(Date, 'now', () => now);
  const catalog = createCatalog({ request: async url => { calls++; return response([video(1, url.hostname)]); } });
  const state = structuredClone(config);
  const [first, second] = await Promise.all([catalog.search(state, '影片'), catalog.search(state, '影片')]);
  assert.equal(calls, 2);
  first.groups[0].title = 'mutated'; assert.notEqual(second.groups[0].title, 'mutated');
  assert.notEqual((await catalog.search(state, '影片')).groups[0].title, 'mutated'); assert.equal(calls, 2);
  now += 30001; await catalog.search(state, '影片'); assert.equal(calls, 4);
  state.sources[1].enabled = false;
  assert.equal((await catalog.search(state, '影片')).groups.length, 1); assert.equal(calls, 5);
});

test('progressive failures are briefly cached so polling does not restart a failed batch', async t => {
  let now = 1000, calls = 0;
  t.mock.method(Date, 'now', () => now);
  const catalog = createCatalog({ request: async () => { calls++; throw new Error('固定故障'); } });
  let result;
  do { result = await catalog.search(config, '影片', { progressive: true }); } while (!result.complete);
  assert.equal(result.failedSources.length, 2); assert.equal(calls, 2);
  await catalog.search(config, '影片', { progressive: true }); assert.equal(calls, 2);
  now += 15001;
  do { result = await catalog.search(config, '影片', { progressive: true }); } while (!result.complete);
  assert.equal(calls, 4);
});

test('playback detail gets the next available upstream slot ahead of queued browse work', async () => {
  const calls = [], blocked = [];
  let gate = true;
  const catalog = createCatalog({ request: async url => {
    calls.push(new URL(url));
    if (gate) await new Promise(resolve => blocked.push(resolve));
    return url.searchParams.get('ac') === 'list' ? response([]) : response([video(1)]);
  } });
  const browsing = catalog.search({ sources: Array.from({ length: 6 }, (_, index) => ({ id: String(index), name: String(index), api: `https://s${index}.example/api` })) }, '排队');
  await new Promise(resolve => setImmediate(resolve));
  const background = catalog.browse(config);
  await new Promise(resolve => setImmediate(resolve));
  const detail = catalog.detail(config, 'a', '1');
  gate = false; blocked.splice(0).forEach(resolve => resolve());
  await Promise.all([browsing, background, detail]);
  assert.equal(calls[3].searchParams.get('ids'), '1');
});

test('aggregates matching title/year/type with all sources while preserving query tokens', async () => {
  const calls = [];
  const catalog = createCatalog({ request: async (url, options) => {
    calls.push({ url: new URL(url), options });
    return response(url.hostname === 'a.example' ? [video(1, '影 片'), video(2, '影片', '2025'), video(3, '影片', '2026', { type_name: '连续剧' })] : [video(9)]);
  } });
  const result = await catalog.search(config, '  影片  ');
  assert.equal(result.groups.length, 3);
  assert.deepEqual(result.groups[0].items.map(item => item.source), ['a', 'b']);
  assert.deepEqual(result.failedSources, []);
  assert.equal(calls[0].url.searchParams.get('token'), 'keep');
  assert.equal(calls[0].url.searchParams.get('ac'), 'videolist');
  assert.equal(calls[0].url.searchParams.get('wd'), '影片');
  assert.equal(calls[0].url.searchParams.has('ids'), false);
  assert.equal(calls[0].options.timeout, 8000);
});

test('variety and television programs remain series and only explicit valid Douban fields become ratings', async () => {
  const single = { sources: [config.sources[0]] };
  const catalog = createCatalog({ request: async url => {
    if (url.searchParams.get('ac') === 'list') return response([], { class: [{ type_id: 3, type_name: '电视节目' }] });
    return response([video(1, '栏目样例', '2025', { type_id: 3, type_name: '电视节目', vod_douban_id: '1234567', vod_douban_score: '8.4', vod_score: '9.9' }),
      video(2, '待评分样例', '2025', { type_id: 3, type_name: '电视节目', vod_douban_score: '0.0', vod_score: '9.9' })]);
  } });
  const browse = await catalog.browse(single, { category: 'variety' });
  assert.equal(browse.groups[0].category, 'variety');
  assert.equal(browse.groups[0].type, 'series');
  assert.deepEqual(browse.groups[0].douban, { id: '1234567', score: 8.4 });
  assert.equal(browse.groups[1].douban, undefined);
  const detail = await catalog.detail(single, 'a', '1');
  assert.equal(detail.key, browse.groups[0].key);
  assert.deepEqual(detail.douban, browse.groups[0].douban);
});

test('preserves every line, episode and URL query when reading detail', async () => {
  const catalog = createCatalog({ request: async url => {
    assert.equal(url.searchParams.get('ids'), '7');
    assert.equal(url.searchParams.has('wd'), false);
    return response([video(7, '连续影片', '2026', { vod_play_from: '高清$$$备用$$$网页', vod_play_url: '第01集$https://cdn.example/1.m3u8?token=a%2Fb&x=$value#第02集$https://cdn.example/2.m3u8?token=two$$$第01集$https://cdn.example/1.mp4?token=mp4$$$解析$https://jx.example/player?url=https%3A%2F%2Fv.example%2Fwatch', vod_content: '<p>影片简介</p><script>alert(1)</script>' })]);
  } });
  const result = await catalog.detail(config, 'a', '7');
  assert.equal(result.type, 'series');
  assert.equal(result.lines.length, 3);
  assert.equal(result.lines[0].episodes.length, 2);
  assert.equal(result.lines[0].episodes[0].type, 'hls');
  assert.equal(result.lines[0].episodes[0].url, 'https://cdn.example/1.m3u8?token=a%2Fb&x=$value');
  assert.equal(result.lines[1].episodes[0].type, 'mp4');
  assert.equal(result.lines[2].episodes[0].type, 'page');
  assert.equal(result.description, '影片简介');
});

test('recognizes extensionless HLS playback from AppleCMS line hints', async () => {
  const catalog = createCatalog({ request: async () => response([video(5, '影片', '2026', { vod_play_from: 'ffm3u8$$$MP4$$$解析', vod_play_url: '正片$https://cdn.example/play?token=hls$$$正片$https://cdn.example/play?token=mp4$$$网页$https://jx.example/?url=https%3A%2F%2Fcdn.example%2Fmovie.m3u8' })]) });
  const result = await catalog.detail(config, 'a', '5');
  assert.deepEqual(result.lines.map(line => line.episodes[0].type), ['hls', 'mp4', 'page']);
});

test('returns successful source results along with source failures', async () => {
  const catalog = createCatalog({ request: async url => {
    if (url.hostname === 'b.example') throw Object.assign(new Error('影视源请求超时'), { status: 502 });
    return response([video(1)]);
  } });
  const result = await catalog.search(config, '影片');
  assert.equal(result.groups.length, 1);
  assert.deepEqual(result.failedSources, [{ source: 'b', name: '乙源', error: '影视源请求超时' }]);
});

test('never runs more than three source requests together', async () => {
  let active = 0;
  let maximum = 0;
  const catalog = createCatalog({ request: async () => {
    active++;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return response([video(1)]);
  } });
  const sources = Array.from({ length: 8 }, (_, index) => ({ id: String(index), name: String(index), api: 'https://video.example/api' }));
  const result = await catalog.search({ sources }, '影片');
  assert.equal(maximum, 3);
  assert.equal(result.groups[0].items.length, 8);
});

test('enforces an eight-second deadline even before response headers arrive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const catalog = createCatalog({ request: () => new Promise(() => {}) });
  const pending = catalog.search({ sources: [config.sources[0]] }, '影片');
  t.mock.timers.tick(8000);
  const result = await pending;
  assert.equal(result.failedSources[0].error, '影视源请求超时');
});

test('validates search and detail identifiers and ignores disabled sources', async () => {
  const catalog = createCatalog({ request: async () => response([]) });
  await assert.rejects(catalog.search(config, ''), { status: 400 });
  await assert.rejects(catalog.search(config, 'x'.repeat(101)), { status: 400 });
  await assert.rejects(catalog.detail(config, 'missing', '1'), { status: 400 });
  await assert.rejects(catalog.detail(config, 'a', '\u0000'), { status: 400 });
  await assert.rejects(catalog.detail(config, 'a', '1'), /影片不存在/);
  assert.deepEqual(await catalog.search({ sources: [{ ...config.sources[0], enabled: false }] }, '影片'), { groups: [], failedSources: [] });
});

const classes = [
  { type_id: 1, type_name: '电影', type_pid: 0 },
  { type_id: 2, type_name: '连续剧', type_pid: 0 },
  { type_id: 4, type_name: '动漫', type_pid: 0 },
  { type_id: 6, type_name: '动作片', type_pid: 1 },
  { type_id: 7, type_name: '喜剧片', type_pid: 1 },
  { type_id: 8, type_name: '爱情片', type_pid: 1 },
  { type_id: 9, type_name: '科幻片', type_pid: 1 },
  { type_id: 13, type_name: '国产剧', type_pid: 2 },
  { type_id: 14, type_name: '欧美剧', type_pid: 2 },
  { type_id: 29, type_name: '国产动漫', type_pid: 4 },
  { type_id: 30, type_name: '日韩动漫', type_pid: 4 },
  { type_id: 99, type_name: '伦理片', type_pid: 1 },
];

test('browses real parent categories, keeps business parameters, and excludes mixed and adult content', async () => {
  const calls = [];
  const source = { ...config.sources[0], api: 'https://a.example/api?token=keep&ac=detail&ids=old&wd=old&t=999&pg=88' };
  const catalog = createCatalog({ request: async url => {
    calls.push(new URL(url));
    if (url.searchParams.get('ac') === 'list') return response([], { class: classes });
    const type = url.searchParams.get('t');
    const items = type === '1' ? [
      video(1, '电影样例', '2026', { type_id: 6, type_name: '动作片', vod_remarks: 'HD' }),
      video(2, '电视剧样例', '2026', { type_id: 13, type_name: '国产剧' }),
      video(3, '成人样例', '2026', { type_id: 99, type_name: '伦理片' }),
      video(4, '标签缺失的成人样例', '2026', { type_id: 99, type_name: '其他' }),
      video(5, '另一个成人样例', '2026', { type_name: '成人动画' }),
    ] : [video(type, '分类样例', '2026', { type_id: type === '2' ? 13 : 29, type_name: type === '2' ? '国产剧' : '国产动漫', vod_remarks: '更新至10集' })];
    return response(items, { pagecount: '2' });
  } });
  for (const category of ['movie', 'tv', 'anime']) {
    const result = await catalog.browse({ sources: [source] }, { category });
    assert.equal(result.category, category);
    assert.equal(result.page, 1);
    assert.equal(result.groups.length, 1);
    assert.equal(result.groups[0].category, category);
    assert.equal(result.groups[0].type, category === 'movie' ? 'movie' : 'series');
    assert.equal(result.groups[0].remarks, category === 'movie' ? 'HD' : '更新至10集');
    assert.equal(result.groups[0].items[0].remarks, result.groups[0].remarks);
    assert.equal(result.groups[0].items[0].typeName, result.groups[0].typeName);
    assert.equal('quality' in result.groups[0], false);
    assert.equal(result.hasMore, true);
    assert.deepEqual(result.failedSources, []);
  }
  assert.equal(calls.filter(url => url.searchParams.get('ac') === 'list').length, 1);
  assert.deepEqual(calls.slice(1).map(url => url.searchParams.get('t')), ['1', '2', '4']);
  for (const url of calls) {
    assert.equal(url.searchParams.get('token'), 'keep');
    assert.equal(url.searchParams.has('wd'), false);
    assert.equal(url.searchParams.has('ids'), false);
    assert.equal(url.searchParams.get('pg'), url.searchParams.get('ac') === 'list' ? null : '1');
  }
});

for (const withParents of [true, false]) test(`falls back from empty parent to every matching leaf (${withParents ? 'with' : 'without'} type_pid)`, async () => {
  const calls = [];
  const catalog = createCatalog({ request: async url => {
    if (url.searchParams.get('ac') === 'list') return response([], { class: withParents ? classes : classes.map(({ type_pid, ...type }) => type) });
    const type = url.searchParams.get('t');
    calls.push(type);
    return response(type === '1' ? [] : [video(type, `分类 ${type}`, '2026', { type_id: type, type_name: classes.find(item => String(item.type_id) === type).type_name })], { pagecount: type === '6' ? 3 : 1 });
  } });
  const result = await catalog.browse({ sources: [config.sources[0]] });
  assert.deepEqual(calls, ['1', '6', '7', '8', '9']);
  assert.equal(result.groups.length, 4);
  assert.equal(result.hasMore, true);
  assert.deepEqual(result.failedSources, []);
});

test('isolates source failures, supports one source, and reports the last page', async () => {
  const calls = [];
  const catalog = createCatalog({ request: async url => {
    calls.push(new URL(url));
    if (url.hostname === 'b.example') throw new Error('unavailable');
    if (url.searchParams.get('ac') === 'list') return response([], { class: classes });
    return response([video(1, '正常结果', '2026', { type_name: '动作片' })], { pagecount: '2' });
  } });
  const result = await catalog.browse(config);
  assert.equal(result.groups[0].items[0].source, 'a');
  assert.deepEqual(result.failedSources.map(item => item.source), ['b']);
  assert.equal(result.hasMore, true);
  const before = calls.length;
  const selected = await catalog.browse(config, { source: 'a', page: '2' });
  assert.equal(selected.page, 2);
  assert.equal(selected.hasMore, false);
  assert.deepEqual(selected.failedSources, []);
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1).searchParams.get('pg'), '2');
});

test('uses real type names when class is absent and rejects unidentifiable mixed results', async () => {
  const calls = [];
  const catalog = createCatalog({ request: async url => {
    calls.push(new URL(url));
    if (url.searchParams.get('ac') === 'list') return response([]);
    return response([
      video(1, '电影', '2026', { type_name: '科幻片' }),
      video(2, '电视剧', '2026', { type_name: '国产剧' }),
      video(3, '动漫', '2026', { type_name: '日韩动漫' }),
      video(4, '综艺', '2026', { type_name: '综艺' }),
      video(5, '成人', '2026', { type_name: '福利电影' }),
    ], { total: 40, limit: 20 });
  } });
  const result = await catalog.browse({ sources: [config.sources[0]] });
  assert.deepEqual(result.groups.map(group => group.title), ['电影']);
  assert.equal(result.hasMore, true);
  assert.equal(calls[1].searchParams.has('t'), false);
  const unknown = createCatalog({ request: async () => response([video(1, '未知分类')]) });
  const rejected = await unknown.browse({ sources: [config.sources[0]] });
  assert.equal(rejected.groups.length, 0);
  assert.match(rejected.failedSources[0].error, /可识别的影片分类/);
});

test('validates browse category, strict page strings, and disabled or missing sources', async () => {
  let calls = 0;
  const catalog = createCatalog({ request: async () => { calls++; return response([]); } });
  for (const category of ['', 'series', 'live', null, {}, ['movie']]) await assert.rejects(catalog.browse(config, { category }), { status: 400 });
  for (const page of ['', '01', ' 1', '1.0', '1e0', '101', 0, -1, 101, 1.5, NaN, null, {}, [1]]) await assert.rejects(catalog.browse(config, { page }), { status: 400 });
  for (const source of ['', 'missing', null]) await assert.rejects(catalog.browse(config, { source }), { status: 400 });
  await assert.rejects(catalog.browse({ sources: [{ ...config.sources[0], enabled: false }] }, { source: 'a' }), { status: 400 });
  assert.equal(calls, 0);
  const empty = await catalog.browse({ sources: [] });
  assert.deepEqual(empty.groups, []); assert.deepEqual(empty.failedSources, []); assert.equal(empty.hasMore, false);
  assert.deepEqual(empty.filters, { genre: '', year: '', country: '', platform: '', sort: 'updated' }); assert.equal(empty.sortScope, 'loaded');
});

test('caches classifications and pages without leaking mutable results, then refreshes expiry and config changes', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const catalog = createCatalog({ request: async url => {
    calls++;
    if (url.searchParams.get('ac') === 'list') return response([], { class: classes });
    return response([video(1, url.hostname, '2026', { type_name: '动作片' })], { pagecount: 3 });
  } });
  const state = { sources: [{ ...config.sources[0] }] };
  const first = await catalog.browse(state);
  first.groups[0].title = '调用方修改';
  assert.equal((await catalog.browse(state)).groups[0].title, 'a.example');
  assert.equal(calls, 2);
  await Promise.all([catalog.browse(state, { page: 2 }), catalog.browse(state, { page: 2 })]);
  assert.equal(calls, 3);
  state.sources[0].api = 'https://changed.example/api';
  assert.equal((await catalog.browse(state)).groups[0].title, 'changed.example');
  assert.equal(calls, 5);
  now += 180001;
  await catalog.browse(state);
  assert.equal(calls, 7);
  state.sources[0].enabled = false;
  assert.equal((await catalog.browse(state)).groups.length, 0);
  assert.equal(calls, 7);
  state.sources[0].enabled = true;
  await catalog.browse(state);
  assert.equal(calls, 9);
});

test('preserves TV keys from a line-free category list through search and multi-episode detail', async () => {
  const catalog = createCatalog({ request: async url => {
    if (url.searchParams.get('ac') === 'list') return response([], { class: classes });
    const full = url.searchParams.has('ids');
    return response([video(13, '国产剧样例', '2026', {
      type_id: 13, type_name: '国产剧', vod_remarks: '全24集',
      vod_play_url: full ? '第1集$https://cdn.example/1.m3u8#第2集$https://cdn.example/2.m3u8' : '',
    })], { pagecount: 1 });
  } });
  const local = { sources: [config.sources[0]] };
  const browse = await catalog.browse(local, { category: 'tv' });
  const search = await catalog.search(local, '国产剧样例');
  const detail = await catalog.detail(local, 'a', '13');
  assert.equal(browse.groups[0].type, 'series');
  assert.equal(browse.groups[0].key, search.groups[0].key);
  assert.equal(search.groups[0].key, detail.key);
  assert.equal(detail.lines[0].episodes.length, 2);
  assert.equal(detail.remarks, '全24集');
});

test('keeps an explicit animation movie as a movie across browsing and detail', async () => {
  const catalog = createCatalog({ request: async url => url.searchParams.get('ac') === 'list' ? response([], { class: classes }) : response([video(5, '动画电影样例', '2026', { type_name: '动画电影' })], { pagecount: 1 }) });
  const local = { sources: [config.sources[0]] };
  const browse = await catalog.browse(local, { category: 'anime' });
  const detail = await catalog.detail(local, 'a', '5');
  assert.equal(browse.groups[0].type, 'movie');
  assert.equal(browse.groups[0].key, detail.key);
});

test('inherits the movie directory for an animation film without letting the browse hint change its key', async () => {
  const catalog = createCatalog({ request: async url => url.searchParams.get('ac') === 'list'
    ? response([], { class: [...classes, { type_id: 42, type_name: '动画片', type_pid: 1 }] })
    : response([video(42, '动画片样例', '2026', { type_id: 42, type_name: '动画片' })], { pagecount: 1 }) });
  const local = { sources: [config.sources[0]] };
  const browse = await catalog.browse(local, { category: 'movie' });
  const detail = await catalog.detail(local, 'a', '42');
  assert.equal(browse.groups[0].category, 'movie');
  assert.equal(browse.groups[0].type, 'movie');
  assert.equal(detail.type, 'movie');
  assert.equal(browse.groups[0].key, detail.key);
});

test('shares short detail cache for detail then playback, but rechecks source access and API changes', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const catalog = createCatalog({ request: async url => { calls++; return response([video(1, url.hostname)]); } });
  const state = { sources: [{ ...config.sources[0] }] };
  const [detail, playback] = await Promise.all([catalog.detail(state, 'a', '1'), catalog.detail(state, 'a', '1')]);
  assert.equal(calls, 1);
  assert.deepEqual(detail, playback);
  detail.title = '调用方修改';
  assert.equal((await catalog.detail(state, 'a', '1')).title, 'a.example');
  state.sources[0].enabled = false;
  await assert.rejects(catalog.detail(state, 'a', '1'), { status: 400 });
  assert.equal(calls, 1);
  state.sources[0].enabled = true;
  state.sources[0].api = 'https://changed.example/api';
  assert.equal((await catalog.detail(state, 'a', '1')).title, 'changed.example');
  assert.equal(calls, 2);
  now += 30001;
  await catalog.detail(state, 'a', '1');
  assert.equal(calls, 3);
});

test('limits concurrent browse, search and detail upstream requests to three together', async () => {
  let active = 0;
  let maximum = 0;
  const catalog = createCatalog({ request: async url => {
    active++; maximum = Math.max(maximum, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (url.searchParams.get('ac') === 'list') return response([], { class: classes });
    return response([video(1, '聚合样例', '2026', { type_name: url.searchParams.get('t') === '2' ? '国产剧' : '动作片' })], { pagecount: 1 });
  } });
  const state = { sources: Array.from({ length: 8 }, (_, index) => ({ id: String(index), name: String(index), api: `https://s${index}.example/api` })) };
  const [movie, tv, search] = await Promise.all([catalog.browse(state), catalog.browse(state, { category: 'tv' }), catalog.search(state, '聚合'), catalog.detail(state, '0', '1')]);
  assert.equal(maximum, 3);
  assert.equal(movie.groups[0].items.length, 8);
  assert.equal(tv.groups[0].items.length, 8);
  assert.equal(search.groups[0].items.length, 8);
});

test('expires a browsing request after eight seconds and allows a later retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ready = false;
  let classCalls = 0;
  const catalog = createCatalog({ request: async url => {
    if (url.searchParams.get('ac') === 'list') { classCalls++; return response([], { class: classes }); }
    if (!ready) return new Promise(() => {});
    return response([video(1, '重试成功', '2026', { type_name: '动作片' })], { pagecount: 1 });
  } });
  const state = { sources: [config.sources[0]] };
  const pending = catalog.browse(state);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(8000);
  assert.equal((await pending).failedSources[0].error, '影视源请求超时');
  ready = true;
  assert.equal((await catalog.browse(state)).groups[0].title, '重试成功');
  assert.equal(classCalls, 1);
});

const adultClasses = [
  ...classes,
  { type_id: 100, type_name: '成人国产剧', type_pid: 2 },
  { type_id: 101, type_name: '成人国产动漫', type_pid: 4 },
  { type_id: 102, type_name: '中性子分类', type_pid: 99 },
];
function adultFixtures() {
  return [
    video(1, '限制级标识研究', '2026', { type_id: 6, type_name: '动作片', vod_content: '讨论成人与限制级分类标识', vod_remarks: '更新至18集' }),
    video(102, '限制级测试影片 102', '2026', { type_id: 102, type_name: '剧情片' }),
    video(100, '限制级测试影片 100', '2026', { type_id: 100, type_name: '国产剧' }),
    video(101, '限制级测试影片 101', '2026', { type_id: 101, type_name: '国产动漫' }),
    video(201, '限制级测试影片 201', '2026', { type_id: 6, type_name: '动作片', vod_class: '剧情,限制级' }),
    video(202, '限制级测试影片 202', '2026', { type_id: 6, type_name: '动作片', vod_type_name: '成人电影' }),
    video(203, '限制级测试影片 203', '2026', { type_id: 6, type_name: '动作片', vod_remarks: 'R18+' }),
    video(204, '限制级测试影片 204', '2026', { type_id: 6, type_name: '动作片', vod_tag: '18禁' }),
    video(205, '限制级测试影片 205', '2026', { type_id: 6, type_name: '三级电影' }),
  ];
}

test('hides adult search results by default using classes and explicit labels, then responds immediately to the switch', async () => {
  const catalog = createCatalog({ request: async () => response(adultFixtures(), { class: adultClasses }) });
  const state = { sources: [config.sources[0]] };
  const hidden = await catalog.search(state, '测试');
  assert.deepEqual(hidden.groups.map(group => group.title), ['限制级标识研究']);
  state.showAdult = true;
  const visible = await catalog.search(state, '测试');
  assert.equal(visible.groups.length, adultFixtures().length);
  assert.equal(visible.groups[0].category, 'movie');
  assert.ok(visible.groups.slice(1).every(group => group.category === 'adult' && group.items[0].category === 'adult'));
  assert.equal(visible.groups.find(group => group.items[0].id === '203').remarks, 'R18+');
  assert.equal(visible.groups.find(group => group.items[0].id === '100').type, 'series');
  state.showAdult = false;
  assert.deepEqual((await catalog.search(state, '测试')).groups.map(group => group.title), ['限制级标识研究']);
});

test('requires explicit adult browsing permission, preserves true movie or series keys, and never mixes normal directories', async () => {
  let calls = 0;
  const fixtures = adultFixtures();
  const catalog = createCatalog({ request: async url => {
    calls++;
    if (url.searchParams.get('ac') === 'list') return response([], { class: adultClasses });
    const type = url.searchParams.get('t');
    return response(['100', '101', '102'].includes(type) ? fixtures.filter(item => String(item.type_id) === type) : [
      ...fixtures,
      video(2, '普通电视剧样例', '2026', { type_id: 13, type_name: '国产剧' }),
      video(3, '普通动漫样例', '2026', { type_id: 29, type_name: '国产动漫' }),
    ], { pagecount: 1 });
  } });
  const state = { sources: [config.sources[0]] };
  await assert.rejects(catalog.browse(state, { category: 'adult' }), { status: 403, message: '三级内容已隐藏，请先在设置中开启显示' });
  assert.equal(calls, 0);
  state.showAdult = true;
  const adult = await catalog.browse(state, { category: 'adult' });
  assert.equal(adult.groups.length, 3);
  assert.ok(adult.groups.every(group => group.category === 'adult' && group.items[0].category === 'adult'));
  assert.deepEqual(adult.groups.map(group => group.type), ['series', 'series', 'movie']);
  for (const category of ['movie', 'tv', 'anime']) {
    const result = await catalog.browse(state, { category });
    assert.equal(result.groups.length, 1);
    assert.ok(result.groups.every(group => group.category === category));
    assert.ok(result.groups.every(group => !group.items.some(item => item.category === 'adult')));
  }
  state.showAdult = false;
  await assert.rejects(catalog.browse(state, { category: 'adult' }), { status: 403 });
  assert.equal((await catalog.browse(state)).groups[0].title, '限制级标识研究');
});

test('rechecks adult detail visibility after a successful cache hit and refuses hidden labeled details', async () => {
  let calls = 0;
  const fixtures = adultFixtures();
  const catalog = createCatalog({ request: async url => { calls++; return response(fixtures.filter(item => String(item.vod_id) === url.searchParams.get('ids')), { class: adultClasses }); } });
  const state = { sources: [config.sources[0]], showAdult: true };
  const detail = await catalog.detail(state, 'a', '102');
  assert.equal(detail.category, 'adult');
  assert.equal(detail.type, 'movie');
  state.showAdult = false;
  await assert.rejects(catalog.detail(state, 'a', '102'), { status: 403, message: '三级内容已隐藏，请先在设置中开启显示' });
  assert.equal(calls, 1);
  await assert.rejects(catalog.detail(state, 'a', '201'), { status: 403 });
  assert.equal(calls, 2);
  state.showAdult = true;
  assert.equal((await catalog.detail(state, 'a', '102')).key, detail.key);
  assert.equal(calls, 2);
});

test('loads a shared class map to identify neutral descendants of adult classes in search and detail', async () => {
  let classCalls = 0;
  let videoCalls = 0;
  const item = adultFixtures().find(item => item.vod_id === 102);
  const catalog = createCatalog({ request: async url => {
    if (url.searchParams.get('ac') === 'list') { classCalls++; return response([], { class: adultClasses }); }
    videoCalls++;
    return response([item]);
  } });
  const state = { sources: [config.sources[0]] };
  assert.equal((await catalog.search(state, '测试')).groups.length, 0);
  state.showAdult = true;
  assert.equal((await catalog.search(state, '测试')).groups[0].category, 'adult');
  assert.equal((await catalog.detail(state, 'a', '102')).category, 'adult');
  assert.equal(classCalls, 1);
  assert.equal(videoCalls, 3);
  state.showAdult = false;
  await assert.rejects(catalog.detail(state, 'a', '102'), { status: 403 });
  assert.equal(videoCalls, 3);
});

test('uses explicit labels without an adult class and keeps a mixed-source group restricted', async () => {
  for (const classList of [[], classes.filter(type => type.type_id !== 99)]) {
  const catalog = createCatalog({ request: async url => url.searchParams.get('ac') === 'list' ? response([], { class: classList }) : response([
    video(1, '中性分类样例', '2026', { type_name: '剧情片' }),
    video(2, '中性分类样例', '2026', { type_name: '剧情片', vod_tag: '三级' }),
    video(3, '限制级测试影片', '2026', { type_name: '动画电影', vod_class: '限制级' }),
  ], { pagecount: 1 }) });
  const state = { sources: [config.sources[0]], showAdult: true };
  const adult = await catalog.browse(state, { category: 'adult' });
  assert.deepEqual(adult.groups.map(group => group.items[0].id), ['2', '3']);
  const search = await catalog.search(state, '样例');
  assert.equal(search.groups[0].category, 'adult');
  assert.equal(search.groups[0].items.length, 2);
  state.showAdult = false;
  const hidden = await catalog.search(state, '样例');
  assert.equal(hidden.groups[0].category, 'movie');
  assert.deepEqual(hidden.groups[0].items.map(item => item.id), ['1']);
  }
});
