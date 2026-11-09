/**
 * akwamSearch.js — accesso ad Akwam: ricerca e download delle pagine
 *
 * Le pagine di Akwam sono HTML generato dal server: bastano fetch e qualche regex,
 * con risposte in meno di un secondo. Puppeteer resta solo come ripiego, quando
 * Cloudflare presenta la verifica anti-bot.
 */

const puppeteer = require('puppeteer');
const { withDnsRetry } = require('./dnsRetry');

const AKWAM_BASE = 'https://akwam.ss';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const ACCEPT_LANGUAGE = 'ar,en;q=0.9';

// Timeout per pagina: fetch risponde in meno di un secondo; il browser di ripiego, che deve
// superare la verifica di Cloudflare, ha bisogno di più margine
const FETCH_TIMEOUT = 6000;
const BROWSER_TIMEOUT = 10000;

// Punteggio minimo perché un risultato conti come pertinente: almeno tutte le
// parole della query presenti nel titolo (vedi relevance)
const MIN_RELEVANCE = 40;

// Scarto massimo tra l'anno di IMDb e quello di Akwam: a volte datano diversamente
// lo stesso film (anteprima al festival, uscita in sala)
const YEAR_TOLERANCE = 1;

// Pagine dei risultati da scorrere al massimo. Akwam ordina per data, quindi un film
// vecchio o le prime stagioni possono stare oltre la prima pagina
const MAX_SEARCH_PAGES = 5;

// Ordinali con cui Akwam numera le stagioni: "الموسم الاول" … "الموسم العاشر"
const ARABIC_ORDINALS = [
  'الاول', 'الثاني', 'الثالث', 'الرابع', 'الخامس',
  'السادس', 'السابع', 'الثامن', 'التاسع', 'العاشر',
];

// Suffisso di stagione nel titolo di una scheda: "The Sinner الموسم الرابع"
const SEASON_SUFFIX_RE = /\s+الموسم\s.*$/;

