'use strict';

/**
 * titleResolver.js — titoli da cercare sui siti, a partire dall'ID di Stremio
 *
 * Usato da tutti i provider (Akwam, Fushaar, CimaClub, Laroza, EgyDead), che cercano per titolo.
 * Usa TMDB (titoli in arabo) e Cinemeta (titoli in inglese, da IMDb).
 *
 * Alcuni contenuti arabi su TMDB non hanno l'ID IMDb, e Cinemeta ne conosce solo la
 * traslitterazione ("Al Sharar"), che i siti arabi non usano. In quel caso il titolo arabo
 * ("الشرار") si cerca tra i contenuti TMDB in arabo dello stesso anno e paese, confrontando
 * le consonanti (vedi findArabicTitleBySound).
 */

const SOURCE_NAME = 'Titoli';

// Chiave di TMDB dalla variabile d'ambiente TMDB_API_KEY: va bene sia la "API Key" (v3)
// sia il "Read Access Token" (v4). Senza chiave i titoli arrivano solo da Cinemeta.
const TMDB_API_KEY = (process.env.TMDB_API_KEY || '').trim();

const TMDB_BASE = 'https://api.themoviedb.org/3';

// Caratteri arabi: con language=ar TMDB restituisce l'inglese se manca la traduzione
const ARABIC_SCRIPT_RE = /\p{Script=Arabic}/u;

// Altri nomi utili solo se in caratteri latini o arabi (i siti non usano altri alfabeti)
const READABLE_TITLE_RE = /^[\p{Script=Latin}\p{Script=Arabic}\p{N}\p{P}\p{S}\p{Zs}]+$/u;

// Altri nomi restituiti al massimo
const MAX_ALIASES = 3;

// Paesi arabi come li scrive Cinemeta → codice ISO per le ricerche su TMDB
const ARAB_COUNTRIES = {
  Algeria: 'DZ', Bahrain: 'BH', Egypt: 'EG', Iraq: 'IQ', Jordan: 'JO', Kuwait: 'KW',
  Lebanon: 'LB', Libya: 'LY', Morocco: 'MA', Oman: 'OM', Palestine: 'PS', Qatar: 'QA',
  'Saudi Arabia': 'SA', Sudan: 'SD', Syria: 'SY', Tunisia: 'TN', 'United Arab Emirates': 'AE',
  Yemen: 'YE',
};

// Pagine di risultati TMDB (20 ciascuna) per anno nella ricerca per traslitterazione
const SOUND_SEARCH_PAGES = 3;

/**
 * Nome, anno, paese e lingua di un contenuto su Cinemeta (titoli in inglese, da IMDb).
 * @param {string} type
 * @param {string} imdbId
 * @returns {Promise<{name?: string, year?: number, country?: string, language?: string}>}
 */
