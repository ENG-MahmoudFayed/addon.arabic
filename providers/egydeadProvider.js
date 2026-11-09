'use strict';

/**
 * egydeadProvider.js — flussi da EgyDead (WordPress, senza verifica di Cloudflare)
 *
 * Percorso di un contenuto:
 *   /?s=<titolo>                → schede: film ("مشاهدة فيلم Inception 2010 مترجم") e stagioni
 *                                 ("مسلسل لعبة الحبار Squid Game الموسم الثاني مترجم كامل", /seasons/…)
 *   /seasons/<stagione>/        → episodi: /episodes/<serie>-s02e04/ con il titolo completo
 *   <scheda>/watch/             → server: <li data-link="<embed>">EarnVids</li>
 *   embed del server            → HLS o MP4, vedi embedHosts.js
 * L'API REST di WordPress elenca solo i film, non stagioni ed episodi: per questo la ricerca
 * usa la pagina HTML.
 *
 * Server, verificati a novembre 2026: Streamix (vidaraa, HLS fino a 1080p), EarnVids (HLS
 * fino a 1080p) e Mixdrop (MP4) sono gestiti da embedHosts.js; DoodStream, StreamHG,
 * StreamRuby, Byse, Voe e MegaMax no. Alcuni titoli (Breaking Bad, Dexter: Resurrection)
 * hanno solo MegaMax: per quelli non ci sono flussi.
 * Il catalogo è soprattutto straniero, asiatico e turco: le serie arabe di solito mancano.
 */

const BaseProvider = require('./baseProvider');
const { decodeEntities } = require('../akwamSearch');
const { resolveArabicTitle } = require('./titleResolver');
const { searchQueries, parseTitle, parseEntries, matchMovies, matchSeries } = require('./scrapingHelpers');
const { request, resolveServers, selectFiles, toStreams } = require('./embedHosts');

const SOURCE_NAME = 'EgyDead';

const EGYDEAD_BASE = 'https://a1.egydead.media';

// Flussi tenuti per ogni qualità
const STREAMS_PER_QUALITY = 2;

// Risultati della ricerca: <li class="movieItem"><a href="…"> … <h1 class="BottomTitle">Titolo</h1>
const RESULT_RE = /<li class="movieItem">\s*<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;

// Episodi nella pagina della stagione: <a href=".../episodes/x-s02e13/" title="مسلسل … الحلقة 13 مترجمة">
const EPISODE_LINK_RE = /<a\b[^>]*href="(https?:\/\/[^"]*\/episodes\/[^"]+)"[^>]*\btitle="([^"]*)"/g;

// <li data-link="https://vidaraa.cc/e/…">Streamix</li>
const SERVER_RE = /<li\b[^>]*\bdata-link="([^"]+)"[^>]*>([\s\S]*?)<\/li>/g;

async function fetchPage(url, referer = `${EGYDEAD_BASE}/`) {
  const { data } = await request(url, { headers: { Referer: referer }, responseType: 'text' });
  return String(data);
}

/**
 * Prima pagina dei risultati. La ricerca di WordPress vuole tutte le parole così come sono:
 * la punteggiatura si toglie prima ("Dexter:" non troverebbe "Dexter Resurrection").
 * @returns {Promise<Array<{url: string, title: string} & ReturnType<typeof parseTitle>>>}
 */
async function search(terms) {
  const html = await fetchPage(`${EGYDEAD_BASE}/?s=${encodeURIComponent(terms)}`);
  return [...html.matchAll(RESULT_RE)].map(([, url, inner]) => {
    const raw = /<h1[^>]*>([^<]+)</.exec(inner)?.[1] || /\btitle="([^"]+)"/.exec(inner)?.[1] || '';
    const title = decodeEntities(raw).replace(/\s+/g, ' ').trim();
    return { url: decodeEntities(url), title, ...parseTitle(title) };
  });
}

