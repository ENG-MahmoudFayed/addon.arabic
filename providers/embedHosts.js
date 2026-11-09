'use strict';

/**
 * embedHosts.js — video dagli host incorporati dai siti (gli iframe dei "server")
 *
 * Gli stessi host compaiono su più siti (Fushaar, CimaClub, Laroza, EgyDead) con domini che
 * cambiano spesso (uqload.is, .vc, .bz): si riconoscono dal nome di secondo livello del
 * dominio o, per gli host che cambiano dominio del tutto, dall'etichetta del server sul sito.
 *   vidara, vidaraa     API JSON in chiaro: POST /api/stream { filecode } → HLS
 *                       (su EgyDead si chiama "Streamix")
 *   mixdrop, mxdrop     MP4 in MDCore.wurl, nello script compresso dal packer
 *   host XFS (uqload…)  URL HLS o MP4 nella configurazione del player JW, in chiaro o nel
 *                       packer, decodificato senza eseguire codice della pagina
 * Esclusi, verificati a novembre 2026: doodstream e rubyvidhub (verifica di Cloudflare),
 * cybervynx, StreamHG (hgcloud) e byse* (player JavaScript offuscato), MegaMax (app che
 * chiede la sorgente solo dai domini autorizzati), abyss (sorgente codificata), upzur e
 * streamhls (nessun URL nella pagina), voe (bloccato: il DNS porta alla pagina di blocco
 * dell'operatore, con un certificato scaduto).
 *
 * Ogni flusso viene provato come lo chiederebbe un player, senza Referer né User-Agent del
 * browser; se il CDN lo rifiuta, di nuovo con gli header della pagina del player. Il
 * Referer giusto è quello dell'host (https://mp5.okhd.site/), non del sito che lo incorpora:
 * con il Referer del sito okhd risponde 403 come senza header.
 *
 * Ogni richiesta: certificati non verificati, timeout rigido di 6 s corpo compreso, nuovi
 * tentativi solo sugli errori DNS.
 */

const https = require('https');
const axios = require('axios');
const { USER_AGENT } = require('../akwamSearch');
const { unpackScripts, qualityLabel } = require('./scrapingHelpers');
const ephemeralCache = require('../streaming/ephemeralCache');
const { recordLatency } = require('../streaming/linkStats');
const { withDnsRetry } = require('../dnsRetry');

// Tempo massimo di ogni richiesta, corpo della risposta compreso
const REQUEST_TIMEOUT_MS = 6000;

// Byte letti dall'inizio di un MP4 per la risoluzione: nei file "faststart" il box tkhd
// della traccia video è nei primi KB
const MP4_HEAD_BYTES = 64 * 1024;

// Server dello stesso host provati insieme: le 9 copie di un episodio su Mixdrop aperte in
// parallelo ricevono HTTP 429. Host diversi partono comunque tutti insieme
const PER_HOST_PARALLEL = 3;

const HLS_URL_RE = /https?:\/\/[^"'\s\\]+\.m3u8(?:\?[^"'\s\\]*)?/;
const MP4_URL_RE = /https?:\/\/[^"'\s\\]+\.mp4(?:\?[^"'\s\\]*)?/;

// MDCore.wurl="//<host>.mxcontent.net/v2/<file>.mp4?s=…&e=…"
const MIXDROP_URL_RE = /MDCore\.wurl\s*=\s*"([^"]+)"/;

// Pagine di errore, con stato 200, quando l'host ha tolto il file
const REMOVED_RE = /no longer available|has been deleted|file was deleted|can't find the (?:video|file)/i;

// Certificati non verificati: vale solo per le richieste dei provider che usano questo modulo
const client = axios.create({
  httpsAgent: new https.Agent({ rejectUnauthorized: false, keepAlive: true }),
  timeout: REQUEST_TIMEOUT_MS,
});

// ─── Richieste ───────────────────────────────────────────────────────────────

