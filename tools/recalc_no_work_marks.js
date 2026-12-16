'use strict';
/**
 * 06.12.2026: пересчёт incomplete_reasons у карточек реестра.
 *
 * Заказчик: «она просит работу даже для офисных расходов». Причины были
 * накоплены старым кодом:
 *   • no_work / no_work_for_expense у офиса, склада и «прочего» (объект им
 *     не нужен по определению);
 *   • no_work_for_expense у карточек, где объект УЖЕ есть (метку забыли снять).
 *
 * Скрипт пересчитывает метки ТОЛЬКО из числа тех, что ставит наш код
 * (no_work, no_work_for_expense). Чужие метки (no_contract, ошибки разбора,
 * ручные пометки) не трогаем — иначе можно снять настоящую проблему.
 *
 * Запуск на сервере: node /tmp/recalc.js [--apply]
 * Без --apply только показывает, что изменится.
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');

const APPLY = process.argv.includes('--apply');
const OWNED = new Set(['no_work', 'no_work_for_expense']);

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  const { rows } = await db.query(`
    SELECT d.id, d.dir, d.spend_kind, d.work_id,
           COALESCE(d.purpose_asgard,false) AS pa,
           COALESCE(d.purpose_consumables,false) AS pc,
           COALESCE(d.incomplete_reasons,'{}'::text[]) AS reasons
      FROM doc_registry d
     WHERE d.deleted_at IS NULL
       AND d.incomplete_reasons && ARRAY['no_work','no_work_for_expense']::text[]`);

  console.log(`карточек с меткой «нет объекта»: ${rows.length}`);

  let changed = 0;
  const report = [];

  for (const r of rows) {
    // Правило — ровно то, что в calcIncomplete (doc-registry.js) и
    // computeInvoiceReasons (payment-mail.js): объект нужен только работам.
    const sk = String(r.spend_kind || 'work');
    const needsWork = r.dir === 'in' && sk === 'work' && !r.work_id && !r.pa && !r.pc;

    const next = r.reasons.filter((x) => !OWNED.has(x));
    if (needsWork) next.push('no_work');

    const before = [...r.reasons].sort().join(',');
    const after = [...new Set(next)].sort().join(',');
    if (before === after) continue;

    changed += 1;
    report.push({ id: r.id, sk, work_id: r.work_id, before: r.reasons.join('+') || '—', after: [...new Set(next)].join('+') || '—' });

    if (APPLY) {
      const uniq = [...new Set(next)];
      await db.query(
        `UPDATE doc_registry SET incomplete_reasons=$2::text[], is_incomplete=$3, updated_at=NOW() WHERE id=$1`,
        [r.id, uniq, uniq.length > 0]);
    }
  }

  console.log(`изменится карточек: ${changed}`);
  console.log('');
  console.log('id      вид       объект  было → станет');
  for (const x of report.slice(0, 60)) {
    console.log(`${String(x.id).padEnd(7)} ${String(x.sk).padEnd(9)} ${String(x.work_id || '—').padEnd(7)} ${x.before} → ${x.after}`);
  }
  if (report.length > 60) console.log(`...и ещё ${report.length - 60}`);

  if (!APPLY) console.log('\n(dry-run: ничего не записано, добавьте --apply)');
  else console.log('\nзаписано.');

  // Сколько останется «нет объекта» после пересчёта
  const left = await db.query(`
    SELECT count(*)::int n FROM doc_registry
     WHERE deleted_at IS NULL AND incomplete_reasons && ARRAY['no_work','no_work_for_expense']::text[]`);
  console.log(`останется карточек с «нет объекта»: ${left.rows[0].n}`);

  await db.end();
})().catch((e) => { console.log('ERR', e.stack); process.exit(1); });
