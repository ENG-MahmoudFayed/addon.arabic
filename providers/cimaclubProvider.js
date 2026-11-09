'use strict';

/**
 * cimaclubProvider.js — flussi da CimaClub (WordPress, senza verifica di Cloudflare)
 *
 * Percorso di un contenuto:
 *   /wp-json/wp/v2/search?search=<titolo>  → schede in JSON: "مشاهدة فيلم X 2026 مترجم اونلاين",
 *                                            "مسلسل X الموسم الثاني الحلقة 2 مترجمة"
 *   <scheda>/watch/                        → server: <li data-watch="<embed>">mixdrop</li>
 *   embed del server                       → MP4 o HLS, vedi embedHosts.js
 *
 * Server, verificati a novembre 2026: Mixdrop è gestito da embedHosts.js (MP4 che il CDN
 * serve solo con il Referer del player, quindi offerto anche tramite la cache temporanea);
 * Doodstream (rimanda a playmogo.com, verifica di Cloudflare) e Cybervynx (player
 * JavaScript offuscato) no.
 * Lo stesso episodio compare su più server Mixdrop (6 copie del 720p, 3 del 480p, a volte
 * codifiche diverse di dimensione quasi uguale): si tiene un file per qualità, il primo
 * che risponde nell'ordine del sito.
 * I contenuti più vecchi hanno l'elenco dei server vuoto: per quelli non ci sono flussi.
 */

const BaseProvider = require('./baseProvider');
const { decodeEntities } = require('../akwamSearch');
const { resolveArabicTitle } = require('./titleResolver');
const { searchQueries, parseTitle, matchMovies, matchSeries } = require('./scrapingHelpers');
const { request, resolveServers, selectFiles, toStreams } = require('./embedHosts');

const SOURCE_NAME = 'CimaClub';

const CIMACLUB_BASE = 'https://w.cimacub.com';

// Risultati chiesti alla ricerca: per le serie la query include già il numero dell'episodio
const SEARCH_RESULTS = 50;

// <li data-watch="https://mixdrop.ps/e/…" class=""><span>…</span>mixdrop <noscript>…</noscript></li>
const WATCH_SERVER_RE = /<li\b[^>]*\bdata-watch="([^"]+)"[^>]*>([\s\S]*?)<\/li>/g;

/**
 * La ricerca di WordPress cerca ogni parola così com'è: "Dexter:" non troverebbe
 * "Dexter Resurrection", quindi la punteggiatura si toglie prima.
 * @returns {Promise<Array<{title: string, url: string} & ReturnType<typeof parseTitle>>>}
 */
async function search(query) {
  const terms = query.replace(/[^\p{L}\p{N}\p{M}\s]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const { data } = await request(`${CIMACLUB_BASE}/wp-json/wp/v2/search`, {
    params: { search: terms, per_page: SEARCH_RESULTS },
  });
  if (!Array.isArray(data)) throw new Error('risposta della ricerca non riconosciuta');
  return data.map(({ title, url }) => {
    const text = decodeEntities(String(title)).replace(/\s+/g, ' ').trim();
    return { title: text, url, ...parseTitle(text) };
  });
}

// ─── Corrispondenza con il contenuto richiesto ───────────────────────────────

/**
 * @param {string[]} titles - Titoli da provare in ordine (titleResolver)
 * @returns {Promise<string|null>} URL della scheda
 */
async function findMovie(titles, year) {
  for (const query of searchQueries(titles)) {
    console.log(`[${SOURCE_NAME}] Ricerca: "${query}" (movie, ${year || 'anno ignoto'})`);
    const [best] = matchMovies(await search(query), query, year);
    if (best) {
      console.log(`[${SOURCE_NAME}] Scheda: "${best.title}"`);
      return best.url;
    }
  }
  return null;
}

/**
 * Ogni episodio è una scheda a sé. La ricerca di WordPress vuole tutte le parole, quindi
 * "<titolo> الحلقة <n>" restringe i risultati agli episodi con quel numero (anche 12, 20…),
 * che poi si filtrano per stagione ed episodio.
 * @returns {Promise<string|null>} URL della scheda dell'episodio
 */
async function findEpisode(titles, season, episode) {
  for (const query of searchQueries(titles)) {
    console.log(`[${SOURCE_NAME}] Ricerca: "${query}" (series, S${season}E${episode})`);
    const entries = await search(`${query} الحلقة ${episode}`);
    const found = matchSeries(entries, query, season).find((e) => e.episode === episode);
    if (found) {
      console.log(`[${SOURCE_NAME}] Episodio: "${found.title}"`);
      return found.url;
    }
  }
  return null;
}

/**
 * Server della pagina /watch/ della scheda, nell'ordine del sito.
 * @returns {Promise<Array<{name: string, url: string}>>} name: etichetta del sito ("mixdrop")
 */
async function getServers(pageUrl) {
  const { data: html } = await request(new URL('watch/', pageUrl).href, {
    headers: { Referer: pageUrl },
    responseType: 'text',
  });
  return [...html.matchAll(WATCH_SERVER_RE)].map(([, url, label]) => ({
    name: label.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase(),
    url: decodeEntities(url),
  }));
}

// ─── Provider ────────────────────────────────────────────────────────────────

class CimaclubProvider extends BaseProvider {
  constructor() {
    super({
      name: 'CimaClub Provider',
      types: ['movie', 'series'],
      // Come Akwam e Fushaar: ID IMDb (Cinemeta) e TMDB, risolti in titoli da cercare
      idPrefixes: ['tt', 'tmdb:'],
    });
  }

  /**
   * @param {string} id - "tt1234567", "tt1234567:2:3", "tmdb:12345", "tmdb:12345:2:3"
   * @param {string} type - 'movie' | 'series'
   * @returns {Promise<Array>} oggetti stream Stremio; [] se CimaClub non ha il contenuto
   *   o non risponde
   */
  async getStreams(id, type) {
    try {
      const { baseId, season, episode } = this.parseId(id, type);
      if (type === 'series' && (season === null || episode === null)) return [];

      const resolved = await resolveArabicTitle(baseId, type);
      if (!resolved) return [];

      const pageUrl =
        type === 'series'
          ? await findEpisode(resolved.titles, season, episode)
          : await findMovie(resolved.titles, resolved.year);
      if (!pageUrl) {
        console.log(`[${SOURCE_NAME}] Nessuna scheda per ${id}`);
        return [];
      }

      const servers = await getServers(pageUrl);
      const { files, failures } = await resolveServers(servers, `${CIMACLUB_BASE}/`);
      if (failures.length > 0) {
        const tried = files.length + failures.length;
        console.warn(`[${SOURCE_NAME}] ${failures.length} server su ${tried} non disponibili (${failures[0].error.message})`);
      }

      // Un file per qualità
      const selected = selectFiles(files, 1);
      const streams = toStreams(selected, { source: SOURCE_NAME, type, id });
      console.log(`[${SOURCE_NAME}] Trovati ${streams.length} stream da ${selected.length} file`);
      return streams;
    } catch (err) {
      // Sito cambiato, offline o lento: nessun flusso da qui, gli altri provider proseguono
      console.error(`[${SOURCE_NAME}] ${id} (${type}): ${err.message}`);
      return [];
    }
  }
}

module.exports = CimaclubProvider;
