export interface ProwlarrConfig {
  url: string;
  apiKey: string;
}

export interface ProwlarrIndexer {
  id: number;
  name: string;
  protocol: 'torrent' | 'usenet';
  enabled: boolean;
  tags: number[];
  categories: number[];
  status?: 'active' | 'warning' | 'error' | 'unknown';
  errorMessage?: string;
  lastTested?: string;
  implementation: string;
  implementationName: string;
  supportsRss: boolean;
  supportsSearch: boolean;
  priority: number;
}

export interface ProwlarrSearchResult {
  indexerId: number;
  indexer: string;
  indexerFlags: string;
  protocol: 'torrent' | 'usenet';
  title: string;
  guid: string;
  link: string;
  comments?: string;
  publishDate: string;
  category: string[];
  categoryDesc?: string[];
  size: number;
  files?: number;
  grabUrl?: string;
  magnetUrl?: string;
  seeders?: number;
  leechers?: number;
  downloadVolumeFactor?: number;
  uploadVolumeFactor?: number;
  infoHash?: string;
  age?: number;
  ageHours?: number;
  ageMinutes?: number;
  ageSeconds?: number;
  languages?: string[];
  quality?: string;
}

export interface ProwlarrSearchParams {
  query?: string;
  type?: 'movie' | 'series' | 'episode';
  imdbId?: string;
  tmdbId?: number;
  tvdbId?: number;
  tvMazeId?: number;
  kitsuId?: string;
  season?: number;
  episode?: number;
  categories?: number[];
  indexerIds?: number[];
  limit?: number;
  offset?: number;
}

export interface DebridConfig {
  type: 'streamthru' | 'decypharr' | 'direct' | 'both' | 'none';
  streamthru?: StreamThruConfig;
  decypharr?: DecypharrConfig;
  direct?: DirectDebridConfig;
}

export interface StreamThruConfig {
  url: string;
  apiKey?: string;
  debridService?: 'realdebrid' | 'alldebrid' | 'torbox' | 'premiumize' | 'offcloud' | 'putio' | 'easydebrid';
  debridApiKey?: string;
  timeout?: number;
}

export interface DecypharrConfig {
  url: string;
  token?: string;
  timeout?: number;
  preferCached?: boolean;
}

export interface DirectDebridConfig {
  service: 'realdebrid' | 'alldebrid' | 'premiumize' | 'torbox';
  apiKey: string;
  timeout?: number;
}

export interface AddonConfig {
  prowlarr: ProwlarrConfig;
  selectedIndexerIds: number[];
  debrid: DebridConfig;
  sorting: SortConfig;
  filtering: FilterConfig;
  display?: DisplayConfig;
}

export type SortField =
  | 'cached'
  | 'seeders'
  | 'quality'
  | 'size'
  | 'indexer'
  | 'score'
  | 'title';

export interface SortConfig {
  field: SortField;
  order: 'asc' | 'desc';
  /** Always surface debrid-cached streams before the rest. */
  cacheFirst?: boolean;
}

export interface FilterConfig {
  hideNoSeeders: boolean;
  hideUnresolved: boolean;
  minSeeders?: number;
  maxSizeGB?: number;
  languages?: string[];
}

export interface DisplayConfig {
  /** Show resolution (4K/1080p/...) in the name. */
  showResolution?: boolean;
  /** Show source (BluRay/WEB/...). */
  showSource?: boolean;
  /** Show codec (HEVC/H.264/...). */
  showCodec?: boolean;
  /** Show file size. */
  showSize?: boolean;
  /** Show seeder count. */
  showSeeders?: boolean;
  /** Show the indexer name. */
  showIndexer?: boolean;
  /** Show the cleaned torrent title on the second line. */
  showCleanTitle?: boolean;
  /** Single compact line for the name instead of the detailed breakdown. */
  compact?: boolean;
}

export interface StreamResult {
  streams: StremioStream[];
  statusStreams: StatusStream[];
  errors: IndexerError[];
  stats: SearchStats;
}

export interface StremioStream {
  name: string;
  title: string;
  url?: string;
  infoHash?: string;
  fileIdx?: number;
  sources?: string[];
  behaviorHints?: {
    bingeGroup?: string;
    notWebReady?: boolean;
    filename?: string;
    videoSize?: number;
  };
  subtitles?: Subtitle[];
}

export interface StatusStream {
  name: string;
  description: string;
  type: 'progress' | 'complete' | 'error' | 'info';
  indexerId?: number;
  indexerName?: string;
}

export interface IndexerError {
  indexerId: number;
  indexerName: string;
  errorType: 'timeout' | 'cloudflare' | 'auth' | 'network' | 'parse' | 'unknown';
  message: string;
  timestamp: string;
  recoverable: boolean;
}

export interface SearchStats {
  totalIndexers: number;
  completedIndexers: number;
  failedIndexers: number;
  totalResults: number;
  debridResolved: number;
  startTime: number;
  endTime?: number;
}

export interface Subtitle {
  id: string;
  url: string;
  lang: string;
  encoding?: string;
}

export interface ManifestConfig {
  id: string;
  name: string;
  version: string;
  description: string;
  resources: string[];
  types: string[];
  catalogs: any[];
  idPrefixes: string[];
  behaviorHints: {
    configurable: boolean;
    configurationRequired: boolean;
  };
}

export interface EncodedConfig {
  config: AddonConfig;
  encoded: string;
}

export interface QualityInfo {
  resolution: string;
  source: string;
  codec: string;
  hdr: boolean;
  score: number;
}

export type DebridWrapperType = 'streamthru' | 'decypharr' | 'direct' | 'both' | 'none';

export interface DebridResult {
  streamUrl: string;
  cached: boolean;
  debridService: string;
  infoHash?: string;
  fileIdx?: number;
  filename?: string;
  size?: number;
}