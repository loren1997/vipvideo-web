import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readText } from '../lib/network.mjs';
import { createQuarkSearchPool } from '../lib/quark-search-pool.mjs';
import { createQuarkTelegramSearch } from '../lib/quark-telegram-search.mjs';

const response = body => Object.assign(Readable.from([body]), { statusCode: 200, headers: {} });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
const address = 'https://manual.example/api/search?kw=希望';
const channels = ['Alpha_Channel', 'Bravo_Channel'];

function setup(t, { stall = false, budget } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const saved = JSON.stringify({ candidates: [{ url: 'https://backup.example/api/search', automatic: true, status: 'healthy' }] });
  const telegram = createQuarkTelegramSearch({ channels });
  const reads = [], reports = [], apis = [];
  const gate = Promise.withResolvers();
  const pool = createQuarkSearchPool({
    store: { meta: key => key === 'quark-search-pool-v1' ? saved : undefined, setMeta() {} },
    request: async url => {
      apis.push(url);
      await gate.promise;
      return response(JSON.stringify({ results: [{ title: '希望 (2026)', url: 'https://pan.quark.cn/s/public123' }] }));
    },
    googleSearch: async () => [],
    webRequest: async (url, options) => {
      const channel = new URL(url).pathname.split('/').at(-1);
      reads.push({ channel, timeout: options.timeout, signal: options.signal });
      if (stall) return new Promise(() => {});
      return response('<html></html>');
    },
    telegramSearch: async (title, options) => {
      const rows = await telegram(title, { ...options, deadline: budget && !reports.length ? Date.now() + budget : options.deadline });
      reports.push(rows);
      return rows;
    },
  });
  t.after(async () => { gate.resolve(); await pool.stop(); });
  const search = async options => JSON.parse(await readText(await pool.request(address, { year: '2026', ...options })));
  return { gate, search, reads, reports, apis, pool };
}

test('channel timers start when two slow providers release the shared network slots', async t => {
  const { gate, search, reads, reports, apis } = setup(t);
  const early = search({});
  await flush();
  assert.equal(apis.length, 2);
  t.mock.timers.tick(3150);
  await flush();
  assert.equal((await early).pending, true);
  assert.equal(reads.length, 0);
  assert.equal(reports.length, 0);
  gate.resolve();
  await flush();
  assert.deepEqual(reads.map(r => r.channel), channels);
  assert.ok(reads.every(r => r.timeout === 3000));
  assert.equal(reports[0].progress.failedChannels, 0);
  assert.equal((await search({ poll: true })).pending, undefined);
});

test('the three second channel timeout still aborts a stalled transfer after queueing', async t => {
  const { gate, search, reads, reports } = setup(t, { stall: true });
  const early = search({});
  await flush();
  t.mock.timers.tick(3150);
  await early;
  gate.resolve();
  await flush();
  assert.equal(reads.length, 2);
  t.mock.timers.tick(2999);
  assert.ok(reads.every(r => !r.signal.aborted));
  t.mock.timers.tick(1);
  await flush();
  assert.ok(reads.every(r => r.signal.aborted));
  assert.equal(reports[0].progress.failedChannels, 2);
  assert.match(reports[0].reason, /超时/);
});

test('a queue deadline never marks an unsent request as a failed channel or consumes its cursor', async t => {
  const { gate, search, reads, reports } = setup(t, { budget: 500 });
  const early = search({});
  await flush();
  t.mock.timers.tick(500);
  await early;
  await flush();
  assert.equal(reads.length, 0);
  assert.equal(reports[0].progress.attemptedChannels, 0);
  assert.equal(reports[0].progress.failedChannels, 0);
  assert.match(reports[0].reason, /排队超时/);
  gate.resolve();
  await flush();
  assert.deepEqual(reads.map(r => r.channel), channels);
});

test('the overall deadline caps the read timeout after waiting in the queue', async t => {
  const { gate, search, reads } = setup(t, { budget: 3500 });
  const early = search({});
  await flush();
  t.mock.timers.tick(3150);
  await early;
  gate.resolve();
  await flush();
  assert.equal(reads.length, 2);
  assert.ok(reads.every(r => r.timeout === 350));
});
