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
  return `${baseUrl}/manifest.json/${encoded}`;
}

export function generateConfigureUrl(baseUrl: string): string {
  return `${baseUrl}/configure`;
}

export function generateStremioInstallUrl(manifestUrl: string): string {
  return `stremio://${encodeURIComponent(manifestUrl)}`;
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
      field: 'seeders',
      order: 'desc'
    },
    filtering: {
      hideNoSeeders: false,
      hideUnresolved: false
    }
  };
}