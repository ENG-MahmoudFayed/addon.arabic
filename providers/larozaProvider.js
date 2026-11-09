'use strict';

/**
 * larozaProvider.js — flussi da Laroza TV (sito PHP Melody, senza verifica di Cloudflare)
 *
 * Percorso di un contenuto:
 *   search.php?keywords=<titolo>  → schede, 40 per pagina: "مسلسل Breaking Bad الموسم الثاني
 *                                   الحلقة 4 الرابعة مترجمة", "مشاهدة فيلم ولاد رزق 2 2019 كامل اون لاين HD"
 *   video.php?vid=<episodio>      → elenca tutti gli episodi della serie, di ogni stagione
 *   play.php?vid=<id>             → server: <li data-embed-url="https://mp5.okhd.site/embed-….html">
 *   embed del server              → HLS o MP4, vedi embedHosts.js
 *
 * Laroza offre fino a 15 server per contenuto, quasi tutti a 720p o meno (novembre 2026):
 * okhd (sempre il primo, HLS che vuole il Referer dell'host), film77, vidmoly, vidara,
 * luluvdo e mixdrop a 720p; vidoba, vidspeed, anafast e mp4plus a 480p. Si tengono i due
 * migliori per qualità, prima quelli che partono senza header.
 */

const BaseProvider = require('./baseProvider');
const { resolveArabicTitle } = require('./titleResolver');
const { searchQueries, parseEntries, matchMovies, matchSeries } = require('./scrapingHelpers');
const { request, hostName, resolveServers, selectFiles, toStreams } = require('./embedHosts');

const SOURCE_NAME = 'Laroza';

const LAROZA_BASE = 'https://laroza-tv.cfd';

// Flussi tenuti per ogni qualità: con 15 server la lista diventerebbe illeggibile
const STREAMS_PER_QUALITY = 2;

// Schede nei risultati e nell'elenco degli episodi: <a href=".../video.php?vid=13a998fc5" title="…">
const VIDEO_LINK_RE = /href="[^"]*video\.php\?vid=(\w+)"[^>]*\btitle="([^"]*)"/g;

// <li data-embed-id="1" data-embed-url="https://mp5.okhd.site/embed-jotvomos2jwh.html" class="active">
const SERVER_RE = /<li\b[^>]*\bdata-embed-url="([^"]+)"/g;

const videoUrl = (vid) => `${LAROZA_BASE}/video.php?vid=${vid}`;

async function fetchPage(url, referer = `${LAROZA_BASE}/`) {
  const { data } = await request(url, { headers: { Referer: referer }, responseType: 'text' });
  return data;
}

// Prima pagina dei risultati (40 schede)
async function search(query) {
  const html = await fetchPage(`${LAROZA_BASE}/search.php?keywords=${encodeURIComponent(query)}`);
  return parseEntries(html, VIDEO_LINK_RE);
}

// ─── Corrispondenza con il contenuto richiesto ───────────────────────────────

/**
 * @param {string[]} titles - Titoli da provare in ordine (titleResolver)
 * @returns {Promise<string|null>} vid della scheda
 */
async function findMovie(titles, year) {
  for (const query of searchQueries(titles)) {
    console.log(`[${SOURCE_NAME}] Ricerca: "${query}" (movie, ${year || 'anno ignoto'})`);
    const [best] = matchMovies(await search(query), query, year);
    if (best) {
      console.log(`[${SOURCE_NAME}] Scheda: "${best.title}" (${best.id})`);
      return best.id;
    }
  }
  return null;
}

/**
 * Cerca l'episodio nei risultati; se non c'è, apre un episodio qualsiasi della serie,
 * la cui pagina elenca tutti gli episodi di tutte le stagioni.
 * @returns {Promise<string|null>} vid dell'episodio
 */
async function findEpisode(titles, season, episode) {
  for (const query of searchQueries(titles)) {
    console.log(`[${SOURCE_NAME}] Ricerca: "${query}" (series, S${season}E${episode})`);

    // Basta la prima pagina: se la serie c'è, un suo episodio porta all'elenco completo;
    // se non c'è affatto, non comparirà nemmeno nelle pagine successive
    const entries = await search(query);

    const direct = matchSeries(entries, query, season).find((e) => e.episode === episode);
    if (direct) {
      console.log(`[${SOURCE_NAME}] Episodio: "${direct.title}" (${direct.id})`);
      return direct.id;
    }

    const [sameShow] = matchSeries(entries, query, null);
    if (sameShow) {
      const listing = parseEntries(await fetchPage(videoUrl(sameShow.id)), VIDEO_LINK_RE);
      const found = matchSeries(listing, query, season).find((e) => e.episode === episode);
      if (found) console.log(`[${SOURCE_NAME}] Episodio: "${found.title}" (${found.id}, da "${sameShow.title}")`);
      else console.log(`[${SOURCE_NAME}] S${season}E${episode} assente dall'elenco di "${sameShow.title}"`);
      return found?.id ?? null;
    }
  }
  return null;
}

/**
 * Server della scheda, nell'ordine del sito. Laroza li chiama solo "سيرفر 1", "سيرفر 2":
 * il nome mostrato è quello dell'host.
 * @returns {Promise<Array<{name: string, url: string}>>}
 */
async function getServers(vid) {
  const html = await fetchPage(`${LAROZA_BASE}/play.php?vid=${vid}`, videoUrl(vid));
  const urls = [...new Set([...html.matchAll(SERVER_RE)].map(([, url]) => url))];
  return urls.map((url) => ({ name: hostName(url), url }));
}

// ─── Provider ────────────────────────────────────────────────────────────────

class LarozaProvider extends BaseProvider {
  constructor() {
    super({
      name: 'Laroza Provider',
      types: ['movie', 'series'],
      // Come gli altri provider: ID IMDb (Cinemeta) e TMDB, risolti in titoli da cercare
      idPrefixes: ['tt', 'tmdb:'],
    });
  }

  /**
   * @param {string} id - "tt1234567", "tt1234567:2:3", "tmdb:12345", "tmdb:12345:2:3"
   * @param {string} type - 'movie' | 'series'
   * @returns {Promise<Array>} oggetti stream Stremio; [] se Laroza non ha il contenuto
   *   o non risponde
   */
  async getStreams(id, type) {
    try {
      const { baseId, season, episode } = this.parseId(id, type);
      if (type === 'series' && (season === null || episode === null)) return [];

      const resolved = await resolveArabicTitle(baseId, type);
      if (!resolved) return [];

      const vid =
        type === 'series'
          ? await findEpisode(resolved.titles, season, episode)
          : await findMovie(resolved.titles, resolved.year);
      if (!vid) {
        console.log(`[${SOURCE_NAME}] Nessuna scheda per ${id}`);
        return [];
      }

      const servers = await getServers(vid);
      const { files, failures } = await resolveServers(servers, `${LAROZA_BASE}/`);
      for (const { name, error } of failures) console.warn(`[${SOURCE_NAME}] ${name}: ${error.message}`);

      const streams = toStreams(selectFiles(files, STREAMS_PER_QUALITY), { source: SOURCE_NAME, type, id });
      console.log(`[${SOURCE_NAME}] Trovati ${streams.length} stream da ${files.length} server funzionanti su ${servers.length}`);
      return streams;
    } catch (err) {
      // Sito cambiato, offline o lento: nessun flusso da qui, gli altri provider proseguono
      console.error(`[${SOURCE_NAME}] ${id} (${type}): ${err.message}`);
      return [];
    }
  }
}

module.exports = LarozaProvider;
