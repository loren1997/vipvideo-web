import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createAssrtSubtitleLookup } from '../lib/quark-assrt-subtitles.mjs';

const KEY = 'A1'.repeat(16);
const MOVIE = { title: '火遮眼', aliases: ['The Furious', 'Huo zhe yan'], year: 2026, years: [2025, 2026],
  releaseName: 'registered.2026.2160p.MA.WEB-DL.HEVC.Atmos.mkv', duration: 6791 };
const LANG = { langlist: { langchs: true, langeng: true }, desc: '英 简 双语' };
const SRT = '1\n00:00:01,000 --> 00:00:04,000\n中文字幕\n';
const SSA = '[Script Info]\nTitle: 中文测试\n[Events]\nFormat: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: Marked=0,0:00:01.00,0:00:04.00,Default,,0000,0000,0000,,中文字幕\n';
const row = (id, native_name, videoname, extra = {}) => ({ id, native_name, videoname, lang: LANG, ...extra });
const file = (id, f, index = 1, host = 'file0.assrt.net') => ({ f, s: '54KB',
  url: 'http://' + host + '/onthefly/' + id + '/-/' + index + '/' + encodeURIComponent(f) + '?_=1000000&-=abcd1234&api=1' });
const json = value => ({ body: JSON.stringify(value), headers: { 'content-type': 'application/json' } });
const replies = subs => json({ status: 0, sub: { subs } });

function fixture(response, now) {
  const requests = [];
  const lookup = createAssrtSubtitleLookup({ now, request: async (address, options) => {
    const url = new URL(address);
    requests.push({ url, options });
    const reply = response(url, options);
    return Object.assign(Readable.from(Buffer.from(reply.body ?? '')), {
      statusCode: reply.status ?? 200, headers: reply.headers || {}, finalUrl: reply.finalUrl || address,
    });
  } });
  return { requests, lookup };
}

test('ASSRT matches the known 2025 alias and 1:53:11 SSA release for a 2026 registered video', async () => {
  const matched = row(602333, '火遮眼 (2025)', '火遮眼 (2025) 4K HDR 杜比视界 简英双语 对应时长01:53:11');
  const nearby = row(602334, '火遮眼 / The Furious', 'The.Furious.2025.1080p.WEB-DL');
  const bluray = row(602335, 'The Furious 2026 / 火遮眼', 'Huo.zhe.yan.2025.1080p.BluRay');
  const differentFilm = row(602336, 'The Furious 2026 / 狂怒者：荣誉之战', 'The.Furious.2026.1080p.AMZN.WEB-DL');
  const differentYear = row(602337, '火遮眼 (1984)', '火遮眼 (1984) 2160p WEB-DL');
  const candidates = [differentFilm, bluray, differentYear, nearby, matched];
  const f = fixture(url => {
    if (url.pathname.endsWith('/search')) return replies(candidates);
    if (url.pathname.endsWith('/detail')) {
      if (url.searchParams.get('id') === '602333') return replies([{ ...matched, filename: '火遮眼.zip', filelist: [
        file(602333, '火遮眼.2025.简英双语.ssa'),
        file(602333, '火遮眼.2025.eng.srt', 2),
      ] }]);
      assert.equal(url.searchParams.get('id'), '602334');
      return replies([{ ...nearby, filelist: [file(602334, 'The.Furious.2025.WEB-DL.chs.srt')] }]);
    }
    assert.equal(url.hostname, 'file0.assrt.net');
    assert.ok(url.pathname.startsWith('/onthefly/602333/-/1/'));
    return { body: SSA };
  });
  assert.deepEqual(await f.lookup(MOVIE, { apiKey: KEY }), { status: 'found', subtitle: { name: 'ASSRT 简体中文.ass', type: 'ass', content: SSA } });
  assert.deepEqual(f.requests.filter(({ url }) => url.pathname.endsWith('/search')).map(({ url }) => url.searchParams.get('q')), ['火遮眼', 'The Furious']);
  assert.deepEqual(f.requests.filter(({ url }) => url.pathname.endsWith('/detail')).map(({ url }) => url.searchParams.get('id')), ['602333', '602334']);
  assert.ok(f.requests.every(({ url, options }) => url.protocol === 'https:' && !options.followRedirects && !url.href.includes(KEY)));
  assert.ok(f.requests.filter(({ url }) => url.hostname === 'api.assrt.net').every(({ options }) => options.headers.authorization === 'Bearer ' + KEY));
  assert.equal(f.requests.at(-1).options.headers.authorization, undefined, 'file download receives no API key');
  const previous = f.requests.length;
  await f.lookup(MOVIE, { apiKey: KEY });
  assert.equal(f.requests.length, previous, 'parsed captions are cached');
});

