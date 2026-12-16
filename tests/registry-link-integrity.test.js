'use strict';
/**
 * 04.12.2026: регресс «в реестре не мой счёт».
 *
 * Найдено при проверке платёжки: `ensureRegistryDoc` связывал заявку с
 * `pay.doc_registry_id` НА ВЕРУ и делал
 *   UPDATE doc_registry SET payment_invoice_id=<заявка> WHERE id=<этот doc>.
 * Если id указывал на ЧУЖУЮ карточку (совпавшая сумма, старые данные), в
 * реестре директор видел другой счёт другого контрагента — а заявка при этом
 * выглядела правильно согласованной.
 *
 * Проверяем машинно, что связывание больше не происходит без сверки
 * реквизитов, и что чужой документ не помечается как «эта заявка».
 *
 * Запуск: node tests/registry-link-integrity.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const JWT = require('jsonwebtoken');

const BASE = process.env.TEST_BASE || 'http://127.0.0.1:3100';
const SECRET = process.env.JWT_SECRET || 'asgard-jwt-secret-2026';
const DB = { host: 'localhost', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_test' };

let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass += 1; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); }
  else { fail += 1; console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); }
};
const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** Код без комментариев: ищем логику, а не упоминания в объяснениях. */
const codeOnly = (src) => String(src)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');

(async () => {
  console.log('=== A. Ветка 2 сверяет реквизиты, а не доверяет id ===');
  const mail = read('src/services/payment-mail.js');
  const mailCode = codeOnly(mail);
  ok('есть сверка номера счёта перед связыванием', /sameNumber/.test(mailCode));
  ok('есть сверка контрагента+суммы', /sameNameAmount/.test(mailCode));
  ok('чужая занятая карточка отвязывается', /SET doc_registry_id=NULL/.test(mailCode));
  ok('UPDATE не ставит связь вслепую',
    /WHERE id=\$1 AND \(payment_invoice_id IS NULL OR payment_invoice_id=\$2\)/.test(mailCode));

  const upsert = codeOnly(read('src/services/doc-registry-upsert.js'));
  ok('upsert не ищет строку «по одной сумме»', !/counterparty_name\) = lower\(trim\(\$1\)\) AND amount_gross = \$2/.test(upsert));

  console.log('\n=== B. Живой сценарий: чужой doc не подхватывается ===');
  const db = new Client(DB);
  await db.connect();
  const pm = (await db.query(`SELECT id,login,role FROM users WHERE role='PM' AND is_active ORDER BY id LIMIT 1`)).rows[0];
  const dir = (await db.query(`SELECT id,login,role FROM users WHERE role IN ('DIRECTOR_GEN','DIRECTOR_COMM','DIRECTOR_DEV') AND is_active ORDER BY id LIMIT 1`)).rows[0];
  const work = (await db.query('SELECT id FROM works ORDER BY id LIMIT 1')).rows[0];
  const tok = (u) => JWT.sign({ id: u.id, login: u.login, role: u.role }, SECRET, { expiresIn: '1h' });

  // Чужая карточка: другой контрагент, ДРУГАЯ сумма, свободна.
  const foreign = (await db.query(
    `INSERT INTO doc_registry(dir, package_type, ops_status, pay_status, counterparty_name,
        amount_gross, amount_net, vat_amount, has_vat, invoice_number, invoice_date,
        spend_kind, created_by, updated_by, contract_mode, wh_status, is_incomplete, incomplete_reasons)
     VALUES('in','invoice','wait_sf','wait','ООО ЧУЖОЙ ПОСТАВЩИК', 777000, 777000, 0, false,
        'FOREIGN-'||floor(random()*100000)::text, CURRENT_DATE, 'work', $1, $1, 'none','none', false, '{}')
     RETURNING id`, [pm.id])).rows[0];
  ok('чужая карточка создана', !!foreign.id, 'doc #' + foreign.id);

  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
  const fd = new FormData();
  fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'link.pdf');
  const up = await (await fetch(BASE + '/api/payment-invoices/upload', { method: 'POST', body: fd, headers: { Authorization: 'Bearer ' + tok(pm) } })).json();

  const STAMP = Date.now();
  // Заявка НАМЕРЕННО указывает на чужую карточку (имитация грязных данных).
  const cr = await fetch(BASE + '/api/payment-invoices', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok(pm), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amount: 12345, supplier_name: 'ООО ПРАВИЛЬНЫЙ ' + STAMP,
      counterparty_inn: '7701234567', basis_type: 'work', work_id: work ? work.id : null,
      invoice_number: 'LNK-' + STAMP, invoice_date: '2026-12-01',
      spend_kind: 'work', doc_registry_id: foreign.id,
      file_path: up.file_path, file_name: up.file_name,
    }),
  });
  const pay = await cr.json();
  ok('заявка создана с чужим doc_registry_id', cr.status === 200 && !!pay.id, 'id=' + pay.id);

  await fetch(BASE + '/api/payment-invoices/submit', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok(pm), 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: [pay.id] }),
  });
  await fetch(BASE + `/api/payment-invoices/${pay.id}/dir-approve`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok(dir), 'Content-Type': 'application/json' },
    body: JSON.stringify({ payment_source: 'regular' }),
  });

  const after = (await db.query(
    'SELECT doc_registry_id, supplier_name FROM payment_invoices WHERE id=$1', [pay.id])).rows[0];
  ok('заявка НЕ осталась привязана к чужой карточке', Number(after.doc_registry_id) !== Number(foreign.id),
    'doc_registry_id=' + after.doc_registry_id);

  const foreignAfter = (await db.query(
    'SELECT payment_invoice_id FROM doc_registry WHERE id=$1', [foreign.id])).rows[0];
  ok('чужая карточка не помечена как эта заявка', Number(foreignAfter.payment_invoice_id || 0) !== Number(pay.id),
    String(foreignAfter.payment_invoice_id));

  // Своя строка должна найтись (или создаться) и содержать правильные реквизиты.
  const own = (await db.query(
    `SELECT d.id, d.counterparty_name, d.amount_gross
       FROM doc_registry d WHERE d.payment_invoice_id=$1 AND d.deleted_at IS NULL`, [pay.id])).rows[0];
  ok('у заявки появилась СВОЯ строка реестра', !!own, own ? 'doc #' + own.id : 'нет');
  if (own) {
    ok('в своей строке правильный контрагент', String(own.counterparty_name).includes(String(STAMP)),
      own.counterparty_name);
    ok('в своей строке правильная сумма', Number(own.amount_gross) === 12345, String(own.amount_gross));
  }

  // Уборка.
  await db.query('DELETE FROM payment_invoices WHERE id=$1', [pay.id]).catch(() => {});
  await db.query('DELETE FROM doc_registry WHERE id = ANY($1::int[])',
    [[foreign.id].concat(own ? [own.id] : [])]).catch(() => {});
  await db.end();

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.log('FATAL', e && e.stack); process.exit(1); });
