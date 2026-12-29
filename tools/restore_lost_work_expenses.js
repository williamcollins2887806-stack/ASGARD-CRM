'use strict';
/**
 * 06.12.2026: восстановление ПОТЕРЯННЫХ расходов по работам.
 *
 * Аудит показал (цифры из реальных запросов):
 *   • 61 документ с work_id (38,02 млн ₽) не имеет записи в work_expenses
 *     ни по source_key, ни по source_id, ни через work_expense_id;
 *   • ещё 59 документов связаны legacy-ключом source_id (невидимы отчётам,
 *     которые ищут source_key='doc_registry:<id>');
 *   • 62 расхода имеют ключ `invoice:<id>` вместо канонического.
 *
 * Что делает скрипт:
 *   1) НОРМАЛИЗАЦИЯ КЛЮЧЕЙ: `invoice:<id>` → `doc_registry:<id>` там, где
 *      документ жив. Это делает связь видимой для всех отчётов.
 *   2) ВОССТАНОВЛЕНИЕ: для документов без связи создаёт расход на основе
 *      карточки (сумма, дата, контрагент, номер) с ключом `doc_registry:<id>`.
 *      Категория берётся из spend_kind, как в ensureExpenseForDoc.
 *   3) ПЕРЕСЧЁТ works.cost_fact по фактическим суммам work_expenses.
 *
 * БЕЗОПАСНОСТЬ: пропускаем нулевые суммы и исходящие (dir<>'in'), а также
 * документы с уже существующим расходом. Двойного учёта не будет: ключ
 * уникален (idx_work_expenses_source_key).
 *
 * Запуск: node /tmp/restore.js [--apply]
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');
const APPLY = process.argv.includes('--apply');

const money = (n) => Number(n || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2 });

/** Категория расхода по виду расхода карточки — как в ensureExpenseForDoc.
 *
 * ВАЖНО: CHECK `chk_work_expenses_category` разрешает только
 * cash/subcontract/per_diem/fot/materials/tickets/accommodation/transfer/other.
 * Категории «office» НЕТ — попытка вставить её падала, и 4 офисных счёта
 * оставались без расхода. Офисные и складские расходы идут как 'other'
 * (в отличие от проектных материалов). */
