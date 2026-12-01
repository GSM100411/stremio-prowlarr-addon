import axios, { AxiosInstance } from 'axios';
import {
  DirectDebridConfig,
  DebridResult,
  ProwlarrSearchResult
} from '../types';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const VIDEO_EXT = /\.(mkv|mp4|avi|mov|m4v|ts|webm|wmv|mpg|mpeg)$/i;
const HASH_RE = /^[a-f0-9]{40}$/;

/** Normalizes an info hash to lowercase 40-hex, or null if invalid. */
function normalizeHash(hash?: string | null): string | null {
  if (!hash) return null;
  const value = String(hash).trim().toLowerCase();
  return HASH_RE.test(value) ? value : null;
}

function hashFromMagnet(magnet?: string): string | null {
  if (!magnet) return null;
  const match = magnet.match(/urn:btih:([a-f0-9]{40})/i);
  return match ? match[1].toLowerCase() : null;
}

function buildMagnet(infoHash?: string, magnetUrl?: string): string | null {
  if (magnetUrl && magnetUrl.startsWith('magnet:')) return magnetUrl;
  const normalized = normalizeHash(infoHash);
  if (normalized) {
    return `magnet:?xt=urn:btih:${normalized}`;
  }
  return null;
}

export class DirectDebridAdapter {
  private config: DirectDebridConfig;

  /** Cross-request availability cache: hash -> cached flag + expiry. */
  private static hashCache = new Map<string, { cached: boolean; expires: number }>();
  /** Real-Debrid disabled /torrents/instantAvailability (error_code 37). */
  private static instantDisabled = false;
  private static loggedInstantDisabled = false;
  private static CACHED_TTL_MS = 6 * 60 * 60 * 1000;
  private static UNCACHED_TTL_MS = 60 * 60 * 1000;

  static isInstantCacheDisabled(): boolean {
    return DirectDebridAdapter.instantDisabled;
  }

  constructor(config: DirectDebridConfig) {
    this.config = config;
  }

  private get rdBase(): string {
    return process.env.RD_API_BASE || 'https://api.real-debrid.com/rest/1.0';
  }

  private client(baseURL: string, authHeader?: string, timeoutMs?: number): AxiosInstance {
    const headers: Record<string, string> = {
      Accept: 'application/json'
    };
    if (authHeader) headers['Authorization'] = authHeader;
    return axios.create({
      baseURL,
      headers,
      timeout: timeoutMs ?? (this.config.timeout || 20000),
      validateStatus: status => status < 500
    });
  }

  private get service(): DirectDebridConfig['service'] {
    return this.config.service;
  }

  async testConnection(): Promise<{ success: boolean; message: string }> {
    try {
      if (this.service === 'realdebrid') {
        const res = await this.client(this.rdBase, `Bearer ${this.config.apiKey}`).get('/user');
        if (res.status === 200 && res.data?.username) {
          return { success: true, message: `Real-Debrid: ${res.data.username} (${res.data.type || 'premium'})` };
        }
        return { success: false, message: `Real-Debrid: HTTP ${res.status}` };
      }
      if (this.service === 'alldebrid') {
        const res = await this.client('https://api.alldebrid.com/v4', `Bearer ${this.config.apiKey}`).get('/user');
        if (res.status === 200 && res.data?.status === 'success') {
          return { success: true, message: `AllDebrid: ${res.data.data?.user?.username || 'connecté'}` };
        }
        return { success: false, message: `AllDebrid: ${res.data?.error?.message || `HTTP ${res.status}`}` };
      }
      if (this.service === 'torbox') {
        const res = await this.client('https://api.torbox.app/v1/api', `Bearer ${this.config.apiKey}`).get('/user/me');
        if (res.status === 200 && res.data?.success !== false) {
          return { success: true, message: 'TorBox connecté' };
        }
        return { success: false, message: `TorBox: ${res.data?.detail || `HTTP ${res.status}`}` };
      }
      if (this.service === 'premiumize') {
        const res = await this.client('https://www.premiumize.me/api', `Bearer ${this.config.apiKey}`).get('/account/info');
        if (res.status === 200 && res.data?.status === 'success') {
          return { success: true, message: 'Premiumize connecté' };
        }
        return { success: false, message: `Premiumize: ${res.data?.message || `HTTP ${res.status}`}` };
      }
      return { success: false, message: `Service non supporté: ${this.service}` };
    } catch (error) {
      return {
        success: false,
        message: error instanceof Error ? error.message : String(error)
      };
    }
  }

