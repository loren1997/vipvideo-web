import { classifyQuarkCandidate, extractQuarkArticle, quarkSearchTitleVariants } from './quark-google-search.mjs';

const TV = 'https://www.quarktv.com';
const HTP = 'https://houtupan.com';
const ROUNDS = 3;
const normalize = value => value.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
const matches = (name, query) => typeof name === 'string' && name.length <= 300 &&
  classifyQuarkCandidate(name, { ...query, requireYear: !!query.year }) === 'matched';
const label = value => value.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').trim();
const direct = (name, url, extra = {}) => typeof url === 'string' && url.length <= 2048 &&
  /^https:\/\/pan\.quark\.cn\/s\/[a-z0-9]{6,32}\/?(?:[?#][^\s]*)?$/i.test(url) ? [{ name, url, ...extra }] : [];

// Pagination links are evidence only. Keep the next page number in the
// search pool and reconstruct every URL from the fixed origin and query.
async function listing(origin, word, { read, number, nextPage }) {
  const url = page => {
    const path = origin === TV && page > 1 ? '/page/' + page : '/';
    const params = new URLSearchParams({ s: word });
    if (origin === HTP && page > 1) params.set('paged', page);
    return origin + path + '?' + params;
  };
  const html = await read(url(number));
  if (!/<html\b/i.test(html) || /<title[^>]*>[^<]*(?:验证码|安全验证|Just a moment)/i.test(html)) throw new Error('index');
  if (number < ROUNDS) {
    const expected = url(number + 1);
    for (const match of html.matchAll(/<a\b[^<>]*?\shref=["']([^"'<>\s]{1,4096})["']/gi)) {
      if (match[1].replace(/&(?:amp|#0*38);/gi, '&').replace(/%20/g, '+') === expected) {
        nextPage();
        break;
      }
    }
  }
  return html;
}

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

async function discussionIndex(word, { read, query, now, number, nextPage }) {
  const offset = (number - 1) * 20;
  const url = 'https://quark4k.com/api/discussions?' + new URLSearchParams({
    'filter[q]': word, include: 'firstPost', 'page[offset]': offset, 'page[limit]': '20',
  });
  const body = JSON.parse(await read(url));
  if (!Array.isArray(body?.data)) throw new Error('index');
  const page = body.meta?.page;
  if (page?.offset === offset && page.limit === 20 && Number.isSafeInteger(page.total) && page.total > offset + 20) nextPage();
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
async function houtupanIndex(word, options) {
  const { query } = options;
  const html = await listing(HTP, word, options);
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
    // Some excerpts repeat the closing bracket before the direct URL.
    const share = /^\[夸克网盘\]{1,2}\s*(https:\/\/pan\.quark\.cn\/s\/[a-z0-9]{6,32}\/?(?:\?pwd=[a-z0-9]{1,16})?(?:#\/list\/share\/[a-f0-9]{32})?)(?=\s|$)/i.exec(label(note));
    if (share) rows.push(...direct(name, share[1]));
  }
  return rows;
}

async function tvIndex(word, options) {
  const { read, query, publish, seen, nextPosts } = options;
  const html = await listing(TV, word, options);
  // A search card is only a reference. Build the public lookup URL locally,
  // never request an href found in the supplied HTML.
  let details = 0;
  for (const card of html.split(/<article\b/i).slice(1, 21)) {
    const header = card.split(/<\/article\s*>/i, 1)[0].slice(0, 12000);
    if (!/^[^>]*\bclass=["']excerpt\b/i.test(header)) continue;
    const anchor = /<h2\b[^>]*>\s*<a\b[^>]*\shref=["']https:\/\/www\.quarktv\.com\/([1-9]\d{0,11})\.html["'][^>]*>([\s\S]{1,1000}?)<\/a>/i.exec(header);
    if (!anchor) continue;
    const name = label(anchor[2]).replace(/^经典影视[.·\s]+/u, '');
    const id = Number(anchor[1]);
    if (seen.has(id) || !matches(name, query)) continue;
    if (options.signal?.aborted || options.now() >= options.deadline) break;
    if (details === 2) { nextPosts(); break; }
    details++;
    let post;
    try { post = JSON.parse(await read(TV + '/wp-json/postkit/v1/pan_view?post_id=' + anchor[1])); }
    catch (error) {
      if (error?.httpStatus === 404 || error instanceof SyntaxError) { seen.add(id); continue; }
      throw error;
    }
    if (options.signal?.aborted || options.now() >= options.deadline) break;
    seen.add(id);
    if (String(post?.post_id) !== anchor[1] || !Array.isArray(post.resources)) continue;
    publish(post.resources.slice(0, 20).flatMap(row => direct(name, row?.url)));
  }
  return [];
}

export function createQuarkPublicIndexSearch() {
  const providers = [houtupanIndex, tvIndex, resourceIndex, discussionIndex].map(search => ({ search, retryAt: 0 }));
  return async (query, { read, page = 0, continuation, onResults, deadline, signal, now = Date.now }) => {
    const variants = quarkSearchTitleVariants(query.title);
    // Library titles are normalized to ASCII punctuation. Some indexes only
    // match the Chinese punctuation, others only the compact spelling.
    const full = query.title.replace(/(?<=\p{Script=Han})\s*([:,：，])\s*(?=\p{Script=Han})/gu, (_, c) => /[:：]/.test(c) ? '：' : '，');
    const compact = variants[1] || query.title;
    const alternatives = (query.aliases || []).filter(name => !variants.includes(name));
    const publish = rows => {
      if (!signal?.aborted && now() < deadline && rows.length) onResults(rows.slice(0, 40));
    };
    // Each index gets one search per round. Preserve numeric cursors in the
    // existing query cache, never a URL, cookie or raw result from a provider.
    const next = [];
    let succeeded = 0, attempted = 0;
    await Promise.all(providers.map(async (provider, id) => {
      const first = provider.search === tvIndex ? [compact, full] : [full, compact];
      const words = [...new Set([...first, ...alternatives, ...variants].filter(Boolean))].slice(0, ROUNDS);
      const previous = page && continuation ? continuation[id] : undefined;
      if (page && continuation && !previous) return;
      const tasks = previous?.tasks ?? words.map((_, index) => ({ index, number: 1 })).slice(page);
      if (!tasks?.length) return;
      const [{ index, number }, ...remaining] = tasks;
      if (!Number.isInteger(index) || !words[index] || !Number.isInteger(number) || number < 1 || number > ROUNDS) return;
      const seen = new Set(previous?.seen);
      // Local queue contention must not consume this provider's current
      // cursor. A later round can retry it within the same overall budget.
      const resume = pending => {
        if (page + 1 < ROUNDS && pending.length) next[id] = { tasks: pending.slice(0, ROUNDS - page - 1), seen: [...seen] };
      };
      attempted++;
      if (provider.retryAt > now() || signal?.aborted) return;
      if (now() >= deadline) return resume(tasks);
      try {
        const rows = await provider.search(words[index], {
          query, read, now, publish, number, seen, signal, deadline,
          nextPage: () => {
            if (number >= ROUNDS || remaining.some(task => task.index === index && task.number === number + 1)) return;
            // Keep the first alternate spelling. A confirmed next page
            // takes the last slot before a third speculative spelling.
            remaining.splice(1, 0, { index, number: number + 1 });
          },
          nextPosts: () => remaining.unshift({ index, number }),
        });
        if (signal?.aborted) return;
        if (now() >= deadline) return resume(tasks);
        publish(rows);
        succeeded++;
        resume(remaining);
      } catch (error) {
        if (signal?.aborted) return;
        if (error?.quarkPoolLocal || now() >= deadline) return resume(tasks);
        provider.retryAt = now() + ([403, 429].includes(error?.httpStatus) ? 300000 : 30000);
      }
    }));
    signal?.throwIfAborted();
    return { more: !!next.length, continuation: next,
      ...(attempted && !succeeded ? { reason: '公开影视索引暂时无法读取，请稍后重试' } : {}) };
  };
}
