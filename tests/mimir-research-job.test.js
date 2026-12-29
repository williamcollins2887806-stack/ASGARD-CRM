'use strict';
/**
 * D-580 (WP10): глубокий интернет-ресёрч — задание, фазы, лимиты, pause/cancel,
 * отчёт с источниками, sweepStale, лимиты заданий, нет импортов Conductor.
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.DB_PORT || '1';
process.env.DB_NAME = process.env.DB_NAME || 'unit_test';
process.env.DB_USER = process.env.DB_USER || 'unit_test';

const fs = require('fs');
const path = require('path');
let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log('  PASS  ' + n + (e ? ' — ' + e : '')); } else { fail++; console.log('  FAIL  ' + n + ' — ' + (e || '')); } };

function makeDb() {
  const jobs = []; const sources = []; let jobId = 1; let srcId = 1;
  return {
    jobs, sources,
    query: async (sql, params) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (/^SELECT count\(\*\)::int AS n FROM mimir_research_jobs WHERE user_id = \$1/.test(s)) {
        return { rows: [{ n: jobs.filter((j) => j.user_id === params[0] && !['done', 'error', 'cancelled'].includes(j.status)).length }] };
      }
      if (/^SELECT count\(\*\)::int AS n FROM mimir_research_jobs WHERE status IN/.test(s)) {
        return { rows: [{ n: jobs.filter((j) => !['done', 'error', 'cancelled'].includes(j.status)).length }] };
      }
      if (/^INSERT INTO mimir_research_jobs/.test(s)) {
        const [conv, uid, rootType, rootId, topic, goal, qs, budget, maxS] = params;
        const j = {
          id: jobId++, conversation_id: conv, user_id: uid, root_type: rootType, root_id: rootId,
          topic, goal, questions: JSON.parse(qs), status: 'queued', phase: 'queued', progress: 2,
          time_budget_sec: budget, max_sources: maxS, sources_found: 0, sources_read: 0, sources_verified: 0,
          queries_done: 0, report_md: null, report_summary: null, artifacts: {}, cost_rub: 0,
          cancel_requested: false, started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString(),
          finished_at: null, error_text: null, created_at: new Date().toISOString(),
        };
        jobs.push(j);
        return { rows: [j], rowCount: 1 };
      }
      if (/^SELECT \* FROM mimir_research_jobs WHERE id = \$1/.test(s)) {
        const j = jobs.find((x) => x.id === params[0]);
        return { rows: j ? [j] : [] };
      }
      if (/^SELECT cancel_requested, status FROM mimir_research_jobs WHERE id = \$1/.test(s)) {
        const j = jobs.find((x) => x.id === params[0]);
        return { rows: j ? [{ cancel_requested: j.cancel_requested, status: j.status }] : [] };
      }
      if (/^UPDATE mimir_research_jobs SET status = 'error', error_text = COALESCE\(error_text, 'interrupted: задание зависло/.test(s)) {
        const hit = jobs.filter((j) => ['queued', 'planning', 'collecting', 'verifying', 'synthesizing'].includes(j.status));
        hit.forEach((j) => { j.status = 'error'; j.error_text = 'interrupted'; });
        return { rows: [], rowCount: hit.length };
      }
      if (/^UPDATE mimir_research_jobs SET /.test(s)) {
        // Универсально: применить присваивания из SQL по params.
        const id = params[params.length - 1];
        const j = jobs.find((x) => x.id === id);
        if (j) {
          const assigns = s.replace(/^UPDATE mimir_research_jobs SET /, '').split(/\s+WHERE\s+/)[0].split(',').map((x) => x.trim());
          // params соответствуют порядку $n (может повторяться id в конце).
          assigns.forEach((a, i) => {
            const m = a.match(/^([a-z_]+)\s*=/i);
            if (!m) return;
            let v = params[i];
            if (m[1] === 'questions' && typeof v === 'string') { try { v = JSON.parse(v); } catch (_) {} }
            if (m[1] === 'artifacts' && typeof v === 'string') { try { v = JSON.parse(v); } catch (_) {} }
            if (m[1] === 'finished_at' && typeof v === 'string') { /* iso string ok */ }
            if (v !== undefined) j[m[1]] = v;
          });
        }
        return { rows: [], rowCount: j ? 1 : 0 };
      }
      if (/^UPDATE mimir_research_jobs SET heartbeat_at = NOW\(\) WHERE id = \$1/.test(s)) return { rows: [], rowCount: 1 };
      if (/^UPDATE mimir_research_jobs SET status = 'error', error_text = COALESCE\(error_text, 'interrupted: задание зависло/.test(s)) {
        const hit = jobs.filter((j) => ['queued', 'planning', 'collecting', 'verifying', 'synthesizing'].includes(j.status));
        hit.forEach((j) => { j.status = 'error'; j.error_text = 'interrupted'; });
        return { rows: [], rowCount: hit.length };
      }
      if (/^SELECT id FROM mimir_web_sources WHERE job_id = \$1 AND hash = \$2/.test(s)) {
        const r = sources.find((x) => x.job_id === params[0] && x.hash === params[1]);
        return { rows: r ? [{ id: r.id }] : [] };
      }
      if (/^INSERT INTO mimir_web_sources/.test(s)) {
        const [jobId2, url, title, domain, kind, query, status, chars, excerpt, facts, reliability, hash] = params;
        const row = {
          id: srcId++, job_id: jobId2, url, title, domain, kind, query, status, chars, excerpt,
          facts: JSON.parse(facts), reliability, hash, fetched_at: new Date().toISOString(), used_in_report: false,
        };
        sources.push(row);
        return { rows: [{ id: row.id }], rowCount: 1 };
      }
      if (/^UPDATE mimir_web_sources SET used_in_report = true/.test(s)) {
        sources.filter((x) => x.job_id === params[0]).forEach((x) => { x.used_in_report = true; });
        return { rows: [], rowCount: 1 };
      }
      if (/^SELECT \* FROM mimir_research_jobs WHERE id = \$1/.test(s)) return { rows: [] };
      return { rows: [], rowCount: 0 };
    },
  };
}

