import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createQuarkQasTelegramSearch } from '../lib/quark-qas-telegram.mjs';
import { classifyQuarkCandidate } from '../lib/quark-google-search.mjs';

const tokenFile = '/run/secrets/qas-telegram-token';
const token = 'a'.repeat(64);
const share = 'https://pan.quark.cn/s/example001';
const archive = { scope: 'archived', authorized: true };
const example = { source_type: 'telegram_web', title: '示例电影', url: share + '?pwd=ABCD' };

function fixture(result, code = 200, secret = token, now = () => 10000) {
  const calls = [];
  const adapter = createQuarkQasTelegramSearch({ tokenFile, now,
    readToken: async path => { assert.equal(path, tokenFile); return secret; },
    request: (url, options, respond) => {
      const outgoing = new EventEmitter();
      outgoing.end = body => {
        calls.push({ url, options, body: JSON.parse(body) });
        const output = typeof result === 'function' ? result() : result;
        respond(Object.assign(Readable.from([typeof output === 'string' ? output : JSON.stringify(output)]), { statusCode: code, headers: {} }));
      };
      return outgoing;
    },
  });
  return { adapter, calls };
}

test('QAS search sends one bounded direct request to the archived search endpoint and drops private message fields', async () => {
  const f = fixture({ success: true, partial: true, data: { scope: 'archived', authorized: true }, results: [
    { source_type: 'telegram_web', title: ' 示例电影 ', url: share, datetime: 1700000000, source_url: 'private', content: 'private' },
    { source_type: 'other', title: '其他来源', url: share },
  ] });
  const rows = await f.adapter(' 示例电影 ', { deadline: 20000 });
  assert.deepEqual([...rows], [{ name: '示例电影', url: share, publishedAt: 1700000000 }]);
  assert.equal(rows.partial, true);
  assert.match(rows.reason, /部分/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'http://telegram-web:8765/search');
  assert.equal(f.calls[0].options.method, 'POST');
  assert.equal(f.calls[0].options.agent, false);
  assert.equal(f.calls[0].options.headers.authorization, 'Bearer ' + token);
  assert.deepEqual(f.calls[0].body, { query: '示例电影', limit: 20, timeout: 9 });
});

test('only another manual archive search tries the next complete spelling, alias or year', async () => {
  let now = 10000;
  const f = fixture({ success: true, data: archive, results: [] }, 200, token, () => now);
  const options = { aliases: ['我许可', '电影别名', 'Second Name', '多余别名'], year: '2026' };
  for (let i = 0; i < 8; i++) {
    await f.adapter('我，许可', options);
    assert.equal(f.calls.length, i + 1);
  }
  assert.deepEqual(f.calls.map(call => call.body.query), [
    '我，许可', '我许可', '电影别名', 'Second Name', '我,许可', '我 许可', '我，许可 2026', '我，许可',
  ]);
  await f.adapter('我，许可', { ...options, year: '2025' });
  assert.equal(f.calls.at(-1).body.query, '我，许可');
  now += 121000;
  await f.adapter('我，许可', options);
  assert.equal(f.calls.at(-1).body.query, '我，许可');
});

