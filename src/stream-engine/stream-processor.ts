import {
  ProwlarrSearchResult,
  DebridResult,
  StremioStream,
  StatusStream,
  IndexerError,
  SearchStats,
  SortConfig,
  FilterConfig,
  DisplayConfig,
  QualityInfo,
  StreamResult
} from '../types';

const DEFAULT_DISPLAY: Required<DisplayConfig> = {
  showResolution: true,
  showSource: true,
  showCodec: true,
  showSize: true,
  showSeeders: true,
  showIndexer: true,
  showCleanTitle: true,
  compact: false
};

export class StreamProcessor {
  private sortConfig: SortConfig;
  private filterConfig: FilterConfig;
  private displayConfig: Required<DisplayConfig>;
  private indexerNames: Map<number, string> = new Map();

  constructor(sortConfig: SortConfig, filterConfig: FilterConfig, displayConfig?: DisplayConfig) {
    this.sortConfig = sortConfig;
    this.filterConfig = filterConfig;
    this.displayConfig = { ...DEFAULT_DISPLAY, ...(displayConfig || {}) };
  }

  setIndexerNames(indexers: Array<{ id: number; name: string }>): void {
    this.indexerNames.clear();
    for (const idx of indexers) {
      this.indexerNames.set(idx.id, idx.name);
    }
  }

  updateConfig(sortConfig: SortConfig, filterConfig: FilterConfig, displayConfig?: DisplayConfig): void {
    this.sortConfig = sortConfig;
    this.filterConfig = filterConfig;
    if (displayConfig) {
      this.displayConfig = { ...DEFAULT_DISPLAY, ...displayConfig };
    }
  }

  processResults(
    results: ProwlarrSearchResult[],
    debridResults: Map<string, DebridResult>,
    errors: IndexerError[],
    stats: SearchStats
  ): StreamResult {
    const streams: StremioStream[] = [];
    const statusStreams: StatusStream[] = [];

    const enrichedResults = results.map(r => ({
      ...r,
      debrid: debridResults.get(this.getResultKey(r)),
      qualityInfo: this.extractQuality(r.title),
      indexerName:
        this.indexerNames.get(r.indexerId) || r.indexer || `Indexer ${r.indexerId}`
    }));

    const filtered = this.applyFilters(enrichedResults);
    const sorted = this.applySorting(filtered);

    for (const result of sorted) {
      const stream = this.createStremioStream(result);
      if (stream) {
        streams.push(stream);
      }
    }

    statusStreams.push(...this.createStatusStreams(stats, errors));

    return {
      streams,
      statusStreams,
      errors,
      stats
    };
  }

  createProgressStreams(
    completed: number,
    total: number,
    currentIndexerName: string,
    totalResults: number
  ): StatusStream[] {
    const streams: StatusStream[] = [];

    streams.push({
      name: `📊 Progression: ${completed}/${total} indexeurs`,
      description: `🔄 En cours: ${currentIndexerName} • ${totalResults} flux trouvés`,
      type: 'progress'
    });

    return streams;
  }

  createIndexerLoadingStream(indexerName: string, indexerId: number): StatusStream {
    return {
      name: `⏳ Chargement: ${indexerName}`,
      description: `Interrogation de l'indexeur en cours...`,
      type: 'progress',
      indexerId,
      indexerName
    };
  }

  createIndexerCompleteStream(indexerName: string, indexerId: number, resultCount: number): StatusStream {
    return {
      name: `✅ Terminé: ${indexerName}`,
      description: `${resultCount} résultat(s) trouvé(s)`,
      type: 'complete',
      indexerId,
      indexerName
    };
  }

  createDebridProgressStream(count: number): StatusStream {
    return {
      name: `🔄 Débridage en cours`,
      description: `Résolution de ${count} flux via le service de débridage...`,
      type: 'progress'
    };
  }

  private createStatusStreams(stats: SearchStats, errors: IndexerError[]): StatusStream[] {
    const streams: StatusStream[] = [];

    if (stats.totalIndexers > 0) {
      streams.push({
        name: `📊 Résumé: ${stats.completedIndexers}/${stats.totalIndexers} indexeurs`,
        description: `${stats.totalResults} flux • ${stats.debridResolved} débridés • ${stats.failedIndexers} échecs`,
        type: 'info'
      });
    }

    for (const error of errors) {
      const icon = error.recoverable ? '⚠️' : '❌';
      streams.push({
        name: `${icon} Erreur: ${error.indexerName}`,
        description: `${this.formatErrorType(error.errorType)}: ${error.message}`,
        type: 'error',
        indexerId: error.indexerId,
        indexerName: error.indexerName
      });
    }

    return streams;
  }

  private formatErrorType(type: IndexerError['errorType']): string {
    switch (type) {
      case 'timeout': return 'Timeout';
      case 'cloudflare': return 'Blocage Cloudflare';
      case 'auth': return 'Authentification';
      case 'network': return 'Réseau';
      case 'parse': return 'Analyse';
      default: return 'Inconnue';
    }
  }

