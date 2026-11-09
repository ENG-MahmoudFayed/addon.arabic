'use strict';

/**
 * ephemeralCache.js — contenuti scaricati sul server e serviti ai player, eliminati quando
 * non servono più
 *
 * Alcuni CDN vogliono il Referer o lo User-Agent giusti, legano i link all'IP di chi li ha
 * chiesti o rispondono a scatti. Qui il server scarica il file (MP4) o tutti i segmenti
 * (HLS) con gli header corretti e li serve al player come un normale URL HTTP, con i salti
 * nel video. Il download continua anche se si chiude il player: riprendendo più tardi, il
 * video arriva dal disco del server.
 *
 *   provider  checkSource(url, headers)              → ok: false se il link è morto
 *   provider  createStreamUrl(url, headers, { key }) → <PUBLIC_URL>/ephemeral/<token>.mp4 | .m3u8
 *   player    GET /ephemeral/<token>.mp4             → mp4Download.js
 *   player    GET /ephemeral/<token>.m3u8            → hlsDownload.js, poi <token>/seg/<n>.ts
 *
 * Quanto resta un contenuto sul disco:
 *   visto fino alla fine     → eliminato FINISHED_GRACE_MS dopo l'ultima richiesta (10 minuti)
 *   non finito               → eliminato TTL_MS dopo l'ultima richiesta (24 ore)
 *   oltre MAX_BYTES (50 GB)  → eliminati per primi quelli usati meno di recente e non in visione
 * La key (provider, ID di Stremio, server, qualità) dà sempre lo stesso URL allo stesso
 * contenuto, anche quando il provider trova un link del CDN nuovo: riaprendolo il giorno
 * dopo si ritrova il file già scaricato, e un download interrotto riprende con il link nuovo.
 * I contenuti sopravvivono ai riavvii: ogni cartella ha il suo meta.json.
 *
 * Variabili d'ambiente:
 *   EPHEMERAL_DIR        cartella dei contenuti (default: <tmp>/ipt-ephemeral); su un server
 *                        meglio una cartella che non si svuota al riavvio
 *   EPHEMERAL_TTL_HOURS  ore senza richieste dopo cui si elimina un contenuto non finito (24)
 *   EPHEMERAL_MAX_GB     spazio massimo su disco (50)
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { withDnsRetry } = require('../dnsRetry');
const { recordLatency } = require('./linkStats');
const { cdn } = require('./cdnClient');
const { VIDEO_TYPES, sendError, formatMB } = require('./httpUtils');
const Mp4Download = require('./mp4Download');
const HlsDownload = require('./hlsDownload');

// ─── Configurazione ──────────────────────────────────────────────────────────

const CACHE_DIR = process.env.EPHEMERAL_DIR || path.join(os.tmpdir(), 'ipt-ephemeral');
const ITEMS_DIR = path.join(CACHE_DIR, 'items');
const SECRET_FILE = path.join(CACHE_DIR, 'secret');

const HOUR_MS = 60 * 60 * 1000;
const TTL_MS = (parseFloat(process.env.EPHEMERAL_TTL_HOURS) || 24) * HOUR_MS;
const MAX_BYTES = (parseFloat(process.env.EPHEMERAL_MAX_GB) || 50) * 1024 ** 3;

// Visto fino alla fine: resta ancora un po', per rivedere il finale o i titoli di coda
const FINISHED_GRACE_MS = Math.min(10 * 60 * 1000, TTL_MS);

// Ogni quanto si eliminano i contenuti scaduti
const SWEEP_INTERVAL_MS = Math.max(500, Math.min(60 * 1000, FINISHED_GRACE_MS / 2));

// Download in contemporanea. Oltre, si mette in pausa uno che nessuno sta guardando; se li
// guardano tutti, il nuovo contenuto arriva dal CDN senza essere salvato
const MAX_ACTIVE_DOWNLOADS = 3;

// Validità di un URL dato al player, rinnovata a ogni richiesta. I contenuti già scaricati
// restano comunque raggiungibili finché sono sul disco
const TOKEN_TTL_MS = 6 * HOUR_MS;

// Verifica dei link (checkSource): un CDN che non risponde entro questo tempo conta come morto.
// downet.net (Akwam) risponde in 0,6-2,8 s
const LINK_CHECK_TIMEOUT_MS = 5000;

// Pausa prima di ripetere un controllo finito con un errore 5xx, spesso momentaneo
const SERVER_ERROR_RETRY_MS = 1000;

// /ephemeral/<token>.mp4, /ephemeral/<token>.m3u8, /ephemeral/<token>/seg/12.ts (token: 22 caratteri)
const ROUTE_RE = /^\/ephemeral\/([\w-]{22})(?:\.\w{2,4}|\/(seg|key|map)\/(\d+)(?:\.\w{1,4})?)?$/;

// File della versione precedente della cache, da eliminare all'avvio
const LEGACY_FILE_RE = /^ipt-[\w-]+\.part$/;

// token → { url, headers, ext, kind, key, expires }, registrati dai provider
const tokens = new Map();

// token → Mp4Download | HlsDownload, sul disco
const items = new Map();

// Chiave dei token: salvata su disco, così gli URL restano validi dopo un riavvio
let secret = null;

// Impostato da attach(): finché manca, createStreamUrl restituisce null
let publicUrl = null;

// ─── Gestione dello spazio e della durata ────────────────────────────────────

function totalBytes() {
  let sum = 0;
  for (const item of items.values()) sum += item.diskBytes;
  return sum;
}

function removeItem(item, reason) {
  if (items.get(item.token) === item) items.delete(item.token);
  item.destroy(reason).catch((err) => console.warn(`[ephemeral] ${item.token}: ${err.message}`));
}

/**
 * Posto per un download in più: se sono già MAX_ACTIVE_DOWNLOADS, se ne mette in pausa uno
 * che nessuno sta guardando, a favore di uno in visione.
 * @returns {boolean}
 */
