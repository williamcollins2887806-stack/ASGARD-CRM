'use strict';
/**
 * V544-fix3: правка позиций разблокирует отправку.
 *
 * Воспроизводим случай Морозова: OCR насчитал 227 300 ₽ при сумме счёта 6 235 ₽.
 * Гейт items_sum_mismatch блокирует. Проверяем, что:
 *   1) без правки — блок с понятной причиной;
 *   2) после PATCH line_items_json (правильные количества/цены) — проходит;
 *   3) «сумма счёта = сумма позиций» тоже разблокирует (пересчёт суммы);
 *   4) метка items_sum_mismatch снимается.
 *
 * Запуск: DB_NAME=asgard_crm_test node tests/payment-items-fix.test.js
 */
require('dotenv').config();
process.env.DB_NAME = process.env.CLONE_DB_NAME || 'asgard_crm_test';

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Client } = require('pg');

const BASE = process.env.TEST_BASE_URL || 'http://127.0.0.1:3100';
let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); } else { fail++; console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); } };

async function api(p, opts = {}, token) {
  const r = await fetch(BASE + p, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(opts.headers || {}) }
  });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch { /* */ }
  return { status: r.status, json: j, text: t };
}

(async () => {
  const db = new Client({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME
  });
  await db.connect();
  const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
  const u = (await db.query(`SELECT id, login, name, role FROM users WHERE role='PROC' AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
  const tok = jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role }, SECRET, { expiresIn: '1h' });
  const d = (await db.query(`SELECT id, login, name, role FROM users WHERE role='DIRECTOR_GEN' AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
  const dTok = jwt.sign({ id: d.id, login: d.login, name: d.name, role: d.role }, SECRET, { expiresIn: '1h' });

  const STAMP = Date.now();
  const SUP = 'ООО ITEMS V544 ' + STAMP;
  const made = [];
  // Тот же паттерн, что у Морозова: цена за метр × количество = астрономическая сумма.
  const BAD_LINES = [
    { name: 'Din рейка 200 мм', unit: 'м', quantity: 200, unit_price: 11.38, sum: 2276 },
    { name: 'Din рейка 300 мм', unit: 'м', quantity: 300, unit_price: 7.63, sum: 2290 },
    { name: 'ЩРН-П-24 24 модуля', unit: 'м', quantity: 24, unit_price: 9280.58, sum: 222734 }
  ];
  const GOOD_LINES = [
    { name: 'Din рейка 200 мм', unit: 'м', quantity: 200, unit_price: 11.38, sum: 2276 },
    { name: 'Din рейка 300 мм', unit: 'м', quantity: 300, unit_price: 7.63, sum: 2290 },
    { name: 'ЩРН-П-24 24 модуля', unit: 'шт', quantity: 1, unit_price: 1669, sum: 1669 }
  ];

  async function upload() {
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
    const fd = new FormData();
    fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'items-fix.pdf');
    const r = await fetch(BASE + '/api/payment-invoices/upload', {
      method: 'POST', body: fd, headers: { Authorization: 'Bearer ' + tok }
    });
    return r.json();
  }

  async function create(over) {
    const up = await upload();
    const body = Object.assign({
      amount: 6235, supplier_name: SUP, basis_type: 'other',
      invoice_number: 'IT-' + STAMP + '-' + Math.random().toString(36).slice(2, 6),
      invoice_date: new Date().toISOString().slice(0, 10),
      spend_kind: 'other', comment_text: 'Расходники', vat_amount: 1124.34, vat_rate: 22,
      file_path: up.file_path, file_name: up.file_name
    }, over || {});
    const r = await api('/api/payment-invoices', { method: 'POST', body: JSON.stringify(body) }, tok);
    if (r.json && r.json.id) made.push(r.json.id);
    return r;
  }

  try {
    console.log('\n=== 1. Позиции ≠ сумма → отправка заблокирована ===');
    const a = await create({ line_items_json: BAD_LINES });
    ok('черновик создан', a.status === 200, `HTTP ${a.status}`);
    const sub1 = await api('/api/payment-invoices/submit', { method: 'POST', body: JSON.stringify({ ids: [a.json.id] }) }, tok);
    const sk1 = (sub1.json && sub1.json.skipped) || [];
    ok('заблокировано с items_sum_mismatch', sk1[0] && sk1[0].reason === 'items_sum_mismatch',
      String(sk1[0] && sk1[0].reason));
    ok('в сообщении видно расхождение',
      /227\s?300/.test(String(sk1[0] && sk1[0].message || '')) && /6\s?235/.test(String(sk1[0] && sk1[0].message || '')),
      String(sk1[0] && sk1[0].message || '').slice(0, 120));

    console.log('\n=== 2. Правка позиций (как в новой вкладке) → проходит ===');
    const patch = await api('/api/payment-invoices/' + a.json.id, {
      method: 'PATCH', body: JSON.stringify({ line_items_json: GOOD_LINES })
    }, tok);
    ok('позиции сохранены', patch.status === 200
      && Array.isArray(patch.json.line_items_json) && patch.json.line_items_json.length === 3,
      `HTTP ${patch.status}`);
    const sub2 = await api('/api/payment-invoices/submit', { method: 'POST', body: JSON.stringify({ ids: [a.json.id] }) }, tok);
    ok('после правки отправка прошла', (sub2.json && (sub2.json.submitted || []).length) === 1,
      `submitted=${(sub2.json && sub2.json.submitted || []).length} skipped=${JSON.stringify((sub2.json && sub2.json.skipped) || []).slice(0, 140)}`);

    console.log('\n=== 3. «Сумма счёта = сумма позиций» → тоже проходит ===');
    const b = await create({ line_items_json: BAD_LINES, amount: 6235 });
    // Пересчёт суммы счёта по позициям (кнопка data-items-recalc).
    const total = BAD_LINES.reduce((s, l) => s + Number(l.sum || l.quantity * l.unit_price), 0);
    const vat = Math.round(total * 22 / 122 * 100) / 100;
    const recalc = await api('/api/payment-invoices/' + b.json.id, {
      method: 'PATCH',
      body: JSON.stringify({ amount: total, vat_amount: vat, amount_net: Math.round((total - vat) * 100) / 100 })
    }, tok);
    ok('сумма обновлена', recalc.status === 200 && Math.abs(Number(recalc.json.amount) - total) < 0.02,
      `${recalc.json && recalc.json.amount} vs ${total}`);
    const sub3 = await api('/api/payment-invoices/submit', { method: 'POST', body: JSON.stringify({ ids: [b.json.id] }) }, tok);
    ok('после пересчёта суммы отправка прошла', (sub3.json && (sub3.json.submitted || []).length) === 1,
      `skipped=${JSON.stringify((sub3.json && sub3.json.skipped) || []).slice(0, 140)}`);

    console.log('\n=== 4. Метка items_sum_mismatch снимается после согласования ===');
    const appr = await api('/api/payment-invoices/' + a.json.id + '/dir-approve',
      { method: 'POST', body: JSON.stringify({ payment_source: 'regular' }) }, dTok);
    ok('директор согласовал', appr.status === 200, `HTTP ${appr.status}`);
    const doc = (await db.query(
      `SELECT * FROM doc_registry WHERE payment_invoice_id=$1 AND deleted_at IS NULL`, [a.json.id])).rows[0];
    ok('карточка реестра создана', !!doc, doc && 'doc #' + doc.id);
    if (doc) {
      const rs = doc.incomplete_reasons || [];
      ok('метки items_sum_mismatch нет', !rs.includes('items_sum_mismatch'), JSON.stringify(rs));
    }

    console.log('\n=== 5. Позиции доехали до реестра ===');
    if (doc) {
      const pj = Array.isArray(doc.parsed_json) ? doc.parsed_json : [];
      ok('parsed_json заполнен позициями', pj.length === 3, `позиций: ${pj.length}`);
    }
  } finally {
    for (const id of made) {
      await db.query(`DELETE FROM doc_registry WHERE payment_invoice_id=$1`, [id]).catch(() => {});
      await db.query(`DELETE FROM payment_invoices WHERE id=$1`, [id]).catch(() => {});
    }
    await db.query(`DELETE FROM doc_registry WHERE counterparty_name LIKE $1`, ['ООО ITEMS V544 %']).catch(() => {});
    await db.query(`DELETE FROM suppliers WHERE name LIKE $1`, ['ООО ITEMS V544 %']).catch(() => {});
    await db.end();
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
})().catch((e) => { console.error('CRASH:', e && e.stack ? e.stack : e); process.exit(1); });
