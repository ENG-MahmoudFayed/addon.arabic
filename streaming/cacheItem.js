'use strict';

/**
 * cacheItem.js — parte comune dei contenuti scaricati sul server (mp4Download, hlsDownload)
 *
 * Ogni contenuto ha la sua cartella, con i dati e un meta.json che permette di ritrovarlo
 * dopo un riavvio. Quando eliminarlo lo decide il gestore (ephemeralCache.js): visto fino
 * alla fine, non usato da troppo tempo, spazio esaurito.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { formatMB } = require('./httpUtils');

// I metadati si salvano al più ogni tanto: un download cambia stato di continuo
const SAVE_DELAY_MS = 5000;

// Richiesto da poco = in visione: un player HLS chiede un segmento alla volta, e tra una
// richiesta e l'altra non resta aperta nessuna connessione
const WATCHING_WINDOW_MS = 60 * 1000;

class CacheItem {
  /**
   * @param {{requestSlot: Function, makeRoom: Function}} store - Il gestore, ephemeralCache.js
   * @param {object} data - Campi di meta.json, più dir
   */
  constructor(store, data) {
    this.store = store;
    this.kind = data.kind;
    this.key = data.key;
    this.token = data.token;
    this.dir = data.dir;
    this.url = data.url;
    this.headers = data.headers || {};
    this.ext = data.ext || '';
    this.createdAt = data.createdAt || Date.now();
    this.lastAccess = data.lastAccess || Date.now();
    this.finished = Boolean(data.finished);

    this.clients = 0;
    this.destroyed = false;
    this.saveTimer = null;
    // Interrompe le richieste in corso quando il contenuto viene eliminato
    this.lifeAbort = new AbortController();
  }

  get isWatched() {
    return this.clients > 0 || Date.now() - this.lastAccess < WATCHING_WINDOW_MS;
  }

  touch() {
    this.lastAccess = Date.now();
    this.scheduleSave();
  }

  acquire() {
    this.clients++;
    this.touch();
  }

  release() {
    this.clients = Math.max(0, this.clients - 1);
    this.touch();
  }

  /** Link del CDN più recente, dal provider: serve a riprendere un download interrotto */
  update(url, headers = {}) {
    if (url === this.url && JSON.stringify(headers) === JSON.stringify(this.headers)) return;
    this.url = url;
    this.headers = headers;
    this.onUpstreamChanged();
    this.scheduleSave();
  }

  onUpstreamChanged() {}

  /** Da eliminare: visto fino alla fine e fermo da finishedGraceMs, oppure fermo da ttlMs */
  isExpired(now, { ttlMs, finishedGraceMs }) {
    if (this.clients > 0) return false;
    return now - this.lastAccess > (this.finished ? finishedGraceMs : ttlMs);
  }

  markFinished() {
    if (this.finished) return;
    this.finished = true;
    console.log(`[ephemeral] ${this.token}: visto fino alla fine, verrà eliminato a breve`);
    this.scheduleSave();
  }

  scheduleSave() {
    if (this.destroyed || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.saveSync(), SAVE_DELAY_MS);
    this.saveTimer.unref();
  }

  // Scrittura atomica: un meta.json a metà renderebbe il contenuto irrecuperabile
  saveSync() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.destroyed) return;
    const file = path.join(this.dir, 'meta.json');
    const meta = {
      kind: this.kind,
      key: this.key,
      token: this.token,
      url: this.url,
      headers: this.headers,
      ext: this.ext,
      createdAt: this.createdAt,
      lastAccess: this.lastAccess,
      finished: this.finished,
      ...this.dataMeta(),
    };
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(meta));
      fs.renameSync(`${file}.tmp`, file);
    } catch (err) {
      console.warn(`[ephemeral] ${this.token}: metadati non salvati: ${err.message}`);
    }
  }

  /** Campi propri del tipo di contenuto, da aggiungere a meta.json */
  dataMeta() {
    return {};
  }

  /** Ferma download e letture; da completare nei tipi di contenuto */
  async stop() {}

  get diskBytes() {
    return 0;
  }

  /** Ferma tutto ed elimina la cartella */
  async destroy(reason) {
    if (this.destroyed) return;
    this.destroyed = true;
    clearTimeout(this.saveTimer);
    this.lifeAbort.abort();
    await this.stop();
    const bytes = this.diskBytes;
    await fsp.rm(this.dir, { recursive: true, force: true }).catch((err) => {
      console.warn(`[ephemeral] ${this.token}: impossibile eliminare ${this.dir}: ${err.message}`);
    });
    console.log(`[ephemeral] ${this.token}: eliminato (${reason}, ${formatMB(bytes)})`);
  }
}

module.exports = CacheItem;