// Collegamento a un contenuto: /movie/123/slug, /series/123/slug, /episode/123/slug
const ITEM_LINK_RE = /href="((?:https?:\/\/[^"\/]+)?\/(movie|series|episode)\/(\d+)(?:\/[^"]*)?)"/;

// Nel browser di ripiego si caricano solo HTML, script e richieste dati
const BLOCKED_RESOURCE_TYPES = new Set(['image', 'stylesheet', 'font', 'media']);

// Chrome senza GPU, estensioni e servizi in background: si avvia e lavora più in fretta
const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-default-apps',
  '--disable-sync',
  '--mute-audio',
  '--no-first-run',
];

const HTML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

// Verifica anti-bot di Cloudflare: l'unico caso in cui si ripiega sul browser
class CloudflareChallengeError extends Error {}

/**
 * Normalizza una stringa per il confronto (minuscole, senza accenti né punteggiatura).
 * @param {string} str
 * @returns {string}
 */
function normalize(str) {
  return str
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Punteggio di pertinenza di un titolo rispetto alla query.
 * La ricerca nativa di Akwam ordina per data, quindi riordiniamo noi.
 * @param {string} title
 * @param {string} query
 * @returns {number}
 */
function relevance(title, query) {
  const t = normalize(title);
  const q = normalize(query);
  if (!t || !q) return 0;

  // Forme senza spazi: "Spider-Man" ↔ "spiderman", "Reno 911!" ↔ "9-1-1"
  const tc = t.replace(/ /g, '');
  const qc = q.replace(/ /g, '');
  if (t === q || tc === qc) return 100;
  if (t.startsWith(q) || tc.startsWith(qc)) return 80;
  if (t.includes(q) || tc.includes(qc)) return 60;

  const titleTokens = new Set(t.split(' '));
  const queryTokens = q.split(' ');
  const matched = queryTokens.filter((tok) => titleTokens.has(tok)).length;
  return Math.round((matched / queryTokens.length) * 40);
}

/**
 * Varianti della query da provare in ordine: l'originale, poi versioni ripulite
 * per i titoli con trattini o numeri separati ("9-1-1", "9 1 1" → "911").
 * @param {string} query
 * @returns {string[]} Varianti uniche e non vuote
 */
function buildQueryVariants(query) {
  // Shadda, tanwin e vocali brevi sono segni combinanti, non lettere: vanno tolti prima
  // della punteggiatura, altrimenti diventano spazi ("المتعقّب" → "المتعق ب")
  const stripSpecial = (s) =>
    s
      .replace(/\p{M}/gu, '')
      .replace(/['’`]/g, '')
      .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const original = query.trim().replace(/\s+/g, ' ');
  // Unisce cifre singole separate ("9-1-1", "9 1 1", "9.1.1" → "911")
  // e parole col trattino ("spider-man" → "spiderman")
  const joined = stripSpecial(
    original
      .replace(/\b\d(?:[\s\-._]+\d)+\b/g, (m) => m.replace(/\D/g, ''))
      .replace(/(\p{L})-(?=\p{L})/gu, '$1')
  );
  const cleaned = stripSpecial(original);

  return [...new Set([original, joined, cleaned])].filter(Boolean);
}

/**
 * Numero di stagione dal titolo di una scheda: "… الموسم 23", "… الموسم الرابع",
 * "… الموسم التاسع عشر".
 * @param {string} title
 * @returns {number|null} null se il titolo non indica la stagione
 */
function parseSeason(title) {
  const text = title
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  const match = /الموسم\s+(\S+)(\s+عشر)?/.exec(text);
  if (!match) return null;

  const [, word, teen] = match;
  if (/^\d+$/.test(word)) return Number(word);
  if (word === 'العشرون') return 20;
  if (word === 'الحادي') return teen ? 11 : null;
  const unit = ARABIC_ORDINALS.indexOf(word) + 1;
  if (!unit) return null;
  return teen ? unit + 10 : unit;
}

/**
 * Decodifica le entità HTML di testi e attributi estratti con le regex.
 * @param {string} str
 * @returns {string}
 */
function decodeEntities(str) {
  return str.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (entity, dec, hex, name) => {
    if (dec) return String.fromCodePoint(Number(dec));
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    return HTML_ENTITIES[name.toLowerCase()] ?? entity;
  });
}

const clean = (s) => decodeEntities(s || '').replace(/\s+/g, ' ').trim();

const searchUrl = (query) => `${AKWAM_BASE}/search?q=${encodeURIComponent(query)}`;

// Cloudflare risponde alla verifica con 403/503 e, di solito, l'header cf-mitigated
function isCloudflareChallenge(res) {
  if (res.headers.get('cf-mitigated') === 'challenge') return true;
  return (res.status === 403 || res.status === 503) && /cloudflare/i.test(res.headers.get('server') || '');
}

/**
 * Scarica una pagina con fetch.
 * @param {string} url
 * @param {{referer?: string, timeout: number}} options
 * @returns {Promise<string>} HTML della pagina
 * @throws {CloudflareChallengeError} se Cloudflare presenta la verifica anti-bot
 */
async function fetchHtml(url, { referer, timeout }) {
  const res = await withDnsRetry(() =>
    fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept-Language': ACCEPT_LANGUAGE,
        ...(referer && { Referer: referer }),
      },
      signal: AbortSignal.timeout(timeout),
    }),
  );
  if (isCloudflareChallenge(res)) throw new CloudflareChallengeError(`Verifica Cloudflare su ${url}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} su ${url}`);
  return res.text();
}

/**
 * Apre una scheda del browser di ripiego che scarta immagini, CSS, font e video.
 * @param {import('puppeteer').Browser} browser
 * @returns {Promise<import('puppeteer').Page>}
 */
async function openPage(browser) {
  const page = await browser.newPage();
  await page.setUserAgent(USER_AGENT);
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    if (request.isInterceptResolutionHandled()) return;
    if (BLOCKED_RESOURCE_TYPES.has(request.resourceType())) request.abort();
    else request.continue();
  });
  return page;
}

/**
 * Carica una pagina nel browser di ripiego e ne restituisce l'HTML.
 * @param {import('puppeteer').Page} page
 * @param {string} url
 * @param {{referer?: string, timeout: number}} options
 * @returns {Promise<string>}
 */
async function loadWithBrowser(page, url, { referer, timeout }) {
  await page.setExtraHTTPHeaders({
    'Accept-Language': ACCEPT_LANGUAGE,
    ...(referer && { Referer: referer }),
  });
  const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });

  // La verifica di Cloudflare risponde 403/503 e, una volta superata, ricarica la pagina vera
  if (res && (res.status() === 403 || res.status() === 503)) {
    await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout });
  }
  return page.content();
}

/**
 * Scarica l'HTML di una pagina Akwam: prima con fetch, con Puppeteer solo se
 * Cloudflare presenta la verifica anti-bot.
 *
 * @param {string} url
 * @param {Object} [options]
 * @param {string} [options.referer] - Pagina di provenienza
 * @param {number} [options.timeout] - Timeout in ms (predefinito: 6000 con fetch, 10000 con il browser)
 * @param {boolean} [options.headless=true] - Se false il browser di ripiego è visibile (debug)
 * @returns {Promise<string>}
 */
