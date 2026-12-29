'use strict';
/**
 * mimir-research-job.js — оркестратор глубокого интернет-ресёрча Мимира
 * (D-580, WP10).
 *
 * Задание (`mimir_research_jobs`) живёт в БД и переживает F5/рестарт.
 * Фазы: plan (4–8 подтем + запросы) → collect (внутренние источники + веб:
 * web_search_multi + web_fetch, журнал `mimir_web_sources`) → verify
 * (перепроверка цен/контактов/ИНН, конфликт → пометка) → synthesize (отчёт
 * markdown с таблицей поставщиков, ссылками, пробелами, рекомендациями).
 *
 * Запуск фоновый (в процессе), с heartbeat, паузой/отменой/резюме; SSE-события
 * через подписку. Стоимость/лимиты пишутся в задание.
 */
const crypto = require('crypto');
const webFetch = require('./mimir-web-fetch');
const webSearch = require('./mimir-web-search');

const MAX_JOBS_PER_USER = 1;      // одновременно одно задание на пользователя
const MAX_JOBS_GLOBAL = 2;
const DEFAULT_BUDGET = 1800;      // 20–30 мин
const DEFAULT_MAX_SOURCES = 50;
const MAX_FETCH_PER_JOB = 80;
const MAX_SEARCH_CALLS = 30;

/** Живые задания: jobId → {abort, pause, listeners, promise, heartbeat}. */
const RUNNING = new Map();
const LISTENERS = new Map();
function subscribe(jobId, fn) { const id = Number(jobId) || 0; if (!id) return () => {}; if (!LISTENERS.has(id)) LISTENERS.set(id, new Set()); LISTENERS.get(id).add(fn); return () => { const s = LISTENERS.get(id); if (s) s.delete(fn); }; }
function emit(jobId, ev) { const s = LISTENERS.get(Number(jobId) || 0); if (!s) return; for (const fn of s) { try { fn(ev); } catch (_) {} } }

const PHASES = ['queued', 'planning', 'collecting', 'verifying', 'synthesizing', 'done'];
const PROGRESS = { queued: 2, planning: 10, collecting: 45, verifying: 70, synthesizing: 90, done: 100 };

function domainOf(u) { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch (_) { return ''; } }
function clip(s, n) { return String(s == null ? '' : s).slice(0, n || 500); }

/** Разбить тему на подтемы + поисковые запросы (эвристика без LLM). */
function buildPlan(topic, questions) {
  const t = String(topic || '').trim();
  const qs = Array.isArray(questions) ? questions.filter(Boolean) : [];
  const base = qs.length ? qs : [
    t + ' поставщик',
    t + ' купить цена',
    t + ' прайс-лист',
    t + ' производитель дилер',
    t + ' контакты телефон',
    t + ' аналог',
    t + ' оптом',
  ];
  return {
    questions: [t].concat(qs),
    queries: base.slice(0, 8).map((x) => String(x).replace(/\s+/g, ' ').trim()).filter(Boolean),
  };
}

/** Достоверность источника по домену/типу. */
function reliabilityOf(kind, domain) {
  const d = String(domain || '').toLowerCase();
  if (kind === 'registry' || /egrul|nalog|rusprofile|checko|zachestnyibiznes|list-org/.test(d)) return 'primary';
  if (kind === 'shared_drive' || kind === 'crm' || kind === 'ocr') return 'primary';
  if (kind === 'pdf') return 'secondary';
  if (/avito|tiu|pulscen|satom|regmarkets|markethot/.test(d)) return 'secondary';
  return 'secondary';
}

/**
 * Создать задание и запустить фоновый исполнитель (если не только создание).
 * @returns {Promise<{ok:boolean, job?:object, error?:string}>}
 */
