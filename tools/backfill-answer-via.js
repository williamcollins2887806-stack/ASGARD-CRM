'use strict';
/**
 * БЭКФИЛЛ answer_via для старых звонков (19.11.2026).
 *
 * Задача: у звонков до деплоя V490 поле пустое, метки «браузер/телефон»
 * в журнале нет. Заполняем там, где тип ответа определяется ОДНОЗНАЧНО.
 *
 * Правила (от надёжного к осторожному):
 *  1. У звонка есть плечи и среди них ровно ОДИН тип, совпавший с answered_by
 *     → берём его (мы точно знаем, чем ответил этот сотрудник).
 *  2. Плечо единственное (неважно, совпало ли с answered_by)
 *     → его тип (других вариантов не было).
 *  3. Оба типа совпали (сотрудник ответил и с телефона, и из браузера —
 *     например, переводили) → НЕ угадываем, оставляем NULL.
 *  4. Плеч нет вовсе (старые Mango-звонки) → NULL: достоверных данных нет.
 *
 * Звонки без ответа (duration_seconds = 0) не трогаем вообще.
 *
 * Запуск:
 *   node tools/backfill-answer-via.js          # dry-run
 *   node tools/backfill-answer-via.js --apply
 */

const db = require('../src/services/db');

function arg(name) {
  return process.argv.includes('--' + name);
}

async function main() {
  const apply = arg('apply');

  // Собираем кандидатов: принятые звонки без answer_via, с плечами.
  const r = await db.query(`
    WITH legs AS (
      SELECT ch.id AS call_id,
             COUNT(l.id)::int AS n_legs,
             BOOL_OR(l.target_type = 'webrtc') AS any_web,
             BOOL_OR(l.target_type = 'mobile') AS any_mob,
             BOOL_OR(l.user_id = ch.answered_by AND l.target_type = 'webrtc') AS match_web,
             BOOL_OR(l.user_id = ch.answered_by AND l.target_type = 'mobile') AS match_mob
        FROM call_history ch
        JOIN pbx_call_legs l
          ON (l.call_id = ch.call_id
              OR l.call_id = ch.pbx_uid
              OR l.call_id = 'pbx_' || ch.pbx_uid)
       WHERE ch.answer_via IS NULL
         AND ch.duration_seconds > 0
       GROUP BY ch.id, ch.answered_by
    )
    SELECT call_id, n_legs, any_web, any_mob, match_web, match_mob
      FROM legs
     ORDER BY call_id
  `);

  const plan = [];
  const stats = { web: 0, mobile: 0, ambiguous: 0, noMatch: 0 };

  for (const row of r.rows) {
    let via = null;
    let reason = '';

    if (row.match_web && !row.match_mob) {
      via = 'webrtc'; reason = 'совпало webrtc-плечо answered_by';
    } else if (row.match_mob && !row.match_web) {
      via = 'mobile'; reason = 'совпало mobile-плечо answered_by';
    } else if (row.match_web && row.match_mob) {
      stats.ambiguous += 1; reason = 'оба типа совпали — не угадываем';
    } else if (row.n_legs === 1) {
      // Единственное плечо: тип известен, даже если user_id не совпал.
      via = row.any_web ? 'webrtc' : 'mobile';
      reason = 'единственное плечо';
    } else if (row.any_web && !row.any_mob) {
      via = 'webrtc'; reason = 'все плечи webrtc';
    } else if (row.any_mob && !row.any_web) {
      via = 'mobile'; reason = 'все плечи mobile';
    } else {
      stats.noMatch += 1; reason = 'определить нельзя';
    }

    if (!via) {
      plan.push({ callId: row.call_id, via: null, reason });
      continue;
    }
    if (via === 'webrtc') stats.web += 1; else stats.mobile += 1;
    plan.push({ callId: row.call_id, via, reason });
  }

  const filled = plan.filter((p) => p.via);

  console.log(`Режим: ${apply ? 'APPLY' : 'DRY-RUN'}`);
  console.log(`Кандидатов с плечами: ${r.rows.length}`);
  console.log(`  → браузер (webrtc): ${stats.web}`);
  console.log(`  → телефон (mobile): ${stats.mobile}`);
  console.log(`  → неоднозначно (оба типа): ${stats.ambiguous}`);
  console.log(`  → не определить: ${stats.noMatch}`);
  console.log('');
  console.log('=== план (первые 15) ===');
  for (const p of plan.slice(0, 15)) {
    console.log(`  #${p.callId}: ${p.via || '—'} (${p.reason})`);
  }

  if (!apply) {
    console.log('');
    console.log('DRY-RUN: ничего не записано. Запусти с --apply.');
    await db.pool.end();
    return;
  }

  let updated = 0;
  for (const p of filled) {
    const res = await db.query(
      `UPDATE call_history
          SET answer_via = $2, updated_at = NOW()
        WHERE id = $1 AND answer_via IS NULL`,
      [p.callId, p.via]
    );
    updated += res.rowCount;
  }
  console.log('');
  console.log(`ЗАПИСАНО: ${updated} звонков`);

  const check = await db.query(`
    SELECT answer_via, COUNT(*)::int AS n
      FROM call_history
     WHERE answer_via IS NOT NULL
     GROUP BY answer_via ORDER BY n DESC
  `);
  console.log('=== итог по базе ===');
  for (const row of check.rows) console.log(`  ${row.answer_via}: ${row.n}`);

  await db.pool.end();
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
