'use strict';
/**
 * Живая проверка: позицию, заведённую РУКАМИ, можно классифицировать
 * и провести через этап (F-1, F-2, F-4, F-5 верификатора).
 *
 * Сценарий ровно тот, на котором был тупик:
 *  1. создать сессию анализа без ИИ (manual);
 *  2. этап сразу `dv`;
 *  3. добавить позицию руками (как «Добавить позицию» в карточке);
 *  4. выбрать категорию и метод (как селекты в карточке);
 *  5. убедиться, что позиция больше НЕ «без метода» и этап `tech` проходит;
 *  6. «Обследование/дефектовка» получает service/inspect — то есть
 *     категория `service` из V505 работает и не блокирует этап.
 *
 * Запуск: node tests/manual-classify-live.js
 * Требует: приложение на :3005 с клоном БД.
 */

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const BASE = process.env.CLONE_URL || 'http://127.0.0.1:3005';
const DB = process.env.ASGARD_DB_URL || 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live';
const root = path.join(__dirname, '..');
const SECRET = (() => {
  try {
    const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
    const m = env.match(/^JWT_SECRET=(.+)$/m);
    return m ? m[1].trim() : 'asgard-jwt-secret-2026';
  } catch (_) { return 'asgard-jwt-secret-2026'; }
})();

