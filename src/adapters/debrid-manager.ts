import { StreamThruAdapter } from './streamthru-adapter';
import { DecypharrAdapter } from './decypharr-adapter';
import { DirectDebridAdapter } from './direct-debrid-adapter';
import {
  DebridConfig,
  StreamThruConfig,
  DecypharrConfig,
  DebridResult,
  ProwlarrSearchResult,
  DebridWrapperType
} from '../types';

export class DebridManager {
  private streamthru?: StreamThruAdapter;
  private decypharr?: DecypharrAdapter;
  private direct?: DirectDebridAdapter;
  private config: DebridConfig;
  private currentWrapper: DebridWrapperType = 'none';

  constructor(config: DebridConfig) {
    this.config = config;
    this.initializeAdapters();
  }

  private initializeAdapters(): void {
    if (this.config.streamthru) {
      this.streamthru = new StreamThruAdapter(this.config.streamthru);
    }
    if (this.config.decypharr) {
      this.decypharr = new DecypharrAdapter(this.config.decypharr);
    }
    if (this.config.direct && this.config.direct.apiKey) {
      this.direct = new DirectDebridAdapter(this.config.direct);
    }
    this.currentWrapper = this.config.type as DebridWrapperType;
  }

  async testAllConnections(): Promise<{
    streamthru?: { success: boolean; message: string };
    decypharr?: { success: boolean; message: string };
    direct?: { success: boolean; message: string };
  }> {
    const results: any = {};
    
    if (this.streamthru) {
      results.streamthru = await this.streamthru.testConnection();
    }
    if (this.decypharr) {
      results.decypharr = await this.decypharr.testConnection();
    }
    if (this.direct) {
      results.direct = await this.direct.testConnection();
    }
    
    return results;
  }

  async resolve(result: ProwlarrSearchResult): Promise<DebridResult | null> {
    const errors: string[] = [];

    if (this.currentWrapper === 'streamthru' && this.streamthru) {
      try {
        return await this.streamthru.resolveFromProwlarr(result);
      } catch (error) {
        errors.push(`StreamThru: ${error instanceof Error ? error.message : error}`);
      }
    }

    if (this.currentWrapper === 'decypharr' && this.decypharr) {
      try {
        return await this.decypharr.resolveFromProwlarr(result);
      } catch (error) {
        errors.push(`Decypharr: ${error instanceof Error ? error.message : error}`);
      }
    }

    if (this.currentWrapper === 'direct' && this.direct) {
      try {
        return await this.direct.resolveFromProwlarr(result);
      } catch (error) {
        errors.push(`Direct: ${error instanceof Error ? error.message : error}`);
      }
    }

    if (this.currentWrapper === 'both') {
      if (this.streamthru) {
        try {
          return await this.streamthru.resolveFromProwlarr(result);
        } catch (error) {
          errors.push(`StreamThru: ${error instanceof Error ? error.message : error}`);
        }
      }
      if (this.decypharr) {
        try {
          return await this.decypharr.resolveFromProwlarr(result);
        } catch (error) {
          errors.push(`Decypharr: ${error instanceof Error ? error.message : error}`);
        }
      }
      if (this.direct) {
        try {
          return await this.direct.resolveFromProwlarr(result);
        } catch (error) {
          errors.push(`Direct: ${error instanceof Error ? error.message : error}`);
        }
      }
    }

    if (errors.length > 0) {
      console.warn(`Debrid resolution failed for ${result.title}:`, errors.join('; '));
    }

    return null;
  }

  /**
   * Batch cache availability check. Only the direct (Real-Debrid/AllDebrid/
   * TorBox/Premiumize) wrapper exposes a true batch endpoint; StreamThru and
   * Decypharr are checked per-hash in parallel.
   */
  async checkCacheBatch(hashes: string[]): Promise<Map<string, boolean>> {
    if (this.direct && (this.currentWrapper === 'direct' || this.currentWrapper === 'both')) {
      return this.direct.checkCacheBatch(hashes);
    }

    const map = new Map<string, boolean>();
    const unique = Array.from(
      new Set(
        hashes
          .map(h => (h ? String(h).trim().toLowerCase() : ''))
          .filter(h => /^[a-f0-9]{40}$/.test(h))
      )
    );
    const limit = unique.slice(0, 60);

    const run = async (hash: string) => {
      try {
        const res = await this.checkCache(hash);
        if (res?.cached) map.set(hash, true);
      } catch (error) {
        console.warn(
          `[debrid] Cache check failed for ${hash.slice(0, 8)}:`,
          error instanceof Error ? error.message : error
        );
      }
    };

    let cursor = 0;
    const workers = Array.from({ length: Math.min(6, limit.length) }, async () => {
      while (cursor < limit.length) {
        const hash = limit[cursor++];
        await run(hash);
      }
    });
    await Promise.all(workers);

    return map;
  }

  /** True when Real-Debrid's batch availability endpoint is known disabled. */
  isInstantCacheDisabled(): boolean {
    return DirectDebridAdapter.isInstantCacheDisabled();
  }

  isDirectMode(): boolean {
    return (this.currentWrapper === 'direct' || this.currentWrapper === 'both') && !!this.direct;
  }

  async checkCache(infoHash: string): Promise<{ cached: boolean; debridService?: string }> {
    if (this.currentWrapper === 'streamthru' && this.streamthru) {
      return this.streamthru.checkCache(infoHash);
    }
    if (this.currentWrapper === 'decypharr' && this.decypharr) {
      return this.decypharr.checkCache(infoHash);
    }
    if (this.currentWrapper === 'both') {
      const results = await Promise.allSettled([
        this.streamthru?.checkCache(infoHash),
        this.decypharr?.checkCache(infoHash)
      ]);
      
      for (const result of results) {
        if (result.status === 'fulfilled' && result.value?.cached) {
          return result.value;
        }
      }
    }
    return { cached: false };
  }

  setWrapper(type: DebridWrapperType): void {
    this.currentWrapper = type;
    this.config.type = type;
  }

  getCurrentWrapper(): DebridWrapperType {
    return this.currentWrapper;
  }

  updateConfig(config: DebridConfig): void {
    this.config = config;
    this.currentWrapper = config.type as DebridWrapperType;
    
    if (config.streamthru && this.streamthru) {
      this.streamthru.updateConfig(config.streamthru);
    } else if (config.streamthru && !this.streamthru) {
      this.streamthru = new StreamThruAdapter(config.streamthru);
    }
    
    if (config.decypharr && this.decypharr) {
      this.decypharr.updateConfig(config.decypharr);
    } else if (config.decypharr && !this.decypharr) {
      this.decypharr = new DecypharrAdapter(config.decypharr);
    }

    if (config.direct && config.direct.apiKey) {
      this.direct = new DirectDebridAdapter(config.direct);
    } else {
      this.direct = undefined;
    }
  }

  getConfig(): DebridConfig {
    return { ...this.config };
  }

  isConfigured(): boolean {
    return this.currentWrapper !== 'none' && 
      ((this.currentWrapper === 'streamthru' && !!this.streamthru) ||
       (this.currentWrapper === 'decypharr' && !!this.decypharr) ||
       (this.currentWrapper === 'direct' && !!this.direct) ||
       (this.currentWrapper === 'both' && (!!this.streamthru || !!this.decypharr || !!this.direct)));
  }
}