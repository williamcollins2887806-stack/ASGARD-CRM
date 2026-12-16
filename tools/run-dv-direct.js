#!/usr/bin/env node
'use strict';
/**
 * Прогон анализа 2138 напрямую через сервис, без HTTP-клиента.
 *
 * `tools/prod-analyze-one.js` идёт через stage/analyze по HTTP и падает на
 * HeadersTimeoutError: undici даёт 5 минут на заголовки, а разбор 673 позиций
 * с нарезкой идёт дольше. Клиент рвёт соединение, сервер прерывает работу —
 * состояние остаётся пустым.
 *
 * Здесь вызываем тот же сервис напрямую и пишем результат в stage_state,
 * чтобы потом смотреть карточку как обычно.
 */
require('/var/www/asgard-crm/node_modules/dotenv').config({ path: '/var/www/asgard-crm/.env' });
const APP = '/var/www/asgard-crm';
const { Client } = require(APP + '/node_modules/pg');

const TENDER = Number(process.argv[2]) || 2138;
const UID = process.argv[3] || null;

(async () => {
  const db = new Client({
    host: 'localhost', port: 5432, user: 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
    database: process.env.DB_NAME || 'asgard_crm'
  });
  await db.connect();

  // Сессию берём готовую (создана prod-analyze-one) или создаём минимальную.
  let session;
  if (UID) {
    const r = await db.query('SELECT * FROM tkp_quick_sessions WHERE session_uid = $1', [UID]);
    session = r.rows[0];
  } else {
    const r = await db.query(
      'SELECT * FROM tkp_quick_sessions WHERE tender_id = $1 ORDER BY id DESC LIMIT 1', [TENDER]);
    session = r.rows[0];
  }
  if (!session) { console.log('сессия не найдена'); process.exit(1); }
  console.log('сессия:', session.session_uid);

  const docs = await db.query(`
    SELECT original_name, ocr_text, table_positions, table_source FROM documents
     WHERE tender_id = $1 AND COALESCE(ocr_text,'') <> ''
       AND COALESCE(ocr_status,'done') <> 'failed'
     ORDER BY CASE WHEN original_name ~* 'дефектн|ведомост' THEN 0 ELSE 4 END,
              LENGTH(ocr_text) DESC LIMIT 200`, [TENDER]);
  const t = await db.query('SELECT tender_title, tender_description FROM tenders WHERE id = $1', [TENDER]);
  console.log('документов:', docs.rows.length,
    '| суммарно симв:', docs.rows.reduce((s, d) => s + String(d.ocr_text || '').length, 0));

  const stagesAi = require(APP + '/src/services/mimir-tender-stages-ai');
  const aiProvider = require(APP + '/src/services/ai-provider');
  const workNorms = require(APP + '/src/services/work-norms');
  const stageSvc = require(APP + '/src/services/mimir-tender-stages');

  let catalog = { categories: [], rates: [] };
  try { catalog = await workNorms.loadCatalog(db); } catch (_) {}

  const tz = [t.rows[0].tender_title, t.rows[0].tender_description].filter(Boolean).join('\n\n');
  const startedAt = Date.now();

  const res = await stagesAi.generateDv({
    db,
    aiProvider,
    tz_text: tz,
    documents: docs.rows.map((d) => ({
      original_name: d.original_name,
      text: d.ocr_text,
      table_positions: Number(d.table_positions) || 0,
      table_source: d.table_source || null
    })),
    catalog,
    onProgress: (ev) => {
      if (ev && /Раунд|Нарезка|порци|Ориентир|Готовлю|готов/.test(String(ev.message))) {
        console.log('  > ' + ev.message);
      }
    }
  });

  console.log('\nгенерация: ok=' + res.ok + ' positions='
    + ((res.dv && res.dv.positions) || []).length + ' found=' + res.found_positions
    + ' expected=' + res.expected_rows + ' rounds=' + res.generation_rounds
    + ' за ' + Math.round((Date.now() - startedAt) / 1000) + ' с');
  if (res.error) { console.log('error:', res.error); await db.end(); process.exit(1); }

  // Пишем в stage_state — карточка прочитает как обычный анализ.
  const cur = await stageSvc.loadStage(db, session.session_uid);
  const state = stageSvc.normalizeState(Object.assign({}, cur.state, {
    positions: res.dv.positions || [],
    summary: res.dv.summary || null,
    volume_summary: res.dv.volume_summary || null,
    feasibility: res.dv.feasibility || null,
    competition: res.dv.competition || null,
    risks: res.dv.risks || null,
    decision_recommend: res.dv.decision_recommend || null,
    found_positions: res.found_positions || 0,
    expected_rows: res.expected_rows || 0,
    generation_rounds: res.generation_rounds || null
  }));
  const saved = await stageSvc.saveStage(db, session.session_uid, {
    stage: 'dv', state, expectedVersion: cur.version
  });
  console.log('сохранено: stage=' + saved.stage + ' version=' + saved.version
    + ' позиций=' + (saved.state.positions || []).length);

  await db.end();
})();
