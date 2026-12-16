'use strict';
/**
 * 04.12.2026: «видно, кто согласовал счёт» — проверка на клоне.
 *
 * Что проверяем:
 *   1) /api/payment-invoices/my отдаёт dir_approved_name / _short / _label;
 *   2) короткое имя — «Фамилия И.О.», а не полное ФИО;
 *   3) /api/payment-invoices/batches/:id тоже отдаёт имя (директор и бухгалтерия);
 *   4) до согласования поля пустые (не показываем «Согласовано: null»).
 *
 * Запуск: DB_NAME=asgard_crm_test node tests/invoice-approver-visibility.test.js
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

// Та же логика, что на сервере (shortPersonName) — проверяем формат.
function shortName(full) {
  const s = String(full || '').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  const p = s.split(' ');
  if (p.length < 2) return s;
  const ini = p.slice(1).map((x) => String(x).charAt(0).toUpperCase()).filter(Boolean).map((c) => c + '.').join('');
  return ini ? `${p[0]} ${ini}` : p[0];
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
  const SUP = 'ООО APPROVER ' + STAMP;
  let id = null;
  let batchId = null;

  try {
    console.log('\n=== 0. Формат короткого имени ===');
    ok('«Сторожев Алексей Александрович» → «Сторожев А.А.»',
      shortName('Сторожев Алексей Александрович') === 'Сторожев А.А.',
      shortName('Сторожев Алексей Александрович'));
    ok('«Кудряшов Олег Сергеевич» → «Кудряшов О.С.»',
      shortName('Кудряшов Олег Сергеевич') === 'Кудряшов О.С.',
      shortName('Кудряшов Олег Сергеевич'));
    ok('«Админ» остаётся как есть', shortName('Админ') === 'Админ');
    ok('пусто → пусто', shortName('') === '' && shortName(null) === '');

    console.log('\n=== 1. Создаём счёт и отправляем директору ===');
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
    const fd = new FormData();
    fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'approver.pdf');
    const up = await (await fetch(BASE + '/api/payment-invoices/upload', {
      method: 'POST', body: fd, headers: { Authorization: 'Bearer ' + tok }
    })).json();

    const cr = await api('/api/payment-invoices', {
      method: 'POST',
      body: JSON.stringify({
        amount: 1234.56, supplier_name: SUP, basis_type: 'other',
        invoice_number: 'APP-' + STAMP, invoice_date: new Date().toISOString().slice(0, 10),
        spend_kind: 'other', comment_text: 'проверка автора согласования',
        file_path: up.file_path, file_name: up.file_name
      })
    }, tok);
    ok('черновик создан', cr.status === 200 && !!cr.json.id, `HTTP ${cr.status}`);
    id = cr.json.id;

    console.log('\n=== 2. ДО согласования поля пустые ===');
    const before = await api('/api/payment-invoices/my?all=1', {}, dTok);
    const b0 = ((before.json && before.json.items) || []).find((x) => Number(x.id) === Number(id));
    ok('заявка видна в /my', !!b0);
    if (b0) {
      ok('dir_approved_at пуст', !b0.dir_approved_at, String(b0.dir_approved_at));
      ok('dir_approved_label пуст', !b0.dir_approved_label, String(b0.dir_approved_label));
      ok('dir_approved_short пуст', !b0.dir_approved_short, String(b0.dir_approved_short));
    }

    const sub = await api('/api/payment-invoices/submit', { method: 'POST', body: JSON.stringify({ ids: [id] }) }, tok);
    ok('отправлен директору', (sub.json && (sub.json.submitted || []).length) === 1, `HTTP ${sub.status} ${JSON.stringify((sub.json && sub.json.skipped) || [])}`);

    // Партия — чтобы проверить второй эндпоинт.
    const bt = await api('/api/payment-invoices/batches', { method: 'POST', body: JSON.stringify({ invoice_ids: [id] }) }, tok);
    batchId = bt.json && bt.json.batch && bt.json.batch.id;

    console.log('\n=== 3. Согласуем — имя автора появляется ===');
    const appr = await api(`/api/payment-invoices/${id}/dir-approve`, {
      method: 'POST', body: JSON.stringify({ payment_source: 'regular' })
    }, dTok);
    ok('согласовано', appr.status === 200, `HTTP ${appr.status} ${appr.text.slice(0, 120)}`);

    const after = await api('/api/payment-invoices/my?all=1', {}, dTok);
    const a0 = ((after.json && after.json.items) || []).find((x) => Number(x.id) === Number(id));
    ok('заявка в /my после согласования', !!a0);
    if (a0) {
      ok('dir_approved_name = ФИО директора', a0.dir_approved_name === dir.name,
        `${a0.dir_approved_name} (ожидали ${dir.name})`);
      ok('dir_approved_short = «Фамилия И.О.»',
        a0.dir_approved_short === shortName(dir.name),
        `${a0.dir_approved_short} (ожидали ${shortName(dir.name)})`);
      ok('dir_approved_label = «Согласовано: Фамилия И.О.»',
        a0.dir_approved_label === `Согласовано: ${shortName(dir.name)}`,
        String(a0.dir_approved_label));
      ok('dir_approved_at заполнен', !!a0.dir_approved_at, String(a0.dir_approved_at));
      ok('dir_approved_role приходит', !!a0.dir_approved_role, String(a0.dir_approved_role));
    }

    console.log('\n=== 4. Партия тоже отдаёт автора (для директора и бухгалтерии) ===');
    if (batchId) {
      const bt2 = await api('/api/payment-invoices/batches/' + batchId, {}, dTok);
      const bi = ((bt2.json && bt2.json.items) || []).find((x) => Number(x.id) === Number(id));
      ok('строка партии найдена', !!bi, `HTTP ${bt2.status}`);
      if (bi) {
        ok('партия: dir_approved_name', bi.dir_approved_name === dir.name, String(bi.dir_approved_name));
        ok('партия: dir_approved_short', bi.dir_approved_short === shortName(dir.name),
          String(bi.dir_approved_short));
      }
    } else {
      ok('партия создана', false, 'batch_id не получен');
    }

    console.log('\n=== 5. Отзыв счёта стирает автора (не врём историей) ===');
    // Отзыв разрешён только из awaiting_dir; у нас уже pending_payment — ждём 409.
    const wd = await api(`/api/payment-invoices/${id}/withdraw`, { method: 'POST', body: '{}' }, tok);
    ok('согласованный счёт отозвать нельзя', wd.status === 409, `HTTP ${wd.status}`);
  } finally {
    if (id) {
      await db.query(`DELETE FROM doc_registry WHERE payment_invoice_id=$1`, [id]).catch(() => {});
      await db.query(`DELETE FROM payment_invoices WHERE id=$1`, [id]).catch(() => {});
    }
    if (batchId) await db.query(`DELETE FROM payment_batches WHERE id=$1`, [batchId]).catch(() => {});
    await db.query(`DELETE FROM suppliers WHERE name LIKE $1`, ['ООО APPROVER %']).catch(() => {});
    await db.end();
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('CRASH:', e && e.stack ? e.stack : e); process.exit(1); });
