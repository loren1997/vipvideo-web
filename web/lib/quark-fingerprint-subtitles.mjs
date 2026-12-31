import { createHash } from 'node:crypto';
import { readBuffer, requestQuarkSubtitle } from './network.mjs';
import { conflictingReleaseYear, decodeSubtitle, episodeForSeason, releaseOf, releaseRank, subtitleTitleKey } from './quark-online-subtitles.mjs';

const SHOOTER = 'https://www.shooter.cn/api/subapi.php';
const XUNLEI = 'https://api-shoulei-ssl.xunlei.com/oracle/subtitle';
const MAX_FILE = 2 * 1024 * 1024, MAX_REPLY = 512 * 1024;
const TYPES = new Set(['srt', 'ass', 'vtt']);
const deadline = (signal, milliseconds) => signal ? AbortSignal.any([signal, AbortSignal.timeout(milliseconds)]) : AbortSignal.timeout(milliseconds);

// The two lookup protocols overlap at three offsets. Never send samples, titles,
// filenames, drive identifiers or media URLs to either service.
async function fingerprints(size, readRange, signal) {
  const third = Math.floor(size / 3);
  async function read(start, length) {
    signal.throwIfAborted();
    const bytes = await readRange(start, start + length - 1, signal);
    if (!Buffer.isBuffer(bytes) || bytes.length !== length) throw new Error('Incomplete fingerprint sample');
    return bytes;
  }
  const [head, middle] = await Promise.all([read(0, 20480), read(third, 20480)]);
  const [tail, later] = await Promise.all([read(size - 20480, 20480), read(Math.floor(size * 2 / 3), 4096).catch(() => null)]);
  signal.throwIfAborted();
  const cid = createHash('sha1').update(head).update(middle).update(tail).digest('hex').toUpperCase();
  const filehash = later && [head.subarray(4096, 8192), later, middle.subarray(0, 4096), tail.subarray(-8192, -4096)]
    .map(chunk => createHash('md5').update(chunk).digest('hex')).join(';');
  return { cid, filehash };
}

function consistent(label, info) {
  const position = episodeForSeason(label, info.season);
  if (position === null || position && (!info.series || position.season !== Number(info.season) || position.episode !== Number(info.episode))) return false;
  if (!info.series && info.year) {
    const titles = new Set([info.title, ...(info.aliases || [])].map(subtitleTitleKey).filter(Boolean));
    if (conflictingReleaseYear(label, titles, new Set([info.year, ...(info.years || [])].map(String)))) return false;
  }
  return releaseRank(releaseOf(info.releaseName), [label]) >= 0;
}

// Only inspect the provider's language fields. Titles and descriptions can
// contain Chinese characters even when the dialogue is in another language.
function chineseLanguage(tags) {
  const values = (Array.isArray(tags) ? tags : [tags]).filter(tag => typeof tag === 'string' && tag.length <= 64)
    .map(tag => tag.normalize('NFKC').trim().toLowerCase().replace(/_/g, '-'));
  if (values.some(tag => /^(?:chs|zh-(?:cn|sg|hans)|simplified chinese|chinese \(simplified\)|(?:[简簡][体體中]|中文[简簡][体體])(?:中文|字幕)?)$/.test(tag))) return 'zh-Hans';
  if (values.some(tag => /^(?:cht|zh-(?:tw|hk|hant)|traditional chinese|chinese \(traditional\)|(?:繁[体體中]|中文繁[体體])(?:中文|字幕)?)$/.test(tag))) return 'zh-Hant';
  if (values.some(tag => /^(?:zh|chn|zho|chi|chinese|[汉漢][语語]|中文(?:字幕)?|中字|[简簡]繁|(?:中[英日韩韓]|[英日韩韓]中)(?:[双雙][语語])?(?:字幕)?)$/.test(tag))) return 'zh';
}

function shooterFiles(response, info) {
  if (response.length === 1 && response[0] === 255) return [];
  const rows = JSON.parse(response.toString('utf8'));
  if (!Array.isArray(rows)) throw new Error('Invalid Shooter response');
  const files = [];
  for (const row of rows.slice(0, 12)) {
    if (!Array.isArray(row?.Files) || row.Files.length !== 1 || !consistent(row.Desc, info)) continue;
    const [file] = row.Files, type = String(file?.Ext || '').toLowerCase(), delay = Number(row.Delay ?? 0);
    if (!TYPES.has(type) || !Number.isSafeInteger(delay) || Math.abs(delay) > 600000) continue;
    // lang=chn replies often omit the language. Validate those tracks in
    // memory before use and never offer an unverified one as a manual choice.
    const tags = [row, file].flatMap(entry => Object.entries(entry)
      .filter(([key]) => /^(?:lang|language)s?$/i.test(key)).flatMap(([, value]) => value));
    const language = chineseLanguage(tags);
    if (tags.length && !language) continue;
    const url = file.Link;
    // The nonce can contain arbitrary percent-encoded binary data. Keep the
    // original URL verbatim instead of decoding and serializing its parameters.
    if (typeof url !== 'string' || !url.startsWith(SHOOTER) ||
        !/^\?fetch=[A-Za-z0-9._~%+=-]{1,2048}&nonce=[A-Za-z0-9._~%+=-]{1,512}$/.test(url.slice(SHOOTER.length))) continue;
    files.push({ url, type, delay, language, label: '射手 · 中文字幕 ' + (files.length + 1) });
  }
  return files;
}

