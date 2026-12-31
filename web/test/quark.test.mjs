import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import { mkdtemp, rm, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, sep, basename } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { createQuark } from '../lib/quark.mjs';
import { createQuarkMedia } from '../lib/quark-media.mjs';
import { createQuarkSearchPool } from '../lib/quark-search-pool.mjs';

const COOKIE = '__kp=synthetic-account-A-secret; __pus=synthetic-login; __puus=synthetic-session';
const COOKIE_B = '__kp=synthetic-account-B-secret; __pus=synthetic-login-B; __puus=synthetic-session-B';
const DAY = 86400000, GIB = 1024 ** 3, DAILY_BYTES = 3_000_000_000_000;
const detail = { source: 'fixture', id: '1', title: '影片', year: '2026', category: 'movie', quarkShares: ['https://pan.quark.cn/s/abcdef123456'], lines: [{ episodes: [{ name: '正片', type: 'mp4', url: 'https://media.example/movie.mp4' }] }] };
function reply(data, { code = 0, status = 200, http = 200, headers = {}, finalUrl } = {}) { return Object.assign(Readable.from([Buffer.from(JSON.stringify({ code, status, data }))]), { statusCode: http, headers, finalUrl }); }
function textReply(value) { return Object.assign(Readable.from([Buffer.from(value)]), { statusCode: 200, headers: {} }); }
const sourceVideo = (fid = 'share-video', fileName = '影片.2026.mp4', size = 9 * 1024 * 1024) => ({ fid, file_name: fileName, size, file: true, category: 1, pdir_fid: '0', share_fid_token: 'synthetic-file-token-' + fid });
const sourceSubtitle = (fid = 'caption', fileName = '影片.2026.chs.srt', parent = '0', size = 128) => ({ ...sourceVideo(fid, fileName, size), category: 4, pdir_fid: parent });
const SRT = '1\n00:00:01,000 --> 00:00:03,000\n中文字幕\n';
test('saved file inventory lists this film versions and sidecars without transfers or credentials', async t => {
  const { service, state, metadata, connect, select } = await fixture(t); await connect();
  state.source = [sourceVideo('first', '影片.2026.1080p.mp4'), sourceVideo('second', '影片.2026.2160p.mp4'), sourceSubtitle('caption', '影片.2026.1080p.chs.srt')];
  const selection = await select();
  for (const file of selection.files.files) assert.equal((await service.prepare(detail, { shareId: selection.shareId, fileId: file.id })).status, 'ready');
  const start = state.calls.length, saved = await service.savedFiles(detail);
  assert.equal(saved.files.length, 2); assert.equal(new Set(saved.files.map(file => file.name)).size, 2);
  assert.ok(saved.files.every(file => file.available && file.saved));
  assert.equal(saved.files.flatMap(file => file.subtitles).length, 1);
  assert.equal(saved.files.flatMap(file => file.subtitles)[0].available, true);
  assert.ok(state.calls.slice(start).every(call => !call.options.method || call.options.method === 'GET'));
  assert.doesNotMatch(JSON.stringify(saved), /synthetic|share_fid_token|fid|account|cookie/i);
  assert.deepEqual((await service.savedFiles({ ...detail, id: 'other', title: '另一影片' })).files, []);
  const registry = JSON.parse(metadata.get('quark-registry-v1')), first = registry.assets.find(asset => asset.id === saved.files[0].assetId);
  state.files = state.files.filter(file => file.fid !== first.fid);
  assert.equal((await service.savedFiles(detail)).files.some(file => file.assetId === first.id), false);
  assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets.find(asset => asset.id === first.id).status, 'ready');
  await assert.rejects(service.savedFiles(detail, { visible: () => { throw Object.assign(new Error('hidden'), { status: 403 }); } }), { status: 403 });
  await connect({ cookie: COOKIE_B }); assert.deepEqual((await service.savedFiles(detail)).files, []);
});

test('saved inventory recognizes legacy renamed film records but does not guess from a short title', async t => {
  const { service, options, metadata, connect, save } = await fixture(t); await connect(); await save();
  const registry = JSON.parse(metadata.get('quark-registry-v1')); delete registry.assets[0].detailKey;
  metadata.set('quark-registry-v1', JSON.stringify(registry)); await service.stop();
  const restored = createQuark(options); t.after(() => restored.stop());
  assert.equal((await restored.savedFiles(detail)).files.length, 1);
  assert.deepEqual((await restored.savedFiles({ ...detail, title: '影' })).files, []);
});

test('saved inventory finds a registered 21.4 GiB film when its catalogue title punctuation changes', async t => {
  const { service, state, metadata, connect, save } = await fixture(t);
  const fileName = '我,许可 (2026).mkv', size = Math.round(21.4 * GIB);
  const film = { ...detail, source: 'quark-library', id: '12345', title: '我,许可', type: 'movie' };
  state.source = [sourceVideo('existing', fileName, size)];
  await connect();
  const saved = await save(film);
  assert.equal(saved.status, 'ready');
  state.files.push({ ...state.files[0], fid: 'unregistered-copy' });
  const refreshed = { ...film, title: '我，许可' };
  const before = state.calls.length, registry = metadata.get('quark-registry-v1');
  const result = await service.savedFiles(refreshed);
  assert.deepEqual(result.files.map(file => [file.name, file.size, file.available]), [[fileName, size, true]]);
  assert.ok(state.calls.slice(before).every(call => call.path === '/file/sort' && call.options.method === 'GET'));
  assert.deepEqual((await service.savedFiles({ ...refreshed, id: '12346' })).files, []);
  assert.equal(metadata.get('quark-registry-v1'), registry);
  assert.equal(state.saved, 1);
  state.beforeRequest = call => {
    if (call.path === '/file/sort') throw Object.assign(new Error(COOKIE), { code: 'CATALOG_DNS_PUBLIC_UNAVAILABLE' });
  };
  await assert.rejects(service.savedFiles(refreshed), error => error.status === 502 &&
    error.message === '夸克接口连接失败（域名未能通过系统或备用 DNS 解析到公网地址），请稍后重试');
});

test('subtitle coverage uses explicit evidence on active ready editions without requests or writes', async t => {
  const { service, options, state, metadata, connect, save } = await fixture(t); await connect();
  const film = { ...detail, source: 'quark-library', id: '12345', type: 'movie' };
  state.source.push(sourceSubtitle('chinese', '影片.2026.zh-Hans.srt'), sourceSubtitle('english', '影片.2026.eng.srt'));
  const saved = await save(film);
  assert.equal(saved.status, 'ready');
  assert.deepEqual(service.subtitleCoverage(), new Map([['12345', 'zh']]));
  const registry = JSON.parse(metadata.get('quark-registry-v1'));
  const original = registry.assets[0];
  assert.equal(original.catalogId, film.id);
  assert.equal(original.subtitles.length, 2);
  const chinese = original.subtitles.find(row => row.sourceName.includes('zh-Hans'));
  const english = original.subtitles.find(row => row.sourceName.includes('.eng.'));
  const version = (catalogId, sourceName, extra = {}) => ({ ...original, id: String(registry.assets.length).padStart(32, '0'), fid: 'copy-' + registry.assets.length, catalogId, sourceName, subtitles: [], ...extra });
  const add = (...args) => registry.assets.push(version(...args));
  add('12345', '影片.No.Chinese.Subs.mp4');
  add('12346', '影片.No.Chinese.Subs.mp4', { subtitles: [english] });
  add('12347', '影片.2026.国语.zh.mp4', { subtitles: [english] });
  add('12348', '影片.无中文字幕.mp4');
  add('12348', '影片.2026.4K.mp4');
  add('12349', '剧集.无中文字幕.mp4', { series: true });
  add('12350', '影片.无中文字幕.mp4', { subtitles: [{ ...chinese, status: 'saving' }] });
  add('12351', '影片.简繁中字.mp4', { status: 'saving' });
  add('12352', '影片.简繁中字.mp4', { account: 'b'.repeat(64) });
  add('12353', '影片.简繁中字.mp4');
  add('12354', '影片.无中文字幕.中文字幕.mp4');
  add('12355', '影片.简繁中字.mp4', { parent: 'retired-folder' });
  add('tmdb:movie:12356', '影片.仅英文字幕.mp4');
  add('12357', '影片.无中文字幕.mp4', { subtitles: [{ ...english, sourceName: '影片.2026.srt' }] });
  await service.stop();
  metadata.set('quark-registry-v1', JSON.stringify(registry));
  const restored = createQuark(options); t.after(() => restored.stop());
  const start = state.calls.length, before = new Map(metadata);
  assert.deepEqual(restored.subtitleCoverage(), new Map([['12345', 'zh'], ['12346', 'foreign'], ['12353', 'zh'], ['tmdb:movie:12356', 'foreign']]));
  assert.equal(state.calls.length, start);
  assert.deepEqual(metadata, before);
  await restored.configure({ enabled: true, cookie: COOKIE_B });
  assert.deepEqual(restored.subtitleCoverage(), new Map());
});

test('subtitle coverage can link a legacy asset only through matching Quark library history', async t => {
  const { service, options, state, metadata, connect, save } = await fixture(t); await connect();
  const film = { ...detail, source: 'quark-library', id: '12345', type: 'movie', key: 'quark-library:12345' };
  state.source = [sourceVideo('film', '影片.2026.中字.mp4')];
  const saved = await save(film);
  assert.equal(saved.status, 'ready');
  const registry = JSON.parse(metadata.get('quark-registry-v1'));
  delete registry.assets[0].catalogId;
  await service.stop();
  metadata.set('quark-registry-v1', JSON.stringify(registry));
  const history = { ...film, quarkAsset: saved.assetId };
  const wrongTitle = { ...history, id: '12346', key: 'quark-library:12346' };
  let rows = [wrongTitle];
  options.store.list = kind => kind === 'history' ? rows : [history];
  const restored = createQuark(options); t.after(() => restored.stop());
  assert.deepEqual(restored.subtitleCoverage(), new Map());
  rows = [history, wrongTitle];
  assert.deepEqual(restored.subtitleCoverage(), new Map([['12345', 'zh']]));
});

test('saved inventory rechecks asset visibility after awaiting the directory', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); await save({ ...detail, category: 'adult', type: 'movie' });
  let visible = true;
  state.beforeRequest = call => { if (call.path === '/file/sort') visible = false; };
  await assert.rejects(service.savedFiles(detail, { visible: category => { if (category === 'adult' && !visible) throw Object.assign(new Error('hidden'), { status: 403 }); } }), { status: 403 });
});

test('saved inventory hides all confirmed missing videos across refreshes and restarts without changing registration', async t => {
  const { service, options, state, metadata, connect, save } = await fixture(t); await connect();
  const saved = await save(), files = state.files, registration = metadata.get('quark-registry-v1'), start = state.calls.length;
  state.files = [];
  const refreshed = await Promise.all([service.savedFiles(detail), service.savedFiles(detail)]);
  assert.ok(refreshed.every(result => result.files.length === 0));
  assert.equal(metadata.get('quark-registry-v1'), registration);
  await service.stop(); const restored = createQuark(options); t.after(() => restored.stop());
  assert.deepEqual((await restored.savedFiles(detail)).files, []);
  state.files = files;
  const returned = await restored.savedFiles(detail);
  assert.equal(returned.files[0].assetId, saved.assetId); assert.equal(returned.files[0].available, true);
  assert.equal(metadata.get('quark-registry-v1'), registration);
  assert.ok(state.calls.slice(start).every(call => call.options.method === 'GET'));
  assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
});

test('saved inventory keeps registration after incomplete listings and temporary directory failures', async t => {
  for (const mode of ['incomplete', 'network', 'login', 'malformed', 'missing-folder']) await t.test(mode, async t => {
    const { service, state, metadata, connect, save } = await fixture(t); await connect();
    const saved = await save(), files = state.files, registration = metadata.get('quark-registry-v1'), start = state.calls.length;
    state.files = [];
    state.beforeRequest = call => {
      if (call.path !== '/file/sort') return;
      const query = new URL(call.value).searchParams;
      if (query.get('pdir_fid') === '0') return mode === 'missing-folder' ? reply({ list: [] }) : undefined;
      if (mode === 'network') throw new Error('synthetic temporary network failure');
      if (mode === 'login') return reply(null, { code: 401, status: 401, http: 401 });
      if (mode === 'malformed') return reply({ list: null });
      const page = query.get('_page');
      return reply({ list: Array.from({ length: 100 }, (_, index) => ({ ...sourceVideo(`unrelated-${page}-${index}`), pdir_fid: query.get('pdir_fid') })) });
    };
    if (mode === 'incomplete') {
      const inventory = await service.savedFiles(detail);
      assert.equal(inventory.files.length, 1); assert.equal(inventory.files[0].assetId, saved.assetId); assert.equal(inventory.files[0].available, false);
      assert.equal(state.calls.slice(start).filter(call => call.path === '/file/sort' && new URL(call.value).searchParams.get('pdir_fid') !== '0').length, 6);
    } else await assert.rejects(service.savedFiles(detail));
    assert.equal(metadata.get('quark-registry-v1'), registration);
    state.beforeRequest = null; state.files = files;
    assert.equal((await service.savedFiles(detail)).files[0].available, true);
    assert.equal(metadata.get('quark-registry-v1'), registration);
    assert.ok(state.calls.slice(start).every(call => call.options.method === 'GET'));
    assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
  });
});

test('saved inventory retains pending videos and changed files whose registered fid is still present', async t => {
  for (const mode of ['pending', 'renamed', 'resized', 'moved']) await t.test(mode, async t => {
    const { service, state, metadata, connect, save } = await fixture(t); await connect();
    state.pending = mode === 'pending'; const saved = await save();
    if (mode === 'pending') state.files = [];
    else if (mode === 'renamed') state.files[0].file_name = 'renamed.mp4';
    else if (mode === 'resized') state.files[0].size++;
    else state.beforeRequest = call => call.path === '/file/sort' && new URL(call.value).searchParams.get('pdir_fid') !== '0' ? reply({ list: [{ ...state.files[0], pdir_fid: 'user-folder' }] }) : undefined;
    const registration = metadata.get('quark-registry-v1'), inventory = await service.savedFiles(detail);
    assert.equal(inventory.files.length, 1); assert.equal(inventory.files[0].assetId, saved.assetId); assert.equal(inventory.files[0].available, false);
    assert.equal(inventory.files[0].status, mode === 'pending' ? 'pending' : 'ready');
    assert.equal(metadata.get('quark-registry-v1'), registration);
  });
});

async function fixture(t, extra = {}) {
  const dataDir = await mkdtemp(resolve(tmpdir(), 'vipvideo-quark-test-'));
  t.after(async () => { const target = resolve(dataDir); assert.ok(target.startsWith(resolve(tmpdir()) + sep)); assert.ok(basename(target).startsWith('vipvideo-quark-test-')); await rm(target, { recursive: true, force: true }); });
  const metadata = new Map(), store = { meta: key => metadata.get(key), setMeta: (key, value) => metadata.set(key, value) };
  const state = { clock: Date.UTC(2026, 0, 1), calls: [], searchCalls: [], source: [sourceVideo()], folders: new Map(), files: [], tasks: new Map(), trash: [{ record_id: 'user-trash-record', fid: 'user-trash-file', file_name: '用户自己的视频.mp4', size: 100, pdir_fid: 'user-folder' }], saved: 0, deletes: [], purges: [], playError: false, pending: false, saveLost: false, beforeRequest: null, searchBody: '<rss></rss>', playUrl: 'https://video-cloud.quark.cn/movie.m3u8?sig=A%2BB&vip=platform', downloadUrl: 'https://download.quark.cn/movie.mp4?sign=original' };
  const userFolder = { fid: 'user-folder', file_name: '用户原有目录', file: false, pdir_fid: '0' };
  const userFile = { fid: 'user-file', file_name: '用户原有影片.mp4', file: true, size: 111, pdir_fid: 'user-folder' };
  async function request(value, options = {}) {
    const parsed = new URL(value), path = parsed.pathname.replace('/1/clouddrive', ''), body = options.body ? JSON.parse(options.body) : undefined;
    const account = (options.headers?.cookie || '').includes('account-B') ? 'B' : 'A';
    const call = { value, path, options, body, account }; state.calls.push(call);
    if (parsed.origin === 'https://subtitle.quark.cn') {
      assert.equal(options.followRedirects, false);
      if (state.beforeRequest) { const overridden = await state.beforeRequest(call); if (overridden) return overridden; }
      return Object.assign(textReply(state.subtitleBody ?? SRT), { headers: { 'content-type': 'text/plain' } });
    }
    assert.equal(parsed.origin, path === '/share/sharepage/save' ? 'https://drive-h.quark.cn' : 'https://drive.quark.cn'); assert.equal(options.followRedirects, false);
    if (path === '/share/sharepage/save') { assert.equal(parsed.searchParams.get('pr'), 'ucpro'); assert.equal(parsed.searchParams.get('fr'), 'pc'); assert.equal(parsed.searchParams.get('uc_param_str'), ''); }
    if (state.beforeRequest) { const overridden = await state.beforeRequest(call); if (overridden) return overridden; }
    if (path === '/config') return reply({ uid: 'synthetic-profile-' + account });
    if (path === '/file/sort') {
      const parent = parsed.searchParams.get('pdir_fid'), size = Number(parsed.searchParams.get('_size') || 100), page = Number(parsed.searchParams.get('_page') || 1);
      const rows = parent === '0' ? [userFolder, ...(state.folders.has(account) ? [state.folders.get(account)] : [])] : parent === 'user-folder' ? [userFile] : state.files.filter(file => file.pdir_fid === parent && file.account === account);
      return Object.assign(reply({ list: rows.slice((page - 1) * size, page * size) }), { });
    }
    if (path === '/file' && options.method === 'POST') { assert.equal(body.pdir_fid, '0'); assert.match(body.file_name, /^VipVideo-[a-f0-9]{32}(?:-[a-f0-9]{32})?$/); const count = state.calls.filter(row => row.path === '/file' && row.options.method === 'POST' && row.account === account).length; const folder = { fid: 'app-folder-' + account + (count > 1 ? '-' + count : ''), file_name: body.file_name, file: false, pdir_fid: '0' }; state.folders.set(account, folder); return reply({ fid: folder.fid }); }
    if (path === '/share/sharepage/token') return reply({ stoken: 'synthetic-share-token' });
    if (path === '/share/sharepage/detail') {
      const parent = parsed.searchParams.get('pdir_fid');
      if (state.sourceTree && parent !== '0' && !state.source.some(row => row.fid === parent && row.file === false)) return reply(null, { http: 404, status: 404, code: 41007 });
      return reply({ list: state.sourceTree ? state.source.filter(row => (row.pdir_fid || '0') === parent) : state.source });
    }
    if (path === '/share/sharepage/save') {
      assert.equal(body.fid_list.length, 1); assert.equal(body.fid_token_list.length, 1); assert.equal(body.to_pdir_fid, state.folders.get(account)?.fid);
      const source = state.source.find(file => file.fid === body.fid_list[0]); assert.ok(source && source.file);
      const fid = 'saved-' + (++state.saved), task = 'task-' + state.saved;
      const file = { ...source, fid, pdir_fid: body.to_pdir_fid, account }; delete file.share_fid_token;
      state.files.push(file); state.tasks.set(task, { fid, account });
      if (state.saveLost) throw new Error('lost reply with synthetic sensitive value ' + COOKIE);
      return reply({ task_id: task });
    }
    if (path === '/task') { const task = state.tasks.get(parsed.searchParams.get('task_id')); return reply(state.pending || !task ? { status: 1 } : { status: 2, save_as: { save_as_select_top_fids: [task.fid] } }); }
    if (path === '/file/v2/play') { if (state.playError) return reply(null, { code: 403, status: 403 }); return reply({ video_list: [{ resolution: 'high', video_info: { url: 'https://video-cloud.quark.cn/low.m3u8', width: 1280, height: 720, success: true } }, { resolution: 'super', video_info: { url: state.playUrl, width: 1920, height: 1080, success: true } }] }); }
    if (path === '/file/download') { assert.equal(body.fids.length, 1); const file = state.files.find(row => row.fid === body.fids[0]); return reply([{ fid: body.fids[0], download_url: /\.(srt|vtt|ass)$/i.test(file?.file_name || '') ? 'https://subtitle.quark.cn/' + body.fids[0] : state.downloadUrl }]); }
    if (path === '/file/rename') { assert.equal(options.method, 'POST'); assert.equal(parsed.searchParams.get('uc_param_str'), ''); const file = state.files.find(row => row.fid === body.fid && row.account === account); assert.ok(file); assert.equal(typeof body.file_name, 'string'); file.file_name = body.file_name; return reply({}); }
    if (path === '/file/delete') { assert.deepEqual(body.exclude_fids, []); assert.equal(body.action_type, 2); assert.equal(body.filelist.length, 1); const file = state.files.find(file => file.fid === body.filelist[0] && file.account === account); assert.ok(file); state.deletes.push(body.filelist[0]); state.files = state.files.filter(row => row !== file); state.trash.push({ ...file, record_id: 'trash-' + file.fid }); return reply({}); }
    if (path === '/file/recycle/list') return reply({ list: state.trash });
    if (path === '/file/recycle/remove') { assert.equal(body.select_mode, 2); assert.equal(body.record_list.length, 1); assert.notEqual(body.record_list[0], 'user-trash-record'); state.purges.push(body.record_list[0]); state.trash = state.trash.filter(row => !body.record_list.includes(row.record_id)); return reply({}); }
    throw new Error('Unexpected synthetic endpoint ' + path);
  }
  async function searchRequest(value, options) { state.searchCalls.push({ value, options }); assert.equal(options.headers.cookie, undefined); assert.equal(options.headers.authorization, undefined); return textReply(state.searchBody); }
  const options = { store, dataDir, request, searchRequest, now: () => state.clock, ...extra };
  const service = createQuark(options); t.after(() => service.stop());
  const connect = input => service.configure({ cookie: COOKIE, enabled: true, ...input });
  async function select(film = detail) { const resources = await service.resources(film); const shareId = resources.resources[0]?.id; const files = await service.files(film, { shareId, line: 0, episode: 0 }); return { shareId, fileId: files.files[0]?.id, files }; }
  async function save(film = detail) { const selected = await select(film); return service.prepare(film, { ...selected, line: 0, episode: 0 }); }
  return { service, options, state, metadata, store, dataDir, request, connect, select, save, userFolder, userFile };
}

test('managed mkdir waits for indexed visibility without repeating creation or transferring early', async t => {
  const { service, state, connect, select, metadata } = await fixture(t); await connect();
  const selected = await select(); let confirmations = 0;
  state.beforeRequest = call => {
    if (call.path !== '/file/sort') return;
    const query = new URL(call.value).searchParams;
    assert.equal(query.get('fetch_all_file'), '1'); assert.equal(query.get('_sort'), 'file_type:asc,updated_at:desc');
    if (query.get('pdir_fid') === '0' && state.folders.has('A') && ++confirmations < 3) {
      assert.equal(state.saved, 0); return reply({ list: [] });
    }
  };
  const result = await service.prepare(detail, { ...selected, line: 0, episode: 0 });
  assert.equal(result.status, 'ready'); assert.equal(state.saved, 1);
  assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
  const folder = Object.values(JSON.parse(metadata.get('quark-registry-v1')).folders)[0];
  assert.equal(folder.fid, 'app-folder-A'); assert.equal(folder.mkdirStarted, undefined);
});

test('selected movie transfers multilingual sidecars from their actual parents and keeps them out of video choices', async t => {
  const { service, state, connect, select, metadata } = await fixture(t); await connect({ maxDailyTransfers: 1 }); state.sourceTree = true;
  state.source = [sourceVideo(), sourceSubtitle('zh', '影片.2026.zh-CN.srt'), sourceSubtitle('unrelated', '别的电影.2026.srt'), { fid: 'subs', file_name: 'subtitles', file: false, pdir_fid: '0' }, sourceSubtitle('en', '影片.2026.eng.vtt', 'subs'), sourceSubtitle('generic', 'CHS.ass', 'subs'), sourceSubtitle('oversize', '影片.2026.ass', 'subs', 2 * 1024 * 1024 + 1)];
  const selected = await select(); assert.equal(selected.files.files.length, 1);
  const saved = await service.prepare(detail, selected); assert.equal(saved.status, 'ready'); assert.equal(state.saved, 4);
  assert.deepEqual(state.calls.filter(row => row.path === '/share/sharepage/save').map(row => [row.body.fid_list[0], row.body.pdir_fid]), [['share-video', '0'], ['zh', '0'], ['en', 'subs'], ['generic', 'subs']]);
  const list = await service.subtitles(saved.assetId); assert.deepEqual(list.map(row => row.type), ['srt', 'vtt', 'ass']);
  assert.deepEqual(list.map(row => row.language), ['zh', 'foreign', 'zh']);
  assert.ok(list.every(row => /^[a-f0-9]{32}$/.test(row.id) && Object.keys(row).sort().join(',') === 'id,language,name,type'));
  const asset = JSON.parse(metadata.get('quark-registry-v1')).assets[0]; assert.equal(asset.size, 9 * 1024 * 1024); assert.equal(asset.subtitles.length, 3);
  await service.prepare(detail, selected); assert.equal(state.saved, 4);
});

test('online subtitle settings store a separately encrypted key and only send verified film metadata', async t => {
  const calls = [], apiKey = 'synthetic.subdl-credential';
  const { service, options, state, metadata, connect, save } = await fixture(t, {
    onlineSubtitleLookup: async (info, access) => {
      calls.push({ info, access });
      return { status: 'found', subtitle: { name: '在线中文字幕.srt', type: 'srt', content: SRT, url: 'https://private.example/subtitle' } };
    },
  });
  await connect();
  const film = { ...detail, source: 'quark-library', id: 'tmdb:movie:410', imdbId: 'tt10000001', aliases: ['Film Title', 'https://pan.quark.cn/s/private'] };
  const saved = await save(film);
  assert.equal(saved.status, 'ready');
  assert.deepEqual(await service.onlineSubtitle(saved.assetId), { status: 'unconfigured' });
  await assert.rejects(service.configure({ subtitleApiKey: 'bad\nkey' }), { status: 400 });
  assert.equal((await service.configure({ subtitleApiKey: ` ${apiKey} ` })).subtitleProviderConfigured, true);
  const persisted = metadata.get('quark-settings-v1');
  assert.doesNotMatch(persisted, /synthetic\.subdl-credential/);
  assert.doesNotMatch(JSON.stringify(await service.settings()), /ciphertext|synthetic\.subdl-credential/);
  await assert.rejects(service.onlineSubtitle('unknown'), { status: 404 });
  await assert.rejects(service.onlineSubtitle(saved.assetId, { visible: () => { throw Object.assign(new Error('hidden'), { status: 403 }); } }), { status: 403 });
  const record = JSON.parse(metadata.get('quark-registry-v1')).assets[0];
  const file = state.files.find(row => row.fid === record.fid);
  file.size++;
  await assert.rejects(service.onlineSubtitle(saved.assetId), { status: 409 });
  file.size--;
  assert.equal(calls.length, 0);
  await service.stop();
  const restored = createQuark(options); t.after(() => restored.stop());
  const signal = new AbortController().signal;
  assert.deepEqual(await restored.onlineSubtitle(saved.assetId, { signal }), { status: 'found', subtitle: { name: '在线中文字幕.srt', type: 'srt', content: SRT } });
  assert.deepEqual(calls, [{ info: { title: '影片', aliases: ['Film Title'], year: '2026', series: false, tmdbId: 410, imdbId: 'tt10000001', releaseName: '影片.2026.mp4' }, access: { apiKey, signal } }]);
  const swapped = JSON.parse(persisted);
  swapped.subtitleProvider = swapped.account;
  metadata.set('quark-settings-v1', JSON.stringify(swapped));
  const tampered = createQuark(options); t.after(() => tampered.stop());
  assert.deepEqual(await tampered.onlineSubtitle(saved.assetId), { status: 'unavailable' });
  assert.equal(calls.length, 1);
  assert.equal((await restored.configure({ subtitleApiKey: '' })).subtitleProviderConfigured, false);
  assert.equal(Object.hasOwn(JSON.parse(metadata.get('quark-settings-v1')), 'subtitleProvider'), false);
  assert.deepEqual(await restored.onlineSubtitle(saved.assetId), { status: 'unconfigured' });
});

test('online subtitles infer legacy season and episode and reject a result after the viewing session expires', async t => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  let freshYear, hold = false;
  const { service, options, metadata, state, connect, save } = await fixture(t, {
    onlineSubtitleLookup: async info => {
      if (hold) { entered.resolve(info); await finish.promise; }
      else freshYear = info.year;
      return { status: 'missing' };
    },
  });
  t.after(() => finish.resolve());
  await connect({ subtitleApiKey: 'synthetic-key' });
  state.source = [sourceVideo('episode', '剧集.2026.S02E01.mkv')];
  const film = { ...detail, title: '剧集', year: '2025', type: 'series', category: 'tv', season: 2, lines: [{ episodes: [{ name: '第1集', seasonYear: '2026' }] }] };
  const saved = await save(film);
  assert.equal(saved.status, 'ready');
  assert.deepEqual(await service.onlineSubtitle(saved.assetId), { status: 'missing' });
  assert.equal(freshYear, '2025', 'provider title matching uses the series year, not the selected season air year');
  await service.stop();
  const registry = JSON.parse(metadata.get('quark-registry-v1'));
  delete registry.assets[0].subtitleContext;
  metadata.set('quark-registry-v1', JSON.stringify(registry));
  const restored = createQuark(options); t.after(() => restored.stop());
  let valid = true; hold = true;
  const result = restored.onlineSubtitle(saved.assetId, { valid: () => valid });
  assert.deepEqual(await entered.promise, { title: '剧集', aliases: [], series: true, season: 2, episode: 1, releaseName: '剧集.2026.S02E01.mkv' });
  valid = false; finish.resolve();
  await assert.rejects(result, { status: 409 });
});

test('legacy movie metadata and encrypted credentials allow online subtitle sources to fall back independently', async t => {
  const assrtKey = 'a'.repeat(32), openKey = 'synthetic-open-subtitles-key', attempts = [];
  const movie = { ...detail, title: '火遮眼', year: '2026', type: 'movie', source: 'quark-library', id: 'tmdb:movie:1280738' };
  const { service, options, state, metadata, connect, save } = await fixture(t, {
    subtitleMetadata: async id => {
      assert.equal(id, movie.id);
      return { ...movie, imdbId: 'tt33311069', englishTitle: 'The Furious', subtitleYears: ['2025', '2026'] };
    },
    assrtSubtitleLookup: async (info, { apiKey }) => {
      attempts.push(['ASSRT', apiKey, info]);
      return { status: 'missing' };
    },
    onlineSubtitleLookup: async () => { attempts.push(['SubDL']); return { status: 'unavailable' }; },
    openSubtitlesLookup: async (info, { apiKey }) => {
      attempts.push(['OpenSubtitles', apiKey, info]);
      return { status: 'found', subtitle: { name: 'OpenSubtitles 简体中文.srt', type: 'srt', content: SRT } };
    },
  });
  await connect({ assrtApiKey: assrtKey, subtitleApiKey: 'synthetic-subdl-key', openSubtitlesApiKey: openKey });
  state.source = [sourceVideo('furious', '火遮眼.2026.2160p.MA.WEB-DL.H265.mkv')];
  const saved = await save(movie);
  assert.equal(saved.status, 'ready');
  await service.stop();
  const registry = JSON.parse(metadata.get('quark-registry-v1'));
  delete registry.assets[0].subtitleContext;
  metadata.set('quark-registry-v1', JSON.stringify(registry));
  const restored = createQuark(options); t.after(() => restored.stop());
  const settings = await restored.settings();
  assert.equal(settings.assrtSubtitleProviderConfigured, true);
  assert.equal(settings.openSubtitlesProviderConfigured, true);
  assert.doesNotMatch(metadata.get('quark-settings-v1'), new RegExp(`${assrtKey}|${openKey}`));
  const result = await restored.onlineSubtitle(saved.assetId);
  assert.equal(result.status, 'found');
  assert.equal(result.subtitle.name, 'OpenSubtitles 简体中文.srt');
  assert.deepEqual(attempts.map(call => call[0]), ['ASSRT', 'SubDL', 'OpenSubtitles']);
  assert.deepEqual(attempts[0].slice(1), [assrtKey, { title: '火遮眼', aliases: ['The Furious'], year: '2026', series: false,
    tmdbId: 1280738, imdbId: 'tt33311069', years: ['2025', '2026'], releaseName: state.source[0].file_name }]);
  assert.deepEqual(attempts[2].slice(1), [openKey, attempts[0][2]]);
  const cleared = await restored.configure({ assrtApiKey: '' });
  assert.equal(cleared.assrtSubtitleProviderConfigured, false);
  assert.equal(cleared.openSubtitlesProviderConfigured, true);
  assert.equal(cleared.subtitleProviderConfigured, true);
});

test('saved catalog movie falls back to public subtitles with no API key and keeps alternate versions scoped to its session', async t => {
  const owner = '3'.repeat(64), calls = [];
  const movie = { ...detail, title: '生化危机：爆发夜', type: 'movie', source: 'quark-library', id: '1234567' };
  const { service, state, connect, save } = await fixture(t, {
    subtitleMetadata: async id => ({ ...movie, id, originalTitle: 'Resident Evil' }),
    onlineSubtitleLookup: async info => { calls.push(info.aliases); return { status: 'unavailable' }; },
    publicSubtitleLookup: async (info, access) => {
      calls.push([info.catalogTitle, info.year, info.releaseName, Object.keys(access).sort()]);
      return { status: 'found', subtitle: { name: '简体.srt', type: 'srt', content: SRT }, candidates: [
        { label: '2160p.WEB-DL', language: 'zh-Hant', load: async access => {
          calls.push(Object.keys(access));
          return { status: 'found', subtitle: { name: '繁体.srt', type: 'srt', content: SRT } };
        } },
      ] };
    },
  });
  await connect();
  state.source = [sourceVideo('resident', '生化危机 爆发夜.2026.2160p.WEB-DL.mkv')];
  const { assetId } = await save(movie);
  assert.deepEqual(await service.onlineSubtitle(assetId, { owner }), { status: 'unconfigured' });
  assert.equal(calls.length, 0);
  await service.configure({ subtitleApiKey: 'synthetic-subdl-key' });
  const result = await service.onlineSubtitle(assetId, { owner });
  assert.equal(result.status, 'found');
  assert.equal(result.subtitle.name, '简体.srt');
  assert.deepEqual(calls, [['Resident Evil', movie.title], ['Resident Evil', '2026', state.source[0].file_name, ['includeCandidates', 'signal']]]);
  const [other] = result.candidates;
  assert.equal(other.provider, 'stremio');
  assert.match(other.id, /^[a-f0-9]{32}$/);
  assert.equal((await service.chooseOnlineSubtitle(assetId, other.id, { owner: '5'.repeat(64) })).status, 'expired');
  assert.equal((await service.chooseOnlineSubtitle(assetId, other.id, { owner })).subtitle.name, '繁体.srt');
  assert.deepEqual(calls.at(-1), ['signal']);
  await service.configure({ subtitleApiKey: '' });
  assert.equal((await service.chooseOnlineSubtitle(assetId, other.id, { owner })).status, 'expired');
});

