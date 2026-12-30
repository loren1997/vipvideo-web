import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { createCloudSaverSearch } from '../lib/quark-cloudsaver.mjs';
import { cloudSaverService } from '../lib/quark-cloudsaver-service.mjs';

const now = () => Date.parse('2026-10-10T12:00:00Z');
const share = 'https://pan.quark.cn/s/abc123456789';
const login = '/api/user/login', credentials = { username: 'test-user', password: '示例-password' };
const reply = (data, statusCode = 200, headers = {}) => Object.assign(
  Readable.from([typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data)]), { statusCode, headers });
const ok = data => reply({ success: true, data });
const results = list => ok([{ id: 'public_channel', channelInfo: {}, list }]);
const post = (title, ...links) => ({ title, cloudLinks: links.map(link => ({ cloudType: 'quark', link })) });

test('only the fixed service receives the mounted credentials, and redirects are never followed', async () => {
  const file = '/run/secrets/vipvideo-cloudsaver.json', calls = [];
  const request = (options, resolve) => {
    calls.push(options);
    const req = new PassThrough();
    req.once('finish', () => resolve(options.path === login ? ok({ token: 'test-token' }) :
      calls.length === 2 ? results([post('梦响年代 (2026)', share)]) : reply('', 302, { location: 'https://other.invalid/search' })));
    return req;
  };
  const read = path => { assert.equal(path, file); return JSON.stringify(credentials); };
  assert.equal(cloudSaverService({ file: '', read, request }), undefined);
  assert.match((await cloudSaverService({ file: '/other', read, request })('片名')).reason, /配置/);
  assert.equal(calls.length, 0);
  const search = cloudSaverService({ file, read, request });
  assert.equal((await search('梦响年代', { year: '2026' }))[0].url, share);
  assert.match((await search('另一个片名')).reason, /CloudSaver/);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.hostname === 'cloudsaver' && call.port === 8008));
  assert.equal(calls[0].headers.authorization, undefined);
  assert.equal(calls[1].headers.authorization, 'Bearer test-token');
});
const build = (request, config) => createCloudSaverSearch({ request, now, ...config });
const options = { year: 2026 };

test('anonymous CloudSaver search uses only the fixed GET endpoint and valid dated post titles', async () => {
  const calls = [];
  const search = build((path, opts) => {
    calls.push({ path, opts });
    return results([
      post('其他电影 (2026)', share + 'other'),
      { ...post('我，许可 (2025)', share + 'wrong'), pubDate: '2026-10-05T00:00:00Z' },
      { ...post('我，许可', share + 'missing'), content: '我，许可 (2026)', pubDate: '2026-10-05T00:00:00Z' },
      post('我，许可2 (2026)', share + 'sequel'),
      post('我，许可 (2025) (2026)', share + 'mixed'),
      post('她和她的两分钟 (2026)电影《我，许可》幕后纪录片', share + 'doc'),
      { ...post('名称：<mark>我</mark>，许可&lrm; (2026)', share), pubDate: '2026-10-06T00:00:00Z' },
      { title: '我许可 (2026) 4K', cloudLinks: [share, share + 'old'], pubDate: '2026-10-05T00:00:00Z' },
    ]);
  });
  const rows = await search('我,许可', options);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/search?keyword=' + encodeURIComponent('我,许可'));
  assert.equal(calls[0].opts.method, 'GET');
  assert.equal(calls[0].opts.body, undefined);
  assert.equal(calls[0].opts.headers.authorization, undefined);
  assert.equal(calls[0].opts.timeout, 18000);
  assert.deepEqual(rows.map(row => row.url), [share, share + 'old']);
  assert.equal(rows[0].publishedAt, Date.parse('2026-10-06T00:00:00Z'));
});

test('accepts only direct Quark links and valid share scopes, dropping tracking parameters', async () => {
  const folder = 'a'.repeat(32);
  const search = build(() => results([
    post('希望 (2026)', share + '?trace=foo&amp;pwd=A1b2#/list/share/' + folder,
      share + '#/list/share/bad', share + '/../../s/abc123456789', share + '?pwd=a&pwd=b', share + '?pwd=%2F',
      'http://pan.quark.cn/s/abc123456789', 'https://user@pan.quark.cn/s/abc123456789',
      'https://pan.quark.cn.invalid/s/abc123456789', 'https://pan.quark.cn:8008/s/abc123456789',
      'https://pan.quark.cn/s/short', share + 'a'.repeat(33), share + '/other'),
    { title: '希望 (2026)', cloudLinks: [{ cloudType: 'baidu', link: share }, { cloudType: 'quark', link: null }] },
    { title: '希望 (2026)', content: share, link: share },
  ]));
  assert.deepEqual(await search('希望', options), [{ name: '希望 (2026)', url: share + '?pwd=A1b2#/list/share/' + folder }]);
});

test('retries compact and official names only after empty matches with a three-query cap', async () => {
  const calls = [];
  const search = build(path => {
    calls.push(path);
    return calls.length === 3 ? results([post('Hope (2026)', share)]) : ok([]);
  });
  const rows = await search('我，许可', { aliases: ['https://invalid/', '/start', 'Hope', 'Another'], year: '2026' });
  assert.deepEqual(calls, ['我，许可', '我许可', 'Hope'].map(word => '/api/search?keyword=' + encodeURIComponent(word)));
  assert.equal(rows[0].url, share);
  calls.length = 0;
  assert.deepEqual(await search('A&B ?#'), []);
  assert.deepEqual(calls, ['/api/search?keyword=A%26B+%3F%23']);
  for (const value of ['', undefined, 'x'.repeat(301), '/start', 'http://invalid', 'bad\nterm']) assert.deepEqual(await search(value), []);
  assert.equal(calls.length, 1);
});

