import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createPublicSubtitleLookup } from '../lib/quark-public-subtitles.mjs';

const movie = { name: 'Resident Evil', type: 'movie', releaseInfo: '2026', id: 'tt35538033' };
const info = { catalogTitle: movie.name, year: '2026', series: false, releaseName: 'private.2026.2160p.WEB-DL.mkv' };
const imdb = { ...info, imdbId: movie.id };
const body = '1\n00:02:11,200 --> 00:02:14,300\n中文字幕\n';
const track = (id, release, lang = 'zho') => ({
  id, lang, movieReleaseName: release, subtitleFileName: release + '.srt',
  url: 'https://subs5.strem.io/en/download/short-token/key/file/' + id,
});
const sub = track(1, 'Resident.Evil.2026.2160p.WEB-DL.chs');
const response = (data, statusCode = 200, headers = {}) => Object.assign(
  Readable.from([Buffer.from(typeof data === 'string' ? data : JSON.stringify(data))]), { statusCode, headers });

test('public movie backup resolves an exact title and year without sending release names, then loads a different version', async () => {
  const urls = [], options = [];
  const other = track(2, 'Resident.Evil.2026.1080p.WEB-DL.cht', 'zht');
  const lookup = createPublicSubtitleLookup({ request: async (url, settings) => {
    urls.push(url); options.push(Object.keys(settings));
    if (url.includes('cinemeta')) return response({ metas: [{ ...movie, releaseInfo: '2002', id: 'tt0120804' }, movie] });
    if (url.includes('opensubtitles')) return response({ subtitles: [
      other, sub, sub, track(3, 'Resident.Evil.2002.WEB-DL'), track(4, 'Resident.Evil.2026.BluRay'),
      track(5, 'Resident.Evil.2026.forced'), track(6, 'Resident.Evil.2026.S01E02'),
      track(7, 'Resident.Evil.2026.WEB-DL', 'eng'), { ...sub, id: 8, url: sub.url + '?token=bad' },
      { ...sub, id: 9, url: 'https://private.example/file/9' },
    ] });
    return response(url === sub.url ? body : body.replace('中文', '繁體'));
  } });
  const result = await lookup(info, { includeCandidates: true, apiKey: 'unused' });
  assert.equal(result.status, 'found');
  assert.equal(result.subtitle.content, body);
  assert.deepEqual(urls, ['https://v3-cinemeta.strem.io/catalog/movie/top/search=Resident%20Evil.json',
    'https://opensubtitles-v3.strem.io/subtitles/movie/tt35538033.json', sub.url]);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].language, 'zh-Hant');
  assert.doesNotMatch(JSON.stringify(result), /https:|short-token|private/);
  assert.deepEqual(await lookup(info), { status: 'found', subtitle: result.subtitle });
  assert.equal(urls.length, 3);
  const chosen = await result.candidates[0].load();
  assert.match(chosen.subtitle.content, /繁體/);
  assert.equal(urls.at(-1), other.url);
  for (const keys of options) assert.deepEqual(keys.sort(), ['signal', 'timeout']);
});

test('movie identity must be unique and verified before any index or download', async () => {
  let calls = 0;
  const lookup = createPublicSubtitleLookup({ request: async () => {
    calls++;
    return response({ metas: [movie, { ...movie, id: 'tt9999999' }] });
  } });
  for (const query of [{ ...info, year: '' }, { ...info, catalogTitle: 'https://bad.example' }, { ...imdb, series: true }]) {
    assert.notEqual((await lookup(query)).status, 'found');
  }
  assert.equal(calls, 0);
  for (const query of [info, { ...info, year: '2025' }, { ...info, catalogTitle: 'Resident Evil II' }]) {
    assert.equal((await lookup(query)).status, 'missing');
  }
  assert.equal(calls, 3);
});

test('direct IMDb lookup skips title search, rejects invalid text and respects cancellation and per-host rate limits', async () => {
  let calls = 0, time = 0;
  const lookup = createPublicSubtitleLookup({ now: () => time, request: async url => {
    calls++;
    if (calls === 1) return response('', 429, { 'retry-after': '120' });
    if (url.includes('opensubtitles')) return response({ subtitles: [sub] });
    return response(body.replace('中文字幕', 'English only'));
  } });
  assert.equal((await lookup(imdb)).status, 'unavailable');
  time = 119000;
  assert.equal((await lookup(imdb)).status, 'unavailable');
  assert.equal(calls, 1);
  time = 121000;
  assert.equal((await lookup(imdb, { signal: AbortSignal.abort() })).status, 'unavailable');
  assert.equal(calls, 1);
  assert.equal((await lookup(imdb)).status, 'unavailable');
  assert.equal(calls, 3);
});

test('a number in the movie title is not the release year and an unavailable download keeps the choices', async () => {
  const lookup = createPublicSubtitleLookup({ request: async url => {
    if (url.includes('cinemeta')) return response({ metas: [{ ...movie, name: 'Blade Runner 2049', releaseInfo: '2017' }] });
    if (url.includes('opensubtitles')) return response({ subtitles: [track(1, 'Blade.Runner.2049.2017.WEB-DL')] });
    return response('', 503);
  } });
  const result = await lookup({ ...info, catalogTitle: 'Blade Runner 2049', year: '2018', years: ['2017'] }, { includeCandidates: true });
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.candidates.length, 1);
});

