'use strict';

/**
 * hlsDownload.js — un video HLS scaricato sul server: playlist, segmenti e chiavi AES
 *
 * Della playlist master si tiene solo la variante migliore. Il player riceve una playlist
 * che punta ai segmenti del server (<token>/seg/<n>.ts): un segmento già scaricato arriva
 * dal disco, gli altri si scaricano al momento. Intanto il resto si scarica in ordine dal
 * punto in cui si sta guardando, anche senza player collegati, fino all'ultimo segmento.
 * Le chiavi AES-128 si scaricano come i segmenti: la decifratura resta al player.
 * Non si scaricano le dirette (playlist senza #EXT-X-ENDLIST), le playlist a intervalli di
 * byte e le varianti con l'audio in una playlist a parte: lì il player va diretto al CDN.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { pipeline } = require('stream/promises');
const CacheItem = require('./cacheItem');
const { cdn } = require('./cdnClient');
const { CORS, sendError, formatMB } = require('./httpUtils');
const { withDnsRetry } = require('../dnsRetry');

// Segmenti scaricati insieme in background: con due, okhd (Laroza) dava ~0,6 MB/s
const BACKGROUND_PARALLEL = 4;

// Tentativi andati tutti a vuoto di fila prima di fermare il download in background
const MAX_CONSECUTIVE_FAILURES = 5;

// Dopo un errore il download in background non riparte subito
const RETRY_AFTER_FAILURE_MS = 10000;

const PLAYLIST_TIMEOUT_MS = 15000;
const RESOURCE_TIMEOUT_MS = 60000;

// "Visto fino alla fine": serviti segmenti oltre il 97%, dopo averne serviti almeno metà
const END_FRACTION = 0.97;
const WATCHED_FRACTION = 0.5;

// Errore che vuol dire "questo video non si può scaricare", non "riprova più tardi"
const uncacheable = (message) => Object.assign(new Error(message), { uncacheable: true });

/**
 * Variante migliore di una playlist master: risoluzione più alta (contando la larghezza,
 * come per i film), poi banda più alta.
 * @returns {string} URL assoluto della playlist della variante
 */
function bestVariant(master, baseUrl) {
  const lines = master.split(/\r?\n/);
  let best = null;
  lines.forEach((line, i) => {
    if (!line.startsWith('#EXT-X-STREAM-INF')) return;
    const uri = lines.slice(i + 1).find((l) => l.trim() && !l.startsWith('#'));
    if (!uri) return;
    const [, width, height] = /RESOLUTION=(\d+)x(\d+)/.exec(line) || [];
    const quality = width ? Math.max(Number(height), Math.round((Number(width) * 9) / 16)) : 0;
    const bandwidth = Number(/BANDWIDTH=(\d+)/.exec(line)?.[1]) || 0;
    if (!best || quality > best.quality || (quality === best.quality && bandwidth > best.bandwidth)) {
      best = { uri: uri.trim(), quality, bandwidth };
    }
  });
  if (!best) throw uncacheable('nessuna variante nella playlist master');
  return new URL(best.uri, baseUrl).href;
}

/**
 * Playlist della variante con gli indirizzi del server al posto di quelli del CDN.
 * @returns {{playlist: string, resources: Array<{type: string, index: number, uri: string, done: boolean, size: number}>}}
 */