/**
 * Richiesta HTTP con timeout rigido (quello di axios copre solo l'attesa degli header, il
 * segnale anche il corpo) e nuovi tentativi sugli errori DNS. Nessun ripiego sul browser
 * se Cloudflare chiede la verifica.
 * @param {string} url
 * @param {import('axios').AxiosRequestConfig & {asPlayer?: boolean}} [options]
 *   asPlayer: senza User-Agent del browser, come la richiesta di un player
 * @returns {Promise<import('axios').AxiosResponse>}
 */
async function request(url, { asPlayer = false, headers = {}, ...options } = {}) {
  const { host } = new URL(url);
  const browserHeaders = asPlayer ? {} : { 'User-Agent': USER_AGENT, 'Accept-Language': 'ar,en;q=0.9' };
  let res;
  try {
    res = await withDnsRetry(() =>
      client.request({
        url,
        ...options,
        headers: { ...browserHeaders, ...headers },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }),
    );
  } catch (err) {
    // Una risposta in streaming non letta terrebbe occupata la connessione
    err.response?.data?.destroy?.();
    // axios segnala l'interruzione come "canceled": nel log serve sapere che è un timeout
    if (err.code === 'ERR_CANCELED' || err.code === 'ECONNABORTED') {
      throw new Error(`nessuna risposta da ${host} entro ${REQUEST_TIMEOUT_MS} ms`);
    }
    if (err.response) throw new Error(`HTTP ${err.response.status} da ${host}`);
    throw err;
  }
  if (res.headers['cf-mitigated'] === 'challenge') throw new Error(`verifica Cloudflare su ${host}`);
  return res;
}

// Origine della pagina dopo i rimandi (mixdrop.ps → mxdrop.click): è il Referer che vuole il CDN
function finalOrigin(res, fallbackUrl) {
  return `${new URL(res.request?.res?.responseUrl || fallbackUrl).origin}/`;
}

// ─── Host ────────────────────────────────────────────────────────────────────

