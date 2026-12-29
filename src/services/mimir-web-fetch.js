'use strict';
/**
 * mimir-web-fetch.js — реальное чтение веб-страниц и PDF для глубокого
 * ресёрча Мимира (D-580, WP10).
 *
 * Зачем: `web_search` отдаёт краткую сводку модели, без чтения страниц.
 * Для полноценного ресёрча (20–30 минут, десятки источников) нужен
 * инструмент, который реально скачивает HTML/PDF и превращает их в текст,
 * с защитой: только http/https, запрет приватных IP (SSRF-guard), лимит
 * размера/времени, редиректы ≤5, robots.txt/rate-limit по домену, дедуп по
 * hash содержимого, кэш с TTL.
 *
 * Зависимости: node:http/https, dns, zlib; PDF — через существующий
 * invoice-doc-text / pdf-parse (или pdf-экстрактор проекта). HTML → текст
 * собственным экстрактором (без внешних пакетов).
 */
const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const zlib = require('zlib');
const crypto = require('crypto');
const net = require('net');

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_BYTES = 3 * 1024 * 1024; // 3 МБ
const MAX_TEXT = 20000;
const MAX_REDIRECTS = 5;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 60000;
const RATE_MAX_PER_DOMAIN = 12;

/** Кэш: hash(url) → {at, result}; и rate-limit: domain → [timestamps]. */
const CACHE = new Map();
const DOMAIN_HITS = new Map();
const ROBOTS_CACHE = new Map();

function isPrivateIp(ip) {
  const s = String(ip || '').trim();
  if (!s) return true;
  if (net.isIPv6(s)) {
    const low = s.toLowerCase();
    if (low === '::1' || low.startsWith('fe80:') || low.startsWith('fc') || low.startsWith('fd')) return true;
    if (low.startsWith('::ffff:')) return isPrivateIp(low.slice(7));
    return false;
  }
  const p = s.split('.').map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isFinite(x))) return true;
  if (p[0] === 127 || p[0] === 10 || p[0] === 0) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT
  if (p[0] >= 224) return true; // multicast/reserved
  return false;
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; }
}

/** Проверить URL: схема, хост, резолв в публичный IP (SSRF-guard). */
async function assertUrlAllowed(rawUrl, opts) {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch (_) { return { ok: false, error: 'некорректный URL' }; }
  if (!['http:', 'https:'].includes(u.protocol)) return { ok: false, error: 'разрешены только http/https' };
  if (u.username || u.password) return { ok: false, error: 'URL с логином/паролем запрещён' };
  const host = u.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, error: 'приватный хост запрещён' };
  }
  // ТЕСТОВЫЙ обход приватного IP (только вне production и только явным флагом).
  const testAllowPrivate = opts && opts._allowPrivateForTest === true && process.env.NODE_ENV !== 'production';
  // Если хост — сам IP.
  if (net.isIP(host)) {
    if (isPrivateIp(host) && !testAllowPrivate) return { ok: false, error: 'приватный IP запрещён' };
    return { ok: true, url: u.toString(), host };
  }
  if (opts && opts._skipDns) return { ok: true, url: u.toString(), host };
  try {
    const addrs = await dns.lookup(host, { all: true });
    if (!addrs || !addrs.length) return { ok: false, error: 'хост не резолвится' };
    for (const a of addrs) {
      if (isPrivateIp(a.address)) return { ok: false, error: 'хост резолвится в приватный IP (SSRF)' };
    }
  } catch (e) {
    return { ok: false, error: 'DNS: ' + (e.code || e.message) };
  }
  return { ok: true, url: u.toString(), host };
}

