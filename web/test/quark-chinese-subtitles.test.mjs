import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { createChineseSubtitleLookup } from '../lib/quark-chinese-subtitles.mjs';

const film = { title: '星球旅人', aliases: ['Planet Guest'], year: 2026, imdbId: 'tt1234567',
  releaseName: 'private.release.2026.WEB-DL.mkv' };
const series = { ...film, series: true, season: 1, episode: 7 };
const srt = '1\n00:00:01,000 --> 00:00:02,000\n中文字幕\n';
const track = { id: 'tracknumber01', language: { code: 'zh' }, film_title: 'Planet Guest',
  release: 'Planet.Guest.2026.WEB-DL', format: 'srt', download_url: '/uploads/planet_guest.srt' };
const byTitle = '/strapi/api/search/subtitles', ticket = '/strapi/api/search/download/' + track.id;
const cat = '/subs/128/Planet.Guest.2026.WEB-DL';
const page = '<a href="' + cat.slice(1) + '.html">Planet Guest</a>';
const detail = '<a id="download_zh-CN" href="' + cat + '-zh-CN.srt">Download</a>';

function fixture(routes, now) {
  const calls = [];
  const lookup = createChineseSubtitleLookup({ now, request: async (url, options) => {
    const target = new URL(url);
    calls.push({ target, options });
    const entry = routes[target.pathname] ?? '';
    const { body, statusCode = 200, headers = {}, finalUrl = url } = entry.body !== undefined ? entry : { body: entry };
    const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    return Object.assign(Readable.from([data]), { statusCode, headers, finalUrl });
  } });
  return { calls, lookup, paths: () => calls.map(row => row.target.pathname) };
}
const downloads = () => ({
  [byTitle]: { data: [track] }, [ticket]: { download_url: track.download_url }, ['/strapi' + track.download_url]: srt,
});

test('Chinese lookup downloads a verified Chinese text track by IMDb and only sends catalogue data', async () => {
  const f = fixture(downloads());
  const result = await f.lookup(film, { preferCompatible: true });
  assert.equal(result.status, 'found');
  assert.equal(result.subtitle.content, srt);
  assert.match(result.subtitle.name, /Subtitles\.website/);
  assert.equal(f.calls[0].target.search, '?imdb=tt1234567&language=zh');
  assert.equal(f.calls[1].target.searchParams.get('search'), 'Planet Guest 2026');
  for (const { target, options } of f.calls) {
    assert.ok(['www.subtitlecat.com', 'subtitles.website'].includes(target.hostname));
    assert.doesNotMatch(target.href, /private/);
    assert.deepEqual(Object.keys(options.headers), ['accept']);
    assert.equal(options.followRedirects, false);
    assert.ok(options.signal);
  }
});

test('interactive sites only return matching fixed-origin links and are never contacted for automatic downloads', async () => {
  const f = fixture({
    [byTitle]: { data: [] },
    ['/search/' + encodeURIComponent(film.title)]: [
      '<a href="/a/ABC123">《星球旅人》Planet.Guest.2026.WEB-DL</a></div><div class="text-truncate"><span>官方字幕</span><span class="fw-bold">简体</span><span>英语</span></div>',
      '<a href="/a/ABC124">星球旅人2.2026.WEB-DL.简繁</a>',
      '<a href="/a/ABC125">星球旅人.2006.简英</a>',
      '<a href="/a/ABC126">星球旅人.2026.BluRay.chs</a>',
      '<a href="https://example.com/a/ABC127">星球旅人.2026.中文</a>',
    ].join(''),
    '/search': '<tr><td><a href="/detail/12890.html">Planet.Guest.2026.srt</a></td><td><img alt="繁體中文"></td></tr>',
  });
  const r = await f.lookup({ ...film, imdbId: undefined }, { includeCandidates: true });
  assert.equal(f.calls[0].target.searchParams.get('title'), 'Planet Guest');
  assert.equal(r.status, 'ambiguous');
  assert.deepEqual(r.links.map(row => row.sourceUrl), ['https://www.subhd.cc/a/ABC123', 'https://zimuku.org/detail/12890.html']);
  assert.equal(f.calls.length, 4);
});

test('detail links require a Chinese language marker independent of the title and neighbouring results', async () => {
  const name = '中文老师';
  const f = fixture({
    [byTitle]: { data: [] },
    ['/search/' + encodeURIComponent(name)]: [
      '<a href="/a/NO0001">中文老师.2026.WEB-DL</a>',
      '<a href="/a/NO0002">中文老师.2026.双语</a><span>英语</span><span>日语</span>',
      '<a href="/a/NO0003">中文老师.2026.无中文字幕</a>',
      '<a href="/a/NO0004">中文老师.2026.中英</a><span>英语</span>',
      '<a href="/a/OK0001">中文老师.2026.中英双语.ass</a>',
    ].join(''),
    '/search': [
      '<tr><td><a href="/detail/12301.html">中文老师.2026.srt</a></td></tr>',
      '<tr><td><a href="/detail/12302.html">中文老师.2026.srt</a></td><td><img alt="简体中文"></td></tr>',
      '<tr><td><a href="/detail/12303.html">中文老师.2026.cht.srt</a></td></tr>',
    ].join(''),
  });
  const result = await f.lookup({ title: name, year: 2026 }, { includeCandidates: true });
  assert.deepEqual(result.links.map(row => row.sourceUrl), [
    'https://www.subhd.cc/a/OK0001', 'https://zimuku.org/detail/12302.html', 'https://zimuku.org/detail/12303.html',
  ]);
});

