import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesQuarkGenre } from '../lib/catalog-filters.mjs';
import { normalizeExpandedTmdbMovie } from '../lib/netflix-catalog.mjs';

const NOW = Date.UTC(2026, 11, 4);
const movie = {
  id: 450, title: '电影标题', original_title: 'Film Title', original_language: 'en', overview: '影片的中文简介。',
  status: 'Released', release_date: '2025-04-09', runtime: 45, adult: false, video: false,
  production_countries: [{ iso_3166_1: 'CA' }, { iso_3166_1: 'US' }], origin_country: ['JP'],
  genres: [{ id: 53, name: 'Thriller' }, { name: 'Action & Adventure' }],
  poster_path: '/movie-450.jpg', vote_average: 8.5, vote_count: 91, popularity: 5.2,
};

test('complete TMDB films use verified production countries and shared movie detail without a Netflix badge', () => {
  const item = normalizeExpandedTmdbMovie(movie, NOW);
  assert.deepEqual(item, {
    id: 'tmdb:movie:450', source: 'quark-library', key: 'quark-library:tmdb:movie:450', type: 'movie', category: 'movie', typeName: '电影',
    title: '电影标题', originalTitle: 'Film Title', aliases: ['Film Title'], language: 'en', year: '2025', releaseDate: '2025-04-09', releaseStatus: 'released',
    countries: ['加拿大', '美国'], genres: ['惊悚', '动作', '冒险'], poster: 'https://image.tmdb.org/t/p/w342/movie-450.jpg',
    tmdb: { id: 450, score: 8.5, votes: 91, popularity: 5.2, url: 'https://www.themoviedb.org/movie/450', attribution: 'TMDB' },
    catalogPopularity: 10 * (5.2 / 6.2),
    description: '影片的中文简介。', descriptionLanguage: 'zh', episodeCount: 1, lines: [{ name: '夸克网盘', episodes: [{ name: '正片' }] }], errors: [], stale: false,
  });
  assert.equal(matchesQuarkGenre(item, '悬疑'), true);
  assert(normalizeExpandedTmdbMovie({ ...movie, popularity: 9 }, NOW).catalogPopularity > item.catalogPopularity);
  const noRuntime = normalizeExpandedTmdbMovie({ ...movie, runtime: null, overview: 'Original synopsis.' }, NOW);
  assert.equal(noRuntime.descriptionLanguage, 'unavailable');
  assert.equal(noRuntime.originalDescription, 'Original synopsis.');
});

test('expanded movies require released feature metadata and reject excluded content', () => {
  const cases = {
    adult: { adult: true }, video: { video: true }, shortRuntime: { runtime: 44 },
    shortKeyword: { keywords: { keywords: [{ name: 'short film' }] } },
    shortGenre: { genres: [...movie.genres, { name: '動畫短片' }] },
    documentary: { genres: [...movie.genres, { id: 99 }] }, music: { genres: [...movie.genres, { id: 10402 }] },
    musical: { genres: [...movie.genres, { name: 'Musical' }] },
    upcoming: { status: 'Post Production' }, unknownStatus: { status: undefined },
    future: { release_date: '2027-05-01' }, fallbackDate: { release_date: '', first_air_date: '2025-04-09' }, invalidDate: { release_date: '2025-02-30' },
    unsafePoster: { poster_path: '//example.test/poster.jpg' }, missingPoster: { poster_path: null },
    unverifiedCountry: { production_countries: [{ iso_3166_1: 'ZZ' }, { name: 'United States' }] },
    missingGenres: { genres: [] }, invalidGenre: { genres: [{ id: 999999, name: 'Unknown type' }] }, missingTitle: { title: '', original_title: '' },
  };
  for (const [reason, changes] of Object.entries(cases)) assert.equal(normalizeExpandedTmdbMovie({ ...movie, ...changes }, NOW), null, reason);
  assert.equal(normalizeExpandedTmdbMovie(null, NOW), null);
});