function categoryOf(spendKind) {
  const k = String(spendKind || '');
  if (k === 'office') return 'other';
  if (k === 'warehouse') return 'materials';
  return 'materials';
}

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  /* ── ШАГ 1: нормализация ключей invoice:<id> → doc_registry:<id> ───────── */
  const { rows: toNorm } = await db.query(`
    SELECT we.id, we.source_key, d.id AS doc_id
      FROM work_expenses we
      JOIN doc_registry d ON d.id = NULLIF(split_part(we.source_key, ':', 2), '')::int
     WHERE we.source_table = 'doc_registry'
       AND we.source_key LIKE 'invoice:%'
       AND d.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM work_expenses w2
                        WHERE w2.source_table='doc_registry'
                          AND w2.source_key = 'doc_registry:'||d.id)`);
  console.log(`ШАГ 1. Ключей invoice:<id> к нормализации: ${toNorm.length}`);
  if (APPLY) {
    let n = 0;
    for (const r of toNorm) {
      await db.query(`UPDATE work_expenses SET source_key=$2, updated_at=NOW() WHERE id=$1`,
        [r.id, `doc_registry:${r.doc_id}`]);
      n += 1;
    }
    console.log(`  нормализовано: ${n}`);
  }

  /* ── ШАГ 2: восстановление потерянных связей ───────────────────────────── */
  const { rows: lost } = await db.query(`
    SELECT d.id, d.work_id, d.counterparty_name, d.amount_gross, d.amount_net, d.vat_amount,
           d.spend_kind, d.invoice_number, d.invoice_date, d.created_at, d.dir,
           d.payment_invoice_id, d.doc_owner_id, d.created_by
      FROM doc_registry d
     WHERE d.work_id IS NOT NULL AND d.deleted_at IS NULL
       AND d.amount_gross > 0
       AND COALESCE(d.dir,'') = 'in'
       AND NOT EXISTS (SELECT 1 FROM work_expenses we
                        WHERE we.source_table='doc_registry'
                          AND (we.source_key = 'doc_registry:'||d.id
                               OR we.source_key = 'invoice:'||d.id
                               OR we.source_id = d.id))
       AND d.work_expense_id IS NULL
     ORDER BY d.amount_gross DESC`);

  const total = lost.reduce((s, x) => s + Number(x.amount_gross || 0), 0);
  console.log(`\nШАГ 2. Документов без расхода: ${lost.length} на ${money(total)} ₽`);
  const byWork = {};
  for (const x of lost) byWork[x.work_id] = (byWork[x.work_id] || 0) + Number(x.amount_gross || 0);
  console.log('  по объектам:', Object.entries(byWork).map(([w, s]) => `w${w}: ${money(s)}`).join(', '));

  if (APPLY) {
    let made = 0;
    let skipped = 0;
    for (const d of lost) {
      // Защита: не создаём расход, если по этой же работе+сумме+номеру уже есть
      // запись без ключа (импорт старых данных) — иначе задвоим.
      const invNo = String(d.invoice_number || '').trim();
      if (invNo) {
        const maybe = await db.query(`
          SELECT id FROM work_expenses
           WHERE work_id=$1 AND ABS(amount-$2::numeric) < 0.01
             AND lower(trim(coalesce(doc_number,''))) = lower($3)
             AND COALESCE(status,'') <> 'rejected'
           LIMIT 1`, [d.work_id, Number(d.amount_gross), invNo]);
        if (maybe.rows[0]) {
          // Уже есть — просто связываем, новый не создаём.
          await db.query('UPDATE doc_registry SET work_expense_id=$2, updated_at=NOW() WHERE id=$1',
            [d.id, maybe.rows[0].id]);
          skipped += 1;
          continue;
        }
      }
      const cat = categoryOf(d.spend_kind);
      /* ВАЖНО: pg возвращает DATE как объект Date, а не строку. Раньше
         `String(d.invoice_date).slice(0,10)` давал «Mon Nov 30» — Postgres
         такое не парсит, и вставка падала на КАЖДОМ документе (создано 0).
         Форматируем в YYYY-MM-DD по локальным компонентам, без toISOString():
         он сдвигает день при ненулевом поясе. */
      const ymd = (v, fallback) => {
        if (!v) return fallback;
        const dt = v instanceof Date ? v : new Date(v);
        if (Number.isNaN(dt.getTime())) return fallback;
        const y = dt.getFullYear();
        const m = String(dt.getMonth() + 1).padStart(2, '0');
        const dd = String(dt.getDate()).padStart(2, '0');
        return `${y}-${m}-${dd}`;
      };
      const dt = ymd(d.invoice_date, ymd(d.created_at, new Date().toISOString().slice(0, 10)));
      /* subcategory: CHECK разрешает 'other' только для cash/subcontract/
         materials/tickets/accommodation/transfer. У категории 'other' подкатегорий
         НЕТ — передаём NULL, иначе падает chk_work_expenses_subcategory. */
      const subcat = (cat === 'materials') ? 'other' : null;
      const ins = await db.query(`
        INSERT INTO work_expenses
          (work_id, category, subcategory, amount, date, description, document_number,
           counterparty, supplier, status, source_table, source_key, source_id, created_by, payment_method,
           vat_rate, vat_amount, amount_ex_vat, vat_basis)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'approved','doc_registry',$10,$11,$12,'bank',$13,$14,$15,$16)
        ON CONFLICT (source_table, source_key) WHERE source_table IS NOT NULL AND source_key IS NOT NULL
        DO NOTHING
        RETURNING id`,
        [d.work_id, cat, subcat, Number(d.amount_gross), dt,
          `Восстановлено из реестра #${d.id}: ${d.counterparty_name || ''}`.trim(),
          d.invoice_number || null, d.counterparty_name || null, d.counterparty_name || null,
          `doc_registry:${d.id}`, d.id, d.doc_owner_id || d.created_by || null,
          // D-597 (28.12.2026): не терять НДС при восстановлении — раньше вставляли
          // только amount, и у 54 восстановленных строк НДС (4,7 млн ₽) пропал из вычета.
          d.has_vat && Number(d.vat_amount) > 0
            ? (Number(d.vat_rate) > 1 ? Number(d.vat_rate) : Number(d.vat_rate) * 100)
            : null,
          d.has_vat && Number(d.vat_amount) > 0 ? Number(d.vat_amount) : null,
          d.has_vat && Number(d.vat_amount) > 0
            ? Math.round((Number(d.amount_gross) - Number(d.vat_amount)) * 100) / 100
            : null,
          d.has_vat && Number(d.vat_amount) > 0 ? 'gross' : null]
      ).catch((e) => { console.log(`  ОШИБКА #${d.id}: ${e.message}`); return { rows: [] }; });
      if (ins.rows[0]) {
        await db.query('UPDATE doc_registry SET work_expense_id=$2, updated_at=NOW() WHERE id=$1',
          [d.id, ins.rows[0].id]);
        made += 1;
      }
    }
    console.log(`  создано расходов: ${made}, связано с существующими: ${skipped}`);
  }

  /* ── ШАГ 3: пересчёт cost_fact ─────────────────────────────────────────── */
  const { rows: bad } = await db.query(`
    WITH agg AS (SELECT work_id, SUM(amount) AS s FROM work_expenses WHERE work_id IS NOT NULL GROUP BY 1)
    SELECT agg.work_id, ROUND(agg.s::numeric,2) AS sum_we, ROUND(COALESCE(w.cost_fact,0)::numeric,2) AS fact
      FROM agg JOIN works w ON w.id = agg.work_id
     WHERE ABS(COALESCE(w.cost_fact,0) - agg.s) > 0.02
     ORDER BY ABS(COALESCE(w.cost_fact,0) - agg.s) DESC`);
  const delta = bad.reduce((s, x) => s + (Number(x.fact) - Number(x.sum_we)), 0);
  console.log(`\nШАГ 3. Работ с неверным cost_fact: ${bad.length}, суммарная дельта ${money(delta)} ₽`);

  if (APPLY && bad.length) {
    for (const w of bad) {
      await db.query('UPDATE works SET cost_fact=$2 WHERE id=$1', [w.work_id, w.sum_we]);
    }
    console.log(`  пересчитано работ: ${bad.length}`);
  }

  if (!APPLY) console.log('\n(dry-run: добавьте --apply)');
  await db.end();
})().catch(e => { console.log('ERR', e.stack); process.exit(1); });
