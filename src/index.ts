import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import cors from 'cors';
import { ProwlarrClient } from './clients/prowlarr-client';
import { resolveMetadata } from './clients/metadata-client';
import { DebridManager } from './adapters/debrid-manager';
import { StreamProcessor } from './stream-engine/stream-processor';
import { selectMatchingResults, isJunkTitle } from './stream-engine/title-filter';
import {
  AddonConfig,
  ManifestConfig,
  ProwlarrSearchParams,
  ProwlarrIndexer,
  IndexerError,
  SearchStats,
  StremioStream,
  StatusStream,
  StreamResult
} from './types';
import { decodeConfig, validateConfig, normalizeConfig, getDefaultConfig, encodeConfig, generateStremioInstallUrl, generateManifestUrl } from './utils/config-encoder';

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 7000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

// Hard ceiling for the whole /stream response. Search + debrid phases derive
// their budgets from this so the addon always answers before Stremio clients
// time out (many use 10-15s), even if an upstream (Prowlarr, RD, metadata)
// hangs. Override with RESPONSE_BUDGET_MS if your client is more patient.
const RESPONSE_BUDGET_MS = Math.max(8000, Number(process.env.RESPONSE_BUDGET_MS) || 12000);

/** Resolves with `fallback` if `promise` rejects or takes longer than `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise<T>(resolve => setTimeout(() => resolve(fallback), ms))
  ]);
}

// CORS for Stremio Web
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: false
}));

// Request logging middleware
app.use((req: Request, res: Response, next: NextFunction) => {
  const start = Date.now();
  const sanitizedUrl = req.originalUrl.replace(/apiKey=([^&]+)/gi, 'apiKey=***').replace(/token=([^&]+)/gi, 'token=***');
  console.log(`[${new Date().toISOString()}] ${req.method} ${sanitizedUrl} - IP: ${req.ip || req.socket.remoteAddress}`);
  res.on('finish', () => {
    const duration = Date.now() - start;
    console.log(`[${new Date().toISOString()}] ${req.method} ${sanitizedUrl} - ${res.statusCode} (${duration}ms)`);
  });
  next();
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, '../public')));

let prowlarrClient: ProwlarrClient;
let debridManager: DebridManager;
let streamProcessor: StreamProcessor;
let currentConfig: AddonConfig = getDefaultConfig();
let cachedIndexers: ProwlarrIndexer[] = [];

function initializeServices(config: AddonConfig): void {
  currentConfig = config;
  prowlarrClient = new ProwlarrClient(config.prowlarr);
  debridManager = new DebridManager(config.debrid);
  streamProcessor = new StreamProcessor(config.sorting, config.filtering, config.display);
}

initializeServices(getDefaultConfig());

function buildManifest(config?: AddonConfig): ManifestConfig {
  return {
    id: 'org.stremio.prowlarr.addon',
    name: 'Prowlarr Multi-Source',
    version: '1.0.0',
    description: 'Stremio addon for Prowlarr with StreamThru/Decypharr debrid support. Progressive loading with real-time status.',
    resources: ['stream'],
    types: ['movie', 'series'],
    catalogs: [],
    idPrefixes: ['tt', 'kitsu'],
    behaviorHints: {
      configurable: true,
      configurationRequired: !config
    }
  };
}

app.get('/manifest.json', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.json(buildManifest());
});

// Standard stremio-addon-sdk convention: /<encodedConfig>/manifest.json
app.get('/:encodedConfig/manifest.json', async (req: Request, res: Response) => {
  const decoded = await decodeConfig(req.params.encodedConfig);
  if (decoded && validateConfig(decoded)) {
    const config = normalizeConfig(decoded);
    initializeServices(config);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.json(buildManifest(config));
  } else {
    res.status(400).json({ error: 'Invalid configuration' });
  }
});

// Backward compatibility: /manifest.json/<encodedConfig>
app.get('/manifest.json/:encodedConfig', async (req: Request, res: Response) => {
  const decoded = await decodeConfig(req.params.encodedConfig);
  if (decoded && validateConfig(decoded)) {
    const config = normalizeConfig(decoded);
    initializeServices(config);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.json(buildManifest(config));
  } else {
    res.status(400).json({ error: 'Invalid configuration' });
  }
});

app.get('/configure', (req: Request, res: Response) => {
  res.sendFile(path.join(__dirname, '../public/configure.html'));
});

app.post('/configure/manifest-url', async (req: Request, res: Response) => {
  try {
    const config = req.body;
    if (!validateConfig(config)) {
      return res.status(400).json({ 
        error: 'Configuration invalide', 
        details: 'Vérifiez les champs obligatoires (Prowlarr URL, API Key, indexeurs sélectionnés, type de débridage, tri, filtres)' 
      });
    }

    const proto = req.get('x-forwarded-proto') || req.protocol;
    const host = req.get('host');
    
    // Build baseUrl with explicit priority: BASE_URL env > request headers > fallback
    let baseUrl = BASE_URL;
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      baseUrl = `${proto}://${host}`;
    }
    // Ensure no trailing slash and has protocol
    baseUrl = baseUrl.replace(/\/$/, '');
    if (!/^https?:\/\//i.test(baseUrl)) {
      baseUrl = `https://${baseUrl.replace(/^https?:\/\//i, '')}`;
    }
    
    const manifestUrl = await generateManifestUrl(baseUrl, normalizeConfig(config));
    const stremioUrl = generateStremioInstallUrl(manifestUrl);
    
    console.log('[manifest-url] baseUrl:', baseUrl, 'manifestUrl:', manifestUrl);
    res.json({ manifestUrl, stremioUrl });
  } catch (error) {
    console.error('Manifest URL generation error:', error);
    res.status(500).json({ 
      error: 'Erreur lors de la génération', 
      details: error instanceof Error ? error.message : 'Erreur inconnue' 
    });
  }
});

app.post('/api/test-prowlarr', async (req: Request, res: Response) => {
  try {
    const { url, apiKey } = req.body;
    if (!url || !apiKey) {
      return res.status(400).json({ success: false, message: 'URL et clé API requises' });
    }
    const client = new ProwlarrClient({ url, apiKey });
    const result = await client.testConnection();
    if (result.success) {
      const indexers = await client.getIndexers();
      return res.json({ success: true, message: result.message, indexers, version: result.version });
    }
    res.json(result);
  } catch (error) {
    res.status(500).json({ success: false, message: `Erreur: ${error instanceof Error ? error.message : error}` });
  }
});

app.post('/api/test-debrid', async (req: Request, res: Response) => {
  try {
    const { type, streamthru, decypharr, direct } = req.body;
    const config: any = { type };
    if (streamthru) config.streamthru = streamthru;
    if (decypharr) config.decypharr = decypharr;
    if (direct) config.direct = direct;
    
    const manager = new DebridManager(config);
    const results = await manager.testAllConnections();
    res.json({ success: true, results });
  } catch (error) {
    res.status(500).json({ success: false, message: `Erreur: ${error instanceof Error ? error.message : error}` });
  }
});

interface ParsedStremioId {
  baseId: string;
  season?: number;
  episode?: number;
}

/**
 * Stremio series requests may embed the season/episode in the id itself,
 * e.g. "tt1234567:1:2" or "kitsu:46474:1:2". Extract them so metadata lookups
 * and Prowlarr queries use the clean base id.
 */
