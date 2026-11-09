const BaseProvider = require('./baseProvider');

/**
 * Ricerca e download delle pagine Akwam (fetch, con Puppeteer solo se interviene
 * Cloudflare). akwamSearch.js si trova nella root del progetto.
 */
const {
  searchAkwam,
  fetchAkwamPage,
  decodeEntities,
  AKWAM_BASE,
  USER_AGENT,
} = require('../akwamSearch');
const { resolveArabicTitle } = require('./titleResolver');
const { qualityFromText, searchQueries } = require('./scrapingHelpers');
const ephemeralCache = require('../streaming/ephemeralCache');

const SOURCE_NAME = 'Akwam';

// Regex generica per intercettare URL diretti di file video (.mp4 / .m3u8)
const VIDEO_URL_RE = /(https?:\/\/[^"'\s]+\.(?:mp4|m3u8)(?:[^"'\s]*)?)/gi;

// Riconosce un singolo URL di file video (VIDEO_URL_RE è globale e serve a scorrere l'HTML)
const VIDEO_FILE_RE = /\.(?:mp4|m3u8)(?:[?#]|$)/i;

// Link al player nella pagina di dettaglio, uno per tab di qualità (1080p, 720p, 480p):
// /watch/<file>/<contenuto>/<slug>
const WATCH_LINK_RE = /href="((?:https?:\/\/[^"\/]+)?\/watch\/[^"]+)"/g;

// Episodi nella pagina della stagione, uno per titolo:
// <h2><a href=".../episode/38638/<serie>/الحلقة-3">حلقة 3 : …</a></h2>
const EPISODE_LINK_RE = /<h2\b[^>]*>\s*<a\b[^>]*href="([^"]*\/episode\/\d+[^"]*)"[^>]*>([^<]*)<\/a>/g;

// Ripiego se il markup cambia: qualsiasi link /episode/, anche con HTML al suo interno
const ANY_EPISODE_LINK_RE = /<a\b[^>]*href="([^"]*\/episode\/\d+[^"]*)"[^>]*>([\s\S]*?)<\/a>/g;

// AKWAM_DEBUG=1 (anche in .env) stampa l'elenco degli episodi letto da ogni stagione
const DEBUG = /^(1|true|yes)$/i.test(process.env.AKWAM_DEBUG || '');

// Header da usare nelle richieste / proxy di Stremio
const REQUEST_HEADERS = {
  'User-Agent': USER_AGENT,
  'Referer': AKWAM_BASE + '/',
};

/**
 * Normalizza un URL di Akwam rendendolo assoluto.
 * @param {string} url
 * @returns {string}
 */
function normalizeAkwamUrl(url) {
  if (!url) return '';
  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  if (url.startsWith('/')) return AKWAM_BASE + url;
  return AKWAM_BASE + '/' + url;
}

/**
 * Deduce la risoluzione dal nome del file quando il player non la indica
 * ("Film.2014.1080P.WEB-DL.AKWAM.mp4"). Solo il nome: il resto dell'URL contiene
 * token e hash con cifre a caso.
 * @param {string} url
 * @returns {string}
 */
function guessQuality(url) {
  const fileName = url.split(/[?#]/)[0].split('/').pop();
  return qualityFromText(fileName) || 'SD';
}

/**
 * Estrae i file video da una pagina. Il player di /watch/ li elenca come
 * <source src="…mp4" size="1080">; se il markup cambia si ripiega su una
 * ricerca generica degli URL .mp4/.m3u8 nell'HTML.
 * @param {string} html
 * @returns {Array<{url: string, quality: string}>} File unici, nell'ordine della pagina
 */
function extractSources(html) {
  const sources = [];
  for (const [tag] of html.matchAll(/<source\b[^>]*>/gi)) {
    const src = /\bsrc="([^"]+)"/i.exec(tag)?.[1];
    if (!src || !VIDEO_FILE_RE.test(src)) continue;
    const size = /\bsize="(\d+)"/i.exec(tag)?.[1];
    const url = decodeEntities(src);
    sources.push({ url, quality: size ? `${size}p` : guessQuality(url) });
  }

  if (sources.length === 0) {
    for (const [, url] of html.matchAll(VIDEO_URL_RE)) {
      sources.push({ url, quality: guessQuality(url) });
    }
  }

  // Il frammento va tolto: "…mp4#Intent;package=…" è il link per MX Player, non un file.
  // new URL() rende assoluti i percorsi relativi e codifica gli spazi nei nomi dei file.
  const seen = new Set();
  return sources
    .map((source) => ({ ...source, url: new URL(source.url.split('#')[0], AKWAM_BASE).href }))
    .filter(({ url }) => !seen.has(url) && seen.add(url));
}

/**
 * Dalla pagina di dettaglio apre una pagina /watch/, dove il player elenca i file
 * video. Ogni tab di qualità ha la sua pagina /watch/, ma tutte elencano gli stessi
 * file con token diversi (verificato a novembre 2026: per un film 1080p/720p/480p in
 * ognuna): basta la prima che risponde con delle sorgenti, le altre fanno da riserva.
 * @param {string} detailUrl
 * @returns {Promise<Array<{url: string, quality: string}>>}
 */
async function scrapeSources(detailUrl) {
  const detailHtml = await fetchAkwamPage(detailUrl, { referer: AKWAM_BASE + '/' });

  // La pagina di dettaglio non contiene file video, solo i link al player
  const watchUrls = [
    ...new Set([...detailHtml.matchAll(WATCH_LINK_RE)].map(([, href]) => new URL(decodeEntities(href), AKWAM_BASE).href)),
  ];
  if (watchUrls.length === 0) return extractSources(detailHtml);

  for (const watchUrl of watchUrls) {
    try {
      const sources = extractSources(await fetchAkwamPage(watchUrl, { referer: detailUrl }));
      if (sources.length > 0) return sources;
      console.warn(`[${SOURCE_NAME}] Nessuna sorgente in ${decodeURI(watchUrl)}: provo la pagina successiva`);
    } catch (err) {
      console.warn(`[${SOURCE_NAME}] Pagina del player non disponibile (${err.message}): provo la successiva`);
    }
  }
  return [];
}

// Cifre arabo-indiane e persiane ("حلقة ١١") → cifre ASCII
function toAsciiDigits(str) {
  return str
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/**
 * Numero di un episodio dal testo del link ("حلقة 3", "الحلقة ١١") o, se manca,
 * dallo slug dell'URL ("…/الحلقة-3").
 * @param {string} text
 * @param {string} pathname - Percorso dell'URL già decodificato
 * @returns {number|null}
 */
function parseEpisodeNumber(text, pathname) {
  const number =
    /حلقة\s*(\d+)/.exec(toAsciiDigits(text))?.[1] ||
    /الحلقة-(\d+)/.exec(toAsciiDigits(pathname))?.[1];
  return number ? Number(number) : null;
}

/**
 * Elenco degli episodi di una pagina di stagione, in ordine di pubblicazione.
 * @param {string} html
 * @returns {Array<{url: string, akwamId: number, text: string, number: number|null}>}
 */
function parseEpisodeList(html) {
  // Dagli widget "series-episodes" in poi: l'id compare sia sull'elenco delle stagioni
  // sia su quello degli episodi, che lo segue
  const start = html.indexOf('id="series-episodes"');
  if (start === -1) return [];
  const end = html.indexOf('<footer', start);
  const section = html.slice(start, end === -1 ? undefined : end);

  let links = [...section.matchAll(EPISODE_LINK_RE)];
  if (links.length === 0) links = [...section.matchAll(ANY_EPISODE_LINK_RE)];

  // Un episodio può avere più link (titolo, immagine): vale quello con il testo
  const byId = new Map();
  for (const [, href, rawText] of links) {
    const url = new URL(decodeEntities(href), AKWAM_BASE);
    const akwamId = Number(/\/episode\/(\d+)/.exec(url.pathname)[1]);
    const text = decodeEntities(rawText.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (byId.get(akwamId)?.text) continue;
    const number = parseEpisodeNumber(text, decodeURIComponent(url.pathname));
    byId.set(akwamId, { url: url.href, akwamId, text, number });
  }

  // Akwam mostra prima gli ultimi episodi; l'ID cresce a ogni pubblicazione
  return [...byId.values()].sort((a, b) => a.akwamId - b.akwamId);
}

/**
 * Sceglie l'episodio richiesto: per numero e, solo dove è affidabile, per posizione.
 * @param {Array<{number: number|null}>} episodes - In ordine di pubblicazione
 * @param {number} episode
 * @returns {{entry: object, method: string}|null}
 */
function pickEpisode(episodes, episode) {
  const exact = episodes.find((e) => e.number === episode);
  if (exact) return { entry: exact, method: 'numero esatto' };

  const numbers = episodes.map((e) => e.number).filter((n) => n !== null);

  // Nessun numero leggibile: vale l'ordine di pubblicazione
  if (numbers.length === 0) {
    const entry = episodes[episode - 1];
    return entry ? { entry, method: 'posizione, episodi senza numero' } : null;
  }

  // Numerazione che prosegue da una parte precedente (es. 31…60): se è continua,
  // l'episodio n è il numero (primo + n - 1)
  const first = Math.min(...numbers);
  const continuous =
    numbers.length === episodes.length &&
    new Set(numbers).size === numbers.length &&
    Math.max(...numbers) - first + 1 === numbers.length;
  if (first > 1 && continuous) {
    const entry = episodes.find((e) => e.number === first + episode - 1);
    return entry ? { entry, method: `posizione, numerazione da ${first}` } : null;
  }

  // Numerazione da 1 senza l'episodio richiesto: non è (ancora) su Akwam. La posizione
  // qui darebbe un episodio sbagliato appena nella lista manca un numero
  return null;
}

/**
 * Cerca l'episodio richiesto nella pagina di una stagione.
 * @param {string} seasonUrl - Scheda /series/ della stagione
 * @param {number} episode
 * @returns {Promise<string|null>} URL della pagina /episode/, null se manca
 */
async function findEpisodeUrl(seasonUrl, episode) {
  const html = await fetchAkwamPage(seasonUrl, { referer: AKWAM_BASE + '/' });
  const episodes = parseEpisodeList(html);

  if (DEBUG) {
    console.log(`[${SOURCE_NAME}] ${episodes.length} episodi in ${decodeURI(seasonUrl)}:`);
    episodes.forEach((e, i) => {
      console.log(`[${SOURCE_NAME}]   #${i + 1} numero=${e.number ?? '?'} "${e.text}" ${decodeURI(e.url)}`);
    });
  }

  const picked = pickEpisode(episodes, episode);
  if (!picked) return null;
  console.log(`[${SOURCE_NAME}] Episodio ${episode} → "${picked.entry.text}" (${picked.method})`);
  return picked.entry.url;
}

/**
 * Provider per Akwam.
 * Integra il modulo di ricerca akwamSearch.js e lo stream scraping
 * per restituire flussi video nel formato standard di Stremio.
 */
class AkwamProvider extends BaseProvider {
  constructor() {
    super({
      name: 'Akwam Provider',
      types: ['movie', 'series'],
      // ID IMDb (titolo da TMDB e Cinemeta) e ID TMDB, usati dall'add-on TMDB di Stremio
      idPrefixes: ['tt', 'tmdb:'],
    });
  }

  /**
   * Restituisce gli stream disponibili per un contenuto.
   * @param {string} id - ID passato da Stremio: IMDb ("tt1234567", "tt1234567:1:4")
   *   o TMDB ("tmdb:12345", "tmdb:12345:1:4")
   * @param {string} type - Tipo di contenuto: 'movie' o 'series'
   * @returns {Promise<Array>} Array di oggetti stream compatibili con Stremio
   */
  async getStreams(id, type) {
    const streams = [];

    try {
      // ------------------------------------------------------------------
      // 1. Ricava i titoli da TMDB (in arabo) e da Cinemeta
      // ------------------------------------------------------------------
      // Akwam cerca per titolo, non per ID: "tt1234567:1:4" o "tmdb:12345:1:4"
      // → ID base, stagione 1, episodio 4.
      if (!this.supports(id, type)) return [];

      const { baseId, season, episode } = this.parseId(id, type);
      if (type === 'series' && (season === null || episode === null)) return [];

      const resolved = await resolveArabicTitle(baseId, type);
      if (!resolved) {
        console.log(`[${SOURCE_NAME}] Nessun titolo trovato per ${baseId}`);
        return [];
      }
      const { titles, year } = resolved;

      const filter = type === 'series' ? { season } : { year };
      const detail = type === 'series' ? `S${season}E${episode}` : year || 'anno ignoto';

      // ------------------------------------------------------------------
      // 2. Esegui la ricerca interna ad Akwam
      // ------------------------------------------------------------------
      // searchAkwam deve restituire un array di oggetti:
      // [{ title, url, type, id, year, season }, ...]
      // Film: scarta gli anni diversi. Serie: tiene solo la scheda della stagione.
      // I titoli si provano in ordine, fino al primo che trova qualcosa, con le varianti di
      // searchQueries: "طالع نازل: الحب اللي كان" su Akwam si trova solo come "طالع نازل"
      let results = [];
      const queries = searchQueries(titles);
      for (const query of queries) {
        console.log(`[${SOURCE_NAME}] Ricerca su Akwam per: "${query}" (${type}, ${detail})`);
        try {
          results = await searchAkwam(query, filter);
        } catch (searchErr) {
          console.error(`[${SOURCE_NAME}] Errore nella ricerca Akwam: ${searchErr.message}`);
          continue;
        }
        if (results.length > 0) break;
      }

      if (results.length === 0) {
        const tried = queries.map((t) => `"${t}"`).join(', ');
        console.log(`[${SOURCE_NAME}] Nessun risultato trovato per ${tried}`);
        return [];
      }

      // ------------------------------------------------------------------
      // 3. Scegli il primo risultato pertinente
      // ------------------------------------------------------------------
      // Preferisce risultati che corrispondono al tipo richiesto, altrimenti
      // prende il primo disponibile.
      const target =
        results.find((r) => r.type === type) ||
        results.find((r) => !r.type) ||
        results[0];

      if (!target || !target.url) {
        console.log(`[${SOURCE_NAME}] Nessun risultato con URL valido`);
        return [];
      }

      let detailUrl = normalizeAkwamUrl(target.url);
      console.log(`[${SOURCE_NAME}] Pagina dettaglio: ${detailUrl}`);

      // Per le serie la scheda è quella della stagione: si passa all'episodio richiesto
      if (type === 'series') {
        const episodeUrl = await findEpisodeUrl(detailUrl, episode);
        if (!episodeUrl) {
          console.log(`[${SOURCE_NAME}] Episodio ${episode} non trovato in ${detailUrl}`);
          return [];
        }
        detailUrl = episodeUrl;
        console.log(`[${SOURCE_NAME}] Pagina episodio: ${detailUrl}`);
      }

      // ------------------------------------------------------------------
      // 4. Estrai i file video passando dalla pagina /watch/
      // ------------------------------------------------------------------
      const sources = await scrapeSources(detailUrl);

      // ------------------------------------------------------------------
      // 5. Scarta i link morti (404, scaduti, CDN che non risponde)
      // ------------------------------------------------------------------
      // Controlli in parallelo, al massimo pochi secondi: Stremio non deve
      // mostrare un flusso che poi non parte
      const checks = await Promise.all(
        sources.map(({ url }) => ephemeralCache.checkSource(url, REQUEST_HEADERS)),
      );
      const playable = sources.filter((source, i) => {
        const { ok, reason } = checks[i];
        if (!ok) console.log(`[${SOURCE_NAME}] Link scartato (${source.quality}): ${reason}`);
        else if (reason) console.log(`[${SOURCE_NAME}] Link tenuto senza verifica (${source.quality}): ${reason}`);
        return ok;
      });

      // ------------------------------------------------------------------
      // 6. Formatta l'output per Stremio
      // ------------------------------------------------------------------
      // Per ogni qualità, prima la copia servita da questo server: la scarica con gli header
      // giusti, quindi funziona anche con i player che ignorano proxyHeaders, e si riprende
      // quando si vuole senza riscaricare. Poi il link diretto, dove Stremio/Nuvio applicano
      // da sé gli header verso il CDN.
      // Il link del CDN cambia a ogni ricerca: la key riconosce lo stesso file
      for (const { url, quality } of playable) {
        const cachedUrl = ephemeralCache.createStreamUrl(url, REQUEST_HEADERS, { key: `${SOURCE_NAME}|${id}|${quality}` });
        if (cachedUrl) {
          streams.push({
            name: `${quality} - ${SOURCE_NAME}`,
            title: 'Via server',
            url: cachedUrl,
            behaviorHints: { notWebReady: true },
          });
        }
        streams.push({
          name: `${quality} - ${SOURCE_NAME}`,
          title: 'Link diretto',
          url: url,
          behaviorHints: {
            notWebReady: true,
            proxyHeaders: { request: REQUEST_HEADERS },
          },
        });
      }

      console.log(`[${SOURCE_NAME}] Trovati ${streams.length} stream`);
      return streams;
    } catch (err) {
      // Mai far crashare il server: restituisce sempre array vuoto
      console.error(`[${SOURCE_NAME}] Errore generico per ${id} (${type}): ${err.message}`);
      return [];
    }
  }
}

module.exports = AkwamProvider;
