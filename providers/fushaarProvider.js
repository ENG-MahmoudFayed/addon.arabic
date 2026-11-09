'use strict';

/**
 * fushaarProvider.js — flussi da Fushaar (sito PHP Melody, senza verifica di Cloudflare)
 *
 * Percorso di un contenuto:
 *   search.php?keywords=<titolo>    → schede: "فيلم X 2006 مترجم", "مسلسل X الموسم الثاني الحلقة 3 مترجمة"
 *   watch.php?vid=<scheda stagione> → elenco completo degli episodi (solo serie)
 *   play.php?vid=<id>               → server, ognuno con l'iframe in data-embed
 *   iframe del server               → HLS o MP4, vedi embedHosts.js
 *
 * Server di Fushaar a novembre 2026: Vidaraa/Vidara, Uqload, Dhtpre, Vibuxer, Luluvid e
 * Mxdrop sono gestiti da embedHosts.js; Rubyvidhub (verifica di Cloudflare), Abyss
 * (sorgente codificata), Bysesukior (app JavaScript), Hglink (solo un rimando), Voe,
 * Dsvplay e Goodstream (non raggiungibili) no.
 */

const BaseProvider = require('./baseProvider');
const { decodeEntities, USER_AGENT } = require('../akwamSearch');
const { resolveArabicTitle } = require('./titleResolver');
const { searchQueries, parseEntries, matchMovies, matchSeries } = require('./scrapingHelpers');
const { resolveServers, selectFiles, toStreams } = require('./embedHosts');
const { withDnsRetry } = require('../dnsRetry');

const SOURCE_NAME = 'Fushaar';

const FUSHAAR_BASE = 'https://fussshaar.bond';

// Il sito risponde in meno di un secondo: oltre, la richiesta conta come fallita
const PAGE_TIMEOUT_MS = 6000;

// Pagine dei risultati da scorrere per trovare la stagione: ognuna ne elenca fino a ~48
const MAX_SEARCH_PAGES = 3;

// Schede nei risultati e nelle griglie: <a href=".../watch.php?vid=0c2c92fdf" title="مسلسل …">
const WATCH_LINK_RE = /href="[^"]*\/watch\.php\?vid=(\w+)"[^>]*\btitle="([^"]*)"/g;

// <li id="server_Vidaraa" data-embed="<iframe src='https://vidaraa.cc/e/…' …>">
const SERVER_RE = /<li\b[^>]*\bid="server_([^"]+)"[^>]*\bdata-embed="([^"]*)"/g;

// ─── Pagine ──────────────────────────────────────────────────────────────────

/**
 * Scarica una pagina del sito. Nessun ripiego sul browser: se Cloudflare chiede la
 * verifica, la sorgente viene saltata.
 * @param {string} url
 * @param {string} [referer]
 * @returns {Promise<string>}
 */
async function fetchPage(url, referer) {
  const res = await withDnsRetry(() =>
    fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept-Language': 'ar,en;q=0.9',
        ...(referer && { Referer: referer }),
      },
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    }),
  );
  const host = new URL(url).host;
  if (res.headers.get('cf-mitigated') === 'challenge') throw new Error(`verifica Cloudflare su ${host}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} da ${host}`);
  return res.text();
}

async function searchPage(query, page) {
  const url = `${FUSHAAR_BASE}/search.php?keywords=${encodeURIComponent(query)}` + (page > 1 ? `&page=${page}` : '');
  const html = await fetchPage(url, `${FUSHAAR_BASE}/`);
  return { entries: parseEntries(html, WATCH_LINK_RE), hasNext: new RegExp(`page=${page + 1}\\b`).test(html) };
}

// ─── Corrispondenza con il contenuto richiesto ───────────────────────────────

/**
 * @param {string[]} titles - Titoli da provare in ordine (titleResolver)
 * @param {number|undefined} year
 * @returns {Promise<string|null>} vid della scheda
 */
async function findMovie(titles, year) {
  for (const query of searchQueries(titles)) {
    console.log(`[${SOURCE_NAME}] Ricerca: "${query}" (movie, ${year || 'anno ignoto'})`);
    const { entries } = await searchPage(query, 1);
    const [best] = matchMovies(entries, query, year);
    if (best) {
      console.log(`[${SOURCE_NAME}] Scheda: "${best.title}" (${best.id})`);
      return best.id;
    }
  }
  return null;
}

/**
 * Cerca l'episodio nei risultati; se non c'è, apre la scheda della stagione, che nelle
 * sue tab ("الموسم 8", "الموسم 7") elenca tutti gli episodi presenti sul sito (i risultati
 * mostrano soprattutto gli ultimi).
 * @returns {Promise<string|null>} vid dell'episodio
 */