  private getResultKey(result: ProwlarrSearchResult): string {
    return `${result.indexerId}:${result.guid || result.title}`;
  }

  private applyFilters(results: Array<ProwlarrSearchResult & { debrid?: DebridResult; qualityInfo: QualityInfo; indexerName: string }>): typeof results {
    // "Hide unresolved" must never collapse the list to a handful of streams:
    // only hide raw torrents once we have plenty of resolved debrid streams.
    // Otherwise show a stable mix (debrided + raw torrents), which is what
    // users expect from a multi-indexer addon.
    const resolvedCount = results.reduce((n, r) => (r.debrid ? n + 1 : n), 0);
    const hideUnresolved = this.filterConfig.hideUnresolved && resolvedCount >= 10;

    return results.filter(r => {
      if (this.filterConfig.hideNoSeeders && typeof r.seeders === 'number' && r.seeders === 0) {
        return false;
      }
      if (hideUnresolved && !r.debrid) {
        return false;
      }
      if (
        this.filterConfig.minSeeders &&
        typeof r.seeders === 'number' &&
        r.seeders < this.filterConfig.minSeeders
      ) {
        return false;
      }
      if (this.filterConfig.maxSizeGB && r.size > this.filterConfig.maxSizeGB * 1024 * 1024 * 1024) {
        return false;
      }
      if (this.filterConfig.languages?.length && r.languages?.length) {
        const hasLang = r.languages.some(l => this.filterConfig.languages!.includes(l));
        if (!hasLang) return false;
      }
      return true;
    });
  }

  private applySorting(results: Array<ProwlarrSearchResult & { debrid?: DebridResult; qualityInfo: QualityInfo; indexerName: string }>): typeof results {
    const { field, order, cacheFirst } = this.sortConfig;
    const multiplier = order === 'desc' ? -1 : 1;

    const compareByField = (
      a: ProwlarrSearchResult & { debrid?: DebridResult; qualityInfo: QualityInfo; indexerName: string },
      b: typeof a
    ): number => {
      switch (field) {
        case 'cached':
          return (a.debrid?.cached ? 1 : 0) - (b.debrid?.cached ? 1 : 0);
        case 'seeders':
          return (a.seeders ?? 0) - (b.seeders ?? 0);
        case 'quality':
          return a.qualityInfo.score - b.qualityInfo.score;
        case 'size':
          return a.size - b.size;
        case 'indexer':
          return a.indexerName.localeCompare(b.indexerName);
        case 'title':
          return a.title.localeCompare(b.title);
        case 'score':
          return this.calculateScore(a) - this.calculateScore(b);
        default:
          return 0;
      }
    };

    return [...results].sort((a, b) => {
      // Cache-first is a hard priority when enabled.
      if (cacheFirst) {
        const aCached = a.debrid?.cached ? 1 : 0;
        const bCached = b.debrid?.cached ? 1 : 0;
        if (aCached !== bCached) return bCached - aCached;
      }

      let comparison = compareByField(a, b);
      // Stable tie-breaker: cached debrid, then seeders.
      if (comparison === 0) {
        const aCached = a.debrid?.cached ? 1 : 0;
        const bCached = b.debrid?.cached ? 1 : 0;
        if (aCached !== bCached) return bCached - aCached;
        comparison = (a.seeders ?? 0) - (b.seeders ?? 0);
      }

      return comparison * multiplier;
    });
  }

  private calculateScore(result: ProwlarrSearchResult & { debrid?: DebridResult; qualityInfo: QualityInfo }): number {
    let score = 0;
    score += result.qualityInfo.score * 10;
    score += Math.min((result.seeders ?? 0) / 10, 50);
    score += result.debrid ? 100 : 0;
    score += result.debrid?.cached ? 50 : 0;
    return score;
  }

  private extractQuality(title: string): QualityInfo {
    const lower = title.toLowerCase();
    let resolution = 'Unknown';
    let source = 'Unknown';
    let codec = 'Unknown';
    let hdr = false;
    let score = 0;

    if (lower.includes('2160p') || lower.includes('4k') || lower.includes('4k')) {
      resolution = '4K';
      score += 100;
    } else if (lower.includes('1080p') || lower.includes('1080i')) {
      resolution = '1080p';
      score += 80;
    } else if (lower.includes('720p')) {
      resolution = '720p';
      score += 60;
    } else if (lower.includes('480p')) {
      resolution = '480p';
      score += 40;
    }

    if (lower.includes('remux')) {
      source = 'Remux';
      score += 30;
    } else if (lower.includes('bluray') || lower.includes('blu-ray') || lower.includes('bdrip')) {
      source = 'BluRay';
      score += 25;
    } else if (lower.includes('webrip') || lower.includes('web-dl') || lower.includes('webdl')) {
      source = 'WEB';
      score += 20;
    } else if (lower.includes('hdtv') || lower.includes('pdtv')) {
      source = 'HDTV';
      score += 10;
    }

    if (lower.includes('hevc') || lower.includes('x265') || lower.includes('h265')) {
      codec = 'HEVC/H.265';
      score += 10;
    } else if (lower.includes('x264') || lower.includes('h264') || lower.includes('avc')) {
      codec = 'H.264';
      score += 5;
    } else if (lower.includes('av1')) {
      codec = 'AV1';
      score += 15;
    }

    if (lower.includes('hdr') || lower.includes('dv') || lower.includes('dolby vision') || lower.includes('hlg')) {
      hdr = true;
      score += 15;
    }

    return { resolution, source, codec, hdr, score };
  }

