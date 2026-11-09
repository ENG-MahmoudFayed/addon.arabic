'use strict';

/**
 * linkStats.js — tempo di risposta dei CDN misurato quando i provider verificano i link
 *
 * I provider controllano ogni link pochi secondi prima di rispondere a Stremio
 * (ephemeralCache.checkSource, embedHosts.probeStream): il tempo di quel controllo dice
 * quale server è il più rapido, senza richieste in più. index.js lo usa per ordinare i
 * flussi della stessa qualità.
 */

// Un tempo vale per la risposta in corso, non per sempre: dopo questo intervallo è vecchio
const MAX_AGE_MS = 15 * 60 * 1000;

// Limite di memoria: si eliminano per primi i tempi più vecchi
const MAX_ENTRIES = 5000;

// url → { ms, at }
const latencies = new Map();

/**
 * @param {string} url - Link verificato (lo stesso che finisce nello stream)
 * @param {number} ms - Durata del controllo riuscito
 */
function recordLatency(url, ms) {
  latencies.delete(url);
  latencies.set(url, { ms, at: Date.now() });
  if (latencies.size > MAX_ENTRIES) latencies.delete(latencies.keys().next().value);
}

/** @returns {number|null} ms dell'ultimo controllo riuscito, null se mai verificato o troppo vecchio */
function latencyOf(url) {
  const entry = url && latencies.get(url);
  if (!entry || Date.now() - entry.at > MAX_AGE_MS) return null;
  return entry.ms;
}

module.exports = { recordLatency, latencyOf };
