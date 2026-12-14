import { classifyQuarkCandidate, extractQuarkArticle, quarkSearchTitleVariants } from './quark-google-search.mjs';

const TV = 'https://www.quarktv.com';
const normalize = value => value.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
const matches = (name, query) => typeof name === 'string' && name.length <= 300 &&
  classifyQuarkCandidate(name, { ...query, requireYear: !!query.year }) === 'matched';
const label = value => value.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').trim();
const direct = (name, url, extra = {}) => typeof url === 'string' && url.length <= 2048 &&
  /^https:\/\/pan\.quark\.cn\/s\/[a-z0-9]{6,32}\/?(?:[?#][^\s]*)?$/i.test(url) ? [{ name, url, ...extra }] : [];

// Bind every result to its own title. The pool canonicalizes URLs, merges codes
// and folders, and passes the candidates to the usual Quark directory check.
async function resourceIndex(word, { read, query }) {
  const body = JSON.parse(await read('https://squark.cc.cd/api/search?' + new URLSearchParams({ kw: word })));
  if (![200, 0].includes(body?.code) || !Array.isArray(body.data)) throw new Error('index');
  return body.data.slice(0, 100).flatMap(row => {
    // A bare canonical title is common here. Never infer the year from the
    // post date or accept a sequel based on a shared title prefix.
    if (!Array.isArray(row?.links) || typeof row.title !== 'string' || row.title.length > 300) return [];
    const exact = [query.title, ...(query.aliases || [])].some(name => normalize(name) === normalize(row.title));
    if (!exact && !matches(row.title, query)) return [];
    return row.links.slice(0, 10).flatMap(link => link?.type === 'quark'
      ? direct(row.title, link.url, { password: link.password, publishedAt: row.datetime }) : []);
  });
}

async function discussionIndex(word, { read, query, now }) {
  const url = 'https://quark4k.com/api/discussions?' + new URLSearchParams({
    'filter[q]': word, include: 'firstPost', 'page[offset]': '0', 'page[limit]': '20',
  });
  const body = JSON.parse(await read(url));
  if (!Array.isArray(body?.data)) throw new Error('index');
  const posts = new Map();
  if (Array.isArray(body.included)) for (const item of body.included.slice(0, 100)) {
    if (item?.type === 'posts' && typeof item.id === 'string') posts.set(item.id, item);
  }
  const rows = [];
  for (const topic of body.data.slice(0, 20)) {
    const name = topic?.attributes?.title, ref = topic?.relationships?.firstPost?.data;
    if (topic?.type !== 'discussions' || ref?.type !== 'posts' || !matches(name, query)) continue;
    const record = posts.get(ref.id), parent = record?.relationships?.discussion?.data;
    if (parent && (parent.type !== 'discussions' || parent.id !== topic.id)) continue;
    const post = record?.attributes, html = post?.contentHtml;
    if (typeof html !== 'string' || html.length > 65536 || post.isApproved === false || post.isHidden || topic.attributes.isHidden || post.renderFailed) continue;
    const opening = label(html.slice(0, 1024).split(/<br\b|<\/(?:p|div|h[1-6])>/i, 1)[0]);
    if (/[（(](?:19|20)\d{2}[)）]/.test(opening) && !matches(opening, query)) continue;
    const heading = name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const found = extractQuarkArticle('<article><h1>' + heading + '</h1>' + html + '</article>',
      { ...query, requireYear: !!query.year, url, now: now() });
    for (const row of found.rows) if (matches(row.name, query)) rows.push({ ...row, publishedAt: post.createdAt });
  }
  return rows;
}

// Each Houtupan result carries its own share in the opening of the excerpt.
// Never follow links in the card or associate a sidebar link with its title.
async function houtupanIndex(word, { read, query }) {
  const html = await read('https://houtupan.com/?' + new URLSearchParams({ s: word }));
  if (!/<html\b/i.test(html) || /<title[^>]*>[^<]*(?:验证码|安全验证|Just a moment)/i.test(html)) throw new Error('index');
  const rows = [];
  for (const section of html.split(/<article\b/i).slice(1, 21)) {
    const card = section.split(/<\/article\s*>/i, 1)[0].slice(0, 12000);
    if (!/^[^>]*\sclass=["']excerpt\b/i.test(card)) continue;
    const heading = /<h2\b[^>]*>\s*<a\b[^>]*\shref=["']https:\/\/houtupan\.com\/\?p=[1-9]\d{0,11}["'][^>]*>([\s\S]{1,1000}?)<\/a>\s*<\/h2>/i.exec(card);
    if (!heading) continue;
    const name = label(heading[1]);
    if (!matches(name, query)) continue;
    const note = /<p\b[^>]*\sclass=["']note["'][^>]*>([\s\S]{1,3000}?)<\/p>/i.exec(card)?.[1];
    if (!note || (note.match(/pan\.quark\.cn\/s\//gi) || []).length !== 1) continue;
    const share = /^\[夸克网盘\]\s*(https:\/\/pan\.quark\.cn\/s\/[a-z0-9]{6,32}\/?(?:\?pwd=[a-z0-9]{1,16})?(?:#\/list\/share\/[a-f0-9]{32})?)(?=\s|$)/i.exec(label(note));
    if (share) rows.push(...direct(name, share[1]));
  }
  return rows;
}

async function tvIndex(word, { read, query, publish }) {
  const html = await read(TV + '/?' + new URLSearchParams({ s: word }));
  if (!/<html\b/i.test(html) || /<title[^>]*>[^<]*(?:验证码|安全验证|Just a moment)/i.test(html)) throw new Error('index');
  // A search card is only a reference. Build the public lookup URL locally,
  // never request an href found in the supplied HTML.
  const tried = new Set();
  for (const card of html.split(/<article\b/i).slice(1, 21)) {
    if (tried.size === 2) break;
    const header = card.split(/<\/article\s*>/i, 1)[0].slice(0, 12000);
    if (!/^[^>]*\bclass=["']excerpt\b/i.test(header)) continue;
    const anchor = /<h2\b[^>]*>\s*<a\b[^>]*\shref=["']https:\/\/www\.quarktv\.com\/([1-9]\d{0,11})\.html["'][^>]*>([\s\S]{1,1000}?)<\/a>/i.exec(header);
    if (!anchor) continue;
    const name = label(anchor[2]).replace(/^经典影视[.·\s]+/u, '');
    if (!matches(name, query) || tried.has(anchor[1])) continue;
    tried.add(anchor[1]);
    let post;
    try { post = JSON.parse(await read(TV + '/wp-json/postkit/v1/pan_view?post_id=' + anchor[1])); }
    catch (error) {
      if (error?.httpStatus === 404 || error instanceof SyntaxError) continue;
      throw error;
    }
    if (String(post?.post_id) !== anchor[1] || !Array.isArray(post.resources)) continue;
    publish(post.resources.slice(0, 20).flatMap(row => direct(name, row?.url)));
  }
  return [];
}

export function createQuarkPublicIndexSearch() {
  const providers = [houtupanIndex, tvIndex, resourceIndex, discussionIndex].map(search => ({ search, retryAt: 0 }));
  return async (query, { read, page = 0, onResults, deadline, signal, now = Date.now }) => {
    const variants = quarkSearchTitleVariants(query.title);
    // Library titles are normalized to ASCII punctuation. Some indexes only
    // match the Chinese punctuation, others only the compact spelling.
    const full = query.title.replace(/(?<=\p{Script=Han})\s*([:,：，])\s*(?=\p{Script=Han})/gu, (_, c) => /[:：]/.test(c) ? '：' : '，');
    const compact = variants[1] || query.title;
    const alternative = query.aliases?.find(name => !variants.includes(name));
    const publish = rows => {
      if (!signal?.aborted && now() < deadline && rows.length) onResults(rows.slice(0, 40));
    };
    let succeeded = 0, more = false;
    await Promise.all(providers.map(async provider => {
      if (provider.retryAt > now() || signal?.aborted || now() >= deadline) return;
      const words = [...new Set([...(provider.search === tvIndex ? [compact, full] : [full, compact]), alternative].filter(Boolean))];
      try {
        const rows = await provider.search(words[page % words.length], { query, read, now, publish });
        if (signal?.aborted || now() >= deadline) return;
        publish(rows);
        succeeded++;
        if (page + 1 < words.length) more = true;
      } catch (error) {
        if (signal?.aborted || error?.quarkPoolLocal || now() >= deadline) return;
        provider.retryAt = now() + ([403, 429].includes(error?.httpStatus) ? 300000 : 30000);
      }
    }));
    signal?.throwIfAborted();
    return { more, ...(!succeeded ? { reason: '公开影视索引暂时无法读取，请稍后重试' } : {}) };
  };
}
