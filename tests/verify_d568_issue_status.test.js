'use strict';
/**
 * verify_d568_issue_status.test.js — D-568 FAIL-1: коды ответа PUT /api/cash/:id/issue.
 *
 * ── Что проверяем ────────────────────────────────────────────────────────────
 * Три разных состояния заявки должны давать три РАЗНЫХ ответа, потому что
 * бухгалтеру нужно разное действие:
 *
 *   approved            → 200, деньги выданы
 *   уже выдана (money_issued/received/reporting/closed) → 409 «уже выдана»
 *   не согласована (pending/rejected/…)                 → 400 «только согласованные»
 *
 * До правки повторная выдача отдавала 400 — тот же ответ, что и «не
 * согласована», и бухгалтер не понимал, что деньги уже выданы.
 *
 * Требует двойник на :3100 (клон asgard_crm_clone).
 *   node tests/verify_d568_issue_status.test.js
 */
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const BASE = 'http://127.0.0.1:3100';
const SECRET = process.env.JWT_SECRET || 'asgard-jwt-secret-2026';
const CS = 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_clone';
const pool = new Pool({ connectionString: CS, max: 6 });
const q = (s, p) => pool.query(s, p);

let PASS = 0, FAIL = 0;
const fails = [];
const ok = (n, d) => { PASS++; console.log('  PASS | ' + n + ' :: ' + d); };
const bad = (n, d) => { FAIL++; fails.push(n + ' :: ' + d); console.log('  FAIL | ' + n + ' :: ' + d); };