test('a transfer starts one background download without a key, reuses encrypted subtitles after restart and honors manual choices', { timeout: 5000 }, async t => {
  const owner = '1'.repeat(64), entered = Promise.withResolvers(), release = Promise.withResolvers();
  const movie = { ...detail, type: 'movie', source: 'quark-library', id: '1234567' };
  const found = text => ({ status: 'found', subtitle: { name: '简体.srt', type: 'srt', content: text } });
  let calls = 0;
  const { service, state, connect, save, metadata, options } = await fixture(t, {
    subtitleMetadata: async () => ({ ...movie, originalTitle: 'Original', englishTitle: 'Export' }),
    publicSubtitleLookup: async (info, access) => {
      calls++;
      entered.resolve({ info, access });
      await release.promise;
      return { ...found(SRT), candidates: [{ label: '备用', language: 'zh', load: async () => found(SRT.replace('中文', '备选')) }] };
    },
  });
  await connect({ autoDownloadSubtitles: true });
  const { assetId, status } = await save(movie);
  assert.equal(status, 'ready');
  const { info, access } = await entered.promise;
  assert.equal(info.catalogTitle, 'Export');
  assert.deepEqual(info.catalogAliases, ['Original', movie.title]);
  assert.equal(access.preferCompatible, true);
  assert.equal(access.apiKey, undefined);
  await service.savedFiles(movie);
  const playing = service.onlineSubtitle(assetId, { owner });
  release.resolve();
  assert.deepEqual(await playing, { ...found(SRT), cached: true });
  assert.equal(calls, 1);
  assert.equal(state.saved, 1);
  assert.ok(!JSON.stringify([...metadata]).includes('中文字幕'));
  assert.equal(service.subtitleCoverage().get(movie.id), 'zh');
  assert.equal((await service.savedFiles(movie)).files[0].downloadedSubtitle.type, 'srt');
  const { candidates } = await service.onlineSubtitle(assetId, { owner, refresh: true });
  assert.equal(calls, 2);
  await service.chooseOnlineSubtitle(assetId, candidates[0].id, { owner });
  await service.stop();
  const restarted = createQuark(options); t.after(() => restarted.stop());
  assert.equal((await restarted.settings()).autoDownloadSubtitles, true);
  const cached = await restarted.onlineSubtitle(assetId);
  assert.equal(cached.cached, true);
  assert.match(cached.subtitle.content, /备选字幕/);
  assert.equal(calls, 2);
  state.files[0].size++;
  await assert.rejects(restarted.onlineSubtitle(assetId));
  assert.equal((await restarted.savedFiles(movie)).files[0].downloadedSubtitle, undefined);
});

test('opening an old series backfills only the registered episode, and switching off cancels the write', { timeout: 5000 }, async t => {
  const series = { ...detail, source: 'quark-library', id: '1234567', type: 'series', title: '剧集', category: 'tv', season: 2,
    year: '2025', lines: [{ episodes: [{ name: '第1集', seasonYear: '2026' }] }] };
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { service, state, connect, save, metadata } = await fixture(t, {
    subtitleMetadata: async () => null, cachedSubtitleMetadata: () => ({ ...series, originalTitle: 'Series' }),
    publicSubtitleLookup: async (info, { signal }) => {
      entered.resolve({ info, signal });
      await release.promise;
      return { status: 'found', subtitle: { name: '简体.srt', type: 'srt', content: SRT } };
    },
  });
  await connect();
  state.source = [sourceVideo('episode', '剧集.2026.S02E01.mkv')];
  assert.equal((await save(series)).status, 'ready');
  const before = metadata.get('quark-registry-v1');
  await service.configure({ autoDownloadSubtitles: true });
  await service.savedFiles(series);
  const { info, signal } = await entered.promise;
  assert.deepEqual([info.series, info.season, info.episode, info.year], [true, 2, 1, '2025']);
  await service.configure({ autoDownloadSubtitles: false });
  assert.equal(signal.aborted, true);
  release.resolve();
  await service.stop();
  assert.equal(metadata.get('quark-registry-v1'), before);
  assert.equal(metadata.has('quark-caption-v1'), false);
  assert.equal(state.saved, 1);
});

test('a saved library episode can use its registered IMDb ID if its metadata server goes offline', async t => {
  const entered = Promise.withResolvers();
  const { service, state, connect, save } = await fixture(t, {
    subtitleMetadata: async () => { throw new Error('offline'); },
    publicSubtitleLookup: async info => { entered.resolve(info); return { status: 'found', subtitle: { name: '简体.srt', type: 'srt', content: SRT } }; },
  });
  await connect({ autoDownloadSubtitles: true });
  const drama = { ...detail, type: 'series', source: 'quark-library', category: 'tv', id: '1234567', title: '剧集',
    imdbId: 'tt35685457', lines: [{ episodes: [{ name: '第1集' }] }] };
  state.source = [sourceVideo('episode', '剧集.2026.S01E01.mkv')];
  const { assetId } = await save(drama);
  const info = await entered.promise;
  assert.deepEqual([info.series, info.season, info.episode, info.imdbId, info.catalogTitle], [true, 1, 1, drama.imdbId, undefined]);
  assert.equal((await service.onlineSubtitle(assetId)).cached, true);
});

test('matched Chinese sidecars do not use online lookup quota when auto downloads are on', async t => {
  let calls = 0;
  const { service, state, connect, save } = await fixture(t, {
    onlineSubtitleLookup: async () => { calls++; return { status: 'missing' }; },
  });
  await connect({ autoDownloadSubtitles: true, subtitleApiKey: 'fixture' });
  state.source = [sourceVideo(), sourceSubtitle()];
  assert.equal((await save()).status, 'ready');
  const { files } = await service.savedFiles(detail);
  assert.equal(files[0].subtitles[0].available, true);
  await service.stop();
  assert.equal(calls, 0);
});

test('forced-only Chinese still schedules full subtitles and foreground users share the pending lookup with isolated choices', { timeout: 5000 }, async t => {
  const movie = { ...detail, source: 'quark-library', id: '1234567', type: 'movie' };
  const owner = '4'.repeat(64), entered = Promise.withResolvers(), release = Promise.withResolvers();
  let calls = 0;
  const links = [{ label: '中文字幕', sourceUrl: 'https://zimuku.org/detail/1234.html' }];
  const { service, state, connect, save } = await fixture(t, {
    extendedSubtitles: { chinese: async (info, access) => {
      calls++; entered.resolve(access.includeCandidates); await release.promise;
      return { status: 'ambiguous', links, candidates: [{ language: 'zh', label: '中文', load: async () =>
        ({ status: 'found', subtitle: { name: '中文.srt', type: 'srt', content: SRT.replace('中文字幕', 'English only') } }) }] };
    } },
  });
  await connect({ autoDownloadSubtitles: true });
  state.source.push(sourceSubtitle('chinese', '影片.2026.zh-Hans.forced.srt'));
  const { assetId } = await save(movie);
  assert.equal(service.subtitleCoverage().has(movie.id), false);
  assert.equal(await entered.promise, true);
  const playing = service.onlineSubtitle(assetId, { owner });
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  const result = await playing;
  assert.equal(calls, 1);
  assert.deepEqual(result.links, links);
  const candidate = result.candidates[0];
  assert.equal((await service.chooseOnlineSubtitle(assetId, candidate.id, { owner: '5'.repeat(64) })).status, 'expired');
  assert.equal((await service.chooseOnlineSubtitle(assetId, candidate.id, { owner })).status, 'unavailable');
});

test('enhanced subtitle search validates exact Quark ranges, favours fingerprints and caches only the selected Chinese text', async t => {
  const owner = '4'.repeat(64), movie = { ...detail, source: 'quark-library', id: '1234567', type: 'movie' };
  const hit = name => ({ status: 'found', subtitle: { name, type: 'srt', content: SRT } });
  const automatic = hit('射手.srt'), ranges = [], calls = [];
  const { service, state, metadata, connect, save } = await fixture(t, {
    subtitleMetadata: async () => ({ ...movie, imdbId: 'tt1234567', englishTitle: 'Demo' }),
    rangeRequest: async (url, options) => {
      ranges.push({ url, options });
      return Object.assign(textReply('test'), { statusCode: 206, headers: { 'content-range': 'bytes 0-3/' + state.source[0].size } });
    },
    extendedSubtitles: {
      fingerprint: async (info, { readRange }) => {
        calls.push('fingerprint');
        const parts = await Promise.all([readRange(0, 3), readRange(0, 3)]);
        if (parts.every(bytes => bytes.toString() === 'test')) return automatic;
      },
      chinese: async ({ title, aliases }, access) => {
        calls.push([title, aliases.includes('Demo'), access.apiKey, access.readRange]);
        return { status: 'missing' };
      },
      subsense: async ({ imdbId }) => {
        calls.push(imdbId);
        return { ...hit('备用.srt'), selected: { label: '1080p', language: 'zh-Hans', load: async () => hit('备用.srt') } };
      },
    },
  });
  await connect();
  const { assetId } = await save(movie);
  assert.deepEqual(await service.onlineSubtitle(assetId), { status: 'unconfigured' });
  assert.equal(calls.length, 0);
  await service.configure({ autoDownloadSubtitles: true });
  const result = await service.onlineSubtitle(assetId, { owner });
  assert.deepEqual(result.subtitle, automatic.subtitle);
  assert.deepEqual(calls, ['fingerprint', [movie.title, true, undefined, undefined], 'tt1234567']);
  assert.equal(ranges.length, 2);
  assert.equal(state.calls.filter(call => call.path === '/file/download').length, 1);
  assert.equal(ranges[0].options.headers.range, 'bytes=0-3');
  assert.equal(ranges[0].options.followRedirects, false);
  assert.deepEqual((await service.settings()).subtitleServices.map(item => item.state), ['found', 'missing', 'found']);
  const candidate = result.candidates[0];
  assert.equal(candidate.provider, 'subsense');
  assert.equal((await service.chooseOnlineSubtitle(assetId, candidate.id, { owner: '0'.repeat(64) })).status, 'expired');
  assert.equal((await service.chooseOnlineSubtitle(assetId, candidate.id, { owner })).subtitle.name, '备用.srt');
  const cached = await service.onlineSubtitle(assetId);
  assert.equal(cached.cached, true);
  assert.equal(cached.subtitle.name, '备用.srt');
  assert.ok(!JSON.stringify([...metadata]).includes('中文字幕'));
  assert.equal(calls.length, 3);
});

test('invalid or untrusted range sources fail closed and machine translation ranks after existing Chinese providers', async t => {
  const movie = { ...detail, source: 'quark-library', id: '1234567', type: 'movie' };
  let mode, requests = 0, downloaded = 0;
  const { service, state, connect, save } = await fixture(t, {
    subtitleMetadata: async () => movie,
    rangeRequest: async () => {
      requests++;
      return Object.assign(textReply(mode === 'partial' ? 'bad' : 'test'), {
        statusCode: mode === 'full' ? 200 : 206, headers: { 'content-range': 'bytes 0-3/' + (state.source[0].size + (mode === 'size' ? 1 : 0)) } });
    },
    extendedSubtitles: {
      fingerprint: async (_, { readRange }) => {
        await readRange(0, mode === 'limit' ? 102400 : 3);
        downloaded++;
      },
      chinese: async () => ({ status: 'found', possibleMachineTranslation: true, subtitle: { name: '机翻.srt', type: 'srt', content: SRT } }),
    },
    publicSubtitleLookup: async () => mode === 'external' ? { status: 'missing' }
      : { status: 'found', subtitle: { name: '匹配.srt', type: 'srt', content: SRT } },
  });
  await connect();
  const { assetId } = await save(movie);
  await service.configure({ autoDownloadSubtitles: true });
  for (mode of ['full', 'partial', 'size', 'limit', 'external']) {
    if (mode === 'external') state.downloadUrl = 'https://foreign.example.com/video';
    const result = await service.onlineSubtitle(assetId, { refresh: true });
    assert.equal(result.subtitle?.name, mode === 'external' ? '机翻.srt' : '匹配.srt');
  }
  assert.equal(requests, 3);
  assert.equal(downloaded, 0);
});

test('verified subtitle choices are bound to the current session, registered asset and expiry', async t => {
  const owner = '1'.repeat(64), anotherOwner = '2'.repeat(64), key = 'a'.repeat(32);
  const { service, state, connect, save, metadata } = await fixture(t, {
    assrtSubtitleLookup: async (_info, { includeCandidates }) => {
      assert.equal(includeCandidates, true);
      return { status: 'ambiguous', candidates: [
        { label: '影片.2026.WEB-DL.简体', language: 'zh-Hans', async load({ apiKey }) {
          assert.equal(apiKey, key);
          return { status: 'found', subtitle: { name: 'ASSRT 简体字幕.srt', type: 'srt', content: SRT, url: 'https://private.example/' } };
        } },
        { label: 'https://private.example/subtitle?secret=1', language: 'zh-Hant', load: async () => ({ status: 'missing' }) },
      ] };
    },
  });
  await connect({ assrtApiKey: key });
  const { assetId } = await save(detail);
  const result = await service.onlineSubtitle(assetId, { owner });
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.candidates.length, 2);
  const [first, second] = result.candidates;
  assert.match(first.id, /^[a-f0-9]{32}$/);
  assert.deepEqual(first, { id: first.id, label: '影片.2026.WEB-DL.简体', language: 'zh-Hans', provider: 'assrt' });
  assert.equal(second.label, '字幕版本 2');
  assert.doesNotMatch(JSON.stringify(result), /https:|secret|load/);
  assert.deepEqual(await service.chooseOnlineSubtitle(assetId, first.id, { owner: anotherOwner }), { status: 'expired' });
  assert.deepEqual(await service.chooseOnlineSubtitle('0'.repeat(32), first.id, { owner }), { status: 'expired' });
  const file = state.files.find(row => row.fid === JSON.parse(metadata.get('quark-registry-v1')).assets[0].fid);
  file.size++;
  await assert.rejects(service.chooseOnlineSubtitle(assetId, first.id, { owner }), { status: 409 });
  file.size--;
  assert.deepEqual(await service.chooseOnlineSubtitle(assetId, first.id, { owner }), {
    status: 'found', subtitle: { name: 'ASSRT 简体字幕.srt', type: 'srt', content: SRT },
  });
  assert.deepEqual(await service.chooseOnlineSubtitle(assetId, second.id, { owner }), { status: 'missing' });
  state.clock += 300001;
  assert.deepEqual(await service.chooseOnlineSubtitle(assetId, first.id, { owner }), { status: 'expired' });
  const next = await service.onlineSubtitle(assetId, { owner });
  const refreshed = await service.onlineSubtitle(assetId, { owner });
  assert.deepEqual(await service.chooseOnlineSubtitle(assetId, next.candidates[0].id, { owner }), { status: 'expired' });
  await service.configure({ assrtApiKey: '' });
  assert.deepEqual(await service.chooseOnlineSubtitle(assetId, refreshed.candidates[0].id, { owner }), { status: 'expired' });
});

test('a standard selected-directory share reaches the tenth nested title and saves only the chosen video with its ASS sidecar', async t => {
  const { service, state, connect } = await fixture(t); await connect(); state.sourceTree = true;
  const wrapper = 'c'.repeat(32), target = 'e20b58b5eb2149adb4628ef1d33f195a', base = 'https://pan.quark.cn/s/10109ef3e449';
  const first = 'Fate_Grand_Carnival_1st_Season.BDRip.mkv', second = 'Fate_Grand_Carnival_2nd_Season.BDRip.mkv';
  state.source = [{ fid: wrapper, file_name: '总集', file: false, pdir_fid: '0' }, ...Array.from({ length: 13 }, (_, index) => ({ fid: index === 10 ? target : index.toString(16).padStart(32, '0'), file_name: index === 10 ? 'Fate Grand Carnival' : '其他系列' + index, file: false, pdir_fid: wrapper })), { ...sourceVideo('first', first, 3339492098), pdir_fid: target }, { ...sourceVideo('second', second, 3339492100), pdir_fid: target }, sourceSubtitle('ass', first.replace(/mkv$/, 'ass'), target, 42403), { ...sourceSubtitle('font', 'font.ttf', target), category: 4 }];
  const film = { ...detail, id: 'grand-carnival', title: 'Fate Grand Carnival', year: '2021', category: 'anime', quarkShares: [base + '#/list/share/' + target], lines: [{ episodes: [{ name: '1st Season' }, { name: '2nd Season' }] }] };
  const resources = await service.resources(film); assert.equal(resources.resources.length, 1); assert.equal(resources.resources[0].url, film.quarkShares[0]);
  const shareId = resources.resources[0].id, files = await service.files(film, { shareId }); assert.deepEqual(files.files.map(row => row.name), [first, second]); assert.equal(files.truncated, false);
  const saved = await service.prepare(film, { shareId, fileId: files.files[0].id }); assert.equal(saved.status, 'ready');
  assert.deepEqual((await service.subtitles(saved.assetId)).map(row => row.name), [first.replace(/mkv$/, 'ass')]);
  assert.deepEqual(state.calls.filter(call => call.path === '/share/sharepage/save').map(call => [call.body.fid_list[0], call.body.pdir_fid]), [['first', target], ['ass', target]]);
  assert.ok(state.calls.filter(call => call.path === '/share/sharepage/detail').every(call => new URL(call.value).searchParams.get('pdir_fid') === target)); assert.equal(state.saved, 2);
});

test('root and scoped resources have separate identities while the same selected cloud file reuses its saved asset', async t => {
  const { service, state, connect } = await fixture(t); await connect(); state.sourceTree = true; const target = 'a'.repeat(32), base = detail.quarkShares[0];
  state.source = [{ fid: target, file_name: '影片.2026', file: false, pdir_fid: '0' }, { ...sourceVideo(), pdir_fid: target }];
  const root = (await service.resources(detail)).resources[0], selected = (await service.files(detail, { shareId: root.id })).files[0];
  const saved = await service.prepare(detail, { shareId: root.id, fileId: selected.id }); assert.equal(saved.status, 'ready');
  const film = { ...detail, quarkShares: [base, base + '#/list/share/0', base + '#/list/share/' + target.toUpperCase()] };
  const resources = (await service.resources(film)).resources; assert.equal(resources.length, 2); assert.equal(resources.find(row => row.url === base).id, root.id);
  const scoped = resources.find(row => row.url.endsWith('/' + target)); assert.notEqual(scoped.id, root.id);
  const next = await service.files(film, { shareId: scoped.id }), reused = await service.prepare(film, { shareId: scoped.id, fileId: next.files[0].id });
  assert.equal(reused.assetId, saved.assetId); assert.equal(reused.reused, true); assert.equal(state.saved, 1);
});

test('different selected folders do not merge concurrent resource flights or overwrite sibling share IDs', async t => {
  const { service, state } = await fixture(t); state.sourceTree = true; const a = 'a'.repeat(32), b = 'b'.repeat(32), base = detail.quarkShares[0];
  state.source = [{ fid: a, file_name: 'A', file: false, pdir_fid: '0' }, { fid: b, file_name: 'B', file: false, pdir_fid: '0' }, { ...sourceVideo('one'), pdir_fid: a }, { ...sourceVideo('two'), pdir_fid: b }];
  const [first, second] = await Promise.all([a, b].map(folder => service.resources({ ...detail, quarkShares: [base + '#/list/share/' + folder] })));
  assert.equal(first.resources[0].url, base + '#/list/share/' + a); assert.equal(second.resources[0].url, base + '#/list/share/' + b); assert.notEqual(first.resources[0].id, second.resources[0].id);
});

test('sequential root and sibling-folder searches keep their provided resources in separate caches', async t => {
  const { service, state } = await fixture(t); state.sourceTree = true; const a = 'a'.repeat(32), b = 'b'.repeat(32), base = detail.quarkShares[0];
  state.source = [{ fid: a, file_name: 'A', file: false, pdir_fid: '0' }, { fid: b, file_name: 'B', file: false, pdir_fid: '0' }, { ...sourceVideo('one'), pdir_fid: a }, { ...sourceVideo('two'), pdir_fid: b }];
  const ids = new Map();
  for (const url of [base, base + '#/list/share/' + a, base + '#/list/share/' + b, base + '#/list/share/' + a, base + '#/list/share/0']) {
    const result = await service.resources({ ...detail, quarkShares: [url] }), expected = url.endsWith('/0') ? base : url;
    assert.deepEqual(result.resources.map(row => row.url), [expected]);
    if (ids.has(expected)) assert.equal(result.resources[0].id, ids.get(expected)); else ids.set(expected, result.resources[0].id);
  }
  assert.equal(ids.size, 3); assert.equal(state.searchCalls.length, 3);
});

test('pending polls and find-more keep the same scoped search cache while only an explicit more request refreshes', async t => {
  const { service, state } = await fixture(t), film = { ...detail, quarkShares: [] };
  const a = 'https://pan.quark.cn/s/feedaa111111', b = 'https://pan.quark.cn/s/feedbb222222';
  state.searchBody = JSON.stringify({ results: [{ title: '影片 2026', url: a }], pending: true, retryAfterMs: 500 });
  const initial = await service.resources(film); assert.deepEqual(initial.resources.map(row => row.url), [a]);
  state.searchBody = JSON.stringify({ results: [{ title: '影片 2026', url: b }], pending: true, retryAfterMs: 500 });
  const more = await service.resources(film, { webSearch: true }); assert.deepEqual(more.resources.map(row => row.url), [a, b]);
  state.searchBody = JSON.stringify({ results: [], pending: true, retryAfterMs: 500 });
  for (const options of [{ webSearch: true, poll: true }, { poll: true }]) assert.deepEqual((await service.resources(film, options)).resources.map(row => row.url), [a, b]);
  assert.deepEqual(state.searchCalls.map(call => call.options.forceRefresh), [false, true, false, false]);
  assert.deepEqual(state.searchCalls.map(call => call.options.poll === true), [false, false, true, true]);
});

test('passwords and selected folders survive provided and raw-text search links without merging unknown resources', async t => {
  const { service, state } = await fixture(t); state.sourceTree = true; const a = 'a'.repeat(32), b = 'b'.repeat(32), base = detail.quarkShares[0];
  state.source = [{ fid: a, file_name: 'A', file: false, pdir_fid: '0' }, { fid: b, file_name: 'B', file: false, pdir_fid: '0' }, { ...sourceVideo('one'), pdir_fid: a }, { ...sourceVideo('two'), pdir_fid: b }];
  const protectedFilm = { ...detail, quarkShares: [base + '?pwd=A1B2#/list/share/' + a.toUpperCase() + '/'] };
  const row = (await service.resources(protectedFilm)).resources[0]; assert.equal(row.url, base + '?pwd=A1B2#/list/share/' + a);
  await service.files(protectedFilm, { shareId: row.id }); assert.equal(state.calls.filter(call => call.path === '/share/sharepage/token').every(call => call.body.passcode === 'A1B2'), true);
  state.searchBody = JSON.stringify({ results: ['[条目](' + base + '#/list/share/' + a + ')', '[条目](' + base + '#/list/share/' + b + ')'] });
  const result = await service.resources({ ...detail, id: 'raw-scopes', quarkShares: [] });
  assert.deepEqual(result.unverified.map(item => item.url).sort(), [base + '#/list/share/' + a, base + '#/list/share/' + b].sort());
});

test('a candidate from another selected folder cannot be prepared under the wrong resource ID', async t => {
  const { service, state, connect } = await fixture(t); await connect(); state.sourceTree = true; const a = 'a'.repeat(32), b = 'b'.repeat(32), base = detail.quarkShares[0];
  state.source = [{ fid: a, file_name: 'A', file: false, pdir_fid: '0' }, { fid: b, file_name: 'B', file: false, pdir_fid: '0' }, { ...sourceVideo('one'), pdir_fid: a }, { ...sourceVideo('two'), pdir_fid: b }];
  const film = { ...detail, quarkShares: [base + '#/list/share/' + a, base + '#/list/share/' + b] }, rows = (await service.resources(film)).resources;
  const other = await service.files(film, { shareId: rows.find(row => row.url.endsWith('/' + b)).id });
  const result = await service.prepare(film, { shareId: rows.find(row => row.url.endsWith('/' + a)).id, fileId: other.files[0].id });
  assert.equal(result.status, 'error'); assert.match(result.reason, /所选单个视频已过期/); assert.equal(state.saved, 0); assert.equal(state.folders.size, 0);
});

test('malformed selected-directory fragments are rejected rather than silently using root', async t => {
  const { service, state } = await fixture(t), base = detail.quarkShares[0];
  for (const suffix of ['#/list/share/not-a-fid', '#/list/share/../', '#/list/share/' + 'a'.repeat(32) + '/child', '#/other/' + 'a'.repeat(32), '#/list/share/%2f']) {
    assert.deepEqual((await service.resources({ ...detail, quarkShares: [base + suffix] })).resources, []);
  }
  assert.equal(state.calls.length, 0); assert.equal(state.saved, 0);
});

test('a selected directory outside its share is hidden and never falls back to a valid root', async t => {
  const { service, state } = await fixture(t); state.sourceTree = true; const missing = 'b'.repeat(32), base = detail.quarkShares[0];
  const film = { ...detail, quarkShares: [base + '#/list/share/' + missing] }, result = await service.resources(film);
  assert.deepEqual(result.resources, []); assert.match(result.reason, /隐藏/);
  assert.deepEqual(state.calls.filter(call => call.path === '/share/sharepage/detail').map(call => new URL(call.value).searchParams.get('pdir_fid')), [missing]);
  const root = await service.resources({ ...detail, quarkShares: [base] }); assert.equal(root.resources.length, 1);
});

test('video and subtitle saves use the official fixed share host while account and task reads retain their origin', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); state.source.push(sourceSubtitle());
  const saved = await save(); assert.equal(saved.status, 'ready'); assert.equal((await service.subtitles(saved.assetId)).length, 1);
  const saves = state.calls.filter(call => call.path === '/share/sharepage/save'); assert.equal(saves.length, 2);
  for (const call of saves) { assert.equal(new URL(call.value).origin, 'https://drive-h.quark.cn'); assert.equal(call.options.headers.cookie, COOKIE); assert.equal(call.options.headers.referer, 'https://pan.quark.cn/'); assert.equal(call.options.followRedirects, false); assert.equal(new URL(call.value).searchParams.get('uc_param_str'), ''); }
  for (const call of state.calls.filter(call => call.path !== '/share/sharepage/save')) assert.equal(new URL(call.value).origin, 'https://drive.quark.cn');
});

test('share save final URL is verified against its fixed host without retrying uncertain responses', async t => {
  for (const mode of ['same-origin', 'account-origin', 'foreign-origin']) await t.test(mode, async t => {
    const { service, state, connect, select, metadata } = await fixture(t); await connect(); const selected = await select();
    state.beforeRequest = call => call.path === '/share/sharepage/save' ? reply({ task_id: 'unconfirmed-task' }, { finalUrl: (mode === 'same-origin' ? 'https://drive-h.quark.cn' : mode === 'account-origin' ? 'https://drive.quark.cn' : 'https://other.example') + '/1/clouddrive/share/sharepage/save' }) : undefined;
    const result = await service.prepare(detail, selected);
    assert.equal(result.status, mode === 'same-origin' ? 'pending' : 'error'); if (mode !== 'same-origin') assert.match(result.reason, /非官方目标/);
    await service.prepare(detail, selected); assert.equal(state.calls.filter(call => call.path === '/share/sharepage/save').length, 1);
    assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets[0].status, 'saving'); assert.equal(state.saved, 0);
  });
});

test('an explicit official self-share refusal uses a safe message and removes only the new refused video registration', async t => {
  const { service, state, connect, select, metadata } = await fixture(t); await connect(); const selected = await select();
  state.beforeRequest = call => call.path === '/share/sharepage/save' ? Object.assign(textReply(JSON.stringify({ code: 41017, status: 404, data: null, message: COOKIE + ' https://private.example/token' })), { statusCode: 404 }) : undefined;
  const result = await service.prepare(detail, selected);
  assert.deepEqual(result, { status: 'error', saved: false, reason: '无法转存自己分享的文件，请选择其他分享来源' });
  assert.equal(state.calls.filter(call => call.path === '/share/sharepage/save').length, 1); assert.equal(state.saved, 0); assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets.length, 0);
  assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
  state.beforeRequest = null; assert.equal((await service.prepare(detail, selected)).status, 'ready'); assert.equal(state.saved, 1);
});

test('ordinary, malformed or conflicting save errors preserve uncertain journals without repeating a save', async t => {
  for (const mode of ['ordinary-404', 'string-code', 'not-json', 'oversize', 'conflicting-task']) await t.test(mode, async t => {
    const { service, state, connect, select, metadata } = await fixture(t); await connect(); const selected = await select();
    const body = mode === 'not-json' ? '<html>unavailable</html>' : JSON.stringify({ code: mode === 'string-code' ? '41017' : mode === 'ordinary-404' ? 41011 : 41017, status: 404, message: mode === 'oversize' ? 'x'.repeat(64 * 1024) : COOKIE, data: mode === 'conflicting-task' ? { task_id: 'possible-save-task' } : null });
    state.beforeRequest = call => call.path === '/share/sharepage/save' ? Object.assign(textReply(body), { statusCode: 404 }) : undefined;
    const result = await service.prepare(detail, selected); assert.equal(result.status, 'error'); assert.ok(!result.reason.includes(COOKIE));
    if (mode !== 'conflicting-task') assert.doesNotMatch(result.reason, /自己分享/);
    assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets[0].status, 'saving');
    assert.equal((await service.prepare(detail, selected)).status, 'pending'); assert.equal(state.calls.filter(call => call.path === '/share/sharepage/save').length, 1);
    assert.equal(state.saved, 0); assert.deepEqual(state.deletes, []);
  });
});

test('an existing uncertain save is retained when a later request could return a self-share refusal', async t => {
  const { service, state, connect, select, metadata } = await fixture(t); await connect(); const selected = await select(); state.saveLost = true;
  assert.equal((await service.prepare(detail, selected)).status, 'error'); const before = JSON.parse(metadata.get('quark-registry-v1')).assets;
  state.beforeRequest = call => call.path === '/share/sharepage/save' ? reply(null, { code: 41017, status: 404, http: 404 }) : undefined;
  assert.equal((await service.prepare(detail, selected)).status, 'pending');
  assert.deepEqual(JSON.parse(metadata.get('quark-registry-v1')).assets, before); assert.equal(state.saved, 1); assert.equal(state.calls.filter(call => call.path === '/share/sharepage/save').length, 1);
});

test('a self-share subtitle refusal leaves its ready video playable without a false pending subtitle', async t => {
  const { service, state, connect, select, metadata } = await fixture(t); await connect(); state.source.push(sourceSubtitle()); const selected = await select();
  state.beforeRequest = call => call.path === '/share/sharepage/save' && call.body.fid_list[0] === 'caption' ? reply(null, { code: 41017, status: 404, http: 404 }) : undefined;
  const result = await service.prepare(detail, selected); assert.equal(result.status, 'ready'); assert.equal(result.saved, true); assert.match(result.subtitleReason, /无法转存自己分享的文件，请选择其他分享来源/);
  assert.equal(state.saved, 1); assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets[0].status, 'ready'); assert.deepEqual(await service.subtitles(result.assetId), []);
  assert.deepEqual(JSON.parse(metadata.get('quark-registry-v1')).assets[0].subtitles, []); assert.equal((await service.playback(result.assetId)).episode.type, 'hls'); assert.deepEqual(state.deletes, []);
});

test('authorization is rechecked after reading a bounded save refusal before changing any journal', async t => {
  const { service, state, connect, select, metadata } = await fixture(t); await connect(); const selected = await select(); let valid = true;
  state.beforeRequest = call => call.path === '/share/sharepage/save' ? Object.assign(Readable.from((async function* () { valid = false; yield JSON.stringify({ code: 41017, status: 404, data: null }); })()), { statusCode: 404, headers: {} }) : undefined;
  const result = await service.prepare(detail, { ...selected, valid: () => valid }); assert.equal(result.status, 'error'); assert.match(result.reason, /授权已失效/);
  assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets[0].status, 'saving'); assert.equal(state.saved, 0);
});

test('generic language subtitles require a completely listed single movie directory', async t => {
  for (const mode of ['two-movies', 'incomplete']) await t.test(mode, async t => {
    const { service, state, connect, select } = await fixture(t); await connect();
    state.source = [sourceVideo(), sourceSubtitle('generic', '简体.srt'), sourceSubtitle('same-name', '影片.2026.eng.srt')];
    if (mode === 'two-movies') state.source.push(sourceVideo('other', '其他电影.2026.mp4'));
    else state.beforeRequest = call => call.path === '/share/sharepage/detail' ? Object.assign(Readable.from([JSON.stringify({ code: 0, data: { list: state.source }, metadata: { _total: 200 } })]), { statusCode: 200, headers: {} }) : undefined;
    const selected = await select(); const saved = await service.prepare(detail, selected); assert.equal(saved.status, 'ready');
    assert.deepEqual((await service.subtitles(saved.assetId)).map(row => row.name), ['影片 (2026).eng.srt']);
    assert.equal(state.saved, 2);
  });
});

test('series subtitles match only the selected episode and season, including episode-only sidecars', async t => {
  const { service, state, connect, select } = await fixture(t); await connect();
  const series = { ...detail, title: '剧集', category: 'tv', season: 1, lines: [{ episodes: [{ name: '第01集' }, { name: '第02集' }] }] };
  state.source = [sourceVideo('one', '剧集.2026.S01E01.mkv'), sourceVideo('two', '剧集.2026.S01E02.mkv'), sourceSubtitle('right', '剧集.2026.S01E01.chs.srt'), sourceSubtitle('bare', 'S01E01.eng.ass'), sourceSubtitle('numeric', '01.srt'), sourceSubtitle('other-episode', '剧集.2026.S01E02.srt'), sourceSubtitle('other-season', '剧集.2026.S02E01.srt'), sourceSubtitle('other-show', '其他剧.2026.S01E01.srt'), sourceSubtitle('range', '剧集.2026.E01-E02.srt'), sourceSubtitle('generic', 'CHS.srt')];
  const selected = await select(series), saved = await service.prepare(series, { ...selected, episode: 0 });
  assert.equal(saved.status, 'ready'); assert.equal(selected.files.files.length, 2);
  assert.deepEqual((await service.subtitles(saved.assetId)).map(row => row.name), ['剧集 (2026) S01E01.chs.srt', '剧集 (2026) S01E01.eng.ass', '剧集 (2026) S01E01.srt']);
  assert.equal(state.saved, 4); assert.equal(state.calls.some(row => row.path === '/share/sharepage/save' && row.body.fid_list.includes('two')), false);
});

test('a mixed-show directory cannot lend episode-only subtitles to a selected series', async t => {
  const { service, state, connect, select } = await fixture(t); await connect();
  const series = { ...detail, title: '剧集', category: 'tv', season: 1, lines: [{ episodes: [{ name: '第01集' }, { name: '第02集' }] }] };
  state.source = [sourceVideo('one', '剧集.2026.S01E01.mkv'), sourceVideo('foreign', '其他剧.2026.S01E01.mkv'), sourceSubtitle('named', '剧集.2026.S01E01.chs.srt'), sourceSubtitle('unnamed', 'S01E01.srt'), sourceSubtitle('numeric', '01.srt')];
  const saved = await service.prepare(series, await select(series)); assert.equal(saved.status, 'ready');
  assert.deepEqual((await service.subtitles(saved.assetId)).map(row => row.name), ['剧集 (2026) S01E01.chs.srt']); assert.equal(state.saved, 2);
});

test('a different series with a prefix name cannot supply subtitles to a selected spinoff', async t => {
  const { service, state, connect, select } = await fixture(t); await connect();
  const series = { ...detail, title: 'Suits LA', category: 'tv', season: 1, lines: [{ episodes: [{ name: '第01集' }, { name: '第02集' }] }] };
  state.source = [sourceVideo('spinoff', 'Suits.LA.S01E01.1080p.mkv'), sourceVideo('original', 'Suits.S01E01.mkv'), sourceSubtitle('right', 'Suits.LA.S01E01.srt'), sourceSubtitle('right-year', 'Suits.LA.2026.S01E01.eng.srt'), sourceSubtitle('wrong', 'Suits.S01E01.srt')];
  const saved = await service.prepare(series, await select(series)); assert.equal(saved.status, 'ready');
  assert.deepEqual((await service.subtitles(saved.assetId)).map(row => row.name), ['Suits LA (2026) S01E01.srt', 'Suits LA (2026) S01E01.eng.srt']); assert.equal(state.saved, 3);
});

