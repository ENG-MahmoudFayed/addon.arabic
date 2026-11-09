'use strict';

/**
 * mp4Download.js — un file video (MP4, MKV…) scaricato sul server e servito al player
 *
 * Il file si scarica a blocchi da CHUNK_SIZE con CONNECTIONS connessioni in parallelo, a
 * partire dal punto in cui si sta guardando: molti CDN limitano la banda per connessione
 * (Akwam: 0,11 MB/s con una, 0,56 MB/s con quattro, novembre 2026), meno di quanto serve
 * a un 1080p. Un salto nel video sposta lì i blocchi successivi. Il download continua
 * anche senza player collegati, fino alla fine del file: riprendendo più tardi, il video
 * arriva dal disco. Un download interrotto (riavvio, CDN irraggiungibile) riprende dai
 * blocchi mancanti, con il link più recente del provider.
 * Con un CDN che non accetta i Range il file si scarica in ordine con una connessione sola.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { EventEmitter, once } = require('events');
const { pipeline } = require('stream/promises');
const CacheItem = require('./cacheItem');
const { cdn } = require('./cdnClient');
const { CORS, VIDEO_TYPES, sendError, parseRange, formatMB } = require('./httpUtils');
const { withDnsRetry } = require('../dnsRetry');

// Blocchi piccoli: il blocco su cui sta il player si legge mentre arriva, ma il successivo
// è pronto solo quando finisce, e a 0,1 MB/s 2 MB sono 20 s
const CHUNK_SIZE = 2 * 1024 * 1024;
const CONNECTIONS = 4;

const READ_CHUNK = 256 * 1024;

// Ogni quanti blocchi completati si salva lo stato e si controlla lo spazio su disco
const CHECKPOINT_CHUNKS = 16;

// Errori di fila prima di fermare il download (ogni blocco fallito torna in coda)
const MAX_CONSECUTIVE_FAILURES = 6;

// Dopo un errore il download non riparte subito: ogni richiesta del player lo ritenterebbe
const RETRY_AFTER_FAILURE_MS = 10000;

// "Visto fino alla fine": letti byte oltre il 97% del file, dopo averne letto almeno metà.
// La metà esclude il player che all'avvio legge la fine del file per trovare l'indice
const END_FRACTION = 0.97;
const WATCHED_FRACTION = 0.5;

class Mp4Download extends CacheItem {
  constructor(store, data) {
    super(store, { ...data, kind: 'mp4' });
    this.file = path.join(this.dir, 'video');
    this.totalSize = data.totalSize ?? null; // byte del file; null finché il CDN non risponde
    this.complete = Boolean(data.complete);
    this.contentType = data.contentType || null;
    this.rangeSupported = data.rangeSupported ?? null;
    this.servedBytes = data.servedBytes || 0;
    this.maxServedEnd = data.maxServedEnd || 0;
    // Un byte per blocco: 1 se il blocco è tutto sul disco
    this.chunkDone = data.chunks ? Buffer.from(data.chunks, 'base64') : null;
    this.fileLength = data.fileLength || 0; // il file sul disco arriva fin qui (blocchi sparsi)

    this.progress = new Map(); // blocco in download → byte già scritti dal suo inizio
    this.active = new Set(); // blocchi assegnati a una connessione
    this.workers = 0;
    this.playhead = 0; // byte richiesto dal player: i blocchi si scaricano da qui in avanti
    this.uncacheable = false; // il CDN non indica la dimensione: si passa sempre dal CDN
    this.downloading = false;
    this.stopping = false;
    this.failures = 0;
    this.failedAt = 0;
    this.ready = null;
    this.abort = null;
    this.handle = null; // file aperto in scrittura, condiviso dalle connessioni

    // 'update' a ogni blocco scritto e a ogni cambio di stato: lo attendono i lettori
    this.events = new EventEmitter();
    this.events.setMaxListeners(0);
  }

  get diskBytes() {
    return this.fileLength;
  }

  get isDownloading() {
    return this.downloading;
  }

  get chunkCount() {
    return Math.ceil(this.totalSize / CHUNK_SIZE);
  }

  dataMeta() {
    const { totalSize, complete, contentType, rangeSupported, servedBytes, maxServedEnd, fileLength } = this;
    return {
      totalSize,
      complete,
      contentType,
      rangeSupported,
      servedBytes,
      maxServedEnd,
      fileLength,
      chunks: this.chunkDone?.toString('base64') ?? null,
    };
  }

  /** Dopo un riavvio: i blocchi a metà si riscaricano, e senza file si riparte da zero */
  restore() {
    let onDisk = 0;
    try {
      onDisk = fs.statSync(this.file).size;
    } catch {
      // nessun file
    }
    // Mappa dei blocchi assente o di un'altra dimensione dei blocchi: non è affidabile
    if (onDisk === 0 || !this.chunkDone || (this.totalSize && this.chunkDone.length !== this.chunkCount)) {
      this.chunkDone = this.totalSize ? Buffer.alloc(this.chunkCount) : null;
      this.complete = false;
      this.fileLength = 0;
    }
    this.complete = this.complete && this.chunkDone?.every((b) => b === 1);
  }

  onUpstreamChanged() {
    this.failedAt = 0; // link nuovo: si può ritentare subito
  }

  notify() {
    this.events.emit('update');
  }

  chunkStart(i) {
    return i * CHUNK_SIZE;
  }

  chunkEnd(i) {
    return Math.min((i + 1) * CHUNK_SIZE, this.totalSize) - 1;
  }

  /** Byte disponibili sul disco senza interruzioni a partire da pos */
  available(pos) {
    if (this.complete) return this.totalSize - pos;
    if (!this.chunkDone) return 0;
    let p = pos;
    while (p < this.totalSize) {
      const i = Math.floor(p / CHUNK_SIZE);
      if (this.chunkDone[i]) {
        p = this.chunkEnd(i) + 1;
        continue;
      }
      const reached = this.chunkStart(i) + (this.progress.get(i) || 0);
      if (reached > p) p = reached;
      break;
    }
    return p - pos;
  }

  /** Prossimo blocco da scaricare: il primo mancante dal punto di visione in avanti */
  nextChunk() {
    const count = this.chunkCount;
    const from = Math.floor(this.playhead / CHUNK_SIZE);
    for (let k = 0; k < count; k++) {
      const i = (from + k) % count;
      if (!this.chunkDone[i] && !this.active.has(i)) return i;
    }
    return null;
  }

  /**
   * Avvia (o riprende) il download se serve e c'è posto.
   * @returns {Promise|null} promessa risolta quando si conosce il file (dimensione, tipo);
   *   null se il download non parte (completo, in attesa dopo un errore, nessuno slot)
   */
  ensureDownload() {
    if (this.complete || this.uncacheable || this.destroyed) return null;
    if (this.downloading) return this.ready;
    if (this.failedAt && Date.now() - this.failedAt < RETRY_AFTER_FAILURE_MS) return null;
    if (!this.store.requestSlot(this)) return null;
    this.ready = this.start();
    this.ready.catch(() => {}); // l'errore arriva a chi attende ready
    return this.ready;
  }

  request(range) {
    return withDnsRetry(() =>
      cdn.get(this.url, {
        headers: { ...this.headers, Range: range, 'Accept-Encoding': 'identity' },
        signal: AbortSignal.any([this.abort.signal, this.lifeAbort.signal]),
        validateStatus: (status) => status === 200 || status === 206,
      }),
    );
  }

  async start() {
    this.downloading = true;
    this.stopping = false;
    this.failures = 0;
    this.abort = new AbortController();

    // Il primo blocco mancante fa anche da prova: dimensione, tipo, supporto ai Range
    const first = this.totalSize ? this.nextChunk() : 0;
    let response;
    try {
      response = await this.request(
        this.totalSize ? `bytes=${this.chunkStart(first)}-${this.chunkEnd(first)}` : `bytes=0-${CHUNK_SIZE - 1}`,
      );
    } catch (err) {
      throw this.fail(err);
    }
    if (!this.downloading) {
      response.data.destroy(); // messo in pausa mentre si aspettava il CDN
      return;
    }

    const type = String(response.headers['content-type'] || '');
    if (/^text\/html/i.test(type)) {
      response.data.destroy();
      throw this.fail(new Error('il CDN ha risposto con una pagina HTML invece del video'));
    }
    const partial = response.status === 206;
    const rangeMatch = /bytes (\d+)-\d+\/(\d+)/.exec(response.headers['content-range'] || '');
    const total = Number(partial ? rangeMatch?.[2] : response.headers['content-length']);
    // Senza dimensione non si possono servire i Range: le richieste vanno dirette al CDN
    if (!total) {
      response.data.destroy();
      this.downloading = false;
      this.uncacheable = true;
      return;
    }
    if (this.totalSize && total !== this.totalSize) {
      response.data.destroy();
      this.chunkDone = null;
      this.totalSize = null;
      throw this.fail(new Error('sul CDN c\'è un file diverso: il download ripartirà da zero'));
    }

    const isNew = !this.totalSize;
    this.totalSize = total;
    this.rangeSupported = partial;
    this.chunkDone ??= Buffer.alloc(this.chunkCount);
    this.contentType = /^(video|audio)\//i.test(type) ? type : VIDEO_TYPES[this.ext] || 'application/octet-stream';
    // Con la dimensione nota si fa posto subito, invece di accorgersene a metà download
    this.store.makeRoom(this, total - this.fileLength);
    this.handle ??= await fsp.open(this.file, fs.existsSync(this.file) ? 'r+' : 'w+');

    const missing = this.chunkDone.reduce((n, b) => n + (b ? 0 : 1), 0);
    console.log(
      isNew
        ? `[ephemeral] ${this.token}: download avviato (${formatMB(total)}, ${partial ? `${CONNECTIONS} connessioni` : 'una connessione, il CDN non accetta i Range'})`
        : `[ephemeral] ${this.token}: download ripreso, mancano ${formatMB(Math.min(missing * CHUNK_SIZE, total))} su ${formatMB(total)}`,
    );
    this.saveSync();

    if (!partial) {
      // CDN senza Range: questa risposta è il file intero, letto in ordine
      this.chunkDone.fill(0);
      this.runWorker(0, response, true);
      return;
    }
    const startAt = rangeMatch ? Math.floor(Number(rangeMatch[1]) / CHUNK_SIZE) : first;
    this.runWorker(startAt, response);
    for (let k = 1; k < CONNECTIONS; k++) this.runWorker();
  }

  /**
   * Una connessione: scarica blocchi finché ce ne sono. firstChunk/response: il primo blocco
   * già richiesto (prova o richiesta prioritaria del player).
   */
  async runWorker(firstChunk = null, firstResponse = null, wholeFile = false) {
    this.workers++;
    let chunk = firstChunk;
    let response = firstResponse;
    try {
      while (this.downloading && !this.destroyed) {
        if (chunk === null) chunk = this.nextChunk();
        if (chunk === null) break;
        this.active.add(chunk);
        try {
          await this.downloadChunk(chunk, response, wholeFile);
          this.failures = 0;
        } catch (err) {
          if (!this.downloading) break;
          if (++this.failures >= MAX_CONSECUTIVE_FAILURES) {
            this.fail(err);
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 500 * this.failures));
        } finally {
          this.active.delete(chunk);
          this.progress.delete(chunk);
        }
        // Una connessione in più aperta per un salto (prioritize) si chiude dopo il suo blocco
        if (wholeFile || this.workers > CONNECTIONS) break;
        chunk = null;
        response = null;
      }
    } finally {
      this.workers--;
      if (this.workers === 0) this.onWorkersDone();
    }
  }

  async downloadChunk(i, response, wholeFile) {
    response ??= await this.request(`bytes=${this.chunkStart(i)}-${this.chunkEnd(i)}`);
    const start = wholeFile ? 0 : this.chunkStart(i);
    if (!wholeFile) {
      const got = Number(/bytes (\d+)-/.exec(response.headers['content-range'] || '')?.[1]);
      if (response.status !== 206 || got !== start) {
        response.data.destroy();
        throw new Error(`il CDN ha risposto da ${got} invece che da ${start}`);
      }
    }

    let position = start;
    for await (const data of response.data) {
      if (!this.downloading) throw new Error('fermato');
      await this.handle.write(data, 0, data.length, position);
      position += data.length;
      if (position > this.fileLength) this.fileLength = position;
      // File intero letto in ordine: i blocchi si completano lungo la strada
      while (wholeFile && Math.floor(position / CHUNK_SIZE) > i) this.markDone(i++);
      this.progress.set(i, position - this.chunkStart(i));
      this.notify();
    }
    const expectedEnd = wholeFile ? this.totalSize : this.chunkEnd(i) + 1;
    if (position !== expectedEnd) throw new Error(`blocco incompleto: ${position} di ${expectedEnd} byte`);
    this.markDone(i);
  }

  markDone(i) {
    if (this.chunkDone[i]) return;
    this.chunkDone[i] = 1;
    this.progress.delete(i);
    const done = this.chunkDone.reduce((n, b) => n + b, 0);
    if (done === this.chunkCount) {
      this.complete = true;
      this.downloading = false;
      console.log(`[ephemeral] ${this.token}: download completato (${formatMB(this.totalSize)})`);
      this.saveSync();
    } else if (done % CHECKPOINT_CHUNKS === 0) {
      this.scheduleSave();
      // Spazio esaurito: si ferma solo un download che nessuno sta guardando
      if (!this.store.makeRoom(this) && !this.isWatched) this.pause('spazio esaurito');
    }
    this.notify();
  }

  onWorkersDone() {
    // Nessuna connessione rimasta senza che il file sia completo: si riprova più tardi
    if (this.downloading && !this.complete) this.fail(new Error('connessioni chiuse con blocchi mancanti'));
    this.notify();
  }

  /**
   * Il player aspetta un blocco che nessuna connessione sta scaricando: una connessione in
   * più solo per lui, così un salto nel video non aspetta che le altre finiscano.
   */
  prioritize(pos) {
    this.playhead = pos;
    if (!this.downloading || !this.rangeSupported || !this.handle) return;
    const i = Math.floor(pos / CHUNK_SIZE);
    if (this.chunkDone[i] || this.active.has(i) || this.workers > CONNECTIONS) return;
    this.runWorker(i);
  }

  /** @returns {Error} l'errore ricevuto, da rilanciare */
  fail(err) {
    if (this.destroyed || this.stopping || !this.downloading) return err;
    this.downloading = false;
    this.failedAt = Date.now();
    this.abort?.abort();
    console.warn(`[ephemeral] ${this.token}: download fermo a ${formatMB(this.fileLength)}: ${err.message}`);
    this.scheduleSave();
    this.notify();
    return err;
  }

  /** Ferma il download tenendo i blocchi scaricati: riprenderà alla prossima richiesta */
  pause(reason) {
    if (!this.downloading) return;
    this.stopping = true;
    this.downloading = false;
    this.abort?.abort();
    console.log(`[ephemeral] ${this.token}: download in pausa (${reason})`);
    this.scheduleSave();
    this.notify();
  }

  async stop() {
    this.pause('arresto');
    while (this.workers > 0) await once(this.events, 'update');
    await this.handle?.close().catch(() => {});
    this.handle = null;
  }

  /** Lettura per il player: registra quanto è stato visto, per capire quando è finito */
  noteServed(end, bytes) {
    this.servedBytes += bytes;
    if (end > this.maxServedEnd) this.maxServedEnd = end;
    if (
      !this.finished &&
      this.totalSize &&
      this.servedBytes >= WATCHED_FRACTION * this.totalSize &&
      this.maxServedEnd >= END_FRACTION * this.totalSize
    ) {
      this.markFinished();
    }
  }

  async serve(req, res, signal) {
    this.acquire();
    res.once('close', () => this.release());

    const range0 = /^bytes=(\d+)-/.exec(req.headers.range || '');
    if (!this.complete) {
      if (range0) this.playhead = Number(range0[1]);
      const ready = this.ensureDownload();
      if (ready) {
        try {
          await ready;
        } catch {
          if (!this.totalSize) return sendError(res, 502, 'Download dalla sorgente non riuscito');
        }
      }
      if (signal.aborted) return;
      // Dimensione ignota o nessun download possibile: si passa dal CDN senza salvare
      if (this.uncacheable || !this.totalSize) return this.proxyDirect(req, res, signal);
    }

    const size = this.totalSize;
    const range = parseRange(req.headers.range, size);
    if (range === false) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}`, ...CORS });
      return res.end();
    }
    const { start, end } = range || { start: 0, end: size - 1 };

    // Tratto non ancora sul disco e download fermo (nessuno slot, errore): arriva dal CDN.
    // Un CDN senza Range manderebbe il file dall'inizio, quindi lì si aspetta il download
    if (!this.complete && !this.downloading && this.available(start) === 0 && (this.rangeSupported || start === 0)) {
      return this.proxyDirect(req, res, signal);
    }

    const headers = {
      'Content-Type': this.contentType,
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      ...CORS,
    };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === 'HEAD') return res.end();
    await this.pipeFromFile(res, start, end, signal);
  }

  /**
   * Invia i byte [start, end] dal file; dove i blocchi non sono ancora arrivati li attende
   * (e li fa scaricare per primi). Se il download si ferma, chiude la risposta: il player
   * richiederà il resto, che a quel punto arriva dal CDN.
   */
  async pipeFromFile(res, start, end, signal) {
    let file;
    try {
      let position = start;
      while (position <= end) {
        signal.throwIfAborted();

        const available = this.available(position);
        if (available === 0) {
          if (!this.downloading && !this.ensureDownload()) throw new Error('download fermo');
          this.prioritize(position);
          await once(this.events, 'update', { signal });
          continue;
        }

        file ??= await fsp.open(this.file, 'r');
        const length = Math.min(READ_CHUNK, end - position + 1, available);
        // Un buffer nuovo per blocco: res.write può tenerlo in coda dopo il ritorno
        const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(length), 0, length, position);
        if (bytesRead === 0) throw new Error(`lettura vuota alla posizione ${position}`);
        position += bytesRead;
        this.playhead = position;
        this.noteServed(position, bytesRead);

        if (!res.write(buffer.subarray(0, bytesRead))) await once(res, 'drain', { signal });
      }
      res.end();
    } catch (err) {
      // Connessione chiusa dal player: succede a ogni salto nel video e allo stop
      if (!signal.aborted) console.warn(`[ephemeral] ${this.token}: ${err.message}`);
      res.destroy();
    } finally {
      await file?.close();
    }
  }

  /** Richiesta girata al CDN senza passare dal disco */
  async proxyDirect(req, res, signal) {
    try {
      const upstream = await withDnsRetry(() =>
        cdn.request({
          url: this.url,
          method: req.method,
          headers: {
            ...this.headers,
            'Accept-Encoding': 'identity',
            ...(req.headers.range && { Range: req.headers.range }),
          },
          signal,
          validateStatus: () => true,
        }),
      );

      const forwarded = { 'Cache-Control': 'no-store', ...CORS };
      for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        if (upstream.headers[name]) forwarded[name] = upstream.headers[name];
      }
      res.writeHead(upstream.status, forwarded);

      // Conta anche questi byte come visti
      let offset = Number(/bytes (\d+)-/.exec(upstream.headers['content-range'] || '')?.[1]) || 0;
      if (upstream.status < 300) {
        upstream.data.on('data', (chunk) => {
          offset += chunk.length;
          this.noteServed(offset, chunk.length);
        });
      }
      await pipeline(upstream.data, res);
    } catch (err) {
      if (signal.aborted) return;
      console.warn(`[ephemeral] ${this.token}: passaggio diretto fallito: ${err.message}`);
      sendError(res, 502, 'Sorgente non raggiungibile');
    }
  }
}

module.exports = Mp4Download;