function rewritePlaylist(media, baseUrl, token) {
  if (!media.startsWith('#EXTM3U')) throw new Error('la risposta non è una playlist HLS');
  if (!media.includes('#EXT-X-ENDLIST')) throw uncacheable('diretta, non un video completo');
  if (media.includes('#EXT-X-BYTERANGE')) throw uncacheable('segmenti a intervalli di byte');

  const resources = [];
  const counts = { seg: 0, key: 0, map: 0 };
  const add = (type, uri) => {
    const index = counts[type]++;
    resources.push({ type, index, uri: new URL(uri, baseUrl).href, done: false, size: 0 });
    return `${token}/${type}/${index}${type === 'seg' ? '.ts' : ''}`;
  };

  const playlist = media
    .split(/\r?\n/)
    .map((line) => {
      const isKey = /^#EXT-X-(?:SESSION-)?KEY:/.test(line);
      if (isKey || line.startsWith('#EXT-X-MAP:')) {
        const uriAttr = /URI="([^"]+)"/.exec(line);
        if (!uriAttr || /METHOD=NONE/.test(line) || uriAttr[1].startsWith('data:')) return line;
        if (isKey && !/METHOD=AES-128/.test(line)) throw uncacheable('cifratura diversa da AES-128');
        if (/^[a-z][\w+.-]*:/i.test(uriAttr[1]) && !/^https?:/i.test(uriAttr[1])) {
          throw uncacheable(`chiave non HTTP (${uriAttr[1].split(':')[0]})`);
        }
        return line.replace(uriAttr[0], `URI="${add(isKey ? 'key' : 'map', uriAttr[1])}"`);
      }
      if (line.trim() && !line.startsWith('#')) return add('seg', line.trim());
      return line;
    })
    .join('\n');

  if (counts.seg === 0) throw uncacheable('playlist senza segmenti');
  return { playlist, resources };
}

class HlsDownload extends CacheItem {
  constructor(store, data) {
    super(store, { ...data, kind: 'hls' });
    this.playlist = data.playlist || null;
    // In meta.json come [tipo, indice, url, fatto, byte]: un video ha centinaia di segmenti
    this.resources = (data.resources || []).map(([type, index, uri, done, size]) => ({
      type,
      index,
      uri,
      done: Boolean(done),
      size: size || 0,
    }));
    this.served = new Set(data.served || []);
    this.playhead = data.playhead || 0;
    this.uncacheable = data.uncacheable || null;

    this.preparing = null;
    this.refreshing = null;
    this.inflight = new Map(); // "seg-12" → download in corso
    this.backgroundRunning = false;
    this.paused = false;
    this.failedAt = 0;
  }

  get segmentCount() {
    return this.resources.filter((r) => r.type === 'seg').length;
  }

  get complete() {
    return this.resources.length > 0 && this.resources.every((r) => r.done);
  }

  get diskBytes() {
    return this.resources.reduce((sum, r) => sum + (r.done ? r.size : 0), 0);
  }

  get isDownloading() {
    return this.backgroundRunning;
  }

  fileOf(r) {
    return path.join(this.dir, `${r.type}-${r.index}`);
  }

  dataMeta() {
    return {
      playlist: this.playlist,
      resources: this.resources.map((r) => [r.type, r.index, r.uri, r.done ? 1 : 0, r.size]),
      served: [...this.served],
      playhead: this.playhead,
      uncacheable: this.uncacheable,
    };
  }

  /** Dopo un riavvio vale solo ciò che è davvero sul disco */
  restore() {
    for (const r of this.resources) {
      if (!r.done) continue;
      try {
        if (fs.statSync(this.fileOf(r)).size !== r.size) r.done = false;
      } catch {
        r.done = false;
      }
    }
  }

  onUpstreamChanged() {
    this.failedAt = 0; // link nuovo: il download in background può ripartire subito
  }

  async fetchText(url) {
    const { data } = await withDnsRetry(() =>
      cdn.get(url, {
        headers: this.headers,
        responseType: 'text',
        signal: AbortSignal.any([this.lifeAbort.signal, AbortSignal.timeout(PLAYLIST_TIMEOUT_MS)]),
      }),
    );
    return String(data);
  }

