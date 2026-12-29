'use strict';
/**
 * D-580: applyInvoiceFields передаёт ровно 39 параметров, а $38/$39 — это
 * supplier_name и delivery_payer_source.
 *
 * До фикса (20.12.2026) SQL ссылался на $42/$43 при массиве из 39 значений:
 * Postgres падал с «could not determine data type of parameter $38», ошибка
 * глоталась console.error → поля контрагента/источника доставки молча
 * не переносились в реестр.
 *
 * Запуск: node tests/payment-mail-apply-args.test.js
 */
const path = require('path');

let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass++; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); }
  else { fail++; console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); }
};

// Тест не ходит в БД: db.js делает process.exit(1) без DB_PASSWORD при загрузке
// (CRIT-5), поэтому задаём фиктивный пароль ДО require.
if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'test-only';
const mail = require(path.join(__dirname, '..', 'src/services/payment-mail.js'));
ok('applyInvoiceFields экспортируется', typeof mail.applyInvoiceFields === 'function');

(async () => {
  const calls = [];
  // Мок db: применяем UPDATE только если max($N) == params.length (как Postgres).
  const db = {
    query: async (sql, params) => {
      const q = { sql, params };
      calls.push(q);
      if (/^SELECT package_type/.test(sql.trim())) return { rows: [{ package_type: 'invoice' }] };
      if (/^UPDATE doc_registry d\s+SET/.test(sql.trim())) {
        const nums = [...new Set([...sql.replace(/'(?:''|[^'])*'/g, "''").matchAll(/\$(\d+)/g)].map((m) => +m[1]))];
        const max = Math.max(...nums);
        if (max !== (params || []).length) {
          q.error = `could not determine data type of parameter $${max} (params=${(params || []).length})`;
        }
        return { rows: [], rowCount: q.error ? 0 : 1 };
      }
      if (/^SELECT invoice_number/.test(sql.trim())) {
        return { rows: [{
          invoice_number: 'СЧ-1', invoice_date: null, amount_gross: 1000,
          amount_net: 0, vat_amount: 0, work_id: null, spend_kind: 'other',
          dept_code: null, comment_text: null, purpose_asgard: false,
          purpose_consumables: false, incomplete_reasons: [],
        }] };
      }
      if (/^UPDATE doc_registry SET incomplete_reasons/.test(sql.trim())) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };

  const pay = {
    spend_kind: 'other',
    amount: 1000,
    vat_rate: 20,
    supplier_name: 'ООО Ромашка',
    delivery_payer: 'supplier',
    delivery_payer_source: 'ai',
    receive_channel: 'edo',
  };

  const origErr = console.error;
  const errors = [];
  console.error = (...a) => { errors.push(a.join(' ')); };

  await mail.applyInvoiceFields(db, pay, 555);
  console.error = origErr;

  const upd = calls.find((c) => /^UPDATE doc_registry d\s+SET/.test(c.sql.trim()));
  ok('UPDATE выполнен (вызов дошёл до БД)', !!upd);
  if (upd) {
    ok('UPDATE прошёл проверку arity Postgres (нет error)', !upd.error, upd.error || 'ok');
    ok('параметров ровно 39', upd.params.length === 39, `факт: ${upd.params.length}`);
    ok('params[37] === supplier_name', upd.params[37] === 'ООО Ромашка', `факт: ${JSON.stringify(upd.params[37])}`);
    ok('params[38] === delivery_payer_source', upd.params[38] === 'ai', `факт: ${JSON.stringify(upd.params[38])}`);
    ok('SQL ссылается на $38 в counterparty_name', /counterparty_name[\s\S]{0,320}?\$38/.test(upd.sql));
    ok('SQL ссылается на $39 в delivery_payer_source', /delivery_payer_source[\s\S]{0,240}?\$39/.test(upd.sql));
  }
  ok('нет «applyInvoiceFields failed» в console.error', !errors.some((e) => /applyInvoiceFields failed/.test(e)),
    errors.join(' | ') || 'чисто');
  ok('последующий UPDATE incomplete_reasons выполнен', calls.some((c) => /^UPDATE doc_registry SET incomplete_reasons/.test(c.sql.trim())));

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  process.exitCode = fail ? 1 : 0;
})();