// Vidaraa, Vidara: il player chiede l'URL a un'API JSON; qui si fa la stessa richiesta
async function resolveVidara(embedUrl) {
  const { origin, pathname } = new URL(embedUrl);
  const filecode = pathname.split('/').filter(Boolean).pop();
  const { data } = await request(`${origin}/api/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Referer: embedUrl },
    data: { filecode, device: 'web', codecs: {} },
  });
  if (!data?.streaming_url) throw new Error('URL del video non trovato');
  return { url: data.streaming_url, referer: `${origin}/` };
}

// Mixdrop: l'URL dell'MP4 è nella configurazione del player, compressa dal packer
async function resolveMixdrop(embedUrl, siteReferer) {
  const res = await request(embedUrl, { headers: { Referer: siteReferer }, responseType: 'text' });
  const wurl = unpackScripts(res.data)
    .map((code) => MIXDROP_URL_RE.exec(code)?.[1])
    .find(Boolean);
  if (!wurl) throw new Error(REMOVED_RE.test(res.data) ? "file rimosso dall'host" : 'URL del video non trovato');
  return { url: wurl.startsWith('//') ? `https:${wurl}` : wurl, referer: finalOrigin(res, embedUrl) };
}

// Host XFS: l'URL è nella configurazione del player JW, in chiaro o nello script compresso
async function resolvePlayerConfig(embedUrl, siteReferer) {
  const res = await request(embedUrl, { headers: { Referer: siteReferer }, responseType: 'text' });
  const code = [res.data, ...unpackScripts(res.data)].join('\n');
  // Prima l'URL: la pagina di un file valido può contenere il testo dell'errore nei template
  const url = HLS_URL_RE.exec(code)?.[0] || MP4_URL_RE.exec(code)?.[0];
  if (!url) throw new Error(REMOVED_RE.test(res.data) ? "file rimosso dall'host" : 'URL del video non trovato');
  return { url, referer: finalOrigin(res, embedUrl) };
}

// Chiave: nome di secondo livello del dominio dell'embed ("mp5.okhd.site" → "okhd")
const RESOLVERS = {
  vidara: resolveVidara,
  vidaraa: resolveVidara,
  mixdrop: resolveMixdrop,
  mxdrop: resolveMixdrop,
  uqload: resolvePlayerConfig,
  dhtpre: resolvePlayerConfig,
  vibuxer: resolvePlayerConfig,
  okhd: resolvePlayerConfig,
  film77: resolvePlayerConfig,
  vidmoly: resolvePlayerConfig,
  luluvdo: resolvePlayerConfig,
  luluvid: resolvePlayerConfig,
  vidoba: resolvePlayerConfig,
  vidspeed: resolvePlayerConfig,
  anafast: resolvePlayerConfig,
  mp4plus: resolvePlayerConfig,
  morencius: resolvePlayerConfig,
};

// Host che cambiano dominio del tutto: si riconoscono dall'etichetta del server sul sito
// (EgyDead: "EarnVids" su morencius.com, a novembre 2026)
const LABEL_RESOLVERS = {
  earnvids: resolvePlayerConfig,
};

function hostKey(embedUrl) {
  const labels = new URL(embedUrl).hostname.toLowerCase().split('.');
  return labels.length > 1 ? labels[labels.length - 2] : labels[0];
}

// Estrazione adatta al server: per dominio, altrimenti per etichetta; null se non gestito
function resolverFor(embedUrl, name = '') {
  try {
    return RESOLVERS[hostKey(embedUrl)] || LABEL_RESOLVERS[name.trim().toLowerCase()] || null;
  } catch {
    return null;
  }
}

/** @returns {boolean} se l'host dell'embed (o l'etichetta del server) è tra quelli gestiti */
function isSupportedEmbed(embedUrl, name) {
  return Boolean(resolverFor(embedUrl, name));
}

/** Nome da mostrare per un host senza etichetta sul sito: "mp5.okhd.site" → "Okhd" */
function hostName(embedUrl) {
  const key = hostKey(embedUrl);
  return key.charAt(0).toUpperCase() + key.slice(1);
}

// ─── Verifica dei flussi ─────────────────────────────────────────────────────

function firstUri(playlist, baseUrl) {
  const line = String(playlist).split('\n').find((l) => l.trim() && !l.startsWith('#'));
  return line ? new URL(line.trim(), baseUrl).href : null;
}

/**
 * Playlist master, playlist della variante e primo segmento: alcuni CDN accettano la
 * playlist senza header e rifiutano i segmenti.
 * @returns {Promise<{quality: string, size: null}>} quality: risoluzione massima, "HLS" se non indicata
 */
async function probeHls(url, options) {
  const { data: master } = await request(url, { ...options, responseType: 'text' });
  if (!String(master).startsWith('#EXTM3U')) throw new Error('la risposta non è una playlist HLS');

  const variantUrl = master.includes('#EXT-X-STREAM-INF') ? firstUri(master, url) : url;
  const variant = variantUrl === url ? master : (await request(variantUrl, { ...options, responseType: 'text' })).data;
  const segmentUrl = firstUri(variant, variantUrl);
  if (segmentUrl) {
    const segment = await request(segmentUrl, {
      ...options,
      headers: { ...options.headers, Range: 'bytes=0-187' },
      responseType: 'stream',
    });
    segment.data.destroy();
  }

  const labels = [...master.matchAll(/RESOLUTION=(\d+)x(\d+)/g)].map(([, width, height]) =>
    qualityLabel(Number(width), Number(height)),
  );
  const best = labels.sort((a, b) => parseInt(b, 10) - parseInt(a, 10))[0];
  return { quality: best || 'HLS', size: null };
}

/**
 * Larghezza e altezza della traccia video dal primo box tkhd con dimensioni (quello
 * dell'audio le ha a zero). Sono in virgola fissa 16.16, a 76 byte dall'inizio del
 * contenuto nella versione 0 del box e a 88 nella versione 1.
 * @param {Buffer} head - Primi byte del file
 * @returns {{width: number, height: number}|null}
 */
function readMp4Resolution(head) {
  for (let i = head.indexOf('tkhd'); i !== -1; i = head.indexOf('tkhd', i + 4)) {
    const offset = i + (head[i + 4] === 1 ? 92 : 80);
    if (offset + 8 > head.length) break;
    const width = head.readUInt32BE(offset) >>> 16;
    const height = head.readUInt32BE(offset + 4) >>> 16;
    if (width && height) return { width, height };
  }
  return null;
}

/**
 * Primi byte dell'MP4: tipo, dimensione e risoluzione. Legge al massimo MP4_HEAD_BYTES
 * anche se il CDN ignora il Range.
 * @returns {Promise<{quality: string, size: number|null}>} quality "MP4" se non si legge
 */
async function probeMp4(url, options) {
  const res = await request(url, {
    ...options,
    headers: { ...options.headers, Range: `bytes=0-${MP4_HEAD_BYTES - 1}` },
    responseType: 'stream',
  });
  const type = String(res.headers['content-type'] || '');
  if (!/^video\//i.test(type) && type !== 'application/octet-stream') {
    res.data.destroy();
    throw new Error(`il CDN ha risposto ${type || 'senza tipo'} invece del video`);
  }

  const chunks = [];
  let length = 0;
  // Uscire dal ciclo chiude la connessione: il resto del file non viene scaricato
  for await (const chunk of res.data) {
    chunks.push(chunk);
    length += chunk.length;
    if (length >= MP4_HEAD_BYTES) break;
  }

  const size =
    Number(/\/(\d+)$/.exec(res.headers['content-range'] || '')?.[1]) ||
    Number(res.headers['content-length']) ||
    null;
  const resolution = readMp4Resolution(Buffer.concat(chunks));
  return { size, quality: resolution ? qualityLabel(resolution.width, resolution.height) : 'MP4' };
}

/**
 * Prova il flusso senza header, come un player; se il CDN lo rifiuta (4xx, pagina al posto
 * del video), con Referer e User-Agent della pagina del player.
 * @returns {Promise<{quality: string, size: number|null, headers: object|null}>}
 *   headers: null se il flusso parte senza header, altrimenti quelli da passare al player
 */
async function probeStream(url, referer) {
  const probe = /\.m3u8(?:[?#]|$)/i.test(url) ? probeHls : probeMp4;
  // Durata del controllo riuscito: index.js mette prima i server più rapidi
  const timed = async (options) => {
    const startedAt = Date.now();
    const result = await probe(url, options);
    recordLatency(url, Date.now() - startedAt);
    return result;
  };

  try {
    return { ...(await timed({ asPlayer: true, headers: {} })), headers: null };
  } catch (err) {
    // Timeout, DNS, Cloudflare: con gli header non cambierebbe nulla
    if (!/^HTTP 4|invece del video|non è una playlist/.test(err.message)) throw err;
  }
  const headers = { Referer: referer, 'User-Agent': USER_AGENT };
  return { ...(await timed({ headers })), headers };
}

// ─── API per i provider ──────────────────────────────────────────────────────

/**
 * Estrae e verifica il video di ogni server: host diversi in parallelo, lo stesso host al
 * massimo PER_HOST_PARALLEL alla volta. Un server che non risponde, ha il file rimosso o un
 * flusso rifiutato viene solo contato tra i fallimenti.
 * @param {Array<{name: string, url: string}>} servers - Nell'ordine del sito
 * @param {string} siteReferer - Pagina del sito che incorpora i player
 * @returns {Promise<{files: object[], failures: Array<{name: string, error: Error}>}>}
 *   files: { server, url, quality, size, headers } nell'ordine dei server
 */
async function resolveServers(servers, siteReferer) {
  const supported = servers.filter((s) => isSupportedEmbed(s.url, s.name));

  const resolveOne = async ({ name, url }) => {
    const stream = await resolverFor(url, name)(url, siteReferer);
    return { server: name, url: stream.url, ...(await probeStream(stream.url, stream.referer)) };
  };

  // Posizioni dei server raggruppate per host, nell'ordine del sito
  const byHost = new Map();
  supported.forEach(({ url }, i) => {
    const key = hostKey(url);
    if (!byHost.has(key)) byHost.set(key, []);
    byHost.get(key).push(i);
  });

  const results = new Array(supported.length);
  await Promise.all(
    [...byHost.values()].map(async (positions) => {
      let next = 0;
      const worker = async () => {
        while (next < positions.length) {
          const i = positions[next++];
          results[i] = await resolveOne(supported[i]).then(
            (value) => ({ status: 'fulfilled', value }),
            (reason) => ({ status: 'rejected', reason }),
          );
        }
      };
      await Promise.all(Array.from({ length: Math.min(PER_HOST_PARALLEL, positions.length) }, worker));
    }),
  );

  const files = [];
  const failures = [];
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') files.push(result.value);
    else failures.push({ name: supported[i].name, error: result.reason });
  });
  return { files, failures };
}

/**
 * Al massimo `perQuality` file per qualità, prima quelli che partono senza header (vanno
 * su ogni player), poi nell'ordine del sito. Senza risoluzione leggibile, uno per dimensione.
 */
function selectFiles(files, perQuality = Infinity) {
  const ordered = [...files].sort((a, b) => Number(Boolean(a.headers)) - Number(Boolean(b.headers)));
  const counts = new Map();
  return ordered.filter((file) => {
    const key = file.quality === 'MP4' && file.size ? file.size : file.quality;
    const count = counts.get(key) || 0;
    counts.set(key, count + 1);
    return count < perQuality;
  });
}

function formatSize(bytes) {
  return bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(1)} GB` : `${Math.round(bytes / 1048576)} MB`;
}

/**
 * Oggetti stream Stremio, due per file:
 *   "via server"    il server scarica il video (MP4 o HLS) e lo serve al player: va su ogni
 *                   player anche se il CDN vuole header, e si riprende quando si vuole senza
 *                   riscaricare (vedi streaming/ephemeralCache.js)
 *   "link diretto"  il CDN, con proxyHeaders se li richiede
 * @param {object[]} files - Da resolveServers/selectFiles
 * @param {{source: string, type: string, id: string}} options - id: ID di Stremio del
 *   contenuto, per riconoscere lo stesso video tra una ricerca e l'altra
 */
function toStreams(files, { source, type, id }) {
  const streams = [];
  for (const { server, url, quality, size, headers } of files) {
    const name = `${quality} - ${source}`;
    const details = size ? ` · ${formatSize(size)}` : '';
    // Stesso server e stesso tipo di link tra un episodio e il successivo
    const binge = (kind) =>
      type === 'series' ? { bingeGroup: `${source}-${server}-${kind}`.toLowerCase() } : {};

    // Il link del CDN cambia a ogni ricerca: la key riconosce lo stesso video, così il
    // download già fatto (o a metà) si ritrova
    const cachedUrl = ephemeralCache.createStreamUrl(url, headers || {}, {
      key: `${source}|${id}|${server}|${quality}`,
    });
    if (cachedUrl) {
      streams.push({
        name,
        title: `${server} · via server${details}`,
        url: cachedUrl,
        behaviorHints: { notWebReady: true, ...binge('cache') },
      });
    }
    streams.push({
      name,
      title: `${server}${cachedUrl ? ' · link diretto' : ''}${details}`,
      url,
      behaviorHints: {
        notWebReady: true,
        ...(headers && { proxyHeaders: { request: headers } }),
        ...binge('direct'),
      },
    });
  }
  return streams;
}

module.exports = { request, isSupportedEmbed, hostName, resolveServers, selectFiles, toStreams };
