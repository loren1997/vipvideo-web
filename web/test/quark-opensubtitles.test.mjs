import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createOpenSubtitlesLookup } from '../lib/quark-opensubtitles.mjs';

const KEY = 'fixture-opensubtitles-key';
const VIDEO = 'The.Furious.2026.2160p.MA.WEB-DL.DDP5.1.Atmos.H.265.mkv';
const MOVIE = { title: '火遮眼', aliases: ['The Furious'], year: '2025', imdbId: 'tt33311069', tmdbId: 1280738, releaseName: VIDEO };
const STRIP = VIDEO.replace('.mkv', '');
const SUBTITLE = '1\n00:00:01,000 --> 00:00:03,000\n这里是中文字幕。\n';
const LINK = `https://www.opensubtitles.com/download/${'A'.repeat(128)}/subfile/The.Furious.zh-CN.srt`;
const feature = { feature_type: 'Movie', year: 2026, title: 'The Furious', imdb_id: 33311069, tmdb_id: 1280738 };

function row(id, { details = feature, language = 'zh-cn', release = STRIP, filename = release + '.srt', ...attributes } = {}) {
  return { attributes: { language, release, feature_details: details, files: [{ file_id: id, file_name: filename, cd_number: 1 }], ...attributes } };
}

function response(content, statusCode = 200, headers = {}, finalUrl) {
  return Object.assign(Readable.from([typeof content === 'string' ? Buffer.from(content) : Buffer.from(JSON.stringify(content))]), { statusCode, headers, finalUrl });
}

function fixture(t, search, { download = () => response({ link: LINK, remaining: 1 }), file = () => response(SUBTITLE), now } = {}) {
  const calls = [];
  const lookup = createOpenSubtitlesLookup({ now, request: async (value, options) => {
    const url = new URL(value);
    calls.push({ url, options });
    assert.equal(options.followRedirects, false);
    assert.equal(url.searchParams.has('api_key'), false);
    assert.equal(options.headers.cookie, undefined);
    assert.equal(options.headers.authorization, undefined);
    if (url.hostname === 'www.opensubtitles.com') {
      assert.equal(options.headers['api-key'], undefined);
      return file(url, options);
    }
    assert.equal(url.origin, 'https://api.opensubtitles.com');
    assert.equal(options.headers['api-key'], KEY);
    assert.match(options.headers['user-agent'], /^VipVideo v\d/);
    if (url.pathname === '/api/v1/subtitles') return search(url, options);
    assert.equal(url.pathname, '/api/v1/download');
    assert.equal(options.method, 'POST');
    return download(url, options);
  } });
  return { calls, lookup: (info = MOVIE, options = {}) => lookup(info, { apiKey: KEY, ...options }) };
}

test('OpenSubtitles finds the verified film edition by IMDb ID and keeps the API key off the signed file request', async t => {
  const { calls, lookup } = fixture(t, url => {
    const params = url.searchParams;
    assert.equal(params.get('imdb_id'), '33311069');
    assert.equal(params.get('year'), null);
    assert.equal(params.get('query'), null);
    assert.equal(params.get('languages'), 'ze,zh-ca,zh-cn,zh-tw');
    assert.equal(params.get('type'), 'movie');
    assert.equal(params.get('foreign_parts_only'), 'exclude');
    if (params.get('page') === '2') return response({ total_pages: 2, data: [row(23)] });
    return response({ total_pages: 2, data: [row(8, { release: 'The.Furious.2026.2160p.BluRay' }), row(15, { foreign_parts_only: true })] });
  }, { download: (_url, options) => {
    assert.deepEqual(JSON.parse(options.body), { file_id: 23, sub_format: 'srt' });
    return response({ link: LINK, remaining: 1 });
  } });
  const result = { status: 'found', subtitle: { name: 'OpenSubtitles 简体中文.srt', type: 'srt', content: SUBTITLE } };
  assert.deepEqual(await lookup(), result);
  assert.deepEqual(await lookup(), result);
  assert.equal(calls.length, 4);
});

test('OpenSubtitles also supports strict alias and supplied release-year matches without upstream identities', async t => {
  const { calls, lookup } = fixture(t, url => {
    assert.equal(url.searchParams.has('year'), false);
    if (url.searchParams.get('query') === '火遮眼') return response({ data: [row(30, { details: { ...feature, year: 2015 } })] });
    assert.equal(url.searchParams.get('query'), 'the furious');
    return response({ data: [row(31, { language: 'zh-tw' })] });
  }, { download: (_url, options) => {
    assert.deepEqual(JSON.parse(options.body), { file_id: 31, sub_format: 'srt' });
    return response({ link: LINK });
  } });
  assert.equal((await lookup({ title: '火遮眼', aliases: ['The Furious'], year: '2025', years: ['2026'], releaseName: VIDEO })).subtitle.name, 'OpenSubtitles 繁體中文.srt');
  assert.equal(calls.length, 4);
});

test('OpenSubtitles returns verified tied releases and spends one download on the manual choice', async t => {
  const { calls, lookup } = fixture(t, () => response({ data: [
    row(33, { release: `${STRIP}-A` }), row(34, { release: `${STRIP}-B` }),
    row(35, { release: 'The.Furious.2026.2160p.BluRay' }),
  ] }), { download: (_url, options) => {
    assert.deepEqual(JSON.parse(options.body), { file_id: 34, sub_format: 'srt' });
    return response({ link: LINK });
  } });
  const result = await lookup(MOVIE, { includeCandidates: true });
  assert.equal(result.status, 'ambiguous');
  assert.deepEqual(result.candidates.map(choice => choice.label), [`${STRIP}-A`, `${STRIP}-B`]);
  assert.ok(calls.every(({ url }) => url.pathname.endsWith('/subtitles')));
  assert.equal((await result.candidates[1].load({ apiKey: KEY })).subtitle.content, SUBTITLE);
  assert.equal(calls.at(-1).options.headers['api-key'], undefined);
});

