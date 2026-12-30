import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createCatalog } from '../lib/catalog.mjs';
import { indexHomeItems } from '../lib/home-groups.mjs';

const row = (title, year = '2026', id, category = 'movie') => ({ title, year, category, ...(id ? { douban: { id } } : {}) });
const grouped = items => [...new Set(indexHomeItems(items).values())];

test('home names ignore source editions, punctuation and matching release years', () => {
  for (const names of [
    ['起义2026', '起义', '起义 (2026) 4K修复版', '起义【国语中字】', '起义 [1080p]'],
    ['无名火之歃血同盟', '无名火之歃血同盟粤语', '无名火之歃血同盟（国语版）', '无名火之歃血同盟（粤语）'],
    ['和平精英：加油特种兵', '和平精英:加油特种兵！'],
    ['爱·回家之三代同糖粤语', '爱回家之三代同糖国语'],
    ['汪汪队立大功第12季英语', '汪汪队立大功第十二季国语', '汪汪队立大功 S12'],
    ['我，许可', '我 许可', '我,许可（导演剪辑版）', '我许可 - WEB-DL 1080P'],
  ]) {
    const groups = grouped(names.map(name => row(name)));
    assert.equal(groups.length, 1, names.join('/'));
    assert.equal(groups[0].homeKey, groups[0].homeTitleKeys[0]);
  }
});

test('same ID connects aliases and adjacent years without connecting remakes or ambiguous years', () => {
  const items = [row('她们的罪名', '2027', '38243039'), row('她们的罪名', '2026'), row('她们的罪名', '2026', '38243039'),
    row('Other title', '2026', '38243039'), row('Other title（原声版）')];
  const [whole] = grouped(items);
  assert.equal(grouped(items).length, 1);
  assert.equal(whole.year, '2026');
  assert.equal(whole.homeTitleKeys.length, 3);
  const [first] = grouped(items.slice(0, 1)), [second] = grouped(items.slice(1));
  assert.equal(first.homeIdKey, second.homeIdKey);
  assert.notEqual(first.homeKey, second.homeKey);
  assert.equal(grouped([...items].reverse())[0].homeKey, whole.homeKey);
  assert.deepEqual(grouped([...items].reverse())[0].homeTitleKeys, whole.homeTitleKeys);
  assert.equal(grouped([row('功夫2026'), row('功夫', '2004')]).length, 2);
  assert.equal(grouped([row('片名1.5'), row('片名15')]).length, 2);
  assert.equal(grouped([row('电影', '2024', '10'), row('电影', '2025', '10'), row('电影', '2026', '10')]).length, 3);
  assert.equal(grouped([row('剧', '2025'), row('剧', '2026', '10')]).length, 2);
});

test('episode, season, sequel and category boundaries survive shared subject IDs', () => {
  const items = ['第一季', '第2季', '第二季', '第二十二季', '第22季', 'S03', '前传', '剧场版', '', '2', 'Ⅱ', '3'].map(suffix =>
    row('宇宙闪烁请注意' + suffix, '2026', '81', 'anime'));
  const index = indexHomeItems(items);
  assert.equal(index.get(items[1]), index.get(items[2]));
  assert.equal(index.get(items[3]), index.get(items[4]));
  assert.equal(new Set(index.values()).size, 10);
  const categories = ['anime', 'adult', 'motion-comic', 'tv', 'movie', 'variety'];
  assert.equal(grouped(categories.map(category => row('同名', '2026', '82', category))).length, categories.length);
});

function setup(t, rows) {
  const config = { sources: Object.keys(rows).map(id => ({ id, name: id, api: 'https://' + id + '.example/api' })) };
  const catalog = createCatalog({ request: async url => {
    const list = rows[url.hostname.split('.')[0]];
    const body = { list, class: [{ type_id: 1, type_name: '电影' }, { type_id: 2, type_name: '三级' }] };
    return Object.assign(Readable.from([JSON.stringify(body)]), { statusCode: 200 });
  } });
  t.after(() => catalog.stop());
  return { config, catalog };
}
const video = (id, name, extra) => ({ vod_id: id, vod_name: name, vod_year: '2026', type_id: 1, type_name: '电影',
  vod_play_url: '正片$https://media.example/video.mp4', ...extra });

test('only home snapshots collapse source variants, preserving detail keys and access restrictions', async t => {
  const { config, catalog } = setup(t, {
    a: [video(1, '鬼影战士', { vod_douban_score: '8.0' }), video(2, '鬼影战士', { type_id: 2, type_name: '三级' })],
    b: [video(3, '鬼影战士', { vod_douban_id: '989', vod_play_url: '1$https://media.example/1.mp4#2$https://media.example/2.mp4' })],
    c: [video(4, '鬼影战士粤语', { vod_year: '2026–' })],
  });
  const home = await catalog.browse(config, { snapshot: true, year: '2026' });
  assert.equal(home.groups.length, 1);
  const [group] = home.groups;
  assert.deepEqual(group.douban, { id: '989', score: 8 });
  assert.deepEqual(group.items.map(item => item.type), ['movie', 'series', 'movie']);
  assert.equal(group.key, group.items[0].key);
  assert.ok(group.homeKey && group.homeIdKey);
  assert.equal(group.items[2].year, '2026–');
  for (const item of group.items) {
    const detail = await catalog.detail(config, item.source, item.id);
    assert.equal(item.key, detail.key);
    assert.equal(item.homeKey, undefined);
  }
  for (const result of [await catalog.search(config, '鬼影战士'), await catalog.browse(config)]) {
    assert.equal(result.groups.length, 3);
    assert.ok(result.groups.every(entry => !entry.homeKey));
  }
  await assert.rejects(catalog.browse(config, { snapshot: true, category: 'adult' }), { status: 403 });
  const adult = await catalog.browse({ ...config, showAdult: true }, { snapshot: true, category: 'adult' });
  assert.notEqual(adult.groups[0].homeKey, group.homeKey);
  assert.deepEqual(adult.groups[0].items.map(item => item.id), ['2']);
});

test('different IDs split before the original title/year/type aggregation, with no untagged bridge', async t => {
  const { config, catalog } = setup(t, {
    a: [video(1, '同名', { vod_douban_id: '111' })], b: [video(2, '同名', { vod_douban_id: '222' })], c: [video(3, '同名')],
  });
  const { groups } = await catalog.browse(config, { snapshot: true });
  assert.equal(groups.length, 3);
  assert.equal(new Set(groups.map(group => group.key)).size, 1);
  assert.equal(new Set(groups.map(group => group.homeKey)).size, 3);
  assert.deepEqual(groups.map(group => group.douban?.id), ['111', '222', undefined]);
  assert.deepEqual(groups.map(group => group.homeTitleKeys.length), [0, 0, 1]);
});
