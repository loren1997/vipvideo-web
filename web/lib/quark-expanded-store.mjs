import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isQuarkReleased, matchesQuarkCategory, normalizeQuarkCountry, quarkItemOrder, quarkMovieProductionCountries, quarkTitleNames } from './catalog-filters.mjs';

const PAGE_SIZE = 100, SCOPED_SORT_LIMIT = 4000;
const COUNTRY_POLICY = 'tmdb-mixed-movie-production-country-v2';
const SEARCH_CURSOR = 'title-search-rowid-v1';
const TITLE_ALIAS_POLICY = 'tmdb-movie-title-aliases-v1';
const sameId = 'legacy.tmdb_id=movies.movie_id';
const sameTitle = `legacy.title_key<>'' AND legacy.title_key=movies.title_key AND legacy.hot_year=movies.hot_year
  AND (legacy.original_key='' OR movies.original_key='' OR legacy.original_key=movies.original_key)`;
const withoutLegacy = [sameId, sameTitle].map(match => `NOT EXISTS (SELECT 1 FROM legacy_movies AS legacy WHERE ${match})`);
const orders = {
  release: ['premiere', 'public_id'],
  score: ['score', 'premiere', 'public_id'],
  'release-score': ['heat', 'premiere', 'public_id'],
  'latest-hot': ['recent_year', 'heat', 'premiere', 'public_id'],
};
const scopeKey = (genre, country) => JSON.stringify([genre, country]);
const validId = id => Number.isSafeInteger(id) && id > 0 && id <= 2147483647;
const tmdbId = item => {
  if (item.type !== 'movie') return null;
  const match = /^tmdb:movie:([1-9]\d{0,9})$/.exec(item.id);
  const id = match ? Number(match[1]) : item.tmdb?.id;
  return validId(id) ? id : null;
};
const validYear = year => typeof year === 'string' && /^[1-9]\d{3}$/.test(year);
const folded = value => (value || '').normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
function searchTerms(value, size) {
  const characters = Array.from(value);
  return characters.slice(size - 1).map((character, i) => size === 1 ? character : characters[i] + character);
}
function legacyIdentity(item, year) {
  const title = year && /^[1-9]\d{0,15}$/.test(item.id) && item.type === 'movie' ? folded(item.title) : '';
  return [tmdbId(item), title, title ? folded(item.originalTitle) : ''];
}
function ranks(item) {
  const [heat, premiere] = quarkItemOrder(item, 'release-score');
  const [score] = quarkItemOrder(item, 'score');
  const dateYear = item.releaseDate?.slice(0, 4);
  const year = validYear(item.year) ? item.year : validYear(dateYear) ? dateYear : '';
  // Negate descending ranks to allow a single ascending index range for the next page.
  const dateRank = /^\d{4}(?:-\d{2}-\d{2})?$/.test(premiere) ? -Number(premiere.replaceAll('-', '').padEnd(8, '0')) : 0;
  return [year, Number.isFinite(heat) ? -heat : 0, Number.isFinite(score) ? -score : 1, dateRank];
}