test('ready assets acquire newly discovered captions without saving their video again and survive restart', async t => {
  const { service, state, connect, save, select, options } = await fixture(t); await connect(); const saved = await save();
  assert.deepEqual(await service.subtitles(saved.assetId), []);
  state.source.push(sourceSubtitle()); const result = await service.prepare(detail, await select());
  assert.equal(result.assetId, saved.assetId); assert.equal(result.reused, true); assert.equal(state.saved, 2);
  const before = await service.subtitles(saved.assetId); await service.stop(); const restored = createQuark(options); t.after(() => restored.stop());
  assert.deepEqual(await restored.subtitles(saved.assetId), before); assert.equal(await restored.subtitle(saved.assetId, before[0].id), SRT);
});

test('subtitle capacity is counted independently without blocking a ready video or consuming additional video counts', async t => {
  const { service, state, connect, select, metadata } = await fixture(t); await connect({ maxDailyTransfers: 1, maxDailyBytes: 9 * 1024 * 1024 });
  state.source.push(sourceSubtitle()); const selected = await select(); let saved = await service.prepare(detail, selected);
  assert.equal(saved.status, 'ready'); assert.match(saved.subtitleReason, /容量上限/); assert.equal(state.saved, 1); assert.deepEqual(await service.subtitles(saved.assetId), []);
  await service.configure({ maxDailyBytes: 9 * 1024 * 1024 + 128 }); saved = await service.prepare(detail, selected);
  assert.equal(saved.status, 'ready'); assert.equal(saved.subtitleReason, undefined); assert.equal(state.saved, 2);
  assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets[0].subtitles[0].size, 128);
  await service.configure({ maxDailyTransfers: 100, maxDailyBytes: 10 * 1024 * 1024 }); state.source = [sourceVideo('next', '影片.2026.mp4', 1024 * 1024)];
  assert.match((await service.prepare(detail, await select())).reason, /容量上限/); assert.equal(state.saved, 2);
});

test('registry storage budget rejects new cloud saves before sending and preserves ready videos when captions cannot be registered', async t => {
  for (const kind of ['video', 'subtitle']) await t.test(kind, async t => {
    const { service, state, connect, save, metadata, options } = await fixture(t); await connect(); const saved = await save();
    const registry = JSON.parse(metadata.get('quark-registry-v1')); registry.lastCleanup = { padding: '' };
    registry.lastCleanup.padding = 'x'.repeat(2 * 1024 * 1024 - JSON.stringify(registry).length - 512);
    metadata.set('quark-registry-v1', JSON.stringify(registry)); await service.stop();
    const restored = createQuark(options); t.after(() => restored.stop());
    state.source = kind === 'video' ? [sourceVideo('next')] : [sourceVideo(), sourceSubtitle()];
    const shareId = (await restored.resources(detail)).resources[0].id;
    const fileId = (await restored.files(detail, { shareId })).files[0].id;
    const result = await restored.prepare(detail, { shareId, fileId });
    assert.equal(result.status, kind === 'video' ? 'error' : 'ready'); assert.match(kind === 'video' ? result.reason : result.subtitleReason, /登记容量已满/);
    assert.equal(state.saved, 1); assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets.length, 1);
    assert.ok(metadata.get('quark-registry-v1').length <= 2 * 1024 * 1024);
    if (kind === 'subtitle') { assert.equal(result.assetId, saved.assetId); assert.deepEqual(await restored.subtitles(saved.assetId), []); }
  });
});

test('new transferred movies and language sidecars are named together without losing original color identity', async t => {
  const { service, state, connect, select, metadata, userFile } = await fixture(t); await connect();
  const original = '影片.2026.2160p.DV.mkv';
  state.source = [sourceVideo('film', original), sourceSubtitle('chs', original.replace(/mkv$/, 'chs.srt')), sourceSubtitle('eng', 'English.ass')];
  const selection = await select(), saved = await service.prepare(detail, selection);
  assert.equal(saved.name, '影片 (2026).mkv'); assert.equal(saved.renameReason, undefined);
  assert.deepEqual((await service.subtitles(saved.assetId)).map(row => row.name), ['影片 (2026).chs.srt', '影片 (2026).English.ass']);
  assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets[0].sourceName, original);
  assert.equal(state.source[0].file_name, original); assert.equal(userFile.file_name, '用户原有影片.mp4');
  const renamed = state.calls.filter(row => row.path === '/file/rename'); assert.equal(renamed.length, 3); assert.ok(renamed.every(row => row.body.fid.startsWith('saved-')));
  const reused = await service.prepare(detail, selection); assert.equal(reused.name, saved.name); assert.equal(state.saved, 3);
  assert.equal(state.calls.filter(row => row.path === '/file/rename').length, 3);
  state.playError = true; assert.equal((await service.playback(saved.assetId)).episode.colorSpace, 'dolby-vision');
});

test('new episode names require consistent season and episode metadata and preserve missing-year originals', async t => {
  for (const mode of ['complete', 'conflicting-season', 'missing-year']) await t.test(mode, async t => {
    const { service, state, connect, save } = await fixture(t); await connect();
    const original = `剧集.2026.S${mode === 'conflicting-season' ? '01' : '02'}E01.1080p.mkv`;
    const film = { ...detail, title: '剧集第二季', year: mode === 'missing-year' ? '' : 2026, type: 'series', category: 'tv', season: 2, lines: [{ episodes: [{ name: '第1集' }] }] };
    state.source = [sourceVideo('episode', original)]; if (mode === 'complete') state.source.push(sourceSubtitle('chs', 'S02E01.chs.srt'));
    const saved = await save(film); assert.equal(saved.status, 'ready');
    assert.equal(saved.name, mode === 'complete' ? '剧集 (2026) S02E01.mkv' : original);
    if (mode === 'complete') assert.deepEqual((await service.subtitles(saved.assetId)).map(row => row.name), ['剧集 (2026) S02E01.chs.srt']);
    else assert.equal(state.calls.filter(row => row.path === '/file/rename').length, 0);
  });
});

test('rename collisions preserve another file and assign a readable version without another transfer', async t => {
  const { service, state, connect, save } = await fixture(t); await connect({ cleanupEnabled: true });
  state.beforeRequest = call => { if (call.path === '/share/sharepage/save') state.files.push({ ...sourceVideo('existing-user-copy', '影片 (2026).mp4'), account: 'A', pdir_fid: state.folders.get('A').fid }); };
  const saved = await save(); assert.equal(saved.status, 'ready'); assert.equal(saved.name, '影片 (2026) [版本 2].mp4'); assert.equal(saved.renameReason, undefined);
  assert.equal(state.calls.filter(row => row.path === '/file/rename').length, 1);
  const again = await save(); assert.equal(again.assetId, saved.assetId); assert.equal(again.name, saved.name); assert.equal(state.saved, 1);
  assert.equal(state.calls.filter(row => row.path === '/file/rename').length, 1);
  await service.progress(saved.assetId, { position: 100, duration: 100, ended: true }); state.clock += 8 * DAY;
  assert.equal((await service.cleanup()).deleted, 1); assert.ok(state.files.some(row => row.fid === 'existing-user-copy'));
});

test('failed or lost rename acknowledgements never duplicate transfers and only accept the verified new name', async t => {
  for (const mode of ['refused', 'lost-reply', 'verification-lost']) await t.test(mode, async t => {
    const { service, state, connect, select, metadata } = await fixture(t); await connect(); let pendingCheck = false;
    state.beforeRequest = call => {
      if (call.path === '/file/rename') {
        if (mode === 'refused') return reply(null, { code: 500, status: 500 });
        state.files.find(row => row.fid === call.body.fid).file_name = call.body.file_name;
        pendingCheck = mode === 'verification-lost'; throw new Error('uncertain rename acknowledgement ' + COOKIE);
      }
      if (pendingCheck && call.path === '/file/sort') { pendingCheck = false; throw new Error('one unavailable verification'); }
    };
    const selected = await select(), saved = await service.prepare(detail, selected); assert.equal(saved.status, 'ready');
    assert.equal(saved.name, mode === 'lost-reply' ? '影片 (2026).mp4' : '影片.2026.mp4');
    if (mode !== 'lost-reply') { assert.match(saved.renameReason, /自动命名未完成/); assert.ok(!saved.renameReason.includes(COOKIE)); }
    await service.playback(saved.assetId);
    const again = await service.prepare(detail, selected); assert.equal(again.status, 'ready'); assert.equal(state.saved, 1);
    assert.equal(again.name, mode === 'refused' ? '影片.2026.mp4' : '影片 (2026).mp4');
    assert.equal(state.calls.filter(row => row.path === '/file/rename').length, 1);
    assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets[0].renameTo, mode === 'refused' ? '影片 (2026).mp4' : undefined);
  });
});

test('verified legacy videos and registered captions receive names without another transfer', async t => {
  const { service, state, connect, select, metadata, options, userFile } = await fixture(t); await connect(); state.source.push(sourceSubtitle()); const selected = await select(); await service.prepare(detail, selected);
  await service.stop();
  const registry = JSON.parse(metadata.get('quark-registry-v1')), asset = registry.assets[0]; asset.name = '影片.2026.mp4'; delete asset.sourceName; delete asset.renameBase;
  for (const caption of asset.subtitles) { caption.name = '影片.2026.chs.srt'; delete caption.renameBase; delete caption.sourceName; state.files.find(row => row.fid === caption.fid).file_name = caption.name; }
  metadata.set('quark-registry-v1', JSON.stringify(registry)); state.files.find(row => row.fid === registry.assets[0].fid).file_name = registry.assets[0].name;
  const restarted = createQuark(options); t.after(() => restarted.stop());
  const resource = (await restarted.resources(detail)).resources[0], listing = await restarted.files(detail, { shareId: resource.id });
  const calls = state.calls.filter(row => row.path === '/file/rename').length;
  const again = await restarted.prepare(detail, { shareId: resource.id, fileId: listing.files[0].id });
  assert.equal(again.status, 'ready'); assert.equal(again.name, '影片 (2026).mp4'); assert.equal(state.saved, 2);
  assert.deepEqual((await restarted.subtitles(again.assetId)).map(row => row.name), ['影片 (2026).chs.srt']);
  assert.equal(state.calls.filter(row => row.path === '/file/rename').length, calls + 2); assert.equal(userFile.file_name, '用户原有影片.mp4');
});

test('explicit animated movies and movies without years get readable names without fabricated metadata', async t => {
  for (const year of ['2026', '']) await t.test(year || 'unknown year', async t => {
    const { state, connect, save } = await fixture(t); await connect();
    const film = { ...detail, title: '八仙！', type: 'movie', category: 'anime', year };
    state.source = [sourceVideo('animation', 'All.Wishes.Come.True.2026.2160p.WEB-DL.HQ.H265.SDR.10bit.60fps.DTS5.1.13Audios.mkv')];
    const saved = await save(film);
    assert.equal(saved.status, 'ready'); assert.equal(saved.name, `八仙!${year ? ' (2026)' : ''}.mkv`);
    assert.equal(state.saved, 1);
  });
});

test('two shares of the same movie keep distinct stable video and language-caption names', async t => {
  const { service, state, connect, metadata } = await fixture(t); await connect();
  const film = { ...detail, quarkShares: [...detail.quarkShares, 'https://pan.quark.cn/s/second123456'] };
  const resources = (await service.resources(film)).resources; assert.equal(resources.length, 2);
  const saved = [];
  for (const [index, resource] of resources.entries()) {
    const original = `影片.2026.${index ? '1080p' : '2160p'}.SDR.mkv`;
    state.source = [sourceVideo('video-' + index, original), sourceSubtitle('caption-' + index, original.replace(/mkv$/, 'chs.srt'))];
    const files = await service.files(film, { shareId: resource.id });
    const options = { shareId: resource.id, fileId: files.files[0].id };
    const item = await service.prepare(film, options); saved.push(item);
    const stem = `影片 (2026)${index ? ' [版本 2]' : ''}`;
    assert.equal(item.name, stem + '.mkv');
    assert.deepEqual((await service.subtitles(item.assetId)).map(row => row.name), [stem + '.chs.srt']);
    const again = await service.prepare(film, options); assert.equal(again.assetId, item.assetId); assert.equal(again.name, item.name);
  }
  assert.notEqual(saved[0].assetId, saved[1].assetId); assert.equal(state.saved, 4);
  assert.equal(state.calls.filter(row => row.path === '/file/rename').length, 4);
  const registry = JSON.parse(metadata.get('quark-registry-v1'));
  assert.equal(registry.assets[1].renameBase, '影片 (2026).mkv');
});

test('version allocation skips unregistered occupied names and preserves its plan on later retries', async t => {
  const { service, state, connect, select } = await fixture(t); await connect();
  state.beforeRequest = call => {
    if (call.path === '/share/sharepage/save') for (const [index, fileName] of ['影片 (2026).mp4', '影片 (2026) [版本 2].MP4'].entries()) state.files.push({ ...sourceVideo('private-' + index, fileName), account: 'A', pdir_fid: state.folders.get('A').fid });
  };
  const selected = await select(), saved = await service.prepare(detail, selected);
  assert.equal(saved.name, '影片 (2026) [版本 3].mp4');
  const privateFiles = state.files.filter(row => row.fid.startsWith('private-'));
  assert.deepEqual(privateFiles.map(row => row.file_name), ['影片 (2026).mp4', '影片 (2026) [版本 2].MP4']);
  state.files = state.files.filter(row => !row.fid.startsWith('private-')); state.beforeRequest = null;
  const again = await service.prepare(detail, selected);
  assert.equal(again.name, saved.name); assert.equal(state.saved, 1);
  assert.equal(state.calls.filter(row => row.path === '/file/rename').length, 1);
});

test('pending transfer naming plans reserve their names before a second version finishes', async t => {
  const { service, state, connect, select } = await fixture(t); await connect();
  state.source = [sourceVideo('first-version', '影片.2026.2160p.mkv')]; state.pending = true;
  const first = await select(); assert.equal((await service.prepare(detail, first)).status, 'pending');
  state.source = [sourceVideo('second-version', '影片.2026.1080p.mkv')]; state.pending = false;
  const second = await select(), readySecond = await service.prepare(detail, second);
  assert.equal(readySecond.name, '影片 (2026) [版本 2].mkv');
  const readyFirst = await service.prepare(detail, first);
  assert.equal(readyFirst.name, '影片 (2026).mkv'); assert.equal(state.saved, 2);
  assert.equal((await service.prepare(detail, second)).name, readySecond.name);
});

test('an externally occupied rename target never authorizes another transfer or an overwrite retry', async t => {
  const { service, state, connect, select } = await fixture(t); await connect();
  state.beforeRequest = call => {
    if (call.path === '/file/rename') {
      state.files.push({ ...sourceVideo('private-race', call.body.file_name), account: 'A', pdir_fid: state.folders.get('A').fid });
      return reply(null, { code: 500, status: 409 });
    }
  };
  const selected = await select(), saved = await service.prepare(detail, selected);
  assert.equal(saved.status, 'ready'); assert.match(saved.renameReason, /自动命名未完成/);
  const again = await service.prepare(detail, selected);
  assert.equal(again.status, 'ready'); assert.equal(again.name, '影片.2026.mp4'); assert.equal(state.saved, 1);
  assert.equal(state.files.find(row => row.fid === 'private-race').file_name, '影片 (2026).mp4');
  assert.equal(state.calls.filter(row => row.path === '/file/rename').length, 1);
});

test('a temporarily stale post-rename listing retains the journal until the actual new name appears', async t => {
  for (const acknowledgement of ['success', 'lost']) await t.test(acknowledgement, async t => {
    const { service, state, connect, save, metadata } = await fixture(t); await connect(); let stale;
    state.beforeRequest = call => {
      if (call.path === '/file/rename') {
        const file = state.files.find(row => row.fid === call.body.fid); stale = { ...file }; file.file_name = call.body.file_name;
        if (acknowledgement === 'lost') throw new Error('lost rename acknowledgement');
        return reply({});
      }
      if (stale && call.path === '/file/sort' && new URL(call.value).searchParams.get('pdir_fid') === stale.pdir_fid) {
        const previous = stale; stale = undefined; return reply({ list: state.files.map(row => row.fid === previous.fid ? previous : row) });
      }
    };
    const saved = await save(); assert.equal(saved.status, 'ready'); assert.equal(saved.name, '影片.2026.mp4');
    assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets[0].renameAttempted, true);
    await service.playback(saved.assetId);
    const asset = JSON.parse(metadata.get('quark-registry-v1')).assets[0]; assert.equal(asset.name, '影片 (2026).mp4'); assert.equal(asset.renameTo, undefined);
    assert.equal(state.saved, 1); assert.equal(state.calls.filter(row => row.path === '/file/rename').length, 1);
  });
});

test('subtitle refresh reconciles stale video and caption rename journals without another prepare or mutation', async t => {
  const { service, state, connect, save, metadata } = await fixture(t); await connect(); state.source.push(sourceSubtitle()); let stale;
  state.beforeRequest = call => {
    if (call.path === '/file/rename') { const file = state.files.find(row => row.fid === call.body.fid); stale = { ...file }; file.file_name = call.body.file_name; return reply({}); }
    if (stale && call.path === '/file/sort' && new URL(call.value).searchParams.get('pdir_fid') === stale.pdir_fid) { const previous = stale; stale = undefined; return reply({ list: state.files.map(row => row.fid === previous.fid ? previous : row) }); }
  };
  const saved = await save(); assert.equal(saved.status, 'ready'); assert.match(saved.renameReason, /自动命名未完成/);
  const rows = await service.subtitles(saved.assetId); assert.deepEqual(rows.map(row => row.name), ['影片 (2026).chs.srt']);
  assert.equal(await service.subtitle(saved.assetId, rows[0].id), SRT);
  const asset = JSON.parse(metadata.get('quark-registry-v1')).assets[0]; assert.equal(asset.name, '影片 (2026).mp4'); assert.equal(asset.renameReason, undefined);
  assert.equal(asset.renameTo, undefined); assert.equal(asset.subtitles[0].renameTo, undefined);
  assert.equal(state.saved, 2); assert.equal(state.calls.filter(row => row.path === '/file/rename').length, 2);
});

test('revoking a rename response leaves a verifiable journal and never authorizes another save', async t => {
  const { service, state, connect, select, metadata } = await fixture(t); await connect(); const selected = await select(); let valid = true;
  state.beforeRequest = call => { if (call.path === '/file/rename') { state.files.find(row => row.fid === call.body.fid).file_name = call.body.file_name; valid = false; return reply({}); } };
  const canceled = await service.prepare(detail, { ...selected, valid: () => valid }); assert.equal(canceled.status, 'error');
  const pending = JSON.parse(metadata.get('quark-registry-v1')).assets[0]; assert.equal(pending.name, '影片.2026.mp4'); assert.equal(pending.renameAttempted, true);
  valid = true; const resumed = await service.prepare(detail, { ...selected, valid: () => valid }); assert.equal(resumed.status, 'ready'); assert.equal(resumed.name, '影片 (2026).mp4');
  assert.equal(state.saved, 1); assert.equal(state.calls.filter(row => row.path === '/file/rename').length, 1);
});

test('a rename acknowledgement cannot adopt a moved, resized or nonvideo object', async t => {
  for (const change of ['parent', 'size', 'type']) await t.test(change, async t => {
    const { service, state, connect, save } = await fixture(t); await connect();
    state.beforeRequest = call => { if (call.path === '/file/rename') { const file = state.files.find(row => row.fid === call.body.fid); file.file_name = call.body.file_name; if (change === 'parent') file.pdir_fid = 'user-folder'; else if (change === 'size') file.size++; else file.file = false; return reply({}); } };
    const saved = await save(); assert.equal(saved.status, 'ready'); assert.match(saved.renameReason, /自动命名未完成/);
    await assert.rejects(service.playback(saved.assetId), cause => cause.status === 409); assert.equal(state.saved, 1); assert.deepEqual(state.deletes, []);
  });
});

test('pending or uncertain caption acknowledgements retain a playable video and never repeat a save', async t => {
  for (const mode of ['pending', 'lost-reply']) await t.test(mode, async t => {
    const { service, state, connect, select, metadata } = await fixture(t); await connect(); state.source.push(sourceSubtitle());
    let pending = true;
    state.beforeRequest = call => {
      if (mode === 'lost-reply' && call.path === '/share/sharepage/save' && call.body.fid_list[0] === 'caption') throw new Error('uncertain acknowledgement');
      if (mode === 'pending' && call.path === '/task' && new URL(call.value).searchParams.get('task_id') === 'task-2' && pending) return reply({ status: 1 });
    };
    const selected = await select(), saved = await service.prepare(detail, selected); assert.equal(saved.status, 'ready'); assert.match(saved.subtitleReason, /字幕未全部就绪/);
    assert.deepEqual(await service.subtitles(saved.assetId), []); pending = false;
    const again = await service.prepare(detail, selected); assert.equal(again.status, 'ready');
    const attempts = state.calls.filter(row => row.path === '/share/sharepage/save' && row.body.fid_list[0] === 'caption'); assert.equal(attempts.length, 1);
    assert.equal((await service.subtitles(saved.assetId)).length, mode === 'pending' ? 1 : 0);
    assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets[0].subtitles[0].status, mode === 'pending' ? 'ready' : 'saving');
  });
});

test('refresh alone finishes an acknowledged pending caption and concurrent reads never save or rename it twice', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); state.source.push(sourceSubtitle()); let pending = true;
  state.beforeRequest = call => call.path === '/task' && new URL(call.value).searchParams.get('task_id') === 'task-2' && pending ? reply({ status: 1 }) : undefined;
  const saved = await save(); assert.equal(saved.status, 'ready'); assert.match(saved.subtitleReason, /字幕未全部就绪/); pending = false;
  const taskReads = state.calls.filter(row => row.path === '/task').length;
  const lists = await Promise.all([service.subtitles(saved.assetId), service.subtitles(saved.assetId)]);
  assert.equal(lists[0].length, 1); assert.deepEqual(lists[0], lists[1]); assert.equal(lists[0][0].name, '影片 (2026).chs.srt');
  assert.equal(await service.subtitle(saved.assetId, lists[0][0].id), SRT); await service.subtitles(saved.assetId);
  assert.equal(state.calls.filter(row => row.path === '/task').length, taskReads + 1);
  assert.equal(state.calls.filter(row => row.path === '/file/rename' && row.body.fid === 'saved-2').length, 1); assert.equal(state.saved, 2);
});

test('refresh rejects wrong pending-task files without hiding another ready caption or repeating a save', async t => {
  for (const wrong of ['video-fid', 'unlisted-fid', 'size']) await t.test(wrong, async t => {
    const { service, state, connect, save } = await fixture(t); await connect(); state.source.push(sourceSubtitle('ready', '影片.2026.eng.srt'), sourceSubtitle('pending', '影片.2026.chs.srt')); let phase = 'pending';
    state.beforeRequest = call => {
      if (call.path !== '/task' || new URL(call.value).searchParams.get('task_id') !== 'task-3') return;
      if (phase === 'pending') return reply({ status: 1 });
      if (phase === 'wrong' && wrong !== 'size') return reply({ save_as: { save_as_select_top_fids: [wrong === 'video-fid' ? 'saved-1' : 'unlisted-file'] } });
    };
    const saved = await save(); assert.equal(saved.status, 'ready'); phase = 'wrong';
    if (wrong === 'size') state.files.find(row => row.fid === 'saved-3').size++;
    assert.deepEqual((await service.subtitles(saved.assetId)).map(row => row.name), ['影片 (2026).eng.srt']);
    assert.equal(state.calls.filter(row => row.path === '/file/download').length, 0); assert.equal(state.saved, 3);
    phase = 'correct'; if (wrong === 'size') state.files.find(row => row.fid === 'saved-3').size--;
    const rows = await service.subtitles(saved.assetId); assert.equal(rows.length, 2); assert.equal(await service.subtitle(saved.assetId, rows[1].id), SRT); assert.equal(state.saved, 3);
  });
});

test('refresh cancellation after a pending-task response cannot adopt or rename the caption', async t => {
  const { service, state, connect, save, metadata } = await fixture(t); await connect(); state.source.push(sourceSubtitle());
  state.beforeRequest = call => call.path === '/task' && new URL(call.value).searchParams.get('task_id') === 'task-2' ? reply({ status: 1 }) : undefined;
  const saved = await save(); let valid = true, enter, release; const entered = new Promise(resolve => { enter = resolve; });
  state.beforeRequest = async call => { if (call.path === '/task' && new URL(call.value).searchParams.get('task_id') === 'task-2') { enter(); await new Promise(resolve => { release = resolve; }); return reply({ save_as: { save_as_select_top_fids: ['saved-2'] } }); } };
  const listing = service.subtitles(saved.assetId, { valid: () => valid }); await entered; valid = false; release();
  await assert.rejects(listing, cause => cause.status === 409);
  assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets[0].subtitles[0].status, 'saving');
  assert.equal(state.calls.filter(row => row.path === '/file/rename' && row.body.fid === 'saved-2').length, 0);
  state.beforeRequest = undefined; assert.equal((await service.subtitles(saved.assetId)).length, 1); assert.equal(state.saved, 2);
});

test('subtitle text decoding supports UTF8, UTF16 BOM and GB18030 without exposing cloud credentials', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); state.source.push(sourceSubtitle()); const saved = await save(), [row] = await service.subtitles(saved.assetId);
  const utf16 = Buffer.from(SRT, 'utf16le');
  for (const bytes of [Buffer.from(SRT), Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(utf16).swap16()]), Buffer.concat([Buffer.from('1\n00:00:01,000 --> 00:00:03,000\n'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xd7, 0xd6, 0xc4, 0xbb]), Buffer.from('\n')])]) {
    state.subtitleBody = bytes; assert.equal(await service.subtitle(saved.assetId, row.id), SRT);
  }
  const download = state.calls.find(call => call.path === '/file/download'); assert.deepEqual(download.body.fids, ['saved-2']);
  assert.equal(state.calls.filter(call => call.value.startsWith('https://subtitle.quark.cn')).every(call => call.options.headers.cookie === COOKIE), true);
});

test('refresh discovers later same-video subtitles without adopting them for transfers or cleanup', async t => {
  const { service, state, connect, save, metadata } = await fixture(t); await connect({ cleanupEnabled: true });
  const saved = await save(), parent = state.folders.get('A').fid;
  assert.deepEqual(await service.subtitles(saved.assetId), []);
  for (const [fid, filename] of [['later-srt', '影片.2026.chs.srt'], ['later-vtt', '影片.2026.en.vtt'], ['later-ass', '影片.2026.cht.ass']]) state.files.push({ ...sourceSubtitle(fid, filename, parent), account: 'A' });
  state.files.push({ ...sourceSubtitle('unrelated-caption', '另一影片.2026.srt', parent), account: 'A' });
  const rows = await service.subtitles(saved.assetId);
  assert.deepEqual(rows.map(row => row.type), ['srt', 'vtt', 'ass']);
  assert.ok(rows.every(row => /^[a-f0-9]{32}$/.test(row.id) && !('fid' in row) && !('url' in row)));
  for (const row of rows) {
    state.subtitleBody = row.type === 'srt' ? SRT : row.type === 'vtt' ? 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n中文\n' : '[Script Info]\n[Events]\nFormat: Layer, Start, End, Style, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,中文\n';
    assert.equal(await service.subtitle(saved.assetId, row.id), state.subtitleBody);
  }
  assert.equal(state.saved, 1);
  assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets[0].subtitles, undefined);
  await service.progress(saved.assetId, { position: 100, duration: 100, ended: true }); state.clock += 8 * DAY;
  assert.equal((await service.cleanup()).deleted, 1);
  assert.deepEqual(state.deletes, ['saved-1']);
  assert.ok(state.files.some(row => row.fid === 'later-srt'));
  assert.ok(state.files.some(row => row.fid === 'unrelated-caption'));
});

test('owned subtitle subdirectories are scoped to the current video and attachment identity is revalidated', async t => {
  const { service, state, connect, save } = await fixture(t); await connect();
  const saved = await save(), parent = state.folders.get('A').fid;
  state.files.push({ fid: 'later-subs', file_name: '字幕', file: false, pdir_fid: parent, account: 'A' },
    { ...sourceSubtitle('late-child', '影片.2026.chs.srt', 'later-subs'), account: 'A' },
    { ...sourceSubtitle('outside-caption', '影片.2026.chs.srt', 'user-folder'), account: 'A' });
  const [caption] = await service.subtitles(saved.assetId); assert.ok(caption);
  assert.equal(await service.subtitle(saved.assetId, caption.id), SRT);
  state.files.find(row => row.fid === 'late-child').file_name = '另一影片.srt';
  await assert.rejects(service.subtitle(saved.assetId, caption.id), cause => cause.status === 404);
  assert.deepEqual(await service.subtitles(saved.assetId), []);
  assert.equal(state.calls.filter(call => call.path === '/file/download').length, 1);
});

test('a stale registered subtitle cannot block a valid later addition or be re-adopted under its changed name', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); state.source.push(sourceSubtitle());
  const saved = await save(), [old] = await service.subtitles(saved.assetId), parent = state.folders.get('A').fid;
  state.files.find(row => row.fid === 'saved-2').file_name = '影片.2026.en.srt';
  state.files.push({ ...sourceSubtitle('later-caption', '影片.2026.cht.srt', parent), account: 'A' });
  const rows = await service.subtitles(saved.assetId); assert.equal(rows.length, 1); assert.equal(rows[0].name, '影片.2026.cht.srt');
  await assert.rejects(service.subtitle(saved.assetId, old.id), /无法核验/);
  assert.equal(await service.subtitle(saved.assetId, rows[0].id), SRT);
});

test('later episode-only sidecars require an unambiguous current episode in the owned directory', async t => {
  const { service, state, connect, save } = await fixture(t); await connect();
  const film = { ...detail, title: '剧集', category: 'tv', type: 'series', lines: [{ episodes: [{ name: '第1集' }] }] };
  state.source = [sourceVideo('episode-one', '剧集.S01E01.mkv')];
  const saved = await save(film), parent = state.folders.get('A').fid;
  state.files.push({ ...sourceSubtitle('episode-only', 'E01.chs.srt', parent), account: 'A' }, { ...sourceSubtitle('wrong-season', '剧集.S02E01.srt', parent), account: 'A' });
  assert.deepEqual((await service.subtitles(saved.assetId)).map(row => row.name), ['E01.chs.srt']);
  state.files.push({ ...sourceVideo('other-show', '另一剧.S01E01.mkv'), pdir_fid: parent, account: 'A' });
  assert.deepEqual(await service.subtitles(saved.assetId), []);
  state.files.push({ ...sourceSubtitle('named-current', '剧集.S01E01.chs.srt', parent), account: 'A' });
  assert.deepEqual((await service.subtitles(saved.assetId)).map(row => row.name), ['剧集.S01E01.chs.srt']);
});

test('subtitle retrieval rejects hidden movies, foreign IDs, renamed files, HTML and oversized text', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); state.source.push(sourceSubtitle()); const saved = await save(), [row] = await service.subtitles(saved.assetId);
  const calls = state.calls.length; await assert.rejects(service.subtitles(saved.assetId, { visible: () => { throw Object.assign(new Error('hidden'), { status: 403 }); } }), cause => cause.status === 403); assert.equal(state.calls.length, calls);
  await assert.rejects(service.subtitle(saved.assetId, 'user-file'), cause => cause.status === 404);
  const record = state.files.find(file => file.fid === 'saved-2'); record.file_name = '用户改名.srt'; await assert.rejects(service.subtitle(saved.assetId, row.id), /无法核验/); record.file_name = row.name;
  for (const body of ['<html><body>登录</body></html>', 'not subtitles', Buffer.alloc(2 * 1024 * 1024 + 1, 97)]) { state.subtitleBody = body; await assert.rejects(service.subtitle(saved.assetId, row.id), /字幕|网页|2 MiB/); }
});

test('subtitle permissions are rechecked after download and account changes invalidate old associations', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); state.source.push(sourceSubtitle()); const saved = await save(), [row] = await service.subtitles(saved.assetId);
  let valid = true; state.beforeRequest = call => { if (call.value.startsWith('https://subtitle.quark.cn')) valid = false; };
  await assert.rejects(service.subtitle(saved.assetId, row.id, { valid: () => valid }), /授权已失效/);
  let visible = true; state.beforeRequest = call => { if (call.value.startsWith('https://subtitle.quark.cn')) visible = false; };
  await assert.rejects(service.subtitle(saved.assetId, row.id, { visible: () => { if (!visible) throw Object.assign(new Error('hidden'), { status: 403 }); } }), cause => cause.status === 403);
  state.beforeRequest = null; await service.configure({ cookie: COOKIE_B });
  await assert.rejects(service.subtitle(saved.assetId, row.id), cause => cause.status === 404);
});

test('revocation during subtitle transfer cancels the response without saving any additional files', async t => {
  const { service, state, connect, select, metadata } = await fixture(t); await connect(); state.source.push(sourceSubtitle('first'), sourceSubtitle('second', '影片.2026.eng.srt'));
  const selected = await select(); let valid = true;
  state.beforeRequest = call => { if (call.path === '/share/sharepage/save' && call.body.fid_list[0] === 'first') valid = false; };
  const result = await service.prepare(detail, { ...selected, valid: () => valid }); assert.equal(result.status, 'error'); assert.match(result.reason, /授权已失效/);
  assert.equal(state.saved, 2); assert.equal(state.calls.some(call => call.path === '/share/sharepage/save' && call.body.fid_list[0] === 'second'), false);
  assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets[0].status, 'ready');
});

test('subtitle-only children beyond the video traversal depth are scoped to the selected season', async t => {
  const { service, state, connect, select } = await fixture(t); await connect(); state.sourceTree = true;
  const series = { ...detail, title: '剧集', category: 'tv', season: 2, lines: [{ episodes: [{ name: '第01集' }, { name: '第02集' }] }] };
  state.source = [{ fid: 'show', file_name: '剧集.2026', file: false, pdir_fid: '0' }, { fid: 'season', file_name: '第二季', file: false, pdir_fid: 'show' }, { ...sourceVideo('one', 'S02E01.mkv'), pdir_fid: 'season' }, { ...sourceVideo('two', 'S02E02.mkv'), pdir_fid: 'season' }, { fid: 'subs', file_name: '字幕', file: false, pdir_fid: 'season' }, sourceSubtitle('right', 'E01.chs.srt', 'subs'), sourceSubtitle('wrong', 'S01E01.srt', 'subs'), sourceSubtitle('two-sub', 'E02.srt', 'subs')];
  const selected = await select(series); assert.equal(selected.files.truncated, true);
  const saved = await service.prepare(series, selected); assert.equal(saved.status, 'ready');
  assert.deepEqual((await service.subtitles(saved.assetId)).map(row => row.name), ['剧集 (2026) S02E01.chs.srt']);
  assert.equal(state.calls.filter(row => row.path === '/share/sharepage/save').at(-1).body.pdir_fid, 'subs');
  assert.equal(state.saved, 2);
});

test('subtitle URLs cannot downgrade TLS, leak Cookie to other origins, or return redirects', async t => {
  for (const mode of ['http', 'private', 'foreign-cdn', 'redirect']) await t.test(mode, async t => {
    const { service, state, connect, save, options } = await fixture(t); await connect(); state.source.push(sourceSubtitle()); const saved = await save(), [row] = await service.subtitles(saved.assetId);
    const address = mode === 'http' ? 'http://subtitle.quark.cn/one.srt' : mode === 'private' ? 'https://127.0.0.1/one.srt' : mode === 'foreign-cdn' ? 'https://caption.example/one.srt' : 'https://subtitle.quark.cn/one.srt';
    state.beforeRequest = call => call.path === '/file/download' ? reply([{ fid: 'saved-2', download_url: address }]) : call.value === address && mode === 'redirect' ? Object.assign(textReply(''), { statusCode: 302, headers: { location: 'https://other.example/a' } }) : undefined;
    let publicCalls = 0;
    const restored = createQuark({ ...options, request: (value, input) => {
      if (value === address && mode === 'foreign-cdn') { publicCalls++; assert.equal(input.headers.cookie, undefined); assert.equal(input.followRedirects, false); return Promise.resolve(textReply(SRT)); }
      return options.request(value, input);
    } }); t.after(() => restored.stop());
    if (mode === 'foreign-cdn') { assert.equal(await restored.subtitle(saved.assetId, row.id), SRT); assert.equal(publicCalls, 1); }
    else await assert.rejects(restored.subtitle(saved.assetId, row.id), /HTTPS|安全限制|网页/);
  });
});