function xunleiFiles(response, info) {
  const payload = JSON.parse(response.toString('utf8'));
  if (payload?.code !== 0 || !Array.isArray(payload.data)) throw new Error('Invalid Xunlei response');
  const files = [];
  for (const row of payload.data.slice(0, 40)) {
    const type = String(row?.ext || '').toLowerCase(), cid = row?.cid;
    if (!TYPES.has(type) || typeof cid !== 'string' || !/^[A-F0-9]{40}$/.test(cid) || !consistent(row.name, info)) continue;
    const url = 'https://subtitle.v.geilijiasu.com/' + cid.slice(0, 2) + '/' + cid.slice(2, 4) + '/' + cid + '.' + type;
    if (row.url !== url || row.fingerprintf_status && row.fingerprintf_status !== 'success') continue;
    const language = chineseLanguage(row.languages);
    if (!language) continue;
    const duration = Number(row.duration) / 1000;
    if (info.duration > 0 && duration > info.duration + 120) continue;
    const label = '迅雷 · ' + (language === 'zh-Hans' ? '简体中文' : language === 'zh-Hant' ? '繁體中文' : '中文字幕') + ' ' + (files.length + 1);
    files.push({ url, type, language, label, score: Number(row.fingerprintf_score) || 0 });
  }
  return files.sort((a, b) => Number(b.language === 'zh-Hans') - Number(a.language === 'zh-Hans') || b.score - a.score);
}

// Shooter's millisecond delay is relative to the video, even for ASS tracks.
// Check the timed dialogue itself, since headers can contain Chinese credits.
function timedContent(bytes, { type, delay = 0 }) {
  const content = decodeSubtitle(bytes, type);
  let valid = false, fields = [], events = false;
  function cue(start, end, text) {
    const times = [start, end].map(value => {
      const hit = /^(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)[.,](\d{1,3})$/.exec(value?.trim());
      if (!hit) return NaN;
      return Math.max(0, (Number(hit[1] || 0) * 3600 + Number(hit[2]) * 60 + Number(hit[3])) * 1000 + Number(hit[4].padEnd(3, '0')) + delay);
    });
    if (!(times[1] > times[0]) || times[1] > 86400000) return;
    if (/\p{Script=Han}/u.test(text.replace(/<[^<>\n]*>|\{[^{}\n]*\}/g, ''))) valid = true;
    if (!delay) return;
    const pad = number => String(number).padStart(2, '0');
    return times.map(ms => {
      const seconds = Math.floor(ms / 1000), hours = Math.floor(seconds / 3600);
      const fraction = type === 'ass' ? '.' + pad(Math.floor(ms % 1000 / 10)) : (type === 'srt' ? ',' : '.') + String(ms % 1000).padStart(3, '0');
      return (type === 'ass' ? hours : pad(hours)) + ':' + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60) + fraction;
    });
  }
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (type === 'ass') {
      if (line.startsWith('[')) { events = /^\[Events\]\s*$/i.test(line); fields = []; }
      if (!events) continue;
      if (/^Format:/i.test(line)) fields = line.slice(7).split(',').map(x => x.trim().toLowerCase());
      if (!/^Dialogue:/i.test(line) || fields.at(-1) !== 'text') continue;
      const parts = line.slice(9).split(','), start = fields.indexOf('start'), end = fields.indexOf('end');
      const shifted = cue(parts[start], parts[end], parts.slice(fields.length - 1).join(','));
      if (shifted) {
        [parts[start], parts[end]] = shifted;
        lines[i] = 'Dialogue:' + parts.join(',');
      } else if (delay) lines[i] = '';
    } else {
      const hit = /^\s*(\S+)\s+-->\s+(\S+)(.*)$/.exec(line);
      if (!hit) continue;
      const index = i, body = [];
      while (++i < lines.length && lines[i].trim()) body.push(lines[i]);
      const shifted = cue(hit[1], hit[2], body.join('\n'));
      if (shifted) lines[index] = shifted.join(' --> ') + hit[3];
      else if (delay) lines[index] = '';
    }
  }
  if (!valid) throw new Error('No usable Chinese cues');
  return delay ? decodeSubtitle(Buffer.from(lines.join('\n')), type) : content;
}

