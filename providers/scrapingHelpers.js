'use strict';

/**
 * scrapingHelpers.js — parti comuni ai provider che leggono siti con titoli in arabo
 * (Fushaar, CimaClub, in parte Akwam): titoli delle schede, scelta della scheda giusta,
 * packer dei player, etichetta della qualità.
 */

const { relevance, parseSeason, decodeEntities } = require('../akwamSearch');

// Tutte le parole della query nel nome della scheda (vedi relevance in akwamSearch.js)
const MIN_RELEVANCE = 40;

// Scarto massimo tra l'anno di IMDb e quello nel titolo della scheda
const YEAR_TOLERANCE = 1;

// Dove finisce il nome nel titolo di una scheda: stagione, episodio, lingua, "اون لاين"
// ("online"), "كامل" ("completo") quando precede "اون لاين"/"HD" o chiude il titolo. Così
// "كامل" resta nei nomi che lo contengono davvero ("كامل الاوصاف")
const NAME_END_RE = /\s+(?:الموسم|الحلقة|مترجم|مدبلج|اون\s?لاين|كامل(?=\s+(?:اون\s?لاين|HD)|\s*$))/i;

// Packer di Dean Edwards: }('<codice>', <base>, <conteggio>, '<parole>'.split('|')
const PACKER_RE = /\}\('((?:[^'\\]|\\.)*)',\s*(\d+),\s*(\d+),\s*'((?:[^'\\]|\\.)*)'\.split\('\|'\)/g;
const PACKER_DIGITS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

// Etichette di qualità mostrate nella lista dei flussi, dalla più alta
const QUALITY_CLASSES = [2160, 1440, 1080, 720, 480, 360, 240];

// "1080p", "720P", "1920x1080": il numero non deve far parte di una parola o di un codice
// più lungo ("a720b" in un hash). Prima della cifra è ammessa solo la "x" di una risoluzione
const QUALITY_NUMBER_RE = new RegExp(`(?<![a-wyz\\d])(${QUALITY_CLASSES.join('|')})[pi]?(?![a-z\\d])`, 'i');

// Numeri romani e numeri in lettere che i siti scrivono in cifre ("Gladiator II" → "Gladiator 2",
// "Dune Part Two" → "Dune Part 2"). Niente I, V, X: da soli sono troppo spesso parole o sigle
const ROMAN_NUMERALS = { II: 2, III: 3, IV: 4, VI: 6, VII: 7, VIII: 8, IX: 9 };
const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

function numbersAsDigits(title) {
  return title
    .replace(/\b(II|III|IV|VI|VII|VIII|IX)\b/g, (roman) => String(ROMAN_NUMERALS[roman]))
    .replace(/\b(Part|Chapter|Vol(?:ume)?\.?)\s+([A-Za-z]+)\b/gi, (match, label, word) =>
      NUMBER_WORDS[word.toLowerCase()] ? `${label} ${NUMBER_WORDS[word.toLowerCase()]}` : match,
    );
}

// Cifre arabo-indiane e persiane ("ولاد رزق ٢") → cifre ASCII
function toAsciiDigits(str) {
  return str
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/**
 * Query da provare sui siti, in ordine (si passa alla successiva solo se la precedente non
 * trova nulla), a partire dai titoli di titleResolver:
 *   1. il titolo così com'è, poi con le cifre in ASCII ("ولاد رزق ٢" → "ولاد رزق 2")
 *   2. senza parentesi né punteggiatura, che spezzano le ricerche di alcuni siti
 *      ("طالع نازل: الحب اللي كان" → "طالع نازل الحب اللي كان", "Shogun (2024)" → "Shogun")
 *   3. per i titoli in caratteri latini, con i numeri in cifre ("Gladiator II" → "Gladiator 2",
 *      "Dune: Part Two" → "Dune Part 2", come li scrive EgyDead)
 *   4. senza il sottotitolo che i siti spesso omettono ("طالع نازل: الحب اللي كان" →
 *      "طالع نازل", come lo intitola Akwam), solo per il titolo principale e solo se è in
 *      arabo, cioè per i contenuti arabi (titleResolver lo mette per primo)
 * Altrove il sottotitolo resta: "Dexter: Resurrection" ridotto a "Dexter" troverebbe la
 * serie del 2006 e restituirebbe l'episodio sbagliato, e lo stesso farebbe la traduzione
 * araba "دكستر: القيامة" ridotta a "دكستر".
 * @param {string[]} titles - Da titleResolver, il principale per primo
 * @returns {string[]} query uniche
 */
function searchQueries(titles) {
  const queries = [];
  titles.forEach((title, i) => {
    const ascii = toAsciiDigits(title);
    const cleaned = ascii
      .replace(/\s*[([{][^)\]}]*[)\]}]/g, ' ')
      .replace(/[^\p{L}\p{N}\p{M}\s]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    queries.push(title, ascii, cleaned);
    if (!/\p{Script=Arabic}/u.test(title)) queries.push(numbersAsDigits(cleaned));
    if (i === 0 && /\p{Script=Arabic}/u.test(title)) queries.push(ascii.split(/\s*[:：|]\s*|\s+[-–]\s+/)[0].trim());
  });
  return [...new Set(queries.filter(Boolean))];
}

/**
 * Scompone il titolo di una scheda:
 *   "فيلم Little Children 2006 مترجم"                          → film "Little Children", 2006
 *   "مشاهدة فيلم Mortal Kombat II 2026 مترجم اونلاين"           → film "Mortal Kombat II", 2026
 *   "مشاهدة فيلم ولاد رزق 2 2019 كامل اون لاين HD"              → film "ولاد رزق 2", 2019
 *   "مسلسل Batman Caped Crusader الموسم الثاني الحلقة 3 مترجمة" → stagione 2, episodio 3
 *   "مسلسل حياة قلبي 8 الحلقة 118 مدبلجة"                       → nome "حياة قلبي 8", episodio 118
 * Una stagione indicata solo dal numero finale ("حياة قلبي 8") si risolve in matchSeries,
 * che conosce il titolo cercato.
 * @param {string} title - Già decodificato
 * @returns {{type: string, name: string, year: number|null, season: number|null, episode: number|null}}
 */
function parseTitle(title) {
  // "مشاهدة" ("guarda") apre i titoli di alcuni siti: non fa parte del nome
  const text = title.replace(/^مشاهدة\s+/, '');
  const type = /^فيلم\s/.test(text) ? 'movie' : 'series';
  // Il prefisso può ripetersi: "مشاهدة فيلم فيلم مأساة…"
  let name = text
    .replace(/^(?:(?:فيلم|مسلسل|برنامج|انمي|كرتون)\s+)+/, '')
    .split(NAME_END_RE)[0]
    .trim();

  let year = null;
  const yearMatch = type === 'movie' ? /\s((?:19|20)\d{2})$/.exec(name) : null;
  if (yearMatch) {
    year = Number(yearMatch[1]);
    name = name.slice(0, yearMatch.index);
  }

  const episode = Number(/الحلقة\s*(\d+)/.exec(text)?.[1]) || null;
  return { type, name, year, season: parseSeason(text), episode };
}

/**
 * Schede elencate in una pagina (risultati, griglie di episodi), senza doppioni.
 * @param {string} html
 * @param {RegExp} linkRe - Globale, con due gruppi: identificativo della scheda e titolo
 * @returns {Array<{id: string, title: string} & ReturnType<typeof parseTitle>>}
 */
function parseEntries(html, linkRe) {
  const byId = new Map();
  for (const [, id, rawTitle] of html.matchAll(linkRe)) {
    if (byId.has(id)) continue;
    const title = decodeEntities(rawTitle).replace(/\s+/g, ' ').trim();
    byId.set(id, { id, title, ...parseTitle(title) });
  }
  return [...byId.values()];
}

/**
 * Pertinenza del nome di una scheda rispetto alla query. Molti siti scrivono il nome in
 * arabo e in inglese insieme ("لعبة الحبار Squid Game"): conta anche la sola parte nella
 * scrittura della query, così per "Squid Game" quel nome vale come esatto e batte
 * "Squid Game The Challenge", che con il nome intero vinceva.
 * @returns {number} come relevance in akwamSearch.js
 */
function nameRelevance(name, query) {
  // Parole consecutive della stessa scrittura; cifre e simboli restano con le vicine
  const groups = [];
  for (const word of name.split(/\s+/).filter(Boolean)) {
    const script = /\p{Script=Arabic}/u.test(word) ? 'ar' : /\p{Script=Latin}/u.test(word) ? 'la' : null;
    const last = groups[groups.length - 1];
    if (last && (script === null || last.script === null || script === last.script)) {
      last.words.push(word);
      last.script ??= script;
    } else {
      groups.push({ script, words: [word] });
    }
  }
  const parts = groups.length > 1 ? groups.map((g) => g.words.join(' ')) : [];
  return Math.max(relevance(name, query), ...parts.map((part) => relevance(part, query)));
}

/**
 * Tiene le schede di film con il nome più vicino alla query e l'anno compatibile.
 * @param {Array<ReturnType<typeof parseTitle>>} entries
 * @returns {object[]} dalla più pertinente
 */
function matchMovies(entries, query, year) {
  return entries
    .filter((e) => e.type === 'movie')
    .filter((e) => !year || !e.year || Math.abs(e.year - year) <= YEAR_TOLERANCE)
    .map((e) => ({ ...e, score: nameRelevance(e.name, query) }))
    .filter((e) => e.score >= MIN_RELEVANCE)
    .sort((a, b) => b.score - a.score);
}

/**
 * Tiene le schede della stagione richiesta, solo per il nome più vicino alla query:
 * cercando "Batman" non devono passare gli episodi di "Batman Caped Crusader" se c'è
 * una serie che si chiama esattamente così.
 * Senza "الموسم", un numero finale che non fa parte del titolo cercato è la stagione
 * ("حياة قلبي 8" → 8); senza nessuna indicazione la stagione è la prima.
 * @param {Array<ReturnType<typeof parseTitle>>} entries
 * @param {number|null} season - null: schede della serie di qualsiasi stagione
 * @returns {object[]}
 */
function matchSeries(entries, query, season) {
  const matches = [];
  for (const entry of entries) {
    if (entry.type !== 'series') continue;
    let { name, season: entrySeason } = entry;
    const trailing = /^(.*\S)\s+(\d{1,2})$/.exec(name);
    if (entrySeason === null && trailing && !query.trim().endsWith(trailing[2])) {
      name = trailing[1];
      entrySeason = Number(trailing[2]);
    }
    const score = nameRelevance(name, query);
    const seasonMatches = season === null || (entrySeason ?? 1) === season;
    if (score >= MIN_RELEVANCE && seasonMatches) matches.push({ ...entry, score });
  }
  const best = Math.max(0, ...matches.map((m) => m.score));
  return matches.filter((m) => m.score === best);
}

/**
 * Decodifica gli script compressi con eval(function(p,a,c,k,e,d){…}). Ogni parola del
 * codice è un indice in base `a` nel dizionario `k`: basta sostituirle, senza eseguire nulla.
 * @param {string} html
 * @returns {string[]} codice decodificato di ogni script trovato
 */
function unpackScripts(html) {
  const unescape = (s) => s.replace(/\\(.)/g, '$1');
  return [...html.matchAll(PACKER_RE)].map(([, code, base, , dictionary]) => {
    const radix = Number(base);
    const words = unescape(dictionary).split('|');
    return unescape(code).replace(/\b\w+\b/g, (word) => {
      let index = 0;
      for (const char of word) {
        const digit = PACKER_DIGITS.indexOf(char);
        if (digit === -1 || digit >= radix) return word;
        index = index * radix + digit;
      }
      return words[index] || word;
    });
  });
}

/**
 * Etichetta di qualità da una risoluzione. Conta anche la larghezza, come si usa per i
 * film: 1920x800 (formato cinema) è 1080p, 1728x720 è 720p, 854x356 è 480p.
 * @returns {string} "1080p", "720p"…
 */
function qualityLabel(width, height) {
  const equivalent = Math.max(height, Math.round((width * 9) / 16));
  // Classe standard più vicina per difetto, con un margine per i ritagli (1918x1036 → 1080p)
  const standard = QUALITY_CLASSES.find((classHeight) => equivalent * 1.05 >= classHeight) || equivalent;
  return `${standard}p`;
}

/**
 * Qualità da un testo: nome di un file, etichetta di una tab, badge, nome di uno stream.
 * I numeri hanno la precedenza sulle sigle: "Film.720p.HDTV.mp4" è 720p, non Full HD.
 *   "1080p", "720P", "1920x1080" → numero · "4K", "UHD" → 2160p
 *   "FHD", "Full HD", "FullHD" → 1080p · "HD" → 720p
 * @param {string} text
 * @returns {string|null} "1080p", "720p"…; null se il testo non indica la qualità
 */
function qualityFromText(text) {
  const number = QUALITY_NUMBER_RE.exec(text)?.[1];
  if (number) return `${number}p`;
  if (/\b(?:4k|uhd)\b/i.test(text)) return '2160p';
  if (/\b(?:fhd|full[\s._-]?hd)\b/i.test(text)) return '1080p';
  if (/\bhd\b/i.test(text)) return '720p';
  return null;
}

module.exports = {
  searchQueries,
  parseTitle,
  parseEntries,
  matchMovies,
  matchSeries,
  unpackScripts,
  qualityLabel,
  qualityFromText,
};