async function fetchAkwamPage(url, options = {}) {
  const { referer, timeout, headless = true } = options;

  try {
    return await fetchHtml(url, { referer, timeout: timeout ?? FETCH_TIMEOUT });
  } catch (err) {
    if (!(err instanceof CloudflareChallengeError)) throw err;
  }

  const browser = await puppeteer.launch({ headless, args: LAUNCH_ARGS });
  try {
    return await loadWithBrowser(await openPage(browser), url, { referer, timeout: timeout ?? BROWSER_TIMEOUT });
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Estrae le schede dalla pagina dei risultati, nell'ordine del sito.
 * @param {string} html
 * @returns {Array<{title: string, url: string, type: string, id: string,
 *   year: number|null, season: number|null}>}
 */
function parseSearchResults(html) {
  // Solo la griglia dei risultati: header e sidebar possono elencare altri contenuti.
  // La griglia c'è anche quando la ricerca non trova nulla.
  const pageStart = html.indexOf('page-search');
  const gridStart = pageStart === -1 ? -1 : html.indexOf('data-grid', pageStart);
  if (gridStart === -1) throw new Error('Pagina dei risultati di Akwam non riconosciuta');
  const gridEnd = html.indexOf('<footer', gridStart);
  const grid = html.slice(gridStart, gridEnd === -1 ? undefined : gridEnd);

  const out = [];
  const seen = new Set();
  for (const card of grid.split('class="entry-box').slice(1)) {
    const link = ITEM_LINK_RE.exec(card);
    if (!link) continue;

    const [, href, type, id] = link;
    const key = `${type}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);

    // Titolo: intestazione della scheda, poi alt dell'immagine, poi slug dell'URL
    const urlObj = new URL(decodeEntities(href), AKWAM_BASE);
    let title =
      clean(/class="entry-title[^"]*"[^>]*>(?:\s*<a\b[^>]*>)?([^<]*)/.exec(card)?.[1]) ||
      clean(/<img\b[^>]*\balt="([^"]*)"/.exec(card)?.[1]);
    if (!title) {
      const slug = urlObj.pathname.split('/').filter(Boolean).pop() || '';
      title = clean(decodeURIComponent(slug).replace(/[-_]+/g, ' '));
    }
    if (!title) continue;

    // Anno: il primo badge con un valore da anno ("2010"), accanto ai generi
    const year = /class="badge[^"]*"[^>]*>\s*((?:19|20)\d{2})\s*</.exec(card)?.[1];

    out.push({
      title,
      url: urlObj.href,
      type,
      id,
      year: year ? Number(year) : null,
      season: type === 'series' ? parseSeason(title) : null,
    });
  }
  return out;
}

/**
 * Riordina i risultati per pertinenza; a parità di punteggio resta l'ordine del sito.
 * Il suffisso di stagione non conta: "The Sinner الموسم الرابع" vale come "The Sinner".
 * @returns {Array<{r: object, index: number, score: number}>}
 */
function rankResults(results, variant) {
  return results
    .map((r, index) => ({ r, index, score: relevance(r.title.replace(SEASON_SUFFIX_RE, ''), variant) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
}

const isRelevant = (ranked) => ranked.length > 0 && ranked[0].score >= MIN_RELEVANCE;

// Solo per i film: per le serie l'anno di Akwam è quello della singola stagione
function matchesYear(result, year) {
  if (!year || !result.year || result.type !== 'movie') return true;
  return Math.abs(result.year - year) <= YEAR_TOLERANCE;
}

// Su Akwam ogni stagione è una scheda a sé; senza "الموسم …" nel titolo è la prima
function matchesSeason(result, season) {
  if (!season) return true;
  return result.type === 'series' && (result.season ?? 1) === season;
}

/**
 * Sceglie, nell'ordine delle varianti, la prima con un risultato pertinente;
 * altrimenti, se la ricerca non è mirata, i primi risultati non vuoti.
 * @param {Array<Array<{r: object, score: number}>>} attempts - Risultati ordinati, uno per variante
 * @param {number} limit
 * @param {boolean} strict - Con anno o stagione: meglio nessun risultato che uno sbagliato
 */
function pickResults(attempts, limit, strict) {
  let bestEffort = null;
  for (const ranked of attempts) {
    const results = ranked.slice(0, limit).map(({ r }) => r);
    if (isRelevant(ranked)) return results;
    if (!strict && !bestEffort && results.length) bestEffort = results;
  }
  return bestEffort || [];
}

/**
 * Cerca una variante scorrendo le pagine dei risultati, finché non trova un risultato
 * pertinente che superi i filtri o le pagine finiscono.
 * @param {string} variant
 * @param {(url: string) => Promise<string>} load - Scarica l'HTML di una pagina
 * @param {(result: object) => boolean} accept - Filtro su anno e stagione
 * @returns {Promise<Array<{r: object, index: number, score: number}>>}
 */
async function searchVariant(variant, load, accept) {
  const results = [];
  let ranked = [];
  for (let page = 1; page <= MAX_SEARCH_PAGES; page++) {
    const html = await load(page === 1 ? searchUrl(variant) : `${searchUrl(variant)}&page=${page}`);
    results.push(...parseSearchResults(html).filter(accept));
    ranked = rankResults(results, variant);
    if (isRelevant(ranked) || !html.includes('rel="next"')) break;
  }
  return ranked;
}

// Ripiego con Cloudflare attivo: un solo browser, varianti in sequenza fino alla prima pertinente
async function searchWithBrowser(variants, { headless, timeout, limit, accept, strict }) {
  const browser = await puppeteer.launch({ headless, args: LAUNCH_ARGS });
  try {
    const page = await openPage(browser);
    const attempts = [];
    let lastError = null;

    for (const variant of variants) {
      try {
        const ranked = await searchVariant(variant, (url) => loadWithBrowser(page, url, { timeout }), accept);
        attempts.push(ranked);
        if (isRelevant(ranked)) break;
      } catch (err) {
        // Un tentativo fallito (timeout, pagina non caricata) non blocca le varianti successive
        lastError = err;
      }
    }

    if (!attempts.length) throw lastError;
    return pickResults(attempts, limit, strict);
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Cerca contenuti su Akwam interrogando direttamente /search?q=.
 * Se la query non produce risultati pertinenti (es. "9-1-1"), vale la prima variante
 * ripulita di buildQueryVariants che ne trova. Le varianti partono tutte insieme, così
 * il tempo totale è quello della richiesta più lenta e non la somma.
 *
 * @param {string} query - Terminologia da cercare
 * @param {Object} [options]
 * @param {boolean} [options.headless=true] - Se false il browser di ripiego è visibile (debug)
 * @param {number} [options.timeout] - Timeout per pagina in ms (predefinito: 6000 con fetch, 10000 con il browser)
 * @param {number} [options.limit=10] - Numero massimo di risultati restituiti
 * @param {number} [options.year] - Anno del film: scarta i film di altri anni
 * @param {number} [options.season] - Stagione: tiene solo le schede di quella stagione
 * @returns {Promise<Array<{title: string, url: string, type: string, id: string,
 *   year: number|null, season: number|null}>>} Array di risultati ordinati per pertinenza
 */
async function searchAkwam(query, options = {}) {
  const { headless = true, timeout, limit = 10, year, season } = options;

  if (!query || typeof query !== 'string' || !query.trim()) {
    throw new Error('query è obbligatoria e deve essere una stringa non vuota');
  }

  const accept = (result) => matchesYear(result, year) && matchesSeason(result, season);
  const strict = Boolean(year || season);

  const variants = buildQueryVariants(query);
  const settled = await Promise.allSettled(
    variants.map((variant) => searchVariant(variant, (url) => fetchHtml(url, { timeout: timeout ?? FETCH_TIMEOUT }), accept))
  );

  const attempts = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
  if (attempts.length) return pickResults(attempts, limit, strict);

  const errors = settled.map((s) => s.reason);
  if (!errors.some((err) => err instanceof CloudflareChallengeError)) throw errors[0];
  return searchWithBrowser(variants, { headless, timeout: timeout ?? BROWSER_TIMEOUT, limit, accept, strict });
}

// fetchAkwamPage, relevance, parseSeason e decodeEntities sono funzioni generiche,
// esportate per essere riutilizzabili da eventuali altri provider.
module.exports = {
  searchAkwam,
  fetchAkwamPage,
  buildQueryVariants,
  relevance,
  parseSeason,
  decodeEntities,
  AKWAM_BASE,
  USER_AGENT,
};

// Esecuzione diretta per test rapidi: node akwamSearch.js "query"
if (require.main === module) {
  (async () => {
    const query = process.argv.slice(2).join(' ') || 'inception';
    const start = Date.now();
    try {
      const results = await searchAkwam(query);
      console.log(JSON.stringify(results, null, 2));
      console.log(`${results.length} risultati in ${Date.now() - start} ms`);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
  })();
}
