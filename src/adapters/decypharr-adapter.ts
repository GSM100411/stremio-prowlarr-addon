import axios, { AxiosInstance, AxiosError } from 'axios';
import {
  DecypharrConfig,
  DebridResult,
  ProwlarrSearchResult
} from '../types';

export interface DecypharrResolveRequest {
  magnet?: string;
  torrent?: string;
  infoHash?: string;
  fileIdx?: number;
  preferCached?: boolean;
}

export interface DecypharrResolveResponse {
  url: string;
  cached: boolean;
  infoHash?: string;
  fileIdx?: number;
  filename?: string;
  size?: number;
  debridService?: string;
  expiresAt?: string;
  error?: string;
}

export interface DecypharrStatusResponse {
  cached: boolean;
  progress?: number;
  status: 'cached' | 'downloading' | 'uploading' | 'processing' | 'error';
  debridService?: string;
  error?: string;
}

export interface DecypharrServicesResponse {
  services: Array<{
    name: string;
    type: string;
    enabled: boolean;
    cached?: boolean;
  }>;
}

export class DecypharrAdapter {
  private client: AxiosInstance;
  private config: DecypharrConfig;

  constructor(config: DecypharrConfig) {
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

    if (config.token) {
      this.client.defaults.headers['Authorization'] = `Bearer ${config.token}`;
    }
  }

  async testConnection(): Promise<{ success: boolean; message: string; services?: string[] }> {
    try {
      const response = await this.client.get('/api/v1/health');
      if (response.status === 200) {
        let services: string[] = [];
        try {
          const svcResponse = await this.client.get('/api/v1/services');
          if (svcResponse.status === 200 && svcResponse.data?.services) {
            services = svcResponse.data.services
              .filter((s: any) => s.enabled)
              .map((s: any) => s.name);
          }
        } catch {}
        return {
          success: true,
          message: 'Decypharr accessible',
          services
        };
      }
      return { success: false, message: `Health check: ${response.status}` };
    } catch (error) {
      return this.handleError(error, 'testConnection');
    }
  }

  async resolveMagnet(magnet: string, fileIdx?: number): Promise<DebridResult> {
    const request: DecypharrResolveRequest = {
      magnet,
      fileIdx,
      preferCached: this.config.preferCached
    };

    try {
      const response = await this.client.post<DecypharrResolveResponse>(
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
    const request: DecypharrResolveRequest = {
      torrent: torrentUrl,
      fileIdx,
      preferCached: this.config.preferCached
    };

    try {
      const response = await this.client.post<DecypharrResolveResponse>(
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
    const request: DecypharrResolveRequest = {
      infoHash,
      fileIdx,
      preferCached: this.config.preferCached
    };

    try {
      const response = await this.client.post<DecypharrResolveResponse>(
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

  async checkCache(infoHash: string): Promise<{ cached: boolean; debridService?: string }> {
    const hash = infoHash ? String(infoHash).trim().toLowerCase() : '';
    if (!/^[a-f0-9]{40}$/.test(hash)) return { cached: false };

    try {
      const response = await this.client.get<DecypharrStatusResponse>(`/api/v1/cache/${hash}`);

      if (response.status === 200 && response.data) {
        return {
          cached: response.data.cached === true,
          debridService: response.data.debridService
        };
      }

      if (response.status === 401 || response.status === 403) {
        console.warn('[debrid] Decypharr cache check unauthorized (401/403).');
      } else if (response.status !== 404) {
        console.warn(`[debrid] Decypharr cache check unexpected status ${response.status}.`);
      }
      return { cached: false };
    } catch (error) {
      console.warn(
        `[debrid] Decypharr cache check failed for ${hash.slice(0, 8)}:`,
        error instanceof Error ? error.message : error
      );
      return { cached: false };
    }
  }

  async getServices(): Promise<DecypharrServicesResponse['services']> {
    try {
      const response = await this.client.get<DecypharrServicesResponse>('/api/v1/services');
      if (response.status === 200) {
        return response.data.services || [];
      }
    } catch {}
    return [];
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

  private mapResponse(data: DecypharrResolveResponse): DebridResult {
    return {
      streamUrl: data.url,
      cached: data.cached === true,
      debridService: data.debridService || 'decypharr',
      infoHash: data.infoHash,
      fileIdx: data.fileIdx,
      filename: data.filename,
      size: data.size
    };
  }

  private handleError(error: unknown, operation: string): { success: boolean; message: string } {
    if (axios.isAxiosError(error)) {
      if (error.code === 'ENOTFOUND') {
        return { success: false, message: 'DNS introuvable - vérifiez l\'URL Decypharr' };
      }
      if (error.code === 'ECONNREFUSED') {
        return { success: false, message: 'Connexion refusée - Decypharr inaccessible' };
      }
      if (error.response?.status === 401 || error.response?.status === 403) {
        return { success: false, message: 'Authentification Decypharr échouée' };
      }
      if (error.response?.status === 404) {
        return { success: false, message: 'Endpoint Decypharr non trouvé' };
      }
      const msg = error.response?.data?.error || error.message;
      return { success: false, message: `Decypharr ${operation}: ${msg}` };
    }
    return { success: false, message: `Erreur ${operation}: ${error}` };
  }

  private enhanceError(error: unknown, operation: string): Error {
    if (axios.isAxiosError(error)) {
      const msg = error.response?.data?.error || error.message;
      return new Error(`Decypharr ${operation} failed: ${msg}`);
    }
    return error instanceof Error ? error : new Error(`Decypharr ${operation} failed: ${error}`);
  }

  updateConfig(config: DecypharrConfig): void {
    this.config = config;
    this.client.defaults.baseURL = config.url.replace(/\/$/, '');
    if (config.token) {
      this.client.defaults.headers['Authorization'] = `Bearer ${config.token}`;
    } else {
      delete this.client.defaults.headers['Authorization'];
    }
  }
}