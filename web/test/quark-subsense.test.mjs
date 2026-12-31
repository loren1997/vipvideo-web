import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createSubSenseLookup } from '../lib/quark-subsense.mjs';

const host = 'http://subsense:3100';
const index = host + '/' + encodeURIComponent('{"languages":["zh"],"maxSubtitles":25}') + '/subtitles/';
const movie = { title: '生化危机：爆发夜', aliases: ['Resident Evil'], year: '2026', imdbId: 'tt35538033',
  series: false, releaseName: 'private.2026.WEB-DL.mkv' };
const series = { title: 'Example', imdbId: 'tt1234567', series: true, season: 2, episode: 5, releaseName: 'private.S02E05.mkv' };
const vtt = 'WEBVTT\n\n00:01:13.100 --> 00:01:14.400\n中文字幕\n';
const response = (data, statusCode = 200, headers = {}) => Object.assign(
  Readable.from([Buffer.from(typeof data === 'string' ? data : JSON.stringify(data))]), { statusCode, headers });
const movieRow = { id: 'subsense-srt-ytssubs-chi-0', source: 'yts-subs', label: 'YIFY · [SRT] · Resident Evil',
  lang: 'chi', releaseName: 'Resident.Evil.2026.WEB-DL.chs', url: host + '/api/yify/proxy/resident-evil-chinese-2026-123' };
const os = { source: 'opensubtitles', lang: 'chi', fileName: 'Resident.Evil.2026.WEB-DL.cht.srt',
  url: 'https://dl.opensubtitles.org/en/download/src-api/vrf-abc/file/12345.srt' };
const tv = { source: 'tvsubtitles', lang: 'chi', releaseName: 'S2E05',
  url: host + '/api/tvsubtitles/proxy/314?lang=zh&episodeUrl=' + encodeURIComponent('http://www.tvsubtitles.net/episode-314-zh.html') };
const anime = (path, id = 13) => ({ source: 'animetosho-xyz', lang: 'chi', releaseName: 'Example.S02E05',
  url: host + '/api/animetosho-xyz/proxy/' + Buffer.from(JSON.stringify({ i: id, p: path })).toString('base64url') + '?fmt=vtt' });

test('SubSense sends only IMDb and Chinese language settings, then serves Chinese through the local proxy', async () => {
  const calls = [];
  const lookup = createSubSenseLookup({ request: async (url, options) => {
    calls.push({ url, options });
    return url.startsWith(index) ? response({ subtitles: [os, movieRow, movieRow] }) : response(vtt);
  } });
  const found = await lookup(movie, { includeCandidates: true, apiKey: 'unused' });
  assert.equal(found.status, 'found');
  assert.equal(found.subtitle.type, 'vtt');
  assert.equal(found.subtitle.content, vtt);
  assert.equal(found.candidates.length, 1);
  assert.equal(found.candidates[0].language, 'zh-Hant');
  assert.equal((await found.candidates[0].load()).status, 'found');
  assert.deepEqual(calls.map(call => call.url), [index + 'movie/tt35538033.json', movieRow.url, host + '/api/subtitle/vtt/' + os.url]);
  assert.ok(calls.every(({ options }) => options.followRedirects === false && options.timeout > 0 && options.signal instanceof AbortSignal));
  assert.doesNotMatch(JSON.stringify(calls), /private|unused|cookie|authorization/i);
  assert.doesNotMatch(JSON.stringify(found), /http|vrf-|private/);
});

test('SubSense series require a unique season and episode and keep tied tracks for manual selection', async () => {
  const track = anime('storage/99/17.xz'), urls = [];
  const lookup = createSubSenseLookup({ request: async url => {
    urls.push(url);
    return url.startsWith(index) ? response({ subtitles: [tv, track, { ...tv, releaseName: 'S02E06' }] }) : response(vtt);
  } });
  for (const info of [{ ...series, episode: 0 }, { ...series, season: 1 }, { ...series, episode: 6 }, { ...series, season: undefined },
    { ...series, imdbId: 'tt1234567:1:2' }, { ...series, imdbId: undefined }, { ...movie, releaseName: 'Example.S01E02.mkv' }]) {
    assert.notEqual((await lookup(info)).status, 'found');
  }
  assert.deepEqual(urls, []);
  const result = await lookup(series, { includeCandidates: true, preferCompatible: true });
  assert.equal(result.status, 'ambiguous');
  assert.deepEqual(urls, [index + 'series/tt1234567:2:5.json']);
  assert.equal(result.candidates.length, 2);
  for (const candidate of result.candidates) assert.equal((await candidate.load()).subtitle.content, vtt);
  assert.deepEqual(urls.slice(1), [tv.url, track.url]);
});

