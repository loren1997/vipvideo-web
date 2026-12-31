import { createHash } from 'node:crypto';
import { decodeSubtitle } from './quark-online-subtitles.mjs';

const INDEX = 'quark-caption-v1', LIMIT = 128, BYTES = 64 * 1024 * 1024;
const slotName = slot => INDEX + '-' + slot;
const aad = key => 'vipvideo/quark-caption/v1/' + key;
const keyOf = asset => createHash('sha256').update(JSON.stringify([
  asset.account, asset.id, asset.parent, asset.fid, asset.size, asset.catalogId, asset.detailKey,
  asset.subtitleSeason, asset.subtitleContext?.episode,
])).digest('hex');

// Keep large caption bodies out of the transfer registry. Fixed SQLite slots bound
// storage even if shutdown interrupts an index write. Bind each body to its video.
export function createSubtitleCache({ store, encrypt, decrypt }) {
  let rows = [];
  try {
    const raw = store.meta(INDEX);
    const index = raw && raw.length < 32768 && JSON.parse(raw);
    if (Array.isArray(index) && index.length <= LIMIT && new Set(index.map(r => r.slot)).size === index.length
      && index.every(r => Number.isInteger(r.slot) && r.slot >= 0 && r.slot < LIMIT && /^[a-f0-9]{64}$/.test(r.key)
        && ['srt', 'vtt', 'ass'].includes(r.type) && Number.isInteger(r.bytes) && r.bytes > 0 && r.bytes <= BYTES)) rows = index;
  } catch { /* A damaged cache is disposable. */ }
  const find = asset => {
    const key = keyOf(asset);
    return rows.find(row => row.key === key);
  };
  function describe(asset) {
    const row = find(asset);
    if (row) return { type: row.type, name: '已下载的中文字幕.' + row.type };
  }
  function remove(row) {
    if (!row || !rows.includes(row)) return;
    rows = rows.filter(item => item !== row);
    store.setMeta(slotName(row.slot), '');
    store.setMeta(INDEX, JSON.stringify(rows));
  }
  async function read(asset) {
    const row = find(asset);
    if (!row) return;
    try {
      const raw = store.meta(slotName(row.slot));
      if (raw?.length !== row.bytes) throw new Error('incomplete');
      const subtitle = JSON.parse(await decrypt(JSON.parse(raw), aad(row.key)));
      if (subtitle.type !== row.type || typeof subtitle.name !== 'string' || typeof subtitle.content !== 'string') throw new Error('invalid');
      decodeSubtitle(Buffer.from(subtitle.content), subtitle.type);
      if (row === find(asset)) return subtitle;
    } catch { remove(row); }
  }
  async function write(asset, subtitle, valid, manual = false) {
    const key = keyOf(asset);
    decodeSubtitle(Buffer.from(subtitle.content), subtitle.type);
    const raw = JSON.stringify(await encrypt(JSON.stringify(subtitle), aad(key)));
    if (!valid() || keyOf(asset) !== key || raw.length > BYTES) return;
    const old = find(asset);
    if (!manual && old?.manual) return;
    const next = rows.filter(row => row !== old);
    let bytes = next.reduce((sum, item) => sum + item.bytes, raw.length);
    while (next.length >= LIMIT || bytes > BYTES) {
      const evicted = next.shift();
      bytes -= evicted.bytes;
      store.setMeta(slotName(evicted.slot), '');
    }
    const used = new Set(next.map(row => row.slot));
    let slot = old?.slot ?? 0;
    while (used.has(slot)) slot++;
    next.push({ slot, key, type: subtitle.type, bytes: raw.length, manual });
    store.setMeta(slotName(slot), raw);
    store.setMeta(INDEX, JSON.stringify(next));
    rows = next;
  }
  return { describe, read, write, forget: asset => remove(find(asset)) };
}
