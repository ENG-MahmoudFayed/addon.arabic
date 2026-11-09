#!/usr/bin/env node
'use strict';

/**
 * index.js — punto d'ingresso dell'addon Stremio
 *
 * Collega il manifest ai tre handler e avvia il server HTTP. La logica vive
 * nei moduli dedicati, così questo file non cambia quando si estende l'addon:
 *   catalog/catalogService.js  → cataloghi e metadati
 *   providers/index.js         → elenco delle sorgenti di flussi
 *   streaming/ephemeralCache.js → rotta /ephemeral/: file scaricati e serviti dal server
 *
 * Uso:
 *   npm start                  → http://127.0.0.1:7000/manifest.json
 *   PORT=8080 npm start
 *   .env                       → impostazioni locali, es. TMDB_API_KEY, PUBLIC_URL
 */

const fs = require('fs');
const path = require('path');

// Prima di caricare i provider, che leggono process.env all'avvio.
// process.loadEnvFile esiste da Node 20.12: con versioni precedenti le variabili vanno impostate a mano.
const ENV_FILE = path.join(__dirname, '.env');
if (typeof process.loadEnvFile === 'function' && fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const { addonBuilder, serveHTTP } = require('stremio-addon-sdk');

const manifest = require('./manifest.json');
const catalogService = require('./catalog/catalogService');
const BaseProvider = require('./providers/baseProvider');
const providers = require('./providers');
const { qualityFromText } = require('./providers/scrapingHelpers');
const ephemeralCache = require('./streaming/ephemeralCache');
const { latencyOf } = require('./streaming/linkStats');
const { resolveArabicTitle } = require('./providers/titleResolver');

// Un provider che non estende BaseProvider farebbe fallire ogni richiesta di stream: meglio fermarsi all'avvio
for (const provider of providers) {
  if (!(provider instanceof BaseProvider)) {
    const name = provider?.constructor?.name || typeof provider;
    throw new TypeError(`providers/index.js: ${name} deve estendere BaseProvider`);
  }
}

// ─── Configurazione ──────────────────────────────────────────────────────────

const PORT = Number(process.env.PORT) || 7000;
// Indirizzo con cui i player raggiungono i flussi /ephemeral/. Da telefono o TV (Nuvio)
// serve l'IP della rete locale o un dominio, es. http://192.168.1.10:7000
const PUBLIC_URL = process.env.PUBLIC_URL || `http://127.0.0.1:${PORT}`;
// I provider girano in parallelo: oltre questa soglia uno viene scartato e Stremio riceve
// subito gli altri flussi. Fushaar, CimaClub, Laroza ed EgyDead rispondono in 1-3 s e Akwam in pochi secondi;
// il margine copre il ripiego di Akwam sul browser quando interviene Cloudflare
const PROVIDER_TIMEOUT_MS = 25000;

// Solo produzioni arabe (lingua originale araba, non i doppiaggi): i titoli stranieri
// arrivano già da altri add-on, quindi per quelli non si cerca nulla. ARABIC_ONLY=0 nel
// .env per cercare tutto
const ARABIC_ONLY = process.env.ARABIC_ONLY !== '0';

// "Strict 1080p": se c'è almeno un flusso verificato a questa qualità o più, Stremio riceve
// solo quelli; altrimenti tutti, dal migliore al peggiore
const PRIORITY_QUALITY = 1080;

// Tempi di risposta più vicini di così contano come uguali: resta l'ordine dei provider
const LATENCY_STEP_MS = 250;

// Valida il manifest: lancia subito un errore se manca un campo obbligatorio
const builder = new addonBuilder(manifest);

// ─── Catalog ─────────────────────────────────────────────────────────────────

// Richiesto quando Stremio apre un catalogo, scorre le pagine o esegue una ricerca
builder.defineCatalogHandler(async ({ type, id, extra }) => {
  return { metas: catalogService.getCatalog(type, id, extra) };
});

// ─── Meta ────────────────────────────────────────────────────────────────────

// Richiesto all'apertura della scheda di un contenuto con ID "ipt:" (vedi manifest.resources)
builder.defineMetaHandler(async ({ type, id }) => {
  return { meta: catalogService.getMeta(type, id) };
});

// ─── Stream ──────────────────────────────────────────────────────────────────

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`nessuna risposta entro ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Uno stream deve portare a qualcosa: un URL http(s) valido, un torrent, un video YouTube
// o un link esterno. Un provider con un bug non deve mandare a Stremio voci che non partono
function isPlayable(stream) {
  if (!stream || typeof stream !== 'object') return false;
  if (stream.infoHash || stream.ytId || stream.externalUrl) return true;
  try {
    return ['http:', 'https:'].includes(new URL(stream.url).protocol);
  } catch {
    return false;
  }
}

// Qualità dal nome dello stream ("1080p - Akwam", vedi baseProvider.js), riconoscendo anche
// "FHD", "Full HD", "4K"; 0 se non è indicata, e lo stream va in fondo
function qualityOf(stream) {
  return parseInt(qualityFromText(`${stream.name || ''} ${stream.title || ''}`), 10) || 0;
}

// Tempo di risposta del CDN misurato dal provider nella verifica del link (linkStats.js).
// Una copia della cache temporanea vale quanto il file del CDN da cui scarica.
// null: link non verificato (tenuto per un errore DNS) o senza misura
function serverLatency(stream) {
  return latencyOf(stream.url) ?? latencyOf(ephemeralCache.upstreamUrl(stream.url));
}

/**
 * Filtro "Strict 1080p" e ordinamento finale.
 * Con almeno un flusso verificato a 1080p o più restano solo quelli (4K compreso): 720p,
 * 480p e qualità non indicate spariscono. Un 1080p tenuto senza verifica non basta, perché
 * togliere i 720p potrebbe lasciare solo link che non partono.
 * Senza 1080p verificati restano tutti. In entrambi i casi: dalla qualità più alta, poi dal
 * server più rapido a rispondere nella verifica; i link non misurati dopo quelli misurati.
 * @param {object[]} streams - Nell'ordine dei provider
 * @returns {object[]}
 */
function prioritizeStreams(streams) {
  const ranked = streams.map((stream) => {
    const latency = serverLatency(stream);
    return {
      stream,
      quality: qualityOf(stream),
      verified: latency !== null,
      speed: latency === null ? Infinity : Math.round(latency / LATENCY_STEP_MS),
    };
  });

  const hasVerifiedTop = ranked.some((r) => r.quality >= PRIORITY_QUALITY && r.verified);
  const kept = hasVerifiedTop ? ranked.filter((r) => r.quality >= PRIORITY_QUALITY) : ranked;

  // sort è stabile: a parità di qualità e di velocità resta l'ordine dei provider
  kept.sort((a, b) => b.quality - a.quality || a.speed - b.speed);
  return kept.map((r) => r.stream);
}

/**
 * Se il contenuto è una produzione straniera. Per gli ID IMDb e TMDB i titoli si risolvono
 * comunque per i provider (titleResolver li tiene in memoria), quindi il controllo non
 * costa richieste in più. Lingua non nota: si cerca lo stesso, per non perdere un titolo arabo.
 * @returns {Promise<boolean>}
 */
async function isForeignTitle(id, type) {
  if (!/^(?:tt|tmdb:)/.test(id)) return false;
  const baseId = type === 'series' ? id.replace(/:\d+:\d+$/, '') : id;
  const resolved = await resolveArabicTitle(baseId, type);
  return resolved?.isArabic === false;
}

builder.defineStreamHandler(async ({ type, id }) => {
  if (ARABIC_ONLY && (await isForeignTitle(id, type))) {
    console.log(`[stream] ${id}: non è una produzione araba, nessuna ricerca (ARABIC_ONLY)`);
    return { streams: [] };
  }

  const active = providers.filter((provider) => provider.supports(id, type));

  // Provider in parallelo: la risposta arriva in base al più lento, non alla somma dei tempi.
  // Promise.resolve().then() trasforma anche un throw sincrono in un rifiuto gestito.
  const results = await Promise.allSettled(
    active.map((provider) =>
      withTimeout(Promise.resolve().then(() => provider.getStreams(id, type)), PROVIDER_TIMEOUT_MS),
    ),
  );

  const streams = [];
  const seenUrls = new Set();
  results.forEach((result, i) => {
    const provider = active[i];

    // Un provider in errore viene solo registrato: gli altri flussi arrivano comunque
    if (result.status === 'rejected') {
      console.warn(`[stream] ${provider.name} (${id}): ${result.reason?.message || result.reason}`);
      return;
    }
    if (!Array.isArray(result.value)) {
      console.warn(`[stream] ${provider.name} (${id}): getStreams() non ha restituito un array`);
      return;
    }

    for (const stream of result.value) {
      if (!isPlayable(stream)) {
        console.warn(`[stream] ${provider.name} (${id}): scartato uno stream senza indirizzo valido`);
        continue;
      }
      // Lo stesso file da due provider, o due volte dallo stesso, compare una volta sola
      if (stream.url) {
        if (seenUrls.has(stream.url)) continue;
        seenUrls.add(stream.url);
      }
      // Il nome del provider fa da etichetta se lo stream non ne definisce una
      streams.push({ name: provider.name, ...stream });
    }
  });

  const prioritized = prioritizeStreams(streams);
  if (prioritized.length < streams.length) {
    console.log(`[stream] ${id}: solo ${PRIORITY_QUALITY}p o più, ${prioritized.length} flussi su ${streams.length}`);
  }
  return { streams: prioritized };
});

// ─── Server ──────────────────────────────────────────────────────────────────

// serveHTTP risolve con il server http già in ascolto: lì si aggancia la rotta /ephemeral/
serveHTTP(builder.getInterface(), { port: PORT }).then(({ server }) => {
  ephemeralCache.attach(server, { publicUrl: PUBLIC_URL });
});