test('Chinese lookup declines ambiguous series, unknown years and sensitive search strings before networking', async () => {
  const f = fixture({});
  for (const item of [{ ...series, season: 0 }, { ...series, episode: undefined }, { ...film, year: undefined },
    { title: 'https://example.org/secret', year: 2026 }, { title: 'cookie=secret', year: 2026 }]) {
    assert.equal((await f.lookup(item)).status, 'noMetadata');
  }
  assert.equal((await f.lookup(film, { signal: AbortSignal.abort() })).status, 'unavailable');
  assert.equal(f.calls.length, 0);
});

test('Chinese lookup requires exact titles, release years and episode coordinates', async () => {
  const bad = ['Planet.Guest.2025', 'Planet.Guest.2026.S01E07', 'Planet.Guest.2026.BluRay',
    'Planet.Guest.2.2026', 'Planet.Guest.2026.forced'].map(release => ({ ...track, release }));
  const f = fixture({ [byTitle]: { data: [...bad, { ...track, language: { code: 'en' } }, { ...track, film_title: 'Other' }] } });
  assert.equal((await f.lookup(film)).status, 'missing');
  assert.ok(!f.paths().includes(ticket));
  const rows = ['S02E07', 'S01E08', 'S01E07-E08', 'E07', 'S01E07'].map((episode, i) => ({
    ...track, id: 'episode0' + i, release: 'Planet.Guest.' + episode + '.WEB-DL',
  }));
  const g = fixture({ ...downloads(), [byTitle]: { data: rows }, '/strapi/api/search/download/episode04': { download_url: track.download_url } });
  assert.equal((await g.lookup(series)).status, 'found');
  assert.equal(g.calls[1].target.searchParams.get('search'), 'Planet Guest S01E07');
  assert.equal(g.calls.length, 4);
});

test('SubtitleCat is labeled as potentially translated and available as a secondary choice', async () => {
  const f = fixture({ ...downloads(), '/index.php': page, [cat + '.html']: detail, [cat + '-zh-CN.srt']: srt });
  const r = await f.lookup(film, { includeCandidates: true });
  assert.equal(r.status, 'found');
  assert.equal(r.possibleMachineTranslation, undefined);
  assert.equal(r.selected.language, 'zh');
  assert.equal(r.candidates.length, 1);
  assert.match(r.candidates[0].label, /可能机翻/);
  assert.equal(r.candidates[0].language, 'zh-Hans');
  assert.ok(!f.paths().includes(cat + '-zh-CN.srt'));
  const selected = await r.candidates[0].load();
  assert.equal(selected.possibleMachineTranslation, true);
  assert.equal(selected.subtitle.content, srt);
});

test('direct fallback survives service failures, caps requests on 429 and ignores translation buttons', async () => {
  let now = 1000;
  const f = fixture({ [byTitle]: { statusCode: 429, body: '{}' }, '/index.php': page,
    [cat + '.html']: '<button>Translate</button>' + detail, [cat + '-zh-CN.srt']: srt }, () => now);
  const r = await f.lookup(film);
  assert.equal(r.possibleMachineTranslation, true);
  assert.equal(r.status, 'found');
  now += 5000;
  assert.equal((await f.lookup(film)).status, 'found');
  assert.equal(f.paths().filter(path => path === byTitle).length, 1);
});

test('Chinese lookup ignores foreign hosts, double-escaped paths, wrong tracks and changed download tickets', async () => {
  const f = fixture({ ...downloads(), [ticket]: { download_url: 'https://other.test/file.srt' },
    '/index.php': page + '<a href="https://other.test' + cat + '.html"></a><a href="' + cat + '%252f.html"></a>',
    [cat + '.html']: '<a href="/subs/1234/Planet.Guest.1988-zh-CN.srt">Download</a><a href="/subs/1234/%2e%2e%2fprivate-zh-CN.srt"></a>',
  });
  assert.equal((await f.lookup(film)).status, 'unavailable');
  assert.deepEqual(f.paths().sort(), [byTitle, ticket, '/index.php', cat + '.html'].sort());
});

test('Chinese lookup rejects redirects, verification, archives, non-Chinese, invalid timing and oversized inflated files', async () => {
  for (const bad of [{ body: srt, finalUrl: 'https://elsewhere.test/' }, { body: srt, headers: { 'content-type': 'application/zip' } },
    srt.replace('中文字幕', 'English'), '无时间轴', '<!doctype html>' + srt,
    { body: gzipSync(srt + 'a'.repeat(2 * 1024 * 1024)), headers: { 'content-encoding': 'gzip' } }]) {
    const f = fixture({ ...downloads(), ['/strapi' + track.download_url]: bad });
    assert.equal((await f.lookup(film)).status, 'unavailable');
  }
  const f = fixture({ [byTitle]: { data: [] }, '/index.php': '<title>Just a moment...</title>' + page });
  assert.equal((await f.lookup(film)).status, 'unavailable');
  assert.equal(f.calls.length, 2);
});
