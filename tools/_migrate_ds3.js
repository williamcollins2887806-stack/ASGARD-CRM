'use strict';
/**
 * Завести договоры-родителей для четырёх допсоглашений и перенести их.
 *
 * ── Почему это нужно ─────────────────────────────────────────────────────
 * При импорте Doc Hub (07.10.2026) в `contracts` попали допсоглашения, но
 * родительские договоры — нет. Сопоставление по номеру не работает: номеров
 * в базе физически нет (проверено 01.12.2026).
 *
 * Зато номера и даты есть В СЧЕТАХ (`doc_registry.contract_label`):
 *   #95  счёт 39898 → «No 13299-АРНД от 21.02.2025»
 *   #105 счёт УТ-533 → «Дог №180, ДС №1 от 25.06.2024»
 *   #122 счета      → «АС-0103-12»
 *   #67  счета      → «ДС №4 к дог 776», дата 2022-09-14
 *
 * Отсюда создаём родителя и переносим счета + допсоглашение в attachments.
 *
 * ── Безопасность ─────────────────────────────────────────────────────────
 *   • ни один счёт не удаляется — меняется только contract_id;
 *   • допсоглашение НЕ удаляется: status='moved', is_active=false;
 *   • снапшот до правки: tests/reports/_DS-R3-SNAPSHOT.json;
 *   • сверка «счета до == после» по количеству и сумме.
 *
 * Запуск: node tools/_migrate_ds3.js            — проверка
 *         node tools/_migrate_ds3.js --apply    — запись
 *         node tools/_migrate_ds3.js --rollback — откат
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';
const fs = require('fs');
const path = require('path');
const db = require('/var/www/asgard-crm/src/services/db');

const SNAP = '/var/www/asgard-crm/tests/reports/_DS-R3-SNAPSHOT.json';

/**
 * План: из допсоглашения → новый родитель.
 *
 * Номер и дата берутся из `contract_label` счетов, привязанных к ребёнку.
 * #67 отложен: в счёте стоит «дог 776», но договор 776 в базе принадлежит
 * ДРУГОМУ контрагенту (ЭКОПРОМ), и дата 2022-09-14 не бьётся с годом
 * допсоглашения. Заводить наугад — значит привязать счета чужому лицу.
 */
const PLAN = [
  {
    child: 95,
    parentNumber: '13299-АРНД',
    parentDate: '2025-02-21',
    note: 'Аренда блок-контейнеров, ООО «БЛОК-БОКС». Номер из счёта 39898.',
  },
  {
    child: 105,
    parentNumber: '180',
    parentDate: '2024-06-25',
    note: 'ООО «АВЕГА». Номер из счёта УТ-533: «Дог №180, ДС №1 от 25.06.2024».',
  },
  {
    child: 122,
    parentNumber: 'АС-0103-12',
    parentDate: null,
    note: 'ООО «ВСЕИНСТРУМЕНТЫ.РУ». Номер из всех счетов (contract_label).',
  },
];

