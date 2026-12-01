import { AddonConfig, EncodedConfig } from '../types';
import { deflate, inflate } from 'zlib';
import { promisify } from 'util';

const deflateAsync = promisify(deflate);
const inflateAsync = promisify(inflate);

export async function encodeConfig(config: AddonConfig): Promise<string> {
  const json = JSON.stringify(config);
  const compressed = await deflateAsync(Buffer.from(json, 'utf8'), { level: 9 });
  return Buffer.from(compressed).toString('base64url');
}

export async function decodeConfig(encoded: string): Promise<AddonConfig | null> {
  try {
    const compressed = Buffer.from(encoded, 'base64url');
    const decompressed = await inflateAsync(compressed);
    const json = decompressed.toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export async function generateManifestUrl(baseUrl: string, config: AddonConfig): Promise<string> {
  const encoded = await encodeConfig(config);
  // Standard stremio-addon-sdk convention: config BEFORE manifest.json so Stremio
  // can derive the addon base URL (<baseUrl>/<encoded>) for stream requests.
  return `${baseUrl}/${encoded}/manifest.json`;
}

export function generateConfigureUrl(baseUrl: string): string {
  return `${baseUrl}/configure`;
}

export function generateStremioInstallUrl(manifestUrl: string): string {
  // Canonical Stremio deep link: stremio://<host><path> (protocol stripped).
  // This format is the most reliable across Stremio Desktop, Web and Android.
  return manifestUrl.replace(/^https?:\/\//i, 'stremio://');
}

const SORT_FIELDS = ['cached', 'seeders', 'quality', 'size', 'indexer', 'score', 'title'];
const DEBRID_TYPES = ['streamthru', 'decypharr', 'direct', 'both', 'none'];

/**
 * Minimal structural validation: only the fields we truly cannot infer are
 * required. Optional sections (sorting/filtering/display) are tolerated and
 * filled by {@link normalizeConfig}, so configs generated before new options
 * were added keep working.
 */
export function validateConfig(config: any): config is AddonConfig {
  return !!(
    config &&
    typeof config === 'object' &&
    config.prowlarr &&
    typeof config.prowlarr.url === 'string' &&
    typeof config.prowlarr.apiKey === 'string' &&
    Array.isArray(config.selectedIndexerIds) &&
    config.debrid &&
    typeof config.debrid === 'object'
  );
}

/**
 * Fills missing/optional fields with defaults and coerces malformed values so
 * decoding an old or partial config never makes the stream route fail.
 */
export function normalizeConfig(raw: any): AddonConfig {
  const def = getDefaultConfig();
  if (!raw || typeof raw !== 'object') return def;

  const sortingRaw = raw.sorting && typeof raw.sorting === 'object' ? raw.sorting : {};
  const filteringRaw = raw.filtering && typeof raw.filtering === 'object' ? raw.filtering : {};
  const displayRaw = raw.display && typeof raw.display === 'object' ? raw.display : {};
  const debridRaw = raw.debrid && typeof raw.debrid === 'object' ? raw.debrid : {};

  const selectedIndexerIds = Array.isArray(raw.selectedIndexerIds)
    ? raw.selectedIndexerIds
        .map((n: any) => Number(n))
        .filter((n: number) => Number.isFinite(n) && n > 0)
    : [];

  const field = SORT_FIELDS.includes(sortingRaw.field) ? sortingRaw.field : def.sorting.field;
  const order = sortingRaw.order === 'asc' ? 'asc' : 'desc';
  const type = DEBRID_TYPES.includes(debridRaw.type) ? debridRaw.type : 'none';

  return {
    prowlarr: {
      url: String(raw.prowlarr?.url ?? ''),
      apiKey: String(raw.prowlarr?.apiKey ?? '')
    },
    selectedIndexerIds,
    debrid: {
      ...def.debrid,
      ...debridRaw,
      type
    },
    sorting: {
      field,
      order,
      cacheFirst: sortingRaw.cacheFirst !== false
    },
    filtering: {
      hideNoSeeders: filteringRaw.hideNoSeeders === true,
      hideUnresolved: filteringRaw.hideUnresolved === true,
      minSeeders: Number(filteringRaw.minSeeders) || 0,
      maxSizeGB: Number(filteringRaw.maxSizeGB) || 0,
      languages: Array.isArray(filteringRaw.languages) ? filteringRaw.languages : undefined
    },
    display: {
      ...def.display,
      ...displayRaw
    }
  };
}

export function getDefaultConfig(): AddonConfig {
  return {
    prowlarr: {
      url: '',
      apiKey: ''
    },
    selectedIndexerIds: [],
    debrid: {
      type: 'none'
    },
    sorting: {
      field: 'score',
      order: 'desc',
      cacheFirst: true
    },
    filtering: {
      hideNoSeeders: false,
      hideUnresolved: false
    },
    display: {
      showResolution: true,
      showSource: true,
      showCodec: true,
      showSize: true,
      showSeeders: true,
      showIndexer: true,
      showCleanTitle: true,
      compact: false
    }
  };
}