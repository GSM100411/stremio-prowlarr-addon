# Stremio Prowlarr Addon

Un addon Stremio complet et modulaire pour interroger **Prowlarr** avec débridage via **StreamThru** ou **Decypharr**,featuring chargement progressif, statuts temps réel et gestion d'erreurs par indexeur.

## 🎯 Fonctionnalités

- **Portail de configuration web** (`/configure`) : Interface moderne pour configurer Prowlarr, sélectionner les indexeurs, configurer le débridage
- **Interrogation progressive par indexeur** : Requêtes isolées avec timeout par indexeur, affichage temps réel des résultats
- **Streams de statut dans Stremio** : Progression, erreurs par indexeur, résumés visibles directement dans la liste des sources
- **Débridage flexible** : Support de StreamThru, Decypharr, ou débridage direct (Real-Debrid, AllDebrid, TorBox, Premiumize, etc.)
- **Tri et filtrage avancés** : Par seeders, qualité, taille, score global, avec filtres configurables
- **Persistance de config** : Encodage compressé dans l'URL du manifeste Stremio

## 🏗️ Architecture

```
src/
├── index.ts                    # Serveur Express + routes Stremio
├── types/index.ts              # Types TypeScript partagés
├── utils/
│   └── config-encoder.ts       # Encodage/décodage config (zlib + base64url)
├── clients/
│   └── prowlarr-client.ts      # Client Prowlarr (indexers, search, error handling)
├── adapters/
│   ├── streamthru-adapter.ts   # Adaptateur StreamThru
│   ├── decypharr-adapter.ts    # Adaptateur Decypharr
│   └── debrid-manager.ts       # Gestionnaire unifié de débridage
├── stream-engine/
│   └── stream-processor.ts     # Tri, scoring, formatage, streams de statut
└── public/
    └── configure.html          # Interface de configuration web
```

## 🚀 Installation

### Prérequis
- Node.js 18+
- Instance Prowlarr accessible
- (Optionnel) Instance StreamThru et/ou Decypharr

### Développement local

```bash
# Cloner et installer
cd stremio-prowlarr-addon
npm install

# Compiler
npm run build

# Démarrer (production)
npm start

# Développement avec hot reload
npm run dev
```

Le serveur démarre sur `http://localhost:7000` par défaut (configurable via `PORT`).

### Docker

```dockerfile
# Dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --only=production
COPY dist ./dist
COPY public ./public
EXPOSE 7000
CMD ["node", "dist/index.js"]
```

```bash
# Build
docker build -t stremio-prowlarr-addon .

# Run
docker run -d -p 7000:7000 -e BASE_URL=http://your-host:7000 stremio-prowlarr-addon
```

### Variables d'environnement

| Variable | Défaut | Description |
|----------|--------|-------------|
| `PORT` | `7000` | Port du serveur HTTP |
| `BASE_URL` | `http://localhost:7000` | URL publique pour générer les liens d'installation Stremio |
| `RESPONSE_BUDGET_MS` | `12000` | Budget total (ms) d'une réponse `/stream` (recherche + débridage). Les phases sont tronquées pour toujours répondre avant le timeout du client Stremio. |
| `RD_API_BASE` | API Real-Debrid | URL de base Real-Debrid (surcharge utile pour les tests) |

## 📖 Configuration

### 1. Accéder à l'interface

Ouvrez `http://localhost:7000/configure` dans votre navigateur.

### 2. Configurer Prowlarr