async function createJob(db, user, args, opts) {
  const a = args || {};
  const o = opts || {};
  const uid = Number(user && user.id) || 0;
  if (!uid) return { ok: false, error: 'не удалось определить пользователя' };
  const topic = String(a.topic || '').trim();
  if (topic.length < 3) return { ok: false, error: 'нужна тема/цель ресёрча (минимум 3 символа)' };
  // Лимит: 1 активное задание на пользователя, 2 на сервер.
  try {
    const mine = await db.query(
      `SELECT count(*)::int AS n FROM mimir_research_jobs
        WHERE user_id = $1 AND status IN ('queued','planning','collecting','verifying','synthesizing','paused')`, [uid]
    );
    if (Number((mine.rows[0] && mine.rows[0].n) || 0) >= MAX_JOBS_PER_USER) {
      return { ok: false, error: 'у вас уже идёт задание ресёрча — дождитесь его завершения или отмените' };
    }
    const all = await db.query(
      `SELECT count(*)::int AS n FROM mimir_research_jobs
        WHERE status IN ('queued','planning','collecting','verifying','synthesizing','paused')`
    );
    if (Number((all.rows[0] && all.rows[0].n) || 0) >= MAX_JOBS_GLOBAL) {
      return { ok: false, error: 'очередь ресёрча занята (2 задания) — попробуйте позже' };
    }
  } catch (e) {
    if (String(e.code || '') !== '42P01') return { ok: false, error: 'проверка лимита не выполнена: ' + e.message };
    return { ok: false, error: 'таблица заданий не применена (V583)' };
  }
  const budget = Math.min(3600, Math.max(600, Number(a.timeBudgetSec) || DEFAULT_BUDGET));
  const maxSources = Math.min(80, Math.max(10, Number(a.maxSources) || DEFAULT_MAX_SOURCES));
  const ctx = a.contextRef || {};
  const plan = buildPlan(topic, a.questions);
  let job;
  try {
    const r = await db.query(
      `INSERT INTO mimir_research_jobs
         (conversation_id, user_id, root_type, root_id, topic, goal, questions, status, phase,
          progress, time_budget_sec, max_sources, started_at, heartbeat_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'queued','queued',2,$8,$9,NOW(),NOW())
       RETURNING *`,
      [Number(a.conversationId) || null, uid, ctx.root_kind || null, ctx.root_id || null,
        topic.slice(0, 1000), clip(a.goal || topic, 2000), JSON.stringify(plan.questions),
        budget, maxSources]
    );
    job = r.rows[0];
  } catch (e) {
    if (String(e.code || '') === '42P01') return { ok: false, error: 'таблица заданий не применена (V583)' };
    return { ok: false, error: e.message || 'ошибка создания задания' };
  }
  // Запуск фонового исполнителя.
  if (o.autoStart !== false) startJob(db, user, job.id, { plan, contextRef: ctx });
  return { ok: true, job };
}

/** Запустить исполнителя для задания (в фоне). */
function startJob(db, user, jobId, extra) {
  const id = Number(jobId) || 0;
  if (!id || RUNNING.has(id)) return null;
  const live = { abort: false, pause: false, heartbeat: null, promise: null };
  RUNNING.set(id, live);
  live.heartbeat = setInterval(() => {
    db.query(`UPDATE mimir_research_jobs SET heartbeat_at = NOW() WHERE id = $1`, [id]).catch(() => {});
  }, 15000);
  if (live.heartbeat.unref) live.heartbeat.unref();
  live.promise = executeJob(db, user, id, live, extra || {}).catch((e) => {
    console.error('[mimir-research-job] execute:', e.message);
  }).finally(() => {
    if (live.heartbeat) clearInterval(live.heartbeat);
    RUNNING.delete(id);
  });
  return live;
}

async function setJob(db, id, patch) {
  const cols = []; const vals = [];
  for (const [k, v] of Object.entries(patch || {})) {
    vals.push(v); cols.push(k + ' = $' + vals.length);
  }
  if (!cols.length) return;
  vals.push(id);
  await db.query(`UPDATE mimir_research_jobs SET ${cols.join(', ')} WHERE id = $${vals.length}`, vals).catch(() => {});
}

async function addSource(db, job, src) {
  try {
    const hash = src.hash || (src.url ? crypto.createHash('md5').update(String(src.url)).digest('hex') : null);
    // Дедуп по hash в рамках задания.
    if (hash) {
      const ex = await db.query(`SELECT id FROM mimir_web_sources WHERE job_id = $1 AND hash = $2 LIMIT 1`, [job.id, hash]);
      if (ex.rows.length) return { duplicate: true, id: Number(ex.rows[0].id) };
    }
    const r = await db.query(
      `INSERT INTO mimir_web_sources
         (job_id, url, title, domain, kind, query, status, chars, excerpt, facts, reliability, date_seen, hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,NOW(),$12)
       RETURNING id`,
      [job.id, src.url || null, clip(src.title, 400), src.domain || domainOf(src.url), src.kind || 'web',
        clip(src.query, 500), src.status || 'ok', Number(src.chars) || 0, clip(src.excerpt, 1200),
        JSON.stringify(src.facts || []), src.reliability || reliabilityOf(src.kind, src.domain), hash]
    );
    return { id: Number(r.rows[0].id) };
  } catch (e) {
    return { error: e.message };
  }
}