function requestSlot(item) {
  const active = [...items.values()].filter((other) => other !== item && other.isDownloading);
  if (active.length < MAX_ACTIVE_DOWNLOADS) return true;
  if (!item.isWatched) return false;
  const idle = active.filter((other) => !other.isWatched).sort((a, b) => a.lastAccess - b.lastAccess)[0];
  if (!idle) return false;
  idle.pause('un altro contenuto è in visione');
  return true;
}

/**
 * Riporta lo spazio usato sotto MAX_BYTES eliminando i contenuti usati meno di recente,
 * tranne quello indicato e quelli in visione.
 * @param {object|null} keep - Contenuto da non eliminare (quello che sta scaricando)
 * @param {number} [incoming] - Byte che arriveranno, se noti (dimensione di un MP4)
 * @returns {boolean} false se resta oltre il limite
 */
function makeRoom(keep, incoming = 0) {
  let total = totalBytes() + incoming;
  if (total <= MAX_BYTES) return true;
  const candidates = [...items.values()]
    .filter((item) => item !== keep && !item.isWatched)
    .sort((a, b) => a.lastAccess - b.lastAccess);
  for (const item of candidates) {
    if (total <= MAX_BYTES) break;
    total -= item.diskBytes;
    removeItem(item, 'spazio esaurito');
  }
  return total <= MAX_BYTES;
}

const store = { requestSlot, makeRoom };

function sweep() {
  const now = Date.now();
  for (const item of items.values()) {
    if (item.isExpired(now, { ttlMs: TTL_MS, finishedGraceMs: FINISHED_GRACE_MS })) {
      removeItem(item, item.finished ? 'visto fino alla fine' : `non usato da ${Math.round(TTL_MS / HOUR_MS)} ore`);
    }
  }
  makeRoom(null);
}

function createItem(token, entry) {
  const dir = path.join(ITEMS_DIR, token);
  fs.mkdirSync(dir, { recursive: true });
  const Kind = entry.kind === 'hls' ? HlsDownload : Mp4Download;
  const item = new Kind(store, { token, dir, key: entry.key, url: entry.url, headers: entry.headers, ext: entry.ext });
  items.set(token, item);
  item.saveSync();
  return item;
}

// ─── Avvio e arresto ─────────────────────────────────────────────────────────

function loadSecret() {
  try {
    const saved = fs.readFileSync(SECRET_FILE);
    if (saved.length >= 32) return saved;
  } catch {
    // primo avvio
  }
  const fresh = crypto.randomBytes(32);
  fs.writeFileSync(SECRET_FILE, fresh);
  return fresh;
}