function rateLimitAllow(host) {
  const now = Date.now();
  const arr = (DOMAIN_HITS.get(host) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (arr.length >= RATE_MAX_PER_DOMAIN) { DOMAIN_HITS.set(host, arr); return false; }
  arr.push(now);
  DOMAIN_HITS.set(host, arr);
  return true;
}

/** Простой парсер robots.txt: запрещён ли путь для User-agent: *. */
function robotsAllows(robotsText, path) {
  if (!robotsText) return true;
  const lines = String(robotsText).split(/\r?\n/);
  let inStar = false; let disallow = [];
  for (const line of lines) {
    const l = line.trim();
    if (/^user-agent:/i.test(l)) { inStar = /^\s*user-agent:\s*\*\s*$/i.test(l); continue; }
    if (inStar && /^disallow:/i.test(l)) {
      const p = l.replace(/^disallow:\s*/i, '').trim();
      if (p) disallow.push(p);
    }
  }
  const pth = String(path || '/');
  return !disallow.some((d) => pth.startsWith(d));
}

async function checkRobots(host, scheme, path, opts) {
  if (opts && opts._skipRobots) return true;
  if (ROBOTS_CACHE.has(host)) {
    const c = ROBOTS_CACHE.get(host);
    if (Date.now() - c.at < 3600000) return robotsAllows(c.text, path);
  }
  try {
    const res = await rawGet(scheme + '//' + host + '/robots.txt', { timeoutMs: 5000, maxBytes: 100000 });
    const text = res.status === 200 ? String(res.body || '') : '';
    ROBOTS_CACHE.set(host, { at: Date.now(), text });
    return robotsAllows(text, path);
  } catch (_) {
    ROBOTS_CACHE.set(host, { at: Date.now(), text: '' });
    return true; // нет robots — не блокируем
  }
}

/** Один HTTP GET с лимитами и редиректами (без проверок SSRF — их делает fetchUrl). */
function rawGet(url, opts) {
  const o = opts || {};
  const timeoutMs = Number(o.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const maxBytes = Number(o.maxBytes) || MAX_BYTES;
  const redirects = Number(o.redirects) || 0;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('bad url')); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + (u.search || ''),
      method: 'GET',
      timeout: timeoutMs,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; AsgardResearchBot/1.0; +https://asgard-crm.ru)',
        'Accept': 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.5',
        'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.5',
        'Accept-Encoding': 'gzip, deflate, br',
      },
    }, (res) => {
      const status = res.statusCode || 0;
      const loc = res.headers && res.headers.location;
      if (status >= 300 && status < 400 && loc) {
        if (redirects >= MAX_REDIRECTS) { res.resume(); return reject(Object.assign(new Error('too many redirects'), { code: 'REDIRECT_LIMIT' })); }
        let next;
        try { next = new URL(loc, url).toString(); } catch (_) { res.resume(); return reject(new Error('bad redirect')); }
        res.resume();
        return resolve(rawGet(next, Object.assign({}, o, { redirects: redirects + 1 })));
      }
      const chunks = []; let total = 0; let aborted = false;
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      res.on('data', (c) => {
        if (aborted) return;
        total += c.length;
        if (total > maxBytes) {
          aborted = true;
          try { res.destroy(); } catch (_) {}
          return reject(Object.assign(new Error('too large'), { code: 'TOO_LARGE', status }));
        }
        chunks.push(c);
      });
      res.on('end', () => {
        if (aborted) return;
        let buf = Buffer.concat(chunks);
        try {
          if (enc === 'gzip') buf = zlib.gunzipSync(buf);
          else if (enc === 'deflate') buf = zlib.inflateSync(buf);
          else if (enc === 'br' && zlib.brotliDecompressSync) buf = zlib.brotliDecompressSync(buf);
        } catch (_) { /* битый gzip — оставляем как есть */ }
        resolve({
          status,
          headers: res.headers || {},
          contentType: String((res.headers && res.headers['content-type']) || '').toLowerCase(),
          body: buf,
          finalUrl: url,
        });
      });
      res.on('error', (e) => { if (!aborted) reject(e); });
    });
    req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch (_) {} });
    req.on('error', (e) => reject(e));
    req.end();
  });
}

/** HTML → чистый текст (заголовок, абзацы, таблицы, ссылки). Без внешних пакетов. */
function htmlToText(html) {
  let s = String(html || '');
  let title = '';
  const tm = s.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (tm) title = decodeEntities(tm[1].replace(/\s+/g, ' ').trim()).slice(0, 300);
  // Убрать script/style/noscript/svg
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ');
  // Таблицы → строки через « | »
  s = s.replace(/<tr[^>]*>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|h[1-6]|section|article|br|li)>/gi, '\n');
  // Ссылки: сохранить href для списка links (отдельно), текст оставить.
  s = s.replace(/<a[^>]*>([\s\S]*?)<\/a>/gi, '$1');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  s = s.replace(/[ \t\u00a0]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
  return { title, text: s };
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (_) { return m; } })
    .replace(/&#(\d+);/g, (m, n) => { try { return String.fromCodePoint(Number(n)); } catch (_) { return m; } });
}

function extractLinks(html, baseUrl) {
  const out = []; const seen = new Set();
  const re = /<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m; let n = 0;
  while ((m = re.exec(String(html || ''))) && n < 60) {
    let href = m[1].trim();
    if (!href || /^(javascript:|mailto:|tel:)/i.test(href)) continue;
    try { href = new URL(href, baseUrl).toString(); } catch (_) { continue; }
    if (seen.has(href)) continue;
    seen.add(href);
    const text = decodeEntities(m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 120);
    out.push({ url: href, text });
    n++;
  }
  return out;
}

/** PDF → текст (через pdf-parse или существующий экстрактор). */
async function pdfToText(buf) {
  try {
    const pdfParse = require('pdf-parse');
    const fn = pdfParse && (pdfParse.default || pdfParse);
    const r = await fn(buf);
    return { text: String((r && r.text) || ''), pages: Number(r && r.numpages) || 0 };
  } catch (_) { /* fallback ниже */ }
  try {
    const ext = require('./invoice-doc-text');
    if (typeof ext.extractPdfBuffer === 'function') {
      const r = await ext.extractPdfBuffer(buf);
      return { text: String((r && r.text) || ''), pages: Number(r && r.pages) || 0 };
    }
  } catch (_) { /* нет экстрактора */ }
  return { text: '', pages: 0 };
}