function parseStremioId(rawId: string): ParsedStremioId {
  const parts = rawId.split(':');
  if (parts.length >= 3) {
    const episode = parseInt(parts[parts.length - 1], 10);
    const season = parseInt(parts[parts.length - 2], 10);
    if (!Number.isNaN(season) && !Number.isNaN(episode)) {
      return {
        baseId: parts.slice(0, parts.length - 2).join(':'),
        season,
        episode
      };
    }
  }
  return { baseId: rawId };
}

async function handleStreamRequest(req: Request, res: Response, config: AddonConfig): Promise<Response | void> {
  // Last-resort playable fallback: if anything unexpected throws after the
  // search completed, return raw torrents instead of an empty/non-playable
  // error payload.
  const rawFallback: any[] = [];
  try {
    const requestStart = Date.now();
    const requestDeadline = requestStart + RESPONSE_BUDGET_MS;

    // Build request-scoped services from the decoded config so concurrent
    // requests with different configs never share (or clobber) state.
    const prowlarrClient = new ProwlarrClient(config.prowlarr);
    const debridManager = new DebridManager(config.debrid);
    const streamProcessor = new StreamProcessor(config.sorting, config.filtering, config.display);

    // Populate real indexer names (cached in memory) for display. Bound this
    // lookup so a slow /api/v1/indexer can never delay the whole response.
    try {
      const nameMap = await withTimeout(prowlarrClient.getIndexerNameMap(), 2500, new Map());
      if (nameMap.size > 0) {
        streamProcessor.setIndexerNames(
          Array.from(nameMap, ([id, name]) => ({ id, name }))
        );
      }
    } catch (error) {
      console.warn('[stream] indexer names unavailable:', error);
    }

    const { type, id } = req.params;
    const { season, episode } = req.query;

    if (!['movie', 'series'].includes(type)) {
      return res.status(400).json({ streams: [], error: 'Type non supporté' });
    }

    const parsed = parseStremioId(id);
    const baseId = parsed.baseId;
    const mediaType = type as 'movie' | 'series';
    const seasonNum = parsed.season ?? (season ? parseInt(season as string, 10) : undefined);
    const episodeNum = parsed.episode ?? (episode ? parseInt(episode as string, 10) : undefined);

    const imdbId = baseId.startsWith('tt') ? baseId : undefined;
    const kitsuId = baseId.startsWith('kitsu:') ? baseId : undefined;

    // Resolve the title/year so Prowlarr can search by text and so we can
    // strictly discard results that belong to another movie/show.
    const meta = await resolveMetadata(baseId, mediaType);
    const seasonLabel = seasonNum != null ? ` S${seasonNum}E${episodeNum ?? ''}` : '';
    if (meta) {
      console.log(
        `[stream] ${mediaType}:${baseId}${seasonLabel} -> "${meta.title}"${meta.year ? ` (${meta.year})` : ''}`
      );
    } else {
      console.warn(`[stream] Metadata unresolved for ${mediaType}:${baseId}`);
    }

    // For series, embed SxxExx in the text query so generic indexer search is
    // precise; for movies the title alone works best.
    let searchQuery = meta?.title;
    if (searchQuery && mediaType === 'series' && seasonNum != null) {
      const ep = episodeNum != null ? `E${String(episodeNum).padStart(2, '0')}` : '';
      searchQuery = `${searchQuery} S${String(seasonNum).padStart(2, '0')}${ep}`;
    }

    const searchParams: ProwlarrSearchParams = {
      type: mediaType,
      query: searchQuery,
      imdbId,
      kitsuId,
      season: seasonNum,
      episode: episodeNum,
      limit: 100,
      indexerIds: config.selectedIndexerIds.length > 0 ? config.selectedIndexerIds : undefined
    };

    if (config.selectedIndexerIds.length === 0) {
      return res.json({
        streams: [{
          name: '⚠️ Configuration requise',
          title: 'Aucun indexeur sélectionné',
          description: 'Configurez l\'addon pour sélectionner des indexeurs Prowlarr'
        }]
      });
    }

    // Metadata can fail (Cinemeta/imdbapi/Kitsu unreachable or timeout). As
    // long as we still have a usable id we search anyway and skip the strict
    // title filter instead of returning an empty list.
    const canSearch = !!meta || !!imdbId || !!kitsuId;
    if (!canSearch) {
      return res.json({
        streams: [{
          name: '⚠️ Métadonnées introuvables',
          title: `Impossible d'identifier ${baseId}`,
          description: 'Aucune source de métadonnées (Cinemeta/imdbapi/Kitsu) ni identifiant exploitable.'
        }]
      });
    }

    const startTime = requestStart;
    let allResults: any[] = [];
    let allErrors: IndexerError[] = [];
    let totalResults = 0;
    let debridResolved = 0;
    let debridProbed = 0;
    let debridSkipped = false;

    // SSE only when the client explicitly requests it
    const wantsSSE = (req.get('accept') || '').includes('text/event-stream');
    const useSSE = wantsSSE;

    const sendProgress = (streams: (StremioStream | StatusStream)[]) => {
      if (!useSSE) return;
      try {
        if (res.writableEnded || res.destroyed) return;
        res.write(`data: ${JSON.stringify({ streams })}\n\n`, 'utf8');
      } catch (error) {
        // Client disconnected mid-stream: never let progress writes abort the
        // request or prevent raw torrents from being returned.
        console.warn('[stream] SSE progress write failed:', error instanceof Error ? error.message : error);
      }
    };

    if (useSSE) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      const initialProgress: StatusStream = {
        name: '🔍 Démarrage de la recherche...',
        description: `Interrogation de ${config.selectedIndexerIds.length} indexeur(s)`,
        type: 'progress'
      };
      sendProgress([initialProgress]);
    }

    // Derive the search budget from the overall response budget, reserving
    // time for the debrid phase and response serialization.
    const searchBudgetMs = Math.max(2500, Math.min(10000, requestDeadline - Date.now() - 3000));
    const { allResults: results, errors, stats } = await prowlarrClient.searchAllIndexersParallel(
      searchParams,
      config.selectedIndexerIds,
      8,
      Math.min(15000, searchBudgetMs),
      (completed, total, indexerName) => {
        if (!useSSE) return;
        const progress: StatusStream = {
          name: `📊 Progression: ${completed}/${total}`,
          description: `✅ ${indexerName} terminé • ${totalResults} flux au total`,
          type: 'progress'
        };
        sendProgress([progress]);
      },
      searchBudgetMs
    );

    allErrors = errors;

    // Sanitize: drop malformed results, junk releases (samples/extras) and
    // duplicates, then strictly filter by resolved title/year/episode.
    let junkRemoved = 0;
    const seen = new Set<string>();
    const sanitized = results.filter(r => {
      if (!r || typeof r.title !== 'string' || r.title.trim().length === 0) return false;
      if (!r.infoHash && !r.magnetUrl && !r.grabUrl) return false;
      if (isJunkTitle(r.title)) {
        junkRemoved++;
        return false;
      }
      const key = (r.infoHash || r.guid || r.title).toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // Strict title/year/episode filtering against resolved metadata so that
    // unrelated releases (e.g. "Whalefall" when asking for "The Odyssey")
    // never reach the client.
    let filtered = sanitized;
    let usedFallback = false;
    if (meta) {
      const selection = selectMatchingResults(sanitized, {
        title: meta.title,
        year: meta.year,
        type: mediaType,
        season: seasonNum,
        episode: episodeNum
      });
      filtered = selection.matches;
      usedFallback = selection.usedFallback;
    } else {
      console.warn(
        `[stream] metadata unavailable for ${mediaType}:${baseId}; strict title filter skipped (searching by id)`
      );
    }

    console.log(
      `[stream] compare query="${searchParams.query ?? ''}" type=${mediaType}${seasonLabel}` +
      ` | raw=${results.length} junk=${junkRemoved} dedup=${sanitized.length}` +
      ` kept=${filtered.length}${usedFallback ? ' (fallback)' : ''} | indexers=${config.selectedIndexerIds.length}`
    );

    allResults = filtered;
    rawFallback.splice(0, rawFallback.length, ...allResults);
    totalResults = allResults.length;

    // No usable raw result: surface an explicit, actionable status instead of
    // a silent empty list so the user can tell "all indexers failed" apart
    // from "nothing found".
    if (sanitized.length === 0) {
      const total = config.selectedIndexerIds.length;
      const allFailed = allErrors.length >= total && total > 0;
      const header = allFailed
        ? {
            name: `❌ Aucun indexeur disponible (${allErrors.length}/${total})`,
            description: 'Tous les indexeurs sélectionnés sont désactivés, en timeout ou refusent la recherche (HTTP 400). Vérifiez-les dans Prowlarr.',
            type: 'error'
          }
        : {
            name: '🔍 Aucun résultat',
            description: `Les ${total} indexeurs interrogés n'ont renvoyé aucun torrent.`,
            type: 'info'
          };

      const errorStreams = allErrors.map(e => ({
        name: `❌ ${e.indexerName}`,
        title: `${e.indexerName} - Erreur`,
        description: `${e.message} (${e.errorType})`
      }));

      console.warn(
        `[stream] no raw results: indexers=${total} failed=${allErrors.length} | ` +
        allErrors.map(e => `${e.indexerName}: ${e.message}`).join(' | ')
      );

      const payload = { streams: [header, ...errorStreams] };
      if (useSSE) {
        return res.end(`data: ${JSON.stringify(payload)}\n\n`, 'utf8');
      }
      return res.json(payload);
    }

    if (allResults.length === 0) {
      const message = meta
        ? `Aucun résultat correspondant à "${meta.title}"${meta.year ? ` (${meta.year})` : ''}`
        : 'Aucun résultat trouvé';
      const description = meta
        ? `${sanitized.length} torrent(s) récupéré(s) mais aucun ne correspond au titre/année/épisode (filtrage strict).`
        : `${sanitized.length} torrent(s) récupéré(s) mais aucun n'a pu être conservé.`;
      const payload = {
        streams: [{
          name: '🔍 Aucun résultat correspondant',
          title: message,
          description
        }]
      };
      if (useSSE) {
        return res.end(`data: ${JSON.stringify(payload)}\n\n`, 'utf8');
      }
      return res.json(payload);
    }

    const debridResults = new Map<string, any>();
    const directMode = debridManager.isDirectMode();
    const debridConfigured = debridManager.isConfigured() && allResults.length > 0;

    // Reserve time for serializing the response. If the metadata/search phases
    // already consumed most of the budget, skip debrid and return raw torrents
    // rather than letting the whole request time out. The absolute deadline is
    // shared by the cache lookup AND the probing, so neither can overrun it.
    const maxDebridMs = directMode ? 9000 : 7000;
    const debridDeadlineAbs = Math.min(requestDeadline - 800, Date.now() + maxDebridMs);
    const debridBudgetMs = debridDeadlineAbs - Date.now();

    if (debridConfigured && debridBudgetMs >= 1500) {
      try {
        const hashOf = (r: { infoHash?: string; magnetUrl?: string }): string | undefined => {
          if (r.infoHash && /^[a-f0-9]{40}$/i.test(r.infoHash)) return r.infoHash.toLowerCase();
          const match = r.magnetUrl?.match(/urn:btih:([a-f0-9]{40})/i);
          return match ? match[1].toLowerCase() : undefined;
        };

        // Prefer popular torrents: they are far more likely to already be
        // cached on the debrid service, so resolution is fast and succeeds.
        const candidates = allResults
          .filter(r => r.infoHash || r.magnetUrl || r.grabUrl)
          .sort((a, b) => (b.seeders ?? 0) - (a.seeders ?? 0));
        let toDebrid = candidates.slice(0, 60);

        if (directMode) {
          // Cache-first: only resolve torrents already cached on the debrid
          // service (fast) instead of downloading the whole catalog. Bound the
          // batch lookup so a hung/rate-limited provider can never eat the
          // debrid budget.
          const hashes = candidates
            .map(hashOf)
            .filter((h): h is string => !!h);
          let cachedMap = new Map<string, boolean>();
          if (hashes.length > 0) {
            cachedMap = await withTimeout(
              debridManager.checkCacheBatch(hashes),
              Math.min(2500, Math.max(500, debridDeadlineAbs - Date.now())),
              new Map<string, boolean>()
            );
          }

          if (cachedMap.size > 0) {
            const cached = candidates.filter(r => {
              const hash = hashOf(r);
              return hash ? cachedMap.get(hash) === true : false;
            });
            toDebrid = (cached.length > 0 ? cached : candidates.slice(0, 60)).slice(0, 60);
          } else {
            // No batch availability signal (e.g. Real-Debrid disabled
            // /torrents/instantAvailability): actively probe a wider pool so
            // cached torrents can still be discovered.
            toDebrid = candidates.slice(0, 60);
          }

          if (debridManager.isInstantCacheDisabled()) {
            // Keep discovering new cached torrents across requests: rank known
            // cached hashes first, unknown next, known-uncached last (the
            // adapter skips the latter without any network call).
            const rank = (r: { infoHash?: string; magnetUrl?: string }): number => {
              const hash = hashOf(r);
              const known = hash ? cachedMap.get(hash) : undefined;
              return known === true ? 0 : known === false ? 2 : 1;
            };
            const ranked = candidates.slice().sort((a, b) => rank(a) - rank(b));
            toDebrid = ranked.slice(0, 60);
            const knownCached = ranked.filter(r => rank(r) === 0).length;
            console.log(
              `[debrid] RD cache listing disabled; probing pool=${toDebrid.length} ` +
                `(known cached=${knownCached}).`
            );
          }
        }

        const debridProgress: StatusStream = {
          name: '🔄 Débridage en cours',
          description: `Résolution de ${toDebrid.length} flux...`,
          type: 'progress'
        };
        sendProgress([debridProgress]);

        const debridPhaseStart = Date.now();
        let processed = 0;
        let cursor = 0;
        const concurrency = directMode ? 6 : 4;
        const debridDeadline = debridDeadlineAbs;

        const worker = async () => {
          while (cursor < toDebrid.length) {
            const remaining = debridDeadline - Date.now();
            if (remaining <= 300) break;
            const result = toDebrid[cursor++];
            try {
              const debridResult = await Promise.race([
                debridManager.resolve(result),
                new Promise<null>(resolve => setTimeout(() => resolve(null), remaining))
              ]);
              if (debridResult) {
                debridResults.set(`${result.indexerId}:${result.guid || result.title}`, debridResult);
                debridResolved++;
              }
            } catch (error) {
              console.warn(`[debrid] resolve failed for "${result.title}":`, error);
            }

            processed++;
            if (useSSE && (processed % 5 === 0 || processed === toDebrid.length)) {
              const progress: StatusStream = {
                name: '🔄 Débridage en cours',
                description: `Résolu: ${debridResolved}/${processed}`,
                type: 'progress'
              };
              sendProgress([progress]);
            }
          }
        };

        await Promise.all(
          Array.from({ length: Math.min(concurrency, toDebrid.length) }, () => worker())
        );

        debridProbed = processed;
        // If the cache lookup consumed the whole budget we never actually
        // probed: don't misreport it as "0 flux résolu".
        if (processed === 0) debridSkipped = true;
        if (directMode) {
          console.log(
            `[debrid] probe: attempted=${processed} resolved=${debridResolved} pool=${toDebrid.length} ` +
              `elapsed=${Date.now() - debridPhaseStart}ms`
          );
        }
      } catch (error) {
        // A debrid failure must never empty the response: keep raw torrents.
        console.error('[debrid] phase failed; returning raw torrents instead:', error);
      }
    } else if (debridConfigured) {
      debridSkipped = true;
      console.warn(
        `[debrid] skipped: only ${Math.max(0, debridBudgetMs)}ms of response budget left; ` +
          'returning torrents.'
      );
    }

    const debridWarnings: StatusStream[] = [];
    if (debridConfigured && !debridSkipped && debridResolved === 0) {
      const reason = debridManager.isInstantCacheDisabled()
        ? 'Real-Debrid a désactivé l\'API de cache (error_code 37) et aucun torrent n\'a été confirmé en cache. '
        : 'Aucun torrent n\'a pu être résolu via le débrideur (non caché, abonnement expiré ou erreur API). ';
      debridWarnings.push({
        name: '⚠️ Débridage: 0 flux résolu',
        description: reason + 'Affichage des torrents bruts à la place.',
        type: 'error'
      });
      console.warn(
        `[debrid] 0/${allResults.length} resolved — falling back to raw torrent streams for ${mediaType}:${baseId}`
      );
    }

    const finalStats: SearchStats = {
      totalIndexers: config.selectedIndexerIds.length,
      completedIndexers: stats.completed,
      failedIndexers: stats.failed,
      totalResults: allResults.length,
      debridResolved,
      startTime,
      endTime: Date.now()
    };

    console.log(
      `[stream] result: kept=${allResults.length} debrided=${debridResolved} errors=${allErrors.length} elapsed=${finalStats.endTime! - startTime}ms`
    );

    const streamResult = streamProcessor.processResults(allResults, debridResults, allErrors, finalStats);
    const allStreams = [...streamResult.streams, ...debridWarnings, ...streamResult.statusStreams];

    const torrentsReturned = allStreams.filter(s => !!(s as StremioStream).infoHash).length;
    const debridReturned = allStreams.filter(s => !!(s as StremioStream).url).length;
    console.log(
      `[stream] summary: probed=${debridProbed} cached=${debridResolved} ` +
        `torrentsReturned=${torrentsReturned} debridReturned=${debridReturned} ` +
        `error=${allErrors.length} total=${allStreams.length} elapsed=${Date.now() - requestStart}ms`
    );

    if (useSSE) {
      return res.end(`data: ${JSON.stringify({ streams: allStreams })}\n\n`, 'utf8');
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.json({ streams: allStreams });
  } catch (error) {
    console.error('Stream error:', error);

    // If the search already produced torrents, never surface an empty result:
    // return them as playable torrent streams.
    const fallbackStreams = rawFallback
      .map(r => {
        const hash =
          r.infoHash && /^[a-f0-9]{40}$/i.test(r.infoHash)
            ? r.infoHash.toLowerCase()
            : r.magnetUrl?.match(/urn:btih:([a-f0-9]{40})/i)?.[1]?.toLowerCase();
        if (!hash) return null;
        return {
          name: '🧲 TORRENT',
          title: String(r.title || ''),
          infoHash: hash
        };
      })
      .filter((s): s is { name: string; title: string; infoHash: string } => s !== null);

    if (fallbackStreams.length > 0 && !res.headersSent) {
      console.error(`[stream] returning ${fallbackStreams.length} raw torrent(s) after error`);
      return res.json({ streams: fallbackStreams });
    }

    const errorPayload = {
      streams: [{
        name: '❌ Erreur serveur',
        title: 'Erreur interne',
        description: error instanceof Error ? error.message : 'Erreur inconnue'
      }]
    };
    if (res.headersSent) {
      return res.end(`data: ${JSON.stringify(errorPayload)}\n\n`, 'utf8');
    }
    return res.status(500).json(errorPayload);
  }
}

app.get('/stream/:type/:id.json', async (req: Request, res: Response) => {
  await handleStreamRequest(req, res, currentConfig);
});

// Standard stremio-addon-sdk convention: /<encodedConfig>/stream/<type>/<id>.json
app.get('/:encodedConfig/stream/:type/:id.json', async (req: Request, res: Response) => {
  const decoded = await decodeConfig(req.params.encodedConfig);
  if (decoded && validateConfig(decoded)) {
    await handleStreamRequest(req, res, normalizeConfig(decoded));
  } else {
    res.status(400).json({ streams: [], error: 'Invalid configuration' });
  }
});

// Backward compatibility: /manifest.json/<encodedConfig>/stream/<type>/<id>.json
app.get('/manifest.json/:encodedConfig/stream/:type/:id.json', async (req: Request, res: Response) => {
  const decoded = await decodeConfig(req.params.encodedConfig);
  if (decoded && validateConfig(decoded)) {
    await handleStreamRequest(req, res, normalizeConfig(decoded));
  } else {
    res.status(400).json({ streams: [], error: 'Invalid configuration' });
  }
});

app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  console.error('Server error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, () => {
  console.log(`🚀 Stremio Prowlarr Addon running on ${BASE_URL}`);
  console.log(`📋 Configure: ${BASE_URL}/configure`);
  console.log(`📦 Manifest: ${BASE_URL}/manifest.json`);
});

process.on('SIGTERM', () => {
  console.log('SIGTERM received, shutting down...');
  process.exit(0);
});

export { app, initializeServices, currentConfig };