test('malformed persisted subtitle registration blocks reading and cleanup of the associated video', async t => {
  const { service, state, connect, save, metadata, options } = await fixture(t); await connect({ cleanupEnabled: true, retentionDays: 1 }); state.source.push(sourceSubtitle()); const saved = await save();
  await service.progress(saved.assetId, { position: 100, duration: 100, ended: true }); state.clock += 2 * DAY;
  const registry = JSON.parse(metadata.get('quark-registry-v1')); registry.assets[0].subtitles[0].parent = 'user-folder'; metadata.set('quark-registry-v1', JSON.stringify(registry)); await service.stop();
  const restored = createQuark(options); t.after(() => restored.stop());
  await assert.rejects(restored.subtitles(saved.assetId), /尚未就绪/); assert.equal((await restored.cleanup()).deleted, 0); assert.deepEqual(state.deletes, []);
});

test('watched subtitle cleanup removes only registered sidecars before their video with a five-file sweep cap', async t => {
  const { service, state, connect, save, metadata } = await fixture(t); await connect({ cleanupEnabled: true, retentionDays: 1 });
  state.source.push(...Array.from({ length: 9 }, (_, index) => sourceSubtitle('caption-' + index, '影片.2026.' + ['chs', 'cht', 'eng', 'jpn', 'kor', 'spa', 'fra', 'deu', 'rus'][index] + '.srt')));
  const saved = await save(); assert.equal(state.saved, 9); assert.equal((await service.subtitles(saved.assetId)).length, 8);
  state.files.push({ ...sourceSubtitle('user-caption', '私人字幕.srt'), pdir_fid: 'app-folder-A', account: 'A' });
  await service.progress(saved.assetId, { position: 100, duration: 100, ended: true }); state.clock += 2 * DAY;
  const first = await service.cleanup(); assert.equal(first.checked, 5); assert.equal(first.deleted, 5); assert.equal(state.deletes.includes('saved-1'), false);
  const second = await service.cleanup(); assert.equal(second.checked, 4); assert.equal(second.deleted, 4); assert.equal(state.deletes.at(-1), 'saved-1');
  assert.equal(state.files.some(file => file.fid === 'user-caption'), true); assert.equal(state.purges.includes('user-trash-record'), false);
  const asset = JSON.parse(metadata.get('quark-registry-v1')).assets[0]; assert.equal(asset.status, 'deleted'); assert.equal(asset.subtitles.every(row => row.status === 'deleted'), true);
});

test('reliable totals keep scanning short directory pages until a registered folder on page three is verified', async t => {
  const { service, state, connect, save, select } = await fixture(t); await connect(); await save(); let pages = 0;
  state.beforeRequest = call => {
    if (call.path !== '/file/sort' || new URL(call.value).searchParams.get('pdir_fid') !== '0') return;
    const page = ++pages, rows = Array.from({ length: 50 }, (_, index) => page === 3 && index === 49 ? state.folders.get('A') : { fid: `other-${page}-${index}`, file_name: 'user-directory', file: false, pdir_fid: '0' });
    return Object.assign(Readable.from([JSON.stringify({ code: 0, data: { list: rows }, metadata: { _total: 150 } })]), { statusCode: 200, headers: {} });
  };
  assert.equal((await service.prepare(detail, { ...await select(), line: 0, episode: 0 })).status, 'ready');
  assert.equal(pages, 3); assert.equal(state.saved, 1);
});

test('repairing a confirmed missing directory creates a new managed namespace and retains old assets and daily quota', async t => {
  const { service, state, metadata, connect, save, select } = await fixture(t); await connect(); const first = await save();
  const before = JSON.parse(metadata.get('quark-registry-v1')), account = Object.keys(before.folders)[0], oldFolder = before.folders[account];
  state.folders.delete('A');
  const missing = await service.prepare(detail, { ...await select(), line: 0, episode: 0 });
  assert.equal(missing.status, 'error'); assert.equal(missing.code, 'QUARK_FOLDER_MISSING');
  await service.repairFolder();
  const after = JSON.parse(metadata.get('quark-registry-v1')), folder = after.folders[account];
  assert.match(folder.name, new RegExp('^' + oldFolder.name + '-[a-f0-9]{32}$')); assert.notEqual(folder.fid, oldFolder.fid);
  assert.equal(folder.retired.length, 1); assert.equal(folder.retired[0].fid, oldFolder.fid); assert.equal(folder.retired[0].name, oldFolder.name);
  assert.deepEqual(after.assets, before.assets); assert.equal(state.saved, 1);
  assert.equal((await service.settings()).managedFiles, 0);
  await assert.rejects(service.playback(first.assetId), /目录|登记/);
  for (const input of [{ maxDailyTransfers: 1 }, { maxDailyBytes: before.assets[0].size }]) {
    await service.configure(input);
    assert.match((await service.prepare(detail, { ...await select(), line: 0, episode: 0 })).reason, /每日转存数量或容量上限/);
    assert.equal(state.saved, 1); await service.configure({ maxDailyTransfers: 100, maxDailyBytes: DAILY_BYTES });
  }
  const replacement = await service.prepare(detail, { ...await select(), line: 0, episode: 0 });
  assert.equal(replacement.status, 'ready'); assert.notEqual(replacement.assetId, first.assetId); assert.equal(state.saved, 2);
  await service.repairFolder(); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 2);
  assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
});

test('repair is serialized and initializes an unregistered account only once', async t => {
  const { service, state, connect } = await fixture(t); await connect();
  await Promise.all([service.repairFolder(), service.repairFolder(), service.repairFolder()]);
  assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
  assert.equal(state.saved, 0); assert.deepEqual(state.deletes, []);
});

test('pending repair survives restart and confirms the same journal without a second mkdir', async t => {
  const { service, options, state, metadata, connect, save } = await fixture(t); await connect(); await save(); state.folders.delete('A'); let invisible = true;
  state.beforeRequest = call => call.path === '/file/sort' && new URL(call.value).searchParams.get('pdir_fid') === '0' && state.folders.has('A') && invisible ? reply({ list: [] }) : undefined;
  await assert.rejects(service.repairFolder(), /专用目录暂未可见/);
  const before = JSON.parse(metadata.get('quark-registry-v1')), account = Object.keys(before.folders)[0];
  assert.equal(before.folders[account].mkdirStarted, true); assert.equal(before.folders[account].retired.length, 1);
  await service.stop(); const restored = createQuark(options); t.after(() => restored.stop()); invisible = false;
  await restored.repairFolder(); const after = JSON.parse(metadata.get('quark-registry-v1'));
  assert.equal(after.folders[account].name, before.folders[account].name); assert.equal(after.folders[account].fid, before.folders[account].fid);
  assert.equal(after.folders[account].mkdirStarted, undefined); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 2);
  assert.equal(state.saved, 1); assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
});

test('repair authorization and account guards cancel before mkdir and preserve a pre-send journal for retry', async t => {
  for (const mode of ['revoked-before-proof', 'revoked-after-journal', 'account-cleared', 'stopped']) await t.test(mode, async t => {
    const { service, state, metadata, connect, save } = await fixture(t); await connect(); await save(); state.folders.delete('A');
    const before = metadata.get('quark-registry-v1'); let valid = true, reads = 0;
    state.beforeRequest = async call => {
      if (call.path !== '/file/sort' || new URL(call.value).searchParams.get('pdir_fid') !== '0') return;
      reads++;
      if (mode === 'account-cleared') await service.clearAccount();
      else if (mode === 'stopped') void service.stop();
      else if (reads === (mode === 'revoked-after-journal' ? 2 : 1)) valid = false;
    };
    await assert.rejects(service.repairFolder({ valid: () => valid }), /授权|账号已变更|正在关闭/);
    assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
    if (mode !== 'revoked-after-journal') assert.equal(metadata.get('quark-registry-v1'), before);
    else {
      const journal = Object.values(JSON.parse(metadata.get('quark-registry-v1')).folders)[0];
      assert.equal(journal.fid, undefined); assert.equal(journal.mkdirStarted, undefined); assert.equal(journal.retired.length, 1);
      state.beforeRequest = null; await service.repairFolder();
      assert.equal(Object.values(JSON.parse(metadata.get('quark-registry-v1')).folders)[0].name, journal.name);
      assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 2);
    }
    assert.equal(state.saved, 1); assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
  });
});

test('repair refuses conflicting names, renamed fids, malformed pagination and an exhausted history without replacing registration', async t => {
  for (const mode of ['renamed', 'same-name-other-fid', 'empty-short-page', 'changed-total', 'duplicate-page-fid', 'contradictory-total', 'history-full', 'history-invalid']) await t.test(mode, async t => {
    const { service, options, state, metadata, connect, save } = await fixture(t); await connect(); await save();
    const registry = JSON.parse(metadata.get('quark-registry-v1')), account = Object.keys(registry.folders)[0], folder = registry.folders[account];
    if (mode === 'history-full') folder.retired = Array.from({ length: 16 }, (_, index) => ({ name: folder.name + '-' + index.toString(16).padStart(32, '0'), fid: 'old-history-' + index, createdAt: state.clock, retiredAt: state.clock }));
    if (mode === 'history-invalid') folder.retired = [{ name: 'unrelated-directory', fid: 'old-history' }];
    metadata.set('quark-registry-v1', JSON.stringify(registry)); await service.stop(); const restored = createQuark(options); t.after(() => restored.stop());
    if (mode === 'renamed') state.folders.get('A').file_name = 'user-renamed-directory';
    if (mode === 'same-name-other-fid') state.folders.get('A').fid = 'unknown-directory';
    if (mode.startsWith('history-')) state.folders.delete('A');
    if (['empty-short-page', 'changed-total', 'duplicate-page-fid', 'contradictory-total'].includes(mode)) state.beforeRequest = call => {
      if (call.path !== '/file/sort' || new URL(call.value).searchParams.get('pdir_fid') !== '0') return;
      const page = Number(new URL(call.value).searchParams.get('_page'));
      const rows = mode === 'empty-short-page' && page === 2 ? [] : Array.from({ length: 50 }, (_, index) => ({ fid: mode === 'duplicate-page-fid' && page === 2 && index === 0 ? 'private-1-0' : `private-${page}-${index}`, file_name: 'private-directory', file: false, pdir_fid: '0' }));
      const total = mode === 'contradictory-total' ? 49 : mode === 'changed-total' && page === 2 ? 151 : 150;
      return Object.assign(Readable.from([JSON.stringify({ code: 0, data: { list: rows }, metadata: { _total: total } })]), { statusCode: 200, headers: {} });
    };
    const before = metadata.get('quark-registry-v1');
    await assert.rejects(restored.repairFolder(), cause => cause.status === 409 && cause.code === undefined);
    assert.equal(metadata.get('quark-registry-v1'), before); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
    assert.equal(state.saved, 1); assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
  });
});

test('a new repair directory cannot claim a retired fid and preserves the conflicting pending journal across restart', async t => {
  const { service, options, state, metadata, connect, save } = await fixture(t); await connect(); await save();
  const old = state.folders.get('A'); state.folders.delete('A');
  state.beforeRequest = call => {
    if (call.path !== '/file' || call.options.method !== 'POST') return;
    state.folders.set('A', { ...old, file_name: call.body.file_name }); return reply({ fid: old.fid });
  };
  await assert.rejects(service.repairFolder(), /历史记录冲突/);
  const journal = Object.values(JSON.parse(metadata.get('quark-registry-v1')).folders)[0]; assert.equal(journal.fid, undefined); assert.equal(journal.mkdirStarted, true);
  await service.stop(); const restored = createQuark(options); t.after(() => restored.stop()); state.beforeRequest = null;
  await assert.rejects(restored.repairFolder(), /无法确认/); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 2);
  assert.equal(Object.values(JSON.parse(metadata.get('quark-registry-v1')).folders)[0].name, journal.name);
  assert.equal(state.saved, 1); assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
});

test('pending repair fids colliding with another account active or retired registration remain unclaimed after restart', async t => {
  for (const mode of ['active', 'retired']) await t.test(mode, async t => {
    const { service, options, state, metadata, connect, save } = await fixture(t); await connect(); await save();
    const registry = JSON.parse(metadata.get('quark-registry-v1')), account = Object.keys(registry.folders)[0], folder = registry.folders[account]; folder.mkdirStarted = true;
    registry.folders['f'.repeat(64)] = mode === 'active' ? { ...folder, mkdirStarted: false } : { name: folder.name + '-' + 'a'.repeat(32), fid: 'other-active', retired: [{ name: folder.name, fid: folder.fid }] };
    metadata.set('quark-registry-v1', JSON.stringify(registry)); await service.stop(); const restored = createQuark(options); t.after(() => restored.stop());
    const before = metadata.get('quark-registry-v1'); await assert.rejects(restored.repairFolder(), /无法确认/);
    assert.equal(metadata.get('quark-registry-v1'), before); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
    assert.equal(state.saved, 1); assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
  });
});

test('rotated Cookie identity reconnects a suffixed active directory with its retired quota history while cleanup excludes retired assets', async t => {
  const { service, options, state, metadata, connect, save, select } = await fixture(t);
  state.beforeRequest = call => call.path === '/config' ? reply({}) : undefined; await connect({ cleanupEnabled: true, retentionDays: 1 }); await save();
  state.folders.delete('A'); await service.repairFolder();
  const active = await service.prepare(detail, { ...await select(), line: 0, episode: 0 }); assert.equal(active.status, 'ready');
  const before = JSON.parse(metadata.get('quark-registry-v1')), oldAccount = Object.keys(before.folders)[0], old = before.assets[0];
  old.status = 'purging'; old.watchedAt = old.lastActivity = state.clock - 2 * DAY;
  old.deleteIntent = { account: oldAccount, parent: old.parent, fid: old.fid, at: state.clock - DAY };
  await connect({ cookie: COOKIE.replace('synthetic-account-A-secret', 'synthetic-account-A-repaired-rotated') });
  const account = JSON.parse(metadata.get('quark-settings-v1')).account.id;
  metadata.set('quark-registry-v1', JSON.stringify(before)); await service.stop(); const restored = createQuark(options); t.after(() => restored.stop());
  const shareId = (await restored.resources(detail)).resources[0].id, fileId = (await restored.files(detail, { shareId, line: 0, episode: 0 })).files[0].id;
  assert.equal((await restored.prepare(detail, { shareId, fileId, line: 0, episode: 0 })).assetId, active.assetId);
  const after = JSON.parse(metadata.get('quark-registry-v1')); assert.equal(after.folders[oldAccount], undefined); assert.deepEqual(after.folders[account], before.folders[oldAccount]);
  assert.ok(after.assets.every(asset => asset.account === account)); assert.equal(after.assets[0].deleteIntent.account, account);
  for (let index = 0; index < 2; index++) for (const field of ['parent', 'day', 'size', 'createdAt']) assert.equal(after.assets[index][field], before.assets[index][field]);
  assert.equal((await restored.settings()).managedFiles, 1); assert.equal((await restored.cleanup()).checked, 0);
  await assert.rejects(restored.playback(old.id), /当前专用目录/);
  assert.equal(state.saved, 2); assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
});

test('invisible managed mkdir stops at three confirmation reads and recovers later without creating another folder', async t => {
  const { service, state, connect, select } = await fixture(t); await connect();
  const selected = await select(); let confirmations = 0, invisible = true;
  state.beforeRequest = call => {
    if (call.path === '/file/sort' && new URL(call.value).searchParams.get('pdir_fid') === '0' && state.folders.has('A') && invisible) {
      confirmations++; return reply({ list: [] });
    }
  };
  const first = await service.prepare(detail, { ...selected, line: 0, episode: 0 });
  assert.equal(first.status, 'error'); assert.match(first.reason, /专用目录暂未可见/); assert.equal(confirmations, 3); assert.equal(state.saved, 0);
  const second = await service.prepare(detail, { ...selected, line: 0, episode: 0 });
  assert.equal(second.status, 'error'); assert.equal(confirmations, 7); assert.equal(state.saved, 0);
  invisible = false;
  assert.equal((await service.prepare(detail, { ...selected, line: 0, episode: 0 })).status, 'ready');
  assert.equal(state.saved, 1); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
  assert.deepEqual(state.deletes, []);
});

test('managed mkdir pins the returned fid and refuses to adopt a different same-name folder', async t => {
  const { service, state, connect, select } = await fixture(t); await connect(); const selected = await select();
  state.beforeRequest = call => {
    if (call.path === '/file' && call.options.method === 'POST') {
      state.folders.set('A', { fid: 'different-folder', file_name: call.body.file_name, file: false, pdir_fid: '0' });
      return reply({ fid: 'created-folder' });
    }
  };
  const result = await service.prepare(detail, { ...selected, line: 0, episode: 0 });
  assert.equal(result.status, 'error'); assert.equal(state.saved, 0); assert.deepEqual(state.deletes, []);
  assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
});

test('a pre-existing same-name root directory is not adopted before this application has created it', async t => {
  const { service, state, connect, select, metadata } = await fixture(t); await connect(); const selected = await select();
  const installId = JSON.parse(metadata.get('quark-settings-v1')).installId;
  state.beforeRequest = call => {
    if (call.path === '/file/sort' && new URL(call.value).searchParams.get('pdir_fid') === '0') {
      return reply({ list: [{ fid: 'user-owned-same-name', file_name: 'VipVideo-' + installId, file: false, pdir_fid: '0' }] });
    }
  };
  const result = await service.prepare(detail, { ...selected, line: 0, episode: 0 });
  assert.equal(result.status, 'error'); assert.match(result.reason, /同名但未登记/); assert.equal(state.saved, 0);
  assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 0); assert.deepEqual(state.deletes, []);
});

test('missing, renamed and conflicting registered folders report safe reasons without recreating or deleting files', async t => {
  for (const mode of ['missing', 'renamed', 'conflicting']) await t.test(mode, async t => {
    const { service, state, connect, select, save } = await fixture(t); await connect();
    assert.equal((await save()).status, 'ready');
    if (mode === 'missing') state.folders.delete('A');
    else if (mode === 'renamed') state.folders.get('A').file_name = 'user-renamed-private-directory';
    else state.beforeRequest = call => call.path === '/file/sort' && new URL(call.value).searchParams.get('pdir_fid') === '0' ? reply({ list: [state.folders.get('A'), state.folders.get('A')] }) : undefined;
    const result = await service.prepare(detail, { ...await select(), line: 0, episode: 0 });
    assert.equal(result.status, 'error'); assert.match(result.reason, mode === 'conflicting' ? /目录记录冲突/ : mode === 'missing' ? /可恢复专用目录/ : /已登记目录未找到或已改名、移动/);
    assert.ok(!result.reason.includes('private-directory'));
    assert.equal(state.saved, 1); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
    assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
  });
});

test('an incomplete root directory listing reports its bound and cannot authorize a new managed folder', async t => {
  const { service, state, connect, select } = await fixture(t); await connect(); const selected = await select(); let pages = 0;
  state.beforeRequest = call => {
    if (call.path !== '/file/sort' || new URL(call.value).searchParams.get('pdir_fid') !== '0') return;
    const page = ++pages;
    return Object.assign(Readable.from([JSON.stringify({ code: 0, status: 200, data: { list: Array.from({ length: 100 }, (_, index) => ({ fid: `private-${page}-${index}`, file_name: 'private-user-directory', file: false, pdir_fid: '0' })) }, metadata: { _total: 601 } })]), { statusCode: 200, headers: {} });
  };
  const result = await service.prepare(detail, { ...selected, line: 0, episode: 0 });
  assert.equal(result.status, 'error'); assert.match(result.reason, /根目录列表超过核验范围/); assert.equal(pages, 6);
  assert.ok(!result.reason.includes('private-user-directory'));
  assert.equal(state.saved, 0); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 0);
  assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
});

test('a rotated fallback Cookie identity reconnects only the registered root folder and reuses its saved video', async t => {
  for (const mode of ['ready', 'ready-with-empty-registration', 'ready-with-numeric-root', 'pending']) await t.test(mode, async t => {
    const { service, options, state, metadata, connect, save } = await fixture(t);
    state.beforeRequest = call => call.path === '/config' ? reply({}) : undefined;
    await connect(); state.pending = mode === 'pending';
    assert.equal((await save()).status, state.pending ? 'pending' : 'ready');
    const before = JSON.parse(metadata.get('quark-registry-v1')), oldAccount = Object.keys(before.folders)[0], oldAsset = before.assets[0];
    await connect({ cookie: COOKIE.replace('synthetic-account-A-secret', 'synthetic-account-A-rotated') });
    const config = JSON.parse(metadata.get('quark-settings-v1')), account = config.account.id; assert.notEqual(account, oldAccount);
    if (mode === 'ready-with-empty-registration') {
      before.folders[account] = { name: 'VipVideo-' + config.installId, createdAt: state.clock };
      metadata.set('quark-registry-v1', JSON.stringify(before));
    }
    await service.stop(); const restored = createQuark(options); t.after(() => restored.stop());
    if (mode === 'ready-with-numeric-root') state.folders.get('A').pdir_fid = 0;
    const beforeInventory = state.calls.length, inventory = await restored.savedFiles(detail);
    assert.equal(inventory.files.length, 1, 'the verified old namespace is available before preparing the file again');
    assert.equal(inventory.files[0].assetId, oldAsset.id);
    assert.equal(inventory.files[0].available, !state.pending);
    assert.ok(state.calls.slice(beforeInventory).every(call => !call.options.method || call.options.method === 'GET'), 'listing migrates only local registration after readonly ownership verification');
    const selectRestored = async instance => {
      const shareId = (await instance.resources(detail)).resources[0].id;
      const fileId = (await instance.files(detail, { shareId, line: 0, episode: 0 })).files[0].id;
      return instance.prepare(detail, { shareId, fileId, line: 0, episode: 0 });
    };
    const result = await selectRestored(restored);
    assert.equal(result.status, state.pending ? 'pending' : 'ready'); assert.equal(result.assetId, oldAsset.id); assert.equal(result.reused, true);
    const after = JSON.parse(metadata.get('quark-registry-v1'));
    assert.equal(after.folders[oldAccount], undefined); assert.equal(after.folders[account].fid, before.folders[oldAccount].fid);
    assert.equal(after.assets.length, 1); assert.equal(after.assets[0].account, account);
    for (const field of ['id', 'parent', 'source', 'name', 'day', 'size', 'createdAt', 'status']) assert.deepEqual(after.assets[0][field], oldAsset[field]);
    assert.equal(state.saved, 1); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
    assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
    await restored.stop(); const restarted = createQuark(options); t.after(() => restarted.stop());
    assert.equal((await selectRestored(restarted)).assetId, oldAsset.id); assert.equal(state.saved, 1);
  });
});

test('reconnecting a Cookie identity preserves daily count and byte quotas while still reusing an existing video', async t => {
  for (const limit of ['count', 'bytes']) await t.test(limit, async t => {
    const { service, options, state, metadata, connect, save } = await fixture(t);
    state.beforeRequest = call => call.path === '/config' ? reply({}) : undefined; await connect(); await save();
    const before = JSON.parse(metadata.get('quark-registry-v1')), original = before.assets[0];
    for (let index = 1; index < (limit === 'count' ? 100 : 28); index++) before.assets.push({ ...original, id: index.toString(16).padStart(32, '0'), source: index.toString(16).padStart(64, '0'), fid: 'other-managed-' + index, size: limit === 'bytes' ? 100 * GIB : original.size });
    await connect({ cookie: COOKIE.replace('synthetic-account-A-secret', 'synthetic-account-A-quota-rotated') });
    metadata.set('quark-registry-v1', JSON.stringify(before)); await service.stop(); const restored = createQuark(options); t.after(() => restored.stop());
    const prepare = async film => {
      const shareId = (await restored.resources(film)).resources[0].id, fileId = (await restored.files(film, { shareId, line: 0, episode: 0 })).files[0].id;
      return restored.prepare(film, { shareId, fileId, line: 0, episode: 0 });
    };
    const reused = await prepare(detail); assert.equal(reused.status, 'ready'); assert.equal(reused.assetId, original.id); assert.equal(reused.reused, true);
    state.source = [sourceVideo('next-video', '影片.2026.mp4', limit === 'bytes' ? 100 * GIB : original.size)];
    const denied = await prepare({ ...detail, id: 'quota-next' }); assert.equal(denied.status, 'error'); assert.match(denied.reason, /每日转存数量或容量上限/);
    const after = JSON.parse(metadata.get('quark-registry-v1')); assert.equal(after.assets.length, before.assets.length);
    for (let index = 0; index < before.assets.length; index++) for (const field of ['day', 'size', 'createdAt', 'parent', 'source']) assert.deepEqual(after.assets[index][field], before.assets[index][field]);
    assert.equal(state.saved, 1); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
    assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
  });
});

test('a full registry reconnects a rotated identity to reuse an existing video while refusing new saves', async t => {
  const { service, options, state, metadata, connect, save } = await fixture(t);
  state.beforeRequest = call => call.path === '/config' ? reply({}) : undefined; await connect(); await save();
  const before = JSON.parse(metadata.get('quark-registry-v1')), original = before.assets[0];
  for (let index = 1; index < 1000; index++) before.assets.push({ ...original, id: index.toString(16).padStart(32, '0'), source: index.toString(16).padStart(64, '0'), fid: 'historical-' + index, day: '2025-12-01' });
  await connect({ cookie: COOKIE.replace('synthetic-account-A-secret', 'synthetic-account-A-full-rotated') });
  metadata.set('quark-registry-v1', JSON.stringify(before)); await service.stop(); const restored = createQuark(options); t.after(() => restored.stop());
  const prepare = async film => {
    const shareId = (await restored.resources(film)).resources[0].id, fileId = (await restored.files(film, { shareId, line: 0, episode: 0 })).files[0].id;
    return restored.prepare(film, { shareId, fileId, line: 0, episode: 0 });
  };
  const reused = await prepare(detail); assert.equal(reused.status, 'ready'); assert.equal(reused.assetId, original.id); assert.equal(reused.reused, true);
  state.source = [sourceVideo('next-video')];
  assert.match((await prepare({ ...detail, id: 'full-registry-next' })).reason, /每日转存数量或容量上限/);
  assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets.length, 1000);
  assert.equal(state.saved, 1); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
  assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
});

test('reconnecting a Cookie identity refuses every incomplete or conflicting folder proof without cloud mutations', async t => {
  for (const mode of ['different-fid', 'no-old-fid', 'old-mkdir-pending', 'current-mkdir-pending', 'multiple-old-fids', 'multiple-old-accounts', 'missing-parent', 'non-root-parent', 'non-directory', 'duplicate-row', 'incomplete-root', 'invalid-total', 'conflicting-current-asset']) await t.test(mode, async t => {
    const { service, options, state, metadata, connect, save } = await fixture(t);
    state.beforeRequest = call => call.path === '/config' ? reply({}) : undefined; await connect(); await save();
    const before = JSON.parse(metadata.get('quark-registry-v1')), oldAccount = Object.keys(before.folders)[0], entry = before.folders[oldAccount];
    await connect({ cookie: COOKIE.replace('synthetic-account-A-secret', 'synthetic-account-A-denied-rotated') });
    const account = JSON.parse(metadata.get('quark-settings-v1')).account.id;
    if (mode === 'no-old-fid') delete entry.fid;
    if (mode === 'old-mkdir-pending') entry.mkdirStarted = true;
    if (mode === 'current-mkdir-pending') before.folders[account] = { name: entry.name, createdAt: state.clock, mkdirStarted: true };
    if (mode.startsWith('multiple-old')) before.folders['f'.repeat(64)] = { ...entry, ...(mode === 'multiple-old-fids' ? { fid: 'different-registered-fid' } : {}) };
    if (mode === 'conflicting-current-asset') before.assets.push({ ...before.assets[0], id: 'e'.repeat(32), account, parent: 'different-parent', source: 'e'.repeat(64) });
    metadata.set('quark-registry-v1', JSON.stringify(before)); await service.stop(); const restored = createQuark(options); t.after(() => restored.stop());
    const row = { ...state.folders.get('A') };
    if (mode === 'different-fid') row.fid = 'unregistered-same-name';
    if (mode === 'missing-parent') delete row.pdir_fid;
    if (mode === 'non-root-parent') row.pdir_fid = 'not-root';
    if (mode === 'non-directory') row.file = true;
    state.beforeRequest = call => {
      if (call.path === '/config') return reply({});
      if (call.path !== '/file/sort' || new URL(call.value).searchParams.get('pdir_fid') !== '0') return;
      if (['incomplete-root', 'invalid-total'].includes(mode)) {
        const page = Number(new URL(call.value).searchParams.get('_page'));
        const list = Array.from({ length: 100 }, (_, index) => page === 1 && index === 0 ? row : { fid: `private-${page}-${index}`, file_name: 'private-directory', file: false, pdir_fid: '0' });
        return Object.assign(Readable.from([JSON.stringify({ code: 0, status: 200, data: { list }, metadata: { _total: mode === 'invalid-total' ? 0 : 601 } })]), { statusCode: 200, headers: {} });
      }
      return reply({ list: mode === 'duplicate-row' ? [row, row] : [row] });
    };
    const shareId = (await restored.resources(detail)).resources[0].id, fileId = (await restored.files(detail, { shareId, line: 0, episode: 0 })).files[0].id;
    const snapshot = metadata.get('quark-registry-v1');
    const result = await restored.prepare(detail, { shareId, fileId, line: 0, episode: 0 });
    assert.equal(result.status, 'error'); assert.equal(metadata.get('quark-registry-v1'), snapshot);
    assert.equal(state.saved, 1); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
    assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
  });
});

test('revoking viewing authorization during folder identity proof cannot rebind the registry', async t => {
  const { service, options, state, metadata, connect, save } = await fixture(t);
  state.beforeRequest = call => call.path === '/config' ? reply({}) : undefined; await connect(); await save();
  await connect({ cookie: COOKIE.replace('synthetic-account-A-secret', 'synthetic-account-A-cancelled-rotated') });
  await service.stop(); const restored = createQuark(options); t.after(() => restored.stop());
  const shareId = (await restored.resources(detail)).resources[0].id, fileId = (await restored.files(detail, { shareId, line: 0, episode: 0 })).files[0].id;
  const snapshot = metadata.get('quark-registry-v1'); let valid = true;
  state.beforeRequest = call => { if (call.path === '/file/sort' && new URL(call.value).searchParams.get('pdir_fid') === '0') valid = false; };
  const result = await restored.prepare(detail, { shareId, fileId, line: 0, episode: 0, valid: () => valid });
  assert.equal(result.status, 'error'); assert.match(result.reason, /授权已失效/); assert.equal(metadata.get('quark-registry-v1'), snapshot);
  assert.equal(state.saved, 1); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
  assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
});

test('folder identity reconnection preserves cleanup intent guards and never triggers deletion itself', async t => {
  for (const mode of ['valid', 'wrong-account', 'wrong-parent', 'wrong-fid']) await t.test(mode, async t => {
    const { service, options, state, metadata, connect, save } = await fixture(t);
    state.beforeRequest = call => call.path === '/config' ? reply({}) : undefined; await connect({ maxDailyTransfers: 1 }); await save();
    const before = JSON.parse(metadata.get('quark-registry-v1')), oldAccount = Object.keys(before.folders)[0], asset = before.assets[0];
    asset.status = 'purging'; asset.watchedAt = state.clock - 2 * DAY; asset.lastActivity = asset.watchedAt;
    asset.deleteIntent = { account: mode === 'wrong-account' ? 'f'.repeat(64) : oldAccount, parent: mode === 'wrong-parent' ? 'not-owned-parent' : asset.parent, fid: mode === 'wrong-fid' ? 'not-owned-file' : asset.fid, at: state.clock - DAY, record_id: 'kept-record' };
    const intent = { ...asset.deleteIntent };
    await connect({ cookie: COOKIE.replace('synthetic-account-A-secret', 'synthetic-account-A-intent-rotated') });
    const account = JSON.parse(metadata.get('quark-settings-v1')).account.id;
    metadata.set('quark-registry-v1', JSON.stringify(before)); await service.stop(); const restored = createQuark(options); t.after(() => restored.stop());
    state.source = [sourceVideo('new-video')];
    const shareId = (await restored.resources(detail)).resources[0].id, fileId = (await restored.files(detail, { shareId, line: 0, episode: 0 })).files[0].id;
    assert.match((await restored.prepare(detail, { shareId, fileId, line: 0, episode: 0 })).reason, /每日转存数量或容量上限/);
    const migrated = JSON.parse(metadata.get('quark-registry-v1')).assets[0];
    assert.equal(migrated.account, account); assert.equal(migrated.status, 'purging');
    assert.deepEqual(migrated.deleteIntent, { ...intent, ...(mode === 'valid' ? { account } : {}) });
    assert.equal(state.saved, 1); assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
    if (mode !== 'valid') {
      await restored.configure({ cleanupEnabled: true, retentionDays: 1 });
      assert.equal((await restored.cleanup()).deleted, 0); assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
    }
  });
});

test('cleanup can reconnect a rotated identity but still refuses a changed managed file and leaves untracked files untouched', async t => {
  const { service, options, state, metadata, connect, save } = await fixture(t);
  state.beforeRequest = call => call.path === '/config' ? reply({}) : undefined;
  await connect({ cleanupEnabled: true, retentionDays: 1 }); await save();
  const before = JSON.parse(metadata.get('quark-registry-v1'));
  before.assets[0].watchedAt = state.clock - 2 * DAY; before.assets[0].lastActivity = before.assets[0].watchedAt;
  await connect({ cookie: COOKIE.replace('synthetic-account-A-secret', 'synthetic-account-A-cleanup-rotated') });
  const account = JSON.parse(metadata.get('quark-settings-v1')).account.id;
  metadata.set('quark-registry-v1', JSON.stringify(before)); await service.stop(); const restored = createQuark(options); t.after(() => restored.stop());
  state.files[0].file_name = 'user-renamed-managed-video.mp4';
  state.files.push({ ...state.files[0], fid: 'untracked-user-video', file_name: 'untracked-user-video.mp4' });
  const result = await restored.cleanup(); assert.equal(result.deleted, 0); assert.equal(result.errors, 1);
  const after = JSON.parse(metadata.get('quark-registry-v1'));
  assert.equal(after.assets.length, 1); assert.equal(after.assets[0].account, account); assert.equal(after.assets[0].status, 'ready');
  assert.equal(after.assets[0].deleteIntent, undefined); assert.deepEqual(state.deletes, []); assert.deepEqual(state.purges, []);
  assert.equal(state.saved, 1); assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1);
});

test('revoking the viewing authorization during directory indexing cancels all later reads and transfers', async t => {
  const { service, state, connect, select } = await fixture(t); await connect(); const selected = await select();
  let valid = true, confirmations = 0;
  state.beforeRequest = call => {
    if (call.path === '/file/sort' && new URL(call.value).searchParams.get('pdir_fid') === '0' && state.folders.has('A')) {
      confirmations++; setImmediate(() => { valid = false; }); return reply({ list: [] });
    }
  };
  const result = await service.prepare(detail, { ...selected, line: 0, episode: 0, valid: () => valid });
  assert.equal(result.status, 'error'); assert.match(result.reason, /授权已失效/); assert.equal(confirmations, 1); assert.equal(state.saved, 0);
  assert.equal(state.calls.filter(call => call.path === '/file' && call.options.method === 'POST').length, 1); assert.deepEqual(state.deletes, []);
});

