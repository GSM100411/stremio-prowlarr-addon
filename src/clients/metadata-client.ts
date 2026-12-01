import axios from 'axios';

export interface ResolvedMeta {
  title: string;
  year?: number;
  type: 'movie' | 'series';
  source: 'cinemeta' | 'imdbapi' | 'kitsu';
}

const CINEMETA_BASE = 'https://v3-cinemeta.strem.io';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const cache = new Map<string, { value: ResolvedMeta | null; expires: number }>();

function parseYear(input?: string | number): number | undefined {
  if (input === undefined || input === null) return undefined;
  const match = String(input).match(/(19|20)\d{2}/);
  if (!match) return undefined;
  const year = parseInt(match[0], 10);
  return year >= 1870 && year <= 2100 ? year : undefined;
}

async function fromCinemeta(id: string, type: 'movie' | 'series'): Promise<ResolvedMeta | null> {
  const mediaType = type === 'series' ? 'series' : 'movie';
  const url = `${CINEMETA_BASE}/meta/${mediaType}/${encodeURIComponent(id)}.json`;
  const response = await axios.get(url, {
    timeout: 4500,
    headers: { Accept: 'application/json' },
    maxRedirects: 5
  });
  const meta = response.data?.meta;
  const title = typeof meta?.name === 'string' ? meta.name.trim() : '';
  if (!title) return null;
  return { title, year: parseYear(meta.year ?? meta.releaseInfo), type, source: 'cinemeta' };
}

async function fromImdbApi(id: string, type: 'movie' | 'series'): Promise<ResolvedMeta | null> {
  const url = `https://api.imdbapi.dev/titles/${encodeURIComponent(id)}`;
  const response = await axios.get(url, {
    timeout: 4500,
    headers: { Accept: 'application/json' }
  });
  const data = response.data;
  const title = typeof data?.title === 'string'
    ? data.title.trim()
    : typeof data?.primaryTitle === 'string'
      ? data.primaryTitle.trim()
      : '';
  if (!title) return null;
  return {
    title,
    year: parseYear(data.startYear ?? data.year),
    type,
    source: 'imdbapi'
  };
}

async function fromKitsu(id: string): Promise<ResolvedMeta | null> {
  const numeric = id.replace(/^kitsu:/i, '');
  if (!/^\d+$/.test(numeric)) return null;
  const url = `https://kitsu.io/api/edge/anime/${numeric}`;
  const response = await axios.get(url, {
    timeout: 4500,
    headers: { Accept: 'application/vnd.api+json' }
  });
  const attrs = response.data?.data?.attributes;
  if (!attrs) return null;
  const title = String(
    attrs.titles?.en || attrs.canonicalTitle || attrs.titles?.en_jp || attrs.slug || ''
  ).trim();
  if (!title) return null;
  return {
    title,
    year: parseYear(attrs.startDate),
    type: 'series',
    source: 'kitsu'
  };
}

export async function resolveMetadata(
  id: string,
  type: 'movie' | 'series'
): Promise<ResolvedMeta | null> {
  const key = `${type}:${id}`;
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) {
    return cached.value;
  }

  let result: ResolvedMeta | null = null;
  const attempts: Array<() => Promise<ResolvedMeta | null>> = [];

  if (/^kitsu:/i.test(id)) {
    attempts.push(() => fromKitsu(id));
  } else {
    attempts.push(() => fromCinemeta(id, type));
    attempts.push(() => fromImdbApi(id, type));
  }

  // Query all sources in parallel and keep the first successful one. This is
  // faster (no 4.5s + 4.5s worst case) and more resilient on Render where one
  // provider may be slow or unreachable.
  if (attempts.length > 0) {
    result = await new Promise<ResolvedMeta | null>(resolve => {
      let pending = attempts.length;
      let settled = false;
      const finish = (value: ResolvedMeta | null) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      for (const attempt of attempts) {
        attempt()
          .then(resolved => {
            if (resolved) finish(resolved);
            else if (--pending === 0) finish(null);
          })
          .catch(error => {
            console.warn(
              `[metadata] source failed for ${type}:${id}:`,
              error instanceof Error ? error.message : error
            );
            if (--pending === 0) finish(null);
          });
      }
    });
  }

  if (!result) {
    console.warn(`[metadata] no metadata found for ${type}:${id}`);
  }

  // Cache successful lookups for 6h, but only cache failures briefly so a
  // transient network error on Render doesn't disable title resolution for
  // hours (which would silently skip strict filtering).
  const ttl = result ? CACHE_TTL_MS : 5 * 60 * 1000;
  cache.set(key, { value: result, expires: Date.now() + ttl });
  return result;
}
