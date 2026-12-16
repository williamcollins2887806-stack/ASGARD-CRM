'use strict';
/**
 * Живой прогон save_to_card на КЛОНЕ прод-базы (asgard_crm_test).
 *
 * Статическая проверка кода доказывает только наличие вызовов. Здесь
 * проверяем ФАКТ: карточка появляется в БД, число пунктов растёт,
 * «11 4.1.4» в карточку не попадает.
 *
 * Запуск на сервере в каталоге приложения, БД — клон.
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
  let db;
  try {
    // Файл лежит в tests/live/ → до src два уровня вверх.
    db = require(path.join(__dirname, '..', '..', 'src', 'services', 'db'));
    await db.query('SELECT 1');
  } catch (e) {
    console.log('SKIP: клон БД недоступен — ' + String(e.message).slice(0, 120));
    process.exit(0);
  }

  // Берём тендер, у которого есть сессия разбора с позициями.
  const sess = await db.query(
    `SELECT s.session_uid, s.tender_id, s.stage,
            jsonb_array_length(s.stage_state->'positions') AS pos
       FROM tkp_quick_sessions s
      WHERE s.tender_id IS NOT NULL
        AND jsonb_array_length(COALESCE(s.stage_state->'positions','[]'::jsonb)) > 0
      ORDER BY s.id DESC LIMIT 1`);

  if (!sess.rows[0]) {
    console.log('SKIP: нет сессии с позициями для проверки');
    process.exit(0);
  }
  const { session_uid: uid, tender_id: tenderId, pos } = sess.rows[0];
  console.log(`сессия ${uid}, тендер ${tenderId}, позиций ${pos}`);

  // Чистим карточку, чтобы увидеть именно запись инструментом.
  await db.query('DELETE FROM tender_analysis_checklists WHERE tender_id = $1', [tenderId]);

  const tools = require(path.join(__dirname, '..', '..', 'src', 'services', 'mimir-agent-tools'));
  const user = { id: 1, role: 'ADMIN' };
  const raw = await tools.executeTool(db, user, 'save_to_card', {
    session_uid: uid, kind: 'analysis'
  });

  let j = null;
  try { j = JSON.parse(String(raw)); } catch (_) { j = null; }

  const card = await db.query(
    'SELECT answers FROM tender_analysis_checklists WHERE tender_id = $1', [tenderId]);
  const answers = (card.rows[0] && card.rows[0].answers) || {};
  const keys = Object.keys(answers);

  check('карточка создана в БД', !!card.rows[0], keys.length + ' пунктов');
  check('ответ инструмента — JSON с saved:true', !!(j && j.saved === true),
    j ? 'saved=' + j.saved : 'не JSON');
  check('число пунктов в ответе совпадает с БД',
    !!(j && Number(j.answers_in_card) === keys.length),
    j ? `ответ=${j.answers_in_card}, в БД=${keys.length}` : '-');

  // Главное: мусорной суммы быть не должно.
  const q5 = answers.q5 && answers.q5.value;
  const badMoney = q5 && /\d+\s+\d+\.\d+\.\d+/.test(String(q5));
  check('в q5 нет номера пункта вместо суммы', !badMoney, q5 ? String(q5).slice(0, 60) : 'нет');

  // И честность: если карточка пуста, ответ не должен рапортовать успех.
  if (!keys.length) {
    check('пустая карточка не выдана за успех', !(j && j.saved === true), 'ответ=' + String(raw).slice(0, 80));
  }

  console.log('\n=== ИТОГ ===');
  console.log(failed ? `ПРОВАЛОВ: ${failed}` : `ВСЁ ЗЕЛЁНОЕ: ${passed} проверок`);
  await db.pool ? db.pool.end() : null;
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.log('FAIL исключение: ' + String(e.message).slice(0, 200));
  process.exit(1);
});
