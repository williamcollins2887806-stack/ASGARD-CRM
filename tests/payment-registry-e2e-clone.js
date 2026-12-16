'use strict';
/**
 * V544: сквозной прогон через РЕАЛЬНЫЙ HTTP API на клоне (:3100).
 * Проверяем то, что делает пользователь: создать черновик → заполнить поля →
 * отправить → карточка реестра полная.
 *
 * Запуск: node tests/payment-registry-e2e-clone.js
 */
process.env.DB_NAME = process.env.CLONE_DB_NAME || 'asgard_crm_test';
require('dotenv').config();

const { Client } = require('pg');
const BASE = process.env.TEST_BASE_URL || 'http://127.0.0.1:3100';

let pass = 0; let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}

async function api(path, opts = {}, token) {
  const r = await fetch(BASE + path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(opts.headers || {})
    }
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* не JSON */ }
  return { status: r.status, json, text };
}

(async () => {
  const db = new Client({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME
  });
  await db.connect();

  // 1. Логин под PROC: у него есть право создавать заявки.
  const u = (await db.query(
    `SELECT id, login, name, role FROM users WHERE role='PROC' AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
  ok('есть пользователь PROC для прогона', !!u, u && `${u.login} (${u.role})`);

  const jwt = require('jsonwebtoken');
  const fs = require('fs');
  const path = require('path');
  const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
  const token = jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role }, SECRET, { expiresIn: '1h' });

  const work = (await db.query(`SELECT id FROM works ORDER BY id LIMIT 1`)).rows[0];
  const STAMP = Date.now();
  const SUPPLIER = 'ООО E2E V544 ' + STAMP;
  let invoiceId = null;

  try {
    console.log('\n=== 0. Загрузка файла счёта (POST /upload) ===');
    // Минимальный валидный PDF: сервер проверяет расширение и MIME.
    const pdfBody = Buffer.from(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n'
      + '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n'
      + '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n'
      + 'trailer<</Root 1 0 R>>\n%%EOF\n', 'utf8');
    const fd = new FormData();
    fd.append('file', new Blob([pdfBody], { type: 'application/pdf' }), 'e2e-v544.pdf');
    const up = await fetch(BASE + '/api/payment-invoices/upload', {
      method: 'POST', body: fd, headers: { Authorization: 'Bearer ' + token }
    });
    const upJson = await up.json().catch(() => ({}));
    ok('файл загружен', up.status === 200 && !!upJson.file_path,
      `HTTP ${up.status} ${JSON.stringify(upJson).slice(0, 160)}`);
    const FILE_PATH = upJson.file_path;
    const FILE_NAME = upJson.file_name || 'e2e-v544.pdf';

    console.log('\n=== 1. Создание черновика (POST /api/payment-invoices) ===');
    const created = await api('/api/payment-invoices', {
      method: 'POST',
      body: JSON.stringify({
        amount: 12200, supplier_name: SUPPLIER, basis_type: 'work',
        invoice_number: 'E2E-' + STAMP, invoice_date: new Date().toISOString().slice(0, 10),
        spend_kind: 'work', work_id: work.id, vat_amount: 2200, vat_rate: 22, amount_net: 10000,
        file_path: FILE_PATH, file_name: FILE_NAME
      })
    }, token);
    ok('черновик создан', created.status === 200 && !!created.json.id, `HTTP ${created.status}`);
    invoiceId = created.json && created.json.id;
    if (!invoiceId) throw new Error('не удалось создать черновик: ' + created.text.slice(0, 300));

    console.log('\n=== 2. PATCH новых полей (то, что делает модалка) ===');
    const patched = await api('/api/payment-invoices/' + invoiceId, {
      method: 'PATCH',
      body: JSON.stringify({
        dept_code: null, payment_kind: 'postpay', receive_channel: 'edo',
        contract_mode: 'general', contract_label: 'ДП-' + STAMP, contract_date: '2026-01-15',
        purpose_customer: true, counterparty_email: 'e2e@example.com',
        counterparty_phone: '+7 900 111-22-33', initiator_obs_wanted: true,
        due_date: '2026-12-20', sf_due_at: '2026-12-25',
        payment_schedule: [{ amount: 6100, date: '2026-12-20', label: 'Первый платёж' }]
      })
    }, token);
    ok('PATCH принят', patched.status === 200, `HTTP ${patched.status} ${patched.text.slice(0, 160)}`);
    if (patched.json) {
      ok('отдельная колонка payment_kind сохранена', patched.json.payment_kind === 'postpay',
        String(patched.json.payment_kind));
      ok('канал закрывающих сохранён', patched.json.receive_channel === 'edo',
        String(patched.json.receive_channel));
      ok('договор сохранён', patched.json.contract_label === ('ДП-' + STAMP),
        String(patched.json.contract_label));
      ok('назначение сохранено', patched.json.purpose_customer === true);
      ok('контакты сохранены', patched.json.counterparty_email === 'e2e@example.com');
      ok('ОБС сохранён', patched.json.initiator_obs_wanted === true);
      ok('график платежей сохранён',
        Array.isArray(patched.json.payment_schedule) && patched.json.payment_schedule.length === 1,
        JSON.stringify(patched.json.payment_schedule));
    }

    console.log('\n=== 3. Отправка (POST /:id/submit) ===');
    const sub = await api('/api/payment-invoices/submit', {
      method: 'POST', body: JSON.stringify({ ids: [invoiceId] })
    }, token);
    ok('submit принят', sub.status === 200, `HTTP ${sub.status}`);
    const sent = (sub.json && sub.json.submitted || []).length;
    const skipped = sub.json && sub.json.skipped || [];
    ok('счёт ушёл (не заблокирован гейтом)', sent === 1,
      `submitted=${sent} skipped=${JSON.stringify(skipped).slice(0, 200)}`);

    // Карточка реестра создаётся при СОГЛАСОВАНИИ директором (ensureRegistryDoc
    // внутри applyDecision), а не на submit — это штатное поведение, не дефект.
    console.log('\n=== 3b. Согласование директором (dir-approve) ===');
    const dir = (await db.query(
      `SELECT id, login, name, role FROM users WHERE role='DIRECTOR_GEN' AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
    ok('есть директор для согласования', !!dir, dir && dir.login);
    if (dir) {
      const dirToken = jwt.sign({ id: dir.id, login: dir.login, name: dir.name, role: dir.role }, SECRET, { expiresIn: '1h' });
      const appr = await api('/api/payment-invoices/' + invoiceId + '/dir-approve', {
        method: 'POST', body: JSON.stringify({ payment_source: 'regular' })
      }, dirToken);
      ok('dir-approve принят', appr.status === 200,
        `HTTP ${appr.status} ${appr.text.slice(0, 200)}`);
    }

    console.log('\n=== 4. Карточка реестра полная ===');
    // Даты читаем через to_char: pg отдаёт Date-объект, а toISOString() сдвигает
    // день при ненулевом поясе. Сверять надо то, что реально лежит в DATE-колонке.
    const row = (await db.query(
      `SELECT *, to_char(payment_due_at,'YYYY-MM-DD') AS payment_due_day,
              to_char(sf_due_at,'YYYY-MM-DD') AS sf_due_day
         FROM doc_registry WHERE payment_invoice_id=$1 AND deleted_at IS NULL`, [invoiceId])).rows[0];
    ok('строка реестра создана/связана', !!row, row && 'doc #' + row.id);
    if (row) {
      ok('срок оплаты', row.payment_due_day === '2026-12-20', row.payment_due_day || '—');
      ok('вид оплаты', row.payment_kind === 'postpay', String(row.payment_kind || '—'));
      ok('канал закрывающих', row.receive_channel === 'edo', String(row.receive_channel || '—'));
      ok('договор', row.contract_label === ('ДП-' + STAMP), String(row.contract_label || '—'));
      ok('назначение', row.purpose_customer === true);
      ok('контакты', row.counterparty_email === 'e2e@example.com');
      ok('ОБС', row.initiator_obs_wanted === true);
      ok('скан перенесён в карточку', !!row.original_path_url
        && String(row.original_path_url).includes('payment-invoices'),
        String(row.original_path_url || '—'));
      const att2 = Array.isArray(row.attachments) ? row.attachments : [];
      ok('скан попал во вложения', att2.some((a) => a && a.source === 'payment_invoice'),
        `вложений: ${att2.length}`);
      ok('НДС в долях', Number(row.vat_rate) === 0.22, String(row.vat_rate));
    }
  } finally {
    if (invoiceId) {
      await db.query(`DELETE FROM doc_registry WHERE payment_invoice_id=$1`, [invoiceId]).catch(() => {});
      await db.query(`DELETE FROM payment_invoices WHERE id=$1`, [invoiceId]).catch(() => {});
    }
    await db.query(`DELETE FROM doc_registry WHERE counterparty_name LIKE $1`, ['ООО E2E V544 ' + STAMP]).catch(() => {});
    await db.query(`DELETE FROM suppliers WHERE name LIKE $1`, ['ООО E2E V544 ' + STAMP]).catch(() => {});
    await db.end();
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
})().catch((e) => { console.error('CRASH:', e && e.stack ? e.stack : e); process.exit(1); });
