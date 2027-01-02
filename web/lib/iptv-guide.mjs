import { setImmediate } from 'node:timers/promises';
import { readText } from './network.mjs';

// XMLTV times are expressed in the provider's time zone, not the NAS time zone.
function timestamp(value) {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\s*(?:([+-])(\d\d)(\d\d)|Z)?$/.exec(value);
  if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31 || +m[4] > 23 ||
    +m[5] > 59 || +m[6] > 59 || +m[8] > 23 || +m[9] > 59) return NaN;
  const offset = m[7] ? (m[7] === '-' ? -1 : 1) * (Number(m[8]) * 60 + Number(m[9])) : 0;
  return Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - offset * 60_000;
}

const entities = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };
function decode(text) {
  return text.replace(/&(amp|lt|gt|apos|quot|#\d{1,7}|#x[\da-fA-F]{1,6});/g, (entity, key) => {
    if (key[0] !== '#') return entities[key];
    const n = key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return n >= 32 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '';
  });
}

// Parse only bounded programme records. Ignore DTDs, external entities, image
// URLs and catch-up templates. The guide never provides network destinations.
export async function parseGuide(xml, time, signal) {
  if (!xml.includes('</tv>')) throw new Error('节目单不完整');
  const guide = new Map(), tags = /<programme\s+([^>]{1,2048})>/g;
  let match, count = 0;
  while ((match = tags.exec(xml))) {
    if (++count % 1024 === 0) {
      await setImmediate();
      signal?.throwIfAborted();
    }
    if (count > 100_000) throw new Error('节目单超出上限');
    const attrs = Object.fromEntries([...match[1].matchAll(/\b(channel|start|stop)\s*=\s*(["'])(.*?)\2/g)].map(a => [a[1], a[3]]));
    const stop = timestamp(attrs.stop);
    if (!attrs.channel || attrs.channel.length > 200 || !(stop > time)) continue;
    const start = timestamp(attrs.start);
    if (!(start < stop && start < time + 24 * 3600_000)) continue;
    const end = xml.indexOf('</programme>', tags.lastIndex);
    if (end === -1) throw new Error('节目单记录不完整');
    const body = xml.slice(tags.lastIndex, Math.min(end, tags.lastIndex + 4096));
    tags.lastIndex = end + '</programme>'.length;
    const text = body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/)?.[1]?.trim();
    if (!text) continue;
    const title = (text.startsWith('<![CDATA[') && text.endsWith(']]>') ? text.slice(9, -3) : decode(text))
      .replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 180);
    if (!title) continue;
    const id = decode(attrs.channel);
    if (!guide.has(id)) guide.set(id, []);
    guide.get(id).push({ start, stop, title });
  }
  for (const shows of guide.values()) shows.sort((a, b) => a.start - b.start);
  return guide;
}

export function createGuide({ url, request, now, logger }) {
  let entries = new Map(), refreshAt = 0, pending, controller;
  return {
    get loading() { return Boolean(pending); },
    refresh() {
      if (pending || now() < refreshAt) return;
      controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      pending = (async () => {
        let response;
        try {
          response = await request(url, { signal, timeout: 15_000 });
          if (response.statusCode !== 200) throw new Error('节目单请求失败');
          const text = await readText(response, 16 * 1024 * 1024);
          const updated = await parseGuide(text, now(), signal);
          signal.throwIfAborted();
          entries = updated;
          refreshAt = now() + 30 * 60_000;
        } catch {
          refreshAt = now() + 2 * 60_000;
          if (!controller.signal.aborted) logger.error('IPTV 节目单暂时无法刷新，保留上次节目数据');
        } finally { response?.destroy(); }
      })().finally(() => { pending = undefined; });
    },
    current(id, time) {
      const shows = entries.get(id);
      if (!shows) return {};
      const index = shows.findIndex(show => show.stop > time);
      if (index < 0) return {};
      if (shows[index].start > time) return { next: shows[index].title };
      return { now: shows[index].title, ...(shows[index + 1] ? { next: shows[index + 1].title } : {}) };
    },
    async stop() { controller?.abort(); await pending; },
  };
}
