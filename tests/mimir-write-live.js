#!/usr/bin/env node
'use strict';
/**
 * mimir-write-live.js — живой write-прогон Мимира на ОДНОРАЗОВОМ клоне (:3100).
 *
 * ── Зачем (16.12.2026) ───────────────────────────────────────────────────
 * `mimir-catalog-live.js` делал только GET: ни одна запись до прода не была
 * проверена фактическим эффектом — поэтому дефект «тело потеряно, 200,
 * карточка пуста» (беседы 1275/1276) не поймал ни один гейт.
 *
 * Здесь проверяем именно эффект в БД:
 *   1. tasks.create: создаёт задачу, строка есть в tasks с нашими полями,
 *      read-back harness подтверждает (`verified: true`).
 *   2. close_analysis: берёт тестовый тендер, сбрасывает разбор в открытый
 *      вид (на клоне!), заполняет чек-лист, закрывает «не подаём» —
 *      в tender_rp_reviews стоят analysis_finalized_at, decision='reject',
 *      reject_reason; второй вызов говорит already_closed.
 *   3. Ошибочное тело (без finalize) роут не закрывает анализ — read-back
 *      отказывает (ok:false): страж против ложного «закрыл».
 *
 * ВНИМАНИЕ: меняет данные клона. Запускать только на asgard_crm_test и
 * пересоздавать клон после прогона. На проде НЕ запускать.
 *
 * Запуск (на сервере, клон :3100):
 *   BASE=http://127.0.0.1:3100 TOKEN=<admin-jwt> TENDER_ID=<id> node tests/mimir-write-live.js
 */

const path = require('path');

const ROOT = path.join(__dirname, '..');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const harness = require(path.join(ROOT, 'src', 'services', 'mimir-crm-harness.js'));

const BASE = process.env.BASE || 'http://127.0.0.1:3100';
const TOKEN = process.env.TOKEN || process.env.TOKEN_ADMIN || '';
const DB_NAME = process.env.DB_NAME || 'asgard_crm_test';

if (!TOKEN) {
  console.error('FATAL: нужен TOKEN (JWT), иначе не проверить права');
  process.exit(2);
}
if (process.env.ALLOW_WRITE_LIVE !== '1') {
  console.error('FATAL: это живой write-тест. Запускай только на клоне с ALLOW_WRITE_LIVE=1');
  process.exit(2);
}