test('SubSense rejects foreign origins, redirects in nested targets, mixed identities and incompatible releases', async () => {
  const rows = [
    ...['https://example.org/data', host + '.other/api/yify/proxy/sample', host + '/api/yify/proxy/../test',
      host + '/api/yify/proxy/good?test=1', host + '/api/subtitle/vtt/http://127.0.0.1/',
      host + '/api/yify/proxy/%2e%2e', os.url].map(url => ({ ...movieRow, url })),
    { ...os, url: os.url.replace('.org/', '.org@other.test/') }, { ...os, url: os.url + '?next=http://example.test' },
    { ...movieRow, source: 'unsupported' }, { ...movieRow, lang: 'eng' }, { ...movieRow, label: 'Movie · FORCED' },
    { ...movieRow, releaseName: 'Resident.Evil.2002.WEB-DL' }, { ...movieRow, releaseName: 'Resident.Evil.2026.BluRay' },
    { ...movieRow, imdbId: 'tt1111111' }, { ...movieRow, releaseName: 'Resident.Evil.S01E02' },
    { ...tv, url: tv.url.replace('www.tvsubtitles.net', 'example.org') },
    { ...tv, url: tv.url.replace('314-zh.html', '999-zh.html') }, { ...tv, episode: 7 },
    anime('https://example.org/x.xz'), anime('../../file.xz'), anime('valid.xz', 0),
    { ...anime('valid.xz'), releaseName: 'Example.S01E05' },
  ];
  let calls = 0;
  const lookup = createSubSenseLookup({ request: async () => { calls++; return response({ subtitles: rows }); } });
  assert.equal((await lookup(movie)).status, 'missing');
  assert.equal((await lookup(series)).status, 'missing');
  assert.equal(calls, 2);
});

test('SubSense ignores redirects and oversized or non-Chinese responses, falls back only to compatible tracks', async () => {
  for (const bad of [() => response(vtt, 302, { location: 'http://example.org/' }),
    () => Object.assign(response(vtt), { finalUrl: 'http://example.org/' }),
    () => response(vtt.replace('中文字幕', 'English')), () => response('<html>字幕</html>'), () => response(vtt + 'x'.repeat(2097152))]) {
    const urls = [];
    const lookup = createSubSenseLookup({ request: async url => {
      urls.push(url);
      if (url.startsWith(index)) return response({ subtitles: [movieRow, os] });
      return url === movieRow.url ? bad() : response(vtt);
    } });
    assert.equal((await lookup(movie)).status, 'unavailable');
    assert.equal((await lookup(movie, { preferCompatible: true })).status, 'found');
    assert.ok(urls.every(url => url.startsWith(host + '/')));
  }
});

test('SubSense bounds retries, respects cancellation, and does not follow redirects on the index', async () => {
  let time = 0, calls = 0;
  const lookup = createSubSenseLookup({ now: () => time, request: async () => {
    calls++;
    if (calls === 1) return response('', 429, { 'retry-after': '120' });
    if (calls === 2) return response({ subtitles: [movieRow] }, 302, { location: 'https://example.org' });
    return response({ subtitles: [] });
  } });
  assert.equal((await lookup(movie)).status, 'unavailable');
  time = 119999;
  assert.equal((await lookup(movie)).status, 'unavailable');
  time++;
  assert.equal((await lookup(movie, { signal: AbortSignal.abort() })).status, 'unavailable');
  assert.equal(calls, 1);
  assert.equal((await lookup(movie)).status, 'unavailable');
  assert.equal(calls, 2);
  for (let i = 0; i < 29; i++) assert.equal((await lookup(movie)).status, 'missing');
  assert.equal((await lookup(movie)).status, 'unavailable');
  assert.equal(calls, 31);
  time += 60000;
  assert.equal((await lookup(movie)).status, 'missing');
});