async function findEpisode(titles, season, episode) {
  for (const query of searchQueries(titles)) {
    console.log(`[${SOURCE_NAME}] Ricerca: "${query}" (series, S${season}E${episode})`);

    for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
      const { entries, hasNext } = await searchPage(query, page);
      const matches = matchSeries(entries, query, season);

      const direct = matches.find((m) => m.episode === episode);
      if (direct) {
        console.log(`[${SOURCE_NAME}] Episodio: "${direct.title}" (${direct.id})`);
        return direct.id;
      }

      // La scheda della stagione (senza "الحلقة") o, in mancanza, un episodio della stessa
      // stagione: anche la sua pagina elenca gli altri episodi
      const listing = matches.find((m) => m.episode === null) || matches[0];
      if (listing) {
        const html = await fetchPage(`${FUSHAAR_BASE}/watch.php?vid=${listing.id}`, `${FUSHAAR_BASE}/`);
        const found = matchSeries(parseEntries(html, WATCH_LINK_RE), query, season).find((m) => m.episode === episode);
        if (found) console.log(`[${SOURCE_NAME}] Episodio: "${found.title}" (${found.id}, da "${listing.title}")`);
        else console.log(`[${SOURCE_NAME}] Episodio ${episode} assente da "${listing.title}"`);
        return found?.id ?? null;
      }

      // Pagina successiva solo se in questa c'è la serie, in un'altra stagione: se manca
      // del tutto non comparirà nemmeno dopo, e ogni variante della query costerebbe 3 pagine
      if (!hasNext || matchSeries(entries, query, null).length === 0) break;
    }
  }
  return null;
}

/**
 * Server della scheda, nell'ordine del sito (il primo è quello predefinito).
 * @returns {Promise<Array<{name: string, url: string}>>}
 */
async function getServers(vid) {
  const html = await fetchPage(`${FUSHAAR_BASE}/play.php?vid=${vid}`, `${FUSHAAR_BASE}/watch.php?vid=${vid}`);
  const servers = [];
  for (const [, name, embed] of html.matchAll(SERVER_RE)) {
    const src = /\bsrc=['"]([^'"]+)['"]/.exec(decodeEntities(embed))?.[1];
    if (src) servers.push({ name, url: new URL(src, FUSHAAR_BASE).href });
  }
  return servers;
}

// ─── Provider ────────────────────────────────────────────────────────────────

class FushaarProvider extends BaseProvider {
  constructor() {
    super({
      name: 'Fushaar Provider',
      types: ['movie', 'series'],
      // Come Akwam: ID IMDb (Cinemeta) e TMDB, risolti in titoli da cercare
      idPrefixes: ['tt', 'tmdb:'],
    });
  }

  /**
   * @param {string} id - "tt1234567", "tt1234567:2:3", "tmdb:12345", "tmdb:12345:2:3"
   * @param {string} type - 'movie' | 'series'
   * @returns {Promise<Array>} oggetti stream Stremio; [] se Fushaar non ha il contenuto
   */
  async getStreams(id, type) {
    try {
      const { baseId, season, episode } = this.parseId(id, type);
      if (type === 'series' && (season === null || episode === null)) return [];

      const resolved = await resolveArabicTitle(baseId, type);
      if (!resolved) {
        console.log(`[${SOURCE_NAME}] Nessun titolo trovato per ${baseId}`);
        return [];
      }

      const vid =
        type === 'series'
          ? await findEpisode(resolved.titles, season, episode)
          : await findMovie(resolved.titles, resolved.year);
      if (!vid) {
        console.log(`[${SOURCE_NAME}] Nessuna scheda per ${id}`);
        return [];
      }

      // Un server che non risponde viene solo registrato: gli altri restano disponibili
      const { files, failures } = await resolveServers(await getServers(vid), `${FUSHAAR_BASE}/`);
      for (const { name, error } of failures) console.warn(`[${SOURCE_NAME}] ${name}: ${error.message}`);

      const streams = toStreams(selectFiles(files), { source: SOURCE_NAME, type, id });
      console.log(`[${SOURCE_NAME}] Trovati ${streams.length} stream`);
      return streams;
    } catch (err) {
      // Mai far crashare il server: restituisce sempre array vuoto
      console.error(`[${SOURCE_NAME}] Errore generico per ${id} (${type}): ${err.message}`);
      return [];
    }
  }
}

module.exports = FushaarProvider;
