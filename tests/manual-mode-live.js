'use strict';
/**
 * Живой прогон ручного режима на клоне прода (asgard_crm_live, :3001).
 *
 * ── Что проверяем (сценарий плана, шаги 1–5) ──────────────────────────────
 *  1. сессия анализа создаётся БЕЗ запуска Мимира;
 *  2. этап переводится на `dv` сразу (нет «Приёма» и «Чтения ТЗ»);
 *  3. руками заполняются: 3 позиции ДВ, бригада (5 слесарей), окно 30 сут,
 *     2 заезда, 3 позиции МТР;
 *  4. после каждой правки состояние перечитывается с сервера — данные
 *     не «испаряются» (это класс дефектов, из-за которых поле молча терялось);
 *  5. `finalize` переносит ручные данные в report_json: dv_positions = 3,
 *     analysis_crew непуст, visit_plan.visits = 2, calc_plan собран;
 *  6. смета по этим данным считается, work_price > 0, раздел A (ФОТ) ненулевой;
 *  7. сессия и тестовый отчёт удаляются.
 *
 * Запуск: node tests/manual-mode-live.js
 * Требует: приложение на :3001 с клоном БД и .env.
 */

const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const smeta = require(path.join(__dirname, '..', 'src/services/asgard-smeta'));

const BASE = process.env.ASGARD_BASE || 'http://127.0.0.1:3001';
const DB_URL = process.env.ASGARD_DB_URL
  || 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live';
const SECRET = process.env.JWT_SECRET || 'asgard-jwt-secret-2026';

let checks = 0;
function ok(name, cond, extra) {
  if (cond) { checks += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); process.exitCode = 1; }
}

const pool = new Pool({ connectionString: DB_URL });

async function api(method, url, body, token) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (token) opts.headers.Authorization = 'Bearer ' + token;
  if (body) opts.body = JSON.stringify(body);
  const r = await fetch(BASE + url, opts);
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { data = { raw: text.slice(0, 300) }; }
  return { status: r.status, data };
}

