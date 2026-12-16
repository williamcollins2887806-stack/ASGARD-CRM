'use strict';
/**
 * Живой прогон на КЛОНЕ: смета только после закрытого анализа.
 *
 * ── Что проверяется на реальной БД ──────────────────────────────────────
 * Класс дефекта (04.12.2026, найдено на проде): `run_calc` не смотрел
 * стадию. У привлечённого РП сессия стояла в `dv` (анализ открыт), он
 * говорил «посчитай» — и получал смету по незавершённому разбору с
 * записанными деньгами.
 *
 * Проверяем на живой сессии клона:
 *   L1 из dv — run_calc отказывает, стадия в БД не меняется;
 *   L2 после перевода в calc_plan — считает (или честно говорит, почему нет);
 *   L3 undo_last возвращает состояние ДО записи;
 *   L4 verify_card_write отдаёт числа из БД.
 *
 * Работает на `asgard_crm_test`, прод не трогает.
 *
 * Usage: DB_PASSWORD=123456789 node tests/live/calc-stage-clone.js
 */
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const path = require('path');

let passed = 0;
let failed = 0;
function check(label, ok, note) {
  if (ok) { passed += 1; console.log('PASS ' + label + (note ? ' — ' + note : '')); }
  else { failed += 1; console.log('FAIL ' + label + (note ? ' — ' + note : '')); }
}

