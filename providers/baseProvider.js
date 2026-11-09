'use strict';

/**
 * baseProvider.js — classe base astratta per tutte le sorgenti di flussi
 *
 * Per aggiungere un provider (vedi providers/akwamProvider.js come esempio):
 *   1. crea providers/nuovoProvider.js ed estendi BaseProvider
 *   2. sovrascrivi getStreams(id, type) restituendo oggetti stream Stremio
 *   3. registra un'istanza in providers/index.js
 *
 * Oggetto stream minimo: { url, title }. Campi utili:
 *   name                          etichetta a sinistra (default: nome del provider). Inizia
 *                                 con la qualità ("1080p - Akwam"): index.js ordina da lì
 *   title                         descrizione su più righe ("1080p · 2.1 GB")
 *   behaviorHints.notWebReady     true se il flusso richiede header o non è HTTPS/MP4/HLS
 *   behaviorHints.proxyHeaders    { request: { Referer, 'User-Agent' } } per CDN protette
 *   behaviorHints.bingeGroup      stessa stringa tra episodi → riproduzione automatica del successivo
 *
 * Per servire un file tramite questo server (scaricato con gli header del CDN ed eliminato
 * a fine visione): url = ephemeralCache.createStreamUrl(url, headers), da streaming/ephemeralCache.js
 *
 * Per i siti che incorporano i video di altri host (iframe dei "server"): resolveServers,
 * selectFiles e toStreams da providers/embedHosts.js estraggono, verificano ed etichettano
 * i flussi; titoli e corrispondenze sono in providers/scrapingHelpers.js
 */

class BaseProvider {
  /**
   * @param {object}   options
   * @param {string}   options.name         nome mostrato nella lista dei flussi
   * @param {string[]} [options.types]      tipi gestiti: 'movie', 'series'
   * @param {string[]} [options.idPrefixes] prefissi ID gestiti ('tt', 'ipt:'); vuoto = tutti
   */
  constructor({ name, types = ['movie', 'series'], idPrefixes = [] } = {}) {
    if (new.target === BaseProvider) {
      throw new TypeError('BaseProvider è astratta: estendila invece di istanziarla');
    }
    if (!name) throw new TypeError(`${new.target.name}: l'opzione "name" è obbligatoria`);

    this.name = name;
    this.types = types;
    this.idPrefixes = idPrefixes;
  }

  // Filtro rapido usato da index.js: evita di interrogare provider che non gestiscono il contenuto
  supports(id, type) {
    if (!this.types.includes(type)) return false;
    return this.idPrefixes.length === 0 || this.idPrefixes.some((prefix) => id.startsWith(prefix));
  }

  /**
   * Scompone un ID Stremio. Film: "tt0111161" o "ipt:sintel".
   * Episodi: ID base + stagione + episodio ("tt0944947:1:2", "ipt:serie-esempio:1:2").
   *
   * @returns {{ baseId: string, season: number|null, episode: number|null }}
   */
  parseId(id, type) {
    const match = type === 'series' ? /^(.+):(\d+):(\d+)$/.exec(id) : null;
    if (!match) return { baseId: id, season: null, episode: null };
    return { baseId: match[1], season: Number(match[2]), episode: Number(match[3]) };
  }

  /**
   * Da sovrascrivere nelle sottoclassi.
   *
   * @param {string} id   ID Stremio del contenuto (per le serie include stagione ed episodio)
   * @param {string} type 'movie' | 'series'
   * @returns {Promise<object[]>} oggetti stream Stremio; [] se il provider non trova nulla
   */
  async getStreams(id, type) { // eslint-disable-line no-unused-vars
    return [];
  }
}

module.exports = BaseProvider;
