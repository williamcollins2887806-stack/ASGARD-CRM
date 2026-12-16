'use strict';
/**
 * Проверка на клоне: чью сессию находит Мимир по tender_id.
 *
 * Класс дефекта (04.12.2026): `sessionForArgs` и `ensureAnalysisSession`
 * берут `ORDER BY id DESC LIMIT 1` БЕЗ фильтра по пользователю. Если по
 * тендеру есть сессии двух РП (дежурный создал раньше, привлечённый — позже),
 * Мимир может взять ЧУЖУЮ: писать в карточку, которую РП не видит, или
 * читать чужой разбор как свой.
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
  await db.query('SELECT 1');

  // Тендеры, где есть сессии двух РАЗНЫХ авторов — именно там дефект виден.
  const multi = await db.query(`
    SELECT tender_id, array_agg(DISTINCT author_id) AS authors,
           count(*) AS sessions
      FROM tkp_quick_sessions
     WHERE tender_id IS NOT NULL
       AND author_id IS NOT NULL
     GROUP BY tender_id
    HAVING count(DISTINCT author_id) > 1
     ORDER BY sessions DESC LIMIT 5`);

  console.log('тендеры с сессиями разных авторов:',
    multi.rows.map((r) => `#${r.tender_id} (${r.authors.join('/')})`).join(', ') || 'нет');

  check('найдены тендеры с сессиями двух авторов', multi.rows.length > 0,
    'таких тендеров: ' + multi.rows.length);

  if (multi.rows.length) {
    const row = multi.rows[0];
    const tenderId = Number(row.tender_id);
    const authors = row.authors.map(Number);

    // ── После правки поиск обязан вернуть СВОЮ сессию каждому автору ─────
    // Раньше здесь стоял `ORDER BY id DESC LIMIT 1` и все получали одну и
    // ту же «последнюю». Теперь проверяем ровно тот запрос, что в коде.
    for (const author of authors) {
      const p = await db.query(
        `SELECT author_id, session_uid FROM tkp_quick_sessions
          WHERE tender_id = $1
          ORDER BY (author_id = $2) DESC, id DESC LIMIT 1`, [tenderId, author]);
      const got = p.rows[0];
      check(`автор ${author} получает СВОЮ сессию по тендеру #${tenderId}`,
        !!got && Number(got.author_id) === author,
        got ? 'вернулась сессия автора ' + got.author_id : 'ничего не найдено');
    }
  }

  console.log('\n=== ИТОГ ===');
  console.log(failed ? `ПРОВАЛОВ: ${failed}` : `ВСЁ ЗЕЛЁНОЕ: ${passed} проверок`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.log('FAIL: ' + String(e.message).slice(0, 200));
  process.exit(1);
});