(async () => {
  // ── Пользователь с правом вести анализ ──────────────────────────────
  const u = await pool.query(
    "SELECT id, login, role, name FROM users WHERE role IN ('PM','HEAD_PM','ADMIN','TO') ORDER BY id LIMIT 1");
  if (!u.rows[0]) {
    console.error('  SKIP  в клоне нет пользователя с ролью РП');
    console.log('\nSKIP: 0 проверок');
    await pool.end();
    return;
  }
  const user = u.rows[0];
  const token = jwt.sign(
    { id: user.id, login: user.login, name: user.name, role: user.role, pinVerified: true },
    SECRET, { expiresIn: '2h' });
  console.log('  пользователь: ' + user.login + ' (' + user.role + ')');

  // Реальный тендер клона: нужен для report_json и финализации.
  const t = await pool.query('SELECT id, customer_name FROM tenders WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1');
  const tenderId = t.rows[0] ? t.rows[0].id : null;
  ok('тендер клона найден', !!tenderId, '#' + tenderId);

  let sessionUid = null;
  let reviewId = null;
  // Снимок отчёта ДО прогона: тест идёт на реальном тендере клона и обязан
  // вернуть его в исходное состояние, иначе следующий прогон увидит чужие
  // объёмы и решит, что данные пришли «сами».
  let reviewSnapshot = null;
  try {
    const pre = await pool.query(
      'SELECT id, report_json, work_price FROM tender_rp_reviews WHERE tender_id = $1', [tenderId]);
    if (pre.rows[0]) {
      reviewSnapshot = {
        id: pre.rows[0].id,
        report_json: JSON.stringify(pre.rows[0].report_json),
        work_price: pre.rows[0].work_price
      };
    }
  } catch (_) { /* снимок необязателен */ }

  try {
    // ── 1. Сессия без Мимира ───────────────────────────────────────────
    const create = await api('POST', '/api/tkp-quick/sessions', {
      customer_name: 'РУЧНОЙ РЕЖИМ (тест)',
      tz_text: 'Ручной режим: проверка без ИИ',
      tender_id: tenderId
    }, token);
    sessionUid = create.data && (create.data.session_uid
      || (create.data.session && create.data.session.session_uid));
    if (!sessionUid && create.data && create.data.session) {
      sessionUid = create.data.session.session_uid;
    }
    ok('сессия создана без Мимира', !!sessionUid,
      'status ' + create.status + (sessionUid ? '' : ' ' + JSON.stringify(create.data).slice(0, 200)));

    if (!sessionUid) throw new Error('нет session_uid');

    // ── 2. Этап сразу dv ──────────────────────────────────────────────
    const toDv = await api('POST', '/api/tkp-quick/sessions/' + sessionUid + '/stage', {
      stage: 'dv', state: {}
    }, token);
    ok('этап переведён на «Объёмы» (dv)', toDv.status === 200 && toDv.data.stage === 'dv',
      'stage ' + (toDv.data && toDv.data.stage) + ' status ' + toDv.status);

    // ── 3. Три позиции ДВ руками ──────────────────────────────────────
    let state = toDv.data.state || {};
    state.positions = [
      { id: 'p1', name: 'Очистка ёмкости РВС-5000', volume: 120, unit: 'м3',
        category_code: 'vessels', method_code: 'clean', mh: 480, tech_equip: 'АВД' },
      { id: 'p2', name: 'Гидроструйная очистка трубного пучка Т-1', volume: 350, unit: 'м2',
        category_code: 'tubes', method_code: 'hydro', mh: 700, tech_equip: 'АВД' },
      { id: 'p3', name: 'Обследование/дефектовка оборудования (муфта/клапан)', volume: 1, unit: 'шт',
        category_code: 'service', method_code: 'inspect', mh: 40, tech_equip: '—' }
    ];
    const savePos = await api('POST', '/api/tkp-quick/sessions/' + sessionUid + '/stage', {
      stage: 'dv', state
    }, token);
    const posCount = ((savePos.data.state || {}).positions || []).length;
    ok('3 позиции сохранены', posCount === 3, 'сохранено ' + posCount);

    // ── 4. Бригада руками ─────────────────────────────────────────────
    const crewRes = await api('POST', '/api/tkp-quick/sessions/' + sessionUid + '/stage/patch', {
      crew: {
        roles: [
          { role_code: 'worker', role: 'Слесарь', count: 5 },
          { role_code: 'master', role: 'Мастер', count: 1 }
        ],
        shifts_per_day: 1,
        window_days: 30
      }
    }, token);
    const crewState = (crewRes.data.state || {}).crew || {};
    ok('бригада сохранена', crewRes.status === 200
      && Array.isArray(crewState.roles) && crewState.roles.length === 2,
      'ролей ' + ((crewState.roles || []).length) + ', status ' + crewRes.status);
    ok('окно работ 30 сут доехало', Number(crewState.preview && crewState.preview.window_days
      || (crewRes.data.state || {}).schedule_days) === 30,
      'окно ' + JSON.stringify((crewRes.data.state || {}).schedule_days));
    ok('срок посчитан сразу, без просчёта', Number(crewRes.data.crew_preview
      && crewRes.data.crew_preview.work_days) > 0,
      'work_days ' + (crewRes.data.crew_preview && crewRes.data.crew_preview.work_days));

    // ── 5. Два заезда руками ──────────────────────────────────────────
    const visitRes = await api('POST', '/api/tkp-quick/sessions/' + sessionUid + '/stage/patch', {
      visits: [
        { period_start: '2027-07-05', period_end: '2027-08-12', work_days: 20 },
        { period_start: '2027-12-01', period_end: '2027-12-20', work_days: 12 }
      ]
    }, token);
    const vp = (visitRes.data.state || {}).visit_plan || {};
    ok('2 заезда сохранены', visitRes.status === 200
      && Array.isArray(vp.visits) && vp.visits.length === 2,
      'заездов ' + ((vp.visits || []).length) + ', status ' + visitRes.status);
    ok('trip_count = 2', Number((visitRes.data.state || {}).trip_count) === 2,
      'trip_count ' + (visitRes.data.state || {}).trip_count);

    // ── 6. МТР руками ─────────────────────────────────────────────────
    const mtrRes = await api('POST', '/api/tkp-quick/sessions/' + sessionUid + '/mtr', {
      action: 'replace',
      items: [
        { name: 'Автокран 25 т (аренда)', qty: 6, unit: 'смен', price: 18000, source: 'rent', kind: 'equipment' },
        { name: 'Шланг РВД высокого давления', qty: 4, unit: 'шт', price: 3500, source: 'purchase', kind: 'consumable' },
        { name: 'Перчатки нитриловые', qty: 20, unit: 'пар', price: 120, source: 'purchase', kind: 'ppe' }
      ]
    }, token);
    ok('3 позиции МТР сохранены', mtrRes.status === 200 && Number(mtrRes.data.total) === 3,
      'total ' + mtrRes.data.total + ' status ' + mtrRes.status);
    ok('цены заполнены — анализ можно закрыть', mtrRes.data.prices_ok === true,
      'missing ' + mtrRes.data.missing_prices);

    // ── 7. Перечитать состояние: ничего не испарилось ──────────────────
    const reread = await api('GET', '/api/tkp-quick/sessions/' + sessionUid + '/stage', null, token);
    const st2 = reread.data.state || {};
    ok('позиции живы после перечитывания', ((st2.positions || []).length) === 3);
    ok('бригада жива после перечитывания', ((st2.crew && st2.crew.roles) || []).length === 2);
    ok('заезды живы после перечитывания', ((st2.visit_plan && st2.visit_plan.visits) || []).length === 2);
    ok('МТР живы после перечитывания', ((st2.mtr_suggestions || []).length) === 3);

    // ── 8. Финализация: ручные данные в карточку ────────────────────
    // Порядок переходов — канон: dv → tech → decision → done. Прыжок
    // «dv → done» запрещён намеренно: между ними проверяются технология
    // и решение, и обходить это ради теста нельзя.
    const toTech = await api('POST', '/api/tkp-quick/sessions/' + sessionUid + '/stage', {
      stage: 'tech', state: (reread.data.state || st2)
    }, token);
    ok('переход на «Технологию»', toTech.status === 200 && toTech.data.stage === 'tech',
      'stage ' + (toTech.data && toTech.data.stage) + ' ' + JSON.stringify(toTech.data).slice(0, 120));

    const toDecision = await api('POST', '/api/tkp-quick/sessions/' + sessionUid + '/stage', {
      stage: 'decision', state: (toTech.data.state || st2)
    }, token);
    ok('переход на «Решение»', toDecision.status === 200 && toDecision.data.stage === 'decision',
      'stage ' + (toDecision.data && toDecision.data.stage) + ' ' + JSON.stringify(toDecision.data).slice(0, 120));

    const fin = await api('POST', '/api/tkp-quick/sessions/' + sessionUid + '/stage/finalize', {
      go: true, force_prices: true
    }, token);
    ok('финализация прошла', fin.status === 200 && fin.data.ok === true,
      'status ' + fin.status + ' ' + JSON.stringify(fin.data).slice(0, 200));

    const rv = await pool.query(
      'SELECT id, report_json, work_price FROM tender_rp_reviews WHERE tender_id = $1', [tenderId]);
    reviewId = rv.rows[0] && rv.rows[0].id;
    const rj = rv.rows[0]
      ? (typeof rv.rows[0].report_json === 'string'
        ? JSON.parse(rv.rows[0].report_json) : rv.rows[0].report_json)
      : {};
    ok('dv_positions доехали (3)', ((rj.dv_positions || []).length) === 3,
      'получено ' + ((rj.dv_positions || []).length));
    ok('analysis_crew доехал', !!(rj.analysis_crew && (rj.analysis_crew.roles || []).length),
      'ролей ' + ((rj.analysis_crew && rj.analysis_crew.roles) || []).length);
    ok('visit_plan доехал (2 заезда)',
      ((rj.visit_plan && rj.visit_plan.visits) || []).length === 2,
      'заездов ' + ((rj.visit_plan && rj.visit_plan.visits) || []).length);
    ok('calc_plan не пуст в ручном режиме',
      Array.isArray(rj.calc_plan) && rj.calc_plan.length > 0,
      'строк ' + ((rj.calc_plan || []).length));

    // ── 9. Смета по ручным данным ───────────────────────────────────
    const seed = {
      params: {
        work_days: Number(rj.analysis_crew && rj.analysis_crew.work_days) || 30,
        shifts_per_day: 1,
        trip_count: (rj.visit_plan && rj.visit_plan.trip_count) || 2,
        road_days: 2,
        mob_days: 4
      },
      crew: ((rj.analysis_crew && rj.analysis_crew.roles) || []).map((r) => ({
        role_code: r.role_code, role: r.role, count: Number(r.count) || 1
      })),
      dv_positions: rj.dv_positions,
      mtr: rj.mtr || rj.mtr_suggestions || []
    };
    const est = smeta.recalcAsgardSmeta(seed);
    const price = Number((est.totals || {}).price_no_vat) || 0;
    ok('смета по ручным данным считается', est && Array.isArray(est.rows) && est.rows.length > 0,
      'строк ' + ((est.rows || []).length));
    ok('work_price > 0', price > 0, 'price_no_vat = ' + price);
    const aLines = (est.rows || []).filter((x) => x.section === 'A' && x.kind === 'line');
    const aSum = aLines.reduce((s, x) => s + (Number(x.sum) || 0), 0);
    ok('раздел A (ФОТ) не нулевой', aSum > 0, 'A = ' + aSum);

  } finally {
    // ── 10. Уборка ────────────────────────────────────────────────
    try {
      if (sessionUid) {
        await pool.query('DELETE FROM tkp_quick_sessions WHERE session_uid = $1', [sessionUid]);
        console.log('  убрано: сессия ' + sessionUid.slice(0, 8));
      }
      // Отчёт тендера возвращаем как был. Без этого следующий прогон
      // читал бы чужие ручные данные, а карточка клона была бы испорчена.
      if (reviewSnapshot) {
        await pool.query(
          'UPDATE tender_rp_reviews SET report_json = $1::jsonb, work_price = $2 WHERE id = $3',
          [reviewSnapshot.report_json, reviewSnapshot.work_price, reviewSnapshot.id]);
        console.log('  убрано: отчёт тендера #' + tenderId + ' восстановлен');
      } else if (reviewId) {
        await pool.query('DELETE FROM tender_rp_reviews WHERE id = $1', [reviewId]);
        console.log('  убрано: созданный отчёт #' + reviewId);
      }
    } catch (e) { console.warn('  не удалось убрать следы: ' + e.message); }
    await pool.end();
  }

  console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
})().catch(async (e) => {
  console.error('FATAL ' + e.message);
  process.exitCode = 1;
  try { await pool.end(); } catch (_) {}
});
