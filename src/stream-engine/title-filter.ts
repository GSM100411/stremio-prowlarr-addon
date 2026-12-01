export interface WantedTitle {
  title: string;
  year?: number;
  type?: 'movie' | 'series';
  season?: number;
  episode?: number;
}

export interface MatchAnalysis {
  titleOk: boolean;
  yearOk: boolean;
  episodeOk: boolean;
  /** True when title, year and episode all agree (strict match). */
  strictOk: boolean;
  /** True when at least the title tokens agree (ignores year/episode). */
  fallbackOk: boolean;
  /** Diagnostic score: fraction of title tokens present + bonuses. */
  score: number;
  presentTokens: number;
  totalTokens: number;
}

const QUALITY_TOKENS = new Set([
  '2160p', '1080p', '1080i', '720p', '576p', '480p', '4k', 'uhd',
  'x264', 'x265', 'h264', 'h265', 'hevc', 'avc', 'av1', 'xvid', 'divx',
  'web', 'webrip', 'webdl', 'webdl', 'webrip', 'bluray', 'bluray', 'bdrip',
  'brrip', 'bdremux', 'remux', 'hdtv', 'pdtv', 'dvdrip', 'dvd', 'hdrip', 'cam',
  'aac', 'ac3', 'eac3', 'dts', 'dtshd', 'truehd', 'atmos', 'ddp', 'dd', 'flac',
  'hdr', 'hdr10', 'dv', 'dolby', 'vision', 'hlg', 'sdr',
  'proper', 'repack', 'extended', 'uncut', 'unrated', 'remastered', 'internal',
  'multi', 'french', 'truefrench', 'vff', 'vfq', 'vf', 'vostfr', 'vost', 'subbed',
  'dubbed', 'sub', 'subs', 'complete', 'integrale', 'season', 'saison',
  'series', 'movie', 'film', 'episode', 'collection', 'boxset', 'retail', 'limited',
  'imax', 'criterion', 'anniversary', 'edition'
]);

const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'and', 'or', 'in', 'on', 'to', 'for', 'with', 'at',
  'by', 'from', 'as', 'is', 'el', 'la', 'le', 'les', 'de', 'du', 'des', 'un',
  'une', 'et', 'aux', 'au', 'der', 'die', 'das', 'il', 'lo', 'los', 'las'
]);

