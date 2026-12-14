import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createQuarkQasTelegramSearch } from '../lib/quark-qas-telegram.mjs';

const tokenFile = '/run/secrets/qas-telegram-token';
const token = 'a'.repeat(64);
const share = 'https://pan.quark.cn/s/example001';
const archive = { scope: 'archived', authorized: true };
const example = { source_type: 'telegram_web', title: '示例电影', url: share + '?pwd=ABCD' };

function fixture(result, code = 200, secret = token) {
  const calls = [];
  const adapter = createQuarkQasTelegramSearch({ tokenFile, now: () => 10000,
    readToken: async path => { assert.equal(path, tokenFile); return secret; },
    request: (url, options, respond) => {
      const outgoing = new EventEmitter();
      outgoing.end = body => {
        calls.push({ url, options, body: JSON.parse(body) });
        respond(Object.assign(Readable.from([typeof result === 'string' ? result : JSON.stringify(result)]), { statusCode: code, headers: {} }));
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
