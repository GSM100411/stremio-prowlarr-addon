import axios, { AxiosInstance, AxiosError } from 'axios';
import {
  StreamThruConfig,
  DebridResult,
  ProwlarrSearchResult
} from '../types';

export interface StreamThruResolveRequest {
  magnet?: string;
  torrent?: string;
  infoHash?: string;
  fileIdx?: number;
  debridService?: string;
  debridApiKey?: string;
}

export interface StreamThruResolveResponse {
  url: string;
  cached: boolean;
  debridService: string;
  infoHash?: string;
  fileIdx?: number;
  filename?: string;
  size?: number;
  expiresAt?: string;
  error?: string;
}

export interface StreamThruStatusResponse {
  cached: boolean;
  progress?: number;
  status: 'cached' | 'downloading' | 'uploading' | 'processing' | 'error';
  debridService: string;
  error?: string;
}

export class StreamThruAdapter {
  private client: AxiosInstance;
  private config: StreamThruConfig;

  constructor(config: StreamThruConfig) {
    this.config = config;
    this.client = axios.create({
      baseURL: config.url.replace(/\/$/, ''),
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      timeout: config.timeout || 30000,
      validateStatus: (status) => status < 500
    });

    if (config.apiKey) {
      this.client.defaults.headers['Authorization'] = `Bearer ${config.apiKey}`;
    }
  }

  async testConnection(): Promise<{ success: boolean; message: string; version?: string }> {
    try {
      const response = await this.client.get('/api/v1/health');
      if (response.status === 200) {
        return {
          success: true,
          message: 'StreamThru accessible',
          version: response.data?.version
        };
      }
      return { success: false, message: `Health check: ${response.status}` };
    } catch (error) {
      return this.handleError(error, 'testConnection');
    }
  }

  async resolveMagnet(magnet: string, fileIdx?: number): Promise<DebridResult> {
    const request: StreamThruResolveRequest = {
      magnet,
      fileIdx,
      debridService: this.config.debridService,
      debridApiKey: this.config.debridApiKey
    };

    try {
      const response = await this.client.post<StreamThruResolveResponse>(
        '/api/v1/resolve/magnet',
        request
      );

      if (response.status === 200 && response.data?.url) {
        return this.mapResponse(response.data);
      }

      throw new Error(response.data?.error || `Resolve failed: ${response.status}`);
    } catch (error) {
      throw this.enhanceError(error, 'resolveMagnet');
    }
  }

  async resolveTorrent(torrentUrl: string, fileIdx?: number): Promise<DebridResult> {
    const request: StreamThruResolveRequest = {
      torrent: torrentUrl,
      fileIdx,
      debridService: this.config.debridService,
      debridApiKey: this.config.debridApiKey
    };

    try {
      const response = await this.client.post<StreamThruResolveResponse>(
        '/api/v1/resolve/torrent',
        request
      );

      if (response.status === 200 && response.data?.url) {
        return this.mapResponse(response.data);
      }

      throw new Error(response.data?.error || `Resolve failed: ${response.status}`);
    } catch (error) {
      throw this.enhanceError(error, 'resolveTorrent');
    }
  }

  async resolveInfoHash(infoHash: string, fileIdx?: number): Promise<DebridResult> {
    const request: StreamThruResolveRequest = {
      infoHash,
      fileIdx,
      debridService: this.config.debridService,
      debridApiKey: this.config.debridApiKey
    };

    try {
      const response = await this.client.post<StreamThruResolveResponse>(
        '/api/v1/resolve/infohash',
        request
      );

      if (response.status === 200 && response.data?.url) {
        return this.mapResponse(response.data);
      }

      throw new Error(response.data?.error || `Resolve failed: ${response.status}`);
    } catch (error) {
      throw this.enhanceError(error, 'resolveInfoHash');
    }
  }

  async checkCache(infoHash: string): Promise<{ cached: boolean; debridService: string }> {
    const fallback = { cached: false, debridService: this.config.debridService || 'unknown' };
    const hash = infoHash ? String(infoHash).trim().toLowerCase() : '';
    if (!/^[a-f0-9]{40}$/.test(hash)) return fallback;

    try {
      const response = await this.client.get<StreamThruStatusResponse>(`/api/v1/cache/${hash}`);

      if (response.status === 200 && response.data) {
        return {
          cached: response.data.cached === true,
          debridService: response.data.debridService || this.config.debridService || 'unknown'
        };
      }

      if (response.status === 401 || response.status === 403) {
        console.warn('[debrid] StreamThru cache check unauthorized (401/403).');
      } else if (response.status !== 404) {
        console.warn(`[debrid] StreamThru cache check unexpected status ${response.status}.`);
      }
      return fallback;
    } catch (error) {
      console.warn(
        `[debrid] StreamThru cache check failed for ${hash.slice(0, 8)}:`,
        error instanceof Error ? error.message : error
      );
      return fallback;
    }
  }

  async resolveFromProwlarr(result: ProwlarrSearchResult): Promise<DebridResult | null> {
    if (result.magnetUrl) {
      return this.resolveMagnet(result.magnetUrl);
    }
    if (result.grabUrl) {
      return this.resolveTorrent(result.grabUrl);
    }
    if (result.infoHash) {
      return this.resolveInfoHash(result.infoHash);
    }
    return null;
  }

  private mapResponse(data: StreamThruResolveResponse): DebridResult {
    return {
      streamUrl: data.url,
      cached: data.cached === true,
      debridService: data.debridService || this.config.debridService || 'streamthru',
      infoHash: data.infoHash,
      fileIdx: data.fileIdx,
      filename: data.filename,
      size: data.size
    };
  }

  private handleError(error: unknown, operation: string): { success: boolean; message: string } {
    if (axios.isAxiosError(error)) {
      if (error.code === 'ENOTFOUND') {
        return { success: false, message: 'DNS introuvable - vérifiez l\'URL StreamThru' };
      }
      if (error.code === 'ECONNREFUSED') {
        return { success: false, message: 'Connexion refusée - StreamThru inaccessible' };
      }
      if (error.response?.status === 401 || error.response?.status === 403) {
        return { success: false, message: 'Authentification StreamThru échouée' };
      }
      if (error.response?.status === 404) {
        return { success: false, message: 'Endpoint StreamThru non trouvé' };
      }
      const msg = error.response?.data?.error || error.message;
      return { success: false, message: `StreamThru ${operation}: ${msg}` };
    }
    return { success: false, message: `Erreur ${operation}: ${error}` };
  }

  private enhanceError(error: unknown, operation: string): Error {
    if (axios.isAxiosError(error)) {
      const msg = error.response?.data?.error || error.message;
      return new Error(`StreamThru ${operation} failed: ${msg}`);
    }
    return error instanceof Error ? error : new Error(`StreamThru ${operation} failed: ${error}`);
  }

  updateConfig(config: StreamThruConfig): void {
    this.config = config;
    this.client.defaults.baseURL = config.url.replace(/\/$/, '');
    if (config.apiKey) {
      this.client.defaults.headers['Authorization'] = `Bearer ${config.apiKey}`;
    } else {
      delete this.client.defaults.headers['Authorization'];
    }
  }
}