test('connected share requests use the stored Cookie only at the fixed official API; anonymous and disabled accounts do not', async t => {
  const { service, state, connect, select } = await fixture(t);
  await select();
  assert.ok(state.calls.filter(call => call.path.startsWith('/share/')).every(call => call.options.headers.cookie === undefined));
  await connect(); state.calls.length = 0;
  state.beforeRequest = call => call.path.startsWith('/share/') && call.options.headers.cookie !== COOKIE ? reply({}, { http: 403 }) : undefined;
  const listing = await select(); assert.equal(listing.files.files.length, 1);
  const shared = state.calls.filter(call => call.path.startsWith('/share/'));
  assert.deepEqual(shared.map(call => call.path), ['/share/sharepage/token', '/share/sharepage/detail', '/share/sharepage/token', '/share/sharepage/detail']);
  for (const call of shared) {
    assert.equal(call.options.headers.cookie, COOKIE); assert.equal(call.options.followRedirects, false);
    const target = new URL(call.value); assert.equal(target.origin, 'https://drive.quark.cn');
    assert.equal(target.searchParams.get('pr'), 'ucpro'); assert.equal(target.searchParams.get('fr'), 'pc');
    assert.equal(call.options.headers.referer, 'https://pan.quark.cn/'); assert.ok(!call.value.includes(COOKIE));
  }
  assert.ok(!JSON.stringify(listing).includes(COOKIE)); assert.equal(state.saved, 0); assert.deepEqual(state.deletes, []);
  state.beforeRequest = null; await service.configure({ enabled: false }); state.calls.length = 0; await select();
  assert.ok(state.calls.filter(call => call.path.startsWith('/share/')).every(call => call.options.headers.cookie === undefined));
  assert.ok(state.searchCalls.every(call => call.options.headers.cookie === undefined));
});

test('share failures distinguish authentication, denied access and throttling without leaking upstream messages or retrying', async t => {
  const { service, state, metadata, connect, select } = await fixture(t); await connect();
  const selected = await select();
  const savedConfig = metadata.get('quark-settings-v1');
  assert.ok(savedConfig);
  for (const channel of ['http', 'json']) for (const status of [401, 403, 429]) {
    const before = state.calls.length;
    state.beforeRequest = call => call.path === '/share/sharepage/token' ? reply({ message: COOKIE }, channel === 'http' ? { http: status } : { code: 1, status }) : undefined;
    await assert.rejects(service.files(detail, { shareId: selected.shareId }), error => {
      assert.equal(error.status, status); assert.equal(error.quarkAuth === true, status === 401);
      assert.ok(!error.message.includes(COOKIE));
      if (status !== 401) assert.match(error.message, new RegExp(String(status)));
      if (status === 403) assert.doesNotMatch(error.message, /登录已失效/);
      return true;
    });
    assert.equal(state.calls.length - before, 1, 'denials and throttling must not trigger automatic retries');
    assert.equal(metadata.get('quark-settings-v1'), savedConfig);
  }
  assert.equal((await service.settings()).account.connected, true);
  assert.equal(state.saved, 0); assert.deepEqual(state.deletes, []); assert.equal(state.folders.size, 0);
});

test('share reads cancel after account changes, shutdown or revoked authorization without continuing the old listing', async t => {
  for (const stage of ['token', 'detail']) for (const action of ['disconnect', 'disable', 'switch', 'stop']) await t.test(`${stage}-${action}`, async t => {
    const { service, state, connect, select } = await fixture(t); await connect();
    const selected = await select(); state.calls.length = 0;
    let release, entered; const reached = new Promise(resolve => { entered = resolve; });
    state.beforeRequest = async call => {
      if (call.path !== `/share/sharepage/${stage}`) return;
      entered(); await new Promise(resolve => { release = resolve; });
      return stage === 'token' ? reply({ stoken: 'synthetic-old-token' }) : reply({ list: [sourceVideo()] });
    };
    const rejected = assert.rejects(service.files(detail, { shareId: selected.shareId }), error => error.status === 409);
    await reached;
    let stopping;
    try {
      if (action === 'disconnect') await service.clearAccount();
      else if (action === 'disable') await service.configure({ enabled: false });
      else if (action === 'switch') await connect({ cookie: COOKIE_B });
      else stopping = service.stop();
    } finally { release(); }
    await rejected; await stopping;
    assert.equal(state.calls.filter(call => call.path === '/share/sharepage/detail').length, stage === 'token' ? 0 : 1);
    assert.equal(state.saved, 0); assert.equal(state.folders.size, 0); assert.deepEqual(state.deletes, []);
  });
  const { service, state } = await fixture(t);
  const shares = await service.resources(detail); state.calls.length = 0;
  await assert.rejects(service.files(detail, { shareId: shares.resources[0].id, valid: () => false }), error => error.status === 409);
  assert.equal(state.calls.length, 0);
});

test('old share selections cannot transfer after account replacement or disconnection', async t => {
  const { service, state, connect, select } = await fixture(t); await connect();
  const selected = await select(); await connect({ cookie: COOKIE_B });
  assert.equal((await service.prepare(detail, selected)).status, 'error');
  const next = await select(); await service.clearAccount(); await connect({ cookie: COOKIE_B });
  assert.equal((await service.prepare(detail, next)).status, 'error');
  assert.equal(state.saved, 0); assert.equal(state.folders.size, 0);
});

test('partially failed listings still evict old share candidates at the cache limit', async t => {
  const { service, state, connect, select } = await fixture(t); await connect();
  const oldest = await select();
  for (let batch = 0; batch < 3; batch++) {
    state.beforeRequest = call => {
      if (call.path !== '/share/sharepage/detail') return;
      const page = Number(new URL(call.value).searchParams.get('_page'));
      if (page === 5) return reply({}, { http: 403 });
      return Object.assign(Readable.from([JSON.stringify({ code: 0, status: 200, data: { list: Array.from({ length: 100 }, (_, i) => sourceVideo(`batch-${batch}-page-${page}-${i}`)) }, metadata: { _total: 600 } })]), { statusCode: 200, headers: {} });
    };
    await assert.rejects(service.files(detail, { shareId: oldest.shareId }), error => error.status === 403);
  }
  state.beforeRequest = null;
  assert.equal((await service.prepare(detail, oldest)).status, 'error');
  assert.equal(state.saved, 0); assert.equal(state.folders.size, 0);
});

test('fresh defaults prefer automatic saves but remain disconnected and disabled until an account is connected', async t => {
  const { service, state } = await fixture(t); const settings = await service.settings();
  assert.equal(settings.configured, false); assert.equal(settings.enabled, false); assert.equal(settings.autoSave, true); assert.equal(settings.cleanupEnabled, false); assert.equal(settings.retentionDays, 7);
  assert.equal(settings.maxDailyTransfers, 100); assert.equal(settings.maxDailyBytes, DAILY_BYTES); assert.equal(state.calls.length, 0);
  assert.equal((await service.cleanup()).checked, 0); assert.equal((await service.prepare(detail, { auto: true })).status, 'error'); assert.equal(state.saved, 0);
});

test('an explicit disabled automatic-save preference survives restart and blocks stale automatic file IDs', async t => {
  const { service, state, connect, select, options } = await fixture(t); await connect({ autoSave: false }); const selected = await select();
  const denied = await service.prepare(detail, { ...selected, auto: true }); assert.equal(denied.status, 'needsSelection'); assert.match(denied.reason, /自动转存已关闭/);
  assert.equal(state.saved, 0); assert.equal(state.folders.size, 0);
  await service.configure({ autoSave: true }); state.beforeRequest = async call => { if (call.path === '/file/sort' && new URL(call.value).searchParams.get('pdir_fid') === '0') { state.beforeRequest = undefined; await service.configure({ autoSave: false }); } };
  assert.equal((await service.prepare(detail, { ...selected, auto: true })).status, 'error'); assert.equal(state.saved, 0); assert.equal(state.folders.size, 0);
  await service.stop();
  const restarted = createQuark(options); t.after(() => restarted.stop()); assert.equal((await restarted.settings()).autoSave, false);
  const resource = (await restarted.resources(detail)).resources[0], listing = await restarted.files(detail, { shareId: resource.id });
  const manual = await restarted.prepare(detail, { shareId: resource.id, fileId: listing.files[0].id, auto: false }); assert.equal(manual.status, 'ready'); assert.equal(state.saved, 1);
});

test('automatic file IDs require an unambiguous complete listing for the exact current episode', async t => {
  for (const mode of ['unrelated', 'multiple', 'incomplete', 'changed-episode']) await t.test(mode, async t => {
    const { service, state, connect, select } = await fixture(t); await connect({ autoSave: true });
    let film = detail;
    if (mode === 'unrelated') state.source = [sourceVideo('wrong', '其他影片.2026.mp4')];
    if (mode === 'multiple') state.source.push(sourceVideo('second', '影片.2026.1080p.mkv'));
    if (mode === 'changed-episode') { film = { ...detail, title: '剧集', category: 'tv', season: 1, lines: [{ episodes: [{ name: '第1集' }, { name: '第2集' }] }] }; state.source = [sourceVideo('first', '剧集.2026.S01E01.mkv')]; }
    if (mode === 'incomplete') state.beforeRequest = call => call.path === '/share/sharepage/detail' ? textReply(JSON.stringify({ code: 0, data: { list: state.source }, metadata: { _total: 200 } })) : undefined;
    const selected = await select(film), result = await service.prepare(film, { ...selected, auto: true, ...(mode === 'changed-episode' ? { episode: 1 } : {}) });
    assert.equal(result.status, 'needsSelection'); assert.equal(state.saved, 0); assert.equal(state.folders.size, 0);
  });
});

test('a full hundred-row page without totals is incomplete even when it contains exactly one matching video', async t => {
  const { service, state, connect, select } = await fixture(t); await connect({ autoSave: true });
  state.source = [sourceVideo(), ...Array.from({ length: 99 }, (_, index) => ({ fid: 'document-' + index, file_name: '资料' + index + '.pdf', file: true, pdir_fid: '0', size: 100 }))];
  const selected = await select(); assert.equal(selected.files.files.filter(row => row.match).length, 1); assert.equal(selected.files.truncated, true); assert.equal(selected.files.ambiguous, true);
  assert.equal((await service.prepare(detail, { ...selected, auto: true })).status, 'needsSelection'); assert.equal(state.saved, 0);
  assert.equal((await service.prepare(detail, { ...selected, auto: false })).status, 'ready'); assert.equal(state.saved, 1);
});

test('the old default limit upgrades once to 100 without resetting later choices or the encrypted account', async t => {
  const { service, options, metadata, state, connect } = await fixture(t);
  await connect({ maxDailyTransfers: 10, retentionDays: 30 }); await service.stop();
  metadata.delete('quark-transfer-default-100-v1');
  const before = JSON.parse(metadata.get('quark-settings-v1'));
  const migrated = createQuark(options); t.after(() => migrated.stop());
  const settings = await migrated.settings(), after = JSON.parse(metadata.get('quark-settings-v1'));
  assert.equal(settings.maxDailyTransfers, 100); assert.equal(settings.retentionDays, 30);
  assert.equal(settings.account.connected, true); assert.deepEqual(after.account, before.account);
  assert.equal(after.installId, before.installId); assert.equal(settings.maxDailyBytes, DAILY_BYTES);
  await migrated.configure({ maxDailyTransfers: 10 }); await migrated.stop();
  const reopened = createQuark(options); t.after(() => reopened.stop());
  assert.equal((await reopened.settings()).maxDailyTransfers, 10);
  await reopened.stop();
  for (const limit of [1, 25, 50, 100]) {
    metadata.delete('quark-transfer-default-100-v1');
    metadata.set('quark-settings-v1', JSON.stringify({ ...before, maxDailyTransfers: limit }));
    const custom = createQuark(options); t.after(() => custom.stop());
    assert.equal((await custom.settings()).maxDailyTransfers, limit); await custom.stop();
  }
  assert.equal(state.saved, 0); assert.deepEqual(state.deletes, []);
});

test('the old default daily bytes upgrade once to 3 TB without losing other migrations or account data', async t => {
  const { service, options, metadata, state, connect } = await fixture(t);
  await connect({ maxDailyTransfers: 10, maxDailyBytes: 20 * GIB, retentionDays: 30 }); await service.stop();
  metadata.delete('quark-transfer-default-100-v1'); metadata.delete('quark-transfer-bytes-3tb-v1');
  const before = JSON.parse(metadata.get('quark-settings-v1'));
  const migrated = createQuark(options); t.after(() => migrated.stop());
  const settings = await migrated.settings(), after = JSON.parse(metadata.get('quark-settings-v1'));
  assert.equal(settings.maxDailyBytes, DAILY_BYTES); assert.equal(settings.maxDailyTransfers, 100);
  assert.equal(after.maxDailyBytes, DAILY_BYTES); assert.equal(after.maxDailyTransfers, 100);
  assert.equal(settings.retentionDays, 30); assert.deepEqual(after.account, before.account); assert.equal(after.installId, before.installId);
  await migrated.configure({ maxDailyBytes: 20 * GIB }); await migrated.stop();
  const reopened = createQuark(options); t.after(() => reopened.stop());
  assert.equal((await reopened.settings()).maxDailyBytes, 20 * GIB); await reopened.stop();
  for (const limit of [1024 * 1024, 60 * GIB, DAILY_BYTES]) {
    metadata.delete('quark-transfer-bytes-3tb-v1');
    metadata.set('quark-settings-v1', JSON.stringify({ ...after, maxDailyBytes: limit }));
    const custom = createQuark(options); t.after(() => custom.stop());
    assert.equal((await custom.settings()).maxDailyBytes, limit); await custom.stop();
  }
  assert.equal(state.saved, 0); assert.deepEqual(state.deletes, []);
});

test('3 TB daily byte settings persist and reject values beyond the supported budget', async t => {
  const { service, options, connect } = await fixture(t); await connect({ maxDailyBytes: DAILY_BYTES });
  for (const limit of [DAILY_BYTES + 1, DAILY_BYTES + 0.5, Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(() => service.configure({ maxDailyBytes: limit }), /容量/);
  await service.stop(); const reopened = createQuark(options); t.after(() => reopened.stop());
  assert.equal((await reopened.settings()).maxDailyBytes, DAILY_BYTES);
});

test('100 daily transfers persist across restart, reject invalid settings and stop the 101st transfer before saving', async t => {
  const { service, options, metadata, state, connect, save } = await fixture(t);
  await connect({ maxDailyTransfers: 100 }); await save();
  const settings = metadata.get('quark-settings-v1');
  for (const value of [0, 101, 1.5, '100']) await assert.rejects(service.configure({ maxDailyTransfers: value }), error => error.status === 400);
  assert.equal(metadata.get('quark-settings-v1'), settings);
  await service.stop();
  const registry = JSON.parse(metadata.get('quark-registry-v1')), first = registry.assets[0];
  registry.assets = [first, ...Array.from({ length: 98 }, (_, i) => ({ ...first, id: (i + 1).toString(16).padStart(32, '0'), fid: 'historical-' + i }))];
  metadata.set('quark-registry-v1', JSON.stringify(registry));
  const reopened = createQuark(options); t.after(() => reopened.stop());
  assert.equal((await reopened.settings()).maxDailyTransfers, 100);
  const prepare = async fid => {
    state.source = [sourceVideo(fid)];
    const shares = await reopened.resources(detail), shareId = shares.resources[0].id;
    const files = await reopened.files(detail, { shareId });
    return reopened.prepare(detail, { shareId, fileId: files.files[0].id });
  };
  assert.equal((await prepare('hundredth')).status, 'ready');
  assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets.length, 100);
  const count = state.saved;
  const denied = await prepare('hundred-and-first');
  assert.equal(denied.status, 'error'); assert.match(denied.reason, /上限/);
  assert.equal(state.saved, count); assert.deepEqual(state.deletes, []);
});

test('config plus authenticated root listing verifies Cookie before AES-GCM persistence and masked output', async t => {
  const { service, connect, metadata, dataDir, state } = await fixture(t); const settings = await connect();
  assert.equal(settings.configured, true); assert.deepEqual(state.calls.slice(0, 2).map(call => call.path), ['/config', '/file/sort']);
  const persisted = metadata.get('quark-settings-v1'); assert.ok(persisted.includes('ciphertext')); assert.ok(!persisted.includes(COOKIE)); assert.ok(!JSON.stringify(settings).includes('synthetic'));
  assert.equal((await readFile(resolve(dataDir, 'quark.key'))).length, 32); if (process.platform !== 'win32') assert.equal((await stat(resolve(dataDir, 'quark.key'))).mode & 0o777, 0o600);
  const reloaded = createQuark({ ...(await fixture(t)).options, store: { meta: key => metadata.get(key), setMeta: (key, value) => metadata.set(key, value) }, dataDir }); t.after(() => reloaded.stop());
  const copies = await Promise.all([reloaded.settings(), reloaded.settings()]); assert.ok(copies.every(copy => copy.configured));
  await service.clearAccount(); assert.equal((await service.settings()).configured, false); assert.equal(state.deletes.length, 0);
});

test('request Cookie copies support prefixes, token names and repeated pairs while requiring remote account verification', async t => {
  const { service, state, metadata } = await fixture(t);
  const samples = [
    [' Cookie: ' + COOKIE + ' ; ', COOKIE],
    ['cookie: __puus=synthetic-session', '__puus=synthetic-session'],
    ['new.session=synthetic-session; __puus=synthetic-session', 'new.session=synthetic-session; __puus=synthetic-session'],
    ['__puus=first-synthetic; __puus=second-synthetic', '__puus=first-synthetic; __puus=second-synthetic'],
  ];
  for (const [input, expected] of samples) {
    const before = state.calls.length;
    assert.equal((await service.configure({ cookie: input, enabled: true })).configured, true);
    assert.deepEqual(state.calls.slice(before).map(call => call.path), ['/config', '/file/sort']);
    assert.ok(state.calls.slice(before).every(call => call.options.headers.cookie === expected));
  }
  const saved = metadata.get('quark-settings-v1');
  state.beforeRequest = call => call.path === '/file/sort' ? reply(null, { code: 401, status: 401 }) : null;
  await assert.rejects(service.configure({ cookie: '__puus=expired-synthetic' }), /拒绝|登录/);
  assert.equal(metadata.get('quark-settings-v1'), saved);
  assert.equal(state.saved, 0); assert.equal(state.deletes.length, 0);
});

test('malformed Cookie and header injection are rejected before any network call', async t => {
  const { service, state, metadata } = await fixture(t);
  for (const cookie of ['Cookie:', 'Cookie: ; ;', 'Set-Cookie: __puus=x; HttpOnly', '[{"name":"__puus","value":"x"}]',
    '__puus=x\r\nHost: evil', '__puus=x\tHost:evil', '__puus=x\u0001', '__puus=x\u007f', 'not-a-cookie']) {
    await assert.rejects(service.configure({ cookie }), error => error.status === 400 && /Cookie 格式无效/.test(error.message));
  }
  assert.equal(state.calls.length, 0); assert.equal(metadata.has('quark-settings-v1'), false);
});

test('anonymous config success is insufficient and invalid Cookie/settings are never persisted', async t => {
  const { service, state, metadata } = await fixture(t);
  state.beforeRequest = call => call.path === '/file/sort' ? reply(null, { code: 401, status: 401 }) : null;
  await assert.rejects(service.configure({ cookie: COOKIE, enabled: true }), /拒绝|登录/); assert.equal(metadata.has('quark-settings-v1'), false);
  for (const input of [{ cookie: '__puus=only-anonymous' }, { cookie: '__kp=x\r\nHost: evil' }, { cookie: '__kp=x; __kp=y' }, { retentionDays: -1 }, { retentionDays: 366 }, { maxDailyTransfers: 0 }, { cleanupEnabled: 'true' }, { searchApi: 'http://127.0.0.1:8888/api/search' }]) await assert.rejects(service.configure(input));
  assert.equal((await service.settings()).configured, false);
});

test('missing or tampered key/ciphertext fails closed while account replacement can reconnect', async t => {
  const { service, options, connect, metadata, dataDir } = await fixture(t); await connect();
  await unlink(resolve(dataDir, 'quark.key')); const missing = createQuark(options); t.after(() => missing.stop()); assert.equal((await missing.settings()).configured, false); assert.match((await missing.settings()).lastError, /密钥|解密/);
  await writeFile(resolve(dataDir, 'quark.key'), Buffer.alloc(32, 2)); const wrong = createQuark(options); t.after(() => wrong.stop()); assert.equal((await wrong.settings()).configured, false);
  const stored = JSON.parse(metadata.get('quark-settings-v1')); stored.account.tag = Buffer.alloc(16).toString('base64'); metadata.set('quark-settings-v1', JSON.stringify(stored)); const tampered = createQuark(options); t.after(() => tampered.stop()); assert.equal((await tampered.settings()).configured, false);
  await service.clearAccount(); assert.equal((await service.settings()).configured, false);
});

test('public search preserves PanSou password/work title, validates shares and never receives account Cookie', async t => {
  const { service, state, connect } = await fixture(t, { defaultSearchApi: 'https://search.example/api/search' }); await connect();
  state.searchBody = JSON.stringify({ total: 2, results: [{ title: '合集', links: [{ type: 'quark', url: 'https://pan.quark.cn/s/aaaabbbbcccc', password: 'Ab12', work_title: '影片 2026' }, { type: 'baidu', url: 'https://pan.quark.cn.evil/s/abcdef123456' }] }] });
  const film = { ...detail, quarkShares: [] }, result = await service.resources(film); assert.equal(result.resources.length, 1); assert.equal(result.resources[0].name, '影片 2026'); assert.equal(result.resources[0].url, 'https://pan.quark.cn/s/aaaabbbbcccc?pwd=Ab12');
  const target = new URL(state.searchCalls[0].value); assert.equal(target.searchParams.get('kw'), '影片'); assert.equal(state.searchCalls[0].options.year, '2026'); assert.equal(target.searchParams.get('cloud_types'), 'quark'); assert.equal(target.searchParams.get('conc'), '2');
  const list = await service.files(film, { shareId: result.resources[0].id }); assert.ok(list.files[0].id); const token = state.calls.find(call => call.path === '/share/sharepage/token'); assert.equal(token.body.passcode, 'Ab12'); assert.equal(token.options.headers.cookie, COOKIE);
  for (const bad of ['http://127.0.0.1/a', 'https://pan.quark.cn.evil/s/abcdef123456', 'https://evil.example/s/abcdef123456', 'file:///a', 'https://user:pw@pan.quark.cn/s/abcdef123456']) assert.equal((await service.resources({ ...detail, id: bad, quarkShares: [bad] })).resources.length, 1); // Only the safe search result survives.
});

test('external search requires the film title or an explicit alias and never registers unverified links for transfer', async t => {
  const { service, state } = await fixture(t);
  const film = { ...detail, title: '一路超平安', aliases: ['Known Alternate Title'], quarkShares: [] };
  state.searchBody = JSON.stringify({ results: [
    { title: '一路超平安 (2026) 4K', url: 'https://pan.quark.cn/s/matched123' },
    { title: 'Known Alternate Title 2026', url: 'https://pan.quark.cn/s/aliased123' },
    { title: '一路平安 2026', url: 'https://pan.quark.cn/s/wrongfilm123' },
    { title: '一路超平安 (2016)', url: 'https://pan.quark.cn/s/wrongyear123' },
    { url: 'https://pan.quark.cn/s/untitled123' },
    { title: '资源链接', url: 'https://pan.quark.cn/s/generic123' },
  ], unverified: [{ url: 'https://pan.quark.cn/s/poolunknown123' }, { url: 'https://pan.quark.cn.evil/s/unsafe123' }] });
  const result = await service.resources(film);
  assert.deepEqual(result.resources.map(row => new URL(row.url).pathname), ['/s/matched123', '/s/aliased123']);
  assert.deepEqual(result.unverified.map(row => new URL(row.url).pathname), ['/s/untitled123', '/s/generic123', '/s/poolunknown123']);
  assert.equal(result.unverified.every(row => !Object.hasOwn(row, 'id')), true);
  assert.equal(result.unverified.some(row => row.name === film.title), false);
  await assert.rejects(service.files(film, { shareId: 'untitled123' }), /分享资源/);
  assert.deepEqual(await service.resources(film), result); assert.equal(state.searchCalls.length, 1);
  const provided = await service.resources({ ...film, id: 'trusted-catalog', quarkShares: ['https://pan.quark.cn/s/provided123'] });
  assert.ok(provided.resources.some(row => new URL(row.url).pathname === '/s/provided123'));
  assert.equal((await service.resources({ ...film, id: 'wrong-catalog', quarkShares: [{ title: '其他影片', url: 'https://pan.quark.cn/s/wrongcatalog123' }] })).resources.some(row => new URL(row.url).pathname === '/s/wrongcatalog123'), false);
});

test('irrelevant, unverified and duplicate entries cannot exhaust the matched-resource budget', async t => {
  const { service, state } = await fixture(t);
  state.searchBody = JSON.stringify({ results: [
    ...Array.from({ length: 110 }, (_, i) => ({ title: '其他电影', url: `https://pan.quark.cn/s/wrongfilm${i}` })),
    ...Array.from({ length: 35 }, (_, i) => ({ url: `https://pan.quark.cn/s/untitled${i}` })),
    ...Array.from({ length: 35 }, () => ({ title: '影片 2026', url: 'https://pan.quark.cn/s/duplicate123' })),
    { work_title: '影片 2026', links: [{ note: '4K1080P', url: 'https://pan.quark.cn/s/lastmatch123' }] },
  ] });
  const result = await service.resources({ ...detail, quarkShares: [] });
  assert.deepEqual(result.resources.map(row => new URL(row.url).pathname), ['/s/duplicate123', '/s/lastmatch123']);
  assert.equal(result.resources[1].name, '影片 2026'); assert.equal(result.unverified.length, 10);
  state.searchBody = JSON.stringify({ title: '影片 2026', unverified: [{ url: 'https://pan.quark.cn/s/inherited123' }, { title: '影片 2026', url: 'https://pan.quark.cn/s/forcedunknown123' }] });
  const forced = await service.resources({ ...detail, id: 'force-unverified', quarkShares: [] });
  assert.equal(forced.resources.length, 0); assert.equal(forced.unverified.length, 2);
  assert.equal(forced.unverified.every(row => !Object.hasOwn(row, 'id')), true);
});

test('fixed PanSou sidecar requires explicit safe DI and nonempty saved search setting overrides environment', async t => {
  const { service, state } = await fixture(t, { defaultSearchApi: 'http://pansou:8888/api/search' }); await service.resources(detail); assert.equal(new URL(state.searchCalls[0].value).origin, 'http://pansou:8888');
  await service.configure({ searchApi: 'https://preferred.example/api/search' }); await service.resources(detail); assert.equal(new URL(state.searchCalls.at(-1).value).origin, 'https://preferred.example');
  await service.configure({ searchApi: '' }); await service.resources(detail); assert.equal(new URL(state.searchCalls.at(-1).value).origin, 'http://pansou:8888');
  await assert.rejects(service.configure({ searchApi: 'http://pansou:9999/api/search' }));
});

test('file candidates expose opaque IDs only and complete exact movie evidence permits one automatic save', async t => {
  const { service, state, connect, select } = await fixture(t); await connect({ autoSave: true });
  const selected = await select(); assert.equal(selected.files.files[0].match, true); assert.match(selected.fileId, /^[a-f0-9]{32}$/); assert.ok(!JSON.stringify(selected.files).includes('synthetic-file-token')); assert.ok(!JSON.stringify(selected.files).includes('share-video'));
  const result = await service.prepare(detail, { shareId: selected.shareId, line: 0, episode: 0, auto: true }); assert.equal(result.status, 'ready'); assert.equal(result.saved, true); assert.equal(result.category, 'movie'); assert.equal(state.saved, 1);
  const save = state.calls.find(call => call.path === '/share/sharepage/save'); assert.deepEqual(save.body.fid_list, ['share-video']); assert.notEqual(save.body.to_pdir_fid, '0');
});

test('series searches use complete work titles without episode/update suffixes and keep the selected episode for file matching', async t => {
  for (const [title, query, fileTitle] of [
    ['遮天', '遮天'], ['遮天 第42集', '遮天'], ['遮天 EP42', '遮天'], ['遮天 S01E42', '遮天'], ['遮天 更新至第56集', '遮天'], ['遮天（更新至第56集） 高清', '遮天'],
    ['一念永恒 完结季', '一念永恒', '一念永恒 完结季'], ['转生成为哥布林有什么问题吗？', '转生成为哥布林有什么问题吗?'], ['希望2026', '希望2026'],
  ]) await t.test(title, async t => {
    const { service, state, connect } = await fixture(t, { defaultSearchApi: 'https://search.example/api/search' }); await connect({ autoSave: true });
    const series = { ...detail, id: title, title, type: 'series', category: 'anime', lines: [{ episodes: [{ name: '第12集' }, { name: '第13集' }] }] };
    state.source = [sourceVideo('twelve', (fileTitle || query) + '.2026.EP12.mkv'), sourceVideo('thirteen', (fileTitle || query) + '.2026.EP13.mkv')];
    assert.equal((await service.prepare(series, { auto: true, episode: 0 })).status, 'ready');
    assert.equal((await service.prepare(series, { auto: true, episode: 1 })).status, 'ready');
    assert.equal(state.searchCalls.length, 1); assert.equal(new URL(state.searchCalls[0].value).searchParams.get('kw'), query); assert.equal(state.searchCalls[0].options.year, '2026');
    assert.equal(state.searchCalls[0].options.aliases.some(value => /第(?:12|13|42|56)集|更新至/.test(value)), false);
    assert.deepEqual(state.calls.filter(call => call.path === '/share/sharepage/save').map(call => call.body.fid_list), [['twelve'], ['thirteen']]);
  });
});

test('a series share folder update count never replaces the exact episode number selected inside it', async t => {
  const { service, state, connect } = await fixture(t); await connect({ autoSave: true });
  const series = { ...detail, title: '遮天 更新至第56集', type: 'series', category: 'anime', lines: [{ episodes: [{ name: '第12集' }] }] };
  state.source = [sourceVideo('twelve', '012.mkv'), sourceVideo('latest', '056.mkv')];
  state.beforeRequest = call => call.path === '/share/sharepage/detail' ? reply({ list: new URL(call.value).searchParams.get('pdir_fid') === '0' ? [{ fid: 'updated-folder', file_name: '遮天.2026.更新至56集', file: false }] : state.source }) : undefined;
  assert.equal((await service.prepare(series, { auto: true })).status, 'ready');
  assert.deepEqual(state.calls.find(call => call.path === '/share/sharepage/save').body.fid_list, ['twelve']);
});

test('canonical series searches retain raw-title binding, original year and explicitly known season for automatic transfer', async t => {
  for (const [title, fileName, season, expected] of [
    ['遮天第2季', '遮天.2026.S02E12.mkv', undefined, 'ready'],
    ['遮天 第二季 更新至第56集', '遮天.2026.S02E12.mkv', undefined, 'ready'],
    ['遮天第2季', '遮天.2026.S01E12.mkv', undefined, 'needsSelection'],
    ['遮天第2季', '遮天.2026.S02E12.mkv', 1, 'needsSelection'],
    ['遮天第2季', '遮天.2025.S02E12.mkv', undefined, 'needsSelection'],
    ['一念永恒 完结季', '一念永恒.2026.S02E12.mkv', undefined, 'needsSelection'],
  ]) await t.test(title + ' / ' + fileName + ' / ' + season, async t => {
    const { service, state, connect } = await fixture(t, { defaultSearchApi: 'https://search.example/api/search' }); await connect({ autoSave: true });
    const series = { ...detail, id: 'season', title, type: 'series', category: 'anime', season, lines: [{ episodes: [{ name: '第12集' }] }] };
    state.source = [sourceVideo('season-twelve', fileName)];
    assert.equal((await service.prepare(series, { auto: true })).status, expected);
    assert.equal(new URL(state.searchCalls[0].value).searchParams.get('kw'), title.startsWith('遮天') ? '遮天' : '一念永恒');
    assert.equal(state.saved, expected === 'ready' ? 1 : 0);
  });
  const { service, state, connect, select } = await fixture(t); await connect();
  const series = { ...detail, title: '遮天 更新至第56集', type: 'series', category: 'anime', lines: [{ episodes: [{ name: '第12集' }] }] };
  state.source = [sourceVideo('twelve', '遮天.2026.EP12.mkv')]; const selected = await select(series);
  assert.equal((await service.prepare({ ...series, title: '遮天 第12集' }, selected)).status, 'error'); assert.equal(state.saved, 0);
});

test('generic main-feature labels in known series never auto-transfer a season pack as a movie', async t => {
  for (const metadata of [{ type: 'series', category: 'movie' }, { category: 'tv' }, { category: 'anime' }, { category: 'movie', multiple: true }]) await t.test(JSON.stringify(metadata), async t => {
    const { service, state, connect } = await fixture(t); await connect({ autoSave: true });
    const series = { ...detail, title: '遮天', ...metadata, lines: [{ episodes: [{ name: '正片' }, ...(metadata.multiple ? [{ name: '正片' }] : [])] }] };
    state.source = [sourceVideo('pack', '遮天.2026.全集.mkv')];
    assert.equal((await service.prepare(series, { auto: true })).status, 'needsSelection'); assert.equal(state.saved, 0);
  });
});

test('movie query language suffixes become search aliases while exact file-title checks and embedded numeric titles remain intact', async t => {
  const { service, state, connect } = await fixture(t, { defaultSearchApi: 'https://search.example/api/search' }); await connect({ autoSave: true });
  const film = { ...detail, title: '一个部门的诞生国语', type: 'movie' };
  state.source = [sourceVideo('base-title', '一个部门的诞生.2026.mp4')]; assert.equal((await service.prepare(film, { auto: true })).status, 'needsSelection');
  state.source = [sourceVideo('exact-title', '一个部门的诞生国语.2026.mp4')]; assert.equal((await service.prepare(film, { auto: true })).status, 'ready');
  assert.equal(new URL(state.searchCalls[0].value).searchParams.get('kw'), '一个部门的诞生'); assert.deepEqual(state.searchCalls[0].options.aliases, ['一个部门的诞生国语']);
  await service.resources({ ...film, id: 'movie-aliases', aliases: ['正式别名', 'Another Title'] }); assert.deepEqual(state.searchCalls.at(-1).options.aliases, ['一个部门的诞生国语', '正式别名']);
  await service.resources({ ...detail, id: 'numeric-title', title: '希望2026', type: 'movie' }); assert.equal(new URL(state.searchCalls.at(-1).value).searchParams.get('kw'), '希望2026');
});

test('safe empty pool failures are not cached and the same work can recover immediately', async t => {
  const { service, state } = await fixture(t); const film = { ...detail, quarkShares: [] };
  state.searchBody = JSON.stringify({ results: [], reason: '\u0000Google 公开搜索暂不可用；' + '网络失败'.repeat(100), error: 'remote raw error must stay hidden', message: 'remote secret message' });
  const first = await service.resources(film); assert.equal(first.resources.length, 0); assert.ok(first.reason.startsWith('Google')); assert.ok(first.reason.length <= 300); assert.equal(first.reason.includes('remote'), false);
  state.searchBody = JSON.stringify({ results: [{ name: '影片', url: 'https://pan.quark.cn/s/recovered123' }] });
  const recovered = await service.resources(film); assert.equal(recovered.resources.length, 1); assert.equal(recovered.reason, undefined); assert.equal(state.searchCalls.length, 2);
  assert.deepEqual(await service.resources(film), recovered); assert.equal(state.searchCalls.length, 2);
  state.searchBody = JSON.stringify({ results: [] }); const refreshed = await service.resources(film, { webSearch: true }); assert.equal(refreshed.reason, undefined);
  assert.deepEqual(await service.resources(film), refreshed); assert.equal(state.searchCalls.length, 3);
  const emptyFilm = { ...film, id: 'empty', title: '正常空结果' }, empty = await service.resources(emptyFilm); assert.equal(empty.resources.length, 0); assert.equal(empty.reason, undefined);
  assert.deepEqual(await service.resources(emptyFilm), empty); assert.equal(state.searchCalls.length, 4);
});

test('pending public searches refresh their pool snapshot while completed share identities stay cached', async t => {
  const { service, state } = await fixture(t), film = { ...detail, quarkShares: [] };
  state.searchBody = JSON.stringify({ results: [], reason: '正在继续查找', pending: true, retryAfterMs: 1500 });
  const first = await service.resources(film); assert.deepEqual(first.resources, []); assert.equal(first.pending, true); assert.equal(first.retryAfterMs, 1500);
  assert.deepEqual(await service.resources(film), first); assert.equal(state.searchCalls.length, 2);
  state.searchBody = JSON.stringify({ results: [{ name: '影片 2026', url: 'https://pan.quark.cn/s/completed123', publishedAt: state.clock }] });
  const complete = await service.resources(film, { poll: true });
  assert.equal(complete.pending, undefined); assert.equal(complete.resources.length, 1); assert.equal(complete.resources[0].publishedAt, state.clock);
  assert.equal(state.searchCalls.length, 3); assert.equal(state.searchCalls.at(-1).options.poll, true);
  assert.deepEqual(await service.resources(film), complete); assert.equal(state.searchCalls.length, 3); assert.equal(state.saved, 0);
});

test('web and normal callers subscribe to their pool snapshots while sharing one rendered search and share identity', async t => {
  const metadata = new Map(), store = { meta: key => metadata.get(key), setMeta: (key, value) => metadata.set(key, value) };
  let release, renders = 0, requests = 0;
  const request = async url => { requests++; return textReply(url.includes('bing.com') ? '<rss><channel></channel></rss>' : '{"results":[]}'); };
  const pool = createQuarkSearchPool({ store, request, webRequest: request, googleSearch: async () => [], renderSearch: () => { renders++; return new Promise(resolve => { release = resolve; }); } });
  t.after(async () => { release?.([]); await pool.stop(); });
  const { service, state } = await fixture(t, { searchRequest: pool.request, defaultSearchApi: 'https://manual.example/api/search' });
  const film = { ...detail, quarkShares: [] };
  assert.equal((await service.resources(film, { webSearch: true })).pending, true);
  assert.equal((await service.resources(film)).pending, true, 'another normal caller subscribes to its own pool snapshot');
  assert.equal(renders, 1);
  const pendingRequests = requests;
  assert.equal((await service.resources(film)).pending, true);
  assert.equal(requests, pendingRequests, 'repeated normal subscribers read the existing pending snapshot without public requests');
  assert.equal(renders, 1);
  release([{ name: '影片 2026', url: 'https://pan.quark.cn/s/completed123', publishedAt: state.clock }]);
  for (let index = 0; index < 5; index++) await turn();
  const beforePoll = requests;
  const normal = await service.resources(film, { poll: true });
  const web = await service.resources(film, { webSearch: true, poll: true });
  assert.equal(normal.pending, undefined); assert.equal(web.pending, undefined);
  assert.equal(normal.resources.length, 1); assert.deepEqual(normal.resources, web.resources);
  assert.equal(normal.resources[0].publishedAt, state.clock);
  assert.equal(requests, beforePoll, 'polls read completed snapshots without making new public requests');
  assert.equal(renders, 1); assert.equal(state.saved, 0);
  assert.deepEqual(state.calls.map(call => call.path), ['/share/sharepage/token', '/share/sharepage/detail'], 'only the new candidate is checked at the official read-only endpoints');
});

test('pending snapshots refresh independently of their bounded poll interval', async t => {
  const { service, state } = await fixture(t), film = { ...detail, quarkShares: [] };
  state.searchBody = JSON.stringify({ results: [], pending: true, retryAfterMs: 'unsafe' });
  assert.equal((await service.resources(film)).retryAfterMs, 1500); state.clock += 1501;
  state.searchBody = JSON.stringify({ results: [] });
  const complete = await service.resources(film); assert.equal(complete.pending, undefined); assert.equal(state.searchCalls.length, 2);
  await service.resources(film, { poll: true }); assert.equal(state.searchCalls.length, 3, 'poll bypasses the completed one-minute cache too');
  for (const [delay, expected] of [[1, 500], [999999, 5000]]) {
    state.searchBody = JSON.stringify({ results: [], pending: true, retryAfterMs: delay });
    assert.equal((await service.resources({ ...film, id: 'delay-' + delay })).retryAfterMs, expected);
  }
});

test('polling at and after retry preserves verified resources while merging new ones with a bounded snapshot lifetime', async t => {
  const { service, state } = await fixture(t), film = { ...detail, quarkShares: [] };
  const old = 'https://pan.quark.cn/s/original123', recent = 'https://pan.quark.cn/s/recent123', later = 'https://pan.quark.cn/s/later123', invalid = 'https://pan.quark.cn/s/canceled123';
  state.beforeRequest = call => call.path.endsWith('/token') && call.body.pwd_id === 'canceled123' ? reply(null, { status: 404, code: 41001 }) : undefined;
  state.searchBody = JSON.stringify({ results: [{ name: '影片 2026 原分享', url: old }, { name: '影片 2026 已取消', url: invalid }] });
  const initial = await service.resources(film), originalId = initial.resources[0].id;
  assert.deepEqual(initial.resources.map(row => row.url), [old]);
  state.searchBody = JSON.stringify({ results: [{ name: '影片 2026 新分享', url: recent }], pending: true, retryAfterMs: 1500 });
  const more = await service.resources(film, { webSearch: true });
  assert.deepEqual(more.resources.map(row => row.url), [old, recent]);
  assert.equal(more.pending, true);
  state.clock += more.retryAfterMs;
  const exact = await service.resources(film, { webSearch: true, poll: true });
  assert.deepEqual(exact.resources.map(row => row.url), [old, recent]);
  assert.equal(exact.resources[0].id, originalId);
  state.clock += 45000;
  state.searchBody = JSON.stringify({ results: [{ name: '影片 2026 更晚分享', url: later }, { name: '另一影片 2026', url: 'https://pan.quark.cn/s/another123' }, { name: '影片 2025', url: 'https://pan.quark.cn/s/wrongyear123' }], pending: true, retryAfterMs: 1500 });
  const delayed = await service.resources(film, { webSearch: true, poll: true });
  assert.deepEqual(delayed.resources.map(row => row.url), [old, recent, later]);
  assert.equal(delayed.resources[0].id, originalId);
  assert.match(delayed.reason, /已隐藏 1 条/);
  assert.equal(state.searchCalls.at(-1).options.poll, true);
  state.searchBody = JSON.stringify({ results: [] });
  const unrelated = await service.resources({ ...film, id: 'isolated-pending-film', title: '另一影片' }, { poll: true });
  assert.deepEqual(unrelated.resources, []);
  assert.deepEqual(state.searchCalls.at(-1).options.knownShares, []);
  state.clock += 60000;
  const expired = await service.resources(film, { poll: true });
  assert.deepEqual(expired.resources, []);
  assert.equal(expired.pending, undefined);
  assert.equal(state.saved, 0);
});

test('channel progress is bounded and cached without transporting raw channel data', async t => {
  const { service, state } = await fixture(t);
  const film = { ...detail, quarkShares: [] };
  const progress = { attempted: 8, total: 40, failed: 1 };
  state.searchBody = JSON.stringify({ results: [], channelProgress: { ...progress, raw: 'private' } });
  assert.deepEqual((await service.resources(film)).channelProgress, progress);
  assert.deepEqual((await service.resources(film)).channelProgress, progress);
  state.searchBody = JSON.stringify({ results: [], channelProgress: { ...progress, failed: 9 } });
  assert.equal((await service.resources(film, { webSearch: true })).channelProgress, undefined);
});

test('a long search does not rescan failed links on each poll, but explicit retry and new candidates still work', async t => {
  const { service, state } = await fixture(t);
  const film = { ...detail, title: '我，许可', quarkShares: [] };
  const link = { name: '我许可 (2026)', url: 'https://pan.quark.cn/s/unavailable01' };
  const fresh = { ...link, url: 'https://pan.quark.cn/s/anothercode01' };
  let attempts = 0, restored = false;
  state.beforeRequest = call => {
    if (!call.path.endsWith('/token') || call.body.pwd_id !== 'unavailable01') return;
    attempts++;
    if (!restored) return reply(null, { status: 404, code: 41001 });
  };
  state.searchBody = JSON.stringify({ results: [link], pending: true });
  assert.equal((await service.resources(film, { webSearch: true })).hiddenCount, 1);
  state.clock += 35000;
  state.searchBody = JSON.stringify({ results: [fresh], moreAvailable: true });
  const polled = await service.resources(film, { webSearch: true, poll: true });
  assert.equal(attempts, 1);
  assert.equal(polled.moreAvailable, true);
  assert.deepEqual(polled.resources.map(row => row.url), [fresh.url]);
  restored = true;
  const retried = await service.resources(film, { webSearch: true, restart: true });
  assert.equal(attempts, 2);
  assert.equal(retried.resources.length, 2);
});

test('a later code unlocks a known share before its negative cache expires and keeps its own publication date', async t => {
  const film = { ...detail, title: '生化危机：爆发夜', quarkShares: [] };
  const url = 'https://pan.quark.cn/s/example123', providerCalls = [];
  const { service, store, state } = await fixture(t, {
    defaultSearchApi: 'https://mock.example/api/search', searchRequest: (address, options) => pool.request(address, options),
  });
  const at = state.clock, source = (offset, password) => ({ title: film.title + ' 2026', url, publishedAt: at + offset, password });
  let results = [source(-1000)];
  const pool = createQuarkSearchPool({ store, now: () => state.clock,
    request: async (address, options) => { providerCalls.push({ address, options }); return textReply(JSON.stringify({ results })); },
    webRequest: async () => textReply('<rss><channel></channel></rss>'), googleSearch: async () => [], renderSearch: async () => [],
  });
  t.after(() => pool.stop());
  state.beforeRequest = call => {
    if (call.path.endsWith('/token') && !call.body.passcode) return reply(null, { status: 404, code: 41001 });
  };
  const search = async () => {
    const snapshot = await service.resources(film, { webSearch: true, restart: true });
    await turn();
    return snapshot.pending ? service.resources(film, { webSearch: true, poll: true }) : snapshot;
  };
  const first = await search();
  assert.equal(first.hiddenCount, 1); assert.deepEqual(first.resources, []);
  state.clock += 5000;
  results = [source(-5000, 'A1')];
  const unlocked = await search();
  assert.equal(unlocked.resources.length, 1);
  assert.equal(new URL(unlocked.resources[0].url).searchParams.get('pwd'), 'A1');
  assert.equal(unlocked.resources[0].publishedAt, at - 1000);
  assert.equal(Object.hasOwn(unlocked.resources[0], 'passwordAt'), false);
  results = [source(-3000, 'B2')];
  const updated = await search();
  assert.equal(updated.resources[0].id, unlocked.resources[0].id);
  assert.equal(new URL(updated.resources[0].url).searchParams.get('pwd'), 'B2');
  results = [source(-4000, 'C3')];
  assert.equal(new URL((await search()).resources[0].url).searchParams.get('pwd'), 'B2');
  assert.ok(providerCalls.every(({ options }) => !options.knownShares && !options.knownShareCodeDates));
  assert.equal(state.saved, 0);
});

test('a scoped public result validates only the selected Quark folder, never the empty root', async t => {
  const film = { ...detail, title: '生化危机：爆发夜', quarkShares: [] };
  const folder = 'b'.repeat(32), url = 'https://pan.quark.cn/s/example123?pwd=A1#/list/share/' + folder;
  const { service, store, state } = await fixture(t, {
    defaultSearchApi: 'https://mock.example/api/search', searchRequest: (address, options) => pool.request(address, options),
  });
  const pool = createQuarkSearchPool({ store, now: () => state.clock,
    request: async () => textReply(JSON.stringify({ results: [{ name: film.title + ' 2026', url }] })),
    webRequest: async () => textReply('<rss><channel></channel></rss>'), googleSearch: async () => [], renderSearch: async () => [],
  });
  t.after(() => pool.stop());
  const folders = [];
  state.beforeRequest = call => {
    if (!call.path.endsWith('/detail')) return;
    const parent = new URL(call.value).searchParams.get('pdir_fid'); folders.push(parent);
    return reply({ list: parent === folder ? [{ ...sourceVideo('vid', film.title + '.mkv'), pdir_fid: folder }] : [] });
  };
  const found = await service.resources(film, { webSearch: true });
  assert.deepEqual(found.resources.map(row => row.url), [url]);
  assert.deepEqual(folders, [folder]); assert.equal(state.saved, 0);
});

test('more admits fresh candidates after thirty historical rows without repeating negative probes and expired negatives recover', async t => {
  const { service, state } = await fixture(t), film = { ...detail, quarkShares: [] };
  const rows = (prefix, count) => Array.from({ length: count }, (_, index) => ({ name: '影片 2026', url: `https://pan.quark.cn/s/${prefix}${String(index).padStart(6, '0')}` + (prefix === 'oldshare' && !index ? '?pwd=AB12' : '') }));
  let recovered = false;
  state.beforeRequest = call => {
    if (call.path.endsWith('/token') && call.body.pwd_id.startsWith('oldshare') && Number(call.body.pwd_id.slice(8)) >= 11 && !(recovered && call.body.pwd_id === 'oldshare000011')) return reply(null, { status: 404, code: 41001 });
  };
  state.searchBody = JSON.stringify({ results: rows('oldshare', 30) });
  const initial = await service.resources(film), originalIds = initial.resources.map(row => row.id);
  assert.equal(initial.resources.length, 11);
  const before = state.calls.length;
  state.searchBody = JSON.stringify({ results: [...rows('oldshare', 30), ...rows('newshare', 10)] });
  const more = await service.resources(film, { webSearch: true });
  assert.equal(more.resources.length, 21);
  assert.deepEqual(more.resources.slice(0, 11).map(row => row.id), originalIds);
  const known = state.searchCalls.at(-1).options.knownShares;
  assert.equal(known.length, 30);
  assert.ok(known.includes('https://pan.quark.cn/s/oldshare000011'), 'the negative candidate is also known to the pool');
  assert.ok(known.includes('https://pan.quark.cn/s/oldshare000000'));
  assert.ok(known.every(url => new URL(url).search === ''), 'known-share hints contain identities without extraction passwords');
  const newCalls = state.calls.slice(before).filter(call => call.path.endsWith('/token'));
  assert.equal(newCalls.filter(call => call.body.pwd_id.startsWith('newshare')).length, 10);
  assert.equal(newCalls.filter(call => call.body.pwd_id.startsWith('oldshare') && Number(call.body.pwd_id.slice(8)) >= 11).length, 0);
  assert.equal(newCalls.filter(call => call.body.pwd_id.startsWith('oldshare')).length, 11, 'previously valid shares are still freshly checked');
  recovered = true; state.clock += 30001;
  const recovery = await service.resources(film, { poll: true });
  assert.equal(recovery.resources.length, 22);
  assert.ok(recovery.resources.some(row => row.url.endsWith('/oldshare000011')));
  assert.equal(state.saved, 0);
});

test('the thirty fresh candidate budget spans pending polls and an explicit more starts the next bounded round', async t => {
  const { service, state } = await fixture(t), film = { ...detail, quarkShares: [] };
  const rows = (prefix, count) => Array.from({ length: count }, (_, index) => ({ name: '影片 2026', url: `https://pan.quark.cn/s/${prefix}${String(index).padStart(6, '0')}` }));
  let active = 0, maximumActive = 0;
  state.beforeRequest = async call => { if (call.path.startsWith('/share/sharepage/')) { maximumActive = Math.max(maximumActive, ++active); await turn(); active--; } };
  state.searchBody = JSON.stringify({ results: rows('original', 1) });
  const original = (await service.resources(film)).resources[0];
  const pending = prefix => JSON.stringify({ results: rows(prefix, 20), pending: true, retryAfterMs: 1500 });
  state.searchBody = pending('batcha');
  assert.equal((await service.resources(film, { webSearch: true })).resources.length, 21);
  state.clock += 1500; state.searchBody = pending('batchb');
  assert.equal((await service.resources(film, { webSearch: true, poll: true })).resources.length, 31);
  state.clock += 1500; state.searchBody = pending('batchc');
  const before = state.calls.length, capped = await service.resources(film, { webSearch: true, poll: true });
  assert.equal(capped.resources.length, 31); assert.equal(capped.resources[0].id, original.id);
  assert.equal(capped.moreAvailable, true, 'excess matches must be available to the next round');
  assert.equal(state.searchCalls.at(-1).options.knownShares.length, 31);
  assert.equal(state.searchCalls.at(-1).options.knownShares.some(url => url.includes('/batchc')), false, 'budget-rejected candidates are not marked known');
  assert.equal(state.calls.slice(before).filter(call => call.path.endsWith('/token')).length, 0);
  assert.equal(state.calls.filter(call => call.path.endsWith('/token') && /^batch[abc]/.test(call.body.pwd_id)).length, 30);
  const next = await service.resources(film, { webSearch: true });
  assert.equal(next.resources.length, 51); assert.equal(next.resources[0].id, original.id);
  assert.ok(maximumActive <= 2); assert.equal(state.saved, 0);
});

test('retained search history still uses the existing global one-hundred-twenty-eight share registration bound', async t => {
  const { service, state } = await fixture(t), firstFilm = { ...detail, id: 'registry-film-0' };
  let first;
  for (let movie = 0; movie < 7; movie++) {
    const film = { ...detail, id: 'registry-film-' + movie, quarkShares: Array.from({ length: 20 }, (_, index) => `https://pan.quark.cn/s/registered${String(movie * 20 + index).padStart(6, '0')}`) };
    const result = await service.resources(film); assert.equal(result.resources.length, 20);
    if (!movie) first = result.resources;
  }
  await assert.rejects(service.files(firstFilm, { shareId: first[11].id }), /过期/);
  assert.equal((await service.files(firstFilm, { shareId: first[12].id })).files.length, 1);
  assert.equal(state.saved, 0);
});

test('cold catalog-provided shares and search candidates share the same thirty fresh candidate budget', async t => {
  const { service, state } = await fixture(t);
  const urls = (prefix, count) => Array.from({ length: count }, (_, index) => `https://pan.quark.cn/s/${prefix}${String(index).padStart(6, '0')}`);
  const film = { ...detail, quarkShares: urls('provided', 20) };
  state.searchBody = JSON.stringify({ results: urls('searched', 30).map(url => ({ name: '影片 2026', url })), pending: true });
  const initial = await service.resources(film);
  assert.equal(initial.resources.length, 30);
  assert.equal(state.calls.filter(call => call.path.endsWith('/token') && call.body.pwd_id.startsWith('provided')).length, 20);
  assert.equal(state.calls.filter(call => call.path.endsWith('/token') && call.body.pwd_id.startsWith('searched')).length, 10);
  const before = state.calls.length;
  state.searchBody = JSON.stringify({ results: urls('laterpage', 30).map(url => ({ name: '影片 2026', url })), pending: true });
  assert.equal((await service.resources(film, { poll: true })).resources.length, 30);
  assert.equal(state.calls.slice(before).filter(call => call.path.endsWith('/token')).length, 0);
  assert.equal(state.saved, 0);
});

test('explicit web polling passes the existing query scope without another transfer or normal-search substitution', async t => {
  const { service, state } = await fixture(t), film = { ...detail, quarkShares: [] };
  state.searchBody = JSON.stringify({ results: [], pending: true });
  assert.equal((await service.resources(film, { webSearch: true })).pending, true);
  state.searchBody = JSON.stringify({ results: [{ name: '影片 2026', url: 'https://pan.quark.cn/s/webcomplete123' }] });
  const complete = await service.resources(film, { webSearch: true, poll: true });
  assert.equal(complete.pending, undefined); assert.equal(complete.resources.length, 1);
  assert.equal(state.searchCalls.at(-1).options.webSearch, true); assert.equal(state.searchCalls.at(-1).options.poll, true);
  assert.equal(state.searchCalls.at(-1).options.year, '2026'); assert.equal(state.saved, 0);
});

test('automatic single-episode transfers recognize bounded episode notation and Chinese hundreds through the share listing', async t => {
  for (const [selected, fileName, season, folder] of [
    ['第12集', '剧集.2026.S01E012.1080p.H265.mkv', 1],
    ['EP12', '剧集.2026.EP12.mkv'],
    ['Episode 12', '剧集.2026.Episode12.mkv'],
    ['第十二集', '剧集.2026.1x12.mkv', 1],
    ['第十二话', '剧集.2026.第十二话.mkv'],
    ['第101话', '剧集.2026.第一百零一话.mkv'],
    ['第一百二十集', '剧集.2026.EP120.mkv'],
    ['第999集', '剧集.2026.第九百九十九集.mkv'],
    ['第201集', '剧集.2026.第两百零一集.mkv'],
    ['ＥＰ１２', '剧集.2026.EP12.mkv'],
    ['S01E012', '012.mkv', 1, '剧集.2026'],
  ]) await t.test(selected + ' / ' + fileName, async t => {
    const { service, state, connect, metadata } = await fixture(t); await connect({ autoSave: true });
    const series = { ...detail, id: 'episodes', title: '剧集', category: 'tv', season, lines: [{ episodes: [{ name: selected }] }] };
    state.source = [sourceVideo('target', fileName), sourceVideo('other', '剧集.2026.EP121.mkv')];
    if (folder) state.beforeRequest = call => call.path === '/share/sharepage/detail' ? reply({ list: new URL(call.value).searchParams.get('pdir_fid') === '0' ? [{ fid: 'series-folder', file_name: folder, file: false }] : state.source }) : undefined;
    const resources = await service.resources(series), listing = await service.files(series, { shareId: resources.resources[0].id });
    assert.deepEqual(listing.files.filter(file => file.match).map(file => file.name), [fileName]); assert.equal(listing.ambiguous, false);
    const result = await service.prepare(series, { auto: true }); assert.equal(result.status, 'ready'); assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets[0].sourceName, fileName);
    const transfer = state.calls.find(call => call.path === '/share/sharepage/save'); assert.deepEqual(transfer.body.fid_list, ['target']); assert.equal(state.saved, 1);
  });
});

