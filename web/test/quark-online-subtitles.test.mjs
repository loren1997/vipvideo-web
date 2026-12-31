import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createOnlineSubtitleLookup, decodeSubtitle } from '../lib/quark-online-subtitles.mjs';

const KEY = 'test-subdl-key';

test('Chinese must occur in timed dialogue, including in a bilingual cue, not just headers or credits', () => {
  const cue = line => '1\n00:00:01,000 --> 00:00:03,000\n' + line + '\n\n';
  for (const value of ['这是简体', '這是繁體', 'Hello\n你好', 'これは日本語です\n这是中文翻译']) {
    assert.equal(decodeSubtitle(Buffer.from(cue(value)), 'srt'), cue(value));
  }
  for (const text of ['中文片名\n' + cue('English only'), cue('今日は良い天気ですね'), cue('漢字입니다'),
    cue('字幕组') + cue('Hello.').repeat(10), cue('<i title="中文">Hello</i>')]) {
    assert.throws(() => decodeSubtitle(Buffer.from(text), 'srt'));
  }
  const ass = '[Events]\nFormat: Layer, Start, End, Style, Text\nDialogue: 0,0:00:01.00,0:00:02.00,中文,';
  assert.throws(() => decodeSubtitle(Buffer.from(ass + 'English only'), 'ass'));
  assert.ok(decodeSubtitle(Buffer.from(ass + 'Hello\\N你好'), 'ass'));
});
const START = Date.UTC(2026, 11, 4);
const SRT = '1\n00:00:01,000 --> 00:00:03,000\n中文字幕\n';
const TITLE = { name: 'Dune', original_name: 'Dune', type: 'movie', tmdb_id: 438631, imdb_id: 'tt1160419', year: 2021 };
const file = (name, extra = {}) => ({ name, format: 'srt', language: 'ZH-HANS', size: 1024, file_n_id: 'file1',
  url: '/subtitle/upload1/file1', ...extra });
const pack = (files, extra = {}) => ({ n_id: 'upload1', unpack_files: files, ...extra });

function response(url, body, statusCode = 200, headers = {}) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return Object.assign(Readable.from([data]), { statusCode, headers, finalUrl: url.href });
}

function fixture(handler) {
  const requests = [];
  let at = START;
  const lookup = createOnlineSubtitleLookup({ now: () => at, async request(address, options) {
    const url = new URL(address);
    requests.push({ url, options });
    return handler(url, options);
  } });
  return { lookup, requests, advance(ms) { at += ms; } };
}

test('online lookup uses the exact TMDB ID, favors matching release, and downloads one Han subtitle without the key', async () => {
  const f = fixture(url => url.hostname === 'api.subdl.com' ? response(url, { results: [TITLE], subtitles: [
    pack([file('Dune.2021.Directors.Cut.BluRay.srt')]),
    pack([file('Dune.2021.WEB-DL.zh-hans.srt', { url: '/subtitle/upload1/web1', file_n_id: 'web1' })]),
  ] }) : response(url, Buffer.concat([Buffer.from('1\n00:00:01,000 --> 00:00:03,000\n'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from('\n')])));
  const info = { title: '沙丘', aliases: ['Dune'], year: '2021', tmdbId: 438631, releaseName: 'Dune.2021.WEB-DL.mkv' };
  const result = await f.lookup(info, { apiKey: KEY });
  assert.deepEqual(result, { status: 'found', subtitle: { name: 'SubDL 简体中文.srt', type: 'srt', content: '1\n00:00:01,000 --> 00:00:03,000\n中文\n' } });
  const [search, download] = f.requests;
  assert.equal(search.url.href, 'https://api.subdl.com/api/v2/subtitles/search?tmdb_id=438631&type=movie&languages=zh-hans%2Czh-hant');
  assert.equal(search.options.headers.authorization, 'Bearer ' + KEY);
  assert.equal(download.url.href, 'https://dl.subdl.com/subtitle/upload1/web1');
  assert.equal(download.options.headers.authorization, undefined);
  assert.equal(f.requests.every(row => row.options.followRedirects === false), true);
  assert.deepEqual(await f.lookup(info, { apiKey: KEY }), result);
  assert.equal(f.requests.length, 2);
});

test('episode metadata and strict filename proof select the one requested file inside a season pack', async () => {
  const show = { name: 'Alien', type: 'tv', imdb_id: 'tt1000000', year: 2026 };
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n繁體字幕\n';
  const f = fixture(url => url.hostname === 'api.subdl.com' ? response(url, { results: [show], subtitles: [pack([
    file('Alien.S02E05.srt', { season: 2, episode: 5 }),
    file('Alien.S02E04-E05.srt', { season: 2, episode: 4 }),
    file('Alien.S02E04.vtt', { url: '/subtitle/upload1/episode4', file_n_id: 'episode4', format: 'vtt', language: 'zh-hant' }),
  ], { season: 2, full_season: true })] }) : response(url, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(vtt, 'utf16le')])));
  const result = await f.lookup({ title: 'Alien', series: true, imdbId: show.imdb_id, releaseName: 'Alien.S02E04.mkv' }, { apiKey: KEY });
  assert.deepEqual(result, { status: 'found', subtitle: { name: 'SubDL 繁體中文.vtt', type: 'vtt', content: vtt } });
  assert.equal(f.requests[0].url.searchParams.get('season'), '2');
  assert.equal(f.requests[0].url.searchParams.get('episode'), '4');
  assert.equal(f.requests[1].url.pathname, '/subtitle/upload1/episode4');
});

