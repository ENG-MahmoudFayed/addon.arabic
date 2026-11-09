'use strict';

/**
 * catalogService.js — cataloghi e metadati per gli handler di index.js
 *
 * I dati arrivano da sampleLibrary.json. Per usare una sorgente reale
 * (database, API esterna, playlist M3U...) basta reimplementare getCatalog()
 * e getMeta() mantenendo le stesse firme: index.js non cambia.
 */

const library = require('./sampleLibrary.json');

// Stremio chiede i cataloghi a pagine da 100 (extra.skip = 0, 100, 200...)
const PAGE_SIZE = 100;

// Catalogo dichiarato in manifest.json → criterio di selezione sulla libreria.
// Nuovo catalogo personalizzato = una voce qui + una voce in manifest.catalogs.
const CATALOGS = {
  'ipt-movies': (item) => item.type === 'movie',
  'ipt-series': (item) => item.type === 'series',
};

// Nella griglia del catalogo bastano i campi di anteprima: gli episodi arrivano dal meta handler
function toMetaPreview({ id, type, name, poster, genres, releaseInfo, description }) {
  return { id, type, name, poster, genres, releaseInfo, description };
}

/**
 * @param {string} type       'movie' | 'series'
 * @param {string} catalogId  id del catalogo in manifest.json
 * @param {object} [extra]    { search, genre, skip } — solo quelli dichiarati nel manifest
 * @returns {object[]} metaPreview
 */
function getCatalog(type, catalogId, extra = {}) {
  const select = CATALOGS[catalogId];
  if (!select) return [];

  const search = extra.search ? extra.search.trim().toLowerCase() : '';
  const skip = Number(extra.skip) || 0;

  return library
    .filter((item) => item.type === type && select(item))
    .filter((item) => !extra.genre || (item.genres || []).includes(extra.genre))
    .filter((item) => !search || item.name.toLowerCase().includes(search))
    .slice(skip, skip + PAGE_SIZE)
    .map(toMetaPreview);
}

/**
 * @returns {object|null} meta completo (con `videos` per le serie), null se l'ID non esiste
 */
function getMeta(type, id) {
  return library.find((item) => item.type === type && item.id === id) || null;
}

module.exports = { getCatalog, getMeta };