test('episode ranges, metadata numbers and conflicting or ambiguous seasons never choose an automatic transfer', async t => {
  for (const [selected, names, season, folder] of [
    ['第12集', ['剧集.2026.EP120.mkv']],
    ['第12集', ['剧集.2026.EP1200.mkv']],
    ['第1集', ['2026.2160p60fps.H265.DTS5.1.mkv'], undefined, '剧集.2026'],
    ['第12集', ['剧集.2025.EP12.mkv']],
    ['第1集', ['剧集.2026.E01-E02.mkv']],
    ['第1集', ['01-02.mkv'], undefined, '剧集.2026'],
    ['第1集', ['剧集.2026.第1-2集.mkv']],
    ['第十二集', ['剧集.2026.第十二至十三集.mkv']],
    ['第1集', ['剧集.2026.E01+E02.mkv']],
    ['第1集', ['剧集.2026.S02E01.mkv'], 1],
    ['第1集', ['剧集.2026.S02E01.mkv']],
    ['第1集', ['剧集.2026.EP01.mkv'], 2],
    ['第1集', ['剧集.2026.S01E01.S02E01.mkv'], 1],
    ['S02E01', ['剧集.2026.S01E01.mkv'], 1],
    ['第12集', ['剧集.2026.EP12.720p.mkv', '剧集.2026.EP12.1080p.mkv']],
    ['第1-2集', ['剧集.2026.EP01.mkv']],
  ]) await t.test(selected + ' / ' + names.join(',') + ' / ' + season, async t => {
    const { service, state, connect } = await fixture(t); await connect({ autoSave: true });
    const series = { ...detail, id: 'ambiguous-episodes', title: '剧集', category: 'anime', season, lines: [{ episodes: [{ name: selected }] }] };
    state.source = names.map((value, index) => sourceVideo('candidate-' + index, value));
    if (folder) state.beforeRequest = call => call.path === '/share/sharepage/detail' ? reply({ list: new URL(call.value).searchParams.get('pdir_fid') === '0' ? [{ fid: 'series-folder', file_name: folder, file: false }] : state.source }) : undefined;
    const result = await service.prepare(series, { auto: true }); assert.equal(result.status, 'needsSelection'); assert.equal(state.saved, 0);
    assert.equal(state.calls.some(call => call.path === '/share/sharepage/save' || call.path === '/file' && call.options.method === 'POST'), false);
  });
});

test('explicit catalog aliases reach the search pool as local options without entering the public URL or headers', async t => {
  const { service, state } = await fixture(t); const aliases = ['公开别名', 'Known Alternate Title'];
  await service.resources({ ...detail, aliases }); assert.equal(state.searchCalls.length, 1);
  assert.deepEqual(state.searchCalls[0].options.aliases, aliases);
  assert.equal(aliases.some(alias => decodeURIComponent(state.searchCalls[0].value).includes(alias)), false);
  assert.equal(JSON.stringify(state.searchCalls[0].options.headers).includes('Known Alternate Title'), false);
});

test('public share dates are bounded, sorted newest first and merged without losing extraction passwords', async t => {
  const { service, state } = await fixture(t); const at = state.clock;
  const row = (id, label, publishedAt, password) => ({ url: 'https://pan.quark.cn/s/' + id, name: '影片 ' + label, publishedAt, password });
  state.searchBody = JSON.stringify({ results: [
    row('aaaaaa', '较旧有提取码', at - 20, 'A1'), row('aaaaaa', '较新无提取码', at - 10), row('aaaaaa', '最新无提取码', at - 2), row('aaaaaa', '最新提取码', at - 5, 'B2'), row('aaaaaa', '过时提取码', at - 30, 'C3'),
    row('bbbbbb', '最新资源', at), row('cccccc', '无日期资源', undefined),
    row('dddddd', '错误未来日期', at + DAY + 1), row('eeeeee', '错误负日期', -1), row('ffffff', '错误字符串日期', String(at)),
  ] });
  const film = { ...detail, quarkShares: [] }, result = await service.resources(film);
  assert.deepEqual(result.resources.map(row => new URL(row.url).pathname), ['/s/bbbbbb', '/s/aaaaaa', '/s/cccccc', '/s/dddddd', '/s/eeeeee', '/s/ffffff']);
  assert.equal(result.resources[1].name, '影片 最新无提取码'); assert.equal(result.resources[1].publishedAt, at - 2); assert.equal(new URL(result.resources[1].url).searchParams.get('pwd'), 'B2');
  assert.equal(Object.hasOwn(result.resources[1], 'passwordAt'), false);
  assert.equal(result.resources.slice(2).every(row => !Object.hasOwn(row, 'publishedAt')), true);
  assert.deepEqual(await service.resources(film), result); assert.equal(state.searchCalls.length, 1);
});

test('an explicit web search bypasses the ordinary resource cache and preserves already found API shares', async t => {
  const { service, state } = await fixture(t); const film = { ...detail, quarkShares: [] };
  state.searchBody = JSON.stringify({ results: [{ url: 'https://pan.quark.cn/s/aaaaaa', name: '影片 API 资源', publishedAt: state.clock - 10 }] });
  const ordinary = await service.resources(film); assert.equal(ordinary.resources.length, 1);
  assert.deepEqual(await service.resources(film), ordinary); assert.equal(state.searchCalls.length, 1);
  state.searchBody = JSON.stringify({ results: [{ url: 'https://pan.quark.cn/s/bbbbbb', name: '影片 公开网页资源', publishedAt: state.clock }] });
  const result = await service.resources(film, { webSearch: true });
  assert.equal(state.searchCalls.length, 2); assert.equal(state.searchCalls[1].options.webSearch, true);
  assert.equal(state.searchCalls[1].options.forceRefresh, true);
  assert.deepEqual(result.resources.map(row => row.name), ['影片 公开网页资源', '影片 API 资源']);
  assert.deepEqual(await service.resources(film), result); assert.equal(state.searchCalls.length, 2);
});

test('only accessible shares containing a video appear, including untitled public links', async t => {
  const { service, state, connect } = await fixture(t); await connect();
  const film = { ...detail, quarkShares: [] };
  state.searchBody = JSON.stringify({ results: [
    { title: '影片 2026 可用', url: 'https://pan.quark.cn/s/available123' },
    { title: '影片 2026 已取消', url: 'https://pan.quark.cn/s/canceled123' },
    { title: '影片 2026 图片', url: 'https://pan.quark.cn/s/images123' },
    { url: 'https://pan.quark.cn/s/unknownbad123' },
  ] });
  state.beforeRequest = call => {
    if (!call.path.startsWith('/share/sharepage/')) return;
    assert.equal(call.options.headers.cookie, COOKIE, 'account credentials go only to the fixed official share API');
    const pwdId = call.body?.pwd_id || new URL(call.value).searchParams.get('pwd_id');
    if (pwdId === 'canceled123' || pwdId === 'unknownbad123') return reply(null, { code: 41001, status: 404 });
    if (pwdId === 'images123' && call.path.endsWith('/detail')) return reply({ list: [{ fid: 'poster', file_name: '海报.jpg', file: true, size: 1024 }] });
  };
  const result = await service.resources(film);
  assert.equal(result.resourceSnapshot, true); assert.equal(result.pending, undefined);
  assert.deepEqual(result.resources.map(row => new URL(row.url).pathname), ['/s/available123']);
  assert.equal(result.unverified, undefined); assert.match(result.reason, /已隐藏 3 条/);
  assert.equal(result.hiddenCount, 3);
  assert.match(result.reason, /2 条夸克未找到分享或目录（404）/);
  assert.match(result.reason, /1 条分享目录为空或没有视频文件/);
  assert.doesNotMatch(result.reason, /canceled123|images123|unknownbad123/);
  assert.equal(state.calls.some(call => ['/file', '/share/sharepage/save', '/file/delete', '/file/recycle/remove'].includes(call.path)), false);
  assert.deepEqual(await service.resources(film), result, 'hidden entries stay out of cached snapshots');
});

test('slow share verification returns a pending snapshot and polling reveals it without another search or probe', async t => {
  const { service, state } = await fixture(t);
  let release; const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  state.beforeRequest = async call => { if (call.path === '/share/sharepage/token') await gate; };
  const initial = await service.resources(detail);
  assert.deepEqual(initial.resources, []); assert.equal(initial.validationPending, true); assert.equal(initial.resourceSnapshot, true);
  assert.equal(state.calls.filter(call => call.path.endsWith('/token')).length, 1);
  release(); await turn();
  const complete = await service.resources(detail, { poll: true });
  assert.equal(complete.resources.length, 1); assert.equal(complete.pending, undefined);
  assert.equal(state.calls.filter(call => call.path.endsWith('/token')).length, 1);
  assert.equal(state.saved, 0);
});

test('a share canceled after its first verified search is removed by more and does not lose other shares', async t => {
  const { service, state } = await fixture(t);
  const film = { ...detail, quarkShares: [] };
  state.searchBody = JSON.stringify({ results: [{ title: '影片 2026 原分享', url: 'https://pan.quark.cn/s/original123' }] });
  const first = await service.resources(film); assert.equal(first.resources.length, 1);
  state.searchBody = JSON.stringify({ results: [{ title: '影片 2026 新分享', url: 'https://pan.quark.cn/s/newshare123' }] });
  state.beforeRequest = call => call.path.endsWith('/token') && call.body.pwd_id === 'original123' ? reply(null, { status: 404, code: 41001 }) : undefined;
  const more = await service.resources(film, { webSearch: true });
  assert.deepEqual(more.resources.map(row => new URL(row.url).pathname), ['/s/newshare123']);
  assert.equal(more.resourceSnapshot, true); assert.equal(state.searchCalls.at(-1).options.forceRefresh, true);
  assert.deepEqual((await service.resources(film)).resources, more.resources);
});

test('missing children leave confirmed videos selectable but block automatic transfers', async t => {
  const { service, state, connect } = await fixture(t); await connect();
  const target = 'a'.repeat(32), film = { ...detail, quarkShares: [detail.quarkShares[0] + '#/list/share/' + target] };
  const reads = [];
  state.beforeRequest = call => {
    if (!call.path.endsWith('/detail')) return;
    const parent = new URL(call.value).searchParams.get('pdir_fid');
    reads.push(parent);
    if (parent === target) return reply({ list: ['gone', 'available'].map(fid => ({ fid, file: false, file_name: fid, pdir_fid: target })) });
    if (parent === 'gone') return reads.length === 2 ? reply(null, { http: 404 }) : reply(null, { status: 404, code: 41007 });
    if (parent === 'available') return reply({ list: [{ ...sourceVideo(), pdir_fid: parent }] });
    throw new Error('unexpected directory');
  };
  const { resources } = await service.resources(film);
  assert.equal(resources.length, 1);
  const shareId = resources[0].id, listing = await service.files(film, { shareId });
  assert.deepEqual(reads, [target, 'gone', 'available', target, 'gone', 'available']);
  assert.equal(listing.truncated, true); assert.equal(listing.ambiguous, true);
  assert.equal(listing.files.length, 1); assert.equal(listing.files[0].match, true);
  const selection = { shareId, fileId: listing.files[0].id };
  assert.equal((await service.prepare(film, { ...selection, auto: true })).status, 'needsSelection');
  assert.equal(state.saved, 0);
  assert.equal((await service.resources(film)).resources[0].id, shareId);
  assert.equal((await service.prepare(film, { ...selection, auto: false })).status, 'ready');
});

test('short share pages use actual row counts for both validation and listing', async t => {
  const { service, state } = await fixture(t);
  const pages = [];
  state.beforeRequest = call => {
    if (!call.path.endsWith('/detail')) return;
    const page = Number(new URL(call.value).searchParams.get('_page'));
    pages.push(page);
    const list = page === 1 ? [{ fid: 'image', file_name: 'cover.jpg', file: true }] : [sourceVideo()];
    return textReply(JSON.stringify({ code: 0, data: { list }, metadata: { _total: '2' } }));
  };
  const { resources } = await service.resources(detail);
  const listing = await service.files(detail, { shareId: resources[0].id });
  assert.deepEqual(pages, [1, 2, 1, 2]);
  assert.equal(listing.truncated, false); assert.equal(listing.files.length, 1);
});

test('repeated rows or inconsistent share totals never authorize an automatic transfer', async t => {
  const { service, state, connect } = await fixture(t); await connect();
  const shareId = (await service.resources(detail)).resources[0].id;
  for (const mode of ['repeat', 'changed', 'missing']) {
    let reads = 0;
    state.beforeRequest = call => {
      if (!call.path.endsWith('/detail')) return;
      const first = ++reads === 1;
      const list = first || mode === 'repeat' ? [sourceVideo()] : [sourceSubtitle()];
      const total = first ? 2 : mode === 'changed' ? 3 : mode === 'repeat' ? 2 : undefined;
      return textReply(JSON.stringify({ code: 0, data: { list }, metadata: { _total: total } }));
    };
    const listing = await service.files(detail, { shareId });
    assert.equal(reads, 2); assert.equal(listing.files.length, 1);
    assert.equal(listing.truncated, true); assert.equal(listing.ambiguous, true);
    assert.equal((await service.prepare(detail, { shareId, fileId: listing.files[0].id, auto: true })).status, 'needsSelection');
  }
  assert.equal(state.saved, 0);
});

test('a revoked viewer or expired local selection cannot invalidate a verified share for other viewers', async t => {
  const { service, state, connect } = await fixture(t); await connect();
  const shareId = (await service.resources(detail)).resources[0].id;
  for (const status of [401, 403]) {
    const valid = () => { throw Object.assign(new Error('revoked'), { status }); };
    await assert.rejects(service.files(detail, { shareId, valid }), { status });
    assert.equal((await service.resources(detail)).resources[0]?.id, shareId);
  }
  state.clock += 600001;
  const other = { ...detail, id: 'other' }, fresh = (await service.resources(other)).resources[0];
  assert.notEqual(fresh.id, shareId);
  await assert.rejects(service.files(detail, { shareId }), { status: 404 });
  assert.equal((await service.resources(other)).resources[0]?.id, fresh.id);
});

