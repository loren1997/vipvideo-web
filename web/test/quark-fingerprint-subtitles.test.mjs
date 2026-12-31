import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { createFingerprintSubtitleLookup } from '../lib/quark-fingerprint-subtitles.mjs';

const SIZE = 1048577;
const INFO = { title: '测试影片', year: '2025', releaseName: 'private-release.2025.BluRay.mkv' };
const SHOOTER = 'https://www.shooter.cn/api/subapi.php';
const LINK = SHOOTER + '?fetch=sample-file&nonce=%1F%DE%00+abc%3D%3D';
const SEARCH = 'https://api-shoulei-ssl.xunlei.com/oracle/subtitle?gcid=&cid=BBC63F14331B4CEDAA66E2726E079BB7B58F26CA&name=';
const CID = 'ABCD' + '0'.repeat(36);
const FILE = 'https://subtitle.v.geilijiasu.com/AB/CD/' + CID + '.srt';
const THUNDER = { cid: CID, ext: 'srt', url: FILE, languages: ['简体'], fingerprintf_status: 'success', fingerprintf_score: 72 };
const SRT = '1\n00:00:02,000 --> 00:00:03,000\n测试字幕\n';
const ASS = '[Events]\nFormat: Layer, Start, End, Text\nDialogue: 0,0:00:01.00,0:00:02.00,测试字幕\n';
const shooter = (link = LINK, type = 'srt', delay = 0) => ({ Files: [{ Link: link, Ext: type }], Delay: delay });
const reply = (data, statusCode = 200, headers = {}, finalUrl) => Object.assign(Readable.from([
  Buffer.isBuffer(data) ? data : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)),
]), { statusCode, headers, finalUrl });

function fixture({ shot = () => reply(Buffer.of(255)), thunder = [], download = () => reply(SRT), now, range } = {}) {
  const calls = [], reads = [];
  const lookup = createFingerprintSubtitleLookup({ now, request: async (url, options) => {
    calls.push({ url, ...options });
    if (url === SHOOTER) return shot();
    if (url.startsWith('https://api-shoulei-ssl.xunlei.com/')) return reply({ code: 0, data: thunder });
    return download(url, options);
  } });
  const readRange = async (start, end, signal) => {
    reads.push([start, end]);
    if (range) return range(start, end, signal);
    const bytes = Buffer.alloc(end - start + 1);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i + start) % 251;
    return bytes;
  };
  return { calls, reads, run: (info = INFO, options = {}) => lookup(info, { readRange, size: SIZE, ...options }) };
}

test('uses four fixed ranges and sends only file fingerprints to the two HTTPS services', async () => {
  const { run, calls, reads } = fixture({ shot: () => reply([shooter()]), thunder: [THUNDER] });
  const result = await run(INFO, { includeCandidates: true });
  assert.deepEqual(reads, [[0, 20479], [349525, 370004], [1028097, 1048576], [699051, 703146]]);
  assert.equal(reads.reduce((sum, [start, end]) => sum + end - start + 1, 0), 65536);
  assert.deepEqual(calls.map(call => [call.url, call.method]), [[SHOOTER, 'POST'], [SEARCH, 'GET'], [LINK, 'GET']]);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].body)), {
    filehash: 'c67faf40372a3d42b00e265e0f6b36a9;41d7a0fdf11e081cbc580df3730783d8;9340a06c672156e95482234b00a2cf7f;daf80f690120fb1cb9902c11a20bee60',
    pathinfo: 'video.mkv', format: 'json', lang: 'chn',
  });
  assert.equal(result.status, 'found');
  assert.equal(result.subtitle.content, SRT);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].language, 'zh-Hans');
  assert.doesNotMatch(JSON.stringify(result), /nonce|geilijiasu|private-release/);
  const selected = await result.candidates[0].load({ apiKey: 'private-key' });
  assert.equal(selected.subtitle.content, SRT);
  assert.equal(calls[3].url, FILE);
  assert.doesNotMatch(JSON.stringify(calls), /private-|cookie|authorization/i);
  for (const call of calls) assert.equal(call.followRedirects, false);
});

test('applies millisecond offsets to Shooter SRT and ASS cues, discarding cues before zero', async () => {
  const srt = fixture({ shot: () => reply([shooter(LINK, 'srt', 1500)]) });
  assert.match((await srt.run()).subtitle.content, /00:00:03,500 --> 00:00:04,500/);
  const ass = fixture({ shot: () => reply([shooter(LINK, 'ass', -1500)]), download: () => reply(ASS) });
  assert.match((await ass.run()).subtitle.content, /Dialogue: 0,0:00:00.00,0:00:00.50,测试字幕/);
  const early = fixture({ shot: () => reply([shooter(LINK, 'srt', -4000)]) });
  assert.equal((await early.run()).status, 'unavailable');
});

test('prefers a verified native timing match for automatic downloads and leaves Chinese alternatives selectable', async () => {
  const { run, calls } = fixture({ shot: () => reply([{ ...shooter(LINK, 'srt', -500), Lang: 'chn' }]), thunder: [THUNDER, THUNDER] });
  const result = await run(INFO, { preferCompatible: true, includeCandidates: true });
  assert.equal(calls[2].url, FILE);
  assert.match(result.subtitle.name, /迅雷/);
  assert.equal(result.candidates.length, 1);
  assert.match((await result.candidates[0].load()).subtitle.content, /00:00:01,500/);
});