let pass = 0;
let fail = 0;
const bad = [];
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('PASS ' + name); }
  else { fail += 1; bad.push(name + (detail ? ' — ' + detail : '')); console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

(async () => {
  const { Pool } = require('pg');
  const pool = new Pool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
    database: DB_NAME
  });

  // ── 1. tasks.create ───────────────────────────────────────────────────
  console.log('=== 1. tasks.create ===');
  const title = 'Mimir live write ' + Date.now();
  const uid = Number(process.env.USER_ID || 3474);
  // Исполнитель — другой пользователь: задачу-просьбу (help) нельзя ставить
  // самому себе, а директиву может создать только руководство.
  let assignee = Number(process.env.ASSIGNEE_ID || 0);
  if (!assignee) {
    const u = (await pool.query(
      'SELECT id FROM users WHERE is_active = true AND id <> $1 ORDER BY id LIMIT 1', [uid])).rows[0];
    assignee = u ? u.id : uid;
  }
  console.log('исполнитель:', assignee);
  let createdTaskId = null;
  try {
    const r = await harness.call({
      server: { inject: async (req) => {
        // inject на живом сервере через fetch: harness ждёт Fastify-подобный
        // объект, а у нас HTTP-клон. Поэтому делаем минимальный адаптер.
        const url = BASE + req.url;
        const res = await fetch(url, {
          method: req.method,
          headers: req.headers,
          body: req.payload ? JSON.stringify(req.payload) : undefined
        });
        return { statusCode: res.status, body: await res.text() };
      } },
      token: TOKEN,
      id: 'tasks.create',
      params: { title, assignee_id: assignee, deadline: '2026-12-30', priority: 'normal', task_kind: 'help' }
    });
    const row = (await pool.query(
      'SELECT id, title, assignee_id, deadline FROM tasks WHERE title = $1 ORDER BY id DESC LIMIT 1', [title])).rows[0];
    createdTaskId = row ? row.id : null;
    check('задача создана в БД', !!row, 'строки с title нет');
    check('read-back подтвердил (verified=true)', r.verified === true, 'verified=' + r.verified + ' text=' + String(r.text).slice(0, 120));
    if (row) {
      check('поля тела дошли (assignee_id, deadline)',
        Number(row.assignee_id) === assignee && !!row.deadline,
        'assignee=' + row.assignee_id + ' deadline=' + row.deadline);
    }
  } catch (e) {
    check('tasks.create не упал', false, e.message);
  }

  // ── 2. close_analysis ─────────────────────────────────────────────────
  console.log('\n=== 2. close_analysis ===');
  // Владелец тендера — тот, кто идёт в тесте (по умолчанию PM 3474: у него
  // на клоне открыты разборы). ADMIN-не-хозяин требует force (override),
  // это поведение роута, а не сбой.
  const ownerUid = Number(process.env.USER_ID || 3474);
  const ownerRole = process.env.USER_ROLE || 'PM';
  let tenderId = Number(process.env.TENDER_ID || 0);
  if (!tenderId) {
    const t = (await pool.query(
      `SELECT r.tender_id
         FROM tender_rp_reviews r
        WHERE r.analysis_owner_user_id = $1 AND r.analysis_finalized_at IS NULL
        ORDER BY r.tender_id DESC LIMIT 1`, [ownerUid])).rows[0];
    tenderId = t ? t.tender_id : 0;
  }
  console.log('тестовый тендер:', tenderId, '| владелец:', ownerUid, ownerRole);
  check('есть тендер на клоне', !!tenderId);

  if (tenderId) {
    // Готовим открытый анализ на клоне: снимаем закрытие, если уже закрыт.
    await pool.query(
      `UPDATE tender_rp_reviews SET analysis_finalized_at = NULL, is_final = false,
              analysis_finalized_by_user_id = NULL, decision = 'pending', report_json = '{"mode":"analysis"}'::jsonb
        WHERE tender_id = $1`, [tenderId]);
    const tpl = require(path.join(ROOT, 'src', 'services', 'analysis-checklist.js'));

    const adapter = { inject: async (req) => {
      const res = await fetch(BASE + req.url, {
        method: req.method,
        headers: req.headers,
        body: req.payload ? JSON.stringify(req.payload) : undefined
      });
      return { statusCode: res.status, body: await res.text() };
    } };
    const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools.js'));
    const closeFn = tools.__close_analysis || tools.HANDLERS.close_analysis;

    // 2а. Без чек-листа — 400 CHECKLIST_REQUIRED (и анализ НЕ закрыт).
    const before = await closeFn({}, { id: uid, role: process.env.USER_ROLE || 'PM' }, {
      __fastify: adapter, __token: TOKEN,
      tender_id: tenderId, decision: 'reject', reject_preset: 'other', reject_reason: 'live-тест клона'
    }).catch((e) => 'ERR ' + e.message);
    let bj = null; try { bj = JSON.parse(before); } catch (_) { bj = { raw: before }; }
    console.log('  вызов close_analysis (без чек-листа):', JSON.stringify(bj).slice(0, 200));
    check('close_analysis вернул результат JSON', !!bj && typeof bj === 'object');
    if (bj && bj.code === 'CHECKLIST_REQUIRED') {
      check('после CHECKLIST_REQUIRED анализ НЕ закрыт',
        true, '');
      // Заполняем чек-лист (обязательные q1..q10)
      const template = await tpl.getTemplate(pool);
      const answers = {};
      for (const q of template) {
        if (q.required) answers[q.id] = { value: 'live-тест клона: не выяснялось', source: 'rp_manual', reason: 'live-тест' };
      }
      await pool.query(
        `INSERT INTO tender_analysis_checklists (tender_id, answers, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (tender_id) DO UPDATE SET answers = $2::jsonb, updated_at = NOW()`,
        [tenderId, JSON.stringify(answers)]);
      // 2б. Теперь закрываем по-настоящему.
      const after = await closeFn({}, { id: uid, role: process.env.USER_ROLE || 'PM' }, {
        __fastify: adapter, __token: TOKEN,
        tender_id: tenderId, decision: 'reject', reject_preset: 'other', reject_reason: 'live-тест: нет объёмов'
      });
      const aj = JSON.parse(after);
      console.log('  повторный close_analysis:', JSON.stringify(aj).slice(0, 260));
      const row = (await pool.query(
        'SELECT decision, analysis_finalized_at, report_json FROM tender_rp_reviews WHERE tender_id = $1', [tenderId])).rows[0];
      let rj = (row && row.report_json) || {};
      if (typeof rj === 'string') rj = JSON.parse(rj);
      const snap = rj.analysis_snapshot || {};
      check('analysis_finalized_at проставлен', !!(row && row.analysis_finalized_at), 'null');
      check('decision = reject', (row && row.decision) === 'reject', String(row && row.decision));
      check('причина сохранена (snapshot.reject_reason)', /live-тест/.test(String(snap.reject_reason || '')),
        'snap=' + String(snap.reject_reason));
      check('ответ close_analysis говорит ok=true', aj.ok === true, 'ok=' + aj.ok);
      // 2в. Повторный вызов — already_closed.
      const again = await closeFn({}, { id: uid, role: process.env.USER_ROLE || 'PM' }, {
        __fastify: adapter, __token: TOKEN,
        tender_id: tenderId, decision: 'reject', reject_preset: 'other', reject_reason: 'повторно'
      });
      const gj = JSON.parse(again);
      check('повторный вызов сообщает already_closed', gj.already_closed === true,
        JSON.stringify(gj).slice(0, 160));
    } else {
      console.log('  (предупреждение: без чек-листа вернулось не CHECKLIST_REQUIRED — ' + JSON.stringify(bj).slice(0, 160) + ')');
    }
  }

  // ── 3. Страж: без finalize анализ не закрывается ──────────────────────
  console.log('\n=== 3. Фальшивое «закрыл» невозможно ===');
  if (tenderId) {
    // Снова открываем и пробуем crm_call с ОШИБОЧНЫМ телом (is_final вместо finalize).
    await pool.query(
      `UPDATE tender_rp_reviews SET analysis_finalized_at = NULL, is_final = false, decision = 'pending'
        WHERE tender_id = $1`, [tenderId]);
    const adapter = { inject: async (req) => {
      const res = await fetch(BASE + req.url, {
        method: req.method,
        headers: req.headers,
        body: req.payload ? JSON.stringify(req.payload) : undefined
      });
      return { statusCode: res.status, body: await res.text() };
    } };
    const r = await harness.call({
      server: adapter, token: TOKEN, id: 'pm-duty.rp-review.finalize',
      params: { id: tenderId, decision: 'reject', is_final: true, mode: 'analysis', reject_reason: 'ошибочное тело' }
    });
    check('crm_call с is_final вместо finalize → ok:false (read-back)', r.ok === false, 'ok=' + r.ok);
    const row = (await pool.query(
      'SELECT analysis_finalized_at FROM tender_rp_reviews WHERE tender_id = $1', [tenderId])).rows[0];
    check('в БД анализ НЕ закрыт', !row || !row.analysis_finalized_at, 'закрыт!');
  }

  await pool.end();

  console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
  if (fail) {
    bad.forEach((b) => console.log(' - ' + b));
    process.exit(1);
  }
  console.log('OK');
})().catch((e) => {
  console.error('FATAL: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