  private extractTrackers(result: ProwlarrSearchResult): string[] {
    const sources: string[] = [];
    if (result.magnetUrl) {
      const matches = result.magnetUrl.match(/&tr=([^&]+)/g) || [];
      for (const match of matches) {
        const url = decodeURIComponent(match.replace(/^&tr=/, ''));
        if (url) sources.push(`tracker:${url}`);
      }
    }
    return sources;
  }

  /**
   * Resolves a usable torrent info hash, falling back to the `btih` value of
   * the magnet link when the indexer didn't return `infoHash` directly. This
   * keeps results playable instead of dropping them.
   */
  private resolveInfoHash(result: ProwlarrSearchResult): string | undefined {
    if (result.infoHash && /^[a-f0-9]{40}$/i.test(result.infoHash)) {
      return result.infoHash.toLowerCase();
    }
    if (result.magnetUrl) {
      const match = result.magnetUrl.match(/urn:btih:([a-f0-9]{40})/i);
      if (match) return match[1].toLowerCase();
    }
    return undefined;
  }

  private cleanTorrentTitle(raw: string): string {
    return raw
      .replace(/\.(mkv|mp4|avi|mov|m4v|ts|webm|wmv)$/i, '')
      .replace(/[._]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private createStremioStream(
    result: ProwlarrSearchResult & { debrid?: DebridResult; qualityInfo: QualityInfo; indexerName: string }
  ): StremioStream | null {
    const { debrid, qualityInfo, indexerName, title, size, seeders, indexerId } = result;
    const display = this.displayConfig;

    const resolvedHash = this.resolveInfoHash(result);
    const hasDebrid = !!debrid?.streamUrl;
    const hasTorrent = !!resolvedHash;

    // Stremio needs a playable source: either a direct HTTP(S) URL (debrid) or
    // a proper infoHash-based torrent. A `magnet:` string in `url` is invalid
    // and triggers "Source de flux non prise en charge", so we never do that.
    if (!hasDebrid && !hasTorrent) return null;

    const cacheBadge = hasDebrid
      ? debrid!.cached
        ? '⚡ CACHÉ'
        : '🟡 DÉBRIDÉ'
      : '🧲 TORRENT';

    const resParts: string[] = [];
    if (display.showResolution && qualityInfo.resolution !== 'Unknown') resParts.push(qualityInfo.resolution);
    if (qualityInfo.hdr) resParts.push('HDR');
    if (display.showSource && qualityInfo.source !== 'Unknown') resParts.push(qualityInfo.source);
    if (display.showCodec && qualityInfo.codec !== 'Unknown') resParts.push(qualityInfo.codec);

    const sizeGB = size > 0 ? `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB` : '';
    const seederPart = seeders != null ? `🌱 ${seeders}` : '';

    const nameParts: string[] = [cacheBadge];
    if (resParts.length) nameParts.push(resParts.join(display.compact ? ' ' : ' · '));
    if (display.showSize && sizeGB) nameParts.push(sizeGB);
    if (!display.compact && display.showSeeders && seederPart) nameParts.push(seederPart);
    if (display.showIndexer) nameParts.push(`[${indexerName}]`);
    const name = nameParts.filter(Boolean).join(' · ');

    const cleanTitle = this.cleanTorrentTitle(title);
    const metaParts: string[] = [];
    if (resParts.length) metaParts.push(resParts.join(' · '));
    if (display.showSize && sizeGB) metaParts.push(`💾 ${sizeGB}`);
    if (display.showSeeders && seederPart) metaParts.push(seederPart);
    if (display.showIndexer) metaParts.push(`[${indexerName}]`);
    const metaLine = metaParts.join(' · ');

    const titleLines: string[] = [display.showCleanTitle ? cleanTitle : title];
    if (metaLine) titleLines.push(metaLine);
    const displayTitle = titleLines.join('\n');

    const stream: StremioStream = {
      name,
      title: displayTitle,
      behaviorHints: {
        filename: title,
        videoSize: size,
        bingeGroup: `prowlarr-${indexerId}`
      }
    };

    if (hasDebrid) {
      stream.url = debrid!.streamUrl;
      stream.behaviorHints!.notWebReady = false;
      if (debrid!.filename) stream.behaviorHints!.filename = debrid!.filename;
    } else {
      stream.infoHash = resolvedHash!;
      stream.fileIdx = debrid?.fileIdx ?? 0;
      const trackers = this.extractTrackers(result);
      if (trackers.length > 0) stream.sources = trackers;
      stream.behaviorHints!.notWebReady = true;
    }

    return stream;
  }
}