async function call(method, url, token, body) {
  const r = await fetch(BASE + url, {
    method,
    headers: Object.assign({ 'content-type': 'application/json' }, token ? { authorization: 'Bearer ' + token } : {}),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  let d = null; try { d = t ? JSON.parse(t) : null; } catch (_) { d = { raw: t.slice(0, 200) }; }
  return { status: r.status, data: d };
}
const tk = (u) => jwt.sign({ id: u.id, role: u.role, name: u.name, login: u.login }, SECRET, { expiresIn: '2h' });
const byId = async () => Number((await q('SELECT amount FROM cash_balance_log ORDER BY id DESC LIMIT 1')).rows[0].amount);
const setCash = async (v, tag) => q(
  `INSERT INTO cash_balance_log (amount, change_amount, change_type, description)
   VALUES ($1, $2, 'audit_test', $3)`, [v, v - (await byId()), tag]);

(async () => {
  const h = await call('GET', '/api/health').catch(() => null);
  if (!h || h.status !== 200) { console.error('двойник :3100 не отвечает'); process.exit(2); }

  const buh = (await q(`SELECT id,role,name,login FROM users WHERE role='BUH' AND is_active ORDER BY id LIMIT 1`)).rows[0];
  const admin = (await q(`SELECT id,role,name,login FROM users WHERE role='ADMIN' AND is_active ORDER BY id LIMIT 1`)).rows[0];
  const tBuh = tk(buh), tAdmin = tk(admin);

  const baseRow = (await q('SELECT id, amount FROM cash_balance_log ORDER BY id DESC LIMIT 1')).rows[0];
  const BASE_AMOUNT = Number(baseRow.amount);
  console.log('исходный остаток: ' + BASE_AMOUNT + ' (id=' + baseRow.id + ')\n');

  const reqIds = [];
  const mkReq = async (amount, status, tag) => {
    const r = (await q(
      `INSERT INTO cash_requests (user_id, amount, purpose, status, category)
       VALUES ($1,$2,$3,$4,'other') RETURNING id`,
      [buh.id, amount, 'D568ISSUE-' + tag + '-' + process.pid, status])).rows[0].id;
    reqIds.push(r);
    return r;
  };

  try {
    // ── 1. Согласованная заявка: 200 ───────────────────────────────
    console.log('=== 1. approved → 200, деньги выданы ===');
    await setCash(1000, 'D568ISSUE start');
    const r1 = await mkReq(300, 'approved', 'ok');
    const a = await call('PUT', `/api/cash/${r1}/issue`, tAdmin, {});
    const after1 = await byId();
    if (a.status === 200 && Math.abs(after1 - 700) < 0.005) ok('approved → 200, касса 1000 → 700', 'HTTP ' + a.status);
    else bad('approved → 200, касса 1000 → 700', 'HTTP ' + a.status + ', касса ' + after1);

    // ── 2. ПОВТОР по той же заявке: 409, касса не двигается ────────
    console.log('\n=== 2. повтор по уже выданной → 409 (это FAIL-1 верификатора) ===');
    const b = await call('PUT', `/api/cash/${r1}/issue`, tAdmin, {});
    const after2 = await byId();
    if (b.status === 409) ok('повтор по выданной → 409', 'HTTP 409, ' + JSON.stringify(b.data).slice(0, 110));
    else bad('повтор по выданной → 409', 'HTTP ' + b.status + ' ' + JSON.stringify(b.data).slice(0, 140));
    if (Math.abs(after2 - after1) < 0.005) ok('повтор не двигает кассу', 'осталась ' + after2);
    else bad('повтор не двигает кассу', 'было ' + after1 + ', стало ' + after2);

    // ── 3. Все статусы «уже выдана» дают 409 ───────────────────────
    console.log('\n=== 3. каждый статус «уже выдана» → 409 ===');
    for (const st of ['money_issued', 'received', 'reporting', 'closed']) {
      const id = await mkReq(100, st, 'st-' + st);
      const r = await call('PUT', `/api/cash/${id}/issue`, tAdmin, {});
      if (r.status === 409) ok('статус ' + st + ' → 409', 'HTTP 409');
      else bad('статус ' + st + ' → 409', 'HTTP ' + r.status + ' ' + JSON.stringify(r.data).slice(0, 100));
    }

    // ── 4. Не согласована: 400, а не 409 ───────────────────────────
    console.log('\n=== 4. не согласована → 400 (не путать с 409) ===');
    for (const st of ['pending', 'rejected']) {
      const id = await mkReq(100, st, 'st-' + st);
      const r = await call('PUT', `/api/cash/${id}/issue`, tAdmin, {});
      if (r.status === 400) ok('статус ' + st + ' → 400', 'HTTP 400');
      else bad('статус ' + st + ' → 400', 'HTTP ' + r.status + ' ' + JSON.stringify(r.data).slice(0, 100));
    }

    // ── 5. Тот же контракт для BUH ─────────────────────────────────
    console.log('\n=== 5. контракт не зависит от роли (BUH) ===');
    const id5 = await mkReq(100, 'money_issued', 'buh');
    const r5 = await call('PUT', `/api/cash/${id5}/issue`, tBuh, {});
    if (r5.status === 409) ok('BUH: выданная → 409', 'HTTP 409');
    else bad('BUH: выданная → 409', 'HTTP ' + r5.status);

    // ── 5b. ТЕЛО 409 одинаково и в гонке ───────────────────────────
    // Верификатор 2-го раунда: последовательный путь отдавал code=already_issued,
    // а гоночный (ловушка __already_issued__) — голый {error}. Клиент, который
    // ветвится по code, в гонке его не получал.
    console.log('\n=== 5b. тело 409 в гонке содержит code ===');
    await setCash(1000, 'D568ISSUE race');
    const idRace = await mkReq(300, 'approved', 'race');
    const race = await Promise.all(Array.from({ length: 6 }, () =>
      call('PUT', `/api/cash/${idRace}/issue`, tAdmin, {})));
    const codes = race.map((r) => r.status);
    const ok200 = codes.filter((c) => c === 200).length;
    const c409 = race.filter((r) => r.status === 409);
    console.log('  коды: ' + JSON.stringify(codes) + '; 409 с телом: ' + JSON.stringify(c409.map((r) => r.data && r.data.code)));
    if (ok200 === 1) ok('в гонке ровно одна выдача', '200 ×' + ok200);
    else bad('в гонке ровно одна выдача', '200 ×' + ok200 + ' из ' + codes.length);
    if (c409.length > 0 && c409.every((r) => r.data && r.data.code === 'already_issued')) {
      ok('каждый 409 в гонке несёт code=already_issued', c409.length + ' ответов, все с code');
    } else {
      bad('каждый 409 в гонке несёт code=already_issued',
        'без code: ' + JSON.stringify(c409.filter((r) => !(r.data && r.data.code === 'already_issued')).map((r) => r.data)));
    }

    // ── 6. Нехватка средств остаётся 400 insufficient_balance ──────
    console.log('\n=== 6. нехватка средств → 400 insufficient_balance ===');
    await setCash(500, 'D568ISSUE low');
    const id6 = await mkReq(5000, 'approved', 'low');
    const r6 = await call('PUT', `/api/cash/${id6}/issue`, tAdmin, {});
    if (r6.status === 400 && r6.data && r6.data.code === 'insufficient_balance') {
      ok('нехватка → 400 insufficient_balance', 'касса ' + (await byId()));
    } else {
      bad('нехватка → 400 insufficient_balance', 'HTTP ' + r6.status + ' ' + JSON.stringify(r6.data).slice(0, 140));
    }
  } finally {
    console.log('\n=== cleanup ===');
    try {
      if (reqIds.length) {
        await q('DELETE FROM cash_balance_log WHERE related_request_id = ANY($1::int[])', [reqIds]);
        await q('DELETE FROM cash_requests WHERE id = ANY($1::int[])', [reqIds]);
      }
      await q(`DELETE FROM cash_balance_log WHERE change_type='audit_test'`);
      const cur = await byId();
      if (Math.abs(cur - BASE_AMOUNT) > 0.005) {
        await q(`INSERT INTO cash_balance_log (amount, change_amount, change_type, description)
                 VALUES ($1,$2,'audit_restore',$3)`,
          [BASE_AMOUNT, BASE_AMOUNT - cur, 'D568ISSUE: касса возвращена к снимку ' + BASE_AMOUNT]);
      }
      const left = (await q(`SELECT count(*)::int c FROM cash_requests WHERE purpose LIKE 'D568ISSUE-%'`)).rows[0].c;
      const fin = await byId();
      console.log('  заявок осталось: ' + left + '; касса: ' + fin + ' (ожидалось ' + BASE_AMOUNT + ')');
      if (left === 0 && Math.abs(fin - BASE_AMOUNT) < 0.005) ok('уборка', 'чисто, касса ' + fin);
      else bad('уборка', 'заявок=' + left + ', касса=' + fin);
    } catch (e) {
      bad('уборка', e.message);
    }
    await pool.end();
    console.log('\n──────────────────────────────────────');
    console.log('  PASS: ' + PASS + '   FAIL: ' + FAIL);
    if (fails.length) { console.log('--- FAILS ---'); fails.forEach((f) => console.log(' * ' + f)); }
    console.log(FAIL === 0 ? '  ИТОГ: D-568 ISSUE-STATUS OK' : '  ИТОГ: D-568 ISSUE-STATUS ПРОВАЛ');
    process.exit(FAIL ? 1 : 0);
  }
})();
