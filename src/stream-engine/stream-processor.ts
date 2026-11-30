import {
  ProwlarrSearchResult,
  DebridResult,
  StremioStream,
  StatusStream,
  IndexerError,
  SearchStats,
  SortConfig,
  FilterConfig,
  QualityInfo,
  StreamResult
} from '../types';

export class StreamProcessor {
  private sortConfig: SortConfig;
  private filterConfig: FilterConfig;
  private indexerNames: Map<number, string> = new Map();

  constructor(sortConfig: SortConfig, filterConfig: FilterConfig) {
    this.sortConfig = sortConfig;
    this.filterConfig = filterConfig;
  }

  setIndexerNames(indexers: Array<{ id: number; name: string }>): void {
    this.indexerNames.clear();
    for (const idx of indexers) {
      this.indexerNames.set(idx.id, idx.name);
    }
  }

  updateConfig(sortConfig: SortConfig, filterConfig: FilterConfig): void {
    this.sortConfig = sortConfig;
    this.filterConfig = filterConfig;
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
      indexerName: this.indexerNames.get(r.indexerId) || `Indexer ${r.indexerId}`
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
    return results.filter(r => {
      if (this.filterConfig.hideNoSeeders && (r.seeders ?? 0) === 0) {
        return false;
      }
      if (this.filterConfig.hideUnresolved && !r.debrid) {
        return false;
      }
      if (this.filterConfig.minSeeders && (r.seeders ?? 0) < this.filterConfig.minSeeders) {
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
    const { field, order } = this.sortConfig;
    const multiplier = order === 'desc' ? -1 : 1;

    return [...results].sort((a, b) => {
      let comparison = 0;

      switch (field) {
        case 'seeders':
          comparison = (a.seeders ?? 0) - (b.seeders ?? 0);
          break;
        case 'quality':
          comparison = a.qualityInfo.score - b.qualityInfo.score;
          break;
        case 'size':
          comparison = a.size - b.size;
          break;
        case 'indexer':
          comparison = a.indexerName.localeCompare(b.indexerName);
          break;
        case 'score':
          comparison = this.calculateScore(a) - this.calculateScore(b);
          break;
        default:
          comparison = 0;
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

  private createStremioStream(
    result: ProwlarrSearchResult & { debrid?: DebridResult; qualityInfo: QualityInfo; indexerName: string }
  ): StremioStream | null {
    const { debrid, qualityInfo, indexerName, title, size, seeders, infoHash, indexerId } = result;

    let streamUrl: string | undefined;
    let behaviorHints: StremioStream['behaviorHints'] = {};
    let nameParts: string[] = [];

    if (debrid?.streamUrl) {
      streamUrl = debrid.streamUrl;
      behaviorHints.notWebReady = false;
      nameParts.push(debrid.cached ? '🟢 CACHÉ' : '🟡 DÉBRIDÉ');
    } else if (infoHash) {
      streamUrl = `magnet:?xt=urn:btih:${infoHash}`;
      behaviorHints.notWebReady = true;
      nameParts.push('🧲 MAGNET');
    } else {
      return null;
    }

    nameParts.push(qualityInfo.resolution);
    
    if (qualityInfo.source !== 'Unknown') {
      nameParts.push(qualityInfo.source);
    }
    if (qualityInfo.codec !== 'Unknown') {
      nameParts.push(qualityInfo.codec);
    }
    if (qualityInfo.hdr) {
      nameParts.push('HDR');
    }

    const sizeGB = (size / (1024 * 1024 * 1024)).toFixed(2);
    nameParts.push(`${sizeGB} GB`);

    if (seeders && seeders > 0) {
      nameParts.push(`🌱 ${seeders}`);
    }

    nameParts.push(`[${indexerName}]`);

    const name = nameParts.join(' · ');

    const stream: StremioStream = {
      name,
      title,
      url: streamUrl,
      infoHash,
      behaviorHints: {
        ...behaviorHints,
        filename: title,
        videoSize: size,
        bingeGroup: `prowlarr-${indexerId}`
      }
    };

    if (debrid?.fileIdx !== undefined) {
      stream.fileIdx = debrid.fileIdx;
    }

    return stream;
  }
}