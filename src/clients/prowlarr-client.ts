import axios, { AxiosInstance, AxiosError, AxiosRequestConfig } from 'axios';
import {
  ProwlarrConfig,
  ProwlarrIndexer,
  ProwlarrSearchResult,
  ProwlarrSearchParams,
  IndexerError
} from '../types';

export class ProwlarrClient {
  private client: AxiosInstance;
  private config: ProwlarrConfig;
  private static nameCache = new Map<string, { map: Map<number, string>; expires: number }>();
  private static NAME_CACHE_TTL_MS = 10 * 60 * 1000;

  constructor(config: ProwlarrConfig) {
    this.config = config;
    this.client = axios.create({
      baseURL: config.url.replace(/\/$/, ''),
      headers: {
        'X-Api-Key': config.apiKey,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      timeout: 30000,
      validateStatus: (status) => status < 500
    });
  }

  async testConnection(): Promise<{ success: boolean; message: string; version?: string }> {
    try {
      const response = await this.client.get('/api/v1/health');
      if (response.status === 200) {
        return {
          success: true,
          message: 'Connexion réussie',
          version: response.data?.version || 'unknown'
        };
      }
      return {
        success: false,
        message: `Health check failed: ${response.status} ${response.statusText}`
      };
    } catch (error) {
      return this.handleConnectionError(error);
    }
  }

  async getIndexers(): Promise<ProwlarrIndexer[]> {
    try {
      const response = await this.client.get('/api/v1/indexer');
      if (response.status === 200 && Array.isArray(response.data)) {
        return response.data.map((idx: any) => this.mapIndexer(idx));
      }
      throw new Error(`Unexpected response: ${response.status}`);
    } catch (error) {
      throw this.enhanceError(error, 'getIndexers');
    }
  }

  /**
   * Returns an indexerId -> name map, cached in memory for 10 minutes. On a
   * fetch failure the last known map (if any) is returned so stream results
   * still display real indexer names.
   */
  async getIndexerNameMap(): Promise<Map<number, string>> {
    const cacheKey = `${this.config.url}|${this.config.apiKey}`;
    const cached = ProwlarrClient.nameCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) {
      return cached.map;
    }

    try {
      const indexers = await this.getIndexers();
      const map = new Map<number, string>();
      for (const idx of indexers) {
        if (idx && typeof idx.id === 'number' && idx.name) {
          map.set(idx.id, idx.name);
        }
      }
      if (map.size > 0) {
        ProwlarrClient.nameCache.set(cacheKey, {
          map,
          expires: Date.now() + ProwlarrClient.NAME_CACHE_TTL_MS
        });
      }
      return map;
    } catch (error) {
      console.warn(
        '[prowlarr] Unable to fetch indexer names, using cached values if available:',
        error instanceof Error ? error.message : error
      );
      return cached?.map ?? new Map();
    }
  }

  /**
   * Builds Prowlarr search query params.
   *
   * We send a plain text `query` whenever we know the title: it is supported
   * by virtually every torrent indexer and returns far more results than
   * id-based search. An id is only used when there is no title to search for.
   * We intentionally omit `type` so Prowlarr uses a generic search instead of
   * rejecting indexers that don't implement a specific search type (HTTP 400).
   */
  private buildSearchParams(params: ProwlarrSearchParams, indexerId?: number): URLSearchParams {
    const sp = new URLSearchParams();

    if (params.query) {
      sp.append('query', params.query);
    } else if (params.imdbId) {
      sp.append('imdbId', params.imdbId);
    } else if (params.tvdbId) {
      sp.append('tvdbId', params.tvdbId.toString());
    } else if (params.tmdbId) {
      sp.append('tmdbId', params.tmdbId.toString());
    } else if (params.kitsuId) {
      sp.append('kitsuId', params.kitsuId.replace(/^kitsu:/i, ''));
    }

    // Season/episode only help id-based searches; with a text query we embed
    // SxxExx in the query itself (see index.ts).
    if (!params.query) {
      if (params.season) sp.append('season', params.season.toString());
      if (params.episode) sp.append('episode', params.episode.toString());
    }

    if (params.categories?.length) sp.append('categories', params.categories.join(','));
    if (indexerId !== undefined) sp.append('indexerIds', indexerId.toString());
    if (params.limit) sp.append('limit', params.limit.toString());
    if (params.offset) sp.append('offset', params.offset.toString());
    return sp;
  }

  async search(params: ProwlarrSearchParams, indexerIds?: number[]): Promise<ProwlarrSearchResult[]> {
    const searchParams = this.buildSearchParams(params);
    if (indexerIds?.length) searchParams.append('indexerIds', indexerIds.join(','));

    try {
      const response = await this.client.get(`/api/v1/search?${searchParams.toString()}`);
      if (response.status === 200 && Array.isArray(response.data)) {
        return response.data.map((r: any) => this.mapSearchResult(r));
      }
      throw new Error(`Search failed: ${response.status} ${response.statusText}`);
    } catch (error) {
      throw this.enhanceError(error, 'search');
    }
  }

