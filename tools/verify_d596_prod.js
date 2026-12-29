/**
 * Post-deploy проверка D-596 на проде (read-only, без записи):
 *  - GET /api/works/424/receipt-plans — сводка: договор/получено/осталось/план
 *  - GET /api/works/424/financial-summary — received=14 626 621,24; дебиторка; план поступлений
 *  - GET /api/works/424/addenda — 200, главная сумма = contract_value
 *  - static: pm_works.js / work_report.js / contracts.js содержат маркеры, shell 20.28.1166
 *
 * Запуск: node tools/verify_d596_prod.js
 */
'use strict';
const https = require('https');

const BASE = 'https://asgard-crm.ru';

function req(method, path, body, token) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const u = new URL(BASE + path);
    const r = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(token ? { Authorization: 'Bearer ' + token } : {})
      },
      timeout: 20000
    }, (res) => {
      let b = '';
      res.on('data', (d) => b += d);
      res.on('end', () => {
        let j = null; try { j = JSON.parse(b); } catch (_) {}
        resolve({ status: res.statusCode, body: j, text: b });
      });
    });
    r.on('error', (e) => resolve({ status: 0, body: null, text: String(e) }));
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, text: 'timeout' }); });
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  let pass = 0, fail = 0;
  const ok = (n, c, ev) => { if (c) { pass++; console.log('  PASS ' + n); } else { fail++; console.log('  FAIL ' + n + (ev ? ' — ' + ev : '')); } };

  const login = process.env.PROD_LOGIN || 'admin';
  const passw = process.env.PROD_PASSWORD;
  let token = null;
  if (passw) {
    const lr = await req('POST', '/api/auth/login', { login, password: passw });
    ok('login', lr.status === 200 && !!lr.body?.token, 'status=' + lr.status + ' ' + lr.text.slice(0, 120));
    token = lr.body?.token;
    if (lr.body?.status === 'need_pin') {
      console.log('  NOTE: нужен PIN — пропускаю API-часть, проверяю статику');
      token = null;
    }
  } else {
    console.log('  NOTE: PROD_PASSWORD не задан — только статическая часть');
  }

  if (token) {
    const rp = await req('GET', '/api/works/424/receipt-plans', null, token);
    ok('GET receipt-plans 200', rp.status === 200, 'status=' + rp.status + ' ' + rp.text.slice(0, 160));
    const b = rp.body || {};
    ok('plans_sum = 35 128 782,88', Math.abs(Number(b.plans_sum) - 35128782.88) < 0.02, 'got ' + b.plans_sum);
    ok('advance_received = 14 626 621,24', Math.abs(Number(b.advance_received) - 14626621.24) < 0.02, 'got ' + b.advance_received);
    ok('received_total = advance', Math.abs(Number(b.received_total) - 14626621.24) < 0.02, 'got ' + b.received_total);
    ok('plans_left = 35 128 782,88', Math.abs(Number(b.plans_left) - 35128782.88) < 0.02, 'got ' + b.plans_left);
    ok('plans 4 шт, у всех paid_amount/status', Array.isArray(b.plans) && b.plans.length === 4 && b.plans.every(x => 'paid_amount' in x && 'status' in x));

    const fin = await req('GET', '/api/works/424/financial-summary', null, token);
    ok('GET financial-summary 200', fin.status === 200, 'status=' + fin.status + ' ' + fin.text.slice(0, 160));
    const fm = fin.body || {};
    ok('received = 14 626 621,24', Math.abs(Number(fm.received) - 14626621.24) < 0.02, 'got ' + fm.received);
    ok('due_to_customer = 49 755 404,12 − 14 626 621,24', Math.abs(Number(fm.due_to_customer) - (49755404.12 - 14626621.24)) < 0.05, 'got ' + fm.due_to_customer);
    ok('receipt_plans 4', Array.isArray(fm.receipt_plans) && fm.receipt_plans.length === 4);
    ok('plan1 overdue (срок 22.12 < сегодня)', (fm.receipt_plans || [])[0]?.status === 'overdue', 'got ' + (fm.receipt_plans || [])[0]?.status);
    ok('payments.items содержит аванс из карточки', (fm.payments?.items || []).some(i => i.source === 'work_card' && Number(i.amount) > 0));
    ok('payments.items: 4 этапа как ожидаемые', (fm.payments?.items || []).filter(i => i.source === 'receipt_plan' && !i.confirmed).length === 4);

    const ad = await req('GET', '/api/works/424/addenda', null, token);
    ok('GET addenda 200', ad.status === 200, 'status=' + ad.status + ' ' + ad.text.slice(0, 160));
    ok('addenda total = contract_value', Math.abs(Number(ad.body?.total_value) - 49755404.12) < 0.05, 'got ' + ad.body?.total_value);
  }

  const idx = await req('GET', '/');
  ok('index 200', idx.status === 200);
  ok('shell 20.28.1166 в index', String(idx.text).includes('20.28.1166'));
  const pm = await req('GET', '/assets/js/pm_works.js');
  ok('pm_works.js: блок ДС', String(pm.text).includes('w_addenda_section'));
  ok('pm_works.js: сводка плана', String(pm.text).includes('w_receipt_summary'));
  ok('pm_works.js: НДС договора', String(pm.text).includes('w_vat_pct'));
  const wr = await req('GET', '/assets/js/work_report.js');
  ok('work_report.js: план поступлений', String(wr.text).includes('План поступлений'));
  const ct = await req('GET', '/assets/js/contracts.js');
  ok('contracts.js: НДС договора', String(ct.text).includes('НДС договора'));
  const sw = await req('GET', '/sw.js');
  ok('sw.js SHELL_VERSION 20.28.1166', String(sw.text).includes("SHELL_VERSION = '20.28.1166'"));

  console.log(`\nИТОГ: PASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