export function createQuarkExpandedStore(dataDir, { now = Date.now } = {}) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, 'quark-expanded.sqlite'));
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS progress (
      singleton INTEGER PRIMARY KEY CHECK (singleton=1),
      total INTEGER NOT NULL, checked INTEGER NOT NULL, eligible INTEGER NOT NULL,
      generation INTEGER NOT NULL, updated_at INTEGER
    ) STRICT;
    INSERT OR IGNORE INTO progress VALUES (1, 0, 0, 0, 0, NULL);
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY, popularity REAL NOT NULL, checked_at INTEGER, retry_at INTEGER NOT NULL DEFAULT 0,
      refresh INTEGER NOT NULL DEFAULT 0 CHECK (refresh IN (0, 1))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS pending_priority ON jobs (popularity DESC, id, retry_at) WHERE checked_at IS NULL OR refresh=1;
    CREATE TABLE IF NOT EXISTS movies (
      movie_id INTEGER NOT NULL, visible_from INTEGER NOT NULL, hidden_from INTEGER,
      public_id TEXT NOT NULL, hot_year TEXT NOT NULL, heat REAL NOT NULL, score REAL NOT NULL, premiere INTEGER NOT NULL,
      recent_year INTEGER GENERATED ALWAYS AS (-CAST(hot_year AS INTEGER)) VIRTUAL,
      title_key TEXT NOT NULL, original_key TEXT NOT NULL, countries TEXT NOT NULL, genres TEXT NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY (movie_id, visible_from)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS current_movie ON movies (movie_id) WHERE hidden_from IS NULL;
    CREATE INDEX IF NOT EXISTS current_movie_title ON movies (title_key, hot_year, original_key, movie_id) WHERE hidden_from IS NULL;
    CREATE VIRTUAL TABLE IF NOT EXISTS movie_search USING fts5(terms, names UNINDEXED, detail=none, columnsize=0);
    CREATE TABLE IF NOT EXISTS movie_years (year TEXT PRIMARY KEY) STRICT;
    CREATE TABLE IF NOT EXISTS movie_facets (
      scope TEXT NOT NULL, year TEXT NOT NULL, movie_id INTEGER NOT NULL, visible_from INTEGER NOT NULL,
      PRIMARY KEY (scope, year, movie_id, visible_from)
    ) STRICT, WITHOUT ROWID;
    CREATE TEMP TABLE legacy_movies (
      row_index INTEGER NOT NULL, public_id TEXT PRIMARY KEY, tmdb_id INTEGER,
      hot_year TEXT NOT NULL, heat REAL NOT NULL, score REAL NOT NULL, premiere INTEGER NOT NULL,
      recent_year INTEGER GENERATED ALWAYS AS (-CAST(hot_year AS INTEGER)) VIRTUAL,
      title_key TEXT NOT NULL, original_key TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX legacy_tmdb ON legacy_movies (tmdb_id);
    CREATE INDEX legacy_title ON legacy_movies (title_key, hot_year, original_key);
  `);
  for (const [index, order] of Object.values(orders).entries()) {
    db.exec(`CREATE INDEX IF NOT EXISTS movie_order_${index} ON movies (${order});
      CREATE INDEX legacy_order_${index} ON legacy_movies (${order});
      CREATE INDEX IF NOT EXISTS movie_year_order_${index} ON movies (hot_year, ${order});`);
  }

  const progress = db.prepare('SELECT * FROM progress WHERE singleton=1');
  const enqueue = db.prepare('INSERT OR IGNORE INTO jobs(id, popularity) VALUES (?, ?)');
  const reprioritize = db.prepare('UPDATE jobs SET popularity=? WHERE id=? AND (checked_at IS NULL OR refresh=1) AND popularity<>?');
  const seedCount = db.prepare('UPDATE progress SET total=total+? WHERE singleton=1');
  const pending = db.prepare('SELECT id FROM jobs WHERE (checked_at IS NULL OR refresh=1) AND retry_at<=? ORDER BY popularity DESC, id LIMIT ?');
  const job = db.prepare('SELECT checked_at FROM jobs WHERE id=?');
  const checked = db.prepare('UPDATE jobs SET checked_at=?, retry_at=?, refresh=? WHERE id=?');
  const defer = db.prepare('UPDATE jobs SET retry_at=? WHERE id=? AND (checked_at IS NULL OR refresh=1)');
  const requeue = db.prepare('UPDATE jobs SET refresh=1, retry_at=0 WHERE id=? AND checked_at<? AND refresh=0');
  const requeueTitleAliases = db.prepare(`UPDATE jobs SET refresh=1, retry_at=0 WHERE id IN (
    SELECT movies.movie_id FROM movies JOIN jobs ON jobs.id=movies.movie_id
    WHERE movies.hidden_from IS NULL AND movies.hot_year>=? AND jobs.checked_at IS NOT NULL AND jobs.refresh=0
      AND movies.title_key NOT GLOB '*[a-z]*' AND movies.original_key NOT GLOB '*[a-z]*'
      AND COALESCE(movies.payload->>'englishTitle', '')=''
      AND NOT EXISTS (SELECT 1 FROM json_each(movies.payload, '$.aliases') WHERE lower(value) GLOB '*[a-z]*')
    ORDER BY jobs.popularity DESC, movies.premiere, movies.movie_id LIMIT 300
  )`);
  const current = db.prepare('SELECT payload FROM movies WHERE movie_id=? AND hidden_from IS NULL');
  const retire = db.prepare('UPDATE movies SET hidden_from=? WHERE movie_id=? AND hidden_from IS NULL');
  const insertMovie = db.prepare('INSERT INTO movies VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const indexTitle = db.prepare('INSERT OR REPLACE INTO movie_search(rowid, terms, names) VALUES (?, ?, ?)');
  const allYears = db.prepare('SELECT year FROM movie_years ORDER BY year DESC');
  const insertYear = db.prepare('INSERT OR IGNORE INTO movie_years VALUES (?)');
  const insertFacet = db.prepare('INSERT INTO movie_facets VALUES (?, ?, ?, ?)');
  const countScope = db.prepare('SELECT COUNT(*) AS count FROM (SELECT 1 FROM movie_facets WHERE scope=? LIMIT ?)');
  const countScopeYear = db.prepare('SELECT COUNT(*) AS count FROM (SELECT 1 FROM movie_facets WHERE scope=? AND year=? LIMIT ?)');
  const finishCount = db.prepare(`UPDATE progress SET total=total+?, checked=checked+?, eligible=eligible+?,
    generation=?, updated_at=MAX(COALESCE(updated_at, 0), ?) WHERE singleton=1`);
  const readMeta = db.prepare('SELECT value FROM metadata WHERE key=?');
  const writeMeta = db.prepare('INSERT INTO metadata VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const insertLegacy = db.prepare('INSERT OR IGNORE INTO legacy_movies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const overlap = db.prepare(`WITH legacy AS MATERIALIZED (
      SELECT value->>0 AS tmdb_id, value->>1 AS title_key, value->>2 AS original_key, value->>3 AS hot_year FROM json_each(?)
    ) SELECT COUNT(*) AS count FROM (
      SELECT movies.movie_id FROM legacy CROSS JOIN movies WHERE ${sameId} AND movies.hidden_from IS NULL
      UNION SELECT movies.movie_id FROM legacy CROSS JOIN movies WHERE ${sameTitle} AND movies.hidden_from IS NULL
    )`);
  const statements = new Map(), yearCache = new Map(), pageCursors = new WeakMap();
  let overlay, overlayYears = [];

  function transaction(work) {
    db.exec('BEGIN');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  if (!readMeta.get(COUNTRY_POLICY)) transaction(() => {
    const mixed = db.prepare(`SELECT movies.movie_id, movies.visible_from, movies.payload, movies.countries
      FROM movie_facets JOIN movies USING (movie_id, visible_from)
      WHERE movie_facets.scope=? AND movies.hidden_from IS NULL AND json_array_length(movies.countries)>1`).all(scopeKey('', '中国'));
    const update = db.prepare('UPDATE movies SET payload=?, countries=? WHERE movie_id=? AND visible_from=?');
    const removeScope = db.prepare(`DELETE FROM movie_facets WHERE movie_id=? AND visible_from=? AND json_extract(scope, '$[1]')='中国'`);
    for (const row of mixed) {
      const item = JSON.parse(row.payload);
      item.countries = quarkMovieProductionCountries(item.countries);
      const countries = JSON.parse(row.countries).filter(country => country !== '中国');
      update.run(JSON.stringify(item), JSON.stringify(countries), row.movie_id, row.visible_from);
      removeScope.run(row.movie_id, row.visible_from);
      requeue.run(row.movie_id, Number.MAX_SAFE_INTEGER);
    }
    writeMeta.run(COUNTRY_POLICY, '1');
  });

  function indexNames(rowid, item) {
    const names = quarkTitleNames(item);
    const terms = new Set(names.flatMap(name => [...searchTerms(name, 1), ...searchTerms(name, 2)]));
    indexTitle.run(rowid, [...terms].join(' '), names.join('\u001f'));
  }

  let searchCursor = JSON.parse(readMeta.get(SEARCH_CURSOR)?.value || '0');
  const upgradeThrough = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS rowid FROM movies').get().rowid;
  const backfill = db.prepare('SELECT rowid, payload FROM movies WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 500');
  let searchUpgrade;
  function upgradeTitleSearch() {
    const batch = backfill.all(searchCursor, upgradeThrough);
    const through = batch.at(-1)?.rowid ?? upgradeThrough;
    transaction(() => {
      for (const row of batch) indexNames(row.rowid, JSON.parse(row.payload));
      writeMeta.run(SEARCH_CURSOR, JSON.stringify(through));
    });
    searchCursor = through;
    if (searchCursor < upgradeThrough) searchUpgrade = setImmediate(upgradeTitleSearch).unref();
  }
  if (searchCursor < upgradeThrough) searchUpgrade = setImmediate(upgradeTitleSearch).unref();

  function loadOverlay(items) {
    if (items === overlay) return;
    if (!Array.isArray(items)) throw new TypeError('夸克 Movie 目录必须是数组');
    const years = new Set();
    transaction(() => {
      db.exec('DELETE FROM legacy_movies');
      for (const [index, item] of items.entries()) {
        const [year, ...order] = ranks(item);
        const [id, title, original] = legacyIdentity(item, year);
        const { changes } = insertLegacy.run(index, item.id, id, year, ...order, title, original);
        if (changes && year) years.add(year);
      }
    });
    overlay = items;
    overlayYears = [...years];
    yearCache.clear();
  }

  function query(key, sql) {
    if (!statements.has(key)) statements.set(key, db.prepare(sql));
    return statements.get(key);
  }

  return {
    seed(rows) {
      return transaction(() => {
        let added = 0;
        for (const row of rows) {
          if (!validId(row?.id)) continue;
          const popularity = Number.isFinite(row.popularity) && row.popularity >= 0 ? row.popularity : 0;
          const { changes } = enqueue.run(row.id, popularity);
          if (!changes) reprioritize.run(popularity, row.id, popularity);
          added += changes;
        }
        if (added) seedCount.run(added);
        return added;
      });
    },
    pending(limit, at = now()) {
      if (!Number.isSafeInteger(limit) || limit < 1) return [];
      return pending.all(at, limit).map(row => row.id);
    },
    requeue(ids, changedBefore = Number.MAX_SAFE_INTEGER) {
      if (!Number.isSafeInteger(changedBefore)) throw new TypeError('TMDB 影片更新日期无效');
      return transaction(() => {
        let refreshed = 0;
        for (const id of ids) if (validId(id)) refreshed += requeue.run(id, changedBefore).changes;
        return refreshed;
      });
    },
    queueTitleAliasRefresh(at = now()) {
      if (readMeta.get(TITLE_ALIAS_POLICY)) return 0;
      const recentYear = String(new Date(at).getUTCFullYear() - 1);
      return transaction(() => {
        const { changes } = requeueTitleAliases.run(recentYear);
        writeMeta.run(TITLE_ALIAS_POLICY, '1');
        return changes;
      });
    },
    finish(id, item, checkedAt = now(), retryAt = 0) {
      if (!validId(id)) throw new TypeError('TMDB 影片标识无效');
      if (!Number.isSafeInteger(retryAt) || retryAt < 0 || retryAt && retryAt <= checkedAt) throw new TypeError('TMDB 下次核验日期无效');
      if (item !== null && (item?.id !== `tmdb:movie:${id}` || item.type !== 'movie' || !matchesQuarkCategory(item, 'movie') || !isQuarkReleased(item, checkedAt))) {
        throw new TypeError('TMDB 影片记录未核实或不符合电影目录条件');
      }
      const payload = item === null ? null : JSON.stringify(item);
      transaction(() => {
        const previousJob = job.get(id), previous = current.get(id)?.payload ?? null;
        const added = previousJob ? 0 : enqueue.run(id, 0).changes;
        const { generation } = progress.get();
        const next = generation + Number(previous !== payload);
        if (next !== generation) {
          if (previous !== null) retire.run(next, id);
          if (payload !== null) {
            const order = ranks(item);
            const countries = [...new Set((item.countries || []).map(normalizeQuarkCountry).filter(Boolean))];
            const genres = [...new Set(item.genres || [])];
            if (genres.includes('惊悚') && !genres.includes('悬疑')) genres.push('悬疑');
            const { lastInsertRowid } = insertMovie.run(id, next, item.id, ...order, folded(item.title), folded(item.originalTitle), JSON.stringify(countries), JSON.stringify(genres), payload);
            indexNames(lastInsertRowid, item);
            if (searchCursor >= upgradeThrough) writeMeta.run(SEARCH_CURSOR, JSON.stringify(lastInsertRowid));
            if (order[0]) insertYear.run(order[0]);
            for (const country of ['', ...countries]) for (const genre of ['', ...genres]) {
              if (country || genre) insertFacet.run(scopeKey(genre, country), order[0], id, next);
            }
          }
        }
        checked.run(checkedAt, retryAt, Number(Boolean(retryAt)), id);
        finishCount.run(added, Number(previousJob?.checked_at == null), Number(payload !== null) - Number(previous !== null), next, checkedAt);
      });
    },
    defer(id, retryAt) {
      if (validId(id) && Number.isSafeInteger(retryAt) && retryAt >= 0) defer.run(retryAt, id);
    },
    get(id) {
      if (!validId(id)) return undefined;
      const row = current.get(id);
      return row ? JSON.parse(row.payload) : undefined;
    },
    status() {
      const { total, checked, eligible, updated_at } = progress.get();
      return { total, checked, eligible, ...(updated_at === null ? {} : { updatedAt: updated_at }) };
    },
    meta(key, value) {
      if (value === undefined) {
        const row = readMeta.get(key);
        return row ? JSON.parse(row.value) : undefined;
      }
      writeMeta.run(key, JSON.stringify(value));
      return value;
    },
    watermark() { return progress.get().generation; },
    searchReady() { return searchCursor >= upgradeThrough; },
    additionalCount(items) {
      const identities = [];
      for (const item of items) {
        const [year] = ranks(item);
        const [id, title, original] = legacyIdentity(item, year);
        if (id || title) identities.push([id, title, original, year]);
      }
      return progress.get().eligible - (identities.length ? overlap.get(JSON.stringify(identities)).count : 0);
    },
    page({ items, values, watermark }) {
      const { genre = '', year = '', country = '', sort = 'release', page = 1, search = '' } = values;
      const { generation, total } = progress.get();
      if (watermark === undefined) watermark = generation;
      if (!Object.hasOwn(orders, sort) || !Number.isSafeInteger(page) || page < 1 || page > Math.floor(Number.MAX_SAFE_INTEGER / PAGE_SIZE)
        || !Number.isSafeInteger(watermark) || watermark < 0 || watermark > generation) throw new RangeError('TMDB 目录分页参数无效');
      loadOverlay(items);
      const window = ['movies.visible_from<=?', '(hidden_from IS NULL OR hidden_from>?)', ...withoutLegacy].join(' AND ');
      const facetSource = 'movie_facets CROSS JOIN movies ON movies.movie_id=movie_facets.movie_id AND movies.visible_from=movie_facets.visible_from';
      const scope = genre || country ? scopeKey(genre, country) : '';
      const facetClause = 'movie_facets.scope=?';
      const params = [watermark, watermark];
      const yearKey = JSON.stringify([watermark, scope]);
      if (!search && !yearCache.has(yearKey)) {
        const yearStatement = scope
          ? query('years:scoped', `SELECT year FROM movie_years WHERE EXISTS (
              SELECT 1 FROM ${facetSource} WHERE ${facetClause} AND movie_facets.year=movie_years.year AND ${window}
            ) ORDER BY year DESC`)
          : query('years:all', `SELECT year FROM movie_years WHERE EXISTS (
              SELECT 1 FROM movies WHERE hot_year=movie_years.year AND ${window}
            ) ORDER BY year DESC`);
        yearCache.set(yearKey, yearStatement.all(...(scope ? [scope] : []), ...params).map(row => row.year));
        if (yearCache.size > 32) yearCache.delete(yearCache.keys().next().value);
      }
      const years = [...new Set([...overlayYears, ...(search ? allYears.all().map(row => row.year) : yearCache.get(yearKey))])].sort().reverse();
      const offset = (page - 1) * PAGE_SIZE;
      if (offset >= total + items.length) return { items: [], hasMore: false, years };
      const narrowed = !search && scope && (year ? countScopeYear.get(scope, year, SCOPED_SORT_LIMIT + 1) : countScope.get(scope, SCOPED_SORT_LIMIT + 1)).count <= SCOPED_SORT_LIMIT;
      const conditions = [window], { searchParts, searchYear } = values;
      if (search) {
        const parts = searchParts || [search];
        const terms = parts.flatMap(part => searchTerms(part, Array.from(part).length === 1 ? 1 : 2)).slice(0, 8);
        const check = parts.map(() => 'instr(names, ?)>0').join(' AND ');
        conditions.push('movie_search MATCH ?', searchYear ? '(instr(names, ?)>0 OR (hot_year=? AND ' + check + '))' : check);
        params.push([...new Set(terms)].map(term => '"' + term + '"').join(' AND '), ...(searchYear ? [search, searchYear] : []), ...parts);
      }
      if (narrowed) {
        conditions.push(facetClause);
        params.push(scope);
      } else {
        if (genre) { conditions.push('instr(genres, ?)>0'); params.push(JSON.stringify(genre)); }
        if (country) { conditions.push('instr(countries, ?)>0'); params.push(JSON.stringify(country)); }
      }
      if (year) {
        conditions.push(narrowed ? 'movie_facets.year=?' : 'hot_year=?');
        params.push(year);
      }
      let cursors = pageCursors.get(items);
      if (!cursors) pageCursors.set(items, cursors = new Map());
      const cursorKey = JSON.stringify([watermark, scope, year, sort, search, searchParts, searchYear]);
      const cursor = cursors.get(`${cursorKey}:${page}`);
      const columns = 'public_id, hot_year, heat, score, premiere, recent_year';
      const order = orders[sort];
      const after = cursor ? `(${order})>(${order.map(() => '?')})` : '';
      if (after) conditions.push(after);
      const statementKey = JSON.stringify([Boolean(narrowed), Boolean(genre), Boolean(country), Boolean(year), Boolean(cursor), sort, Boolean(search), searchParts?.length, Boolean(searchYear)]);
      const source = search ? 'movie_search CROSS JOIN movies ON movies.rowid=movie_search.rowid' : narrowed ? facetSource : 'movies';
      const statement = query(statementKey, `SELECT NULL AS row_index, payload, ${columns} FROM ${source}
        WHERE ${conditions.join(' AND ')}
        UNION ALL SELECT row_index, NULL AS payload, ${columns} FROM legacy_movies ${after ? `WHERE ${after}` : ''}
        ORDER BY ${order} LIMIT ? OFFSET ?`);
      const rows = statement.all(...params, ...(cursor || []), ...(cursor || []), PAGE_SIZE + 1, cursor ? 0 : offset);
      if (rows.length > PAGE_SIZE) {
        cursors.set(`${cursorKey}:${page + 1}`, order.map(column => rows[PAGE_SIZE - 1][column]));
        if (cursors.size > 512) cursors.delete(cursors.keys().next().value);
      }
      return { items: rows.slice(0, PAGE_SIZE).map(row => row.row_index === null ? JSON.parse(row.payload) : items[row.row_index]),
        hasMore: rows.length > PAGE_SIZE, years };
    },
    close() { clearImmediate(searchUpgrade); db.close(); },
  };
}