1. Entrez l'URL de votre instance Prowlarr (ex: `http://prowlarr:9696`)
2. Entrez votre clé API Prowlarr (Settings → General → Security → API Key)
3. Cliquez sur **"Tester la connexion & Charger les indexeurs"**
4. Sélectionnez les indexeurs à utiliser (cases à cocher + boutons d'action rapide)

### 3. Configurer le débridage

Choisissez un onglet :

**StreamThru** (recommandé pour mutualiser plusieurs débrideurs) :
- URL StreamThru
- Clé API StreamThru (si authentification)
- Service de débridage cible (Real-Debrid, AllDebrid, TorBox, etc.)
- Clé API du service de débridage

**Decypharr** :
- URL Decypharr
- Token d'accès (si requis)
- Option "Privilégier le cache"

**Direct** :
- Service unique (Real-Debrid, AllDebrid, etc.)
- Clé API directe

### 4. Options de tri/filtrage

- Critère : Seeders, Qualité, Taille, Indexeur, Score
- Ordre : Croissant/Décroissant
- Filtres : Masquer sans seeders, masquer non débridés, seeders min, taille max

### 5. Installer dans Stremio

1. Cliquez sur **"Copier l'URL"** ou **"Ouvrir dans Stremio"**
2. Dans Stremio : Addons → Installer depuis une URL → Collez l'URL
3. L'addon apparaît sous "Prowlarr Multi-Source"

## 🔧 Endpoints API Prowlarr utilisés

| Endpoint | Méthode | Description |
|----------|---------|-------------|
| `/api/v1/health` | GET | Test de connexion + version |
| `/api/v1/indexer` | GET | Liste de tous les indexeurs |
| `/api/v1/indexer/{id}` | GET | Détail d'un indexeur |
| `/api/v1/search` | GET | Recherche (supporte `indexerIds` pour cibler) |

**Paramètres de recherche supportés** :
- `query`, `type` (movie/series), `imdbId`, `tmdbId`, `tvdbId`, `kitsuId`
- `season`, `episode`, `categories`, `indexerIds`, `limit`, `offset`

## 🔌 Endpoints StreamThru attendus

| Endpoint | Méthode | Description |
|----------|---------|-------------|
| `/api/v1/health` | GET | Health check |
| `/api/v1/resolve/magnet` | POST | Résoudre magnet → stream URL |
| `/api/v1/resolve/torrent` | POST | Résoudre .torrent → stream URL |
| `/api/v1/resolve/infohash` | POST | Résoudre infoHash → stream URL |
| `/api/v1/cache/{infoHash}` | GET | Vérifier le cache |

**Body resolve** : `{ magnet?, torrent?, infoHash?, fileIdx?, debridService?, debridApiKey? }`

## 🔐 Endpoints Decypharr attendus

| Endpoint | Méthode | Description |
|----------|---------|-------------|
| `/api/v1/health` | GET | Health check |
| `/api/v1/services` | GET | Services de débridage configurés |
| `/api/v1/resolve/magnet` | POST | Résoudre magnet |
| `/api/v1/resolve/torrent` | POST | Résoudre torrent |
| `/api/v1/resolve/infohash` | POST | Résoudre infoHash |
| `/api/v1/cache/{infoHash}` | GET | Statut cache |

**Body resolve** : `{ magnet?, torrent?, infoHash?, fileIdx?, preferCached? }`

## 📊 Flux de fonctionnement

```
Requête Stremio (/stream/movie/tt123.json)
         │
         ▼
  Recherche parallèle par indexeur (concurrence 4, timeout 15s)
         │
         ├─► Indexeur 1 ✓ → Résultats
         ├─► Indexeur 2 ⏳ → Stream de progression dans Stremio
         ├─► Indexeur 3 ❌ Cloudflare → Stream d'erreur dans Stremio
         └─► ...
         │
         ▼
  Débridage (StreamThru/Decypharr) des top 50 résultats
         │
         ▼
  Tri/Score/Formatage → Streams Stremio + Streams de statut
         │
         ▼
  Réponse SSE (Server-Sent Events) pour mise à jour temps réel
```

## 🎨 Streams de statut dans Stremio

L'addon injecte des entrées spéciales dans la liste des sources :

| Type | Exemple | Description |
|------|---------|-------------|
| Progression | `📊 3/8 indexeurs • 42 flux` | Avancement global |
| Chargement | `⏳ 1337x en chargement...` | Indexeur en cours |
| Terminé | `✅ YGG • 15 résultats` | Indexeur fini |
| Débridage | `🔄 Résolution 12/50` | Débridage en cours |
| Erreur | `❌ 1337x: Timeout (10s)` | Échec par indexeur |
| Erreur | `🔒 YGG: Auth expirée` | Problème auth |
| Erreur | `☁️ Nyaa: Cloudflare` | Blocage Cloudflare |

## 🛠️ Développement

```bash
# Watch mode (recompile on change)
npm run watch

# Dans un autre terminal
npm run dev
```

### Structure des types principaux

```typescript
// Configuration complète
interface AddonConfig {
  prowlarr: { url: string; apiKey: string };
  selectedIndexerIds: number[];
  debrid: { type: 'streamthru'|'decypharr'|'direct'|'none'; ... };
  sorting: { field: 'seeders'|'quality'|'size'|'indexer'|'score'; order: 'asc'|'desc' };
  filtering: { hideNoSeeders: boolean; hideUnresolved: boolean; ... };
}
```

## 🐛 Dépannage

### "Aucun indexeur sélectionné"
→ Allez dans `/configure`, testez la connexion Prowlarr, cochez au moins un indexeur.

### "Erreur de connexion Prowlarr"
- Vérifiez l'URL (pas de `/` final, http vs https)
- Vérifiez la clé API (Settings → General → Security)
- Vérifiez l'accessibilité réseau (pare-feu, reverse proxy)

### "StreamThru/Decypharr: connexion refusée"
- Vérifiez l'URL et le port
- Vérifiez que le service est démarré
- Testez avec `/api/v1/health` directement

### Résultats vides
- Vérifiez que les indexeurs sélectionnés sont **activés** dans Prowlarr
- Vérifiez les catégories (certains indexeurs ne supportent pas toutes les catégories)
- Augmentez le timeout si indexeurs lents

### Pas de débridage
- Vérifiez la clé API du service de débridage (Real-Debrid, etc.)
- Vérifiez que le service a des slots de téléchargement disponibles
- Les magnets sans seeders ne peuvent pas être débridés

## 📝 Licence

MIT License - Libre d'utilisation et de modification.

## 🤝 Contribution

Les PR sont les bienvenues ! Merci de :
1. Créer une issue pour discuter des changements majeurs
2. Suivre le style de code existant (TypeScript strict, ESLint)
3. Ajouter des tests pour les nouvelles fonctionnalités
4. Mettre à jour la documentation si nécessaire

---

**Note** : Cet addon nécessite une instance Prowlarr fonctionnelle. StreamThru et Decypharr sont optionnels mais recommandés pour le débridage automatique.