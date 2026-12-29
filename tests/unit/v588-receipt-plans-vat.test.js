/**
 * V588 runtime-тест (клон asgard_crm_test, порт 3103):
 * план поступлений: НДС этапа (свой / как у работы / 0), суммы С НДС,
 * просрочка плановых этапов в графике, ДС в «осталось получить», баг id в «без срока».
 *
 * Запуск: node tests/unit/v588-receipt-plans-vat.test.js
 */
'use strict';

const { Pool } = require('pg');
const { spawn } = require('child_process');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..', '..');
const DB = process.env.PGDATABASE || 'asgard_crm_test';
const PORT = 3103;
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
  let workId = null, origVat = 20, origAdvance = 0, origBalance = 0;
  let addendumId = null;

  try {
    const admin = await login('test_admin', 'Test123!');
    ok('login', !!admin);

    // Основная тестовая работа
    await pool.query(`DELETE FROM works WHERE work_kind='addendum' AND work_title LIKE 'V588 тест ДС%'`);
    const { rows: existing } = await pool.query(`SELECT id FROM works WHERE deleted_at IS NULL AND COALESCE(work_kind,'main')='main' AND work_status='Новая' AND contract_value > 0 ORDER BY id DESC LIMIT 1`);
    workId = existing[0]?.id;
    ok('work found', !!workId);
    const { rows: before } = await pool.query(`SELECT contract_value, vat_pct, advance_received, balance_received FROM works WHERE id=$1`, [workId]);
    const contractValue = Number(before[0].contract_value);
    origVat = before[0].vat_pct != null ? Number(before[0].vat_pct) : 20;
    origAdvance = Number(before[0].advance_received) || 0;
    origBalance = Number(before[0].balance_received) || 0;

    // Чистим состояние прошлых прогонов
    await pool.query(`DELETE FROM work_receipt_plans WHERE work_id=$1`, [workId]);
    await pool.query(`UPDATE works SET advance_received = 0, balance_received = 0, vat_pct = 20 WHERE id=$1`, [workId]);

    // 1) PUT плана: этап 1 — как у работы (20%), этап 2 — свой 0% (без НДС), этап 3 — свой 10%
    const put = await req('PUT', `/api/works/${workId}/receipt-plans`, {
      plans: [
        { seq: 1, title: 'V588 этап 1', amount: 120000, due_date: '2026-12-01' },
        { seq: 2, title: 'V588 этап 2', amount: 100000, due_date: '2026-12-20', vat_pct: 0 },
        { seq: 3, title: 'V588 этап 3', amount: 110000, due_date: '2027-01-10', vat_pct: 10 }
      ]
    }, admin);
    ok('PUT plans 200', put.status === 200, 'status=' + put.status + ' ' + put.text.slice(0, 200));
    const plans = put.body?.plans || [];
    ok('3 этапа сохранены', plans.length === 3);
    const p1 = plans.find(p => Number(p.seq) === 1);
    const p2 = plans.find(p => Number(p.seq) === 2);
    const p3 = plans.find(p => Number(p.seq) === 3);
    ok('этап1: vat_pct null (как работа), eff 20', p1 && p1.vat_pct === null && Number(p1.vat_effective_pct) === 20, JSON.stringify(p1 && [p1.vat_pct, p1.vat_effective_pct]));
    ok('этап1: НДС 20% внутри 120000 = 20000', p1 && Math.abs(Number(p1.vat_amount) - 20000) < 0.02, 'got ' + p1?.vat_amount);
    ok('этап1: нетто = 100000', p1 && Math.abs(Number(p1.amount_net) - 100000) < 0.02);
    ok('этап2: vat_pct 0, НДС 0', p2 && Number(p2.vat_pct) === 0 && Number(p2.vat_amount) === 0, JSON.stringify(p2 && [p2.vat_pct, p2.vat_amount]));
    ok('этап2: нетто = 100000', p2 && Math.abs(Number(p2.amount_net) - 100000) < 0.02);
    ok('этап3: vat_pct 10, НДС = 10000', p3 && Number(p3.vat_effective_pct) === 10 && Math.abs(Number(p3.vat_amount) - 10000) < 0.02, 'got ' + p3?.vat_amount);
    ok('plans_sum = 330000 (с НДС)', Math.abs(Number(put.body?.plans_sum) - 330000) < 0.02);
    ok('plans_vat = 30000', Math.abs(Number(put.body?.plans_vat) - 30000) < 0.02, 'got ' + put.body?.plans_vat);
    ok('plans_net = 300000', Math.abs(Number(put.body?.plans_net) - 300000) < 0.02);
    ok('этап1 просрочен (01.12 < сегодня)', p1?.status === 'overdue', 'got ' + p1?.status);
    ok('plans_overdue = 220000 (этапы 1 и 2 просрочены)', Math.abs(Number(put.body?.plans_overdue) - 220000) < 0.02, 'got ' + put.body?.plans_overdue);

    // 2) GET: то же + сводка
    const get1 = await req('GET', `/api/works/${workId}/receipt-plans`, null, admin);
    ok('GET 200', get1.status === 200);
    ok('GET vat_pct работы = 20', Number(get1.body?.vat_pct) === 20);
    ok('GET total_contract = договор', Math.abs(Number(get1.body?.total_contract) - contractValue) < 0.05);
    ok('GET received_total = 0', Number(get1.body?.received_total) === 0);
    ok('GET contract_left = total_contract', Math.abs(Number(get1.body?.contract_left) - Number(get1.body?.total_contract)) < 0.05);

    // 3) Оплата этапа 1 (120000) → partial не нужен, этап закрыт; balance_received=120000
    const pay1 = await req('PATCH', `/api/works/${workId}/receipt-plans/${p1.id}/pay`, { amount: 120000, paid_date: '2026-12-05' }, admin);
    ok('PATCH pay1 200', pay1.status === 200, 'got ' + pay1.status + ' ' + pay1.text.slice(0, 150));
    ok('pay1 balance=120000', Number(pay1.body?.balance_received) === 120000);
    ok('pay1 plan status paid', pay1.body?.plan?.status === 'paid');
    ok('pay1 plans_left = 210000', Math.abs(Number(pay1.body?.plans_left) - 210000) < 0.02, 'got ' + pay1.body?.plans_left);
    ok('pay1 plans_left_vat = 10000 (только этап 3)', Math.abs(Number(pay1.body?.plans_left_vat) - 10000) < 0.02, 'got ' + pay1.body?.plans_left_vat);
    ok('pay1 received_total = 120000', Number(pay1.body?.received_total) === 120000);

    // 4) ДС без НДС: сумма 100000 → total_contract = договор + 100000, contract_left += 100000
    const mk = await req('POST', '/api/works/addendum', {
      parent_work_id: workId, work_title: 'V588 тест ДС', contract_value: 100000, vat_pct: 0, addendum_signed_date: '2026-12-10'
    }, admin);
    ok('POST addendum 200', mk.status === 200, mk.text.slice(0, 160));
    addendumId = mk.body?.item?.id || null;
    const get2 = await req('GET', `/api/works/${workId}/receipt-plans`, null, admin);
    ok('ДС попал в total_contract', Math.abs(Number(get2.body?.total_contract) - (contractValue + 100000)) < 0.05,
      'got ' + get2.body?.total_contract);
    ok('ДС в addenda_value', Math.abs(Number(get2.body?.addenda_value) - 100000) < 0.02);
    ok('contract_left = total - 120000', Math.abs(Number(get2.body?.contract_left) - (contractValue + 100000 - 120000)) < 0.05,
      'got ' + get2.body?.contract_left);
    ok('unplanned_left = total - 120000 - 210000', Math.abs(Number(get2.body?.unplanned_left) - (contractValue + 100000 - 120000 - 210000)) < 0.05,
      'got ' + get2.body?.unplanned_left);

    // 5) financial-summary: сводка с НДС и ДС, этапы с НДС
    const fin = await req('GET', `/api/works/${workId}/financial-summary`, null, admin);
    ok('fin 200', fin.status === 200);
    const rs = fin.body?.receipt_summary || {};
    ok('fin total_contract = договор + ДС', Math.abs(Number(rs.total_contract) - (contractValue + 100000)) < 0.05, 'got ' + rs.total_contract);
    ok('fin addenda_value = 100000', Math.abs(Number(rs.addenda_value) - 100000) < 0.02);
    ok('fin plans_vat = 30000', Math.abs(Number(rs.plans_vat) - 30000) < 0.02, 'got ' + rs.plans_vat);
    ok('fin receipt_plans[0] vat_amount 20000', Math.abs(Number((fin.body?.receipt_plans || [])[0]?.vat_amount) - 20000) < 0.02);
    ok('fin due_to_customer = total - получено', Math.abs(Number(fin.body?.due_to_customer) - (contractValue + 100000 - 120000)) < 0.05,
      'got ' + fin.body?.due_to_customer);
    ok('fin payments.plans_vat = 30000', Math.abs(Number(fin.body?.payments?.plans_vat) - 30000) < 0.02);

    // 6) vat_pct работы = 0 → этап без своей ставки тоже без НДС
    const setVat0 = await req('PUT', `/api/works/${workId}`, { vat_pct: 0 }, admin);
    ok('PUT work vat_pct=0', setVat0.status === 200, 'got ' + setVat0.status + ' ' + setVat0.text.slice(0, 120));
    const get3 = await req('GET', `/api/works/${workId}/receipt-plans`, null, admin);
    ok('при vat_pct работы 0 — этап1 eff 0, НДС 0', Number(get3.body?.plans?.find(p => Number(p.seq) === 1)?.vat_amount) === 0,
      'got ' + get3.body?.plans?.find(p => Number(p.seq) === 1)?.vat_amount);
    ok('этап3 свой 10% остался 10000', Math.abs(Number(get3.body?.plans?.find(p => Number(p.seq) === 3)?.vat_amount) - 10000) < 0.02);

    // 7) Валидация: НДС 150 → 400
    const badVat = await req('PUT', `/api/works/${workId}/receipt-plans`, {
      plans: [{ seq: 1, title: 'x', amount: 1000, vat_pct: 150 }]
    }, admin);
    ok('НДС 150 → 400', badVat.status === 400, 'got ' + badVat.status);

    console.log(`\nИТОГ: PASS ${pass} / FAIL ${fail}`);
  } finally {
    try {
      if (workId) {
        await pool.query(`DELETE FROM work_receipt_plans WHERE work_id=$1`, [workId]);
        await pool.query(`UPDATE works SET advance_received=$2, balance_received=$3, vat_pct=$4 WHERE id=$1`,
          [workId, origAdvance, origBalance, origVat]);
        if (addendumId) await pool.query(`DELETE FROM works WHERE id=$1`, [addendumId]);
        await pool.query(`DELETE FROM works WHERE work_kind='addendum' AND work_title LIKE 'V588 тест ДС%'`);
      }
    } catch (_) {}
    await pool.end();
    try { child.kill(); } catch (_) {}
  }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('FAIL', e); process.exit(1); });
