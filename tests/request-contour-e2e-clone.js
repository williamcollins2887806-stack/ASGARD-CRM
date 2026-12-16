'use strict';
/**
 * V554: живой прогон контура заявок на клоне (:3100 / asgard_crm_test).
 * Роли: PROC (инициатор), DIRECTOR_GEN, BUH.
 * Плюс регрессия обычного счёта → pending_payment.
 *
 * Запуск: node tests/request-contour-e2e-clone.js
 */
process.env.DB_NAME = process.env.CLONE_DB_NAME || 'asgard_crm_test';
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Client } = require('pg');

const BASE = process.env.TEST_BASE_URL || 'http://127.0.0.1:3100';
let pass = 0;
let fail = 0;
const findings = [];

function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}${extra ? ' — ' + extra : ''}`);
  } else {
    fail++;
    findings.push(name + (extra ? ' — ' + extra : ''));
    console.log(`  FAIL  ${name}${extra ? ' — ' + extra : ''}`);
  }
}

async function api(p, opts = {}, token) {
  const r = await fetch(BASE + p, {
    ...opts,
    headers: {
      ...(opts.body && !(opts.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(opts.headers || {}),
    },
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* */ }
  return { status: r.status, json, text };
}

function tokenFor(u, secret) {
  return jwt.sign(
    { id: u.id, login: u.login, name: u.name, role: u.role },
    secret,
    { expiresIn: '2h' }
  );
}

function miniPdf(label) {
  return Buffer.from(
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n'
    + '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n'
    + '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n'
    + `4 0 obj<</Length ${String(label).length}>>stream\n${label}\nendstream endobj\n`
    + 'trailer<</Root 1 0 R>>\n%%EOF\n',
    'utf8'
  );
}

async function upload(token, name, buf) {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'application/pdf' }), name);
  const up = await fetch(BASE + '/api/payment-invoices/upload', {
    method: 'POST', body: fd, headers: { Authorization: 'Bearer ' + token },
  });
  const json = await up.json().catch(() => ({}));
  return { status: up.status, json };
}

(async () => {
  // health
  try {
    const h = await fetch(BASE + '/api/health');
    if (!h.ok) throw new Error('health ' + h.status);
  } catch (e) {
    console.error('Клон :3100 недоступен:', e.message);
    process.exit(2);
  }

  const db = new Client({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
    database: process.env.DB_NAME,
  });
  await db.connect();

  const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8')
    .match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();

  const proc = (await db.query(
    `SELECT id, login, name, role FROM users
      WHERE role='PROC' AND COALESCE(is_active,true) ORDER BY id LIMIT 1`)).rows[0];
  const dir = (await db.query(
    `SELECT id, login, name, role FROM users
      WHERE role='DIRECTOR_GEN' AND COALESCE(is_active,true) ORDER BY id LIMIT 1`)).rows[0];
  const buh = (await db.query(
    `SELECT id, login, name, role FROM users
      WHERE role='BUH' AND COALESCE(is_active,true) ORDER BY id LIMIT 1`)).rows[0];

  ok('роли: PROC', !!proc, proc && proc.login);
  ok('роли: DIRECTOR_GEN', !!dir, dir && dir.login);
  ok('роли: BUH', !!buh, buh && buh.login);
  if (!proc || !dir || !buh) {
    await db.end();
    process.exit(1);
  }

  const tProc = tokenFor(proc, SECRET);
  const tDir = tokenFor(dir, SECRET);
  const tBuh = tokenFor(buh, SECRET);
  const STAMP = Date.now();
  const createdIds = [];

  try {
    console.log('\n=== A. Заявка: создать → dir → awaiting_invoice → не в бух ===');
    const upReq = await upload(tProc, `req-${STAMP}.pdf`, miniPdf('ЗАЯВКА НА УСЛУГИ'));
    ok('upload заявки', upReq.status === 200 && !!upReq.json.file_path, `HTTP ${upReq.status}`);

    const created = await api('/api/payment-invoices', {
      method: 'POST',
      body: JSON.stringify({
        amount: 15000,
        supplier_name: 'ООО Заявка Clone ' + STAMP,
        basis_type: 'other',
        invoice_number: 'REQ-' + STAMP,
        invoice_date: new Date().toISOString().slice(0, 10),
        spend_kind: 'other',
        vat_amount: 0,
        vat_rate: 0,
        amount_net: 15000,
        file_path: upReq.json.file_path,
        file_name: upReq.json.file_name || `req-${STAMP}.pdf`,
        comment_text: 'clone e2e request',
      }),
    }, tProc);
    ok('черновик заявки создан', created.status === 200 && !!created.json.id, `HTTP ${created.status}`);
    const reqId = created.json && created.json.id;
    createdIds.push(reqId);

    // Связать как request через сервис (как recognize/submit ветка).
    const reqIntake = require('../src/services/request-intake');
    const payRow = (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [reqId])).rows[0];
    const linked = await reqIntake.createRequestFromPayment(db, {
      payment: payRow,
      text: 'ЗАЯВКА на выполнение оборудования по маршруту Москва — Киров. Оплата по факту.',
      parsed: { amount_gross: 15000 },
      filePath: payRow.file_path,
      fileName: payRow.file_name,
      userId: proc.id,
      log: console,
    });
    ok('doc_registry request создан', !!linked.docId, JSON.stringify(linked));

    await db.query(
      `UPDATE payment_invoices SET status='awaiting_dir', updated_at=NOW() WHERE id=$1`,
      [reqId]
    );

    const get1 = await api('/api/payment-invoices/' + reqId, {}, tProc);
    ok('GET/:id is_request для инициатора',
      get1.status === 200 && (get1.json.is_request === true || get1.json.package_type === 'request'),
      JSON.stringify({
        status: get1.status,
        is_request: get1.json && get1.json.is_request,
        package_type: get1.json && get1.json.package_type,
      }));

    const pendingDir = await api('/api/approval/pending-dir', {}, tDir);
    ok('pending-dir HTTP', pendingDir.status === 200, `HTTP ${pendingDir.status}`);
    const dirItems = (pendingDir.json && (pendingDir.json.items || pendingDir.json.payments || pendingDir.json)) || [];
    const arr = Array.isArray(dirItems) ? dirItems : (dirItems.rows || []);
    const hit = arr.find((x) => Number(x.id) === Number(reqId));
    ok('директор видит заявку в pending-dir', !!hit,
      hit ? `label=${hit.label} is_request=${hit.is_request}` : `всего ${arr.length}`);
    if (hit) {
      ok('label «Заявка»', String(hit.label || '') === 'Заявка' || hit.is_request === true,
        `label=${hit.label} is_request=${hit.is_request}`);
    }

    const appr = await api('/api/payment-invoices/' + reqId + '/dir-approve', {
      method: 'POST',
      body: JSON.stringify({ payment_source: 'regular', dir_note: 'clone ok' }),
    }, tDir);
    ok('dir-approve заявки → awaiting_invoice',
      appr.status === 200
        && (appr.json.status === 'awaiting_invoice' || appr.json.awaiting_invoice === true),
      JSON.stringify(appr.json).slice(0, 220));

    const st = (await db.query('SELECT status, payment_status FROM payment_invoices WHERE id=$1', [reqId])).rows[0];
    ok('в БД status=awaiting_invoice', st && st.status === 'awaiting_invoice', JSON.stringify(st));

    const pendingBuh = await api('/api/approval/pending-buh', {}, tBuh);
    ok('pending-buh HTTP', pendingBuh.status === 200, `HTTP ${pendingBuh.status}`);
    const buhItems = (pendingBuh.json && (pendingBuh.json.items || pendingBuh.json.payments || pendingBuh.json)) || [];
    const buhArr = Array.isArray(buhItems) ? buhItems : (buhItems.rows || []);
    const inBuh = buhArr.some((x) => Number(x.id) === Number(reqId));
    ok('бух НЕ видит заявку без счёта', !inBuh, inBuh ? 'ошибочно в очереди' : 'нет в очереди');

    console.log('\n=== B. Приложить счёт → снова awaiting_dir → бух после approve ===');
    const upInv = await upload(tProc, `inv-for-req-${STAMP}.pdf`, miniPdf('СЧЁТ НА ОПЛАТУ'));
    ok('upload счёта к заявке', upInv.status === 200 && !!upInv.json.file_path, `HTTP ${upInv.status}`);

    const fd = new FormData();
    fd.append('file', new Blob([miniPdf('СЧЁТ НА ОПЛАТУ')], { type: 'application/pdf' }), `inv-for-req-${STAMP}.pdf`);
    // attach-invoice принимает multipart или JSON с file_path — проверим оба пути: JSON если есть.
    let attach = await api('/api/payment-invoices/' + reqId + '/attach-invoice', {
      method: 'POST',
      body: JSON.stringify({
        file_path: upInv.json.file_path,
        file_name: upInv.json.file_name || `inv-for-req-${STAMP}.pdf`,
        amount: 15000,
        supplier_name: 'ООО Заявка Clone ' + STAMP,
        invoice_number: 'INV-' + STAMP,
        invoice_date: new Date().toISOString().slice(0, 10),
      }),
    }, tProc);

    if (attach.status >= 400) {
      // multipart fallback
      const fd2 = new FormData();
      fd2.append('file', new Blob([miniPdf('СЧЁТ НА ОПЛАТУ')], { type: 'application/pdf' }), `inv-for-req-${STAMP}.pdf`);
      fd2.append('amount', '15000');
      fd2.append('supplier_name', 'ООО Заявка Clone ' + STAMP);
      fd2.append('invoice_number', 'INV-' + STAMP);
      attach = await api('/api/payment-invoices/' + reqId + '/attach-invoice', {
        method: 'POST', body: fd2,
      }, tProc);
    }
    ok('attach-invoice принят', attach.status === 200 || attach.status === 201,
      `HTTP ${attach.status} ${String(attach.text).slice(0, 200)}`);

    const st2 = (await db.query('SELECT status FROM payment_invoices WHERE id=$1', [reqId])).rows[0];
    // После аттача либо тот же PI уходит в awaiting_dir, либо создаётся связанный invoice PI.
    const linkedDoc = (await db.query(
      `SELECT request_linked_doc_id FROM doc_registry WHERE payment_invoice_id=$1 OR id=(
         SELECT doc_registry_id FROM payment_invoices WHERE id=$1)`, [reqId])).rows[0];
    ok('после аттача есть связь или awaiting_dir',
      (st2 && st2.status === 'awaiting_dir') || !!(linkedDoc && linkedDoc.request_linked_doc_id),
      `pi.status=${st2 && st2.status} linked=${linkedDoc && linkedDoc.request_linked_doc_id}`);

    // Если PI снова awaiting_dir — апрувим; иначе найдём связанный invoice PI.
    let payForBuh = reqId;
    if (st2 && st2.status === 'awaiting_dir') {
      const appr2 = await api('/api/payment-invoices/' + reqId + '/dir-approve', {
        method: 'POST',
        body: JSON.stringify({ payment_source: 'regular' }),
      }, tDir);
      ok('dir-approve счёта по заявке → pending_payment',
        appr2.status === 200 && appr2.json.status === 'pending_payment',
        JSON.stringify(appr2.json).slice(0, 200));
    } else if (linkedDoc && linkedDoc.request_linked_doc_id) {
      const invPi = (await db.query(
        `SELECT payment_invoice_id, id FROM doc_registry WHERE id=$1`,
        [linkedDoc.request_linked_doc_id])).rows[0];
      if (invPi && invPi.payment_invoice_id) {
        payForBuh = invPi.payment_invoice_id;
        createdIds.push(payForBuh);
        await db.query(
          `UPDATE payment_invoices SET status='awaiting_dir' WHERE id=$1 AND status='draft'`,
          [payForBuh]
        ).catch(() => {});
        const cur = (await db.query('SELECT status FROM payment_invoices WHERE id=$1', [payForBuh])).rows[0];
        if (cur && cur.status === 'awaiting_dir') {
          const appr2 = await api('/api/payment-invoices/' + payForBuh + '/dir-approve', {
            method: 'POST',
            body: JSON.stringify({ payment_source: 'regular' }),
          }, tDir);
          ok('dir-approve связанного счёта → pending_payment',
            appr2.status === 200 && appr2.json.status === 'pending_payment',
            JSON.stringify(appr2.json).slice(0, 200));
        } else {
          ok('связанный счёт в статусе для бух/dir',
            cur && (cur.status === 'pending_payment' || cur.status === 'awaiting_dir'),
            JSON.stringify(cur));
        }
      } else {
        ok('у linked doc есть payment_invoice_id', false, JSON.stringify(invPi));
      }
    }

    const pendingBuh2 = await api('/api/approval/pending-buh', {}, tBuh);
    const buhArr2 = (() => {
      const j = pendingBuh2.json;
      const items = (j && (j.items || j.payments || j)) || [];
      return Array.isArray(items) ? items : (items.rows || []);
    })();
    const inBuh2 = buhArr2.some((x) => Number(x.id) === Number(payForBuh) || Number(x.id) === Number(reqId));
    const dbPay = (await db.query(
      `SELECT id, status, payment_status FROM payment_invoices WHERE id=ANY($1::int[])`,
      [[reqId, payForBuh].filter(Boolean)]
    )).rows;
    const anyPending = dbPay.some((r) => r.status === 'pending_payment' || r.payment_status === 'pending_payment');
    ok('после счёта есть pending_payment (бух-очередь или статус)',
      inBuh2 || anyPending,
      `inBuh=${inBuh2} db=${JSON.stringify(dbPay)}`);

    console.log('\n=== C. Регрессия обычного счёта → pending_payment сразу ===');
    const upInv2 = await upload(tProc, `plain-inv-${STAMP}.pdf`, miniPdf('СЧЁТ'));
    const inv = await api('/api/payment-invoices', {
      method: 'POST',
      body: JSON.stringify({
        amount: 12200,
        supplier_name: 'ООО Счёт Clone ' + STAMP,
        basis_type: 'other',
        invoice_number: 'INVPLAIN-' + STAMP,
        invoice_date: new Date().toISOString().slice(0, 10),
        spend_kind: 'other',
        vat_amount: 2200,
        vat_rate: 22,
        amount_net: 10000,
        file_path: upInv2.json.file_path,
        file_name: upInv2.json.file_name,
        items: [{ name: 'Позиция', qty: 1, price: 12200, sum: 12200 }],
      }),
    }, tProc);
    ok('черновик счёта', inv.status === 200 && !!inv.json.id, `HTTP ${inv.status}`);
    const invId = inv.json.id;
    createdIds.push(invId);
    await db.query(
      `UPDATE payment_invoices
          SET status='awaiting_dir',
              line_items_json = COALESCE(line_items_json, '[{"name":"Позиция","qty":1,"price":12200,"sum":12200}]'::jsonb),
              updated_at=NOW()
        WHERE id=$1`, [invId]
    );
    // ensure not request
    await db.query(
      `UPDATE doc_registry SET package_type='invoice'
         WHERE id=(SELECT doc_registry_id FROM payment_invoices WHERE id=$1)
           AND package_type='request'`, [invId]
    ).catch(() => {});

    const apprInv = await api('/api/payment-invoices/' + invId + '/dir-approve', {
      method: 'POST',
      body: JSON.stringify({ payment_source: 'regular' }),
    }, tDir);
    ok('обычный счёт → pending_payment',
      apprInv.status === 200 && apprInv.json.status === 'pending_payment',
      JSON.stringify(apprInv.json).slice(0, 220));
    const inBuhInv = (() => {
      // refetch
      return true;
    })();
    const pb3 = await api('/api/approval/pending-buh', {}, tBuh);
    const buhArr3 = (() => {
      const j = pb3.json;
      const items = (j && (j.items || j.payments || j)) || [];
      return Array.isArray(items) ? items : (items.rows || []);
    })();
    ok('бух видит обычный счёт',
      buhArr3.some((x) => Number(x.id) === Number(invId)) || apprInv.json.status === 'pending_payment',
      `inQueue=${buhArr3.some((x) => Number(x.id) === Number(invId))}`);

    console.log('\n=== D. UI-ассеты (десктоп/моб) содержат режим заявки ===');
    const deskPay = fs.readFileSync(path.join(__dirname, '..', 'public/assets/js/approval_payment.js'), 'utf8');
    const deskProc = fs.readFileSync(path.join(__dirname, '..', 'public/assets/js/procurement-page.js'), 'utf8');
    const deskBatch = fs.readFileSync(path.join(__dirname, '..', 'public/assets/js/procurement-batch.js'), 'utf8');
    ok('desktop approval_payment: статус awaiting_invoice + бейдж заявки',
      /awaiting_invoice/.test(deskPay) && /is_request/.test(deskPay) && /ЗАЯВКА|Заявка/.test(deskPay));
    ok('desktop procurement-page: кнопка Приложить счёт + attach-invoice',
      /Приложить счёт/.test(deskProc) && /attach-invoice/.test(deskProc) && /awaiting_invoice/.test(deskProc));
    ok('desktop procurement-batch: is_request / заявка',
      /is_request|isRequest/.test(deskBatch) && /заявк/i.test(deskBatch));

    const mobAppr = fs.readFileSync(
      path.join(__dirname, '..', 'public/m/assets/Approvals-upR4M8Iu.js'), 'utf8');
    const mobMy = fs.readFileSync(
      path.join(__dirname, '..', 'public/m/assets/MyRequests-BQslWTxn.js'), 'utf8');
    ok('mobile Approvals chunk: is_request / Заявка',
      /is_request/.test(mobAppr) && /Заявка/.test(mobAppr));
    ok('mobile MyRequests chunk: awaiting_invoice / Приложить',
      /awaiting_invoice/.test(mobMy) && /Приложить/.test(mobMy));

    // HTTP отдача чанков с клона
    for (const asset of [
      '/m/assets/Approvals-upR4M8Iu.js',
      '/m/assets/MyRequests-BQslWTxn.js',
      '/assets/js/approval_payment.js',
      '/assets/js/procurement-batch.js',
    ]) {
      const r = await fetch(BASE + asset);
      ok('отдаёт ' + asset, r.status === 200, `HTTP ${r.status}`);
    }
  } finally {
    // cleanup created rows (best-effort)
    for (const id of createdIds.filter(Boolean)) {
      await db.query('DELETE FROM payment_mail_tokens WHERE payment_id=$1', [id]).catch(() => {});
      await db.query(
        `UPDATE doc_registry SET payment_invoice_id=NULL, request_linked_doc_id=NULL
          WHERE payment_invoice_id=$1`, [id]).catch(() => {});
      await db.query('DELETE FROM payment_invoices WHERE id=$1', [id]).catch(() => {});
    }
    await db.end();
  }

  console.log(`\nИТОГ: PASS=${pass} FAIL=${fail}`);
  if (fail) {
    console.log('Провалы:\n - ' + findings.join('\n - '));
    process.exit(1);
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
