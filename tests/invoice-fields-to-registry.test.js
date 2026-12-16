'use strict';
/**
 * 04.12.2026 (Виктория): сквозная проверка переноса ПОЛЕЙ заявки в реестр.
 *
 * Реальный дефект: `delivery_payer` (и ещё 2 поля) переносились только в ветке
 * «строка реестра уже есть» (UPDATE), а в INSERT — нет. Обычный путь
 * «заполнил → отправил → согласовали → создалась карточка» терял доставку.
 *
 * Здесь создаём заявку со ВСЕМИ полями, отправляем, согласуем директором
 * (именно тогда создаётся карточка) и сверяем каждое поле в doc_registry.
 *
 * Запуск: DB_NAME=asgard_crm_test node tests/invoice-fields-to-registry.test.js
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
  const proc = (await db.query(`SELECT id, login, name, role FROM users WHERE role='PROC' AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
  const dir = (await db.query(`SELECT id, login, name, role FROM users WHERE role='DIRECTOR_GEN' AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
  const work = (await db.query(`SELECT id FROM works ORDER BY id LIMIT 1`)).rows[0];
  const tok = jwt.sign({ id: proc.id, login: proc.login, name: proc.name, role: proc.role }, SECRET, { expiresIn: '1h' });
  const dTok = jwt.sign({ id: dir.id, login: dir.login, name: dir.name, role: dir.role }, SECRET, { expiresIn: '1h' });

  const STAMP = Date.now();
  const SUP = 'ООО FIELDS ' + STAMP;
  const EXPECT = {
    counterparty_name: SUP,
    counterparty_inn: '3017052355',
    amount_gross: 12200,
    invoice_number: 'F-' + STAMP,
    invoice_date: '2026-12-01',
    spend_kind: 'work',
    sf_due_at: '2026-12-25',
    service_done_at: '2026-12-18',
    sf_basis: 'invoice',
    payment_due_at: '2026-12-20',
    contract_label: 'ДП-' + STAMP,
    contract_date: '2026-01-15',
    payment_kind: 'postpay',
    counterparty_email: 'fields@example.com',
    counterparty_phone: '+7 900 555-11-22',
    // ГЛАВНЫЙ регресс: доставка при СОЗДАНИИ карточки.
    delivery_payer: 'included',
    delivery_payer_note: 'Доставка ТК, накладная 123',
    delivery_payer_source: 'manual'
  };

  let id = null;
  try {
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
    const fd = new FormData();
    fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'fields.pdf');
    const up = await (await fetch(BASE + '/api/payment-invoices/upload', {
      method: 'POST', body: fd, headers: { Authorization: 'Bearer ' + tok }
    })).json();

    console.log('\n=== Создаём заявку со ВСЕМИ полями ===');
    const cr = await api('/api/payment-invoices', {
      method: 'POST',
      body: JSON.stringify({
        amount: 12200, supplier_name: SUP, counterparty_inn: '3017052355',
        basis_type: 'work', work_id: work.id,
        invoice_number: EXPECT.invoice_number, invoice_date: EXPECT.invoice_date,
        spend_kind: 'work', sf_due_at: '2026-12-25', service_done_at: '2026-12-18',
        sf_basis: 'invoice', due_date: '2026-12-20',
        contract_label: EXPECT.contract_label, contract_date: '2026-01-15',
        contract_mode: 'general', payment_kind: 'postpay',
        receive_channel: 'edo', counterparty_email: 'fields@example.com',
        counterparty_phone: '+7 900 555-11-22',
        purpose_customer: true, initiator_obs_wanted: false,
        comment_text: 'Проверка переноса полей',
        vat_amount: 2200, vat_rate: 22, amount_net: 10000,
        delivery_payer: 'included', delivery_payer_note: 'Доставка ТК, накладная 123',
        delivery_payer_source: 'manual',
        file_path: up.file_path, file_name: up.file_name
      })
    }, tok);
    ok('заявка создана', cr.status === 200 && !!cr.json.id, `HTTP ${cr.status} ${cr.text.slice(0, 120)}`);
    id = cr.json.id;

    console.log('\n=== Отправка и согласование директором ===');
    const sub = await api('/api/payment-invoices/submit', { method: 'POST', body: JSON.stringify({ ids: [id] }) }, tok);
    ok('отправлено', (sub.json && (sub.json.submitted || []).length) === 1,
      `skipped=${JSON.stringify((sub.json && sub.json.skipped) || []).slice(0, 160)}`);
    const appr = await api(`/api/payment-invoices/${id}/dir-approve`, {
      method: 'POST', body: JSON.stringify({ payment_source: 'regular' })
    }, dTok);
    ok('согласовано', appr.status === 200, `HTTP ${appr.status}`);

    console.log('\n=== Сверяем КАЖДОЕ поле в doc_registry ===');
    const doc = (await db.query(
      `SELECT *, to_char(payment_due_at,'YYYY-MM-DD') AS due_day,
              to_char(sf_due_at,'YYYY-MM-DD') AS sf_day,
              to_char(contract_date,'YYYY-MM-DD') AS contract_day,
              to_char(invoice_date,'YYYY-MM-DD') AS inv_day
         FROM doc_registry WHERE payment_invoice_id=$1 AND deleted_at IS NULL`, [id])).rows[0];
    ok('карточка реестра создана', !!doc, doc && 'doc #' + doc.id);
    if (doc) {
      const wantDay = (v) => {
        if (!v) return '';
        // pg отдаёт Date — toISOString сдвигает день при ненулевом поясе.
        if (v instanceof Date) {
          const local = new Date(v.getTime() - v.getTimezoneOffset() * 60000);
          return local.toISOString().slice(0, 10);
        }
        return String(v).slice(0, 10);
      };
      const checks = [
        ['поставщик', doc.counterparty_name, EXPECT.counterparty_name],
        ['ИНН', doc.counterparty_inn, EXPECT.counterparty_inn],
        ['сумма', Number(doc.amount_gross), 12200],
        ['номер счёта', doc.invoice_number, EXPECT.invoice_number],
        ['дата счёта', wantDay(doc.invoice_date), EXPECT.invoice_date],
        ['вид расхода', doc.spend_kind, EXPECT.spend_kind],
        ['срок СФ', wantDay(doc.sf_due_at), EXPECT.sf_due_at],
        ['основание СФ', doc.sf_basis, EXPECT.sf_basis],
        ['срок оплаты', wantDay(doc.payment_due_at), EXPECT.payment_due_at],
        ['договор', doc.contract_label, EXPECT.contract_label],
        ['дата договора', wantDay(doc.contract_date), EXPECT.contract_date],
        ['вид оплаты', doc.payment_kind, EXPECT.payment_kind],
        ['email', doc.counterparty_email, EXPECT.counterparty_email],
        ['телефон', doc.counterparty_phone, EXPECT.counterparty_phone],
        // Регресс Виктории.
        ['ДОСТАВКА: за чей счёт', doc.delivery_payer, EXPECT.delivery_payer],
        ['ДОСТАВКА: пояснение', doc.delivery_payer_note, EXPECT.delivery_payer_note],
        ['ДОСТАВКА: источник', doc.delivery_payer_source, EXPECT.delivery_payer_source]
      ];
      for (const [label, got, want] of checks) {
        ok(label, String(got) === String(want), `получено «${got}», ожидали «${want}»`);
      }
      ok('назначение расхода', doc.purpose_customer === true, String(doc.purpose_customer));
      ok('скан перенесён', !!doc.original_path_url, String(doc.original_path_url || '—'));
    }
  } finally {
    if (id) {
      await db.query(`DELETE FROM doc_registry WHERE payment_invoice_id=$1`, [id]).catch(() => {});
      await db.query(`DELETE FROM payment_invoices WHERE id=$1`, [id]).catch(() => {});
    }
    await db.query(`DELETE FROM suppliers WHERE name LIKE $1`, ['ООО FIELDS %']).catch(() => {});
    await db.end();
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('CRASH:', e && e.stack ? e.stack : e); process.exit(1); });
