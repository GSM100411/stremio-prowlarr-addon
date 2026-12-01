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

export function validateConfig(config: any): config is AddonConfig {
  return (
    config &&
    typeof config === 'object' &&
    config.prowlarr &&
    typeof config.prowlarr.url === 'string' &&
    typeof config.prowlarr.apiKey === 'string' &&
    Array.isArray(config.selectedIndexerIds) &&
    config.debrid &&
    typeof config.debrid.type === 'string' &&
    config.sorting &&
    typeof config.sorting.field === 'string' &&
    typeof config.sorting.order === 'string' &&
    config.filtering &&
    typeof config.filtering.hideNoSeeders === 'boolean' &&
    typeof config.filtering.hideUnresolved === 'boolean'
  );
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