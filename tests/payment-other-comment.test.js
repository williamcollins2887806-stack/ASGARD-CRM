'use strict';
/**
 * V544-fix регресс: «Прочее» — сквозной путь.
 *
 * Жалоба (03.12.2026, Вика и Иван): выбирают «Прочее», отправка блокируется
 * с «опишите в комментарии», а поля для ввода нет. Проверяем:
 *   1) без комментария — сервер блокирует с понятной причиной;
 *   2) с комментарием — проходит, и комментарий ДОЕЗЖАЕТ до doc_registry;
 *   3) «Прочее» не требует объекта и отдела.
 *
 * Запуск: DB_NAME=asgard_crm_test node tests/payment-other-comment.test.js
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
  let j = null; try { j = JSON.parse(t); } catch { /* not json */ }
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
  const tok = jwt.sign({ id: proc.id, login: proc.login, name: proc.name, role: proc.role }, SECRET, { expiresIn: '1h' });
  const dTok = jwt.sign({ id: dir.id, login: dir.login, name: dir.name, role: dir.role }, SECRET, { expiresIn: '1h' });

  const STAMP = Date.now();
  const SUP = 'ООО Other V544 ' + STAMP;
  const created = [];

  // Файл обязателен для создания заявки — загружаем один раз.
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
  const fd = new FormData();
  fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'other-v544.pdf');
  const up = await fetch(BASE + '/api/payment-invoices/upload', { method: 'POST', body: fd, headers: { Authorization: 'Bearer ' + tok } });
  const upJson = await up.json();
  ok('файл загружен', up.ok && !!upJson.file_path, `HTTP ${up.status}`);

  async function make(suffix, comment) {
    const body = {
      amount: 1500, supplier_name: SUP, basis_type: 'other',
      invoice_number: 'OTH-' + STAMP + suffix, invoice_date: new Date().toISOString().slice(0, 10),
      spend_kind: 'other', work_id: null, dept_code: null,
      vat_amount: 0, amount_net: 1500, vat_rate: 0,
      file_path: upJson.file_path, file_name: upJson.file_name || 'other-v544.pdf'
    };
    if (comment !== undefined) body.comment_text = comment;
    const r = await api('/api/payment-invoices', { method: 'POST', body: JSON.stringify(body) }, tok);
    if (r.json && r.json.id) created.push(r.json.id);
    return r;
  }

  try {
    console.log('\n=== 1. «Прочее» БЕЗ комментария — сервер блокирует ===');
    const a = await make('-a');
    ok('черновик создан', a.status === 200 && !!a.json.id, `HTTP ${a.status}`);
    if (a.json && a.json.id) {
      const sub = await api('/api/payment-invoices/submit', { method: 'POST', body: JSON.stringify({ ids: [a.json.id] }) }, tok);
      const skipped = (sub.json && sub.json.skipped) || [];
      const reason = skipped[0] && skipped[0].reason;
      ok('отправка заблокирована', (sub.json && (sub.json.submitted || []).length) === 0,
        `submitted=${(sub.json && sub.json.submitted || []).length}`);
      ok('причина — no_other_comment', reason === 'no_other_comment', String(reason));
      ok('текст причины понятен пользователю',
        /комментари/i.test(String(skipped[0] && skipped[0].message || '')),
        String(skipped[0] && skipped[0].message || '').slice(0, 120));
    }

    console.log('\n=== 2. «Прочее» С комментарием — проходит и доезжает до реестра ===');
    const NOTE = 'Госпошлина за лицензию, отдел ЭДО';
    const b = await make('-b', NOTE);
    ok('черновик создан', b.status === 200 && !!b.json.id, `HTTP ${b.status}`);
    if (b.json && b.json.id) {
      ok('комментарий сохранён в заявке', String(b.json.comment_text || '') === NOTE,
        String(b.json.comment_text || '—'));
      const sub = await api('/api/payment-invoices/submit', { method: 'POST', body: JSON.stringify({ ids: [b.json.id] }) }, tok);
      ok('отправка прошла', (sub.json && (sub.json.submitted || []).length) === 1,
        `HTTP ${sub.status} skipped=${JSON.stringify((sub.json && sub.json.skipped) || []).slice(0, 160)}`);

      const appr = await api('/api/payment-invoices/' + b.json.id + '/dir-approve',
        { method: 'POST', body: JSON.stringify({ payment_source: 'regular' }) }, dTok);
      ok('директор согласовал', appr.status === 200, `HTTP ${appr.status}`);

      const doc = (await db.query(
        `SELECT * FROM doc_registry WHERE payment_invoice_id=$1 AND deleted_at IS NULL`, [b.json.id])).rows[0];
      ok('карточка реестра создана', !!doc, doc && 'doc #' + doc.id);
      if (doc) {
        ok('комментарий доехал до реестра (это описание расхода)',
          String(doc.comment_text || '').includes('Госпошлина'), String(doc.comment_text || '—'));
        ok('«Прочее» не потребовало объекта', doc.work_id === null, String(doc.work_id));
        ok('карточка не «синяя» по причине «прочее без комментария»',
          !(doc.incomplete_reasons || []).includes('no_other_comment'),
          JSON.stringify(doc.incomplete_reasons || []));
      }
    }

    console.log('\n=== 3. Смена «Прочее» → «Работы» не теряет комментарий ===');
    const c = await make('-c', 'Комментарий сохраняется при смене вида');
    if (c.json && c.json.id) {
      const patch = await api('/api/payment-invoices/' + c.json.id, {
        method: 'PATCH', body: JSON.stringify({ spend_kind: 'office', dept_code: 'it' })
      }, tok);
      ok('вид расхода изменён', patch.status === 200 && patch.json.spend_kind === 'office',
        String(patch.json && patch.json.spend_kind));
      ok('комментарий не обнулён пересохранением',
        String(patch.json.comment_text || '').includes('сохраняется'),
        String(patch.json && patch.json.comment_text || '—'));
    }
  } finally {
    for (const id of created) {
      await db.query(`DELETE FROM doc_registry WHERE payment_invoice_id=$1`, [id]).catch(() => {});
      await db.query(`DELETE FROM payment_invoices WHERE id=$1`, [id]).catch(() => {});
    }
    await db.query(`DELETE FROM suppliers WHERE name LIKE $1`, ['ООО Other V544 %']).catch(() => {});
    await db.end();
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
})().catch((e) => { console.error('CRASH:', e && e.stack ? e.stack : e); process.exit(1); });