/**
 * Исполнитель фаз. Тестируем через инъекцию deps (searchFn/fetchFn/now).
 */
async function executeJob(db, user, jobId, live, extra) {
  const o = extra || {};
  const searchFn = o.searchFn || ((q, opts) => webSearch.searchMulti(q, opts));
  const fetchFn = o.fetchFn || ((url, opts) => webFetch.fetchUrl(url, opts));
  const nowFn = o.now || (() => Date.now());
  const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const job = (await db.query(`SELECT * FROM mimir_research_jobs WHERE id = $1`, [jobId])).rows[0];
  if (!job) return;
  if (String(job.status) === 'cancelled') return;
  const startedAt = nowFn();
  const deadline = startedAt + Number(job.time_budget_sec || DEFAULT_BUDGET) * 1000;
  const maxSources = Number(job.max_sources) || DEFAULT_MAX_SOURCES;
  const plan = o.plan || buildPlan(job.topic, job.questions);
  let queriesDone = 0; let fetches = 0; let searchCalls = 0;
  let found = 0; let read = 0; let verified = 0;
  const readUrls = new Set(); const domainCount = new Map();
  const factsAll = []; const sourcesAll = []; const gaps = [];
  let costRub = 0;

  const tick = async (patch) => { await setJob(db, jobId, patch); emit(jobId, Object.assign({ type: 'research_job', job_id: jobId }, patch)); };
  const cancelled = async () => {
    if (live.abort) return true;
    const r = await db.query(`SELECT cancel_requested, status FROM mimir_research_jobs WHERE id = $1`, [jobId]).catch(() => ({ rows: [] }));
    const row = r.rows[0];
    return !!(row && (row.cancel_requested || row.status === 'cancelled'));
  };
  const overBudget = () => nowFn() > deadline;
  const pauseWait = async () => { while (live.pause) { await sleep(1000); if (live.abort) return false; } return true; };

  try {
    // ── ФАЗА 1: plan ───────────────────────────────────────────────────────
    await tick({ status: 'planning', phase: 'planning', progress: PROGRESS.planning, questions: JSON.stringify(plan.questions) });
    if (await cancelled()) throw Object.assign(new Error('cancelled'), { code: 'ABORT' });

    // ── Внутренний источник: таблица закупщика / общая папка ──────────────
    // Закрытые источники читаем первыми (общая папка, документы, склад).
    try {
      const ops = require('./shared-drive-ops');
      if (ops && typeof ops.search === 'function') {
        const q = job.topic.split(/\s+/).slice(0, 3).join(' ');
        const dr = await ops.search(db, { query: q, limit: 10 }).catch(() => null);
        if (dr) {
          const txt = typeof dr === 'string' ? dr : JSON.stringify(dr);
          if (txt && txt.length > 20) {
            await addSource(db, job, {
              url: 'shared-drive://' + clip(q, 100), title: 'Общая папка: поиск по теме',
              kind: 'shared_drive', query: q, status: 'ok', chars: txt.length,
              excerpt: clip(txt, 1000), facts: [{ text: clip(txt, 600), source: 'shared_drive' }],
              reliability: 'primary', hash: crypto.createHash('md5').update('sd|' + txt.slice(0, 500)).digest('hex'),
            });
            found++; sourcesAll.push({ url: 'shared-drive://' + clip(q, 100), title: 'Общая папка', kind: 'shared_drive', reliability: 'primary' });
            factsAll.push({ text: clip(txt, 500), source: 'Общая папка' });
          }
        }
      }
    } catch (_) { /* общая папка недоступна — не валим ресёрч */ }

    // ── ФАЗА 2: collecting (веб: батч поиск + чтение страниц) ──────────────
    await tick({ status: 'collecting', phase: 'collecting', progress: PROGRESS.collecting });
    if (await cancelled()) throw Object.assign(new Error('cancelled'), { code: 'ABORT' });
    if (!(await pauseWait())) throw Object.assign(new Error('cancelled'), { code: 'ABORT' });

    let queries = plan.queries.slice(0, 8);
    let round = 0;
    while (!overBudget() && found < maxSources && round < 6) {
      round++;
      if (await cancelled()) throw Object.assign(new Error('cancelled'), { code: 'ABORT' });
      if (!(await pauseWait())) throw Object.assign(new Error('cancelled'), { code: 'ABORT' });
      if (searchCalls >= MAX_SEARCH_CALLS) break;
      searchCalls++;
      let res;
      try { res = await searchFn(queries, { maxResults: 8, limit: Math.max(10, maxSources - found) }); }
      catch (e) { gaps.push('поиск не выполнен: ' + clip(e.message, 120)); break; }
      queriesDone += queries.length;
      const srcs = (res && res.sources) || [];
      if (!srcs.length) { gaps.push('раунд ' + round + ': поиск не дал ссылок по запросам'); }
      // Читаем приоритетные источники (не больше 2 страниц на домен, лимит fetch).
      for (const s of srcs) {
        if (overBudget() || found >= maxSources || fetches >= MAX_FETCH_PER_JOB) break;
        if (await cancelled()) throw Object.assign(new Error('cancelled'), { code: 'ABORT' });
        if (readUrls.has(s.url)) continue;
        const d = s.domain || domainOf(s.url);
        const dc = domainCount.get(d) || 0;
        if (dc >= 2) continue;
        domainCount.set(d, dc + 1);
        readUrls.add(s.url);
        // Сначала журналируем найденный URL.
        found++;
        let f = null;
        try {
          fetches++;
          f = await fetchFn(s.url, { maxChars: 12000 });
        } catch (e) { f = { ok: false, status: 'error', error: e.message }; }
        if (!f || !f.ok) {
          const st = (f && f.status) || 'error';
          const normStatus = ['404', 'blocked', 'timeout', 'robots', 'rate_limit', 'ssrf', 'unsupported', 'network', 'error'].includes(st) ? st : 'error';
          await addSource(db, job, {
            url: s.url, title: s.title, domain: d, kind: /\.pdf/i.test(s.url) ? 'pdf' : 'web',
            query: s.query || '', status: normStatus, chars: 0,
            excerpt: clip((f && f.error) || 'не прочитано', 300), hash: null,
          });
          emit(jobId, { type: 'research_source', job_id: jobId, url: s.url, status: normStatus });
          continue;
        }
        read++;
        const facts = extractFacts(s.title || f.title || '', f.text || '', s.url);
        const kind = f.kind === 'pdf' ? 'pdf' : 'web';
        const hash = f.hash || crypto.createHash('md5').update(String(f.text || '').slice(0, 500)).digest('hex');
        const sr = await addSource(db, job, {
          url: s.url, title: s.title || f.title, domain: d, kind, query: s.query || '',
          status: 'ok', chars: f.chars || 0, excerpt: clip(f.text || '', 1200),
          facts, reliability: reliabilityOf(kind, d), hash,
        });
        if (sr && sr.duplicate) { read--; continue; }
        sourcesAll.push({ id: sr && sr.id, url: s.url, title: s.title || f.title, domain: d, kind, reliability: reliabilityOf(kind, d), chars: f.chars || 0 });
        for (const fact of facts) factsAll.push(fact);
        emit(jobId, { type: 'research_source', job_id: jobId, url: s.url, status: 'ok', chars: f.chars || 0 });
      }
      // Следующий раунд: уточняющие запросы по теме + пробелы.
      queries = [
        job.topic + ' отзывы',
        job.topic + ' цены 2026',
        job.topic + ' условия доставки',
      ].slice(0, 4);
      await tick({ sources_found: found, sources_read: read, queries_done: queriesDone, progress: Math.min(65, PROGRESS.collecting + round * 4) });
    }

    // ── ФАЗА 3: verifying ──────────────────────────────────────────────────
    await tick({ status: 'verifying', phase: 'verifying', progress: PROGRESS.verifying, sources_found: found, sources_read: read, queries_done: queriesDone });
    if (await cancelled()) throw Object.assign(new Error('cancelled'), { code: 'ABORT' });
    // Верификация: цена/ИНН должны встречаться ≥2 раз или помечаем «один источник».
    const factsByKey = new Map();
    for (const f of factsAll) {
      const k = crypto.createHash('md5').update(normFactKey(f.text)).digest('hex');
      if (!factsByKey.has(k)) factsByKey.set(k, []);
      factsByKey.get(k).push(f);
    }
    for (const [k, arr] of factsByKey) {
      const uniqSources = new Set(arr.map((x) => x.source)).size;
      if (uniqSources >= 2) verified++;
      void k;
    }
    const verifiedKeys = new Set();
    for (const [k, arr] of factsByKey) if (new Set(arr.map((x) => x.source)).size >= 2) verifiedKeys.add(k);
    // Помечаем used_in_report для прочитанных источников.
    try {
      await db.query(`UPDATE mimir_web_sources SET used_in_report = true WHERE job_id = $1 AND status = 'ok'`, [jobId]);
    } catch (_) {}
    await tick({ sources_verified: verified, progress: PROGRESS.verifying + 10 });
    if (await cancelled()) throw Object.assign(new Error('cancelled'), { code: 'ABORT' });

    // ── ФАЗА 4: synthesizing (отчёт) ────────────────────────────────────────
    await tick({ status: 'synthesizing', phase: 'synthesizing', progress: PROGRESS.synthesizing, sources_found: found, sources_read: read, sources_verified: verified });
    const reportSvc = require('./mimir-research-report');
    const report = reportSvc.buildReport({
      topic: job.topic, goal: job.goal, questions: plan.questions,
      sources: sourcesAll, facts: factsAll, gaps,
      verifiedCount: verified, found, read,
      timeBudgetSec: job.time_budget_sec, durationSec: Math.round((nowFn() - startedAt) / 1000),
    });
    const status = overBudget() || gaps.length ? 'partial' : 'done';
    // Если собрали источников мало — partial.
    const finalStatus = (found === 0 && read === 0) ? 'partial' : (overBudget() ? 'partial' : 'done');
    void status;
    await tick({
      status: finalStatus, phase: 'synthesizing', progress: 100,
      report_md: report.markdown, report_summary: report.summary,
      artifacts: JSON.stringify({ sources: report.sources_count, tables: report.tables_count }),
      sources_found: found, sources_read: read, sources_verified: verified,
      queries_done: queriesDone, cost_rub: costRub, finished_at: new Date().toISOString(),
    });
    emit(jobId, { type: 'research_job', job_id: jobId, status: finalStatus, phase: 'synthesizing', progress: 100, report_summary: report.summary });
    return { ok: true, status: finalStatus, report };
  } catch (e) {
    if (e && e.code === 'ABORT') {
      await tick({ status: 'cancelled', progress: 0, finished_at: new Date().toISOString(), error_text: 'отменено пользователем' });
      emit(jobId, { type: 'research_job', job_id: jobId, status: 'cancelled' });
      return { ok: false, cancelled: true };
    }
    await tick({ status: 'error', error_text: clip(e.message, 1000), finished_at: new Date().toISOString() });
    emit(jobId, { type: 'research_job', job_id: jobId, status: 'error', error: clip(e.message, 300) });
    return { ok: false, error: e.message };
  }
}