async function fetchCinemeta(type, imdbId) {
  const res = await fetch(`https://v3-cinemeta.strem.io/meta/${type}/${imdbId}.json`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const meta = (await res.json())?.meta;
  return {
    name: meta?.name?.trim(),
    // Le serie spesso hanno solo releaseInfo ("2024–")
    year: parseInt(meta?.year || meta?.releaseInfo, 10) || undefined,
    country: meta?.country,
    language: meta?.language,
  };
}

/**
 * Chiamata alle API di TMDB in arabo.
 * @param {string} path - Es. "/find/tt1234567" o "/tv/12345"
 * @param {Object<string, string>} [params]
 * @returns {Promise<object>}
 */
async function tmdbGet(path, params = {}) {
  const url = new URL(TMDB_BASE + path);
  for (const [key, value] of Object.entries({ language: 'ar', ...params })) {
    url.searchParams.set(key, value);
  }

  // Il Read Access Token (v4) è un JWT e va nell'header, la API Key (v3) nell'URL
  const headers = {};
  if (TMDB_API_KEY.startsWith('eyJ')) headers.Authorization = `Bearer ${TMDB_API_KEY}`;
  else url.searchParams.set('api_key', TMDB_API_KEY);

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  // Solo lo stato nell'errore: l'URL contiene la chiave
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * Titoli e anno di un contenuto su TMDB.
 * @param {string} id - ID base: "tt1234567" o "tmdb:12345"
 * @param {string} type - 'movie' | 'series'
 * @returns {Promise<{arabic?: string, english?: string, isArabic: boolean, year?: number,
 *   aliases: string[]}|null>}
 */
async function fetchTmdb(id, type) {
  let item;
  if (id.startsWith('tmdb:')) {
    // Le traduzioni danno anche il titolo inglese, che Cinemeta non può fornire senza ID
    // IMDb; i titoli alternativi arrivano nella stessa richiesta
    item = await tmdbGet(`/${type === 'movie' ? 'movie' : 'tv'}/${id.slice('tmdb:'.length)}`, {
      append_to_response: 'translations,alternative_titles',
    });
  } else {
    const found = await tmdbGet(`/find/${id}`, { external_source: 'imdb_id' });
    item = (type === 'movie' ? found.movie_results : found.tv_results)?.[0];
  }
  if (!item) return null;

  const isArabic = item.original_language === 'ar';
  const original = (item.original_title || item.original_name || '').trim();
  const localized = (item.title || item.name || '').trim();
  const translation = item.translations?.translations?.find((t) => t.iso_639_1 === 'en')?.data;
  const english = translation?.title || translation?.name || (item.original_language === 'en' ? original : '');
  // Film: alternative_titles.titles; serie: alternative_titles.results
  const alternatives = item.alternative_titles?.titles || item.alternative_titles?.results || [];

  return {
    // Per un contenuto arabo il titolo originale è quello usato dai siti arabi
    arabic: [isArabic ? original : '', localized].find((t) => ARABIC_SCRIPT_RE.test(t)),
    english: english.trim() || undefined,
    isArabic,
    year: parseInt(item.release_date || item.first_air_date, 10) || undefined,
    aliases: [original, ...alternatives.map((t) => t.title)],
  };
}

// ─── Titolo arabo da una traslitterazione ────────────────────────────────────

// Lettere arabe → suono, nella stessa forma della traslitterazione latina più comune.
// Le lettere deboli (ا و ي ع ء ة ى) mancano: in latino diventano vocali o spariscono
const ARABIC_SOUNDS = {
  ب: 'b', ت: 't', ث: 't', ط: 't', د: 'd', ذ: 'd', ض: 'd', ج: 'j', ح: 'h', ه: 'h', خ: 'X',
  ر: 'r', ز: 'z', ظ: 'z', س: 's', ص: 's', ش: 'S', غ: 'G', ف: 'f', ق: 'k', ك: 'k', ل: 'l',
  م: 'm', ن: 'n',
};

// Lettere doppie consecutive contano una volta: "Hassan" e "حسن" danno entrambe "hsn"
const collapse = (letters) => letters.filter((ch, i) => ch !== letters[i - 1]);

/**
 * Scheletro di consonanti di un titolo arabo: "الشرار" → "Srr", "باب الحارة" → "bblhr".
 * L'articolo iniziale "ال" non conta (in latino diventa "Al", "El", "Ash-"…).
 */
function arabicSkeleton(text) {
  const letters = [...text.replace(/[ً-ٰٟ]/g, '').trim().replace(/^ال/, '')];
  return collapse(letters).map((ch) => ARABIC_SOUNDS[ch] || '').join('');
}

/**
 * Scheletro di consonanti di una traslitterazione: "Al Sharar" → "Srr", "Bab El Hara" →
 * "bblhr". Digrammi come una lettera araba (sh → ش, kh → خ, gh → غ), cifre dell'arabizi
 * (7 → ح, 5 → خ), vocali, w e y tolte.
 */
function latinSkeleton(text) {
  const normalized = text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .replace(/^(?:al|el)[\s-]+|^[ae][dnrstz]h?-/, '')
    .replace(/kh/g, 'X')
    .replace(/sh|ch/g, 'S')
    .replace(/gh/g, 'G')
    .replace(/th/g, 't')
    .replace(/dh/g, 'd')
    .replace(/7/g, 'h')
    .replace(/5/g, 'X')
    .replace(/[qc]/g, 'k')
    .replace(/g/g, 'j')
    .replace(/p/g, 'b')
    .replace(/v/g, 'f');
  return collapse([...normalized]).filter((ch) => /[bdfhjklmnrstzXSG]/.test(ch)).join('');
}

/**
 * Cerca su TMDB il contenuto in arabo di cui `name` è la traslitterazione: stesso anno
 * (o quello prima o dopo), stesso paese se noto, stesso scheletro di consonanti. Vale
 * solo se un unico contenuto corrisponde.
 * @param {string} name - Traslitterazione da Cinemeta ("Al Sharar")
 * @param {string} type - 'movie' | 'series'
 * @param {number} year
 * @param {string} [country] - Paese da Cinemeta ("Saudi Arabia")
 * @returns {Promise<{arabic: string, english: string, isArabic: true, year: number, aliases: string[], tmdbId: number}|null>}
 */
async function findArabicTitleBySound(name, type, year, country) {
  const target = latinSkeleton(name);
  // Due o tre consonanti corrispondono a troppi titoli
  if (target.length < 3) return null;

  const isMovie = type === 'movie';
  const countryCode = ARAB_COUNTRIES[String(country || '').split(',')[0].trim()];
  for (const candidateYear of [year, year - 1, year + 1]) {
    const matches = [];
    for (let page = 1; page <= SOUND_SEARCH_PAGES; page++) {
      const data = await tmdbGet(`/discover/${isMovie ? 'movie' : 'tv'}`, {
        with_original_language: 'ar',
        [isMovie ? 'primary_release_year' : 'first_air_date_year']: String(candidateYear),
        ...(countryCode && { with_origin_country: countryCode }),
        page: String(page),
      });
      for (const item of data.results || []) {
        const arabic = [item.original_title || item.original_name, item.title || item.name].find((t) =>
          ARABIC_SCRIPT_RE.test(t || ''),
        );
        if (arabic && arabicSkeleton(arabic) === target) matches.push({ item, arabic: arabic.trim() });
      }
      if (page >= (data.total_pages || 0)) break;
    }
    if (matches.length > 1) return null; // ambiguo: meglio la sola traslitterazione
    if (matches.length === 1) {
      const [{ item, arabic }] = matches;
      return {
        arabic,
        english: name,
        isArabic: true,
        year: parseInt(item.release_date || item.first_air_date, 10) || year,
        aliases: [],
        tmdbId: item.id,
      };
    }
  }
  return null;
}

/**
 * Titoli da cercare, in ordine, e anno del film.
 *
 * I siti arabi intitolano in arabo i contenuti arabi ("الاختيار") e in inglese gli altri
 * ("Inception", non "استهلال"): il titolo arabo di TMDB va per primo solo se la
 * lingua originale è l'arabo, altrimenti resta come ultimo tentativo. TMDB e
 * Cinemeta si interrogano in parallelo: se uno dei due fallisce vale l'altro, e per
 * i contenuti arabi trovati su TMDB non si aspetta Cinemeta.
 *
 * @param {string} id - ID base senza stagione/episodio: "tt1234567" o "tmdb:12345"
 * @param {string} type - 'movie' | 'series'
 * @returns {Promise<{titles: string[], year?: number, aliases: string[], isArabic: boolean|null}|null>}
 *   null se non trova nessun titolo. aliases: altri nomi da TMDB (originale, alternativi),
 *   da provare solo dopo i titoli. isArabic: produzione araba (lingua originale araba);
 *   null se né TMDB né Cinemeta indicano la lingua
 */
async function resolveTitles(id, type) {
  const isTmdbId = id.startsWith('tmdb:');
  if (isTmdbId && !TMDB_API_KEY) {
    console.log(`[${SOURCE_NAME}] ${id}: per gli ID tmdb: serve TMDB_API_KEY`);
    return null;
  }

  // Le due richieste partono insieme; Cinemeta conosce solo gli ID IMDb
  let cinemetaWanted = true;
  const tmdbRequest = TMDB_API_KEY
    ? fetchTmdb(id, type).catch((err) => {
        console.error(`[${SOURCE_NAME}] Errore TMDB per ${id}: ${err.message}`);
        return null;
      })
    : null;
  const cinemetaRequest = isTmdbId
    ? null
    : fetchCinemeta(type, id).catch((err) => {
        if (cinemetaWanted) console.error(`[${SOURCE_NAME}] Errore Cinemeta per ${id}: ${err.message}`);
        return null;
      });

  // Contenuto arabo con titolo arabo: Cinemeta non serve, e alla prima richiesta di un
  // ID poco noto può metterci secondi (fino al timeout), quindi non lo si aspetta
  let tmdb = await tmdbRequest;
  cinemetaWanted = !(tmdb?.isArabic && tmdb.arabic);
  const cinemeta = cinemetaWanted ? await cinemetaRequest : null;

  // Contenuto arabo che TMDB non collega all'ID IMDb: il titolo arabo si cerca dalla
  // traslitterazione di Cinemeta ("Al Sharar" → "الشرار")
  const arabicOnCinemeta =
    /arabic/i.test(cinemeta?.language || '') || Boolean(ARAB_COUNTRIES[String(cinemeta?.country || '').split(',')[0].trim()]);
  if (!tmdb && TMDB_API_KEY && cinemeta?.name && cinemeta.year && arabicOnCinemeta && !ARABIC_SCRIPT_RE.test(cinemeta.name)) {
    tmdb = await findArabicTitleBySound(cinemeta.name, type, cinemeta.year, cinemeta.country).catch((err) => {
      console.error(`[${SOURCE_NAME}] Ricerca per traslitterazione su TMDB fallita per ${id}: ${err.message}`);
      return null;
    });
    if (tmdb) console.log(`[${SOURCE_NAME}] ${id}: "${cinemeta.name}" → "${tmdb.arabic}" (TMDB ${tmdb.tmdbId}, stesso anno e paese)`);
  }

  const english = cinemeta?.name || tmdb?.english;
  const ordered = tmdb?.isArabic ? [tmdb.arabic, english] : [english, tmdb?.arabic];
  const titles = [...new Set(ordered.filter(Boolean))];
  if (titles.length === 0) return null;

  // L'anno serve solo ai film: per le serie Cinemeta dà un intervallo ("2008–2013")
  const year = type === 'movie' ? cinemeta?.year || tmdb?.year : undefined;

  const aliases = [...new Set((tmdb?.aliases || []).map((t) => t?.trim()))]
    .filter((t) => t && READABLE_TITLE_RE.test(t) && !titles.includes(t))
    .slice(0, MAX_ALIASES);

  // Lingua originale: TMDB se conosce il contenuto, altrimenti la prima lingua di Cinemeta
  // ("Arabic", "English, Arabic"…). Un doppiaggio arabo non conta: la lingua è quella originale
  const firstLanguage = String(cinemeta?.language || '').split(',')[0].trim();
  const isArabic = tmdb ? tmdb.isArabic : firstLanguage ? /^arabic$/i.test(firstLanguage) : null;

  return { titles, year, aliases, isArabic };
}

// Ogni provider risolve i titoli dello stesso contenuto, e index.js ne controlla la lingua:
// una sola richiesta a TMDB e Cinemeta per tutti, condivisa anche mentre è in corso
const RESOLVED_TTL_MS = 30 * 60 * 1000;
const MAX_RESOLVED = 1000;
const resolved = new Map(); // "type:id" → { promise, at }

/**
 * Come resolveTitles, con i risultati riusati per RESOLVED_TTL_MS. Un risultato null
 * (TMDB e Cinemeta irraggiungibili, titolo sconosciuto) non resta in memoria: alla
 * richiesta successiva si riprova.
 * @param {string} id - ID base senza stagione/episodio: "tt1234567" o "tmdb:12345"
 * @param {string} type - 'movie' | 'series'
 */
function resolveArabicTitle(id, type) {
  const key = `${type}:${id}`;
  const cached = resolved.get(key);
  if (cached && Date.now() - cached.at < RESOLVED_TTL_MS) return cached.promise;

  const promise = resolveTitles(id, type).then(
    (result) => {
      if (!result) resolved.delete(key);
      return result;
    },
    (err) => {
      resolved.delete(key);
      throw err;
    },
  );
  resolved.delete(key);
  resolved.set(key, { promise, at: Date.now() });
  if (resolved.size > MAX_RESOLVED) resolved.delete(resolved.keys().next().value);
  return promise;
}

module.exports = { resolveArabicTitle };
