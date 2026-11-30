import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import cors from 'cors';
import { ProwlarrClient } from './clients/prowlarr-client';
import { DebridManager } from './adapters/debrid-manager';
import { StreamProcessor } from './stream-engine/stream-processor';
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
import { decodeConfig, validateConfig, getDefaultConfig, encodeConfig, generateStremioInstallUrl, generateManifestUrl } from './utils/config-encoder';

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 7000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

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
  streamProcessor = new StreamProcessor(config.sorting, config.filtering);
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
    initializeServices(decoded);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.json(buildManifest(decoded));
  } else {
    res.status(400).json({ error: 'Invalid configuration' });
  }
});

// Backward compatibility: /manifest.json/<encodedConfig>
app.get('/manifest.json/:encodedConfig', async (req: Request, res: Response) => {
  const decoded = await decodeConfig(req.params.encodedConfig);
  if (decoded && validateConfig(decoded)) {
    initializeServices(decoded);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.json(buildManifest(decoded));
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
    
    const manifestUrl = await generateManifestUrl(baseUrl, config);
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
    const { type, streamthru, decypharr } = req.body;
    const config: any = { type };
    if (streamthru) config.streamthru = streamthru;
    if (decypharr) config.decypharr = decypharr;
    
    const manager = new DebridManager(config);
    const results = await manager.testAllConnections();
    res.json({ success: true, results });
  } catch (error) {
    res.status(500).json({ success: false, message: `Erreur: ${error instanceof Error ? error.message : error}` });
  }
});

async function handleStreamRequest(req: Request, res: Response, config: AddonConfig): Promise<Response | void> {
  try {
    const { type, id } = req.params;
    const { season, episode } = req.query;

    if (!['movie', 'series'].includes(type)) {
      return res.status(400).json({ streams: [], error: 'Type non supporté' });
    }

    const imdbId = id.startsWith('tt') ? id : undefined;
    const kitsuId = id.startsWith('kitsu:') ? id : undefined;

    const searchParams: ProwlarrSearchParams = {
      type: type as 'movie' | 'series',
      imdbId,
      kitsuId,
      season: season ? parseInt(season as string) : undefined,
      episode: episode ? parseInt(episode as string) : undefined,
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

    const startTime = Date.now();
    let allResults: any[] = [];
    let allErrors: IndexerError[] = [];
    let totalResults = 0;
    let debridResolved = 0;

    // SSE only when the client explicitly requests it
    const wantsSSE = (req.get('accept') || '').includes('text/event-stream');
    const useSSE = wantsSSE;

    const sendProgress = (streams: (StremioStream | StatusStream)[]) => {
      if (!useSSE || res.writableEnded) return;
      res.write(`data: ${JSON.stringify({ streams })}\n\n`, 'utf8');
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

    const { allResults: results, errors, stats } = await prowlarrClient.searchAllIndexersParallel(
      searchParams,
      config.selectedIndexerIds,
      4,
      15000,
      (completed, total, indexerName) => {
        if (!useSSE) return;
        const progress: StatusStream = {
          name: `📊 Progression: ${completed}/${total}`,
          description: `✅ ${indexerName} terminé • ${totalResults} flux au total`,
          type: 'progress'
        };
        sendProgress([progress]);
      }
    );

    allResults = results;
    allErrors = errors;
    totalResults = stats.totalResults;

    if (allResults.length === 0 && allErrors.length > 0) {
      const errorStreams = allErrors.map(e => ({
        name: `❌ ${e.indexerName}`,
        title: `${e.indexerName} - Erreur`,
        description: `${e.message} (${e.errorType})`
      }));
      if (useSSE) {
        return res.end(`data: ${JSON.stringify({ streams: errorStreams })}\n\n`, 'utf8');
      }
      return res.json({ streams: errorStreams });
    }

    const debridResults = new Map<string, any>();

    if (debridManager.isConfigured() && allResults.length > 0) {
      const debridProgress: StatusStream = {
        name: '🔄 Débridage en cours',
        description: `Résolution de ${Math.min(allResults.length, 50)} flux...`,
        type: 'progress'
      };
      sendProgress([debridProgress]);

      const toDebrid = allResults.slice(0, 50);

      for (let i = 0; i < toDebrid.length; i++) {
        const result = toDebrid[i];
        try {
          const debridResult = await debridManager.resolve(result);
          if (debridResult) {
            debridResults.set(`${result.indexerId}:${result.guid || result.title}`, debridResult);
            debridResolved++;
          }
        } catch (error) {
          console.warn(`Debrid failed for ${result.title}:`, error);
        }

        if (useSSE && (i % 5 === 0 || i === toDebrid.length - 1)) {
          const progress: StatusStream = {
            name: '🔄 Débridage en cours',
            description: `Résolu: ${debridResolved}/${i + 1} • ${result.indexer || 'indexer'}`,
            type: 'progress'
          };
          sendProgress([progress]);
        }
      }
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

    const streamResult = streamProcessor.processResults(allResults, debridResults, allErrors, finalStats);
    const allStreams = [...streamResult.streams, ...streamResult.statusStreams];

    if (useSSE) {
      return res.end(`data: ${JSON.stringify({ streams: allStreams })}\n\n`, 'utf8');
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.json({ streams: allStreams });
  } catch (error) {
    console.error('Stream error:', error);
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
    await handleStreamRequest(req, res, decoded);
  } else {
    res.status(400).json({ streams: [], error: 'Invalid configuration' });
  }
});

// Backward compatibility: /manifest.json/<encodedConfig>/stream/<type>/<id>.json
app.get('/manifest.json/:encodedConfig/stream/:type/:id.json', async (req: Request, res: Response) => {
  const decoded = await decodeConfig(req.params.encodedConfig);
  if (decoded && validateConfig(decoded)) {
    await handleStreamRequest(req, res, decoded);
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