export function normalizeTitle(input: string): string {
  return String(input || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function rawTokens(input: string): string[] {
  const normalized = normalizeTitle(input);
  return normalized.length ? normalized.split(/\s+/) : [];
}

function stem(token: string): string {
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) {
    return token.slice(0, -1);
  }
  return token;
}

function significantTokens(input: string): string[] {
  const tokens = rawTokens(input).filter(t => !QUALITY_TOKENS.has(t));
  const meaningful = tokens.filter(t => !STOPWORDS.has(t) && t.length >= 2);
  return meaningful.length > 0 ? meaningful : tokens;
}

function extractYears(input: string): number[] {
  const years: number[] = [];
  for (const token of rawTokens(input)) {
    if (/^(19|20)\d{2}$/.test(token)) {
      const year = parseInt(token, 10);
      if (year >= 1870 && year <= 2100) years.push(year);
    }
  }
  return years;
}

const JUNK_PATTERNS: RegExp[] = [
  /\bsample\b/,
  /\bspecial\s+features?\b/,
  /\bfeaturettes?\b/,
  /\bbehind\s+the\s+scenes\b/,
  /\bdeleted\s+scenes?\b/,
  /\bbloopers?\b/,
  /\binterviews?\b/,
  /\bteaser\b/,
  /\btrailer\b/,
  /\bextras?\b/,
  /\bmaking\s+of\b/,
  /\bsoundtrack\b/,
  /\bcommentary\b/
];

/**
 * Detects releases that are not the actual movie/episode (samples, extras,
 * trailers, special features, etc.) which pollute search results.
 */
export function isJunkTitle(resultTitle: string): boolean {
  const normalized = ` ${normalizeTitle(resultTitle)} `;
  return JUNK_PATTERNS.some(pattern => pattern.test(normalized));
}

function extractSeasonEpisode(input: string): { season: number; episode?: number } | null {
  const normalized = normalizeTitle(input);

  const se = normalized.match(/\bs(\d{1,2})\s*e(\d{1,3})\b/);
  if (se) {
    return { season: parseInt(se[1], 10), episode: parseInt(se[2], 10) };
  }

  const alt = normalized.match(/\b(\d{1,2})\s*x\s*(\d{1,3})\b/);
  if (alt) {
    return { season: parseInt(alt[1], 10), episode: parseInt(alt[2], 10) };
  }

  const seasonOnly = normalized.match(/\bs(\d{1,2})\b(?!\s*e)/);
  if (seasonOnly) {
    return { season: parseInt(seasonOnly[1], 10) };
  }

  const saison = normalized.match(/\bsaison\s*(\d{1,2})\b/);
  if (saison) {
    return { season: parseInt(saison[1], 10) };
  }

  return null;
}

export function analyzeTitleMatch(resultTitle: string, wanted: WantedTitle): MatchAnalysis {
  const wantedTokens = significantTokens(wanted.title);
  const resultStems = new Set(rawTokens(resultTitle).map(stem));

  let present = 0;
  for (const token of wantedTokens) {
    if (resultStems.has(stem(token))) present++;
  }

  const total = wantedTokens.length;
  const allowedMissing = total >= 3 ? 1 : 0;
  const titleOk = total > 0 && present >= total - allowedMissing;

  const wantedNumeric = new Set(wantedTokens.filter(t => /^\d+$/.test(t)));
  const years = extractYears(resultTitle);
  const relevantYears = years.filter(y => !wantedNumeric.has(String(y)));

  let yearOk = true;
  let yearBonus = 0;
  let yearClearlyWrong = false;
  // The year of a series is its start year, while individual episodes carry
  // their own air year, so year filtering only applies to movies.
  if (wanted.type !== 'series' && wanted.year && relevantYears.length > 0) {
    if (years.includes(wanted.year)) {
      yearBonus = 0.15;
    } else if (relevantYears.some(y => Math.abs(y - wanted.year!) <= 1)) {
      yearBonus = 0;
    } else {
      yearOk = false;
      yearClearlyWrong = true;
    }
  }

  let episodeOk = true;
  let episodeBonus = 0;
  if (wanted.type === 'series' && wanted.season !== undefined) {
    const se = extractSeasonEpisode(resultTitle);
    if (se) {
      if (se.season !== wanted.season) {
        episodeOk = false;
      } else if (
        se.episode !== undefined &&
        wanted.episode !== undefined &&
        se.episode !== wanted.episode
      ) {
        episodeOk = false;
      } else if (se.episode !== undefined && wanted.episode !== undefined) {
        episodeBonus = 0.2;
      } else {
        episodeBonus = 0.05;
      }
    }
  }

  const fraction = total > 0 ? present / total : 0;
  const score = titleOk ? fraction + yearBonus + episodeBonus : fraction;

  return {
    titleOk,
    yearOk,
    episodeOk,
    strictOk: titleOk && yearOk && episodeOk,
    fallbackOk: titleOk && !yearClearlyWrong,
    score,
    presentTokens: present,
    totalTokens: total
  };
}

export function titleMatchScore(resultTitle: string, wanted: WantedTitle): number {
  return analyzeTitleMatch(resultTitle, wanted).score;
}

export function filterByTitle<T extends { title: string }>(
  results: T[],
  wanted: WantedTitle,
  mode: 'strict' | 'fallback'
): T[] {
  return results.filter(r => {
    const analysis = analyzeTitleMatch(r.title, wanted);
    return mode === 'strict' ? analysis.strictOk : analysis.fallbackOk;
  });
}

/**
 * Selects results matching the requested title/year/episode.
 *
 * Pass 1 (strict) requires the title tokens AND the year (when known) AND the
 * season/episode (when it appears) to agree. If that yields nothing we fall
 * back to title-token matching only, so genuine releases are not hidden just
 * because an indexer omits or shifts the year. Titles belonging to a different
 * movie/show are always discarded because the title tokens must match.
 */
export function selectMatchingResults<T extends { title: string }>(
  results: T[],
  wanted: WantedTitle
): { matches: T[]; usedFallback: boolean } {
  const strict = filterByTitle(results, wanted, 'strict');
  if (strict.length > 0) {
    return { matches: strict, usedFallback: false };
  }

  const fallback = filterByTitle(results, wanted, 'fallback');
  return { matches: fallback, usedFallback: fallback.length > 0 };
}