test('one JSON login serves concurrent searches and subsequent requests without credentials in the search URL', async () => {
  const calls = [];
  const search = build(async (path, opts) => {
    calls.push({ path, ...opts });
    await new Promise(resolve => setImmediate(resolve));
    return path === login ? ok({ token: 'test-token' }) : ok([]);
  }, credentials);
  await Promise.all(['希望', '希望2'].map(word => search(word)));
  await search('希望3');
  assert.equal(calls.length, 4);
  const first = calls.shift();
  assert.equal(first.path, login);
  assert.equal(first.method, 'POST');
  assert.equal(first.headers.authorization, undefined);
  assert.equal(first.headers['content-type'], 'application/json');
  assert.equal(first.headers['content-length'], Buffer.byteLength(first.body));
  assert.deepEqual(JSON.parse(first.body), credentials);
  for (const call of calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.body, undefined);
    assert.equal(call.headers.authorization, 'Bearer test-token');
    assert.match(call.path, /^\/api\/search\?keyword=(?:%[A-F0-9]{2}|[23])+$/);
  }
});

test('a stale token permits just one refresh for HTTP 401 and the HTTP 200 auth envelope', async () => {
  for (const error of [() => reply('', 401), () => reply({ success: false, message: '无效的 token' })]) {
    const calls = [];
    const search = build((path, opts) => {
      calls.push([path, opts.headers.authorization]);
      if (path === login) return ok({ token: 'new-token' });
      return error();
    }, { ...credentials, token: 'expired' });
    assert.match((await search('Hope')).reason, /认证失败/);
    assert.deepEqual(calls, [['/api/search?keyword=Hope', 'Bearer expired'], [login, undefined], ['/api/search?keyword=Hope', 'Bearer new-token']]);
  }
});

test('errors and redirects never echo credentials or trigger follow-up requests', async () => {
  for (const make of [
    () => reply('private', 302, { location: 'https://invalid/' }), () => reply('private', 403),
    () => reply('private', 429), () => reply('private', 504), () => reply('private'),
    () => reply({ success: false, message: 'private' }), () => ok([{ list: 'private' }]),
    () => { throw new Error('private'); }, () => reply({ success: true, data: 'private' }),
  ]) {
    let calls = 0;
    const search = build(() => { calls++; return make(); }, { token: 'private', ...credentials });
    const result = await search('希望', { aliases: ['Hope'] });
    assert.equal(calls, 1);
    assert.equal(result.length, 0);
    assert.match(result.reason, /CloudSaver/);
    assert.doesNotMatch(result.reason, /private|test-user|password/);
  }
  let requests = 0;
  const search = build(() => { requests++; return ok({ token: 'private\r\nx-header: no' }); }, credentials);
  assert.match((await search('希望')).reason, /认证失败/);
  assert.equal(requests, 1);
  assert.match((await build(() => reply('', 401))('希望')).reason, /认证失败/);
});

test('bounds decompressed response bytes, login payloads and merged results', async () => {
  const large = gzipSync(JSON.stringify({ success: true, data: [], padding: 'x'.repeat(2 * 1024 * 1024) }));
  const response = reply(large, 200, { 'content-encoding': 'gzip' });
  assert.ok((await build(() => response)('希望')).reason);
  assert.ok(response.destroyed);
  assert.ok((await build(() => ok({ token: 'x', padding: 'x'.repeat(65536) }), credentials)('希望')).reason);
  const data = Array.from({ length: 60 }, (_, i) => post('希望 (2026)', share + i, share + 'a' + i));
  assert.equal((await build(() => results(data))('希望', options)).length, 40);
});

test('a deadline ends a queued request and cancellation destroys an open body', async () => {
  let started;
  const slow = build((path, opts) => { started = opts; return new Promise(() => {}); });
  assert.match((await slow('希望', { deadline: now() })).reason, /超时/);
  assert.equal(started, undefined);
  assert.match((await slow('希望', { deadline: now() + 15 })).reason, /超时/);
  assert.ok(started.signal.aborted);
  const controller = new AbortController();
  const stream = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
  const run = build(() => stream)('Hope', { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(run, { name: 'AbortError' });
  assert.ok(stream.destroyed);
});

test('a timed-out login cannot block the next search or overwrite a newer session', async () => {
  let release, attempts = 0;
  const headers = [];
  const search = build((path, opts) => {
    if (path === login) return attempts++ ? ok({ token: 'new-session' }) : new Promise(resolve => { release = resolve; });
    headers.push(opts.headers.authorization);
    return ok([]);
  }, credentials);
  assert.match((await search('Hope', { deadline: now() + 15 })).reason, /超时/);
  assert.deepEqual(await search('Hope', { deadline: now() + 100 }), []);
  const old = ok({ token: 'old-session' });
  release(old);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(old.destroyed);
  assert.deepEqual(await search('Hope'), []);
  assert.deepEqual(headers, ['Bearer new-session', 'Bearer new-session']);
});