test('ASSRT only loads the selected season and episode, including files inside a result', async () => {
  const wrong = row(602333, '旧片 / An Example S01E03', 'An.Example.S01E03.1080p.WEB-DL');
  const right = row(602334, '旧片 / An Example S02E03', 'An.Example.S02E03.1080p.WEB-DL');
  const f = fixture(url => {
    if (url.pathname.endsWith('/search')) return replies([wrong, right]);
    if (url.pathname.endsWith('/detail')) {
      assert.equal(url.searchParams.get('id'), '602334');
      return replies([{ ...right, filelist: [
        file(602334, 'An.Example.S01E03.chs.srt'),
        file(602334, 'An.Example.S02E04.chs.srt', 2),
        file(602334, 'An.Example.S02E03.chs.srt', 3),
      ] }]);
    }
    assert.ok(url.pathname.endsWith('/3/An.Example.S02E03.chs.srt'));
    return { body: SRT };
  });
  let result = await f.lookup({ title: 'An Example', series: true, season: 2 }, { apiKey: KEY });
  assert.equal(result.status, 'ambiguous');
  assert.equal(f.requests.length, 0);
  result = await f.lookup({ title: '旧片', aliases: ['An Example'], series: true, season: 2, episode: 3, releaseName: right.videoname }, { apiKey: KEY });
  assert.equal(result.status, 'found');
  assert.equal(result.subtitle.content, SRT);
});