test('a late rejection of a superseded extraction code cannot hide the newly checked share', async t => {
  const { service, state } = await fixture(t);
  const film = { ...detail, quarkShares: [] };
  const result = password => JSON.stringify({ results: [{ name: film.title, url: detail.quarkShares[0], password, publishedAt: state.clock }] });
  state.searchBody = result('OLD1');
  const shareId = (await service.resources(film)).resources[0].id;
  let release, entered;
  const blocked = new Promise(resolve => { entered = resolve; });
  state.beforeRequest = async call => {
    if (call.body?.passcode === 'OLD1') {
      entered(); await new Promise(resolve => { release = resolve; });
      return reply(null, { http: 403 });
    }
  };
  const failed = assert.rejects(service.files(film, { shareId }), { status: 403 });
  await blocked;
  try {
    state.clock++; state.searchBody = result('NEW2');
    const checked = await service.resources(film, { webSearch: true });
    assert.equal(new URL(checked.resources[0].url).searchParams.get('pwd'), 'NEW2');
  } finally { release(); }
  await failed;
  assert.equal((await service.resources(film)).resources[0]?.id, shareId);
});

test('a failed fresh file listing invalidates a previously verified share only temporarily', async t => {
  const { service, state } = await fixture(t);
  const first = await service.resources(detail), selected = first.resources[0]; assert.ok(selected);
  state.beforeRequest = call => call.path.endsWith('/token') ? reply(null, { status: 403, code: 403 }) : undefined;
  await assert.rejects(service.files(detail, { shareId: selected.id }), /拒绝访问/);
  assert.equal((await service.resources(detail)).resources.length, 0);
  state.beforeRequest = null; state.clock += 30001;
  assert.equal((await service.resources(detail)).resources[0].id, selected.id, 'temporary errors never permanently delete a resource');
});

test('a late old-account listing failure cannot invalidate a new account share snapshot', async t => {
  const { service, state, connect, select } = await fixture(t); await connect();
  const selected = await select();
  let release, entered; const reached = new Promise(resolve => { entered = resolve; });
  state.beforeRequest = async call => {
    if (call.path.endsWith('/token') && call.account === 'A') { entered(); await new Promise(resolve => { release = resolve; }); }
  };
  const oldRead = assert.rejects(service.files(detail, { shareId: selected.shareId }), cause => cause.status === 409);
  await reached;
  try {
    await connect({ cookie: COOKIE_B });
    assert.equal((await service.resources(detail)).resources.length, 1);
  } finally { release(); }
  await oldRead;
  assert.equal((await service.resources(detail)).resources.length, 1, 'old-epoch errors must not poison the current validator');
});

test('ambiguity, unknown years, mismatched seasons or episodes and incomplete selection prevent automatic saves', async t => {
  const { service, state, connect } = await fixture(t); await connect({ autoSave: true });
  for (const source of [[sourceVideo('x', '影片.mp4')], [sourceVideo('x', '影片.2025.mp4')], [sourceVideo('x', '影片2.2026.mp4')], [sourceVideo('x'), sourceVideo('y', '影片.2026.1080p.mp4')]]) { state.source = source; assert.equal((await service.prepare(detail, { auto: true })).status, 'needsSelection'); }
  state.source = [sourceVideo('x', '剧集.2026.S02E01.mp4')]; const series = { ...detail, id: 'series', title: '剧集', category: 'tv', lines: [{ episodes: [{ name: '第01集' }, { name: '第02集' }] }] };
  assert.equal((await service.prepare(series, { auto: true })).status, 'needsSelection'); assert.equal((await service.prepare({ ...series, season: 1 }, { auto: true })).status, 'needsSelection');
  state.source = [sourceVideo('x', '剧集.2026.S01E02.mp4')]; assert.equal((await service.prepare({ ...series, season: 1 }, { episode: 0, auto: true })).status, 'needsSelection');
  assert.equal((await service.prepare(detail, { line: 99, episode: 0, auto: true })).status, 'needsSelection'); assert.equal(state.saved, 0);
});

test('manually chosen opaque video is bound to its detail/share and saves exactly one file', async t => {
  const { service, connect, select, state } = await fixture(t); await connect(); state.source = [sourceVideo('x', '另一个文件.mkv')];
  const selected = await select(); assert.equal(selected.files.files[0].match, false);
  assert.equal((await service.prepare({ ...detail, id: 'different' }, { ...selected })).status, 'error');
  assert.equal((await service.prepare(detail, { fileId: 'user-file', shareId: selected.shareId })).status, 'error');
  assert.equal((await service.prepare(detail, { ...selected })).status, 'ready'); assert.equal(state.saved, 1);
});

test('share traversal stays within three directory levels and six requests and ignores nonvideo/folder leaves', async t => {
  const { service, state, select } = await fixture(t); state.source = [{ fid: 'folder', file_name: 'folder.mp4', file: false }, { fid: 'pdf', file_name: '影片.2026.pdf', file: true }, sourceVideo()];
  state.beforeRequest = call => call.path === '/share/sharepage/detail' ? reply({ list: [{ fid: 'next-' + state.calls.filter(value => value.path === call.path).length, file_name: 'deeper', file: false }, sourceVideo()] }) : null;
  const resource = (await service.resources(detail)).resources[0]; state.calls.length = 0;
  const listing = await service.files(detail, { shareId: resource.id }); assert.equal(listing.truncated, true); assert.ok(listing.files.every(file => /\.mp4$/.test(file.name))); assert.ok(state.calls.filter(call => call.path.startsWith('/share/sharepage')).length <= 6);
});

test('singleflight and durable pending tasks deduplicate saves and daily quota accounting', async t => {
  const { service, state, connect, select, metadata } = await fixture(t); await connect(); state.pending = true;
  const selected = await select(), options = { ...selected, line: 0, episode: 0 };
  const results = await Promise.all([service.prepare(detail, options), service.prepare(detail, options)]); assert.ok(results.every(result => result.status === 'pending')); assert.equal(state.saved, 1);
  assert.equal((await service.prepare(detail, options)).status, 'pending'); assert.equal(state.saved, 1); assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets.length, 1);
  state.pending = false; const ready = await service.prepare(detail, options); assert.equal(ready.status, 'ready'); assert.equal(state.saved, 1);
  await service.prepare(detail, options); assert.equal(state.saved, 1);
});

test('a lost save response persists an uncertain intent and restart never blindly repeats the transfer', async t => {
  const { service, state, connect, select, options, metadata } = await fixture(t); await connect(); const selected = await select(); state.saveLost = true;
  const first = await service.prepare(detail, selected); assert.equal(first.status, 'error'); assert.ok(!first.reason.includes(COOKIE)); assert.equal(state.saved, 1);
  assert.equal((await service.prepare(detail, selected)).status, 'pending'); assert.equal(state.saved, 1);
  const next = createQuark(options); t.after(() => next.stop()); const shares = await next.resources(detail), files = await next.files(detail, { shareId: shares.resources[0].id });
  const retry = await next.prepare(detail, { shareId: shares.resources[0].id, fileId: files.files[0].id }); assert.equal(retry.status, 'pending'); assert.equal(state.saved, 1); assert.ok(!JSON.stringify([...metadata.values()]).includes(COOKIE));
});

test('quota counts total daily bytes, never charges reuse and rejects unknown or excessive file sizes', async t => {
  const { service, state, connect, select } = await fixture(t); await connect({ maxDailyTransfers: 1, maxDailyBytes: 20 * GIB });
  const first = await select(); assert.equal((await service.prepare(detail, first)).status, 'ready'); assert.equal((await service.prepare(detail, first)).status, 'ready');
  state.source = [sourceVideo('second')]; const second = await select(); assert.match((await service.prepare(detail, second)).reason, /上限/); assert.equal(state.saved, 1);
  for (const size of [0, NaN, 21 * GIB]) { state.source = [sourceVideo('unknown', '影片.2026.mp4', size)]; const selected = await select(); assert.equal((await service.prepare(detail, selected)).status, 'error'); }
  await service.configure({ maxDailyTransfers: 10, maxDailyBytes: 5 * 1024 * 1024 }); state.source = [sourceVideo('bytes-limit')]; const selected = await select(); assert.match((await service.prepare(detail, selected)).reason, /上限/);
});

test('the default daily budget permits large files up to exactly 3 TB and still enforces total bytes', async t => {
  const { service, state, connect, select, save } = await fixture(t); await connect();
  let used = 0, count = 0;
  while (used < DAILY_BYTES) {
    const size = Math.min(100 * GIB, DAILY_BYTES - used);
    state.source = [sourceVideo('quota-' + count, '影片.2026.mp4', size)];
    assert.equal((await save()).status, 'ready'); used += size; count++;
  }
  assert.equal(used, DAILY_BYTES); assert.equal(state.saved, count);
  assert.equal((await service.prepare(detail, await select())).status, 'ready'); assert.equal(state.saved, count);
  state.source = [sourceVideo('over-three-tb', '影片.2026.mp4', 1024 * 1024)];
  assert.match((await service.prepare(detail, await select())).reason, /上限/); assert.equal(state.saved, count);
});

test('official cloud playback protocol accepts completed accessible video_info and keeps the matching media User-Agent', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save();
  const signed = 'https://video-cloud.quark.cn/stream.m3u8?auth_key=A%2BB%2FC&x=1';
  state.beforeRequest = call => {
    if (call.path !== '/file/v2/play') return;
    assert.match(call.options.headers['user-agent'], /quark-cloud-drive\/2\.5\.20/);
    assert.equal(call.options.headers.cookie, COOKIE); assert.equal(call.options.headers.referer, 'https://pan.quark.cn/');
    assert.deepEqual(call.body, { fid: 'saved-1', resolutions: 'normal,low,high,super,2k,4k', supports: 'fmp4,m3u8' });
    return reply({ default_resolution: 'high', origin_default_resolution: '4k', file_name: '影片.2026.mkv', video_list: [
      null,
      { resolution: '4k', accessable: false, video_info: { url: 'https://video-cloud.quark.cn/denied.m3u8', width: 3840, height: 2160, success: true, finish: true } },
      { resolution: '4k', accessable: true, video_info: { url: 'https://video-cloud.quark.cn/unfinished.m3u8', width: 3840, height: 2160, success: true, finish: false } },
      { resolution: 'super', accessable: true, supports_format: 'fmp4,m3u8', video_info: { url: signed, width: 1920, height: 1080, file_format: 'm3u8', codec: 'h264', fps: 25, audio: { codec: 'aac', channels: 2 }, success: true, finish: true } },
      { resolution: 'high', video_info: { url: 'https://video-cloud.quark.cn/lower.m3u8', width: 1280, height: 720, success: true, finish: true } },
    ] });
  };
  const result = await service.playback(saved.assetId, { valid: () => true });
  assert.equal(result.episode.url, signed); assert.equal(result.episode.type, 'hls'); assert.equal(result.metadata.mode, 'official');
  assert.deepEqual(result.metadata.quality, { width: 1920, height: 1080 });
  const cloud = state.calls.find(call => call.path === '/file/v2/play');
  assert.equal(result.headers['user-agent'], cloud.options.headers['user-agent']); assert.equal(result.headers.cookie, COOKIE);
  assert.equal(state.calls.filter(call => call.path === '/file/download').length, 0);
});

test('official file_format identifies a signed HLS URL without a playlist suffix', async t => {
  const { service, state, connect, save } = await fixture(t); await connect();
  state.source = [sourceVideo('original-hdr', '影片.2026.HEVC10bit.DTS.mkv')]; const saved = await save();
  const signed = 'https://video-cloud.quark.cn/cloud-stream?auth_key=A%2BB%2FC';
  state.beforeRequest = call => call.path === '/file/v2/play' ? reply({ video_list: [
    { accessable: 1, video_info: { url: signed, file_format: 'm3u8', width: 1920, height: 1080, codec: 'h264', audio: { codec: 'aac' } } },
  ] }) : undefined;
  const result = await service.playback(saved.assetId);
  assert.deepEqual(result.episode, { url: signed, type: 'hls', colorSpace: 'unknown' }); assert.equal(result.metadata.mode, 'official'); assert.equal(result.metadata.requiresCompatibility, true);
  assert.equal(state.calls.filter(call => call.path === '/file/download').length, 0);
});

test('official SDR streams are preferred and their adaptive master never mixes HDR, Dolby Vision or unknown colors', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); state.source = [sourceVideo('color-video', '影片.2026.DV.mkv')]; const saved = await save();
  const cloud = (label, height, dynamic_range) => ({ resolution: height >= 1080 ? 'super' : 'high', video_info: { url: `https://video-cloud.quark.cn/${label}.m3u8`, width: height * 16 / 9, height, codec: 'h264', audio: { codec: 'aac' }, ...(dynamic_range ? { dynamic_range } : {}) } });
  state.beforeRequest = call => call.path === '/file/v2/play' ? reply({ video_list: [cloud('dv', 1080, 'Dolby Vision'), cloud('sdr1080', 1080, 'SDR'), cloud('sdr720', 720, 'SDR'), cloud('pq', 1080, 'PQ'), cloud('unknown', 720)] }) : undefined;
  const result = await service.playback(saved.assetId);
  assert.equal(result.episode.colorSpace, 'sdr'); assert.equal(result.metadata.colorSpace, 'sdr');
  assert.ok(result.episode.url.includes('/sdr'));
  assert.equal(result.variants.length, 2); assert.ok(result.variants.every(row => row.colorSpace === 'sdr'));
  assert.equal(result.metadata.requiresCompatibility, false); assert.equal(result.metadata.mode, 'official');
  assert.equal(state.calls.filter(call => call.path === '/file/download').length, 0, 'compatible explicit SDR never fetches the original DV file');
});

test('original Dolby Vision uses one owned-file download instead of cloud AVC that lost its color and RPU metadata', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); state.source = [sourceVideo('color-video', '影片.2026.DoVi.mkv')]; const saved = await save();
  const rows = [1080, 720, 480].map((height, index) => ({ resolution: index ? 'high' : 'super', video_info: { url: `https://video-cloud.quark.cn/color-${height}.m3u8`, width: height === 1080 ? 1920 : height === 720 ? 1280 : 854, height, ...(index < 2 ? { codec: 'h264', audio: { codec: 'aac' } } : {}) } }));
  state.beforeRequest = call => call.path === '/file/v2/play' ? reply({ video_list: rows }) : undefined;
  rows.push({ video_info: { url: 'https://video-cloud.quark.cn/incompatible-sdr.m3u8', dynamic_range: 'SDR', codec: 'hevc', audio: { codec: 'aac' } } });
  const result = await service.playback(saved.assetId); assert.deepEqual(result.episode, { url: state.downloadUrl, type: 'mkv', colorSpace: 'dolby-vision' }); assert.equal(result.metadata.sourceColorSpace, 'dolby-vision');
  assert.equal(result.variants, undefined); assert.equal(result.metadata.requiresCompatibility, true);
  assert.equal(result.candidates, undefined); assert.equal(result.metadata.quality, undefined); assert.equal(result.metadata.mode, 'download');
  const download = state.calls.filter(call => call.path === '/file/download'); assert.equal(download.length, 1);
  assert.equal(download[0].body.fids.length, 1); assert.ok(state.files.some(file => file.fid === download[0].body.fids[0] && file.file_name === saved.name));
  assert.deepEqual(result.allowCookieOrigins, ['https://download.quark.cn']); assert.ok(!JSON.stringify(result.metadata).includes(state.downloadUrl));
  state.downloadUrl += '&renewed=synthetic'; const renewed = await service.playback(saved.assetId);
  assert.notEqual(renewed.metadata.version, result.metadata.version); assert.equal(renewed.metadata.mode, 'download');
});

test('the official Dolby fallback only offers streams eligible for SDR verification', async t => {
  const { service, state, connect, save } = await fixture(t); await connect();
  state.source = [sourceVideo('color-video', '影片.2026.DoVi.mkv')]; const saved = await save();
  const cloud = (name, details) => ({ video_info: { url: `https://video-cloud.quark.cn/${name}.mp4`, codec: 'h264', audio: { codec: 'aac' }, ...details } });
  const rows = [cloud('sdr', { dynamic_range: 'SDR' }), cloud('unknown'), cloud('hdr', { dynamic_range: 'PQ' }),
    cloud('hevc', { dynamic_range: 'SDR', codec: 'hevc' }), cloud('incompatible-audio', { audio: { codec: 'dts' } }),
    cloud('codec-unspecified', { codec: undefined })];
  state.beforeRequest = call => call.path === '/file/v2/play' ? reply({ video_list: rows }) : undefined;
  const result = await service.playback(saved.assetId, { officialSdrFallback: true });
  assert.equal(result.metadata.mode, 'official');
  assert.equal(result.metadata.sourceColorSpace, 'dolby-vision');
  assert.deepEqual(result.candidates.map(row => [new URL(row.url).pathname, row.colorSpace]), [['/sdr.mp4', 'sdr'], ['/unknown.mp4', 'unknown']]);
  assert.equal(result.variants, undefined);
  assert.equal(result.qualityOptions, undefined);
  rows.splice(0, 2);
  await assert.rejects(service.playback(saved.assetId, { officialSdrFallback: true }), /夸克未提供可核验的官方备用流/);
  assert.equal(state.calls.filter(call => call.path === '/file/download').length, 0);
});

test('embedded subtitle lookup requests the verified Quark original instead of the official adaptive stream', async t => {
  const { service, state, connect, save } = await fixture(t); await connect();
  const saved = await save();
  const result = await service.playback(saved.assetId, { originalFile: true });
  assert.equal(result.metadata.mode, 'download');
  assert.equal(result.episode.url, state.downloadUrl);
  assert.equal(state.calls.filter(call => call.path === '/file/v2/play').length, 0);
  const downloads = state.calls.filter(call => call.path === '/file/download');
  assert.equal(downloads.length, 1);
  assert.ok(state.files.some(file => file.fid === downloads[0].body.fids[0] && file.file_name === saved.name));
});

test('verified original file color risk stays separate from unmarked cloud candidates and invalidates their version', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save();
  const first = await service.playback(saved.assetId); assert.equal(first.metadata.sourceColorSpace, 'unknown'); assert.equal(first.episode.colorSpace, 'unknown');
  const file = state.files.find(row => row.file_name === saved.name);
  assert.ok(file); file.video_info = { dynamic_range: 'HDR' };
  const hdr = await service.playback(saved.assetId); assert.equal(hdr.metadata.sourceColorSpace, 'hdr'); assert.notEqual(hdr.metadata.version, first.metadata.version);
  file.video_info = { dolby_vision: true };
  const dv = await service.playback(saved.assetId); assert.equal(dv.metadata.sourceColorSpace, 'dolby-vision'); assert.notEqual(dv.metadata.version, hdr.metadata.version); assert.equal(dv.episode.colorSpace, 'dolby-vision'); assert.equal(dv.metadata.mode, 'download');
});

test('official color candidates stay bounded, exclude unusable URLs and invalidate cached verification when a stream changes', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save();
  const cloud = index => ({ video_info: { url: `https://quality${index}.quark.cn/cloud-${index}.m3u8`, width: 1920, height: 1080 + index * 100, codec: 'h264', audio: { codec: 'aac' } } });
  const list = Array.from({ length: 12 }, (_, index) => cloud(index));
  list.push({ trans_status: 'fail', ...cloud(20) }, { accessable: 0, ...cloud(21) }, { video_info: { url: 'http://127.0.0.1/private.m3u8' } });
  state.beforeRequest = call => call.path === '/file/v2/play' ? reply({ video_list: list }) : undefined;
  const first = await service.playback(saved.assetId);
  assert.equal(first.candidates.length, 8); assert.equal(first.candidates[0].url, first.episode.url); assert.equal(first.variants, undefined);
  assert.ok(first.candidates.every(row => row.colorSpace === 'unknown' && row.url.startsWith('https://quality') && row.height < 3000));
  assert.ok(first.candidates.every(row => first.allowCookieOrigins.includes(new URL(row.url).origin)));
  list[1].video_info.url = 'https://replacement.quark.cn/cloud-1.m3u8';
  const changed = await service.playback(saved.assetId); assert.notEqual(changed.metadata.version, first.metadata.version);
  assert.ok(changed.candidates.some(row => row.url.includes('replacement')));
});

test('known cloud HDR and original Dolby Vision are marked for safe compatibility instead of ordinary SDR scaling', async t => {
  for (const [name, tags, expected] of [['影片.2026.mp4', { color_transfer: 'smpte2084' }, 'pq'], ['影片.2026.mp4', { color_transfer: 'arib-std-b67' }, 'hlg'], ['影片.2026.mp4', { codec: 'dvhe.05.06' }, 'dolby-vision'], ['影片.2026.DV.mkv', null, 'dolby-vision'], ['影片.2026.HDR10.mkv', null, 'hdr']]) await t.test(expected, async () => {
    const { service, state, connect, save } = await fixture(t); await connect(); state.source = [sourceVideo('color-video', name)]; const saved = await save();
    state.beforeRequest = call => call.path === '/file/v2/play' ? tags ? reply({ video_list: [{ resolution: 'super', video_info: { url: state.playUrl, codec: 'h264', audio: { codec: 'aac' }, ...tags } }] }) : reply({ video_list: [] }) : undefined;
    const result = await service.playback(saved.assetId); assert.equal(result.episode.colorSpace, expected); assert.equal(result.metadata.colorSpace, expected);
    assert.equal(result.metadata.requiresCompatibility, true); assert.equal(result.variants, undefined);
  });
});

test('official pending, failed and inaccessible cloud streams never enter playback qualities', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save();
  const legacy = 'https://video-cloud.quark.cn/legacy.m3u8', ready = 'https://video-cloud.quark.cn/ready.m3u8';
  state.beforeRequest = call => call.path === '/file/v2/play' ? reply({ video_list: [
    { trans_status: 'transcoding', video_info: { url: 'https://pending.quark.cn/cloud.m3u8', width: 3840, height: 2160 } },
    { trans_status: 'fail', video_info: { url: 'https://failed.quark.cn/cloud.m3u8', width: 7680, height: 4320 } },
    { accessable: 0, video_info: { url: 'https://denied.quark.cn/cloud.m3u8', width: 1920, height: 1080 } },
    { accessable: 1, trans_status: 'success', video_info: { url: ready, width: 1920, height: 1080 } },
    { video_info: { url: legacy, width: 1280, height: 720, codec: { name: 'unknown' }, audio: { codec: null } } },
  ] }) : undefined;
  const result = await service.playback(saved.assetId);
  assert.equal(result.episode.url, ready); assert.deepEqual(result.candidates.map(row => row.url), [ready, legacy]);
  assert.equal(result.variants, undefined);
  assert.deepEqual(result.allowCookieOrigins, ['https://video-cloud.quark.cn']);
  assert.equal(state.calls.filter(call => call.path === '/file/download').length, 0);
});

test('explicit AVC and AAC win same-resolution duplicates without mixing known incompatible adaptive streams', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save();
  const legacy = 'https://video-cloud.quark.cn/unknown-720.m3u8', avc = 'https://video-cloud.quark.cn/avc-1080.m3u8', fourk = 'https://video-cloud.quark.cn/avc-4k.m3u8';
  state.beforeRequest = call => call.path === '/file/v2/play' ? reply({ video_list: [
    { video_info: { url: 'https://video-cloud.quark.cn/hevc-4k.m3u8', width: 3840, height: 2160, codec: 'hvc1.1.6.L153', audio: { codec: 'aac' } } },
    { video_info: { url: 'https://video-cloud.quark.cn/dolby-4k.m3u8', width: 3840, height: 2160, codec: 'dvhe.05.06', audio: { codec: 'aac' } } },
    { video_info: { url: 'https://video-cloud.quark.cn/dts-1080.m3u8', width: 1920, height: 1080, codec: 'h264', audio: { codec: 'dts' } } },
    { video_info: { url: 'https://video-cloud.quark.cn/hevc-1080.m3u8', width: 1920, height: 1080, codec: 'HEVC', audio: { codec: 'aac' } } },
    { video_info: { url: avc, width: 1920, height: 1080, codec: 'H264', audio: { codec: 'AAC' }, dynamic_range: 'SDR' } },
    { video_info: { url: fourk, width: 3840, height: 2160, codec: 'avc1.640033', audio: { codec: 'mp4a.40.2' }, dynamic_range: 'SDR' } },
    { video_info: { url: legacy, width: 1280, height: 720 } },
  ] }) : undefined;
  const result = await service.playback(saved.assetId);
  assert.equal(result.episode.url, avc); assert.deepEqual(result.metadata.quality, { width: 1920, height: 1080 });
  assert.deepEqual(result.variants.map(row => row.url), [avc, fourk]);
  assert.equal(state.calls.filter(call => call.path === '/file/download').length, 0);
});

test('a compatible cloud stream is not replaced by unknown adaptive alternatives', async t => {
  for (const type of ['mp4', 'hls']) await t.test(type, async t => {
    const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save();
    const signed = 'https://video-cloud.quark.cn/compatible?signature=only-this-stream';
    state.beforeRequest = call => call.path === '/file/v2/play' ? reply({ video_list: [
      { video_info: { url: 'https://video-cloud.quark.cn/unknown-1080.m3u8', width: 1920, height: 1080 } },
      { video_info: { url: 'https://video-cloud.quark.cn/unknown-720.m3u8', width: 1280, height: 720 } },
      { video_info: { url: signed, file_format: type === 'hls' ? 'm3u8' : 'mp4', ...(type === 'mp4' ? { width: 1920, height: 1080 } : {}), codec: 'h264', audio: { codec: 'aac' } } },
    ] }) : undefined;
    const result = await service.playback(saved.assetId);
    assert.deepEqual(result.episode, { url: signed, type, colorSpace: 'unknown' }); assert.equal(result.variants, undefined); assert.equal(result.metadata.mode, 'official');
    assert.equal(state.calls.filter(call => call.path === '/file/download').length, 0);
  });
});

test('manual cloud transfers resume only their own saved asset and a different file starts at zero', async t => {
  const { service, state, connect, select } = await fixture(t); await connect();
  const film = { ...detail, source: 'quark-library', id: '12345' };
  const firstSelection = await select(film), first = await service.prepare(film, { ...firstSelection, auto: false });
  assert.equal(first.position, 0); assert.equal(first.duration, 0);
  await service.progress(first.assetId, { position: 281, duration: 1200, ended: false });
  const again = await service.prepare(film, { ...firstSelection, auto: false });
  assert.equal(again.assetId, first.assetId); assert.equal(again.position, 281); assert.equal(again.duration, 1200);
  state.source = [sourceVideo('different-video', '影片.2026.1080p.mkv')];
  const secondSelection = await select(film), second = await service.prepare(film, { ...secondSelection, auto: false });
  assert.notEqual(second.assetId, first.assetId); assert.equal(second.position, 0); assert.equal(second.duration, 0);
  assert.equal(state.saved, 2);
});

test('a normal official download fallback uses desktop credentials and returns the signed MKV for NAS compatibility', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); state.source = [sourceVideo('mkv-original', '影片.2026.HEVC10bit.DTS.mkv', 16 * GIB)]; const saved = await save();
  const signed = 'https://download.quark.cn/original?auth_key=A%2BB&filename=movie.mkv';
  state.beforeRequest = call => {
    if (call.path === '/file/v2/play') return reply(null, { status: 403, code: 32003 });
    if (call.path === '/file/download') {
      assert.match(call.options.headers['user-agent'], /quark-cloud-drive\//); assert.equal(call.options.headers.cookie, COOKIE);
      assert.deepEqual(call.body, { fids: ['saved-1'] }); assert.equal(new URL(call.value).searchParams.get('uc_param_str'), '');
      return reply([{ fid: 'saved-1', file_name: '影片.2026.HEVC10bit.DTS.mkv', pdir_fid: 'app-folder-A', size: 16 * GIB, format_type: 'video/x-matroska', download_url: signed }]);
    }
  };
  const result = await service.playback(saved.assetId);
  assert.equal(result.episode.url, signed); assert.equal(result.episode.type, 'mkv'); assert.equal(result.metadata.mode, 'download'); assert.equal(result.metadata.requiresCompatibility, true);
  assert.equal(result.headers['user-agent'], state.calls.find(call => call.path === '/file/download').options.headers['user-agent']);
  assert.equal(result.headers.cookie, COOKIE); assert.deepEqual(result.allowCookieOrigins, ['https://download.quark.cn']);
  assert.equal(state.calls.filter(call => call.path === '/file/download').length, 1);
});

test('official playback response Cookies follow their own lease without changing the account', async t => {
  const { service, state, connect, save, metadata } = await fixture(t); await connect(); const saved = await save();
  const previous = metadata.get('quark-settings-v1'); let revision = 0;
  state.beforeRequest = call => {
    if (call.path !== '/file/v2/play') return;
    assert.equal(call.options.headers.cookie, COOKIE);
    const fresh = 'synthetic-play-session-' + ++revision;
    return reply({ video_list: [{ video_info: { url: state.playUrl, color_transfer: 'bt709' } }] }, { headers: { 'set-cookie': `__puus=${fresh}; Domain=.quark.cn; Path=/; Secure` } });
  };
  const first = await service.playback(saved.assetId), second = await service.playback(saved.assetId);
  assert.equal(first.headers.cookie, COOKIE.replace('synthetic-session', 'synthetic-play-session-1'));
  assert.equal(second.headers.cookie, COOKIE.replace('synthetic-session', 'synthetic-play-session-2'));
  assert.equal(first.metadata.mode, 'official'); assert.equal(second.metadata.mode, 'official');
  assert.equal(metadata.get('quark-settings-v1'), previous);
  assert.doesNotMatch(JSON.stringify([...metadata.values()]), /synthetic-play-session/);
});

test('official playback response Cookie updates cover every credential origin or retain the account Cookie', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save();
  for (const [header, targets, fresh] of [
    ['Domain=.quark.cn; Path=/', ['https://video.quark.cn/main.m3u8', 'https://other.quark.cn/low.m3u8'], true],
    ['Domain=.quark.cn; Path=/', ['https://video.quark.cn/main.m3u8', 'https://video.uc.cn/low.m3u8'], false],
    ['Domain=.drive.quark.cn; Path=/', ['https://drive.quark.cn/main.m3u8', 'https://video.quark.cn/low.m3u8'], false],
    ['Path=/', ['https://video.quark.cn/main.m3u8'], false],
    ['Domain=.quark.cn; Path=/private', ['https://video.quark.cn/main.m3u8'], false],
    ['Domain=.quark.cn; Path=/; Max-Age=0', ['https://video.quark.cn/main.m3u8'], false],
  ]) {
    state.beforeRequest = call => call.path === '/file/v2/play' ? reply({ video_list: targets.map((url, index) => ({ video_info: { url, width: index ? 1280 : 1920, height: index ? 720 : 1080, color_transfer: 'bt709' } })) }, { headers: { 'set-cookie': '__puus=fresh-play; ' + header } }) : undefined;
    const descriptor = await service.playback(saved.assetId);
    assert.equal(descriptor.headers.cookie, fresh ? COOKIE.replace('synthetic-session', 'fresh-play') : COOKIE);
    assert.deepEqual(new Set(descriptor.allowCookieOrigins), new Set(targets.map(target => new URL(target).origin)));
  }
});

test('download fallback never inherits the official playback response Cookie', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save();
  for (const fresh of [undefined, 'synthetic-download-session']) {
    state.beforeRequest = call => {
      if (call.path === '/file/v2/play') return reply({ video_list: [] }, { headers: { 'set-cookie': '__puus=synthetic-play-session; Domain=.quark.cn; Path=/' } });
      if (call.path === '/file/download') {
        assert.equal(call.options.headers.cookie, COOKIE);
        return reply([{ fid: 'saved-1', download_url: state.downloadUrl }], { headers: fresh ? { 'set-cookie': `__puus=${fresh}; Domain=.quark.cn; Path=/` } : {} });
      }
    };
    const descriptor = await service.playback(saved.assetId);
    assert.equal(descriptor.metadata.mode, 'download');
    assert.equal(descriptor.headers.cookie, fresh ? COOKIE.replace('synthetic-session', fresh) : COOKIE);
  }
});