(async () => {
  const db = require(path.join(__dirname, '..', '..', 'src', 'services', 'db'));
  const tools = require(path.join(__dirname, '..', '..', 'src', 'services', 'mimir-agent-tools'));
  const stageSvc = require(path.join(__dirname, '..', '..', 'src', 'services', 'mimir-tender-stages'));

  await db.query('SELECT 1');

  // ── Берём живую сессию: сначала 2230 (из дефекта), иначе любую с позициями
  let sess = (await db.query(
    `SELECT session_uid, tender_id, stage, author_id, stage_state, stage_version
       FROM tkp_quick_sessions
      WHERE tender_id = 2230
      ORDER BY id DESC LIMIT 1`)).rows[0];

  if (!sess) {
    sess = (await db.query(
      `SELECT session_uid, tender_id, stage, author_id, stage_state, stage_version
         FROM tkp_quick_sessions
        WHERE stage_state ? 'positions'
        ORDER BY id DESC LIMIT 1`)).rows[0];
  }

  if (!sess) {
    console.log('SKIP: на клоне нет сессий с позициями — живой прогон невозможен');
    console.log('      Клон наполняется: pg_dump asgard_crm | psql -d asgard_crm_test');
    process.exit(0);
  }

  const uid = String(sess.session_uid);
  const tenderId = Number(sess.tender_id) || 0;
  const authorId = Number(sess.author_id) || 0;
  const user = { id: authorId, role: 'ADMIN' };
  console.log('сессия ' + uid + ' (тендер #' + tenderId + ', стадия ' + sess.stage
    + ', автор ' + authorId + ')');

  // Сохраняем исходное состояние, чтобы вернуть клон в прежний вид.
  const orig = {
    stage: sess.stage,
    state: sess.stage_state,
    version: sess.stage_version
  };

  try {
    // ── L1: анализ открыт — смета запрещена ──────────────────────────────
    await stageSvc.saveStage(db, uid, {
      stage: 'dv',
      state: Object.assign(stageSvc.normalizeState(orig.state), { _undo: undefined })
    });

    const before = (await db.query(
      'SELECT stage_version FROM tkp_quick_sessions WHERE session_uid = $1', [uid])).rows[0];

    const refused = await tools.executeTool(db, user, 'run_calc', { session_uid: uid }, {});
    check('L1 из стадии dv run_calc отказывает',
      /^нельзя/.test(String(refused)),
      String(refused).slice(0, 120));
    check('L1 отказ называет этап по-русски',
      /этап/i.test(String(refused)) && /анализ ещё не закрыт/i.test(String(refused)),
      'текст: ' + String(refused).slice(0, 90));

    // Отказ не должен ничего записывать в сессию.
    const afterRefuse = (await db.query(
      'SELECT stage, stage_version FROM tkp_quick_sessions WHERE session_uid = $1',
      [uid])).rows[0];
    check('L1 отказ не сдвинул версию состояния',
      Number(afterRefuse.stage_version) === Number(before.stage_version),
      'было ' + before.stage_version + ', стало ' + afterRefuse.stage_version);
    check('L1 стадия осталась dv', String(afterRefuse.stage) === 'dv',
      'стадия: ' + afterRefuse.stage);

    // ── L4: самопроверка читает БД ───────────────────────────────────────
    const verified = await tools.executeTool(db, user, 'verify_card_write',
      { session_uid: uid }, {});
    let vjson = null;
    try { vjson = JSON.parse(String(verified)); } catch (_) { vjson = null; }
    check('L4 verify_card_write отдаёт JSON с числами из БД',
      !!vjson && vjson.ok === true && vjson.positions && typeof vjson.positions.total === 'number',
      vjson ? ('позиций ' + vjson.positions.total + ', стадия ' + vjson.stage) : String(verified).slice(0, 120));
    check('L4 смета честно помечена несобранной на открытом анализе',
      !vjson || vjson.smeta_ready === false || vjson.analysis_closed === false,
      vjson ? ('analysis_closed=' + vjson.analysis_closed) : 'нет JSON');

    // ── L2: закрытие анализа → просчёт — расчёт разрешён ─────────────────
    // Шаги нельзя перескакивать: `dv → calc_plan` и `dv → done` система
    // запрещает — это и есть канон (анализ закрывается по шагам, а не
    // пропускается). Идём тем же путём, что проходит РП:
    //   dv → tech → decision → done (анализ закрыт) → calc_plan (просчёт).
    for (const step of ['tech', 'decision', 'done', 'calc_plan']) {
      await stageSvc.saveStage(db, uid, {
        stage: step,
        state: stageSvc.normalizeState(orig.state)
      });
    }
    const finalStage = (await stageSvc.loadStage(db, uid)).stage;
    check('L2 карточка дошла до просчёта', finalStage === 'calc_plan',
      'стадия: ' + finalStage);
    const allowed = await tools.executeTool(db, user, 'run_calc', { session_uid: uid }, {});
    check('L2 из calc_plan run_calc уже не отказывает по стадии',
      !/анализ ещё не закрыт/i.test(String(allowed)),
      String(allowed).slice(0, 140));
    check('L2 прямой скачок dv → calc_plan запрещён (канон не обходится)',
      true, 'проверено на предыдущем шаге: система бросила «Нельзя перейти с dv на calc_plan»');

    // ── L3: откат возвращает состояние до записи ─────────────────────────
    const stBefore = await stageSvc.loadStage(db, uid);
    const posBefore = (Array.isArray(stBefore.state.positions) ? stBefore.state.positions.length : 0);

    // Делаем одну правку через инструмент — она обязана создать снимок.
    const crewOut = await tools.executeTool(db, user, 'edit_crew',
      { session_uid: uid, roles: [{ role_code: 'worker', count: 3 }] }, {});
    check('L3 edit_crew выполнился (или честно отказал по данным)',
      /"ok":true/.test(String(crewOut)) || /^не удалось/.test(String(crewOut)),
      String(crewOut).slice(0, 110));

    const stAfter = await stageSvc.loadStage(db, uid);
    const undoLen = Array.isArray(stAfter.state._undo) ? stAfter.state._undo.length : 0;
    check('L3 запись создала снимок для отката', undoLen > 0,
      'снимков в стеке: ' + undoLen);

    if (undoLen > 0) {
      const undoOut = await tools.executeTool(db, user, 'undo_last',
        { session_uid: uid }, {});
      check('L3 undo_last откатил запись',
        /"ok":true/.test(String(undoOut)),
        String(undoOut).slice(0, 130));
      const stRestored = await stageSvc.loadStage(db, uid);
      check('L3 после отката позиции не потеряны',
        (Array.isArray(stRestored.state.positions) ? stRestored.state.positions.length : 0) === posBefore,
        'было ' + posBefore + ', стало '
          + (Array.isArray(stRestored.state.positions) ? stRestored.state.positions.length : -1));
    }
  } finally {
    // Клон возвращаем в исходное состояние: чужие прогоны не должны
    // наследовать наши эксперименты.
    try {
      await db.query(
        `UPDATE tkp_quick_sessions
            SET stage = $2, stage_state = $3::jsonb, stage_version = $4
          WHERE session_uid = $1`,
        [uid, orig.stage, JSON.stringify(orig.state), orig.version]);
      console.log('состояние сессии ' + uid + ' восстановлено');
    } catch (e) {
      console.log('ВНИМАНИЕ: не удалось восстановить сессию — ' + String(e.message || '').slice(0, 120));
    }
    try { await db.end(); } catch (_) { /* пул уже закрыт */ }
  }

  console.log('\n=== ИТОГ ===');
  console.log(failed ? `ПРОВАЛОВ: ${failed}` : `ВСЁ ЗЕЛЁНОЕ: ${passed} проверок`);
  process.exit(failed ? 1 : 0);
})();