(async () => {
  const jobs = require('../src/services/mimir-research-job');
  const report = require('../src/services/mimir-research-report');

  console.log('=== 1. buildPlan и reliability ===');
  {
    const p = jobs.buildPlan('каналоочистительная машина КАМАЗ');
    ok('план: ≥5 запросов', p.queries.length >= 5 && p.queries.some((q) => /поставщик/.test(q)));
    ok('reliability реестра — primary', jobs.reliabilityOf('registry', 'egrul.nalog.ru') === 'primary');
    ok('reliability общей папки — primary', jobs.reliabilityOf('shared_drive', '') === 'primary');
    ok('extractFacts: цена/телефон/ИНН/почта', (() => {
      const f = jobs.extractFacts('Прайс', 'Цена 12 500 ₽. ИНН 1234567890. +7 (495) 123-45-67. info@shop.ru', 'https://shop.ru');
      const labels = f.map((x) => x.text).join(' | ');
      return /Цена/.test(labels) && /ИНН/.test(labels) && /Телефон/.test(labels) && /Почта/.test(labels);
    })());
  }

  console.log('\n=== 2. Задание: фазы и отчёт (с инъекцией поиска/чтения) ===');
  {
    const db = makeDb();
    const searchFn = async (queries) => ({ sources: queries.slice(0, 2).flatMap((q, i) => [
      { title: 'Поставщик ' + i, url: 'https://shop' + i + '.ru/p', snippet: 'цена', domain: 'shop' + i + '.ru', query: q },
      { title: 'Прайс ' + i, url: 'https://vendor' + i + '.ru/price', snippet: 'контакты', domain: 'vendor' + i + '.ru', query: q },
    ]) });
    const fetchFn = async (url) => (url.includes('price')
      ? { ok: true, kind: 'web', title: 'Прайс', text: 'Цена 12 500 ₽ ИНН 1234567890 +7 (495) 123-45-67 info@vendor.ru', chars: 80, hash: 'h' + url }
      : { ok: false, status: '404', error: 'нет' });
    const r = await jobs.createJob(db, { id: 7, role: 'director' }, { topic: 'насос НПЦ-100', conversationId: 50, timeBudgetSec: 600, maxSources: 20 }, { autoStart: false });
    ok('createJob ok', r.ok && r.job.id === 1);
    await jobs.executeJob(db, { id: 7 }, 1, { abort: false, pause: false }, { searchFn, fetchFn });
    const j = db.jobs[0];
    ok('финал: status done/partial', ['done', 'partial'].includes(j.status), j.status);
    ok('источники найдены/прочитаны', j.sources_found > 0 && j.sources_read > 0, JSON.stringify({ f: j.sources_found, r: j.sources_read }));
    ok('журнал источников: есть ok и не-ok', db.sources.some((s) => s.status === 'ok') && db.sources.some((s) => s.status === '404'));
    ok('отчёт содержит таблицу источников и ссылки', /## Источники/.test(j.report_md) && /https:\/\/vendor0\.ru\/price/.test(j.report_md));
    ok('отчёт содержит проверенные факты (цена/ИНН)', /Цена/.test(j.report_md) && /ИНН/.test(j.report_md));
    ok('отчёт содержит пробелы и рекомендации', /## Пробелы/.test(j.report_md) && /## Рекомендации/.test(j.report_md));
    ok('report_summary заполнен', !!j.report_summary && /Найдено/.test(j.report_summary));
    ok('источники помечены used_in_report', db.sources.filter((s) => s.status === 'ok').every((s) => s.used_in_report));
  }

  console.log('\n=== 3. Дедуп источников и отмена ===');
  {
    const db = makeDb();
    const searchFn = async (queries) => ({ sources: queries.slice(0, 1).map((q) => ({ title: 'T', url: 'https://dup.ru/a', snippet: '', domain: 'dup.ru', query: q })) });
    const fetchFn = async () => ({ ok: true, kind: 'web', title: 'T', text: 'Цена 100 ₽', chars: 20, hash: 'samehash' });
    const r = await jobs.createJob(db, { id: 7 }, { topic: 'дубль проверка', conversationId: 50, timeBudgetSec: 600, maxSources: 10 }, { autoStart: false });
    await jobs.executeJob(db, { id: 7 }, r.job.id, { abort: false, pause: false }, { searchFn, fetchFn });
    const uniq = new Set(db.sources.map((s) => s.url));
    ok('URL не дублируется в журнале', uniq.size === db.sources.length, String(db.sources.length));
    ok('hash дедуп сработал', db.sources.length <= 2, String(db.sources.length));
  }
  {
    const db = makeDb();
    const r = await jobs.createJob(db, { id: 7 }, { topic: 'отмена', conversationId: 50 }, { autoStart: false });
    db.jobs[0].cancel_requested = true;
    await jobs.executeJob(db, { id: 7 }, r.job.id, { abort: false, pause: false }, {
      searchFn: async () => ({ sources: [] }), fetchFn: async () => ({ ok: false }),
    });
    ok('cancel → status cancelled', db.jobs[0].status === 'cancelled', db.jobs[0].status);
  }

  console.log('\n=== 4. Лимит заданий (1 на пользователя, 2 на сервер) ===');
  {
    const db = makeDb();
    const a = await jobs.createJob(db, { id: 7 }, { topic: 'первое задание' }, { autoStart: false });
    ok('первое задание создано', a.ok);
    const b = await jobs.createJob(db, { id: 7 }, { topic: 'второе задание' }, { autoStart: false });
    ok('второе у того же пользователя → отказ', b.ok === false && /уже идёт задание/.test(b.error), b.error);
    const c = await jobs.createJob(db, { id: 8 }, { topic: 'другой пользователь' }, { autoStart: false });
    ok('второй пользователь — создано', c.ok);
    const d = await jobs.createJob(db, { id: 9 }, { topic: 'третий — очередь занята' }, { autoStart: false });
    ok('третий (глобально 2) → отказ', d.ok === false && /очередь ресёрча занята/.test(d.error), d.error);
  }

  console.log('\n=== 5. sweepStale / pause / resume ===');
  {
    const db = makeDb();
    await jobs.createJob(db, { id: 7 }, { topic: 'зависшее' }, { autoStart: false });
    db.jobs[0].heartbeat_at = '2020-01-01T00:00:00Z';
    db.jobs[0].status = 'collecting';
    const n = await jobs.sweepStale(db, null);
    ok('sweepStale закрыл зависшее', n === 1 && db.jobs[0].status === 'error');
  }

  console.log('\n=== 6. Отчёт отдельно ===');
  {
    const rp = report.buildReport({ topic: 'тест', sources: [{ url: 'https://a.ru', title: 'A|pipe', domain: 'a.ru', kind: 'web', reliability: 'primary' }], facts: [{ text: 'Цена 1 ₽', source: 'A' }], gaps: ['нет контактов'], verifiedCount: 1, found: 1, read: 1 });
    ok('pipe в названии экранирован', /A\\\|pipe/.test(rp.markdown));
    ok('summary с числами', /Найдено 1/.test(rp.summary) && /пробелов: 1/.test(rp.summary));
  }

  console.log('\n=== 7. Инструменты, API, миграция, Conductor ===');
  {
    const tools = require('../src/services/mimir-agent-tools');
    const names = tools.getToolDefinitions().map((d) => d.function.name);
    for (const t of ['web_fetch', 'web_search_multi', 'start_research', 'research_job_status', 'cancel_research']) {
      ok('инструмент ' + t + ' есть', names.includes(t));
    }
    const mig = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'V583__mimir_research_jobs.sql'), 'utf8');
    ok('V583: mimir_research_jobs + mimir_web_sources', /CREATE TABLE IF NOT EXISTS mimir_research_jobs/.test(mig) && /CREATE TABLE IF NOT EXISTS mimir_web_sources/.test(mig));
    ok('V583: statuses/фазы и поля', /planning/.test(mig) && /collecting/.test(mig) && /verifying/.test(mig) && /synthesizing/.test(mig) && /time_budget_sec/.test(mig));
    const api = fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_research_api.js'), 'utf8');
    ok('API: create/get/sources/cancel/pause/resume', /fastify\.post\('\/jobs'/.test(api) && /fastify\.get\('\/jobs\/:id'/.test(api)
      && /\/jobs\/:id\/sources/.test(api) && /\/jobs\/:id\/cancel/.test(api) && /\/jobs\/:id\/pause/.test(api) && /\/jobs\/:id\/resume/.test(api));
    const idx = fs.readFileSync(path.join(__dirname, '..', 'src/index.js'), 'utf8');
    ok('роут смонтирован /api/mimir/research', /mimir_research_api.*\/api\/mimir\/research/.test(idx));
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/services/mimir-research-job.js'), 'utf8');
    ok('нет импортов Conductor', !/mimir-conductor|mimir_agent_runs|mimir_conductor/.test(src));
    const chat = fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_chat_api.js'), 'utf8');
    ok('/message: research_mode — подсказка, не ранний createJob',
      /const researchMode = b\.research_mode === true/.test(chat)
      && /РП нажал «Ресёрч»/.test(chat)
      && /## РЕЖИМ: РЕСЁРЧ/.test(chat)
      && !/jobsSvc\.createJob/.test(chat));
    ok('/message: после start_research уходит SSE research_job',
      /name === 'start_research'/.test(chat) && /type: 'research_job'/.test(chat) && /research_job_id: researchJobId/.test(chat));
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
})();
