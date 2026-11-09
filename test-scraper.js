#!/usr/bin/env node
'use strict';

/**
 * test-scraper.js — estrattore di flussi HLS (.m3u8)
 *
 * Scarica una pagina, cerca URL .m3u8 nel sorgente (anche dentro JSON escapato
 * o stringhe base64) e, se non ne trova, segue ricorsivamente iframe/embed.
 *
 * Uso:
 *   node test-scraper.js <url> [--depth 3] [--referer <url>] [--no-verify]
 *   TARGET_URL=<url> node test-scraper.js
 */

const axios = require('axios');
const cheerio = require('cheerio');

// ─── Configurazione ──────────────────────────────────────────────────────────

const CHROME_VERSION = '142';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  `(KHTML, like Gecko) Chrome/${CHROME_VERSION}.0.0.0 Safari/537.36`;
const ACCEPT_LANGUAGE = 'ar,en-US;q=0.9,en;q=0.8';

const TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_DEPTH = 3;
const MAX_FRAMES_PER_PAGE = 10;
const MAX_VERIFY = 5;

// iframe di pubblicità, social e captcha: non contengono mai il flusso
const IGNORED_FRAME_HOSTS = [
  'googlesyndication.com', 'doubleclick.net', 'googletagmanager.com', 'google.com',
  'recaptcha.net', 'hcaptcha.com', 'challenges.cloudflare.com',
  'facebook.com', 'twitter.com', 'x.com', 'instagram.com', 'tiktok.com',
  'disqus.com', 'youtube.com', 'youtube-nocookie.com',
];

// ─── Pattern di ricerca ──────────────────────────────────────────────────────