test('SubDL auto mode can pick a matching EP-only entry with verified pack season, retaining another version', async () => {
  const show = { name: 'Example', type: 'tv', imdb_id: 'tt1000000', year: 2026 };
  const named = (label, id) => file(label, { file_n_id: id, url: '/subtitle/upload1/' + id });
  const f = fixture(url => url.hostname === 'api.subdl.com' ? response(url, { results: [show], subtitles: [pack([
    named('第05集.chs.srt', 'wrong'), named('S01E04.srt', 'wrongseason'), named('EP04-05.chs.srt', 'range'),
    named('EP04.chs.srt', 'one'), named('第04集.chs.srt', 'two'),
  ], { season: 2, full_season: true, release_name: 'Example.S02.WEB-DL' })] }) : response(url, SRT));
  const result = await f.lookup({ title: show.name, series: true, imdbId: show.imdb_id, releaseName: 'Example.S02E04.WEB-DL.mkv' },
    { apiKey: KEY, includeCandidates: true, preferCompatible: true });
  assert.equal(result.status, 'found');
  assert.equal(f.requests.at(-1).url.pathname, '/subtitle/upload1/one');
  assert.equal(result.candidates.length, 1);
  assert.equal((await result.candidates[0].load()).status, 'found');
  assert.equal(f.requests.at(-1).url.pathname, '/subtitle/upload1/two');
});

test('SubDL auto mode retries the next verified file when a specific download expired', async () => {
  const f = fixture(url => url.hostname === 'api.subdl.com' ? response(url, { results: [TITLE], subtitles: [pack([
    file('Dune.2021.WEB-DL.A.srt'),
    file('Dune.2021.WEB-DL.B.srt', { file_n_id: 'file2', url: '/subtitle/upload1/file2' }),
  ])] }) : response(url, SRT, url.pathname.endsWith('/file1') ? 404 : 200));
  const result = await f.lookup({ title: 'Dune', year: 2021, releaseName: 'Dune.2021.WEB-DL.mkv' },
    { apiKey: KEY, preferCompatible: true });
  assert.equal(result.status, 'found');
  assert.equal(f.requests.at(-1).url.pathname, '/subtitle/upload1/file2');
});

test('an empty TMDB subtitle result falls back to IMDb across release years and keeps the matching WEB edition', async () => {
  const movie = { type: 'movie', name: 'The Furious', original_name: '火遮眼', year: 2025, tmdb_id: 1280738, imdb_id: 'tt33311069' };
  const f = fixture(url => {
    if (url.hostname === 'dl.subdl.com') return response(url, SRT);
    assert.equal(url.searchParams.get('film_name'), null);
    return response(url, { results: [movie], subtitles: url.searchParams.has('imdb_id') ? [pack([
      file('The.Furious.2025.AMZN.WEB-DL.srt', { url: '/subtitle/upload1/amazon', file_n_id: 'amazon' }),
      file('The.Furious.2026.iTunes.WEB-DL.srt', { url: '/subtitle/upload1/apple', file_n_id: 'apple' }),
    ])] : [] });
  });
  const result = await f.lookup({ title: '火遮眼', aliases: ['The Furious'], year: '2026',
    tmdbId: 1280738, imdbId: 'tt33311069', releaseName: '2026.2160p.MA.WEB-DL.H265.mkv' }, { apiKey: KEY });
  assert.equal(result.status, 'found');
  assert.equal(f.requests.length, 3);
  assert.equal(f.requests.at(-1).url.pathname, '/subtitle/upload1/apple');
});