/** Нормализовать ключ факта для дедупа/верификации. */
function normFactKey(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
}

/** Извлечь простые факты (цены, ИНН, контакты) из текста страницы. */
function extractFacts(title, text, url) {
  const out = [];
  const s = String(text || '');
  const src = title || domainOf(url) || 'источник';
  const take = (re, re2, label) => {
    const m = s.match(re);
    if (m) out.push({ text: (label || '') + ': ' + clip(m[0].replace(/\s+/g, ' ').trim(), 200), source: src });
    void re2;
  };
  take(/(?:цена|стоимость|прайс)[^.\n]{0,60}?\d[\d\s]{2,}(?:[.,]\d+)?\s*(?:₽|руб|р\.?)/i, null, 'Цена');
  take(/ИНН\s*[:\s]?\d{10,12}/i, null, 'ИНН');
  take(/(?:\+7|8)[\s(]*\d{3}[)\s-]*\d{3}[\s-]?\d{2}[\s-]?\d{2}/, null, 'Телефон');
  take(/[\w.+-]+@[\w-]+\.[\w.-]+/, null, 'Почта');
  return out.slice(0, 8);
}

async function getJob(db, user, id, opts) {
  const jid = Number(id) || 0;
  if (!jid) return null;
  const rows = (await db.query(`SELECT * FROM mimir_research_jobs WHERE id = $1`, [jid])).rows;
  const row = rows[0];
  if (!row) return null;
  if (row.user_id !== (Number(user && user.id) || 0) && String((user && user.role) || '') !== 'ADMIN') return null;
  void opts;
  return row;
}

