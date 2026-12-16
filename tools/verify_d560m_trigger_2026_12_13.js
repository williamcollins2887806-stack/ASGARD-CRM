/* D-560m: проверка триггера V561 на уровне БД (обход всех JS-путей).
   Задача — доказать, что документ, на который ссылается счёт с деньгами,
   нельзя удалить НИКАКИМ путём, а документ неоплаченного счёта — можно. */
'use strict';
const { Pool } = require('pg');
const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_clone' });
const q = (s, p) => pool.query(s, p);

let pass = 0; let fail = 0;
const check = (name, ok, evidence) => {
  if (ok) pass++; else fail++;
  console.log((ok ? 'PASS  | ' : 'FAIL  | ') + name + ' | ' + evidence);
};

(async () => {
  const stamp = Date.now();
  const created = [];
  try {
    const mkDoc = async (title) => {
      const r = await q(
        `INSERT INTO documents (filename, original_name, type, uploaded_by)
         VALUES ($1, $1, 'payment_order', (SELECT id FROM users ORDER BY id LIMIT 1)) RETURNING id`,
        ['trigger-' + stamp + '-' + title]);
      created.push(r.rows[0].id);
      return r.rows[0].id;
    };
    const mkPay = async (docId, extra = {}) => {
      const r = await q(
        `INSERT INTO payment_invoices
           (status, payment_status, supplier_name, amount, requires_payment, created_by, submitted_at, payment_doc_id, pp_number)
         VALUES ($1, $2, $3, 1000, true, (SELECT id FROM users ORDER BY id LIMIT 1), NOW(), $4, $5)
         RETURNING id`,
        [extra.status || 'pending_payment', extra.payment_status || 'pending_payment',
          'ТРИГГЕР-' + stamp, docId, extra.pp_number || null]);
      created.push('pay:' + r.rows[0].id);
      return r.rows[0].id;
    };

    // 1. Документ, НЕ привязанный к счёту, удаляется (норма не заблокирована).
    //    D-560p: счёт с заполненным `payment_doc_id` уже имеет след денег,
    //    поэтому «без движения денег» здесь — это отсутствие привязки.
    {
      const doc = await mkDoc('free');
      await mkPay(null, { payment_status: 'pending_payment' });
      let err = null;
      try { await q('DELETE FROM documents WHERE id=$1', [doc]); } catch (e) { err = e; }
      check('R1 документ, не привязанный к счёту, удаляется',
        !err, err ? 'ошибка: ' + err.message.slice(0, 120) : 'DELETE прошёл');
      if (!err) created.splice(created.indexOf(doc), 1);
    }

    // 1b. D-560p: привязка payment_doc_id сама по себе — след денег → запрет.
    {
      const doc = await mkDoc('doconly');
      await mkPay(doc, { payment_status: 'pending_payment' });
      let err = null;
      try { await q('DELETE FROM documents WHERE id=$1', [doc]); } catch (e) { err = e; }
      check('R1b документ, привязанный к счёту как платёжный, удалить нельзя',
        !!err, err ? err.code + ' ' + err.message.slice(0, 100) : 'DELETE ПРОШЁЛ — дыра');
    }

    // 2. payment_status='paid' → запрет
    {
      const doc = await mkDoc('paid');
      await mkPay(doc, { status: 'paid', payment_status: 'paid' });
      let err = null;
      try { await q('DELETE FROM documents WHERE id=$1', [doc]); } catch (e) { err = e; }
      check('R2 документ оплаченного счёта удалить нельзя (триггер)',
        !!err && /счёт|оплаченн/i.test(err.message),
        err ? err.code + ' ' + err.message.slice(0, 90) : 'DELETE ПРОШЁЛ — дыра');
    }

    // 3. cash_issued без статуса paid → запрет
    {
      const doc = await mkDoc('cash');
      await mkPay(doc, { payment_status: 'cash_issued' });
      let err = null;
      try { await q('DELETE FROM documents WHERE id=$1', [doc]); } catch (e) { err = e; }
      check('R3 документ счёта с выданными наличными удалить нельзя',
        !!err, err ? err.code : 'DELETE ПРОШЁЛ — дыра');
    }

    // 4. только pp_number (без статуса оплаты) → запрет
    {
      const doc = await mkDoc('pponly');
      await mkPay(doc, { pp_number: 'ПП-TRIGGER-' + stamp });
      let err = null;
      try { await q('DELETE FROM documents WHERE id=$1', [doc]); } catch (e) { err = e; }
      check('R4 документ счёта с одним лишь № ПП удалить нельзя',
        !!err, err ? err.code : 'DELETE ПРОШЁЛ — дыра');
    }

    // 4b. только привязка документа (payment_doc_id), без статусов денег → запрет
    //     (покрыто R1b выше)
    // 5. Триггер не мешает удалить сам документ, не привязанный ни к чему
    {
      const doc = await mkDoc('orphan');
      let err = null;
      try { await q('DELETE FROM documents WHERE id=$1', [doc]); } catch (e) { err = e; }
      check('R5 документ без привязок удаляется',
        !err, err ? 'ошибка: ' + err.message.slice(0, 120) : 'DELETE прошёл');
      if (!err) created.splice(created.indexOf(doc), 1);
    }
  } finally {
    // чистим: сначала счета, потом документы (порядок важен из-за триггера)
    for (const x of created) {
      if (typeof x === 'string' && x.startsWith('pay:')) {
        await q('DELETE FROM payment_invoices WHERE id=$1', [x.slice(4)]).catch(() => {});
      }
    }
    for (const x of created) {
      if (typeof x === 'number') await q('DELETE FROM documents WHERE id=$1', [x]).catch(() => {});
    }
    console.log('──────────────────────────────────────────────');
    console.log('PASS=' + pass + '  FAIL=' + fail);
    await pool.end();
    process.exit(fail ? 1 : 0);
  }
})().catch(async (e) => { console.error('ПАДЕНИЕ', e.message); await pool.end(); process.exit(1); });