/** Ritrova i contenuti dell'esecuzione precedente; elimina quelli scaduti o illeggibili */
function loadItems() {
  const now = Date.now();
  let restored = 0;
  for (const name of fs.readdirSync(ITEMS_DIR)) {
    const dir = path.join(ITEMS_DIR, name);
    let meta = null;
    try {
      meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    } catch {
      // cartella senza metadati validi
    }
    const Kind = meta?.kind === 'hls' ? HlsDownload : meta?.kind === 'mp4' ? Mp4Download : null;
    const item = Kind && meta.token === name ? new Kind(store, { ...meta, dir }) : null;
    if (!item || item.isExpired(now, { ttlMs: TTL_MS, finishedGraceMs: FINISHED_GRACE_MS })) {
      fs.rmSync(dir, { recursive: true, force: true });
      continue;
    }
    item.restore();
    items.set(name, item);
    restored++;
  }
  return restored;
}

function removeLegacyFiles() {
  for (const name of fs.readdirSync(CACHE_DIR)) {
    if (LEGACY_FILE_RE.test(name)) fs.rmSync(path.join(CACHE_DIR, name), { force: true });
  }
}

// ─── Richieste dei player ────────────────────────────────────────────────────

async function handleRequest(req, res, [, token, resourceType, resourceIndex]) {
  // Annulla attese e richieste al CDN appena il player chiude la connessione
  const abort = new AbortController();
  res.once('close', () => abort.abort());

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end();
  }

  let item = items.get(token);
  const entry = tokens.get(token);
  if (!item) {
    if (!entry || entry.expires <= Date.now() || resourceType) return sendError(res, 404, 'Flusso scaduto o inesistente');
    item = createItem(token, entry);
  }
  if (entry) entry.expires = Date.now() + TOKEN_TTL_MS;

  if (resourceType) {
    if (item.kind !== 'hls') return sendError(res, 404, 'Risorsa inesistente');
    return item.serveResource(req, res, resourceType, Number(resourceIndex));
  }
  return item.serve(req, res, abort.signal);
}

// ─── API ─────────────────────────────────────────────────────────────────────

/**
 * Controlla che il CDN serva davvero il file, con la stessa richiesta che avvierebbe il
 * download: così un provider scarta i link morti prima di mostrarli a Stremio.
 * @param {string} url
 * @param {object} headers  header richiesti dal CDN (Referer, User-Agent…)
 * @returns {Promise<{ok: boolean, reason: string|null}>} ok è false solo se il link è
 *   sicuramente morto, e reason spiega perché: "HTTP 404", "pagina HTML invece del video",
 *   "nessuna risposta entro 5000 ms"… Con ok true, reason indica un controllo non riuscito
 *   per cause nostre (DNS), che non dice nulla sul link
 */
async function checkSource(url, headers = {}) {
  for (let attempt = 1; ; attempt++) {
    const startedAt = Date.now();
    let response;
    try {
      response = await withDnsRetry(() =>
        cdn.get(url, {
          headers: { ...headers, Range: 'bytes=0-0', 'Accept-Encoding': 'identity' },
          timeout: LINK_CHECK_TIMEOUT_MS,
          validateStatus: () => true,
        }),
      );
    } catch (err) {
      // Il nome del CDN non si risolve da qui nemmeno dopo i nuovi tentativi (DNS lento, vedi
      // dnsRetry.js): il link va tenuto. Scartarlo faceva sparire il 1080p di Akwam, che sta
      // su un server diverso da 720p e 480p, quando solo quel nome era momentaneamente irrisolto
      if (err.code === 'EAI_AGAIN' || err.code === 'ENOTFOUND') {
        return { ok: true, reason: `non verificato, DNS (${err.code})` };
      }
      const timedOut = err.code === 'ECONNABORTED';
      return { ok: false, reason: timedOut ? `nessuna risposta entro ${LINK_CHECK_TIMEOUT_MS} ms` : err.code || err.message };
    }
    // Basta lo stato: un CDN che ignora il Range invierebbe il file intero
    response.data.destroy();

    const { status } = response;
    // Un 5xx è spesso momentaneo (visto su downet.net, con il file valido subito dopo):
    // si riprova una volta prima di scartare il link
    if (status >= 500 && attempt === 1) {
      await new Promise((resolve) => setTimeout(resolve, SERVER_ERROR_RETRY_MS));
      continue;
    }
    if (status !== 200 && status !== 206) return { ok: false, reason: `HTTP ${status}` };
    if (/^text\/html/i.test(String(response.headers['content-type'] || ''))) {
      return { ok: false, reason: 'pagina HTML invece del video' };
    }
    // Tempo alla prima risposta del CDN: index.js mette prima i server più rapidi
    recordLatency(url, Date.now() - startedAt);
    return { ok: true, reason: null };
  }
}

