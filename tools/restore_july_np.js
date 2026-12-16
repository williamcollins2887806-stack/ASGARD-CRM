'use strict';
/**
 * Восстановление июля: «нп» → «оф» там, где СКУД в этот день никого не видел.
 *
 * Логика: день без единого валидного прохода = день без покрытия СКУД.
 * Статус «нп» там поставлен ошибочно (детектор не различал «не пришёл» и
 * «данных нет»), поэтому возвращаем «оф» — исходный статус до снятия.
 *
 * Запуск:
 *   node tools/restore_july_np.js            — сухой прогон (по умолчанию)
 *   node tools/restore_july_np.js --apply    — записать изменения
 */
'use strict';

const { Pool } = require('pg');

const APPLY = process.argv.includes('--apply');
const FROM = '2026-07-01';
const TO = '2026-07-31';

(async () => {
  const pool = new Pool({ connectionString: 'postgresql://asgard:123456789@127.0.0.1/asgard_crm' });
  const db = { query: (s, a) => pool.query(s, a), pool };

  try {
    // 1. Дни, где СКУД реально кого-то видел.
    const { rows: coveredRows } = await db.query(
      `SELECT DISTINCT sp.date::text AS date
         FROM skud_punches sp
         JOIN skud_imports si ON si.id = sp.import_id AND si.deleted_at IS NULL
        WHERE sp.date >= $1::date AND sp.date <= $2::date
          AND lower(sp.event) = 'доступ разрешен'`,
      [FROM, TO]
    );
    const covered = new Set(coveredRows.map((r) => String(r.date).slice(0, 10)));
    console.log(`Дней с покрытием СКУД в июле: ${covered.size}`);
    console.log(`  ${[...covered].sort().join(', ')}`);

    // 2. «нп» за июль.
    const { rows: npRows } = await db.query(
      `SELECT sp.id, sp.staff_id, sp.date::text AS date, s.name
         FROM staff_plan sp
         JOIN staff s ON s.id = sp.staff_id
        WHERE sp.date >= $1::date AND sp.date <= $2::date
          AND lower(regexp_replace(btrim(sp.status_code), '[\u200B-\u200D\u2060\uFEFF\u00AD\u180E]', '', 'g')) = 'нп'
        ORDER BY sp.date, s.name`,
      [FROM, TO]
    );
    console.log(`\nВсего «нп» за июль: ${npRows.length}`);

    const restore = npRows.filter((r) => !covered.has(String(r.date).slice(0, 10)));
    const keep = npRows.filter((r) => covered.has(String(r.date).slice(0, 10)));

    console.log(`Восстановить (день без покрытия): ${restore.length}`);
    console.log(`Оставить «нп» (день покрыт, человека не было): ${keep.length}`);

    if (keep.length) {
      console.log('\nОставляем «нп» (был отчёт, прохода нет):');
      keep.slice(0, 15).forEach((r) => console.log(`  ${r.date}  ${r.name}`));
      if (keep.length > 15) console.log(`  ... ещё ${keep.length - 15}`);
    }

    const byDate = {};
    restore.forEach((r) => { byDate[r.date] = (byDate[r.date] || 0) + 1; });
    console.log('\nВосстановление по дням:');
    Object.entries(byDate).sort().forEach(([d, n]) => console.log(`  ${d}  ${n}`));

    if (!APPLY) {
      console.log('\nСУХОЙ ПРОГОН. Для записи: node tools/restore_july_np.js --apply');
      return;
    }

    // 3. Запись.
    await db.query('BEGIN');
    let changed = 0;
    for (const r of restore) {
      const res = await db.query(
        `UPDATE staff_plan SET status_code = 'оф', updated_at = NOW()
          WHERE id = $1 AND lower(btrim(status_code)) = 'нп'`,
        [r.id]
      );
      changed += res.rowCount || 0;
    }
    // Флаги, порождённые ошибочным снятием, закрываем: человек не должен
    // отвечать на вопрос «где ты был» за день, где данных не было.
    const flagRes = await db.query(
      `UPDATE office_presence_flags
          SET resolved_at = NOW(),
              resolved_status = 'оф',
              resolved_comment = COALESCE(resolved_comment, 'авто: восстановлено 17.11.2026 — день без покрытия СКУД')
        WHERE date >= $1::date AND date <= $2::date
          AND reason = 'skud_no_punch' AND resolved_at IS NULL
          AND NOT (date::text = ANY($3::text[]))`,
      [FROM, TO, [...covered]]
    );
    await db.query('COMMIT');

    console.log(`\nЗаписано: ${changed} статусов «нп» → «оф»`);
    console.log(`Закрыто флагов: ${flagRes.rowCount || 0}`);

    // 4. Контроль.
    const { rows: after } = await db.query(
      `SELECT lower(btrim(status_code)) AS code, COUNT(*)::int AS n
         FROM staff_plan WHERE date >= $1::date AND date <= $2::date
        GROUP BY 1 ORDER BY 2 DESC`,
      [FROM, TO]
    );
    console.log('\nИюль после восстановления:');
    after.forEach((r) => console.log(`  ${r.code}: ${r.n}`));
  } finally {
    await pool.end();
  }
})().catch((e) => { console.error(e); process.exit(1); });