/**
 * Прочитать веб-страницу/PDF.
 * @param {string} url
 * @param {{maxChars?:number, timeoutMs?:number, pdf?:boolean, _skipDns?:boolean, _skipRobots?:boolean, _noCache?:boolean}} [opts]
 * @returns {Promise<object>} {ok, url, finalUrl, status, title, kind, text, chars, links, tables, pdf_pages, hash, cached, error?}
 */
async function fetchUrl(url, opts) {
  const o = opts || {};
  const raw = String(url || '').trim();
  if (!raw) return { ok: false, error: 'пустой URL' };
  const cacheKey = crypto.createHash('md5').update(raw + '|' + (o.maxChars || MAX_TEXT)).digest('hex');
  if (!o._noCache && CACHE.has(cacheKey)) {
    const c = CACHE.get(cacheKey);
    if (Date.now() - c.at < CACHE_TTL_MS) return Object.assign({}, c.result, { cached: true });
    CACHE.delete(cacheKey);
  }
  const allowed = await assertUrlAllowed(raw, o);
  if (!allowed.ok) return { ok: false, url: raw, error: allowed.error, status: 'ssrf' };
  const u = new URL(allowed.url);
  if (!rateLimitAllow(allowed.host)) {
    return { ok: false, url: allowed.url, error: 'слишком много запросов к домену — подождите', status: 'rate_limit' };
  }
  if (!(await checkRobots(allowed.host, u.protocol, u.pathname, o))) {
    return { ok: false, url: allowed.url, error: 'robots.txt запрещает чтение', status: 'robots' };
  }
  let res;
  try {
    res = await rawGet(allowed.url, { timeoutMs: o.timeoutMs || DEFAULT_TIMEOUT_MS });
  } catch (e) {
    const code = e.code === 'TOO_LARGE' ? 'too_large' : (e.code === 'REDIRECT_LIMIT' ? 'redirect' : (e.message === 'timeout' ? 'timeout' : 'network'));
    return { ok: false, url: allowed.url, error: e.message || 'ошибка сети', status: code };
  }
  const status = Number(res.status) || 0;
  if (status === 404) return { ok: false, url: allowed.url, finalUrl: res.finalUrl, status: '404', error: 'страница не найдена (404)' };
  if (status === 401 || status === 403) return { ok: false, url: allowed.url, finalUrl: res.finalUrl, status: 'blocked', error: 'доступ запрещён (' + status + ')' };
  if (status < 200 || status >= 300) return { ok: false, url: allowed.url, finalUrl: res.finalUrl, status: 'http_' + status, error: 'HTTP ' + status };

  const ctype = res.contentType || '';
  const isPdf = ctype.includes('application/pdf') || /\.pdf(?:$|[?#])/i.test(res.finalUrl);
  let kind = 'web'; let title = ''; let text = ''; let links = []; let tables = []; let pdfPages = 0;
  if (isPdf) {
    kind = 'pdf';
    const p = await pdfToText(res.body);
    text = p.text; pdfPages = p.pages;
  } else if (ctype.includes('text/html') || ctype.includes('application/xhtml') || (!ctype && /<html/i.test(res.body.toString('utf8', 0, 500)))) {
    const html = res.body.toString('utf8');
    const parsed = htmlToText(html);
    title = parsed.title; text = parsed.text;
    links = extractLinks(html, res.finalUrl);
    // Простейшее извлечение таблиц: группы строк с «|».
    const lines = text.split('\n');
    let cur = [];
    for (const l of lines) {
      if (/\s\|\s/.test(l)) cur.push(l);
      else if (cur.length) { if (cur.length >= 2) tables.push(cur.join('\n')); cur = []; }
    }
    if (cur.length >= 2) tables.push(cur.join('\n'));
  } else if (ctype.includes('text/plain') || ctype.includes('json') || ctype.includes('csv') || ctype.includes('xml')) {
    text = res.body.toString('utf8');
    kind = 'text';
  } else {
    return { ok: false, url: allowed.url, finalUrl: res.finalUrl, status: 'unsupported', error: 'тип содержимого не поддерживается: ' + (ctype || 'unknown') };
  }
  const maxChars = Math.min(MAX_TEXT, Math.max(500, Number(o.maxChars) || MAX_TEXT));
  const clipped = String(text || '').slice(0, maxChars);
  const hash = crypto.createHash('md5').update(clipped).digest('hex');
  const result = {
    ok: true,
    url: allowed.url,
    finalUrl: res.finalUrl,
    status: 200,
    kind,
    title: title || (kind === 'pdf' ? 'PDF' : ''),
    text: clipped,
    chars: clipped.length,
    truncated: String(text || '').length > clipped.length,
    links: links.slice(0, 40),
    tables: tables.slice(0, 10),
    pdf_pages: pdfPages,
    hash,
  };
  if (!o._noCache) CACHE.set(cacheKey, { at: Date.now(), result });
  return result;
}

module.exports = {
  MAX_BYTES, MAX_TEXT, MAX_REDIRECTS, CACHE_TTL_MS,
  isPrivateIp, assertUrlAllowed, htmlToText, extractLinks, robotsAllows,
  fetchUrl, __cache: CACHE, __robots: ROBOTS_CACHE, __domainHits: DOMAIN_HITS,
};
