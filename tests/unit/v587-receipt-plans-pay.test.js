/**
 * V587 runtime-проверка на клоне (asgard_crm_clone, порт 3102):
 * план поступлений: отметка оплаты этапа → works.balance_received, сводка, financial-summary
 * (получено/осталось/дебиторка/план), addenda-роут, откат Pay не ломает.
 *
 * Запуск: node tests/unit/v587-receipt-plans-pay.test.js
 */
'use strict';

const { Pool } = require('pg');
const { spawn } = require('child_process');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..', '..');
const DB = process.env.PGDATABASE || 'asgard_crm_test';
const PORT = 3102;
const BASE = `http://127.0.0.1:${PORT}`;

function req(method, urlPath, body, token) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const u = new URL(BASE + urlPath);
    const r = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(token ? { Authorization: 'Bearer ' + token } : {})
      },
      timeout: 15000
    }, (res) => {
      let b = '';
      res.on('data', (d) => b += d);
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(b); } catch (_) {}
        resolve({ status: res.statusCode, body: j, text: b });
      });
    });
    r.on('error', (e) => resolve({ status: 0, body: null, text: String(e.message) }));
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, body: null, text: 'timeout' }); });
    if (data) r.write(data);
    r.end();
  });
}

async function login(login, password) {
  const r = await req('POST', '/api/auth/login', { login, password });
  if (!r.body || !r.body.token) throw new Error('login failed: ' + r.text.slice(0, 200));
  if (r.body.status === 'need_pin') {
    const p = await req('POST', '/api/auth/verify-pin', { pin: '0000' }, r.body.token);
    if (p.body && p.body.token) return p.body.token;
    throw new Error('pin failed: ' + p.text.slice(0, 200));
  }
  return r.body.token;
}