  async loadPlaylists(masterUrl) {
    const master = await this.fetchText(masterUrl);
    if (!master.startsWith('#EXTM3U')) throw new Error('la risposta non è una playlist HLS');
    if (!master.includes('#EXT-X-STREAM-INF')) return rewritePlaylist(master, masterUrl, this.token);
    if (/#EXT-X-MEDIA:[^\n]*TYPE=AUDIO[^\n]*URI=/.test(master)) throw uncacheable('audio in una playlist separata');
    const mediaUrl = bestVariant(master, masterUrl);
    return rewritePlaylist(await this.fetchText(mediaUrl), mediaUrl, this.token);
  }

  /** Legge e riscrive la playlist una volta sola, anche con più richieste insieme */
  prepare() {
    if (this.playlist || this.uncacheable) return Promise.resolve();
    this.preparing ??= this.loadPlaylists(this.url)
      .then(
        ({ playlist, resources }) => {
          this.playlist = playlist;
          this.resources = resources;
          console.log(`[ephemeral] ${this.token}: HLS di ${this.segmentCount} segmenti, download avviato`);
          this.saveSync();
        },
        (err) => {
          if (!err.uncacheable) throw err;
          this.uncacheable = err.message;
          console.log(`[ephemeral] ${this.token}: HLS non scaricabile (${err.message}), il player va al CDN`);
          this.saveSync();
        },
      )
      .finally(() => {
        this.preparing = null;
      });
    return this.preparing;
  }

  /**
   * Link dei segmenti scaduti: si rilegge la playlist con l'ultimo link del provider. Gli
   * indirizzi nuovi valgono solo se la playlist è la stessa (stessi segmenti, stesso ordine).
   * @returns {Promise<boolean>} true se gli indirizzi sono cambiati
   */
  refreshUpstream() {
    this.refreshing ??= this.loadPlaylists(this.url)
      .then(
        ({ resources }) => {
          const same =
            resources.length === this.resources.length && resources.every((r, i) => r.type === this.resources[i].type);
          if (!same) return false;
          let changed = false;
          resources.forEach((r, i) => {
            if (r.uri !== this.resources[i].uri) {
              this.resources[i].uri = r.uri;
              changed = true;
            }
          });
          if (changed) this.scheduleSave();
          return changed;
        },
        () => false,
      )
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  /** Scarica una risorsa una volta sola, anche se la chiedono insieme player e background */
  fetchResource(r) {
    if (r.done) return Promise.resolve();
    const id = `${r.type}-${r.index}`;
    if (!this.inflight.has(id)) {
      this.inflight.set(id, this.download(r).finally(() => this.inflight.delete(id)));
    }
    return this.inflight.get(id);
  }

  async download(r, retried = false) {
    const file = this.fileOf(r);
    const tmp = `${file}.part`;
    try {
      const response = await withDnsRetry(() =>
        cdn.get(r.uri, {
          headers: { ...this.headers, 'Accept-Encoding': 'identity' },
          signal: AbortSignal.any([this.lifeAbort.signal, AbortSignal.timeout(RESOURCE_TIMEOUT_MS)]),
        }),
      );
      if (/^text\/html/i.test(String(response.headers['content-type'] || ''))) {
        response.data.destroy();
        throw new Error('pagina HTML invece del segmento');
      }
      await pipeline(response.data, fs.createWriteStream(tmp));
      const { size } = await fsp.stat(tmp);
      await fsp.rename(tmp, file);
      r.done = true;
      r.size = size;
      this.scheduleSave();
    } catch (err) {
      err.response?.data?.destroy?.();
      await fsp.rm(tmp, { force: true }).catch(() => {});
      const status = err.response?.status;
      // 4xx: di solito il link del segmento è scaduto; con la playlist riletta si riprova una volta
      if (!retried && status >= 400 && status < 500 && (await this.refreshUpstream())) return this.download(r, true);
      throw new Error(status ? `HTTP ${status} da ${new URL(r.uri).host}` : err.message);
    }
  }

  /** Prossime risorse mancanti: prima chiavi e init, poi i segmenti dal punto di visione */
  nextMissing(count) {
    const missing = (r) => !r.done && !this.inflight.has(`${r.type}-${r.index}`);
    const segments = this.resources.filter((r) => r.type === 'seg');
    const ordered = [
      ...this.resources.filter((r) => r.type !== 'seg'),
      ...segments.slice(this.playhead),
      ...segments.slice(0, this.playhead),
    ];
    return ordered.filter(missing).slice(0, count);
  }

  startBackground() {
    if (this.backgroundRunning || this.complete || this.destroyed || this.uncacheable || !this.playlist) return;
    if (this.failedAt && Date.now() - this.failedAt < RETRY_AFTER_FAILURE_MS) return;
    if (!this.store.requestSlot(this)) return;
    this.backgroundRunning = true;
    this.paused = false;
    this.runBackground()
      .then(() => {
        if (this.complete) {
          console.log(`[ephemeral] ${this.token}: download HLS completato (${this.segmentCount} segmenti, ${formatMB(this.diskBytes)})`);
          this.saveSync();
        }
      })
      .catch((err) => {
        this.failedAt = Date.now();
        console.warn(`[ephemeral] ${this.token}: download HLS fermo (${err.message})`);
      })
      .finally(() => {
        this.backgroundRunning = false;
        this.scheduleSave();
      });
  }

  async runBackground() {
    let failures = 0;
    while (!this.destroyed && !this.paused) {
      const batch = this.nextMissing(BACKGROUND_PARALLEL);
      if (batch.length === 0) return;
      const results = await Promise.allSettled(batch.map((r) => this.fetchResource(r)));
      const rejected = results.filter((result) => result.status === 'rejected');
      if (rejected.length === results.length) {
        if (++failures >= MAX_CONSECUTIVE_FAILURES) throw rejected[0].reason;
        await new Promise((resolve) => setTimeout(resolve, 1000 * failures));
      } else {
        failures = 0;
      }
      // Spazio esaurito: si ferma solo un download che nessuno sta guardando
      if (!this.store.makeRoom(this) && !this.isWatched) {
        this.pause('spazio esaurito');
        return;
      }
    }
  }

  pause(reason) {
    if (!this.backgroundRunning) return;
    this.paused = true;
    console.log(`[ephemeral] ${this.token}: download HLS in pausa (${reason})`);
  }

  async stop() {
    this.paused = true;
    await Promise.allSettled([...this.inflight.values()]);
  }

  noteServed(index) {
    this.playhead = index;
    this.served.add(index);
    const count = this.segmentCount;
    if (
      !this.finished &&
      count &&
      this.served.size >= WATCHED_FRACTION * count &&
      index >= Math.floor(END_FRACTION * count) - 1
    ) {
      this.markFinished();
    }
  }

  contentTypeFor(r) {
    if (r.type === 'key') return 'application/octet-stream';
    if (r.type === 'map' || this.resources.some((x) => x.type === 'map')) return 'video/mp4';
    return 'video/mp2t';
  }

  /** La playlist per il player, con i segmenti del server */
  async serve(req, res) {
    this.touch();
    try {
      await this.prepare();
    } catch (err) {
      return sendError(res, 502, `Playlist non disponibile: ${err.message}`);
    }
    if (this.uncacheable) {
      res.writeHead(302, { Location: this.url, 'Cache-Control': 'no-store', ...CORS });
      return res.end();
    }
    this.startBackground();
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store', ...CORS });
    res.end(req.method === 'HEAD' ? undefined : this.playlist);
  }

  /** Un segmento, una chiave o l'init: dal disco, o scaricato al momento */
  async serveResource(req, res, type, index) {
    this.acquire();
    res.once('close', () => this.release());

    const r = this.resources.find((x) => x.type === type && x.index === index);
    if (!r) return sendError(res, 404, 'Segmento inesistente');
    if (type === 'seg') this.noteServed(index);

    try {
      await this.fetchResource(r);
    } catch (err) {
      console.warn(`[ephemeral] ${this.token}: ${type} ${index}: ${err.message}`);
      return sendError(res, 502, 'Segmento non disponibile');
    }
    this.startBackground();

    res.writeHead(200, {
      'Content-Type': this.contentTypeFor(r),
      'Content-Length': r.size,
      'Cache-Control': 'no-store',
      ...CORS,
    });
    if (req.method === 'HEAD') return res.end();
    await pipeline(fs.createReadStream(this.fileOf(r)), res).catch(() => {});
  }
}

module.exports = HlsDownload;