test('partial, failed, aborted and timed out requests do not consume pending archive spellings', async () => {
  const ok = { success: true, data: archive, results: [] };
  const batches = [ok, { ...ok, partial: true }, { ...ok, success: false, code: 'FLOOD_WAIT' }, ok, ok];
  const f = fixture(() => batches.shift());
  const title = '生化危机：爆发夜';
  const options = { aliases: ['\n', 'https://example.test', '/start test', 'x', '2026', '别名'] };
  await f.adapter(title, options);
  await assert.rejects(f.adapter(title, { ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.match((await f.adapter(title, { ...options, deadline: 10000 })).reason, /超时/);
  assert.equal((await f.adapter(title, options)).partial, true);
  assert.match((await f.adapter(title, options)).reason, /限制查询/);
  await f.adapter(title, options);
  await f.adapter(title, options);
  assert.deepEqual(f.calls.map(call => call.body.query), [title, '生化危机爆发夜', '生化危机爆发夜', '生化危机爆发夜', '别名']);
});

test('archived title labels preserve year checks, folder scope and the share code without private URL fields', async () => {
  const folder = 'Ab'.repeat(16);
  const rows = await fixture({ success: true, data: archive, results: [
    { ...example, title: '🎬 【资源名称】 我,许可 (2026) 4K', url: share + '/?from=private&amp;pwd=ABCD#/list/share/' + folder, datetime: '1700000000' },
    { ...example, title: '片名：我，许可\n(2025)', url: share + '#/list/share/0', datetime: { private: true } },
    { ...example, url: share + '#/list/share/invalid' },
    { ...example, url: share + '?pwd=123&pwd=456' },
    { ...example, url: 'https://private@pan.quark.cn/s/example001' },
  ] }).adapter('我，许可');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { name: '我,许可 (2026) 4K', url: share + '?pwd=ABCD#/list/share/' + folder.toLowerCase(), publishedAt: 1700000000 });
  assert.equal(rows[1].url, share);
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.deepEqual(rows.map(row => classifyQuarkCandidate(row.name, { title: '我，许可', year: '2026' })), ['matched', 'unrelated']);
});

test('QAS search rejects invalid credentials, redirects and non-archive results', async () => {
  assert.equal(createQuarkQasTelegramSearch({ tokenFile: '' }), undefined);
  const invalid = fixture({}, 200, 'bad-token');
  assert.match((await invalid.adapter('示例')).reason, /认证文件无效/);
  assert.equal(invalid.calls.length, 0);
  const redirect = fixture({ location: 'https://external.example' }, 302);
  assert.equal((await redirect.adapter('示例')).length, 0);
  assert.equal(redirect.calls.length, 1);
  const foreign = fixture({ success: true, data: { scope: 'unrestricted', authorized: true } });
  assert.match((await foreign.adapter('示例')).reason, /格式不正确/);
  const loggedOut = fixture({ success: false, data: { scope: 'archived', authorized: false }, code: 'AUTH_REQUIRED' });
  assert.match((await loggedOut.adapter('示例')).reason, /重新登录/);
});

test('cancellation while loading the shared credential prevents sending an archive query', async () => {
  const controller = new AbortController();
  let requests = 0;
  const adapter = createQuarkQasTelegramSearch({ tokenFile,
    readToken: async () => { controller.abort(); return token; },
    request: () => { requests++; throw new Error('unexpected request'); },
  });
  await assert.rejects(adapter('示例', { signal: controller.signal }), { name: 'AbortError' });
  assert.equal(requests, 0);
});

test('only a successful archived response with an explicit empty results array counts as no matches', async () => {
  const ok = { success: true, data: archive };
  const empty = await fixture({ ...ok, results: [] }).adapter('示例');
  assert.equal(empty.length, 0);
  assert.equal(empty.reason, undefined);
  assert.equal(empty.partial, false);
  for (const body of [
    'private invalid JSON', ok, { ...ok, data: { ...archive, results: [example] } },
    { ...ok, results: null }, { ...ok, partial: true, results: {} },
    { ...ok, partial: 'false', results: [] }, { ...ok, data: { scope: 'archived' }, results: [] },
    { ...ok, partial: true, results: [null, { ...example, title: '  ' }, { ...example, url: 'invalid' },
      { ...example, source_type: 'other' }, { ...example, url: 'https://other.example/s/example001' }] },
  ]) {
    const rows = await fixture(body).adapter('示例');
    assert.equal(rows.length, 0);
    assert.match(rows.reason, /格式不正确/);
    assert.equal(rows.partial, false);
  }
});

test('worker errors before login verification keep their specific reason without echoing upstream text', async () => {
  for (const [code, expected] of [
    ['BUSY', /正在搜索其他资源/], ['FLOOD_WAIT', /限制查询/], ['TIMEOUT', /超时/],
    ['UNAVAILABLE', /服务暂不可用/], ['BRIDGE_UNAVAILABLE', /归档连接暂不可用/],
    ['SEARCH_FAILED', /归档搜索暂时失败/], ['AUTH_REQUIRED', /重新登录/],
  ]) {
    for (const authorized of [true, false, undefined]) {
      const rows = await fixture({ success: false, code, message: 'private', data: { ...archive, authorized }, results: [example] }).adapter('示例');
      assert.equal(rows.length, 0);
      assert.equal(rows.partial, false);
      assert.match(rows.reason, expected);
      assert.doesNotMatch(rows.reason, /private/);
    }
  }
  const unknown = await fixture({ success: false, code: 'private', message: 'private', data: archive }).adapter('示例');
  assert.match(unknown.reason, /归档搜索暂时失败/);
  assert.doesNotMatch(unknown.reason, /private/);
});

test('HTTP service authentication, rate limits and timeouts are distinct from a Telegram login failure', async () => {
  for (const [httpCode, expected] of [[401, /服务认证失败/], [403, /服务认证失败/], [429, /限制查询/], [408, /超时/], [504, /超时/], [502, /无法连接/]]) {
    const rows = await fixture('private', httpCode).adapter('示例');
    assert.equal(rows.length, 0);
    assert.equal(rows.partial, false);
    assert.match(rows.reason, expected);
    assert.doesNotMatch(rows.reason, /private|重新登录/);
  }
});

test('partial batches retain usable rows and URL passwords only for authorized archive responses', async () => {
  const batch = { success: false, partial: true, code: 'PAGINATION_FAILED', data: archive, results: [example] };
  const rows = await fixture(batch).adapter('示例');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].url, example.url);
  assert.equal(rows.partial, true);
  assert.match(rows.reason, /归档列表/);
  for (const body of [
    { ...batch, data: { ...archive, authorized: false } }, { ...batch, code: 'AUTH_REQUIRED' },
    { ...batch, data: { ...archive, scope: 'other' } }, { ...batch, results: 'invalid' },
  ]) {
    const denied = await fixture(body).adapter('示例');
    assert.equal(denied.length, 0);
    assert.equal(denied.partial, false);
    assert.ok(denied.reason);
  }
});