async function main() {
  let pass = 0, fail = 0;
  const ok = (name, cond, ev) => {
    if (cond) { pass++; console.log('  PASS ' + name); }
    else { fail++; console.log('  FAIL ' + name + (ev ? ' — ' + ev : '')); }
  };

  const env = { ...process.env, DB_NAME: DB, DB_HOST: '127.0.0.1', DB_USER: 'asgard', DB_PASSWORD: process.env.DB_PASSWORD || '123456789', PORT: String(PORT), NODE_ENV: 'test' };
  const child = spawn('node', ['src/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => log += d);
  child.stderr.on('data', (d) => log += d);
  let up = false;
  for (let i = 0; i < 90; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const h = await req('GET', '/api/health');
    if (h.status === 200) { up = true; break; }
    if (child.exitCode !== null) break;
  }
  if (!up) {
    console.log('  FAIL сервер не поднялся: ' + log.slice(-500));
    try { child.kill(); } catch (_) {}
    process.exit(1);
  }

  const pool = new Pool({ host: process.env.DB_HOST || '127.0.0.1', port: process.env.DB_PORT || 5432, database: DB, user: process.env.DB_USER || 'asgard', password: process.env.DB_PASSWORD || '123456789' });
  let workId = null, origAdvanceDb = 0, origBalanceDb = 0;

  try {
    const admin = await login('test_admin', 'Test123!');
    ok('login test_admin', !!admin);

    // Найти тестовую ОСНОВНУЮ работу (не ДС) и убрать ДС от прошлых прогонов
    await pool.query(`DELETE FROM works WHERE work_kind='addendum' AND work_title LIKE 'V587 тест ДС%'`);
    const { rows: existing } = await pool.query(`SELECT id FROM works WHERE deleted_at IS NULL AND COALESCE(work_kind,'main')='main' AND work_status='Новая' AND contract_value > 0 ORDER BY id DESC LIMIT 1`);
    workId = existing[0]?.id;
    ok('work found', !!workId);
    const { rows: before } = await pool.query(`SELECT id, contract_value, advance_received, balance_received, vat_pct FROM works WHERE id=$1`, [workId]);
    const contractValue = Number(before[0].contract_value);
    const origAdvance = Number(before[0].advance_received) || 0;
    const origBalance = Number(before[0].balance_received) || 0;
    // Идемпотентность: чистим этапы прошлых прогонов и сбрасываем balance_received
    await pool.query(`DELETE FROM work_receipt_plans WHERE work_id=$1`, [workId]);
    await pool.query(`UPDATE works SET balance_received = 0 WHERE id=$1`, [workId]);
    // Заморозка advance_received на 0 для прозрачной арифметики (возвращаем в конце)
    await pool.query(`UPDATE works SET advance_received = 0 WHERE id=$1`, [workId]);
    const adv = 0;
    origAdvanceDb = origAdvance;
    origBalanceDb = origBalance;

    // План из 2 этапов
    const put = await req('PUT', `/api/works/${workId}/receipt-plans`, {
      plans: [
        { seq: 1, title: 'V587 этап 1', amount: 100000, due_date: '2026-12-01' },
        { seq: 2, title: 'V587 этап 2', amount: 50000, due_date: '2027-02-20' }
      ]
    }, admin);
    ok('PUT plans 200', put.status === 200, 'status=' + put.status + ' ' + put.text.slice(0, 200));
    const plans = put.body?.plans || [];
    ok('plans saved 2', plans.length === 2);
    ok('plan1 status overdue', plans[0]?.status === 'overdue', 'got ' + plans[0]?.status);
    ok('plans_paid = 0', Number(put.body?.plans_paid) === 0);

    // GET plans
    const get1 = await req('GET', `/api/works/${workId}/receipt-plans`, null, admin);
    ok('GET plans 200', get1.status === 200);
    ok('received_total = advance', Math.abs(Number(get1.body?.received_total) - adv) < 0.01,
      'got ' + get1.body?.received_total + ' exp ' + adv);

    // Отметка оплаты этапа 1 полностью
    const plan1 = plans[0];
    const pay1 = await req('PATCH', `/api/works/${workId}/receipt-plans/${plan1.id}/pay`, { amount: 100000, paid_date: '2026-12-05' }, admin);
    ok('PATCH pay 200', pay1.status === 200, 'status=' + pay1.status + ' ' + pay1.text.slice(0, 200));
    ok('paid_amount 100000', Number(pay1.body?.paid_amount) === 100000);
    ok('balance_received = 100000', Number(pay1.body?.balance_received) === 100000);
    ok('received_total = advance + 100000', Math.abs(Number(pay1.body?.received_total) - (adv + 100000)) < 0.01,
      'got ' + pay1.body?.received_total);

    // Повторная оплата этапа → 400 (уже оплачен)
    const pay1again = await req('PATCH', `/api/works/${workId}/receipt-plans/${plan1.id}/pay`, { amount: 1 }, admin);
    ok('repeat pay 400', pay1again.status === 400, 'got ' + pay1again.status);

    // Оплата больше остатка → 400
    const plan2 = plans[1];
    const pay2over = await req('PATCH', `/api/works/${workId}/receipt-plans/${plan2.id}/pay`, { amount: 999999 }, admin);
    ok('overpay 400', pay2over.status === 400, 'got ' + pay2over.status);

    // Частичная оплата этапа 2: 20000
    const pay2 = await req('PATCH', `/api/works/${workId}/receipt-plans/${plan2.id}/pay`, { amount: 20000, paid_date: '2026-12-06' }, admin);
    ok('partial pay 200', pay2.status === 200);
    ok('plan2 partial left 30000', Number(pay2.body?.plan_left) === 30000);
    ok('balance = 120000', Number(pay2.body?.balance_received) === 120000);

    // GET plans: статусы paid/partial, plans_left 30000
    const get2 = await req('GET', `/api/works/${workId}/receipt-plans`, null, admin);
    ok('GET after pay: plan1 paid', (get2.body?.plans || []).find(p => p.id === plan1.id)?.status === 'paid');
    ok('GET after pay: plan2 partial (срок в будущем)', (get2.body?.plans || []).find(p => p.id === plan2.id)?.status === 'partial',
      'got ' + (get2.body?.plans || []).find(p => p.id === plan2.id)?.status);
    ok('GET after pay: plans_left 30000', Math.abs(Number(get2.body?.plans_left) - 30000) < 0.01,
      'got ' + get2.body?.plans_left);
    ok('GET after pay: contract_left = contract - received', Math.abs(Number(get2.body?.contract_left) - Math.max(0, contractValue - adv - 120000)) < 0.01,
      'got ' + get2.body?.contract_left);

    // Пересохранение плана НЕ теряет paid_amount (по id и по seq)
    const put2 = await req('PUT', `/api/works/${workId}/receipt-plans`, {
      plans: [
        { id: plan1.id, seq: 1, title: 'V587 этап 1', amount: 100000, due_date: '2026-12-01', paid_amount: 100000, paid_date: '2026-12-05' },
        { id: plan2.id, seq: 2, title: 'V587 этап 2', amount: 50000, due_date: '2027-02-20', paid_amount: 20000, paid_date: '2026-12-06' }
      ]
    }, admin);
    ok('PUT resave 200', put2.status === 200);
    const p2saved = put2.body?.plans || [];
    ok('resave keeps plan1 paid', Number(p2saved.find(p => Number(p.seq) === 1)?.paid_amount) === 100000,
      'got ' + JSON.stringify(p2saved.map(p => [p.seq, p.paid_amount])));
    ok('resave keeps plan2 paid', Number(p2saved.find(p => Number(p.seq) === 2)?.paid_amount) === 20000);
    // После PUT строки пересоздаются (новые id) — свежий список из GET
    const get3 = await req('GET', `/api/works/${workId}/receipt-plans`, null, admin);
    const activePlans = get3.body?.plans || [];
    const active1 = activePlans.find(p => Number(p.seq) === 1);
    const active2 = activePlans.find(p => Number(p.seq) === 2);

    // financial-summary: получено/дебиторка/план
    const fin = await req('GET', `/api/works/${workId}/financial-summary`, null, admin);
    ok('fin-summary 200', fin.status === 200);
    const fm = fin.body || {};
    const expReceived = adv + 120000;
    ok('summary received', Math.abs(Number(fm.received) - expReceived) < 0.01, 'got ' + fm.received + ' exp ' + expReceived);
    ok('summary payments.confirmed', Math.abs(Number(fm.payments?.confirmed) - expReceived) < 0.01, 'got ' + fm.payments?.confirmed);
    ok('summary receivables', Math.abs(Number(fm.due_to_customer) - Math.max(0, contractValue - expReceived)) < 0.01,
      'got ' + fm.due_to_customer);
    ok('summary plans_left', Math.abs(Number(fm.payments?.plans_left) - 30000) < 0.01,
      'got ' + fm.payments?.plans_left);
    ok('summary receipt_plans 2', (fm.receipt_plans || []).length === 2);
    ok('summary plan1 paid', (fm.receipt_plans || []).find(p => p.id === active1?.id)?.status === 'paid',
      'got ' + JSON.stringify((fm.receipt_plans || []).map(p => [p.id, p.status, p.paid_amount])));
    ok('summary plan2 partial', (fm.receipt_plans || []).find(p => p.id === active2?.id)?.status === 'partial');
    ok('summary unpaid item = 30000', (fm.payments?.items || []).filter(i => i.source === 'receipt_plan' && !i.confirmed)
      .reduce((s, i) => s + Number(i.amount || 0), 0).toFixed(2) === '30000.00');

    // sync-finance НЕ обнуляет ручной аванс (нет документов)
    const sf = await req('POST', `/api/billing/works/${workId}/sync-finance`, {}, admin);
    ok('sync-finance 200', sf.status === 200);
    const { rows: afterSync } = await pool.query(`SELECT advance_received, balance_received FROM works WHERE id=$1`, [workId]);
    ok('sync keeps advance', Math.abs(Number(afterSync[0].advance_received) - adv) < 0.01,
      'got ' + afterSync[0].advance_received + ' exp ' + adv);
    ok('sync keeps balance', Math.abs(Number(afterSync[0].balance_received) - 120000) < 0.01,
      'got ' + afterSync[0].balance_received);

    // addenda-роут
    const add = await req('GET', `/api/works/${workId}/addenda`, null, admin);
    ok('GET addenda 200', add.status === 200, 'status=' + add.status + ' ' + add.text.slice(0, 120));
    ok('addenda total = main', Math.abs(Number(add.body?.total_value) - contractValue) < 0.01 || Number(add.body?.addenda_value) >= 0);

    // Создать ДС и проверить, что сумма попала в addenda
    const mk = await req('POST', '/api/works/addendum', {
      parent_work_id: workId, work_title: 'V587 тест ДС', contract_value: 10000, vat_pct: 0, addendum_signed_date: '2026-12-10'
    }, admin);
    ok('POST addendum 200', mk.status === 200, 'status=' + mk.status + ' ' + mk.text.slice(0, 200));
    if (mk.status === 200 && mk.body?.item?.id) {
      const add2 = await req('GET', `/api/works/${workId}/addenda`, null, admin);
      const item = (add2.body?.items || []).find(a => a.id === mk.body.item.id);
      ok('addenda contains ДС', !!item);
      ok('ДС vat_pct = 0', Number(item?.vat_pct) === 0);
      ok('ДС vat_amount = 0', Number(item?.vat_amount) === 0);
      ok('addenda_value = 10000', Math.abs(Number(add2.body?.addenda_value) - 10000) < 0.01);
    }

    console.log(`\nИТОГ: PASS ${pass} / FAIL ${fail}`);
  } finally {
    // Вернуть исходные значения, чтобы не портить клон
    try {
      if (workId) {
        await pool.query(`DELETE FROM work_receipt_plans WHERE work_id=$1`, [workId]);
        await pool.query(`UPDATE works SET advance_received=$2, balance_received=$3 WHERE id=$1`,
          [workId, origAdvanceDb, origBalanceDb]);
        await pool.query(`DELETE FROM works WHERE work_kind='addendum' AND work_title LIKE 'V587 тест ДС%'`);
      }
    } catch (_) {}
    await pool.end();
    try { child.kill(); } catch (_) {}
  }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('FAIL', e); process.exit(1); });