// URL assoluti o protocol-relative ("//cdn...") che terminano in .m3u8, con query opzionale
const M3U8_ABSOLUTE_RE = /(?:https?:)?\/\/[^\s"'`<>()\\]+?\.m3u8(?:\?[^\s"'`<>()\\]*)?/gi;
// .m3u8 dentro stringhe quotate, anche relativi ("/hls/live.m3u8?token=...")
const M3U8_QUOTED_RE = /["'`]([^"'`\s<>]+?\.m3u8(?:\?[^"'`\s<>]*)?)["'`]/gi;
// stringhe base64 che iniziano con "http" codificato ("aHR0c...")
const BASE64_URL_RE = /["'`](aHR0c[A-Za-z0-9+/=_-]{12,4000})["'`]/g;
// iframe/embed iniettati via JS (document.write, innerHTML...): invisibili al DOM statico
const FRAME_IN_SCRIPT_RE = /<(?:iframe|embed)\b[^>]*?\bsrc\s*=\s*\\?["']([^"'\\]+)\\?["']/gi;

const CF_CHALLENGE_RE =
  /<title>\s*Just a moment\.\.\.?\s*<\/title>|window\._cf_chl_opt|cf-browser-verification|Checking your browser before accessing/i;
const CF_BLOCKED_RE = /<title>\s*Attention Required! \| Cloudflare/i;
const CAPTCHA_RE =
  /challenges\.cloudflare\.com\/turnstile|class=["'][^"']*cf-turnstile|google\.com\/recaptcha\/api|recaptcha\/api\.js|hcaptcha\.com\/1\/api\.js|js\.hcaptcha\.com/i;
const PACKER_RE = /eval\(function\(p,a,c,k,e,[dr]\)/;
const JS_REQUIRED_RE =
  /please (?:enable|turn on) javascript|enable javascript (?:and cookies )?to (?:continue|view)|you need to enable javascript|يرجى تفعيل (?:ال)?جافا ?سكريبت/i;
const PLAYER_RE =
  /\b(hls(?:\.min)?\.js|jwplayer|clappr|video(?:\.min)?\.js|videojs|plyr|flowplayer|shaka-player|dplayer|artplayer|fluidplayer)\b/i;

// ─── Output ──────────────────────────────────────────────────────────────────

const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = {
  bold: paint('1'), dim: paint('2'), red: paint('31'), green: paint('32'),
  yellow: paint('33'), blue: paint('34'), cyan: paint('36'),
};

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function statusColor(status) {
  if (status >= 200 && status < 300) return c.green;
  if (status >= 300 && status < 400) return c.cyan;
  return c.red;
}

// ─── URL e headers ───────────────────────────────────────────────────────────

function normalizeUrl(input) {
  const value = String(input || '').trim();
  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value.replace(/^\/\//, '')}`;
  try {
    return new URL(withScheme).href;
  } catch {
    return null;
  }
}

// Risolve URL relativi e protocol-relative ("//host/path") rispetto alla pagina corrente
function toAbsoluteUrl(raw, baseUrl) {
  const value = String(raw || '').trim();
  if (!value || /^(about:|javascript:|data:|blob:|#)/i.test(value)) return null;
  try {
    const url = new URL(value, baseUrl);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function isIgnoredHost(hostname) {
  return IGNORED_FRAME_HOSTS.some((h) => hostname === h || hostname.endsWith(`.${h}`));
}

// Policy di default di Chrome (strict-origin-when-cross-origin):
// stessa origine → URL completo, origine diversa → solo "https://host/".
function refererFor(fromUrl, toUrl) {
  const from = new URL(fromUrl);
  return from.origin === new URL(toUrl).origin ? from.href : `${from.origin}/`;
}

// dest: 'document' (pagina), 'iframe' (frame incorporato), 'empty' (XHR del player)
function buildHeaders(targetUrl, { referer, dest = 'document' } = {}) {
  const target = new URL(targetUrl);
  // Senza un referer esplicito lo deriviamo dal dominio di destinazione
  const refererValue = referer || `${target.origin}/`;
  const refererOrigin = new URL(refererValue).origin;
  const crossSite = refererOrigin !== target.origin;
  const isXhr = dest === 'empty';

  const headers = {
    'User-Agent': USER_AGENT,
    Accept: isXhr
      ? '*/*'
      : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Accept-Language': ACCEPT_LANGUAGE,
    'Accept-Encoding': 'gzip, deflate, br',
    Referer: refererValue,
    'sec-ch-ua': `"Chromium";v="${CHROME_VERSION}", "Google Chrome";v="${CHROME_VERSION}", "Not_A Brand";v="99"`,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'Sec-Fetch-Dest': dest,
    'Sec-Fetch-Mode': isXhr ? 'cors' : 'navigate',
    'Sec-Fetch-Site': crossSite ? 'cross-site' : 'same-origin',
    Connection: 'keep-alive',
  };
  if (!isXhr) headers['Upgrade-Insecure-Requests'] = '1';
  if (isXhr && crossSite) headers.Origin = refererOrigin;
  return headers;
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

function describeNetworkError(err) {
  const code = err.code || err.cause?.code || '';
  if (/maxContentLength/i.test(err.message)) {
    return `Risposta troppo grande (oltre ${formatBytes(MAX_BODY_BYTES)})`;
  }
  const hints = {
    ECONNABORTED: `Timeout: nessuna risposta entro ${TIMEOUT_MS / 1000}s`,
    ETIMEDOUT: `Timeout: nessuna risposta entro ${TIMEOUT_MS / 1000}s`,
    ENOTFOUND: 'DNS: dominio inesistente o bloccato dal provider (prova un altro DNS o una VPN)',
    EAI_AGAIN: 'DNS temporaneamente non raggiungibile',
    ECONNREFUSED: 'Connessione rifiutata dal server',
    ECONNRESET: 'Connessione chiusa dal server (spesso firewall, blocco ISP o anti-bot)',
    EPROTO: 'Errore nel protocollo TLS/SSL',
    CERT_HAS_EXPIRED: 'Certificato TLS scaduto',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'Certificato TLS self-signed',
    SELF_SIGNED_CERT_IN_CHAIN: 'Certificato TLS self-signed nella catena',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'Catena del certificato TLS non verificabile',
    ERR_TLS_CERT_ALTNAME_INVALID: 'Il certificato TLS non corrisponde al dominio',
    ERR_FR_TOO_MANY_REDIRECTS: `Troppi redirect (oltre ${MAX_REDIRECTS}): possibile loop anti-bot`,
  };
  const hint = hints[code];
  return hint ? `${hint} [${code}]` : `${err.message}${code ? ` [${code}]` : ''}`;
}

function httpErrorHint(status) {
  if (status === 401) return 'autenticazione richiesta';
  if (status === 403) return 'accesso negato (anti-bot, geoblocco o Referer non accettato)';
  if (status === 404) return 'pagina non trovata';
  if (status === 410) return 'contenuto rimosso';
  if (status === 429) return 'troppe richieste (rate-limit)';
  if (status === 451) return 'non disponibile per motivi legali / geoblocco';
  if (status >= 500) return 'errore lato server';
  return 'risposta non valida';
}

async function fetchPage(url, { referer, dest } = {}) {
  const started = Date.now();
  let sentHeaders = {};
  try {
    sentHeaders = buildHeaders(url, { referer, dest });
    const res = await axios.get(url, {
      headers: sentHeaders,
      timeout: TIMEOUT_MS,
      maxRedirects: MAX_REDIRECTS,
      maxContentLength: MAX_BODY_BYTES,
      responseType: 'text',
      transformResponse: [(data) => data], // niente JSON.parse automatico
      validateStatus: () => true, // 4xx/5xx li gestiamo noi
    });
    const body = typeof res.data === 'string' ? res.data : String(res.data ?? '');
    return {
      ok: true,
      status: res.status,
      statusText: res.statusText || '',
      headers: res.headers,
      body,
      bytes: Buffer.byteLength(body),
      finalUrl: res.request?.res?.responseUrl || url,
      ms: Date.now() - started,
      sentHeaders,
    };
  } catch (err) {
    return { ok: false, error: describeNetworkError(err), ms: Date.now() - started, sentHeaders };
  }
}

async function fetchAndLog(url, { referer, dest, pad = '', label = '' }) {
  console.log(`${pad}${c.bold(c.blue(`${label} GET`))} ${url}`);
  const res = await fetchPage(url, { referer, dest });
  if (res.sentHeaders.Referer) console.log(`${pad}    ${c.dim(`Referer: ${res.sentHeaders.Referer}`)}`);

  if (!res.ok) {
    console.log(`${pad}    ${c.red(`✖ ${res.error}`)} ${c.dim(`(${res.ms} ms)`)}`);
    return res;
  }
  const status = statusColor(res.status)(`${res.status} ${res.statusText}`.trim());
  console.log(`${pad}    ← ${status} · ${formatBytes(res.bytes)} · ${res.ms} ms`);
  if (res.finalUrl !== url) console.log(`${pad}    ${c.cyan(`→ redirect: ${res.finalUrl}`)}`);
  return res;
}

// ─── Analisi della pagina ────────────────────────────────────────────────────

// blocking: impediscono di leggere il contenuto; hints: possibili cause se non troviamo nulla
function detectProtections({ status, headers, body }) {
  const blocking = [];
  const hints = [];
  const server = String(headers.server || '').toLowerCase();
  const behindCloudflare = server.includes('cloudflare') || Boolean(headers['cf-ray']);

  if (headers['cf-mitigated'] === 'challenge' || CF_CHALLENGE_RE.test(body)) {
    blocking.push(
      'Cloudflare JS Challenge ("Just a moment..."): la pagina va eseguita in un browser reale, axios non esegue JavaScript',
    );
  } else if (CF_BLOCKED_RE.test(body)) {
    blocking.push('Cloudflare ha bloccato la richiesta (regola firewall/WAF, es. errore 1020)');
  } else if (behindCloudflare && [403, 429, 503].includes(status)) {
    blocking.push(`Cloudflare ha risposto ${status}: blocco WAF, rate-limit o fingerprint TLS non da browser`);
  }
  if (server.includes('ddos-guard') || (status >= 400 && /ddos-guard/i.test(body))) {
    blocking.push('Protezione DDoS-Guard attiva: richiede l\'esecuzione di JavaScript');
  }

  if (CAPTCHA_RE.test(body)) {
    hints.push('Captcha rilevato (Turnstile / reCAPTCHA / hCaptcha): il contenuto potrebbe comparire solo dopo la verifica');
  }
  if (PACKER_RE.test(body)) {
    hints.push('JavaScript offuscato (P.A.C.K.E.R.): l\'URL del flusso potrebbe essere generato a runtime');
  }
  if (body.length < 5000 && JS_REQUIRED_RE.test(body)) {
    hints.push('La pagina richiede JavaScript: il contenuto viene probabilmente caricato dinamicamente');
  }
  return { blocking, hints };
}

// Rimuove gli escape tipici di JSON/HTML ("https:\/\/", "/", "&amp;")
function unescapeSource(text) {
  return text
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/\\u003[dD]/g, '=')
    .replace(/\\\//g, '/')
    .replace(/&amp;/gi, '&')
    .replace(/&#x2[fF];|&#47;/g, '/');
}

function decodeBase64(value) {
  try {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    return /^https?:\/\//i.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function extractStreams(html, baseUrl) {
  const text = unescapeSource(html);
  const found = new Map(); // url → come è stato trovato

  const add = (raw, via) => {
    const url = toAbsoluteUrl(raw, baseUrl);
    // scarta match vuoti tipo ".m3u8" o "/.m3u8" (estensioni citate nel codice JS)
    if (url && /[^/.]\.m3u8/i.test(url) && !found.has(url)) found.set(url, via);
  };

  for (const m of text.matchAll(M3U8_ABSOLUTE_RE)) add(m[0], 'regex');
  for (const m of text.matchAll(M3U8_QUOTED_RE)) add(m[1], 'regex');
  for (const m of text.matchAll(BASE64_URL_RE)) {
    const decoded = decodeBase64(m[1]);
    if (!decoded) continue;
    for (const d of decoded.matchAll(M3U8_ABSOLUTE_RE)) add(d[0], 'base64');
  }
  return [...found].map(([url, via]) => ({ url, via }));
}

function extractFrames(html, baseUrl) {
  const frames = new Set();
  const add = (raw) => {
    const url = toAbsoluteUrl(raw, baseUrl);
    if (url && !isIgnoredHost(new URL(url).hostname)) frames.add(url);
  };

  const $ = cheerio.load(html);
  $('iframe, frame, embed, object').each((_, el) => {
    const $el = $(el);
    // il lazy-loading lascia spesso src="about:blank" e mette l'URL vero in data-src
    for (const attr of ['src', 'data-src', 'data-lazy-src', 'data']) add($el.attr(attr));
  });
  for (const m of unescapeSource(html).matchAll(FRAME_IN_SCRIPT_RE)) add(m[1]);

  return [...frames];
}

function inspectPlaylist(res) {
  if (!res.ok) return { ok: false, summary: res.error };
  if (res.status >= 400) {
    return { ok: false, summary: `HTTP ${res.status}: headers rifiutati, token scaduto o IP/geo bloccato` };
  }
  const body = res.body.replace(/^﻿/, '').trimStart();
  if (!body.startsWith('#EXTM3U')) {
    return { ok: false, summary: `HTTP ${res.status} ma il contenuto non è una playlist HLS (${formatBytes(res.bytes)})` };
  }

  const drm = /#EXT-X-(?:SESSION-)?KEY:[^\n]*(?:SAMPLE-AES|com\.widevine|com\.microsoft\.playready|com\.apple\.streamingkeydelivery)/i.test(body)
    ? ' · ⚠ cifrato con DRM'
    : '';
  const variants = [...body.matchAll(/#EXT-X-STREAM-INF:[^\n]*/g)];
  if (variants.length) {
    const resolutions = variants.map((v) => (v[0].match(/RESOLUTION=(\d+x\d+)/) || [])[1]).filter(Boolean);
    const list = resolutions.length ? ` (${resolutions.join(', ')})` : '';
    return { ok: true, summary: `master playlist · ${variants.length} varianti${list}${drm}` };
  }
  const segments = (body.match(/#EXTINF/g) || []).length;
  const kind = /#EXT-X-ENDLIST/.test(body) ? 'VOD' : 'LIVE';
  return { ok: true, summary: `media playlist ${kind} · ${segments} segmenti${drm}` };
}

// ─── Crawling ricorsivo ──────────────────────────────────────────────────────

async function crawl(url, { referer, depth, trail }, ctx) {
  const pad = '  '.repeat(depth * 2);
  if (ctx.visited.has(url)) return null;
  ctx.visited.add(url);

  const res = await fetchAndLog(url, {
    referer,
    dest: depth === 0 ? 'document' : 'iframe',
    pad,
    label: `[${depth}]`,
  });
  if (!res.ok) {
    ctx.issues.push({ level: 'error', url, message: res.error });
    return null;
  }

  const { blocking, hints } = detectProtections(res);
  for (const hint of hints) {
    console.log(`${pad}    ${c.yellow(`⚠ ${hint}`)}`);
    ctx.issues.push({ level: 'warn', url, message: hint });
  }
  if (blocking.length) {
    for (const block of blocking) {
      console.log(`${pad}    ${c.red(`✖ ${block}`)}`);
      ctx.issues.push({ level: 'error', url, message: block });
    }
    return null;
  }
  if (res.status >= 400) {
    const message = `HTTP ${res.status}: ${httpErrorHint(res.status)}`;
    console.log(`${pad}    ${c.red(`✖ ${message}`)}`);
    ctx.issues.push({ level: 'error', url, message });
    return null;
  }

  const pageUrl = res.finalUrl;
  ctx.visited.add(pageUrl);
  const here = [...trail, pageUrl];

  const streams = extractStreams(res.body, pageUrl);
  if (streams.length) {
    console.log(`${pad}    ${c.green(`✔ ${streams.length} URL .m3u8 trovat${streams.length === 1 ? 'o' : 'i'} nel sorgente`)}`);
    return { streams, pageUrl, depth, trail: here };
  }

  const player = res.body.match(PLAYER_RE);
  console.log(`${pad}    ${c.dim(`nessun .m3u8 nel sorgente${player ? ` (player: ${player[1]})` : ''}`)}`);

  if (depth >= ctx.maxDepth) {
    console.log(`${pad}    ${c.yellow(`⚠ profondità massima (${ctx.maxDepth}) raggiunta, non seguo altri iframe`)}`);
    return null;
  }

  const frames = extractFrames(res.body, pageUrl)
    .filter((f) => !ctx.visited.has(f))
    .slice(0, MAX_FRAMES_PER_PAGE);
  if (!frames.length) {
    console.log(`${pad}    ${c.dim('nessun iframe/embed da seguire')}`);
    if (player) {
      ctx.issues.push({
        level: 'warn',
        url: pageUrl,
        message: `Player ${player[1]} presente ma l'URL .m3u8 non è nell'HTML: probabilmente viene richiesto via JavaScript/API`,
      });
    }
    return null;
  }

  console.log(`${pad}    ${c.cyan(`↳ ${frames.length} iframe/embed da analizzare`)}`);
  for (const frame of frames) {
    const found = await crawl(frame, { referer: refererFor(pageUrl, frame), depth: depth + 1, trail: here }, ctx);
    if (found) return found;
  }
  return null;
}

async function verifyStreams(result) {
  console.log(`\n${c.bold('Verifica delle playlist con gli headers del player')}`);
  for (const stream of result.streams.slice(0, MAX_VERIFY)) {
    const res = await fetchAndLog(stream.url, {
      referer: refererFor(result.pageUrl, stream.url),
      dest: 'empty',
      label: '[HLS]',
    });
    stream.check = inspectPlaylist(res);
    if (res.ok) console.log(`    ${stream.check.ok ? c.green(`✔ ${stream.check.summary}`) : c.red(`✖ ${stream.check.summary}`)}`);
  }
}

// ─── Report finale ───────────────────────────────────────────────────────────

function printResult(result) {
  const primary = result.streams.find((s) => s.check?.ok) || result.streams[0];
  const headers = {
    'User-Agent': USER_AGENT,
    Referer: refererFor(result.pageUrl, primary.url),
    Origin: new URL(result.pageUrl).origin,
  };
  // trovato nel sorgente ma nessuna playlist ha risposto correttamente alla verifica
  const unverified = Boolean(primary.check) && !primary.check.ok;
  const paintTitle = unverified ? c.yellow : c.green;
  const bar = paintTitle('═'.repeat(70));
  const title = unverified ? '  ⚠ URL .m3u8 TROVATO, MA LA VERIFICA È FALLITA' : '  ✔ FLUSSO HLS TROVATO';

  console.log(`\n${bar}\n${paintTitle(c.bold(title))}\n${bar}\n`);
  console.log(`  ${c.bold('URL:')}\n  ${paintTitle(c.bold(primary.url))}\n`);
  console.log(`  ${c.bold('Trovato in:')} ${result.pageUrl} ${c.dim(`(profondità ${result.depth}, via ${primary.via})`)}`);
  if (result.trail.length > 1) console.log(`  ${c.bold('Percorso:')}   ${result.trail.join(c.dim(' → '))}`);
  if (primary.check) {
    const paintCheck = primary.check.ok ? c.green : c.red;
    console.log(`  ${c.bold('Verifica:')}   ${paintCheck(primary.check.summary)}`);
  }

  console.log(`\n  ${c.bold('Headers necessari:')}`);
  for (const [name, value] of Object.entries(headers)) console.log(`    ${c.cyan(name.padEnd(11))} ${value}`);

  const others = result.streams.filter((s) => s !== primary);
  if (others.length) {
    console.log(`\n  ${c.bold('Altri URL .m3u8 trovati:')}`);
    for (const s of others) {
      const mark = s.check ? ` ${s.check.ok ? c.green('✔') : c.red('✖')}` : '';
      console.log(`    • ${s.url}${mark}`);
    }
  }

  console.log(`\n  ${c.bold('▶ VLC')}`);
  console.log(`    vlc "${primary.url}" --http-referrer="${headers.Referer}" --http-user-agent="${headers['User-Agent']}"`);

  const stremio = {
    name: 'HLS',
    title: new URL(result.pageUrl).hostname,
    url: primary.url,
    behaviorHints: { notWebReady: true, proxyHeaders: { request: headers } },
  };
  console.log(`\n  ${c.bold('▶ Stremio (stream object per addon)')}`);
  console.log(JSON.stringify(stremio, null, 2).replace(/^/gm, '    '));
  console.log(`\n${bar}\n`);
}

function printFailure(ctx) {
  const bar = c.red('═'.repeat(70));
  console.log(`\n${bar}\n${c.red(c.bold('  ✖ NESSUN FLUSSO .m3u8 TROVATO'))}\n${bar}\n`);
  console.log(`  Pagine analizzate: ${ctx.visited.size}`);

  if (ctx.issues.length) {
    console.log(`\n  ${c.bold('Problemi rilevati:')}`);
    for (const issue of ctx.issues) {
      const icon = issue.level === 'error' ? c.red('✖') : c.yellow('⚠');
      console.log(`    ${icon} ${issue.message}\n      ${c.dim(issue.url)}`);
    }
  }

  console.log(`\n  ${c.bold('Suggerimenti:')}`);
  console.log('    • Se il flusso è caricato via JavaScript, apri DevTools → Network nel browser e filtra per "m3u8"');
  console.log('    • Prova ad aumentare --depth oppure a passare --referer con la pagina che incorpora il player');
  console.log(`\n${bar}\n`);
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function printUsage() {
  console.log(`
${c.bold('Uso:')} node test-scraper.js <url> [opzioni]

${c.bold('Opzioni:')}
  -d, --depth <n>      livelli di iframe da seguire (default ${DEFAULT_DEPTH})
  -r, --referer <url>  Referer per la prima richiesta (default: dominio del target)
      --no-verify      non scaricare le playlist trovate per verificarle
  -h, --help           mostra questo aiuto

In alternativa all'argomento puoi usare la variabile d'ambiente TARGET_URL.
`);
}

function parseArgs(argv) {
  const opts = { url: process.env.TARGET_URL || '', depth: DEFAULT_DEPTH, referer: null, verify: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('-')) {
      opts.url = arg;
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const value = () => (eq === -1 ? argv[++i] : arg.slice(eq + 1));
    switch (flag) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '-d':
      case '--depth':
        opts.depth = Number(value());
        break;
      case '-r':
      case '--referer':
        opts.referer = value();
        break;
      case '--no-verify':
        opts.verify = false;
        break;
      default:
        throw new Error(`Opzione sconosciuta: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(c.red(`✖ ${err.message}`));
    printUsage();
    return 2;
  }
  if (opts.help) {
    printUsage();
    return 0;
  }

  const url = normalizeUrl(opts.url);
  if (!opts.url || !url) {
    console.error(c.red(opts.url ? `✖ URL non valido: ${opts.url}` : '✖ Specifica un URL da analizzare'));
    printUsage();
    return 2;
  }
  if (!Number.isInteger(opts.depth) || opts.depth < 0) {
    console.error(c.red('✖ --depth deve essere un intero >= 0'));
    return 2;
  }
  const referer = opts.referer ? normalizeUrl(opts.referer) : null;
  if (opts.referer && !referer) {
    console.error(c.red(`✖ Referer non valido: ${opts.referer}`));
    return 2;
  }

  console.log(c.bold('\nHLS scraper'));
  console.log(`  ${c.dim('Target:         ')} ${url}`);
  console.log(`  ${c.dim('User-Agent:     ')} ${USER_AGENT}`);
  console.log(`  ${c.dim('Accept-Language:')} ${ACCEPT_LANGUAGE}`);
  console.log(`  ${c.dim('Profondità max: ')} ${opts.depth}\n`);

  const ctx = { maxDepth: opts.depth, visited: new Set(), issues: [] };
  const result = await crawl(url, { referer, depth: 0, trail: [] }, ctx);
  if (!result) {
    printFailure(ctx);
    return 1;
  }

  if (opts.verify) await verifyStreams(result);
  printResult(result);
  return 0;
}

process.on('unhandledRejection', (err) => {
  console.error(c.red(`\n✖ Errore non gestito: ${err?.stack || err}`));
  process.exitCode = 1;
});

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(c.red(`\n✖ Errore imprevisto: ${err?.stack || err}`));
    process.exitCode = 1;
  });