test('title fallback requires a matching type, normalized title or alias, and proven year', async () => {
  const f = fixture(url => url.hostname === 'api.subdl.com' ? response(url, { results: [TITLE], subtitles: [pack([file('Dune.srt')])] }) : response(url, SRT));
  assert.deepEqual(await f.lookup({ title: '沙丘', aliases: ['Dune'] }, { apiKey: KEY }), { status: 'ambiguous' });
  assert.deepEqual(await f.lookup({ title: '沙丘', aliases: ['Dune'], year: '1984' }, { apiKey: KEY }), { status: 'ambiguous' });
  assert.equal(f.requests.every(row => row.url.hostname === 'api.subdl.com'), true);
  const result = await f.lookup({ title: '沙丘', aliases: ['Dune'], year: '2021' }, { apiKey: KEY });
  assert.equal(result.status, 'found');
  assert.equal(f.requests.at(-1).url.hostname, 'dl.subdl.com');
});

test('catalogue release years participate in movie matching and the lookup cache without guessing adjacent years', async () => {
  const f = fixture(url => url.hostname === 'api.subdl.com'
    ? response(url, { results: [{ name: 'The Furious', original_name: '火遮眼', type: 'movie', year: 2025 }], subtitles: [pack([file('The.Furious.2025.srt')])] })
    : response(url, SRT));
  const movie = { title: '火遮眼', year: '2026', releaseName: 'The.Furious.2026.WEB-DL.mkv' };
  assert.equal((await f.lookup(movie, { apiKey: KEY })).status, 'ambiguous');
  assert.equal((await f.lookup({ ...movie, years: ['2026', '2025'] }, { apiKey: KEY })).status, 'found');
  assert.equal((await f.lookup(movie, { apiKey: KEY })).status, 'ambiguous');
  assert.equal(f.requests.filter(row => row.url.hostname === 'dl.subdl.com').length, 1);
});

test('an incompatible localized pack still allows a strict original-title lookup of a remake', async () => {
  const movie = { name: 'Resident Evil', original_name: '生化危机: 爆发夜', type: 'movie', year: 2026 };
  const f = fixture(url => {
    if (url.hostname === 'dl.subdl.com') return response(url, SRT);
    const english = url.searchParams.get('film_name') === 'Resident Evil';
    return response(url, { results: [movie], subtitles: [pack(english ? [
      file('Resident.Evil.2002.1080p.WEB-DL.srt'),
      file('Resident.Evil.2026.1080p.WEB-DL.srt', { url: '/subtitle/upload1/remake', file_n_id: 'remake' }),
    ] : [file('Resident.Evil.2026.BluRay.srt')])] });
  });
  const info = { title: '生化危机：爆发夜', aliases: ['Resident Evil'], year: '2026', releaseName: 'Resident.Evil.2026.2160p.WEB-DL.PrivateGroup.mkv' };
  assert.equal((await f.lookup(info, { apiKey: KEY, includeCandidates: true })).status, 'found');
  assert.deepEqual(f.requests.map(row => row.url.searchParams.get('film_name')), [info.title, 'Resident Evil', null]);
  assert.equal(f.requests[2].url.pathname, '/subtitle/upload1/remake');
  assert.ok(f.requests.every(row => !row.url.href.includes('PrivateGroup')));
});

test('movie file-year evidence rejects a conflicting title year, not a resolution or a numeric film title', async () => {
  const f = fixture(url => url.hostname === 'api.subdl.com'
    ? response(url, { results: [{ name: '1917', type: 'movie', year: 2019 }], subtitles: [pack([
      file('1917 (2002).srt'),
      file('1917.1920x1080.srt', { url: '/subtitle/upload1/hd', file_n_id: 'hd' }),
    ])] }) : response(url, SRT));
  const result = await f.lookup({ title: '1917', year: '2019' }, { apiKey: KEY });
  assert.equal(result.status, 'found');
  assert.equal(f.requests.at(-1).url.pathname, '/subtitle/upload1/hd');
});

test('a single proven title and year later in the results triggers one exact re-query', async () => {
  const f = fixture(url => {
    if (url.hostname === 'dl.subdl.com') return response(url, SRT);
    if (url.searchParams.get('tmdb_id') === '438631') return response(url, { results: [TITLE],
      subtitles: [pack([file('Dune.2021.srt', { url: '/subtitle/upload1/right', file_n_id: 'right' })])] });
    return response(url, { results: [{ ...TITLE, year: 1984, tmdb_id: 841, imdb_id: 'tt0087182' }, TITLE],
      subtitles: [pack([file('Dune.1984.srt', { url: '/subtitle/upload1/wrong', file_n_id: 'wrong' })])] });
  });
  const result = await f.lookup({ title: '沙丘', aliases: ['Dune'], year: '2021' }, { apiKey: KEY });
  assert.equal(result.status, 'found');
  assert.equal(f.requests.length, 3);
  assert.equal(f.requests[0].url.searchParams.get('film_name'), '沙丘');
  assert.equal(f.requests[1].url.searchParams.get('tmdb_id'), '438631');
  assert.equal(f.requests[2].url.pathname, '/subtitle/upload1/right');
});

