'use strict';

/**
 * cdnClient.js — client HTTP per i CDN dei video, usato dalla cache (ephemeralCache.js)
 *
 * Alcuni CDN usano certificati scaduti o autofirmati, che fermerebbero il download: la
 * verifica è disattivata solo per queste richieste, non per il resto dell'addon.
 * keepAlive come nell'agent predefinito di Node: Range e segmenti HLS riusano la connessione.
 */

const https = require('https');
const axios = require('axios');

// axios applica il timeout solo fino all'arrivo degli header: il download può durare quanto serve
const CONNECT_TIMEOUT_MS = 15000;

const cdn = axios.create({
  httpsAgent: new https.Agent({ rejectUnauthorized: false, keepAlive: true }),
  responseType: 'stream',
  timeout: CONNECT_TIMEOUT_MS,
});

module.exports = { cdn };