test('only explicit Chinese language tags can qualify a manual candidate, even with a Chinese title', async () => {
  const shot = () => reply([{ ...shooter(LINK, 'srt', -500), Desc: '测试影片' },
    { ...shooter(LINK.replace('sample', 'other')), Lang: 'English', Desc: '测试影片' }]);
  const { run, calls } = fixture({ shot, thunder: [THUNDER] });
  const result = await run(INFO, { preferCompatible: true, includeCandidates: true });
  assert.match(result.subtitle.name, /迅雷/);
  assert.equal(result.candidates, undefined);
  assert.equal(calls.length, 3);
  for (const languages of [[], ['English'], ['非中文'], ['Not Chinese'], ['测试影片'], ['日本語'], ['双语']]) {
    const other = fixture({ thunder: [{ ...THUNDER, languages, name: '测试影片.srt' }] });
    assert.deepEqual(await other.run(INFO, { includeCandidates: true }), { status: 'missing' });
    assert.equal(other.calls.length, 2);
  }
  for (const languages of [['中英双语'], ['繁體'], ['zh_Hans', 'English']]) {
    const other = fixture({ thunder: [{ ...THUNDER, languages }] });
    assert.equal((await other.run()).status, 'found');
  }
});

test('an empty lookup is distinct from a failed request and invalid subtitle downloads fall through', async () => {
  assert.deepEqual(await fixture().run(), { status: 'missing' });
  assert.equal((await fixture({ shot: () => reply('broken') }).run()).status, 'unavailable');
  for (const invalid of [SRT.replace('测试字幕', 'English'), '中文标题\n' + SRT.replace('测试字幕', 'English'),
    '<html>登录</html>\n' + SRT, '1\n00:01:90,000 --> 00:01:99,000\n错误时间\n']) {
    const { run, calls } = fixture({ shot: () => reply([shooter()]), thunder: [THUNDER], download: url => reply(url === LINK ? invalid : SRT) });
    assert.match((await run()).subtitle.name, /迅雷/);
    assert.deepEqual(calls.slice(2).map(call => call.url), [LINK, FILE]);
  }
});

test('rejects untrusted hosts, alternate paths, injected parameters, conflicting titles and CID mismatches before download', async () => {
  const shot = () => reply([shooter(LINK.replace('www.shooter.cn', '127.0.0.1')), shooter(LINK.replace('https:', 'http:')),
    shooter(LINK.replace('subapi.php', '../subapi.php')), shooter(LINK + '&token=extra'), shooter(LINK, 'zip'),
    { ...shooter(), Desc: '测试影片 (2023)' }, { ...shooter(), Desc: 'Season.S02E03' }]);
  const thunder = [{ ...THUNDER, url: FILE.replace('AB/CD', 'BA/DC') }, { ...THUNDER, cid: '0'.repeat(40) },
    { ...THUNDER, url: FILE.replace('https:', 'http:') }, { ...THUNDER, name: 'Show.S01E02' },
    { ...THUNDER, name: 'Test.WEB-DL' }, { ...THUNDER, languages: ['English'] }, { ...THUNDER, fingerprintf_status: 'failed' }];
  const { run, calls } = fixture({ shot, thunder });
  assert.equal((await run()).status, 'missing');
  assert.equal(calls.length, 2);
});

test('series need consistent season and episode numbers and reject wrong-episode candidates', async () => {
  const info = { series: true, season: 1, episode: 3, releaseName: 'Test.S01E03.mkv' };
  const { run, calls, reads } = fixture({ thunder: [{ ...THUNDER, name: 'Test.S01E04.srt' }, { ...THUNDER, name: 'Test.S02E03.ass' }] });
  assert.equal((await run({ ...info, season: 2 })).status, 'ambiguous');
  assert.equal((await run({ ...info, episode: undefined })).status, 'ambiguous');
  assert.equal(reads.length, 0);
  assert.equal((await run(info)).status, 'missing');
  assert.equal(calls.length, 2);
});

test('limits expanded gzip sizes, rejects redirects, and supports transport-level compression', async () => {
  const valid = () => reply(gzipSync(SRT), 200, { 'content-encoding': 'gzip' });
  assert.equal((await fixture({ thunder: [THUNDER], download: valid }).run()).subtitle.content, SRT);
  for (const download of [() => reply(gzipSync(SRT + ' '.repeat(2 * 1024 * 1024)), 200, { 'content-encoding': 'gzip' }),
    () => reply(SRT, 200, {}, 'https://untrusted.invalid/'), () => reply(SRT, 302), () => reply(SRT, 200, { 'content-type': 'text/html' })]) {
    assert.equal((await fixture({ thunder: [THUNDER], download }).run()).status, 'unavailable');
  }
});

test('fails closed on incomplete source bytes or cancelled sessions, without disclosing partial hashes', async () => {
  const { run, calls, reads } = fixture({ range: () => Buffer.alloc(1) });
  assert.equal((await run(INFO, { signal: AbortSignal.abort() })).status, 'unavailable');
  assert.equal((await run(INFO, { size: 1024 })).status, 'unavailable');
  assert.equal((await run(INFO, { size: Number.MAX_SAFE_INTEGER + 1 })).status, 'unavailable');
  assert.equal(reads.length, 0);
  assert.equal((await run()).status, 'unavailable');
  assert.equal(calls.length, 0);
  assert.equal(reads.length, 2);
});

test('per-source rate limit pauses only Shooter and does not block Xunlei', async () => {
  let now = 0;
  const { run, calls } = fixture({ now: () => now, shot: () => reply('', 429, { 'retry-after': '60' }), thunder: [THUNDER] });
  assert.equal((await run()).status, 'found');
  now += 1000;
  assert.equal((await run()).status, 'found');
  assert.equal(calls.filter(call => call.url === SHOOTER).length, 1);
  now += 60000;
  assert.equal((await run()).status, 'found');
  assert.equal(calls.filter(call => call.url === SHOOTER).length, 2);
});