test('OpenSubtitles verifies parent identity, both episode coordinates and conflicting release names before download', async t => {
  const show = { series: true, title: '剧集', season: 1, episode: 5, tmdbId: 693, releaseName: 'Show.S01E05.WEB-DL.mkv' };
  const details = { feature_type: 'Episode', tmdb_id: 38366, parent_tmdb_id: 693, season_number: 1, episode_number: 5 };
  const { calls, lookup } = fixture(t, url => {
    assert.equal(url.searchParams.get('parent_tmdb_id'), '693');
    assert.equal(url.searchParams.has('tmdb_id'), false);
    assert.equal(url.searchParams.get('season_number'), '1');
    assert.equal(url.searchParams.get('episode_number'), '5');
    return response({ data: [row(40, { details: { ...details, parent_tmdb_id: 92 }, release: 'Show.S01E05.WEB-DL' }),
      row(41, { details: { ...details, episode_number: 4 }, release: 'Show.S01E05.WEB-DL' }),
      row(42, { details, release: 'Show.S01E06.WEB-DL' }), row(43, { details, release: 'Show.S01E05.WEB-DL' })] });
  }, { download: (_url, options) => {
    assert.equal(JSON.parse(options.body).file_id, 43);
    return response({ link: LINK });
  } });
  assert.equal((await lookup({ ...show, episode: 6 })).status, 'ambiguous');
  assert.equal((await lookup({ ...show, tmdbId: undefined })).status, 'ambiguous');
  assert.equal(calls.length, 0);
  assert.equal((await lookup(show)).status, 'found');
  assert.equal(calls.length, 3);
});

test('OpenSubtitles auto mode spends a single download on a verified tie and excludes an older film', async t => {
  const { calls, lookup } = fixture(t, () => response({ data: [
    row(40, { filename: 'The.Furious.1984.srt' }), row(41), row(42),
  ] }));
  const result = await lookup(MOVIE, { preferCompatible: true, includeCandidates: true });
  assert.equal(result.status, 'found');
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].language, 'zh-Hans');
  const cached = await lookup(MOVIE, { preferCompatible: true, includeCandidates: true });
  assert.equal(cached.subtitle.content, SUBTITLE);
  assert.equal(typeof cached.candidates[0].load, 'function');
  assert.equal(calls.filter(({ options }) => options.method === 'POST').length, 1);
  assert.doesNotMatch(JSON.stringify(result), /fixture-opensubtitles-key|https:/);
});

test('OpenSubtitles does not spend the download quota on tied results or a title with conflicting provider IDs', async t => {
  const { calls, lookup } = fixture(t, () => response({ data: [row(44), row(45), row(46, { details: { ...feature, tmdb_id: 99 } })] }));
  assert.deepEqual(await lookup(), { status: 'ambiguous' });
  assert.ok(calls.length >= 1 && calls.every(({ url }) => url.pathname === '/api/v1/subtitles'));
});

test('OpenSubtitles rejects unexpected download locations, redirects, and invalid subtitle documents', async t => {
  for (const link of [LINK.replace('www.opensubtitles.com', 'www.opensubtitles.com.evil.test'), LINK.replace('/subfile/', '/subfile/%2f'), LINK + '?key=extra']) {
    const { calls, lookup } = fixture(t, () => response({ data: [row(47)] }), { download: () => response({ link }) });
    assert.deepEqual(await lookup(), { status: 'unavailable' });
    assert.equal(calls.length, 2);
  }
  const { calls, lookup } = fixture(t, () => response({ data: [row(47)] }), { file: () => response('字幕文字，没有时间码') });
  assert.deepEqual(await lookup(), { status: 'unavailable' });
  assert.equal(calls.length, 3);
  const redirect = fixture(t, () => response('', 302, { location: LINK }));
  assert.deepEqual(await redirect.lookup(), { status: 'unavailable' });
  assert.equal(redirect.calls.length, 1);
});

test('OpenSubtitles honors Retry-After, remaining download quota, cancellation and key configuration', async t => {
  let clock = Date.UTC(2026, 11, 1), retry = true;
  const { calls, lookup } = fixture(t, () => retry ? response({}, 429, { 'retry-after': '120' }) : response({ data: [row(51)] }),
    { now: () => clock, download: () => response({ link: LINK, remaining: 0, reset_time_utc: new Date(clock + 3600000).toISOString() }) });
  assert.deepEqual(await lookup({}, { apiKey: '' }), { status: 'unconfigured' });
  assert.deepEqual(await lookup(MOVIE, { signal: AbortSignal.abort() }), { status: 'unavailable' });
  assert.equal(calls.length, 0);
  assert.equal((await lookup()).status, 'unavailable');
  retry = false;
  assert.equal((await lookup()).status, 'unavailable');
  assert.equal(calls.length, 1);
  clock += 120000;
  assert.equal((await lookup()).status, 'found');
  assert.equal((await lookup()).status, 'found');
  assert.equal((await lookup({ ...MOVIE, releaseName: 'The.Furious.2026.WEB-DL.mkv' })).status, 'unavailable');
  assert.equal(calls.length, 4);
});
