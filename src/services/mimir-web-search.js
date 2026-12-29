'use strict';
/**
 * mimir-web-search.js — батч-поиск для глубокого ресёрча Мимира (D-580, WP10).
 *
 * `executeWebSearch` (один запрос → готовая сводка модели на 1500 токенов)
 * не подходит для ресёрча: нужен СПИСОК источников {title,url,snippet,domain},
 * чтобы агенты сами решали, что читать через web_fetch.
 *
 * searchMulti выполняет 3–8 запросов параллельно (семафор 4), извлекает из
 * ответа модели URL (markdown-ссылки / голые ссылки / url_citation annotations),
 * дедуплицирует по URL/домену и возвращает список. Если провайдер не дал
 * ссылок, возвращает предупреждение (модель не должна выдумывать URL).
 */
const aiProvider = require('./ai-provider');

const MAX_QUERIES = 8;
const CONCURRENCY = 4;

/** Извлечь URL из текста ответа поиска. */
function extractUrlsFromText(text) {
  const out = [];
  const s = String(text || '');
  let m;
  const mdRe = /\[([^\]]{1,200})\]\((https?:\/\/[^\s)]+)\)/g;
  while ((m = mdRe.exec(s))) out.push({ title: m[1].trim(), url: m[2].trim(), snippet: '' });
  const bare = s.match(/https?:\/\/[^\s)\]"'<>]+/g) || [];
  for (const u of bare) if (!out.some((x) => x.url === u)) out.push({ title: '', url: u, snippet: '' });
  return out;
}

function domainOf(u) { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch (_) { return ''; } }

/** Запрос одного поиска → список источников. */
async function oneQuery(query, opts) {
  const o = opts || {};
  const maxResults = Math.min(15, Math.max(3, Number(o.maxResults) || 8));
  let text = '';
  let annotations = null;
  try {
    const r = await aiProvider.executeWebSearch(query, { maxResults, includeDomains: o.includeDomains });
    if (r && typeof r === 'object') { text = String(r.text || ''); annotations = r.annotations || null; }
    else text = String(r || '');
  } catch (e) {
    return { query, sources: [], error: e.message || 'поиск не выполнен' };
  }
  if (/^\[/.test(text.trim())) return { query, sources: [], error: text.replace(/^\[|\]$/g, '').slice(0, 200) };
  let sources = extractUrlsFromText(text);
  if (Array.isArray(annotations)) {
    for (const a of annotations) {
      const u = a && (a.url || (a.url_citation && a.url_citation.url));
      const t = a && (a.title || (a.url_citation && a.url_citation.title)) || '';
      if (u) sources.push({ title: String(t), url: String(u), snippet: '' });
    }
  }
  const lines = text.split('\n');
  sources = sources.map((s) => {
    if (s.snippet) return s;
    const line = lines.find((l) => l.includes(s.url)) || '';
    return Object.assign({}, s, { snippet: line.replace(s.url, '').replace(/^[\s\-*•|]+/, '').trim().slice(0, 300) });
  });
  return { query, sources };
}

/**
 * Батч-поиск.
 * @param {string[]} queries
 * @param {{maxResults?:number, includeDomains?:string[], excludeDomains?:string[], limit?:number, searchFn?:Function}} [opts]
 * @returns {Promise<{ok:boolean, queries:string[], sources:Array, errors:Array, warning?:string}>}
 */
async function searchMulti(queries, opts) {
  const o = opts || {};
  const list = (Array.isArray(queries) ? queries : [queries]).map((q) => String(q || '').trim()).filter((q) => q.length >= 2).slice(0, MAX_QUERIES);
  if (!list.length) return { ok: false, queries: [], sources: [], errors: [], warning: 'нужен хотя бы один поисковый запрос' };
  const errors = []; const all = [];
  const searchFn = typeof o.searchFn === 'function' ? o.searchFn : oneQuery;
  let idx = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, list.length) }, async () => {
    while (idx < list.length) {
      const q = list[idx++];
      try {
        const r = await searchFn(q, o);
        if (r && r.error) errors.push({ query: q, error: r.error });
        for (const s of (r && r.sources) || []) all.push(Object.assign({}, s, { query: q, domain: s.domain || domainOf(s.url) }));
      } catch (e) { errors.push({ query: q, error: e.message || 'ошибка поиска' }); }
    }
  });
  await Promise.all(workers);
  const seenUrl = new Set(); const domainCount = new Map(); const sources = [];
  for (const s of all) {
    if (!s.url || seenUrl.has(s.url)) continue;
    const d = s.domain || domainOf(s.url);
    if (o.excludeDomains && o.excludeDomains.includes(d)) continue;
    if (o.includeDomains && o.includeDomains.length && !o.includeDomains.includes(d)) continue;
    const dc = domainCount.get(d) || 0;
    if (dc >= 2) continue;
    domainCount.set(d, dc + 1);
    seenUrl.add(s.url);
    sources.push({ title: s.title || s.url, url: s.url, snippet: s.snippet || '', domain: d, query: s.query });
    if (sources.length >= (Number(o.limit) || 30)) break;
  }
  const hasAnyText = sources.length > 0;
  return {
    ok: true,
    queries: list,
    sources,
    errors,
    warning: hasAnyText ? undefined : (errors.length ? 'поиск не дал ссылок — не выдумывай URL' : 'поиск ничего не нашёл — не выдумывай URL'),
  };
}

module.exports = { extractUrlsFromText, domainOf, oneQuery, searchMulti, MAX_QUERIES };