  async checkCacheBatch(hashes: string[]): Promise<Map<string, boolean>> {
    const unique = Array.from(
      new Set(hashes.map(normalizeHash).filter((h): h is string => h !== null))
    );
    const map = new Map<string, boolean>();
    if (unique.length === 0) return map;

    try {
      if (this.service === 'realdebrid') {
        await this.checkCacheRealDebrid(unique, map);
      } else if (this.service === 'alldebrid') {
        await this.checkCacheAllDebrid(unique, map);
      } else if (this.service === 'torbox') {
        await this.checkCacheTorBox(unique, map);
      } else if (this.service === 'premiumize') {
        await this.checkCachePremiumize(unique, map);
      }
    } catch (error) {
      console.warn(
        `[debrid] Cache check ${this.service} failed:`,
        error instanceof Error ? error.message : error
      );
    }

    return map;
  }

  private chunk<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
    return chunks;
  }

  private async checkCacheRealDebrid(hashes: string[], map: Map<string, boolean>): Promise<void> {
    const now = Date.now();
    const unknown: string[] = [];
    for (const hash of hashes) {
      const known = DirectDebridAdapter.hashCache.get(hash);
      if (known && known.expires > now) {
        map.set(hash, known.cached);
      } else {
        unknown.push(hash);
      }
    }
    if (unknown.length === 0) return;

    // Real-Debrid permanently disabled /torrents/instantAvailability (403
    // error_code 37). Once detected, skip the dead endpoint and let the caller
    // fall back to active addMagnet probing.
    if (DirectDebridAdapter.instantDisabled) return;

    const client = this.client(
      this.rdBase,
      `Bearer ${this.config.apiKey}`,
      Math.min(this.config.timeout || 15000, 3000)
    );
    for (const group of this.chunk(unknown, 40)) {
      let res;
      try {
        res = await client.get(`/torrents/instantAvailability/${group.join('/')}`);
      } catch (error) {
        console.warn(
          '[debrid] RD instantAvailability request failed:',
          error instanceof Error ? error.message : error
        );
        continue;
      }

      if (res.status === 403 && (res.data?.error_code === 37 || res.data?.error === 'disabled_endpoint')) {
        DirectDebridAdapter.instantDisabled = true;
        if (!DirectDebridAdapter.loggedInstantDisabled) {
          console.warn(
            '[debrid] RD /torrents/instantAvailability is disabled (error_code 37); ' +
              'falling back to active addMagnet probing.'
          );
          DirectDebridAdapter.loggedInstantDisabled = true;
        }
        return;
      }
      if (res.status === 401) {
        console.warn('[debrid] RD cache check unauthorized (401): invalid or expired API key.');
        return;
      }
      if (res.status === 429) {
        console.warn('[debrid] RD cache check rate limited (429); backing off.');
        return;
      }
      if (res.status !== 200 || typeof res.data !== 'object' || !res.data) {
        console.warn(`[debrid] RD cache check unexpected status ${res.status}.`);
        continue;
      }

      for (const hash of group) {
        const entry = (res.data as Record<string, any>)[hash];
        const rd = entry?.rd;
        const cached = Array.isArray(rd) && rd.length > 0;
        map.set(hash, cached);
        DirectDebridAdapter.hashCache.set(hash, {
          cached,
          expires:
            Date.now() +
            (cached ? DirectDebridAdapter.CACHED_TTL_MS : DirectDebridAdapter.UNCACHED_TTL_MS)
        });
      }
    }
  }

  private async checkCacheAllDebrid(hashes: string[], map: Map<string, boolean>): Promise<void> {
    const client = this.client('https://api.alldebrid.com/v4', `Bearer ${this.config.apiKey}`);
    for (const group of this.chunk(hashes, 20)) {
      const body = new URLSearchParams();
      for (const hash of group) body.append('magnets[]', `magnet:?xt=urn:btih:${hash}`);
      const res = await client.post('/magnet/instant', body.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      });
      const magnets = res.data?.data?.magnets;
      if (Array.isArray(magnets)) {
        for (const entry of magnets) {
          const hash = String(entry.hash || '').toLowerCase();
          if (hash) map.set(hash, entry.instant === true);
        }
      }
    }
  }

  private async checkCacheTorBox(hashes: string[], map: Map<string, boolean>): Promise<void> {
    const client = this.client('https://api.torbox.app/v1/api', `Bearer ${this.config.apiKey}`);
    for (const group of this.chunk(hashes, 50)) {
      const res = await client.get('/torrents/checkcached', {
        params: { hash: group.join(','), format: 'list' }
      });
      const data = res.data?.data;
      if (Array.isArray(data)) {
        for (const entry of data) {
          const hash = String(entry.hash || entry?.hash || '').toLowerCase();
          if (hash) map.set(hash, true);
        }
      } else if (data && typeof data === 'object') {
        for (const hash of group) {
          map.set(hash, data[hash] !== undefined && data[hash] !== null);
        }
      }
    }
  }

  private async checkCachePremiumize(hashes: string[], map: Map<string, boolean>): Promise<void> {
    const client = this.client('https://www.premiumize.me/api', `Bearer ${this.config.apiKey}`);
    for (const group of this.chunk(hashes, 50)) {
      const res = await client.get('/cache/check', {
        params: { items: group }
      });
      const responses: boolean[] = res.data?.response || [];
      group.forEach((hash, index) => {
        if (typeof responses[index] === 'boolean') map.set(hash, responses[index]);
      });
    }
  }

  async resolveFromProwlarr(result: ProwlarrSearchResult): Promise<DebridResult | null> {
    const magnet = buildMagnet(result.infoHash, result.magnetUrl);
    if (!magnet) return null;

    switch (this.service) {
      case 'realdebrid':
        return this.resolveRealDebrid(magnet, result);
      case 'alldebrid':
        return this.resolveAllDebrid(magnet, result);
      case 'torbox':
        return this.resolveTorBox(magnet, result);
      case 'premiumize':
        return this.resolvePremiumize(magnet, result);
      default:
        return null;
    }
  }

  private async resolveRealDebrid(magnet: string, result: ProwlarrSearchResult): Promise<DebridResult | null> {
    const hash = normalizeHash(result.infoHash) || hashFromMagnet(magnet);

    // When the batch availability endpoint is dead, the cross-request cache is
    // the only cheap signal. Skip hashes already proven uncached, and let known
    // cached hashes resolve quickly.
    if (hash && DirectDebridAdapter.instantDisabled) {
      const known = DirectDebridAdapter.hashCache.get(hash);
      if (known && known.expires > Date.now() && !known.cached) {
        return null;
      }
    }

    const client = this.client(
      this.rdBase,
      `Bearer ${this.config.apiKey}`,
      Math.min(this.config.timeout || 15000, 8000)
    );
    const form = { 'Content-Type': 'application/x-www-form-urlencoded' } as const;

    let torrentId: string | undefined;
    let resolved = false;
    try {
      const addRes = await client.post('/torrents/addMagnet', new URLSearchParams({ magnet }).toString(), { headers: form });
      if (addRes.status === 429) {
        console.warn('[debrid] RD rate limited (429) on addMagnet; skipping this candidate.');
        return null;
      }
      if (addRes.status === 401) {
        console.warn('[debrid] RD unauthorized (401) on addMagnet: invalid or expired API key.');
        return null;
      }
      torrentId = addRes.data?.id;
      if (!torrentId) return null;

      const infoRes = await client.get(`/torrents/info/${torrentId}`);
      const files: any[] = Array.isArray(infoRes.data?.files) ? infoRes.data.files : [];
      const videoFiles = files.filter(f => VIDEO_EXT.test(String(f.path || '')));
      const target = (videoFiles.length ? videoFiles : files).sort((a, b) => (b.bytes || 0) - (a.bytes || 0))[0];
      const fileSelector = target?.id !== undefined ? String(target.id) : 'all';

      await client.post(`/torrents/selectFiles/${torrentId}`, new URLSearchParams({ files: fileSelector }).toString(), { headers: form });

      // Cached torrents become "downloaded" in ~1s. Keep the probe short so
      // uncached candidates fail fast and free the slot for the next one.
      const deadline = Date.now() + Math.min(this.config.timeout || 15000, 3000);
      let links: string[] = [];
      while (Date.now() < deadline) {
        const info = await client.get(`/torrents/info/${torrentId}`);
        const status = info.data?.status;
        if (status === 'downloaded' && Array.isArray(info.data?.links) && info.data.links.length > 0) {
          links = info.data.links;
          break;
        }
        if (['magnet_error', 'error', 'virus', 'dead', 'magnet_conversion'].includes(status)) {
          break;
        }
        await sleep(700);
      }

      if (links.length === 0) {
        if (hash) {
          DirectDebridAdapter.hashCache.set(hash, {
            cached: false,
            expires: Date.now() + DirectDebridAdapter.UNCACHED_TTL_MS
          });
        }
        return null;
      }

      const unrestrict = await client.post('/unrestrict/link', new URLSearchParams({ link: links[0] }).toString(), { headers: form });
      const download = unrestrict.data?.download;
      if (!download) return null;

      if (hash) {
        DirectDebridAdapter.hashCache.set(hash, {
          cached: true,
          expires: Date.now() + DirectDebridAdapter.CACHED_TTL_MS
        });
      }
      resolved = true;
      return {
        streamUrl: download,
        cached: true,
        debridService: 'realdebrid',
        infoHash: result.infoHash,
        filename: unrestrict.data?.filename || result.title,
        size: unrestrict.data?.filesize || result.size
      };
    } finally {
      if (torrentId && !resolved) {
        try {
          await client.delete(`/torrents/delete/${torrentId}`);
        } catch {
          // best effort cleanup of non-cached torrents
        }
      }
    }
  }

  private async resolveAllDebrid(magnet: string, result: ProwlarrSearchResult): Promise<DebridResult | null> {
    const client = this.client('https://api.alldebrid.com/v4', `Bearer ${this.config.apiKey}`);
    const form = { 'Content-Type': 'application/x-www-form-urlencoded' } as const;

    const uploadBody = new URLSearchParams();
    uploadBody.append('magnets[]', magnet);
    const upload = await client.post('/magnet/upload', uploadBody.toString(), { headers: form });
    const magnetInfo = upload.data?.data?.magnets?.[0];
    const id = magnetInfo?.id;
    if (id === undefined) return null;

    const deadline = Date.now() + (this.config.timeout || 15000);
    let links: string[] = [];
    while (Date.now() < deadline) {
      const status = await client.get('/magnet/status', { params: { id } });
      const info = status.data?.data?.magnets;
      if (info?.statusCode === 4 && Array.isArray(info?.links) && info.links.length > 0) {
        const sorted = [...info.links].sort((a: any, b: any) => (b.size || 0) - (a.size || 0));
        links = sorted.map((l: any) => l.link).filter(Boolean);
        break;
      }
      if (info?.statusCode && info.statusCode < 0) break;
      await sleep(1000);
    }

    if (links.length === 0) return null;

    const unlockBody = new URLSearchParams({ link: links[0] });
    const unlock = await client.post('/link/unlock', unlockBody.toString(), { headers: form });
    const url = unlock.data?.data?.link;
    if (!url) return null;

    return {
      streamUrl: url,
      cached: true,
      debridService: 'alldebrid',
      infoHash: result.infoHash,
      filename: result.title,
      size: result.size
    };
  }

  private async resolveTorBox(magnet: string, result: ProwlarrSearchResult): Promise<DebridResult | null> {
    const client = this.client('https://api.torbox.app/v1/api', `Bearer ${this.config.apiKey}`);
    const form = { 'Content-Type': 'application/x-www-form-urlencoded' } as const;

    const create = await client.post('/torrents/createtorrent', new URLSearchParams({ magnet }).toString(), { headers: form });
    const torrentId = create.data?.data?.torrent_id ?? create.data?.data?.torrentId;
    if (torrentId === undefined) return null;

    const deadline = Date.now() + (this.config.timeout || 15000);
    let fileId: number | undefined;
    while (Date.now() < deadline) {
      const list = await client.get('/torrents/mylist', { params: { id: torrentId, bypass_cache: 'true' } });
      const data = list.data?.data;
      const state = String(data?.download_state || data?.downloadState || '').toLowerCase();
      const files: any[] = Array.isArray(data?.files) ? data.files : [];
      if (files.length > 0 && (state === 'completed' || state === 'cached' || data?.download_finished === true)) {
        const videos = files.filter(f => VIDEO_EXT.test(String(f.name || f.short_name || '')));
        const target = (videos.length ? videos : files).sort((a, b) => (b.size || 0) - (a.size || 0))[0];
        fileId = target?.id;
        break;
      }
      if (['error', 'failed', 'missingfiles'].includes(state)) break;
      await sleep(1000);
    }

    if (fileId === undefined) return null;

    const dl = await client.get('/torrents/requestdl', {
      params: { token: this.config.apiKey, torrent_id: torrentId, file_id: fileId }
    });
    const url = dl.data?.data;
    if (typeof url !== 'string') return null;

    return {
      streamUrl: url,
      cached: true,
      debridService: 'torbox',
      infoHash: result.infoHash,
      filename: result.title,
      size: result.size
    };
  }

  private async resolvePremiumize(magnet: string, result: ProwlarrSearchResult): Promise<DebridResult | null> {
    const client = this.client('https://www.premiumize.me/api', `Bearer ${this.config.apiKey}`);
    const form = { 'Content-Type': 'application/x-www-form-urlencoded' } as const;

    const res = await client.post('/transfer/directdl', new URLSearchParams({ src: magnet }).toString(), { headers: form });
    if (res.data?.status !== 'success') return null;

    const content: any[] = Array.isArray(res.data?.content) ? res.data.content : [];
    const videos = content.filter(c => VIDEO_EXT.test(String(c.path || '')));
    const target = (videos.length ? videos : content).sort((a, b) => (b.size || 0) - (a.size || 0))[0];
    if (!target?.link) return null;

    return {
      streamUrl: target.link,
      cached: true,
      debridService: 'premiumize',
      infoHash: result.infoHash,
      filename: target.path || result.title,
      size: target.size || result.size
    };
  }
}