  async searchByIndexer(params: ProwlarrSearchParams, indexerId: number, timeoutMs: number = 15000): Promise<{
    results: ProwlarrSearchResult[];
    error?: IndexerError;
  }> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const searchParams = this.buildSearchParams(params, indexerId);

      const response = await this.client.get(`/api/v1/search?${searchParams.toString()}`, {
        signal: controller.signal,
        timeout: timeoutMs
      });

      clearTimeout(timeoutId);

      if (response.status === 200 && Array.isArray(response.data)) {
        return {
          results: response.data.map((r: any) => this.mapSearchResult(r))
        };
      }

      const message =
        response.status === 400
          ? 'HTTP 400 — indexeur désactivé/invalide ou recherche refusée'
          : `Search returned ${response.status}`;
      return {
        results: [],
        error: this.createIndexerError(indexerId, 'unknown', message)
      };
    } catch (error: unknown) {
      clearTimeout(timeoutId);
      
      const axiosError = error as AxiosError;
      if (axios.isCancel(error) || axiosError.name === 'AbortError' || axiosError.code === 'ECONNABORTED') {
        return {
          results: [],
          error: this.createIndexerError(indexerId, 'timeout', `Timeout après ${timeoutMs}ms`)
        };
      }
      if (axiosError.response) {
        const status = axiosError.response.status;
        if (status === 403 || status === 401) {
          return {
            results: [],
            error: this.createIndexerError(indexerId, 'auth', 'Erreur d\'authentification / cookie expiré')
          };
        }
        if (status === 503 || status === 502) {
          return {
            results: [],
            error: this.createIndexerError(indexerId, 'cloudflare', 'Blocage Cloudflare ou service indisponible')
          };
        }
        if (status === 0 || status >= 500) {
          return {
            results: [],
            error: this.createIndexerError(indexerId, 'network', `Erreur réseau: ${status}`)
          };
        }
      }

      if (axiosError.code === 'ENOTFOUND' || axiosError.code === 'ECONNREFUSED') {
        return {
          results: [],
          error: this.createIndexerError(indexerId, 'network', 'Connexion refusée / DNS')
        };
      }

      return {
        results: [],
        error: this.createIndexerError(indexerId, 'unknown', axiosError.message || 'Erreur inconnue')
      };
    }
  }

  async searchAllIndexersParallel(
    params: ProwlarrSearchParams,
    indexerIds: number[],
    concurrency: number = 4,
    timeoutPerIndexer: number = 15000,
    onProgress?: (completed: number, total: number, indexerName: string) => void,
    totalBudgetMs: number = 9000
  ): Promise<{
    allResults: ProwlarrSearchResult[];
    errors: IndexerError[];
    stats: { completed: number; failed: number; totalResults: number };
    perIndexer: Array<{ id: number; name: string; count: number; error?: string }>;
  }> {
    const allResults: ProwlarrSearchResult[] = [];
    const errors: IndexerError[] = [];
    const perIndexer: Array<{ id: number; name: string; count: number; error?: string }> = [];
    const total = indexerIds.length;
    let completed = 0;

    // Reuse the cached indexer-name map so error labels and progress messages
    // show real names ("1337x") instead of "Indexer 12". This must never eat
    // the search budget: cap it and fall back to generic names.
    let nameMap = new Map<number, string>();
    try {
      nameMap = await Promise.race([
        this.getIndexerNameMap(),
        new Promise<Map<number, string>>(resolve => setTimeout(() => resolve(new Map()), 2000))
      ]);
    } catch {
      // fall back to generic names
    }

    // Start the search clock AFTER the name lookup so an indexer-list request
    // can never consume the whole search budget and yield 0 results.
    const deadline = Date.now() + totalBudgetMs;

    let cursor = 0;
    const worker = async () => {
      while (cursor < indexerIds.length) {
        const remaining = deadline - Date.now();
        // Stop starting new searches once the global budget is exhausted so
        // the HTTP response stays under Stremio's client timeout.
        if (remaining <= 500) break;

        const indexerId = indexerIds[cursor++];
        const indexerName = nameMap.get(indexerId) || `Indexer ${indexerId}`;

        const { results, error } = await this.searchByIndexer(
          params,
          indexerId,
          Math.min(timeoutPerIndexer, remaining)
        );

        if (error) {
          error.indexerName = indexerName;
          errors.push(error);
          perIndexer.push({ id: indexerId, name: indexerName, count: 0, error: error.message });
          console.warn(`[prowlarr] indexer "${indexerName}" (#${indexerId}) failed: ${error.message}`);
        } else {
          allResults.push(...results);
          perIndexer.push({ id: indexerId, name: indexerName, count: results.length });
          if (results.length === 0) {
            console.warn(`[prowlarr] indexer "${indexerName}" (#${indexerId}) returned 0 results`);
          }
        }

        completed++;
        onProgress?.(completed, total, indexerName);
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(Math.max(concurrency, 1), total || 1) }, () => worker())
    );

    const skipped = total - cursor;
    if (skipped > 0) {
      console.warn(
        `[prowlarr] time budget (${totalBudgetMs}ms) reached: ${cursor}/${total} indexers queried, ${skipped} skipped`
      );
    }

    return {
      allResults,
      errors,
      stats: {
        completed: completed - errors.length,
        failed: errors.length,
        totalResults: allResults.length
      },
      perIndexer
    };
  }

  private async getIndexerById(id: number): Promise<ProwlarrIndexer | null> {
    try {
      const response = await this.client.get(`/api/v1/indexer/${id}`);
      if (response.status === 200) {
        return this.mapIndexer(response.data);
      }
    } catch {}
    return null;
  }

  private mapIndexer(data: any): ProwlarrIndexer {
    return {
      id: data.id,
      name: data.name,
      protocol: data.protocol?.toLowerCase() === 'usenet' ? 'usenet' : 'torrent',
      enabled: data.enabled === true,
      tags: data.tags || [],
      categories: data.categories || [],
      status: this.mapStatus(data.status),
      errorMessage: data.errorMessage,
      lastTested: data.lastTested,
      implementation: data.implementation,
      implementationName: data.implementationName,
      supportsRss: data.supportsRss === true,
      supportsSearch: data.supportsSearch === true,
      priority: data.priority || 0
    };
  }

  private mapStatus(status?: string): ProwlarrIndexer['status'] {
    if (!status) return 'unknown';
    const s = status.toLowerCase();
    if (s === 'active' || s === 'ok') return 'active';
    if (s === 'warning') return 'warning';
    if (s === 'error' || s === 'failed') return 'error';
    return 'unknown';
  }

  private mapSearchResult(data: any): ProwlarrSearchResult {
    return {
      indexerId: data.indexerId,
      indexer: data.indexer,
      indexerFlags: data.indexerFlags,
      protocol: data.protocol?.toLowerCase() === 'usenet' ? 'usenet' : 'torrent',
      title: data.title,
      guid: data.guid,
      link: data.link,
      comments: data.comments,
      publishDate: data.publishDate,
      category: data.category || [],
      categoryDesc: data.categoryDesc,
      size: data.size || 0,
      files: data.files,
      grabUrl: data.grabUrl,
      magnetUrl: data.magnetUrl,
      seeders: data.seeders,
      leechers: data.leechers,
      downloadVolumeFactor: data.downloadVolumeFactor,
      uploadVolumeFactor: data.uploadVolumeFactor,
      infoHash: data.infoHash,
      age: data.age,
      ageHours: data.ageHours,
      ageMinutes: data.ageMinutes,
      ageSeconds: data.ageSeconds,
      languages: data.languages,
      quality: data.quality
    };
  }

  private handleConnectionError(error: unknown): { success: boolean; message: string } {
    if (axios.isAxiosError(error)) {
      if (error.code === 'ENOTFOUND') {
        return { success: false, message: 'DNS introuvable - vérifiez l\'URL Prowlarr' };
      }
      if (error.code === 'ECONNREFUSED') {
        return { success: false, message: 'Connexion refusée - Prowlarr inaccessible' };
      }
      if (error.response?.status === 401 || error.response?.status === 403) {
        return { success: false, message: 'Clé API invalide ou manquante' };
      }
      if (error.response?.status === 404) {
        return { success: false, message: 'Endpoint non trouvé - vérifiez l\'URL de base' };
      }
      return { success: false, message: `Erreur: ${error.message}` };
    }
    return { success: false, message: `Erreur inattendue: ${error}` };
  }

  private enhanceError(error: unknown, operation: string): Error {
    if (axios.isAxiosError(error)) {
      const msg = error.response?.data?.message || error.message;
      return new Error(`Prowlarr ${operation} failed: ${msg}`);
    }
    return error instanceof Error ? error : new Error(`Prowlarr ${operation} failed: ${error}`);
  }

  private createIndexerError(
    indexerId: number,
    errorType: IndexerError['errorType'],
    message: string
  ): IndexerError {
    return {
      indexerId,
      indexerName: `Indexer ${indexerId}`,
      errorType,
      message,
      timestamp: new Date().toISOString(),
      recoverable: errorType !== 'auth'
    };
  }

  updateConfig(config: ProwlarrConfig): void {
    this.config = config;
    this.client.defaults.baseURL = config.url.replace(/\/$/, '');
    this.client.defaults.headers['X-Api-Key'] = config.apiKey;
  }
}