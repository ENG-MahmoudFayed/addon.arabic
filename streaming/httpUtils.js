'use strict';

/**
 * httpUtils.js — parti comuni alle risposte della cache (ephemeralCache.js e i download)
 */

const CORS = { 'Access-Control-Allow-Origin': '*' };

const VIDEO_TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
};

function sendError(res, status, message) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...CORS });
  res.end(message);
}

/**
 * Interpreta l'header Range. Un Range multiplo viene ignorato (risposta col file intero).
 * @returns {{start: number, end: number}|null|false} null senza Range, false se fuori dal file
 */
function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!match || (!match[1] && !match[2])) return null;

  // "bytes=-500": gli ultimi 500 byte
  const start = match[1] ? Number(match[1]) : Math.max(size - Number(match[2]), 0);
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : false;
}

function formatMB(bytes) {
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

module.exports = { CORS, VIDEO_TYPES, sendError, parseRange, formatMB };