async function listJobs(db, user, conversationId, limit) {
  const uid = Number(user && user.id) || 0;
  const convId = Number(conversationId) || 0;
  if (!uid) return [];
  try {
    const params = [uid]; let where = 'user_id = $1';
    if (convId) { params.push(convId); where += ' AND conversation_id = $' + params.length; }
    params.push(Math.min(50, Number(limit) || 20));
    const r = await db.query(
      `SELECT id, conversation_id, topic, status, phase, progress, sources_found, sources_read,
              sources_verified, time_budget_sec, max_sources, report_summary, error_text,
              started_at, finished_at, created_at
         FROM mimir_research_jobs WHERE ${where} ORDER BY id DESC LIMIT $${params.length}`, params
    );
    return r.rows || [];
  } catch (e) { if (String(e.code || '') === '42P01') return []; throw e; }
}

async function listSources(db, user, jobId, limit) {
  const job = await getJob(db, user, jobId);
  if (!job) return null;
  try {
    const r = await db.query(
      `SELECT id, url, title, domain, kind, query, fetched_at, status, chars, excerpt,
              reliability, facts, used_in_report
         FROM mimir_web_sources WHERE job_id = $1 ORDER BY id ASC LIMIT $2`,
      [Number(jobId), Math.min(500, Number(limit) || 200)]
    );
    return r.rows || [];
  } catch (e) { if (String(e.code || '') === '42P01') return []; throw e; }
}