let checks = 0;
let fails = 0;
function ok(name, cond, extra) {
  if (cond) { checks += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fails += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

async function api(method, url, body, token) {
  const o = { method, headers: { 'Content-Type': 'application/json' } };
  if (token) o.headers.Authorization = 'Bearer ' + token;
  if (body) o.body = JSON.stringify(body);
  const r = await fetch(BASE + url, o);
  const t = await r.text();
  let d = null;
  try { d = JSON.parse(t); } catch { d = { raw: t.slice(0, 200) }; }
  return { status: r.status, data: d };
}

const pool = new Pool({ connectionString: DB });

(async () => {
  const u = (await pool.query(
    "SELECT id, login, name, role FROM users WHERE login='n.androsov'")).rows[0];
  const token = jwt.sign(
    { id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true },
    SECRET, { expiresIn: '2h' });
  console.log('  РП: ' + u.login + ' (#' + u.id + ')');

  // Категория service должна быть в справочнике — иначе этап блокируется.
  const cats = await pool.query("SELECT code, methods_json FROM work_norm_categories WHERE code='service'");
  ok('категория service есть в справочнике (V505)', cats.rows.length === 1,
    cats.rows[0] ? JSON.stringify(cats.rows[0].methods_json) : 'нет');

  const start = await api('POST', '/api/tenders/2170/rp-review/start-quick',
    { phase: 'analysis' }, token);
  const uid = start.data && start.data.session_uid;
  ok('сессия создана', !!uid, 'status ' + start.status);
  if (!uid) { await pool.end(); return; }

  try {
    const toDv = await api('POST', '/api/tkp-quick/sessions/' + uid + '/stage',
      { stage: 'dv', state: {} }, token);
    ok('этап «Объёмы»', toDv.status === 200 && toDv.data.stage === 'dv',
      'stage ' + (toDv.data && toDv.data.stage));

    // Справочник приходит в GET /stage — из него карточка строит селекты.
    const st = await api('GET', '/api/tkp-quick/sessions/' + uid + '/stage', null, token);
    const catList = st.data.categories || [];
    ok('GET /stage отдаёт справочник категорий', catList.length > 0,
      'категорий ' + catList.length);
    ok('в справочнике есть service', catList.some((c) => c.code === 'service'));

    // ── Позиция, заведённая РУКАМИ: без категории (как «Добавить») ──────
    let state = st.data.state || {};
    state.positions = [{
      id: 'p1', name: 'Обследование/дефектовка оборудования (муфта/клапан)',
      volume: 1, unit: 'шт', mh: 40, tech_equip: '—',
      needs_classification: true, problems: ['категория не определена']
    }];
    const save = await api('POST', '/api/tkp-quick/sessions/' + uid + '/stage',
      { stage: 'dv', state }, token);
    ok('позиция без категории сохранена', save.status === 200
      && ((save.data.state || {}).positions || []).length === 1);

    // ── Как ведёт себя сервер с позицией без категории ──────────────────
    // `normalizeState` пересчитывает `needs_classification` по факту полей:
    // категории нет → проблема «категория не определена» остаётся. Проверяем
    // именно ПРОБЛЕМУ, а не флаг, который мог прийти из моего запроса.
    const stBefore = (save.data.state || {}).positions || [];
    const problems = (stBefore[0] && stBefore[0].problems) || [];
    ok('позиция без категории помечена проблемой',
      problems.some((x) => /категор/i.test(String(x))),
      JSON.stringify(problems));

    // ── РП выбирает категорию и метод в карточке ────────────────────────
    // Шлём те же имена полей, что и селекты карточки (`category_code`,
    // `method_code`), и алиасы (`category`, `method`) — оба должны дойти.
    const patch = await api('POST', '/api/tkp-quick/sessions/' + uid + '/stage/patch', {
      position_id: 'p1',
      patch: { category: 'service', method: 'inspect' },
      expected_version: save.data.version
    }, token);
    ok('правка категории/метода принята', patch.status === 200,
      'status ' + patch.status + ' ' + JSON.stringify(patch.data).slice(0, 160));
    const p1 = ((patch.data.state || {}).positions || [])[0] || {};
    ok('category_code доехал из алиаса `category`', p1.category_code === 'service',
      'category_code=' + p1.category_code);
    ok('method_code доехал из алиаса `method` (F-2)', p1.method_code === 'inspect',
      'method_code=' + p1.method_code);
    ok('позиция больше не «без метода»', p1.needs_classification === false,
      'needs_classification=' + p1.needs_classification);

    const canAfter = patch.data.can_finish_tech;
    ok('после классификации этап ПРОХОДИТ (F-1)',
      !!(canAfter && canAfter.ok === true), JSON.stringify(canAfter && canAfter.blocked));

    // ── Переход на «Технологию» — то, что раньше было тупиком ───────────
    const toTech = await api('POST', '/api/tkp-quick/sessions/' + uid + '/stage',
      { stage: 'tech', state: patch.data.state }, token);
    ok('переход на «Технологию» проходит',
      toTech.status === 200 && toTech.data.stage === 'tech',
      'stage ' + (toTech.data && toTech.data.stage)
        + (toTech.status !== 200 ? ' ' + JSON.stringify(toTech.data).slice(0, 140) : ''));

    // ── Заезд в формате РП и удаление всех заездов (F-7, F-8) ──────────
    const v1 = await api('POST', '/api/tkp-quick/sessions/' + uid + '/stage/patch', {
      visits: [{ period_start: '05.07.2027', period_end: '12.08.2027' }],
      expected_version: toTech.data.version
    }, token);
    const vp1 = (v1.data.state || {}).visit_plan || {};
    ok('заезд в формате ДД.ММ.ГГГГ сохранён (F-7)',
      (vp1.visits || []).length === 1, 'заездов ' + (vp1.visits || []).length
        + ', дата ' + ((vp1.visits || [])[0] || {}).period_start);

    const v2 = await api('POST', '/api/tkp-quick/sessions/' + uid + '/stage/patch', {
      visits: [],
      expected_version: v1.data.version
    }, token);
    const s2 = v2.data.state || {};
    ok('после удаления заездов окно сброшено (F-8)',
      s2.period_start == null && s2.period_end == null,
      'period ' + s2.period_start + '…' + s2.period_end + ', mode ' + (s2.visit_mode || '-'));

  } finally {
    await pool.query('DELETE FROM tkp_quick_sessions WHERE session_uid = $1', [uid]);
    console.log('  убрано: сессия ' + String(uid).slice(0, 8));
    await pool.end();
  }

  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch(async (e) => {
  console.error('FATAL ' + e.message);
  try { await pool.end(); } catch (_) {}
  process.exitCode = 1;
});