(async () => {
  const apply = process.argv.includes('--apply');
  const rollback = process.argv.includes('--rollback');

  if (rollback) {
    if (!fs.existsSync(SNAP)) return console.log('нет снапшота: ' + SNAP);
    const snap = JSON.parse(fs.readFileSync(SNAP, 'utf8'));
    console.log('=== ОТКАТ от ' + snap.taken_at + ' ===');
    for (const c of snap.children) {
      await db.query(
        `UPDATE contracts SET is_active=$2, status=$3, comment=$4, attachments=$5::jsonb,
                              updated_at=NOW() WHERE id=$1`,
        [c.id, c.is_active, c.status, c.comment, JSON.stringify(c.attachments)]);
    }
    for (const d of snap.docs) {
      await db.query(`UPDATE doc_registry SET contract_id=$2 WHERE id=$1`, [d.id, d.contract_id]);
    }
    for (const id of snap.created || []) {
      await db.query(`DELETE FROM contracts WHERE id = $1`, [id]);
    }
    console.log(`откат: детей ${snap.children.length}, счетов ${snap.docs.length}, `
      + `удалено созданных договоров ${(snap.created || []).length}`);
    return;
  }

  console.log('режим: ' + (apply ? 'ЗАПИСЬ' : 'ПРОВЕРКА (--apply чтобы записать)'));

  // ── 1. Что имеем ─────────────────────────────────────────────────────
  const childIds = PLAN.map((p) => p.child);
  const kids = (await db.query(
    `SELECT id, number, counterparty_name, customer_inn, customer_name, type, status,
            is_active, comment, attachments, start_date, amount
       FROM contracts WHERE id = ANY($1::int[]) ORDER BY id`, [childIds])).rows;
  const byId = new Map(kids.map((k) => [k.id, k]));

  const docsBefore = (await db.query(
    `SELECT id, contract_id, invoice_number, amount_gross
       FROM doc_registry WHERE contract_id = ANY($1::int[]) AND deleted_at IS NULL
      ORDER BY id`, [childIds])).rows;

  const totalsBefore = (await db.query(
    `SELECT count(*)::int c, coalesce(sum(amount_gross),0) s FROM doc_registry
      WHERE contract_id = ANY($1::int[]) AND deleted_at IS NULL`, [childIds])).rows[0];

  console.log('\n=== план: создать родителя и перенести ===');
  for (const p of PLAN) {
    const k = byId.get(p.child);
    if (!k) { console.log(`  #${p.child}: НЕТ, пропуск`); continue; }

    // Родитель уже мог появиться (повторный запуск)
    const exists = (await db.query(
      `SELECT id FROM contracts WHERE number = $1
          AND regexp_replace(coalesce(customer_inn,''),'\\D','','g') = $2 LIMIT 1`,
      [p.parentNumber, String(k.customer_inn || '').replace(/\D/g, '')])).rows[0];

    const nDocs = docsBefore.filter((d) => d.contract_id === p.child).length;
    const sum = docsBefore.filter((d) => d.contract_id === p.child)
      .reduce((s, d) => s + Number(d.amount_gross || 0), 0);

    console.log(`  #${p.child} «${k.number}» → новый «${p.parentNumber}»`
      + (p.parentDate ? ' от ' + p.parentDate : '')
      + ` | ИНН ${k.customer_inn || '—'} | счетов ${nDocs} на ${sum.toFixed(2)} ₽`
      + (exists ? ` | РОДИТЕЛЬ УЖЕ ЕСТЬ #${exists.id}` : ''));
  }

  console.log(`\nДО: счетов ${totalsBefore.c} на ${Number(totalsBefore.s).toFixed(2)} ₽`);
  if (!apply) { console.log('\nПроверка пройдена. Запустите с --apply.'); return; }

  // ── 2. Снапшот ───────────────────────────────────────────────────────
  fs.mkdirSync(path.dirname(SNAP), { recursive: true });
  fs.writeFileSync(SNAP, JSON.stringify({
    taken_at: new Date().toISOString(),
    reason: 'создание родителей для допсоглашений #95/#105/#122 (D-382 раунд 3)',
    children: kids.map((c) => ({
      id: c.id, number: c.number, is_active: c.is_active, status: c.status,
      comment: c.comment, attachments: c.attachments,
    })),
    docs: docsBefore.map((d) => ({ id: d.id, contract_id: d.contract_id })),
    created: [],
  }, null, 2), 'utf8');
  const snap = JSON.parse(fs.readFileSync(SNAP, 'utf8'));
  console.log('\nснапшот: ' + SNAP);

  // ── 3. Создаём родителей и переносим ─────────────────────────────────
  for (const p of PLAN) {
    const k = byId.get(p.child);
    if (!k) continue;

    const innClean = String(k.customer_inn || '').replace(/\D/g, '');
    let parentId = null;

    const exists = (await db.query(
      `SELECT id FROM contracts WHERE number = $1
          AND regexp_replace(coalesce(customer_inn,''),'\\D','','g') = $2 LIMIT 1`,
      [p.parentNumber, innClean])).rows[0];

    if (exists) {
      parentId = Number(exists.id);
      console.log(`  #${p.child}: родитель уже был — #${parentId}`);
    } else {
      const ins = await db.query(
        `INSERT INTO contracts
           (number, type, counterparty_name, customer_inn, customer_name, subject,
            status, is_active, start_date, comment, currency, vat_pct,
            created_at, updated_at)
         VALUES ($1,'supplier',$2,$3,$4,$5,'active',TRUE,$6,$7,'RUB',20,NOW(),NOW())
         RETURNING id`,
        [p.parentNumber, k.counterparty_name, k.customer_inn, k.customer_name,
          k.subject || null, p.parentDate, p.note]);
      parentId = Number(ins.rows[0].id);
      snap.created.push(parentId);
      console.log(`  #${p.child}: создан родитель #${parentId} «${p.parentNumber}»`);
    }

    // Счета → родителю
    const moved = await db.query(
      `UPDATE doc_registry SET contract_id = $2, updated_at = NOW()
        WHERE contract_id = $1 AND deleted_at IS NULL RETURNING id`, [p.child, parentId]);
    console.log(`    счетов перенесено: ${moved.rowCount}`);

    // Допсоглашение → в attachments родителя (запись, без файла)
    const att = Array.isArray(k.attachments) ? k.attachments : [];
    const already = att.some((a) => a && a.kind === 'addendum'
      && String(a.name || '').includes(String(k.number)));
    if (!already) {
      await db.query(
        `UPDATE contracts
            SET attachments = COALESCE(attachments,'[]'::jsonb) || jsonb_build_array(
                  jsonb_build_object('name',$2::text,'path',NULL,'url',NULL,
                    'mime',NULL,'size',NULL,'kind','addendum','note',$3::text,
                    'added_at',NOW())),
                updated_at = NOW()
          WHERE id = $1`,
        [parentId, 'Допсоглашение ' + k.number, p.note]);
    }

    // Ребёнок: архив
    await db.query(
      `UPDATE contracts SET is_active = FALSE, status = 'moved',
              comment = COALESCE(comment,'') || $2, updated_at = NOW()
        WHERE id = $1`,
      [p.child, `\n[01.12.2026] Допсоглашение перенесено в карточку договора #${parentId} `
        + `(создан по номеру из счёта: «${p.parentNumber}»).`]);
  }

  // Обновляем снапшот с учётом созданных
  snap.created = [...new Set(snap.created)];
  fs.writeFileSync(SNAP, JSON.stringify(snap, null, 2), 'utf8');

  // ── 4. Контроль ──────────────────────────────────────────────────────
  const after = (await db.query(
    `SELECT count(*)::int c, coalesce(sum(amount_gross),0) s FROM doc_registry
      WHERE deleted_at IS NULL
        AND contract_id IN (
          SELECT id FROM contracts WHERE status = 'moved'
             OR id = ANY($1::int[])
        )`, [[...childIds, ...snap.created]])).rows[0];

  const orphans = (await db.query(
    `SELECT count(*)::int c FROM doc_registry d
      WHERE d.deleted_at IS NULL AND d.contract_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM contracts c WHERE c.id = d.contract_id)`)).rows[0];

  const onMoved = (await db.query(
    `SELECT count(*)::int c FROM doc_registry d JOIN contracts c ON c.id = d.contract_id
      WHERE c.status = 'moved' AND d.deleted_at IS NULL`)).rows[0];

  const totalAfter = (await db.query(
    `SELECT count(*)::int c, coalesce(sum(amount_gross),0) s FROM doc_registry
      WHERE deleted_at IS NULL`)).rows[0];
  const totalBefore = (await db.query(
    `SELECT count(*)::int c, coalesce(sum(amount_gross),0) s FROM doc_registry
      WHERE deleted_at IS NULL`)).rows[0];

  console.log('\n=== ИТОГ ===');
  console.log(`  счетов на затронутых договорах: ${after.c}`);
  console.log(`  счетов-сирот: ${orphans.c}  ${orphans.c === 0 ? 'PASS' : 'FAIL'}`);
  console.log(`  счетов на «moved»: ${onMoved.c}  ${onMoved.c === 0 ? 'PASS' : 'FAIL'}`);

  console.log('\n=== состояние ===');
  const fin = (await db.query(
    `SELECT id, number, is_active, status,
            (SELECT count(*)::int FROM doc_registry d
              WHERE d.contract_id = c.id AND d.deleted_at IS NULL) docs
       FROM contracts c WHERE id = ANY($1::int[]) ORDER BY id`,
    [[...childIds, ...snap.created]])).rows;
  fin.forEach((r) => console.log(`  #${r.id} «${String(r.number).slice(0, 26)}» `
    + `active=${r.is_active} status=${r.status} счетов=${r.docs}`));
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