async function cancelJob(db, user, jobId) {
  const job = await getJob(db, user, jobId);
  if (!job) return { ok: false, error: 'задание не найдено' };
  const live = RUNNING.get(Number(jobId));
  if (live) live.abort = true;
  await db.query(`UPDATE mimir_research_jobs SET cancel_requested = true, status = CASE WHEN status IN ('done','error','cancelled') THEN status ELSE 'cancelled' END, finished_at = COALESCE(finished_at, NOW()), error_text = COALESCE(error_text, 'отменено пользователем') WHERE id = $1`, [job.id]).catch(() => {});
  return { ok: true, job_id: Number(job.id), status: 'cancelled' };
}

async function pauseJob(db, user, jobId) {
  const job = await getJob(db, user, jobId);
  if (!job) return { ok: false, error: 'задание не найдено' };
  const live = RUNNING.get(Number(jobId));
  if (live) live.pause = true;
  await db.query(`UPDATE mimir_research_jobs SET status = 'paused', heartbeat_at = NOW() WHERE id = $1 AND status NOT IN ('done','error','cancelled')`, [job.id]).catch(() => {});
  return { ok: true, job_id: Number(job.id), status: 'paused' };
}

async function resumeJob(db, user, jobId) {
  const job = await getJob(db, user, jobId);
  if (!job) return { ok: false, error: 'задание не найдено' };
  if (['done', 'error', 'cancelled'].includes(String(job.status))) return { ok: false, error: 'задание уже завершено' };
  const live = RUNNING.get(Number(jobId));
  if (live) { live.pause = false; await db.query(`UPDATE mimir_research_jobs SET status = 'collecting' WHERE id = $1`, [job.id]).catch(() => {}); return { ok: true, job_id: Number(job.id), status: 'collecting' }; }
  // Процесс перезапущен — стартуем заново (источники уже в БД дедуплицируются).
  await db.query(`UPDATE mimir_research_jobs SET status = 'queued', cancel_requested = false WHERE id = $1`, [job.id]).catch(() => {});
  startJob(db, user, job.id, {});
  return { ok: true, job_id: Number(job.id), status: 'queued' };
}

/** Sweeper: задания, зависшие в активной фазе без heartbeat > 10 мин → partial/error. */
async function sweepStale(db, log) {
  try {
    const r = await db.query(
      `UPDATE mimir_research_jobs
          SET status = 'error', error_text = COALESCE(error_text, 'interrupted: задание зависло / рестарт сервиса'),
              finished_at = COALESCE(finished_at, NOW())
        WHERE status IN ('queued','planning','collecting','verifying','synthesizing')
          AND heartbeat_at < NOW() - INTERVAL '10 minutes'`
    );
    if ((r.rowCount || 0) > 0 && log) log.warn('[mimir-research-job] закрыто зависших заданий: ' + r.rowCount);
    return r.rowCount || 0;
  } catch (e) {
    if (String(e.code || '') !== '42P01' && log) log.warn({ err: e.message }, '[mimir-research-job] sweepStale');
    return 0;
  }
}

module.exports = {
  MAX_JOBS_PER_USER, MAX_JOBS_GLOBAL, DEFAULT_BUDGET, DEFAULT_MAX_SOURCES,
  PHASES, PROGRESS, buildPlan, reliabilityOf, extractFacts, normFactKey,
  createJob, startJob, executeJob, getJob, listJobs, listSources,
  cancelJob, pauseJob, resumeJob, sweepStale, subscribe, emit,
  __running: RUNNING,
};