// Query di searchQueries ridotte ai termini di ricerca, senza ripetere quelle che coincidono
function searchTerms(titles) {
  const seen = new Set();
  return searchQueries(titles)
    .map((query) => ({ query, terms: query.replace(/[^\p{L}\p{N}\p{M}\s]+/gu, ' ').replace(/\s+/g, ' ').trim() }))
    .filter(({ terms }) => terms && !seen.has(terms) && seen.add(terms));
}

// ─── Corrispondenza con il contenuto richiesto ───────────────────────────────

/**
 * @param {string[]} titles - Titoli da provare in ordine (titleResolver)
 * @returns {Promise<string|null>} URL della scheda del film
 */
async function findMovie(titles, year) {
  for (const { query, terms } of searchTerms(titles)) {
    console.log(`[${SOURCE_NAME}] Ricerca: "${query}" (movie, ${year || 'anno ignoto'})`);
    const [best] = matchMovies(await search(terms), query, year);
    if (best) {
      console.log(`[${SOURCE_NAME}] Scheda: "${best.title}"`);
      return best.url;
    }
  }
  return null;
}

/**
 * Trova la scheda della stagione nei risultati e, nel suo elenco, l'episodio.
 * @returns {Promise<string|null>} URL della scheda dell'episodio
 */
async function findEpisode(titles, season, episode) {
  for (const { query, terms } of searchTerms(titles)) {
    console.log(`[${SOURCE_NAME}] Ricerca: "${query}" (series, S${season}E${episode})`);
    const seasonPage = matchSeries(await search(terms), query, season).find((e) => /\/seasons\//.test(e.url));
    if (!seasonPage) continue;

    const listing = parseEntries(await fetchPage(seasonPage.url), EPISODE_LINK_RE);
    const found = matchSeries(listing, query, season).find((e) => e.episode === episode);
    if (found) console.log(`[${SOURCE_NAME}] Episodio: "${found.title}" (da "${seasonPage.title}")`);
    else console.log(`[${SOURCE_NAME}] S${season}E${episode} assente da "${seasonPage.title}"`);
    // parseEntries usa come identificativo il primo gruppo della regex: qui è l'URL
    return found?.id ?? null;
  }
  return null;
}

/**
 * Server della pagina /watch/ della scheda, nell'ordine del sito.
 * @returns {Promise<Array<{name: string, url: string}>>} name: etichetta del sito ("EarnVids")
 */
async function getServers(pageUrl) {
  const html = await fetchPage(new URL('watch/', pageUrl.endsWith('/') ? pageUrl : `${pageUrl}/`).href, pageUrl);
  return [...html.matchAll(SERVER_RE)].map(([, url, label]) => ({
    name: decodeEntities(label.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim(),
    url: decodeEntities(url),
  }));
}

// ─── Provider ────────────────────────────────────────────────────────────────

class EgydeadProvider extends BaseProvider {
  constructor() {
    super({
      name: 'EgyDead Provider',
      types: ['movie', 'series'],
      // Come gli altri provider: ID IMDb (Cinemeta) e TMDB, risolti in titoli da cercare
      idPrefixes: ['tt', 'tmdb:'],
    });
  }

  /**
   * @param {string} id - "tt1234567", "tt1234567:2:3", "tmdb:12345", "tmdb:12345:2:3"
   * @param {string} type - 'movie' | 'series'
   * @returns {Promise<Array>} oggetti stream Stremio; [] se EgyDead non ha il contenuto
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
      const { files, failures } = await resolveServers(servers, `${EGYDEAD_BASE}/`);
      for (const { name, error } of failures) console.warn(`[${SOURCE_NAME}] ${name}: ${error.message}`);

      const streams = toStreams(selectFiles(files, STREAMS_PER_QUALITY), { source: SOURCE_NAME, type, id });
      console.log(`[${SOURCE_NAME}] Trovati ${streams.length} stream da ${files.length} server funzionanti su ${servers.length}`);
      return streams;
    } catch (err) {
      // Sito cambiato, offline, lento o dietro Cloudflare: nessun flusso da qui, gli altri
      // provider proseguono
      console.error(`[${SOURCE_NAME}] ${id} (${type}): ${err.message}`);
      return [];
    }
  }
}

module.exports = EgydeadProvider;