/**
 * URL del server per un video del CDN, da dare al player.
 * @param {string} url      file video (MP4…) o playlist HLS (.m3u8)
 * @param {object} headers  header richiesti dal CDN (Referer, User-Agent…)
 * @param {object} [options]
 * @param {string} [options.key] identità stabile del contenuto ("Laroza|tt0903747:2:4|Okhd|480p"):
 *   stesso key, stesso URL e stesso download, anche con un link del CDN diverso. Senza key
 *   vale l'URL del CDN
 * @returns {string|null} null prima di attach()
 */
function createStreamUrl(url, headers = {}, { key } = {}) {
  if (!publicUrl) return null;

  const { pathname } = new URL(url);
  const kind = /\.m3u8$/i.test(pathname) ? 'hls' : 'mp4';
  const ext = path.posix.extname(pathname).toLowerCase();

  const now = Date.now();
  for (const [token, entry] of tokens) {
    if (entry.expires <= now && !items.has(token)) tokens.delete(token);
  }

  const identity = key || url;
  const token = crypto.createHmac('sha256', secret).update(identity).digest('base64url').slice(0, 22);
  tokens.set(token, { url, headers, ext, kind, key: identity, expires: now + TOKEN_TTL_MS });

  // Contenuto già sul disco: riceve il link nuovo per riprendere un download interrotto
  const item = items.get(token);
  if (item && item.kind === kind) item.update(url, headers);

  const suffix = kind === 'hls' ? '.m3u8' : VIDEO_TYPES[ext] ? ext : '';
  return `${publicUrl}/ephemeral/${token}${suffix}`;
}

/**
 * Link del CDN dietro un URL di questa cache, per chi deve ragionare sul file vero
 * (index.js: tempo di risposta del server).
 * @param {string} streamUrl - URL dato al player da createStreamUrl
 * @returns {string|null} null se non è un URL di questa cache o il token è sconosciuto
 */
function upstreamUrl(streamUrl) {
  try {
    const token = ROUTE_RE.exec(new URL(streamUrl).pathname)?.[1];
    return (token && (tokens.get(token)?.url || items.get(token)?.url)) || null;
  } catch {
    return null;
  }
}

/**
 * Aggancia la rotta /ephemeral/ al server avviato da serveHTTP, ritrova i contenuti
 * dell'esecuzione precedente e avvia l'eliminazione periodica di quelli scaduti.
 * @param {import('http').Server} server
 * @param {object} options
 * @param {string} options.publicUrl indirizzo con cui i player raggiungono questo server
 */
function attach(server, { publicUrl: baseUrl }) {
  publicUrl = baseUrl.replace(/\/+$/, '');

  fs.mkdirSync(ITEMS_DIR, { recursive: true });
  secret = loadSecret();
  removeLegacyFiles();
  const restored = loadItems();

  // serveHTTP registra l'app dell'SDK come listener 'request': le richieste /ephemeral/
  // si servono qui, tutte le altre proseguono verso l'SDK senza modifiche
  const sdkListeners = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    const match = ROUTE_RE.exec(req.url.split('?')[0]);
    if (!match) {
      for (const listener of sdkListeners) listener.call(server, req, res);
      return;
    }
    handleRequest(req, res, match).catch((err) => {
      console.error(`[ephemeral] ${match[1]}: ${err.stack || err.message}`);
      sendError(res, 500, 'Errore interno');
    });
  });

  setInterval(sweep, SWEEP_INTERVAL_MS).unref();

  // Alla chiusura (Ctrl+C, kill) i contenuti restano sul disco, con lo stato aggiornato.
  // Un listener SIGINT sostituisce l'uscita predefinita: process.exit la ripristina
  process.once('exit', () => {
    for (const item of items.values()) item.saveSync();
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => process.exit(128 + os.constants.signals[signal]));
  }

  console.log(
    `[ephemeral] contenuti in ${CACHE_DIR} (${restored} ritrovati, ${formatMB(totalBytes())}), ` +
      `flussi su ${publicUrl}/ephemeral/, eliminati ${Math.round(TTL_MS / HOUR_MS)} h dopo l'ultimo uso, ` +
      `al massimo ${Math.round(MAX_BYTES / 1024 ** 3)} GB`,
  );
}

module.exports = { attach, checkSource, createStreamUrl, upstreamUrl };