test('equally plausible subtitles and conflicting source or cuts are not downloaded', async () => {
  const f = fixture(url => response(url, { results: [TITLE], subtitles: [
    pack([file('Group1.srt'), file('Group2.srt', { file_n_id: 'file2', url: '/subtitle/upload1/file2' })]),
    pack([file('Dune.2021.Extended.Cut.BluRay.srt')]),
  ] }));
  const result = await f.lookup({ title: 'Dune', tmdbId: 438631, releaseName: 'Dune.2021.Theatrical.Cut.WEB-DL.mkv' }, { apiKey: KEY });
  assert.deepEqual(result, { status: 'ambiguous' });
  assert.equal(f.requests.length, 1);
});

test('SubDL exposes approved tied releases and downloads only the choice on request', async () => {
  const f = fixture(url => url.hostname === 'api.subdl.com' ? response(url, { results: [TITLE], subtitles: [pack([
    file('Dune.WEB-DL.GroupA.srt'), file('Dune.WEB-DL.GroupB.srt', { file_n_id: 'file2', url: '/subtitle/upload1/file2' }),
    file('Dune.BluRay.srt', { file_n_id: 'file3', url: '/subtitle/upload1/file3' }),
  ])] }) : response(url, SRT));
  const result = await f.lookup({ title: 'Dune', tmdbId: 438631, releaseName: 'Dune.WEB-DL.mkv' }, { apiKey: KEY, includeCandidates: true });
  assert.equal(result.status, 'ambiguous');
  assert.deepEqual(result.candidates.map(choice => choice.label), ['Dune.WEB-DL.GroupA.srt', 'Dune.WEB-DL.GroupB.srt']);
  assert.equal(f.requests.length, 1);
  assert.equal((await result.candidates[1].load()).subtitle.content, SRT);
  assert.equal(f.requests.at(-1).url.pathname, '/subtitle/upload1/file2');
  assert.equal(f.requests.at(-1).options.headers.authorization, undefined);
});

test('unknown and manipulated raw download targets cannot leave the provider search origin', async () => {
  const f = fixture(url => response(url, { results: [TITLE], subtitles: [pack([
    file('Dune.srt', { url: 'https://dl.subdl.com.evil.invalid/subtitle/upload1/file1' }),
    file('Dune.srt', { url: 'https://dl.subdl.com/subtitle/upload1/file1?api_key=do-not-leak' }),
    file('Dune.srt', { url: '/subtitle/upload1/../upload1/file1' }),
    file('Dune.srt', { url: '/subtitle/upload1/file2' }),
    file('Dune.srt', { url: '/subtitle/upload1.zip' }),
  ])] }));
  assert.deepEqual(await f.lookup({ title: 'Dune', tmdbId: 438631 }, { apiKey: KEY }), { status: 'ambiguous' });
  assert.equal(f.requests.length, 1);
});

test('a subtitle mislabeled Chinese or a redirected download fails without exposing provider details', async () => {
  for (const redirect of [false, true]) {
    const f = fixture(url => {
      if (url.hostname === 'api.subdl.com') return response(url, { results: [TITLE], subtitles: [pack([file('Dune.srt')])] });
      const reply = response(url, '1\n00:00:01,000 --> 00:00:03,000\nEnglish dialogue\n');
      if (redirect) reply.finalUrl = 'https://unexpected.invalid/' + KEY;
      return reply;
    });
    assert.deepEqual(await f.lookup({ title: 'Dune', tmdbId: 438631 }, { apiKey: KEY }), { status: 'unavailable' });
    assert.equal(f.requests.length, 2);
  }
});

test('the provider quota pause prevents other requests until Retry-After expires', async () => {
  const f = fixture(url => response(url, {}, 429, { 'retry-after': '120' }));
  const info = { title: 'Dune', tmdbId: 438631 };
  assert.deepEqual(await f.lookup(info), { status: 'unconfigured' });
  assert.deepEqual(await f.lookup(info, { apiKey: KEY }), { status: 'unavailable' });
  f.advance(119000);
  assert.deepEqual(await f.lookup(info, { apiKey: KEY }), { status: 'unavailable' });
  assert.equal(f.requests.length, 1);
  f.advance(1000);
  assert.deepEqual(await f.lookup(info, { apiKey: KEY }), { status: 'unavailable' });
  assert.equal(f.requests.length, 2);
});