test('tied matches keep user choice and never auto-download', async () => {
  const urls = [];
  const lookup = createPublicSubtitleLookup({ request: async url => {
    urls.push(url);
    return response({ subtitles: [sub, track(2, 'Resident.Evil.2026.2160p.WEB-DL.other.chs')] });
  } });
  const result = await lookup(imdb, { includeCandidates: true });
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.candidates.length, 2);
  assert.equal(urls.length, 1);
});

test('public series can resolve a catalogue alias and only loads the exact season and episode', async () => {
  const urls = [];
  const show = { series: true, year: '2008', catalogTitle: '绝命毒师', catalogAliases: ['Breaking Bad'],
    title: 'private-title', aliases: ['private-alias'], releaseName: 'private-file.S01E01.BluRay.mkv', season: 1, episode: 1 };
  const one = { ...track(4, 'Breaking.Bad.S01E01.BluRay.chs&eng'), season: 1, episode: 1 };
  const lookup = createPublicSubtitleLookup({ request: async url => {
    urls.push(url);
    if (url.includes('cinemeta')) return response({ metas: [
      { type: 'series', id: 'tt0903747', name: 'Breaking Bad', releaseInfo: '2008–2013' },
      { type: 'series', id: 'tt0987654', name: 'Breaking Bad', releaseInfo: '2013' },
      { type: 'movie', id: 'tt0987654', name: 'Breaking Bad', releaseInfo: '2008' },
    ] });
    if (url.includes('opensubtitles')) return response({ subtitles: [
      ...Array(420).fill(track(1, 'English track', 'eng')),
      { ...one, id: 2, episode: 2 }, { ...one, id: 3, season: 2 }, one,
      { ...one, id: 5, subtitleFileName: 'Breaking.Bad.S01E02.chs.srt' },
      { ...one, id: 6, subtitleFileName: 'EP02.srt' }, { ...one, id: 7, episode: null },
    ] });
    return response(body);
  } });
  assert.equal((await lookup({ ...show, episode: 2 })).status, 'ambiguous');
  assert.equal(urls.length, 0);
  const result = await lookup(show, { includeCandidates: true, preferCompatible: true });
  assert.equal(result.status, 'found');
  assert.equal(result.candidates, undefined);
  assert.deepEqual(urls.slice(1), ['https://v3-cinemeta.strem.io/catalog/series/top/search=Breaking%20Bad.json',
    'https://opensubtitles-v3.strem.io/subtitles/series/tt0903747:1:1.json', one.url]);
  assert.doesNotMatch(JSON.stringify(urls), /private/);
  assert.equal((await lookup({ ...show, episode: 2, releaseName: 'private-file.BluRay.mkv' }, { preferCompatible: true })).status, 'missing');
});

test('public matching can retry Chinese punctuation and decode an explicitly Big5 subtitle', async () => {
  const urls = [];
  const lookup = createPublicSubtitleLookup({ request: async url => {
    urls.push(url);
    if (url.includes('cinemeta')) return response({ metas: urls.length === 1 ? [] : [{ ...movie, name: '我，许可' }] });
    if (url.includes('opensubtitles')) return response({ subtitles: [{ ...track(2, '我许可.2026.cht', 'zht'), SubEncoding: 'Big5' }] });
    return Object.assign(Readable.from([Buffer.from(body.split('中文字幕')[0]), Buffer.from([0xa4, 0xa4, 0xa4, 0xe5])]), { statusCode: 200 });
  } });
  const result = await lookup({ ...info, catalogTitle: '我，许可' });
  assert.equal(result.status, 'found');
  assert.match(result.subtitle.content, /中文/);
  assert.match(decodeURIComponent(urls[1]), /search=我许可\.json$/);
});

test('auto mode retries a second compatible subtitle, keeps alternatives and never guesses a source', async () => {
  const urls = [];
  const second = track(2, 'Resident.Evil.2026.2160p.WEB-DL.other.chs');
  const lookup = createPublicSubtitleLookup({ request: async url => {
    urls.push(url);
    if (url.includes('opensubtitles')) return response({ subtitles: [sub, second, track(3, 'Resident.Evil.2002.2160p.WEB-DL.chs')] });
    return url === sub.url ? response('<html>bad</html>') : response(body);
  } });
  const opts = { preferCompatible: true, includeCandidates: true };
  const result = await lookup(imdb, opts);
  assert.equal(result.subtitle.content, body);
  assert.equal(result.candidates.length, 1);
  assert.deepEqual(urls.slice(1), [sub.url, second.url]);
  assert.equal((await lookup(imdb)).status, 'ambiguous');
  assert.equal((await lookup({ ...imdb, releaseName: 'private.mkv' }, opts)).status, 'ambiguous');
  assert.equal(urls.length, 5);
});
