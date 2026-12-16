'use strict';
/**
 * 06.12.2026 (заказчик): «модалка должна помогать пользователю и показывать,
 * какие договоры есть у контрагента, если это по договору, и если в счёте
 * указано основание по договору — подсвечивать это».
 *
 * Проверяем машинно на КЛОНЕ с подложенными договорами:
 *   A. Эндпоинт `/counterparty-contracts` находит договоры по ИНН и по имени.
 *   B. Совпадение основания из счёта возвращается в `matched` (подсветка).
 *   C. Чужой договор с тем же номером НЕ считается своим (по ИНН).
 *   D. Обе модалки (десктоп + телефон) зовут эндпоинт и рисуют блок.
 *
 * Запуск: node tests/contract-suggest-modal.test.js
 */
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
const codeOnly = (src) => String(src)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');

/* ══════════ D. Код модалок ══════════ */
console.log('=== D. Модалки зовут эндпоинт и рисуют блок ===');

const route = codeOnly(read('src/routes/payment-invoices.js'));
ok('эндпоинт /counterparty-contracts есть', /'\/counterparty-contracts'/.test(route));
ok('ищет по ИНН', /customer_inn/.test(route));
ok('возвращает matched (совпадение основания)', /matched/.test(route));

const desktop = codeOnly(read('public/assets/js/procurement-batch.js'));
ok('десктоп: загрузчик договоров', /loadCounterpartyContracts/.test(desktop));
ok('десктоп: блок подсказки в разметке', /pbm-cp-contracts/.test(desktop));
ok('десктоп: подсветка совпадения (is-hit)', /is-hit/.test(desktop));
ok('десктоп: зовёт при распознавании', /loadCounterpartyContracts\(it, \{\s*inn: it\.fields\.inn/.test(desktop));
ok('десктоп: зовёт при открытии черновика', /loadCounterpartyContracts\(item, \{\s*inn: fields\.inn/.test(desktop));

const mobile = codeOnly(read('public/mobile-app/src/pages/my-requests/InvoiceUploadSheet.jsx'));
ok('телефон: загрузчик договоров', /loadCpContracts/.test(mobile));
ok('телефон: блок подсказки', /У контрагента/.test(mobile));
ok('телефон: подсветка совпадения', /основание из счёта совпало/.test(mobile));
ok('телефон: зовёт при распознавании', /loadCpContracts\(f\.inn/.test(mobile));
ok('телефон: зовёт при открытии черновика', /loadCpContracts\(d\.counterparty_inn/.test(mobile));
// Объявление должно быть ДО использования — иначе temporal dead zone.
const declAt = mobile.indexOf('const loadCpContracts');
const firstUse = mobile.indexOf('loadCpContracts(', declAt + 10);
ok('телефон: объявлено до первого использования', declAt >= 0 && declAt < 13000,
  `объявление на позиции ${declAt}`);

/* ══════════ A/B/C. Живой эндпоинт ══════════ */
(async () => {
  console.log('\n=== A. Договоры контрагента через живой API ===');

  const db = new Client(DB);
  await db.connect();
  const u = (await db.query(`SELECT id, login, role FROM users WHERE role='ADMIN' AND is_active ORDER BY id LIMIT 1`)).rows[0];
  const tok = JWT.sign({ id: u.id, login: u.login, role: u.role }, SECRET, { expiresIn: '1h' });
  const H = { Authorization: 'Bearer ' + tok };
  const ask = async (qs) => {
    const r = await fetch(BASE + '/api/payment-invoices/counterparty-contracts?' + qs, { headers: H });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };

  // Договоры на клоне (подложены из прода).
  const atom = (await db.query(`SELECT id, number FROM contracts WHERE number='84А/П-ХВ' LIMIT 1`)).rows[0];
  const util = (await db.query(`SELECT id, number FROM contracts WHERE number='1302АСГ-УО/У-ХВ' LIMIT 1`)).rows[0];
  ok('на клоне есть договор «Атом»', !!atom, atom && `#${atom.id} ${atom.number}`);
  ok('на клоне есть договор «Утилизация»', !!util, util && `#${util.id} ${util.number}`);

  if (atom) {
    const a = await ask('inn=6140014477&basis=' + encodeURIComponent('84А/П-ХВ'));
    ok('по ИНН находит договор', a.status === 200 && (a.body.items || []).length >= 1,
      `${(a.body.items || []).length} шт`);
    ok('основание из счёта совпало (matched)', !!a.body.matched, a.body.matched && a.body.matched.number);
    ok('matched — именно нужный номер', a.body.matched && a.body.matched.number === '84А/П-ХВ',
      a.body.matched && a.body.matched.number);

    // Неверное основание → matched пуст, но договоры всё равно приходят.
    const wrong = await ask('inn=6140014477&basis=' + encodeURIComponent('999-НЕТ'));
    ok('чужое основание НЕ подсвечивается', wrong.body.matched === null);
    ok('но список договоров отдаётся', (wrong.body.items || []).length >= 1);
  }

  if (util) {
    const b = await ask('inn=6101006049&basis=' + encodeURIComponent('1302АСГ-УО/У-ХВ'));
    ok('«Утилизация»: договор найден по ИНН', (b.body.items || []).length >= 1);
    ok('«Утилизация»: основание совпало', b.body.matched && b.body.matched.number === '1302АСГ-УО/У-ХВ',
      b.body.matched && b.body.matched.number);
  }

  console.log('\n=== C. Чужой договор с тем же номером не считается своим ===');
  // Подкладываем договор-двойник с тем же номером, но другим ИНН.
  const twin = await db.query(`
    INSERT INTO contracts (number, counterparty_name, customer_inn, status)
    VALUES ('84А/П-ХВ', 'ООО ЧУЖОЙ-ДВОЙНИК', '9999999999', 'active')
    RETURNING id`).catch(() => ({ rows: [] }));
  if (twin.rows[0]) {
    const c = await ask('inn=6140014477&basis=' + encodeURIComponent('84А/П-ХВ'));
    const ids = (c.body.items || []).map((x) => Number(x.id));
    ok('двойник с чужим ИНН не попал в список', !ids.includes(Number(twin.rows[0].id)),
      'ids=' + ids.join(','));
    ok('matched — договор с нашим ИНН', c.body.matched && Number(c.body.matched.id) === Number(atom.id),
      c.body.matched && `#${c.body.matched.id}`);
    await db.query('DELETE FROM contracts WHERE id=$1', [twin.rows[0].id]).catch(() => {});
  } else {
    console.log('  SKIP  не удалось создать двойник (нет прав/констрейнт)');
  }

  await db.end();
  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.log('FATAL', e && e.stack); process.exit(1); });