test('ASSRT lists equally compatible files and refreshes only the chosen file link before downloading', async () => {
  const first = row(602333, '火遮眼 (2025)', '火遮眼 (2025) 4K HDR 对应时长01:53:11');
  const second = row(602334, '火遮眼 (2025)', '火遮眼 (2025) 4K HDR 对应时长01:53:11');
  const f = fixture(url => {
    if (url.pathname.endsWith('/search')) return replies([first, second]);
    if (url.pathname.endsWith('/detail')) {
      const record = url.searchParams.get('id') === '602333' ? first : second;
      return replies([{ ...record, filelist: [file(record.id, `火遮眼.2025.简体.${record.id}.srt`)] }]);
    }
    assert.match(url.pathname, /^\/onthefly\/602334\//);
    return { body: SRT };
  });
  const result = await f.lookup(MOVIE, { apiKey: KEY, includeCandidates: true });
  assert.equal(result.status, 'ambiguous');
  assert.deepEqual(result.candidates.map(choice => [choice.label, choice.language]), [
    ['火遮眼.2025.简体.602333.srt', 'zh-Hans'], ['火遮眼.2025.简体.602334.srt', 'zh-Hans'],
  ]);
  assert.ok(f.requests.every(({ url }) => url.hostname === 'api.assrt.net'));
  assert.equal((await result.candidates[1].load({ apiKey: KEY })).subtitle.content, SRT);
  assert.equal(f.requests.at(-2).url.searchParams.get('id'), '602334');
  assert.equal(f.requests.at(-1).options.headers.authorization, undefined);
});

test('ASSRT auto mode chooses one same-source subtitle and can switch via a refreshed link', async () => {
  const matched = row(602333, '火遮眼 (2025)', '火遮眼.2025.MA.WEB-DL');
  const f = fixture(url => {
    if (url.pathname.endsWith('/search')) return replies([matched]);
    if (url.pathname.endsWith('/detail')) return replies([{ ...matched, filelist: [
      file(602333, '火遮眼.2025.简体.A.srt'), file(602333, '火遮眼.2025.简体.B.srt', 2),
    ] }]);
    return { body: SRT };
  });
  const result = await f.lookup(MOVIE, { apiKey: KEY, preferCompatible: true, includeCandidates: true });
  assert.equal(result.status, 'found');
  assert.equal(result.candidates.length, 1);
  assert.equal((await result.candidates[0].load({ apiKey: KEY })).status, 'found');
  assert.match(f.requests.at(-1).url.pathname, /\/2\/.*B\.srt$/);
});

test('ASSRT direct caption links must belong to the requested record and approved host', async () => {
  const matched = row(602333, '火遮眼 (2025)', '火遮眼 (2025) WEB-DL');
  const filename = '火遮眼.2025.chs.srt';
  const f = fixture(url => {
    if (url.pathname.endsWith('/search')) return replies([matched]);
    assert.ok(url.pathname.endsWith('/detail'), 'untrusted links are never downloaded');
    return replies([{ ...matched, url: 'https://file0.assrt.net/download/602333/archive.rar', filename: 'archive.rar', filelist: [
      file(602333, filename, 1, 'file0.assrt.net.evil.invalid'),
      file(602333, filename, 1, '127.0.0.1'),
      file(602334, filename),
      { f: filename, url: file(602333, filename).url.replace('/-/', '/%2e%2e/') },
      { f: filename, url: file(602333, filename).url.replace('file0.assrt.net', 'file0.assrt.net:7000') },
    ] }]);
  });
  assert.deepEqual(await f.lookup(MOVIE, { apiKey: KEY }), { status: 'ambiguous' });
  assert.ok(f.requests.every(({ url }) => url.hostname === 'api.assrt.net'));
});

test('ASSRT rejects another edition or an explicitly incompatible duration and waits for a proven year', async () => {
  const rows = [
    row(602333, '火遮眼 (2025)', '火遮眼 (2025) BluRay'),
    row(602334, '火遮眼 (2025)', '火遮眼 (2025) WEB-DL 加长版 对应时长02:18:11'),
    row(602335, '火遮眼', '火遮眼 HDR WEB-DL'),
  ];
  const f = fixture(url => {
    if (url.pathname.endsWith('/search')) return replies(rows);
    assert.ok(url.pathname.endsWith('/detail'));
    assert.equal(url.searchParams.get('id'), '602335');
    return replies([{ ...rows[2], filelist: [file(602335, '火遮眼.chs.srt')] }]);
  });
  assert.deepEqual(await f.lookup(MOVIE, { apiKey: KEY }), { status: 'ambiguous' });
});

test('ASSRT does not follow redirects or load files without valid Chinese text', async () => {
  const matched = row(602333, '火遮眼 (2025)', '火遮眼 (2025) WEB-DL');
  for (const reply of [
    { status: 302 },
    { body: SRT, finalUrl: 'https://evil.invalid/caption.srt' },
    { body: SRT.replace('中文字幕', 'English only') },
  ]) {
    const f = fixture(url => url.pathname.endsWith('/search') ? replies([matched])
      : url.pathname.endsWith('/detail') ? replies([{ ...matched, filelist: [file(602333, '火遮眼.2025.chs.srt')] }]) : reply);
    assert.deepEqual(await f.lookup(MOVIE, { apiKey: 'invalid-token' }), { status: 'unconfigured' });
    assert.equal(f.requests.length, 0);
    assert.deepEqual(await f.lookup(MOVIE, { apiKey: KEY }), { status: 'unavailable' });
    assert.equal(f.requests.at(-1).options.followRedirects, false);
  }
});

test('ASSRT keeps API requests within the documented quota and cancels stale lookups', async () => {
  let now = 200000;
  const f = fixture(() => replies([]), () => now);
  for (let index = 0; index < 20; index++) {
    assert.equal((await f.lookup({ title: 'Example ' + index, year: 2025 }, { apiKey: KEY })).status, 'missing');
  }
  const current = { title: 'Another example', year: 2025 };
  assert.equal((await f.lookup(current, { apiKey: KEY })).status, 'unavailable');
  assert.equal(f.requests.length, 20);
  now += 60001;
  assert.equal((await f.lookup(current, { apiKey: KEY, signal: AbortSignal.abort() })).status, 'unavailable');
  assert.equal(f.requests.length, 20);
  assert.equal((await f.lookup(current, { apiKey: KEY })).status, 'missing');
  assert.equal(f.requests.length, 21);
});
