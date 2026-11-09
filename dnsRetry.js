'use strict';

/**
 * dnsRetry.js — nuovo tentativo quando il nome di un sito non si risolve
 *
 * I DNS dei siti e dei loro host video sono lenti: la prima richiesta dopo un po' di
 * inattività spesso fallisce (EAI_AGAIN, ENOTFOUND) e qualche secondo dopo il nome si
 * risolve. Misurato a novembre 2026 su akwam.ss, uqload.is, dhtpre.com, vidaraa.cc: anche
 * 1.1.1.1 e 8.8.8.8 rispondono SERVFAIL per 1-2 s, poi Windows tiene l'errore per ~4,5 s.
 * Gli altri errori (404, timeout) non si ripetono: chi chiama li salta subito.
 */

// Pause prima di ogni nuovo tentativo: coprono la finestra di ~4,5 s dell'errore in cache
const RETRY_DELAYS_MS = [2000, 3000];

const DNS_ERROR_CODES = new Set(['EAI_AGAIN', 'ENOTFOUND']);

// fetch mette il codice in err.cause, axios direttamente in err
const isDnsError = (err) => DNS_ERROR_CODES.has(err?.cause?.code ?? err?.code);

/**
 * @template T
 * @param {() => Promise<T>} attempt - Avvia la richiesta. Viene richiamata a ogni tentativo,
 *   quindi deve creare da sé il proprio AbortSignal.timeout
 * @returns {Promise<T>}
 */
async function withDnsRetry(attempt) {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      return await attempt();
    } catch (err) {
      if (!isDnsError(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return attempt();
}

module.exports = { withDnsRetry };