test('a download response refreshes only the signed media Cookie while the account and public response stay unchanged', async t => {
  const { service, state, connect, save, metadata } = await fixture(t); await connect(); const saved = await save();
  const previous = metadata.get('quark-settings-v1'), fresh = 'synthetic-fresh-download-session';
  state.beforeRequest = call => {
    if (call.path === '/file/v2/play') return reply({ video_list: [] });
    if (call.path === '/file/download') {
      assert.equal(call.options.headers.cookie, COOKIE);
      return reply([{ fid: 'saved-1', download_url: state.downloadUrl }], { headers: { 'set-cookie': ['__pus=unrelated-response; Domain=.quark.cn; Path=/', `__puus=${fresh}; Domain=.quark.cn; Path=/; Secure; HttpOnly; Max-Age=60`] } });
    }
  };
  let mediaReads = 0;
  const cloud = createQuarkMedia({ quark: service, now: () => state.clock, probeColor: async () => ({ colorSpace: 'sdr' }), request: async (target, options) => {
    mediaReads++; assert.equal(String(target), state.downloadUrl);
    assert.equal(options.headers.cookie, COOKIE.replace('synthetic-session', fresh));
    assert.equal(options.headers.referer, 'https://pan.quark.cn/'); assert.match(options.headers['user-agent'], /quark-cloud-drive\//);
    return Object.assign(Readable.from([Buffer.alloc(188)]), { statusCode: 206, headers: { 'content-type': 'video/mp4', 'content-length': '188', 'content-range': 'bytes 0-187/4096' }, finalUrl: String(target) });
  } });
  const lease = await cloud.playback(saved.assetId, { owner: 'fixture-owner' });
  const server = createServer(async (req, res) => {
    try { await cloud.serve(req, res, lease.id, new URL(req.url, 'http://localhost').searchParams.get('token')); }
    catch (error) { res.statusCode = error.status || 500; res.end('media test failed'); }
  });
  t.after(async () => { cloud.invalidate(); server.closeAllConnections(); await new Promise(done => server.close(done)); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const response = await fetch(`http://127.0.0.1:${server.address().port}${lease.response.url}`, { headers: { Range: 'bytes=0-187' } });
  assert.equal(response.status, 206); assert.equal((await response.arrayBuffer()).byteLength, 188); assert.equal(mediaReads, 1);
  assert.equal(JSON.stringify(lease.response).includes(fresh), false); assert.equal(JSON.stringify(await service.settings()).includes(fresh), false);
  assert.equal(metadata.get('quark-settings-v1'), previous); assert.equal(JSON.stringify([...metadata.values()]).includes(fresh), false);
});

test('download Cookie updates reject unrelated, expired, malformed and incorrectly scoped headers without changing the prior Cookie', async t => {
  const { service, state, connect, save, metadata } = await fixture(t); await connect(); const saved = await save();
  const previous = metadata.get('quark-settings-v1'), valid = '__puus=fresh; Domain=.quark.cn; Path=/; Secure';
  for (const header of [
    undefined, '__pus=unrelated; Domain=.quark.cn; Path=/', '__puus=fresh; Path=/',
    '__puus=fresh; Domain=.uc.cn; Path=/', '__puus=fresh; Domain=.cn; Path=/', '__puus=fresh; Domain=.quark.cn.evil.example; Path=/',
    '__puus=fresh; Domain=.quark.cn', '__puus=fresh; Domain=.quark.cn; Path=/private',
    valid + '; Domain=.quark.cn', valid + '; Path=/', valid + '; Max-Age=0', valid + '; Max-Age=-1', valid + '; Max-Age=invalid',
    valid + '; Expires=Thu, 01 Jan 1970 00:00:00 GMT', valid + '; Expires=invalid',
    '__puus=bad value; Domain=.quark.cn; Path=/', '__puus=bad,value; Domain=.quark.cn; Path=/', valid + '\r\nInjected: value',
    '__puus=' + 'x'.repeat(8192) + '; Domain=.quark.cn; Path=/', Array(17).fill(valid), [valid, 42],
  ]) {
    state.beforeRequest = call => {
      if (call.path === '/file/v2/play') return reply({ video_list: [] });
      if (call.path === '/file/download') return reply([{ fid: 'saved-1', download_url: state.downloadUrl }], { headers: { 'set-cookie': header } });
    };
    assert.equal((await service.playback(saved.assetId)).headers.cookie, COOKIE);
  }
  assert.equal(metadata.get('quark-settings-v1'), previous);
});

test('download response host-only Cookies stay on the exact API host while explicit Domain permits its subdomains', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save();
  for (const [domain, target, refreshed] of [
    ['', 'https://cdn.drive.quark.cn/file', false],
    ['; Domain=', 'https://cdn.drive.quark.cn/file', false],
    ['', 'https://drive.quark.cn/file', true],
    ['; Domain=', 'https://drive.quark.cn/file', true],
    ['; Domain=.drive.quark.cn', 'https://cdn.drive.quark.cn/file', true],
  ]) {
    state.beforeRequest = call => {
      if (call.path === '/file/v2/play') return reply({ video_list: [] });
      if (call.path === '/file/download') return reply([{ fid: 'saved-1', download_url: target }], { headers: { 'set-cookie': `__puus=host-scope-fresh${domain}; Path=/; Secure` } });
    };
    const descriptor = await service.playback(saved.assetId);
    assert.equal(descriptor.headers.cookie, refreshed ? COOKIE.replace('synthetic-session', 'host-scope-fresh') : COOKIE);
    assert.deepEqual(descriptor.allowCookieOrigins, [new URL(target).origin]);
  }
});

test('download Cookie refresh stays within the original total size cap and never follows an unrelated media origin', async t => {
  const { service, state, connect, save } = await fixture(t);
  const large = COOKIE + '; padding=' + 'x'.repeat(8000); await connect({ cookie: large }); const saved = await save();
  state.beforeRequest = call => {
    if (call.path === '/file/v2/play') return reply({ video_list: [] });
    if (call.path === '/file/download') return reply([{ fid: 'saved-1', download_url: state.downloadUrl }], { headers: { 'set-cookie': `__puus=${'f'.repeat(400)}; Domain=.quark.cn; Path=/; Secure` } });
  };
  assert.equal((await service.playback(saved.assetId)).headers.cookie, large);
  state.downloadUrl = 'https://download.uc.cn/file'; assert.equal((await service.playback(saved.assetId)).headers.cookie, large);
  state.downloadUrl = 'https://external.example/file'; assert.equal((await service.playback(saved.assetId)).headers.cookie, undefined);
});

test('a changed account rejects a playback response before its refreshed Cookie can be captured', async t => {
  for (const path of ['/file/v2/play', '/file/download']) await t.test(path, async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save();
  let enter, release, reads = 0; const entered = new Promise(done => { enter = done; });
  state.beforeRequest = async call => {
    if (call.path === '/file/v2/play' && path === '/file/download') return reply({ video_list: [] });
    if (call.path === path) {
      enter(); await new Promise(done => { release = done; });
      const headers = {}; Object.defineProperty(headers, 'set-cookie', { get() { reads++; return ['__puus=fresh; Domain=.quark.cn; Path=/']; } });
      return reply(path === '/file/v2/play' ? { video_list: [{ video_info: { url: state.playUrl } }] } : [{ fid: 'saved-1', download_url: state.downloadUrl }], { headers });
    }
  };
  const playback = service.playback(saved.assetId); await entered; await service.clearAccount(); release();
  await assert.rejects(playback, error => error.status === 409); assert.equal(reads, 0);
  });
});

test('subtitle downloads use their own fresh response Cookie and the same desktop User-Agent without persisting either', async t => {
  const { service, state, connect, save, metadata } = await fixture(t); await connect(); state.source.push(sourceSubtitle());
  const saved = await save(), [subtitle] = await service.subtitles(saved.assetId), previous = metadata.get('quark-settings-v1');
  let userAgent;
  state.beforeRequest = call => {
    if (call.path === '/file/download') {
      assert.equal(new URL(call.value).searchParams.get('uc_param_str'), ''); assert.equal(call.options.headers.cookie, COOKIE);
      userAgent = call.options.headers['user-agent']; assert.match(userAgent, /quark-cloud-drive\//);
      return reply([{ fid: 'saved-2', download_url: 'https://subtitle.quark.cn/caption.srt' }], { headers: { 'set-cookie': '__puus=fresh-subtitle; Domain=.quark.cn; Path=/; Secure' } });
    }
    if (call.value.startsWith('https://subtitle.quark.cn/')) {
      assert.equal(call.options.headers.cookie, COOKIE.replace('synthetic-session', 'fresh-subtitle')); assert.equal(call.options.headers['user-agent'], userAgent);
    }
  };
  assert.equal(await service.subtitle(saved.assetId, subtitle.id), SRT);
  assert.equal(metadata.get('quark-settings-v1'), previous); assert.equal(JSON.stringify([...metadata.values()]).includes('fresh-subtitle'), false);
});

test('official playback login rejection and rate limits never continue to the download endpoint', async t => {
  for (const status of [401, 429]) for (const http of [200, status]) await t.test(`${status} / HTTP ${http}`, async t => {
    const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save();
    state.beforeRequest = call => call.path === '/file/v2/play' ? reply(null, { code: status, status, http }) : undefined;
    await assert.rejects(service.playback(saved.assetId), error => error.status === status && (status !== 401 || error.quarkAuth === true));
    assert.equal(state.calls.filter(call => call.path === '/file/download').length, 0); assert.equal((await service.settings()).configured, true);
  });
});

test('Quark playback cancellation across official and download awaits never returns a URL or continues a revoked request', async t => {
  for (const phase of ['cloud', 'download']) for (const mutation of ['view', 'session', 'account', 'disable']) await t.test(`${phase} / ${mutation}`, async t => {
    const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save();
    let valid = true, revoked, release; const entered = new Promise(resolve => { revoked = resolve; });
    state.beforeRequest = async call => {
      if (call.path === '/file/v2/play' && phase === 'download') return reply({ video_list: [] });
      if (call.path === (phase === 'cloud' ? '/file/v2/play' : '/file/download')) { revoked(); await new Promise(resolve => { release = resolve; }); }
    };
    const validHook = () => { if (!valid && mutation === 'session') throw Object.assign(new Error('family login ended'), { status: 401 }); return valid; };
    const pending = service.playback(saved.assetId, { valid: validHook }); await entered;
    if (mutation === 'account') await service.clearAccount();
    else if (mutation === 'disable') await service.configure({ enabled: false });
    else valid = false;
    release(); await assert.rejects(pending, error => error.status === (mutation === 'session' ? 401 : 409));
    assert.equal(state.calls.filter(call => call.path === '/file/download').length, phase === 'download' ? 1 : 0);
    assert.equal(state.deletes.length, 0);
  });
});

test('a revoked playback authorization is checked before file validation or leasing the asset', async t => {
  const { service, state, connect, save, metadata } = await fixture(t); await connect(); const saved = await save();
  const before = metadata.get('quark-registry-v1'), calls = state.calls.length;
  await assert.rejects(service.playback(saved.assetId, { valid: () => false }), error => error.status === 409);
  assert.equal(state.calls.length, calls); assert.equal(metadata.get('quark-registry-v1'), before);
});

test('failure of both normal playback routes reports safe phases and numeric codes without exposing upstream secrets', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save();
  state.beforeRequest = call => {
    if (call.path === '/file/v2/play' || call.path === '/file/download') return textReply(JSON.stringify({ status: 500, code: call.path === '/file/download' ? 31105 : 32003, message: COOKIE + ' https://private.example/video?secret=sensitive-upstream' }));
  };
  await assert.rejects(service.playback(saved.assetId), error => error.status === 502 && /官方在线播放.*HTTP 200，API 32003.*原文件链接获取也失败.*HTTP 200，API 31105/.test(error.message) && !error.message.includes(COOKIE) && !error.message.includes('private.example') && !error.message.includes('sensitive-upstream'));
  assert.equal(state.calls.filter(call => call.path === '/file/download').length, 1);
});

test('playback retains official adaptive qualities and keeps stable category/version metadata', async t => {
  const { service, connect, save, state } = await fixture(t); await connect(); const saved = await save({ ...detail, category: 'adult' });
  const result = await service.playback(saved.assetId); assert.equal(result.episode.url, state.playUrl); assert.equal(result.episode.type, 'hls'); assert.deepEqual(result.metadata.quality, { width: 1920, height: 1080 }); assert.equal(result.metadata.category, 'adult'); assert.match(result.metadata.version, /^[a-f0-9]{24}$/);
  assert.deepEqual(result.allowCookieOrigins, ['https://video-cloud.quark.cn']); assert.equal(result.headers.cookie, COOKIE);
  const same = await service.playback(saved.assetId); assert.equal(same.metadata.version, result.metadata.version);
  await assert.rejects(service.playback('user-file'), /登记/); assert.equal(state.deletes.length, 0);
});

test('official multi-quality HLS starts at 1080p while preserving 4K and excluding invalid or unfinished streams', async t => {
  const { service, connect, save, state } = await fixture(t); await connect(); const saved = await save();
  state.beforeRequest = call => call.path === '/file/v2/play' ? reply({ video_list: [
    { video_info: { url: 'https://fourk.quark.cn/movie.m3u8?sig=4K%2B', width: 3840, height: 2160, bitrate: 24000000, dynamic_range: 'SDR' } },
    { video_info: { url: state.playUrl, width: 1920, height: 1080, bitrate: 6000000, dynamic_range: 'SDR' } },
    { video_info: { url: 'https://public-cdn.example/720.m3u8?token=a%2Fb', width: 1280, height: 720, bitrate: 2500000, dynamic_range: 'SDR' } },
    { video_info: { url: state.playUrl, width: 1920, height: 1080, dynamic_range: 'SDR' } },
    { video_info: { url: 'http://127.0.0.1/private.m3u8', width: 8192, height: 4320 } },
    { video_info: { url: 'https://pending.quark.cn/unfinished.m3u8', width: 7680, height: 4320, finish: false } },
    { accessable: false, video_info: { url: 'https://locked.quark.cn/locked.m3u8', width: 7680, height: 4320 } },
  ] }) : undefined;
  const result = await service.playback(saved.assetId);
  assert.equal(result.episode.url, state.playUrl); assert.deepEqual(result.metadata.quality, { width: 1920, height: 1080 });
  assert.deepEqual(result.variants.map(({ height, bandwidth }) => ({ height, bandwidth })), [{ height: 720, bandwidth: 2500000 }, { height: 1080, bandwidth: 6000000 }, { height: 2160, bandwidth: 24000000 }]);
  assert.match(result.variants[0].url, /token=a%2Fb$/); assert.match(result.variants.at(-1).url, /sig=4K%2B$/);
  assert.deepEqual(new Set(result.allowCookieOrigins), new Set(['https://video-cloud.quark.cn', 'https://fourk.quark.cn'])); assert.equal(result.headers.cookie, COOKIE);
  assert.equal(state.calls.filter(call => call.path === '/file/download').length, 0);
});

test('official nonadaptive qualities also prefer 1080p instead of forcing 4K', async t => {
  const { service, connect, save, state } = await fixture(t); await connect(); const saved = await save();
  state.beforeRequest = call => call.path === '/file/v2/play' ? reply({ video_list: [
    { video_info: { url: 'https://video-cloud.quark.cn/4k.mp4', width: 3840, height: 2160 } },
    { video_info: { url: 'https://video-cloud.quark.cn/1080.mp4', width: 1920, height: 1080 } },
  ] }) : undefined;
  const result = await service.playback(saved.assetId);
  assert.equal(result.episode.url, 'https://video-cloud.quark.cn/1080.mp4'); assert.equal(result.episode.type, 'mp4');
  assert.deepEqual(result.metadata.quality, { width: 1920, height: 1080 }); assert.equal(result.variants, undefined);
});

test('official manual qualities retain MP4 and unmarked HLS without inventing source dimensions', async t => {
  const { service, connect, save, state } = await fixture(t); await connect(); const saved = await save();
  let topUrl = 'https://fourk.quark.cn/4k.mp4?sign=real';
  state.beforeRequest = call => call.path === '/file/v2/play' ? reply({ video_list: [
    { resolution: '4k', video_info: { url: topUrl, width: '3840', height: '2160', codec: 'h264', audio: { codec: 'aac' } } },
    { resolution: 'super', video_info: { url: 'https://video-cloud.quark.cn/1080.m3u8', width: '1920', height: '1080', codec: 'h264', audio: { codec: 'aac' } } },
    { resolution: 'normal', video_info: { url: 'https://video-cloud.quark.cn/low.mp4' } },
    { resolution: 'constructor', video_info: { url: 'https://video-cloud.quark.cn/unlabelled.mp4' } },
    { resolution: '4k', video_info: { url: 'https://video-cloud.quark.cn/false-label.mp4', width: 1280, height: 720 } },
    { resolution: 'super', accessable: false, video_info: { url: 'https://locked.quark.cn/locked.mp4', width: 1920, height: 1080 } },
    { resolution: '4k', video_info: { url: 'http://127.0.0.1/private.mp4', width: 3840, height: 2160 } },
    { resolution: '2k', video_info: { url: 'https://video-cloud.quark.cn/dts.mp4', width: 2560, height: 1440, audio: { codec: 'dts' } } },
  ] }) : undefined;
  const result = await service.playback(saved.assetId);
  assert.equal(result.episode.url, 'https://video-cloud.quark.cn/1080.m3u8');
  assert.equal(result.variants, undefined, 'unmarked colors never enter automatic adaptive playback');
  assert.deepEqual(result.qualityOptions.map(row => [row.type, row.label, row.height]), [
    ['mp4', '4K 2160p', 2160], ['hls', '超清 1080p', 1080], ['mp4', '高清 720p', 720], ['mp4', '流畅', undefined],
  ]);
  assert.equal(result.qualityOptions.at(-1).width, undefined, 'official resolution names do not fabricate pixel dimensions');
  assert.ok(result.allowCookieOrigins.includes('https://fourk.quark.cn'));
  assert.equal(state.calls.filter(call => call.path === '/file/download').length, 0);
  const unchanged = await service.playback(saved.assetId);
  assert.equal(unchanged.metadata.version, result.metadata.version);
  topUrl = 'https://fourk.quark.cn/4k.mp4?sign=changed';
  assert.notEqual((await service.playback(saved.assetId)).metadata.version, result.metadata.version, 'manual quality URLs participate in source identity');
});

test('official HEVC with compatible audio remains a manual quality without entering AVC adaptive playback', async t => {
  const { service, connect, save, state } = await fixture(t); await connect(); const saved = await save();
  state.beforeRequest = call => call.path === '/file/v2/play' ? reply({ video_list: [
    { video_info: { url: 'https://video-cloud.quark.cn/4k.mp4', width: 3840, height: 2160, codec: 'hvc1.1.6.L153.B0', audio: { codec: 'aac' }, dynamic_range: 'SDR' } },
    { video_info: { url: 'https://video-cloud.quark.cn/1080.m3u8', width: 1920, height: 1080, codec: 'h264', audio: { codec: 'aac' }, dynamic_range: 'SDR' } },
    { video_info: { url: 'https://video-cloud.quark.cn/720.m3u8', width: 1280, height: 720, codec: 'h264', audio: { codec: 'aac' }, dynamic_range: 'SDR' } },
    { video_info: { url: 'https://video-cloud.quark.cn/dts.mp4', width: 2560, height: 1440, codec: 'hevc', audio: { codec: 'dts' }, dynamic_range: 'SDR' } },
    { video_info: { url: 'https://video-cloud.quark.cn/dv.mp4', width: 3840, height: 2160, codec: 'dvh1', audio: { codec: 'aac' } } },
  ] }) : undefined;
  const result = await service.playback(saved.assetId);
  assert.equal(result.episode.url, 'https://video-cloud.quark.cn/1080.m3u8');
  assert.deepEqual(result.variants.map(row => row.height), [720, 1080], 'automatic AVC playback remains separate');
  assert.deepEqual(result.qualityOptions.map(row => row.height), [2160, 1080, 720]);
  assert.equal(result.qualityOptions[0].videoCodec, 'hvc1.1.6.L153.B0');
  assert.equal(result.qualityOptions[0].audioCodec, 'aac');
  assert.ok(result.qualityOptions.every(row => !/dts|dv\.mp4/.test(row.url)));
});

test('download fallback preserves the exact request Cookie snapshot and MKV compatibility metadata', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); state.source = [sourceVideo('mkv', '影片.2026.mkv')]; state.playError = true;
  const saved = await save(), result = await service.playback(saved.assetId);
  const request = state.calls.find(call => call.path === '/file/download'); assert.equal(result.headers.cookie, request.options.headers.cookie); assert.equal(result.episode.url, state.downloadUrl); assert.equal(result.episode.type, 'mkv'); assert.equal(result.metadata.requiresCompatibility, true); assert.equal(result.metadata.mode, 'download');
});

test('AVI, TS and M2TS downloads use explicit compatible demuxer types when official playback is unavailable', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); state.playError = true;
  for (const [extension, type] of [['avi', 'avi'], ['ts', 'mpegts'], ['m2ts', 'mpegts']]) {
    state.source = [sourceVideo('format-' + extension, '影片.2026.' + extension)];
    const saved = await save(), result = await service.playback(saved.assetId);
    assert.equal(result.episode.type, type); assert.equal(result.metadata.mode, 'download'); assert.equal(result.metadata.requiresCompatibility, true);
  }
});

test('unknown CDN, insecure first-party HTTP and deceptive suffixes never receive Cookie', async t => {
  const { service, state, connect, save } = await fixture(t); await connect(); const saved = await save(); state.playError = true;
  for (const target of ['https://unknown-cdn.example/movie.mp4?sig=ok', 'https://quark.cn.evil.example/movie.mp4', 'http://download.quark.cn/movie.mp4']) { state.downloadUrl = target; const result = await service.playback(saved.assetId); assert.equal(result.headers.cookie, undefined); assert.deepEqual(result.allowCookieOrigins, []); }
  state.downloadUrl = 'http://127.0.0.1/movie.mp4'; await assert.rejects(service.playback(saved.assetId), /安全/);
});

test('cleanup reports retention and lease deferrals without changing the default seven-day policy', async t => {
  const { service, state, connect, save } = await fixture(t); await connect({ cleanupEnabled: true }); const saved = await save();
  assert.equal((await service.settings()).retentionDays, 7);
  assert.equal((await service.cleanup()).notWatched, 1);
  const watched = await service.progress(saved.assetId, { position: 100, duration: 100, ended: true });
  const result = await service.cleanup();
  assert.equal(result.checked, 0); assert.equal(result.notDue, 1); assert.equal(result.leased, 1);
  assert.equal(result.nextEligibleAt, watched.watchedAt + 7 * DAY); assert.equal(result.leaseRemainingMs, 120000);
  assert.equal(state.deletes.length, 0);
});

test('explicit zero-day retention survives restart and still protects incomplete videos and the active lease', async t => {
  const { service, state, connect, save, options } = await fixture(t); await connect({ cleanupEnabled: true, retentionDays: 0 }); const saved = await save();
  await service.progress(saved.assetId, { position: 90, duration: 100, ended: false });
  assert.equal((await service.cleanup()).notWatched, 1);
  await service.progress(saved.assetId, { position: 100, duration: 100, ended: true });
  await service.stop(); const restarted = createQuark(options); t.after(() => restarted.stop());
  assert.equal((await restarted.settings()).retentionDays, 0);
  const waiting = await restarted.cleanup(); assert.equal(waiting.deleted, 0); assert.equal(waiting.leased, 1); assert.equal(waiting.notDue, 0);
  assert.equal(waiting.nextEligibleAt, state.clock + 120000);
  state.clock += 120000; assert.equal((await restarted.cleanup()).deleted, 1);
  assert.deepEqual(state.deletes, ['saved-1']);
  await assert.rejects(restarted.configure({ retentionDays: -1 }), cause => cause.status === 400);
});

test('a stale near-end save cannot replace a rewind or enable watched-file cleanup', async t => {
  const { service, state, connect, save } = await fixture(t);
  await connect({ cleanupEnabled: true });
  const saved = await save();
  await service.progress(saved.assetId, { position: 15, duration: 100, ended: false });
  const result = await service.progress(saved.assetId, { position: 100, duration: 100, ended: true }, () => false);
  assert.deepEqual(result, { saved: false, stale: true });
  state.clock += 8 * DAY;
  assert.equal((await service.cleanup()).checked, 0);
  assert.equal(state.deletes.length, 0);
});

test('a known near-end position marks watched after a paused seek; replay and active leases block deletion', async t => {
  const { service, state, connect, save } = await fixture(t); await connect({ cleanupEnabled: true }); const saved = await save();
  assert.equal((await service.progress(saved.assetId, { position: 97, duration: 100, ended: false })).ended, false); assert.equal((await service.progress(saved.assetId, { position: 50, duration: 100, ended: true })).watchedAt, null);
  assert.equal((await service.progress(saved.assetId, { position: 0, duration: 1, ended: true })).ended, false);
  assert.equal((await service.progress(saved.assetId, { position: .97, duration: 1, ended: false })).ended, false);
  const finished = await service.progress(saved.assetId, { position: 99, duration: 100, ended: false }); assert.equal(finished.ended, true);
  state.clock += 1000; assert.equal((await service.progress(saved.assetId, { position: 100, duration: 100, ended: true })).watchedAt, finished.watchedAt);
  state.clock += 6 * DAY; assert.equal((await service.cleanup()).checked, 0);
  state.clock += 2 * DAY; await service.playback(saved.assetId); assert.equal((await service.cleanup()).checked, 0);
  await service.progress(saved.assetId, { position: 0, duration: 100, ended: false }); state.clock += 8 * DAY; assert.equal((await service.cleanup()).checked, 0); assert.equal(state.deletes.length, 0);
  for (const input of [{ position: NaN, duration: 100, ended: true }, { position: 999, duration: 100, ended: true }, { position: 1, duration: 0, ended: true }, { position: 1, duration: 100, ended: 'yes' }]) await assert.rejects(service.progress(saved.assetId, input));
});

test('retained watched files remove only the registered single video and its matching recycle record', async t => {
  const { service, state, connect, save, userFile } = await fixture(t); await connect({ cleanupEnabled: true }); const saved = await save();
  await service.progress(saved.assetId, { position: 100, duration: 100, ended: true }); state.clock += 8 * DAY;
  const result = await service.cleanup(); assert.equal(result.deleted, 1); assert.deepEqual(state.deletes, ['saved-1']); assert.deepEqual(state.purges, ['trash-saved-1']); assert.ok(state.trash.some(file => file.record_id === 'user-trash-record')); assert.ok(userFile.fid === 'user-file');
  assert.equal((await service.settings()).managedFiles, 0); assert.equal((await service.cleanup()).deleted, 0);
});

test('cleanup caps each pass at five and leaves unwatched files and the user trash untouched', async t => {
  const { service, state, connect, select } = await fixture(t); await connect({ cleanupEnabled: true });
  for (let i = 0; i < 7; i++) { state.source = [sourceVideo('video-' + i, '影片.2026.' + i + '.mp4')]; const selected = await select(), saved = await service.prepare(detail, selected); assert.equal(saved.status, 'ready'); if (i < 6) await service.progress(saved.assetId, { position: 100, duration: 100, ended: true }); }
  state.clock += 8 * DAY; const result = await service.cleanup(); assert.equal(result.checked, 5); assert.equal(result.deleted, 5); assert.equal(state.files.length, 2); assert.equal(state.trash.length, 1); assert.equal(state.trash[0].record_id, 'user-trash-record');
});

test('directory rename, moved files, disabled cleanup and account replacement all stop destructive operations', async t => {
  const { service, state, connect, save } = await fixture(t); await connect({ cleanupEnabled: true }); const saved = await save(); await service.progress(saved.assetId, { position: 100, duration: 100, ended: true }); state.clock += 8 * DAY;
  state.folders.get('A').file_name = '用户改名'; assert.equal((await service.cleanup()).deleted, 0); assert.equal(state.deletes.length, 0);
  state.folders.get('A').file_name = state.calls.find(call => call.path === '/file').body.file_name; state.files[0].pdir_fid = 'user-folder'; assert.equal((await service.cleanup()).deleted, 0); assert.equal(state.deletes.length, 0);
  await service.configure({ cleanupEnabled: false }); assert.equal((await service.cleanup()).checked, 0);
  await service.configure({ cookie: COOKIE_B, enabled: true, cleanupEnabled: true }); await assert.rejects(service.playback(saved.assetId), /登记/); assert.equal((await service.cleanup()).deleted, 0); assert.equal(state.deletes.length, 0); assert.equal(state.purges.length, 0);
});

test('a missing or ambiguous recycle identity never invokes all-trash removal or claims freed storage', async t => {
  const { service, state, connect, save } = await fixture(t); await connect({ cleanupEnabled: true }); const saved = await save(); await service.progress(saved.assetId, { position: 100, duration: 100, ended: true }); state.clock += 8 * DAY;
  state.beforeRequest = call => call.path === '/file/recycle/list' ? reply({ list: state.trash.filter(row => row.record_id === 'user-trash-record') }) : null;
  const result = await service.cleanup(); assert.equal(result.recycled, 1); assert.equal(result.deleted, 0); assert.equal(state.purges.length, 0); assert.equal(state.deletes.length, 1);
});

test('clearAccount during an in-flight save cancels later task/play actions and never switches credentials', async t => {
  const { service, state, connect, select } = await fixture(t); await connect(); const selected = await select();
  let reached, finish; const called = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { finish = resolve; });
  state.beforeRequest = async call => { if (call.path === '/share/sharepage/save') { reached(); await gate; } return null; };
  const pending = service.prepare(detail, selected); await called; await service.clearAccount(); finish(); const result = await pending; assert.equal(result.status, 'error'); assert.match(result.reason, /账号|取消/);
  assert.equal(state.calls.filter(call => call.path === '/task').length, 0); assert.equal(state.deletes.length, 0); assert.equal((await service.settings()).configured, false);
});

test('whole-request timeout handles late API headers and body stalls without persisting credentials', async t => {
  const { service, state, metadata } = await fixture(t); t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  let finish; const gate = new Promise(resolve => { finish = resolve; }); state.beforeRequest = call => call.path === '/config' ? gate : null;
  const pending = service.configure({ cookie: COOKIE, enabled: true }); await turn(); t.mock.timers.tick(8000); await assert.rejects(pending, /8秒/);
  const late = reply({ uid: 'A' }); finish(late); await turn(); assert.equal(late.destroyed, true); assert.equal(metadata.has('quark-settings-v1'), false);
  const stalled = Object.assign(new Readable({ read() {} }), { statusCode: 200, headers: {} }); state.beforeRequest = call => call.path === '/config' ? stalled : null;
  const body = service.configure({ cookie: COOKIE, enabled: true }); await turn(); t.mock.timers.tick(8000); await assert.rejects(body); assert.equal(stalled.destroyed, true);
});

test('public search has singleflight, two slots, no credentials and destroys late responses', async t => {
  const { options } = await fixture(t); let finish, count = 0, active = 0, maximum = 0;
  const gate = new Promise(resolve => { finish = resolve; });
  const service = createQuark({ ...options, searchRequest: async (_url, request) => { assert.equal(request.headers.cookie, undefined); count++; active++; maximum = Math.max(maximum, active); await gate; active--; return textReply('<rss></rss>'); } }); t.after(() => service.stop());
  const requests = [service.resources(detail), service.resources(detail), service.resources({ ...detail, id: '2' }), service.resources({ ...detail, id: '3' })]; await turn(); assert.equal(count, 2); finish(); await Promise.all(requests); assert.equal(maximum, 2); assert.equal(count, 3);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 }); let resolveLate; const delayed = new Promise(resolve => { resolveLate = resolve; }); const lateService = createQuark({ ...options, searchRequest: async () => delayed }); t.after(() => lateService.stop());
  const pending = lateService.resources(detail); await turn(); t.mock.timers.tick(8000); const result = await pending; assert.match(result.reason, /超时/); const late = textReply('<rss></rss>'); resolveLate(late); await turn(); assert.equal(late.destroyed, true);
});

test('stop drains pending transfer writers before SQLite closes and rejects new operations', async t => {
  const { service, state, connect, select, store } = await fixture(t); await connect(); const selected = await select();
  let reached, finish, closed = false, writes = 0;
  const called = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { finish = resolve; });
  const original = store.setMeta; store.setMeta = (key, value) => { assert.equal(closed, false, 'SQLite write after stop returned'); writes++; original(key, value); };
  state.beforeRequest = async call => { if (call.path === '/share/sharepage/save') { reached(); await gate; } return null; };
  const pending = service.prepare(detail, selected); await called;
  let stopped = false; const stopping = service.stop().then(() => { stopped = true; closed = true; }); await turn(); assert.equal(stopped, false);
  await assert.rejects(service.configure({ enabled: true }), /关闭/); await assert.rejects(service.cleanup(), /关闭/);
  finish(); await stopping; await pending; const count = writes; await turn(); assert.equal(writes, count); assert.equal(state.calls.filter(call => call.path === '/task').length, 0);
  assert.equal(await service.stop(), undefined); assert.equal(state.deletes.length, 0);
});

test('persistent lastCleanup schedules initial, remaining and overdue runs across daily restarts', async t => {
  const { service, state, options, connect, save } = await fixture(t); await connect({ cleanupEnabled: true }); await save();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: state.clock });
  const before = state.calls.length; service.start(); t.mock.timers.tick(4999); await turn(); assert.equal(state.calls.length, before);
  state.clock += 5000; t.mock.timers.tick(1); await turn(); const first = await service.settings(); assert.equal(first.lastCleanup.at, state.clock); assert.ok(state.calls.length > before);
  await service.stop(); state.clock += 12 * 60 * 60 * 1000;
  const halfway = createQuark(options); t.after(() => halfway.stop()); assert.equal((await halfway.settings()).configured, true); const start = state.calls.length; halfway.start(); t.mock.timers.tick(5000); await turn(); assert.equal(state.calls.length, start);
  await halfway.stop(); state.clock += 2 * DAY;
  const restarted = createQuark(options); t.after(() => restarted.stop()); assert.equal((await restarted.settings()).configured, true); const previous = state.calls.length; restarted.start(); t.mock.timers.tick(4999); await turn(); assert.equal(state.calls.length, previous);
  state.clock += 5000; t.mock.timers.tick(1); await turn(); assert.ok(state.calls.length > previous); assert.equal((await restarted.settings()).lastCleanup.at, state.clock);
  const once = state.calls.length; t.mock.timers.tick(5000); await turn(); assert.equal(state.calls.length, once);
});

test('a revoked session/source hook after the file-list await prevents mkdir, save and quota charges', async t => {
  const { service, state, connect, metadata } = await fixture(t); await connect({ autoSave: true });
  let valid = true, reached, finish; const called = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { finish = resolve; });
  state.beforeRequest = async call => { if (call.path === '/share/sharepage/detail') { reached(); await gate; } return null; };
  const pending = service.prepare(detail, { auto: true, valid: () => valid }); await called; valid = false; finish();
  const result = await pending; assert.equal(result.status, 'error'); assert.match(result.reason, /授权/);
  assert.equal(state.calls.filter(call => ['/file', '/share/sharepage/save'].includes(call.path)).length, 0); assert.equal(JSON.parse(metadata.get('quark-registry-v1')).assets.length, 0);
});

test('slot-queued transfer rechecks authorization and removes its uncharged intent before a retry', async t => {
  let blocked = false, finish; const gate = new Promise(resolve => { finish = resolve; });
  const { service, state, connect, save, select, store, metadata } = await fixture(t, { searchRequest: async () => { if (blocked) await gate; return textReply('<rss></rss>'); } });
  await connect({ maxDailyTransfers: 2 }); await save(); state.source = [sourceVideo('second')]; const selected = await select();
  let valid = true, occupied = false, reached; const called = new Promise(resolve => { reached = resolve; });
  const original = store.setMeta, searches = [];
  store.setMeta = (key, value) => {
    original(key, value);
    if (!occupied && key === 'quark-registry-v1' && JSON.parse(value).assets.some(asset => asset.status === 'queued')) {
      occupied = true; blocked = true;
      searches.push(service.resources({ ...detail, id: 'hold-one', quarkShares: [] }), service.resources({ ...detail, id: 'hold-two', quarkShares: [] })); reached();
    }
  };
  const pending = service.prepare(detail, { ...selected, valid: () => valid }); await called; await turn(); valid = false; finish();
  const result = await pending; await Promise.all(searches); assert.equal(result.status, 'error'); assert.equal(state.saved, 1);
  const assets = JSON.parse(metadata.get('quark-registry-v1')).assets; assert.equal(assets.length, 1); assert.equal(assets[0].status, 'ready');
  assert.equal((await service.prepare(detail, { ...selected, valid: () => true })).status, 'ready'); assert.equal(state.saved, 2);
});

test('a forty-GiB video is allowed under a raised daily budget and restored safely; total bytes still cap saves', async t => {
  const { service, state, connect, save, select, options } = await fixture(t); await connect({ maxDailyBytes: 60 * GIB }); state.source = [sourceVideo('large', '影片.2026.mkv', 40 * GIB)];
  const saved = await save(); assert.equal(saved.status, 'ready'); assert.equal(state.saved, 1);
  state.source = [sourceVideo('over-total', '影片.2026.mkv', 41 * GIB)]; const selected = await select(); assert.match((await service.prepare(detail, selected)).reason, /上限/); assert.equal(state.saved, 1);
  await service.stop(); const restarted = createQuark(options); t.after(() => restarted.stop()); assert.equal((await restarted.settings()).managedFiles, 1); assert.equal((await restarted.playback(saved.assetId)).metadata.size, 40 * GIB);
});

test('old deleted ledger entries are pruned before the thousand-item cap while active records survive', async t => {
  const { service, state, connect, save, options, metadata } = await fixture(t); await connect(); await save(); await service.stop();
  const registry = JSON.parse(metadata.get('quark-registry-v1')), template = registry.assets[0];
  registry.assets = Array.from({ length: 999 }, (_, i) => ({ ...template, id: i.toString(16).padStart(32, '0'), fid: 'deleted-' + i, source: 'deleted-source-' + i, status: 'deleted', day: '2025-01-01' }));
  registry.assets.push(template); metadata.set('quark-registry-v1', JSON.stringify(registry));
  const next = createQuark(options); t.after(() => next.stop()); state.source = [sourceVideo('new')];
  const resources = await next.resources(detail), files = await next.files(detail, { shareId: resources.resources[0].id });
  assert.equal((await next.prepare(detail, { shareId: resources.resources[0].id, fileId: files.files[0].id })).status, 'ready');
  const remaining = JSON.parse(metadata.get('quark-registry-v1')).assets; assert.equal(remaining.length, 2); assert.ok(remaining.every(asset => asset.status === 'ready')); assert.equal(state.saved, 2);
});

test('today deleted entries retain their daily quota until the next day', async t => {
  const { service, state, connect, save, options, metadata } = await fixture(t); await connect({ maxDailyTransfers: 1 }); await save(); await service.stop();
  const registry = JSON.parse(metadata.get('quark-registry-v1')); registry.assets[0].status = 'deleted'; metadata.set('quark-registry-v1', JSON.stringify(registry));
  const next = createQuark(options); t.after(() => next.stop()); state.source = [sourceVideo('next')];
  const resources = await next.resources(detail), files = await next.files(detail, { shareId: resources.resources[0].id }), selected = { shareId: resources.resources[0].id, fileId: files.files[0].id };
  assert.match((await next.prepare(detail, selected)).reason, /上限/); assert.equal(state.saved, 1);
  state.clock += DAY; const again = await next.resources(detail), listed = await next.files(detail, { shareId: again.resources[0].id }); assert.equal((await next.prepare(detail, { shareId: again.resources[0].id, fileId: listed.files[0].id })).status, 'ready'); assert.equal(state.saved, 2);
});