export function createFingerprintSubtitleLookup({ request = requestQuarkSubtitle, now = Date.now } = {}) {
  const blocked = new Map();
  let active = 0;
  async function read(url, signal, body, file = false) {
    signal.throwIfAborted();
    const host = new URL(url).hostname;
    if (blocked.get(host) > now()) throw new Error('Subtitle source cooling down');
    const headers = { accept: file ? 'text/plain, application/octet-stream' : 'application/json', 'user-agent': 'VipVideo v1.0' };
    if (body) headers['content-type'] = 'application/x-www-form-urlencoded';
    const response = await request(url, { method: body ? 'POST' : 'GET', headers, body, signal, timeout: 4000, followRedirects: false });
    const stop = () => response.destroy(signal.reason);
    response.on('error', () => {});
    signal.addEventListener('abort', stop, { once: true });
    try {
      signal.throwIfAborted();
      if (response.statusCode === 429) {
        const seconds = Number(response.headers?.['retry-after']) || 60;
        blocked.set(host, now() + Math.min(3600, Math.max(1, seconds)) * 1000);
      }
      if (response.statusCode !== 200 || response.finalUrl && response.finalUrl !== url) throw new Error('Subtitle request failed');
      if (file && /(?:text\/html|application\/(?:json|zip|gzip))/i.test(response.headers?.['content-type'] || '')) throw new Error('Invalid subtitle response');
      return await readBuffer(response, file ? MAX_FILE : MAX_REPLY);
    } finally { signal.removeEventListener('abort', stop); response.destroy(); }
  }
  async function download(file, signal) {
    const bytes = await read(file.url, signal, undefined, true);
    signal.throwIfAborted();
    const content = timedContent(bytes, file);
    return { status: 'found', subtitle: { name: file.label + '.' + file.type, type: file.type, content } };
  }
  const candidate = file => ({ label: file.label, language: file.language, async load({ signal } = {}) {
    if (active >= 2) return { status: 'unavailable' };
    active++;
    try { return await download(file, deadline(signal, 5000)); }
    catch { return { status: 'unavailable' }; }
    finally { active--; }
  } });
  return async function lookup(info = {}, { signal, includeCandidates = false, preferCompatible = false, readRange, size } = {}) {
    if (active >= 2 || signal?.aborted || !Number.isSafeInteger(size) || size < 61440 || typeof readRange !== 'function') return { status: 'unavailable' };
    if (info.series && (!/^[1-9]\d?$/.test(info.season) || !/^[1-9]\d{0,2}$/.test(info.episode)) || !consistent(info.releaseName, info)) return { status: 'ambiguous' };
    const stop = new AbortController(), guard = deadline(signal ? AbortSignal.any([signal, stop.signal]) : stop.signal, 12000);
    active++;
    try {
      const { filehash, cid } = await fingerprints(size, readRange, guard);
      const params = new URLSearchParams({ filehash, pathinfo: 'video.mkv', format: 'json', lang: 'chn' });
      const replies = await Promise.allSettled([
        filehash ? read(SHOOTER, guard, params.toString()).then(data => shooterFiles(data, info)) : Promise.reject(new Error('Incomplete sample')),
        read(XUNLEI + '?gcid=&cid=' + cid + '&name=', guard).then(data => xunleiFiles(data, info)),
      ]);
      const [shooter, xunlei] = replies.map(reply => reply.value || []);
      const preferred = preferCompatible && xunlei[0]?.score > 0 && shooter[0]?.delay ? [xunlei, shooter] : [shooter, xunlei];
      const ordered = [...preferred.map(rows => rows[0]), ...preferred.flatMap(rows => rows.slice(1))].filter(Boolean);
      const files = [...new Map(ordered.map(file => [file.url, file])).values()];
      const choices = () => includeCandidates ? files.filter(file => file.language).slice(0, 4).map(candidate) : [];
      let failed = replies.some(reply => reply.status === 'rejected');
      for (let i = 0; i < 3 && files.length; i++) {
        guard.throwIfAborted();
        try {
          const result = await download(files.shift(), guard), candidates = choices();
          return candidates.length ? { ...result, candidates } : result;
        } catch { failed = true; }
      }
      const candidates = choices();
      if (candidates.length && !guard.aborted) return { status: 'ambiguous', candidates };
      return { status: failed ? 'unavailable' : 'missing' };
    } catch { return { status: 'unavailable' }; }
    finally { stop.abort(); active--; }
  };
}
