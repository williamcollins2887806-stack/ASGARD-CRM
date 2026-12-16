'use strict';
/**
 * verify_d560q_2026_12_13.js — постоянный набор по шести находкам ДВЕНАДЦАТОГО
 * L3-аудита (D-560q). Аудитор гонял свои репро-скрипты вне репозитория, поэтому
 * после его отчёта доказательства нечем было повторить. Здесь те же сценарии
 * зафиксированы детерминированно, без гонок, и прогоняются как регресс.
 *
 *  F1 `issue-cash` стирал `payment_comment` (причина возврата бухгалтерии).
 *  F2 SQL-барьер `issue-cash` знал только `pp_number`: наличные поверх
 *     `pp_date` / `pp_file_path` / `payment_doc_id` проходили, касса списывалась.
 *  F3 Барьеры `payByBankTransfer` (сервис) и route `pay-bank` обрывались на
 *     `pp_number` / `pp_date`: платёж поверх `pp_file_path` / `payment_doc_id`
 *     проходил, статус становился `paid`.
 *  F4 Гонка «банк + касса» по одному счёту — двойная оплата.
 *  F5 Параллельный `pay-bank` с другим № ПП — 200 «оплачено», ПП терялся.
 *  F6 Удаление файла платёжки обнуляло `payment_doc_id` оплаченного счёта.
 *
 * F4/F5/F6 дублируются здесь намеренно: их же гоняет `_stress_pay_races.js`,
 * но там раунды случайны по таймингу, а регресс должен быть повторяемым.
 *
 * Клон asgard_crm_clone + двойник :3100. Строки за собой удаляет, кассу
 * компенсирует одним снимком баланса.
 */
const path = require('path');
try { require('dotenv').config({ path: path.join(process.cwd(), '.env') }); } catch (_) { }
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const BASE = process.env.CLONE_BASE || 'http://127.0.0.1:3100';
const DB_URL = process.env.CLONE_DB || 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_clone';
const SECRET = process.env.JWT_SECRET || 'asgard-jwt-secret-2026';
const pool = new Pool({ connectionString: DB_URL });
const q = (s, p) => pool.query(s, p);

let PASS = 0, FAIL = 0;
const ok = (n, e) => { PASS++; console.log('PASS  | ' + n + '\n        ' + e); };
const bad = (n, e) => { FAIL++; console.log('FAIL  | ' + n + '\n        ' + e); };

async function call(method, url, token, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: Object.assign({ 'content-type': 'application/json' }, token ? { authorization: 'Bearer ' + token } : {}),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch (_) { data = { raw: text.slice(0, 200) }; }
  return { status: res.status, data };
}

const USERS = {};
const tok = (u) => jwt.sign({ id: u.id, role: u.role, name: u.name, login: u.name }, SECRET, { expiresIn: '2h' });

async function loadUsers() {
  const pick = async (roles) => (await q(
    `SELECT id, role, name FROM users WHERE is_active=true AND role = ANY($1::text[]) ORDER BY id LIMIT 1`, [roles])).rows[0];
  USERS.proc = await pick(['PROC', 'PM', 'OFFICE_MANAGER']);
  USERS.buh = await pick(['BUH', 'BUH_MAIN', 'ACCOUNTANT']);
  USERS.dir = await pick(['DIRECTOR_GEN', 'DIRECTOR']);
}

let seq = 0;
async function mkInvoice(tag, amount) {
  seq++;
  return (await q(
    `INSERT INTO payment_invoices
       (supplier_name, amount, created_by, status, payment_status, submitted_at, line_items_json)
     VALUES ($1,$2,$3,'pending_payment','pending_payment',NOW(),$4::jsonb) RETURNING id`,
    ['D560Q-' + tag + '-' + seq + '-' + Math.random().toString(36).slice(2, 6), amount,
      USERS.proc.id, JSON.stringify([{ name: 'Позиция', quantity: 1, unit_price: amount, sum: amount }])])).rows[0].id;
}

async function mkDoc(tag) {
  seq++;
  return (await q(
    `INSERT INTO documents (filename, original_name, download_url, type, size, uploaded_by)
     VALUES ($1,$2,$3,'other',10,$4) RETURNING id`,
    ['d560q-' + tag + '-' + seq + '.pdf', 'd560q.pdf',
      '/uploads/payment-invoices/d560q-' + tag + '-' + seq + '.pdf', USERS.proc.id])).rows[0].id;
}

const cash = async () => parseFloat((await q(
  'SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount);

const created = [];
const docs = [];

async function main() {
  await loadUsers();
  if (!USERS.buh || !USERS.dir) throw new Error('нет пользователя BUH/DIRECTOR в клоне');
  const t = { proc: tok(USERS.proc), buh: tok(USERS.buh), dir: tok(USERS.dir) };
  /* D-560r (13.12.2026): та же защита, что в verify_d560p — касса клона могла
     остаться «просевшей» от чужого прогона, и проверки выдачи наличных падали
     бы с HTTP 400 «недостаточно средств», маскируясь под дефект оплаты. */
  const CASH_BASE = Number(process.env.CASH_BASE || 662300);
  const cashNow = await cash();
  if (cashNow < CASH_BASE - 0.01) {
    await q(`INSERT INTO cash_balance_log(amount, change_amount, change_type, description)
             VALUES ($1,$2,'audit_restore','D-560q: касса клона подтянута к базовому балансу перед прогоном')`,
      [CASH_BASE, Math.round((CASH_BASE - cashNow) * 100) / 100]);
    console.log('касса клона была ' + cashNow.toFixed(2) + ' → подтянута к ' + CASH_BASE.toFixed(2) + '\n');
  }
  const startCash = await cash();
  console.log('касса на старте: ' + startCash.toFixed(2) + '\n');

  // ══ F1: выдача наличных не стирает причину возврата ═══════════════════════
  {
    // Счёт стоит у директора: бухгалтерия задаёт вопрос, директор согласует,
    // бухгалтерия выдаёт наличные БЕЗ комментария.
    const id = (await q(
      `INSERT INTO payment_invoices
         (supplier_name, amount, created_by, status, payment_status, submitted_at, line_items_json)
       VALUES ($1,100,$2,'awaiting_dir','pending_payment',NOW(),$3::jsonb) RETURNING id`,
      ['D560Q-F1-' + (++seq) + '-' + Math.random().toString(36).slice(2, 6),
        USERS.proc.id, JSON.stringify([{ name: 'Позиция', quantity: 1, unit_price: 100, sum: 100 }])])).rows[0].id;
    created.push(id);
    const ask = await call('POST', `/api/approval/payment_invoices/${id}/question`, t.buh,
      { comment: 'Вопрос бухгалтерии: сверьте ИНН поставщика с договором' });
    const afterAsk = (await q('SELECT payment_comment FROM payment_invoices WHERE id=$1', [id])).rows[0];
    const appr = await call('POST', `/api/approval/payment_invoices/${id}/approve`, t.dir, {});
    const iss = await call('POST', `/api/approval/payment_invoices/${id}/issue-cash`, t.buh,
      { amount: 100, comment: '' });
    const after = (await q('SELECT payment_comment, payment_status FROM payment_invoices WHERE id=$1', [id])).rows[0];
    const kept = String(after.payment_comment || '').includes('сверьте ИНН поставщика');
    if (ask.status === 200 && appr.status === 200 && iss.status === 200 && kept) {
      ok('F1 выдача наличных сохраняет вопрос/причину бухгалтерии',
        'комментарий до="' + String(afterAsk.payment_comment || '').slice(0, 60)
        + '…", после="' + String(after.payment_comment || '').slice(0, 90) + '…"');
    } else {
      bad('F1 выдача наличных стёрла комментарий бухгалтерии',
        'question=' + ask.status + ' approve=' + appr.status + ' issue-cash=' + iss.status
        + '; payment_comment="' + String(after.payment_comment || '').slice(0, 120) + '"');
    }
  }

  // ══ F2: наличные поверх уже проведённого платежа ══════════════════════════
  // Три состояния, каждое — самостоятельный признак факта денег.
  for (const [tag, patch, label] of [
    ['F2a', "pp_date='2026-12-01'", 'заполнена дата ПП'],
    ['F2b', "pp_file_path='/uploads/pp/f2b.pdf'", 'приложен файл платёжки'],
    ['F2c', null, 'привязан платёжный документ (payment_doc_id)'],
  ]) {
    const id = await mkInvoice(tag, 100); created.push(id);
    let docId = null;
    if (patch) {
      await q(`UPDATE payment_invoices SET ${patch} WHERE id=$1`, [id]);
    } else {
      docId = await mkDoc(tag); docs.push(docId);
      await q('UPDATE payment_invoices SET payment_doc_id=$2 WHERE id=$1', [id, docId]);
    }
    const before = await cash();
    const r = await call('POST', `/api/approval/payment_invoices/${id}/issue-cash`, t.buh,
      { amount: 100, comment: tag });
    const after = await cash();
    const row = (await q('SELECT payment_status, cash_issued_amount FROM payment_invoices WHERE id=$1', [id])).rows[0];
    if (r.status === 409 && Math.abs(after - before) < 0.01) {
      ok(`F2 ${tag} наличные не выдаются, когда ${label}`,
        'HTTP 409 ' + (r.data && r.data.code) + '; касса ' + before + ' → ' + after
        + '; payment_status=' + row.payment_status);
    } else {
      bad(`F2 ${tag} наличные прошли поверх следа денега (${label})`,
        'HTTP ' + r.status + '; касса ' + before + ' → ' + after
        + '; payment_status=' + row.payment_status + '; выдано=' + row.cash_issued_amount);
    }
  }

  // ══ F3: банковский платёж поверх следа денег ══════════════════════════════
  for (const [tag, patch, label] of [
    ['F3a', "pp_file_path='/uploads/pp/f3a.pdf'", 'приложен файл платёжки'],
    ['F3b', null, 'привязан платёжный документ (payment_doc_id)'],
    ['F3c', "pp_date='2026-12-02'", 'заполнена дата ПП'],
  ]) {
    const id = await mkInvoice(tag, 100); created.push(id);
    let docId = null;
    if (patch) {
      await q(`UPDATE payment_invoices SET ${patch} WHERE id=$1`, [id]);
    } else {
      docId = await mkDoc(tag); docs.push(docId);
      await q('UPDATE payment_invoices SET payment_doc_id=$2 WHERE id=$1', [id, docId]);
    }
    const r = await call('POST', `/api/payment-invoices/${id}/pay-bank`, t.buh,
      { pp_number: 'ПП-' + tag, pp_date: '2026-12-13' });
    const row = (await q('SELECT status, payment_status, pp_number FROM payment_invoices WHERE id=$1', [id])).rows[0];
    const clean = String(row.status) !== 'paid' && String(row.payment_status) !== 'paid';
    if (r.status === 409 && clean) {
      ok(`F3 ${tag} банковский платёж отклонён, когда ${label}`,
        'HTTP 409 ' + (r.data && r.data.code) + '; в БД ' + row.status + '/' + row.payment_status);
    } else {
      bad(`F3 ${tag} банковский платёж прошёл поверх следа денег (${label})`,
        'HTTP ' + r.status + '; в БД ' + row.status + '/' + row.payment_status + '; ПП=' + row.pp_number);
    }
  }

  // ══ F3d: барьер сервиса (payByBankTransfer) — вызов в обход маршрута ══════
  {
    const id = await mkInvoice('F3d', 100); created.push(id);
    await q(`UPDATE payment_invoices SET pp_file_path='/uploads/pp/f3d.pdf' WHERE id=$1`, [id]);
    let code = null;
    try {
      const svc = require(path.join(process.cwd(), 'src/services/approvalService.js'));
      await svc.payByBankTransfer(pool, {
        entityType: 'payment_invoices', entityId: id,
        actor: { id: USERS.buh.id, role: USERS.buh.role },
        ppNumber: 'ПП-F3d', ppDate: '2026-12-13', comment: 'F3d'
      });
    } catch (e) { code = e.code || e.message; }
    const row = (await q('SELECT status, payment_status FROM payment_invoices WHERE id=$1', [id])).rows[0];
    const clean = String(row.status) !== 'paid' && String(row.payment_status) !== 'paid';
    if (code && clean) {
      ok('F3d сервис payByBankTransfer сам держит барьер (в обход маршрута)',
        'отказ code=' + code + '; в БД ' + row.status + '/' + row.payment_status);
    } else {
      bad('F3d сервис payByBankTransfer пропустил платёж поверх следа денег',
        'отказ=' + code + '; в БД ' + row.status + '/' + row.payment_status);
    }
  }

  // ══ F4: банк и касса одновременно ═════════════════════════════════════════
  {
    const ROUNDS = 8;
    let double200 = 0, cashWrong = 0;
    const samples = [];
    for (let i = 0; i < ROUNDS; i++) {
      const id = await mkInvoice('F4', 100); created.push(id);
      const before = await cash();
      const [bank, cashRes] = await Promise.all([
        call('POST', `/api/payment-invoices/${id}/pay-bank`, t.buh,
          { pp_number: 'ПП-F4-' + i + '-' + Date.now(), pp_date: '2026-12-13' }),
        call('POST', `/api/approval/payment_invoices/${id}/issue-cash`, t.buh,
          { amount: 100, comment: 'F4 касса ' + i })
      ]);
      const after = await cash();
      const row = (await q('SELECT status, payment_status, pp_number FROM payment_invoices WHERE id=$1', [id])).rows[0];
      if (bank.status === 200 && cashRes.status === 200) {
        double200++;
        if (samples.length < 3) samples.push('#' + id + ' ' + JSON.stringify(row));
      }
      if (cashRes.status === 200 && Math.abs((before - after) - 100) > 0.01) cashWrong++;
      if (cashRes.status !== 200 && Math.abs(after - before) > 0.01) cashWrong++;
    }
    if (double200 === 0 && cashWrong === 0) {
      ok('F4 банк и касса одновременно: двойной оплаты нет, касса сходится',
        'раундов ' + ROUNDS + ', двойных 0, расхождений кассы 0');
    } else {
      bad('F4 двойная оплата банк+касса', 'раундов ' + ROUNDS + ', двойных ' + double200
        + ', расхождений кассы ' + cashWrong + (samples.length ? '; ' + samples.join(' | ') : ''));
    }
  }

  // ══ F5: параллельные pay-bank с разными № ПП ══════════════════════════════
  {
    const ROUNDS = 4;
    let lostPp = 0, multiReal = 0;
    const samples = [];
    for (let r = 0; r < ROUNDS; r++) {
      const id = await mkInvoice('F5', 100); created.push(id);
      const nums = [0, 1, 2, 3].map((i) => 'ПП-F5-' + r + '-' + i);
      const res = await Promise.all(nums.map((n) => call('POST', `/api/payment-invoices/${id}/pay-bank`, t.buh,
        { pp_number: n, pp_date: '2026-12-13' })));
      const row = (await q('SELECT pp_number FROM payment_invoices WHERE id=$1', [id])).rows[0];
      const real = res.map((x, i) => ({ i, s: x.status, d: x.data }))
        .filter((x) => x.s === 200 && !(x.d && x.d.already === true));
      if (real.length > 1) multiReal++;
      for (const w of real) {
        if (String(row.pp_number || '').trim() !== nums[w.i]) {
          lostPp++;
          if (samples.length < 3) samples.push('200 с ' + nums[w.i] + ', в БД ' + row.pp_number);
        }
      }
    }
    if (multiReal === 0 && lostPp === 0) {
      ok('F5 параллельные pay-bank: реальный успех один, № ПП не теряется',
        'раундов ' + ROUNDS + ', потерь 0');
    } else {
      bad('F5 ложный успех pay-bank / потеря № ПП',
        'раундов ' + ROUNDS + ', нескольких реальных ' + multiReal + ', потерь ' + lostPp
        + (samples.length ? '; ' + samples.join(' | ') : ''));
    }
  }

  // ══ F6: удаление файла платёжки не обнуляет ссылку ════════════════════════
  {
    const id = await mkInvoice('F6', 100); created.push(id);
    const doc = await mkDoc('F6'); docs.push(doc);
    await q(`UPDATE payment_invoices
                SET status='paid', payment_status='paid', payment_method='bank_transfer',
                    pp_number='ПП-F6', pp_date=NOW(), payment_doc_id=$2
              WHERE id=$1`, [id, doc]);
    const del = await call('DELETE', `/api/files/${doc}`, t.proc);
    const after = (await q('SELECT payment_doc_id, pp_number, pp_date FROM payment_invoices WHERE id=$1', [id])).rows[0];
    if (del.status === 409 && Number(after.payment_doc_id) === Number(doc)) {
      ok('F6 удаление файла платёжки заблокировано, ссылка цела',
        'DELETE → 409 ' + (del.data && del.data.code) + '; payment_doc_id=' + after.payment_doc_id
        + '; ПП=' + after.pp_number);
    } else {
      bad('F6 удаление файла стёрло платёжную ссылку',
        'DELETE → ' + del.status + '; payment_doc_id=' + after.payment_doc_id
        + ' (было ' + doc + '); ПП=' + after.pp_number);
    }
  }

  // ══ уборка ════════════════════════════════════════════════════════════════
  let cleanupErr = 0;
  for (const id of created) {
    try {
      await q('UPDATE payment_invoices SET payment_doc_id=NULL WHERE id=$1', [id]);
      const d = await q('DELETE FROM payment_invoices WHERE id=$1', [id]);
      if (!d.rowCount) { cleanupErr++; console.log('        уборка: счёт #' + id + ' не удалён'); }
    } catch (e) { cleanupErr++; console.log('        уборка #' + id + ': ' + e.message); }
  }
  for (const d of docs) {
    await q('UPDATE payment_invoices SET payment_doc_id=NULL WHERE payment_doc_id=$1', [d]).catch(() => null);
    await q('DELETE FROM documents WHERE id=$1', [d]).catch(() => null);
  }
  const endCash = await cash();
  /* D-560r: цель восстановления — базовый баланс клона, а не `startCash`.
     `startCash` уже мог быть просевшим, и «компенсация к нему» закрепляла утечку. */
  const delta = Math.round((CASH_BASE - endCash) * 100) / 100;
  if (delta !== 0) {
    await q(`INSERT INTO cash_balance_log(amount, change_amount, change_type, description)
             VALUES ($1,$2,'audit_restore','D-560q: касса клона возвращена к базовому балансу')`, [CASH_BASE, delta]);
  }
  const left = (await q(`SELECT count(*)::int n FROM payment_invoices WHERE supplier_name LIKE 'D560Q-%'`)).rows[0].n;
  const finalCash = await cash();
  if (cleanupErr === 0 && left === 0 && Math.abs(finalCash - CASH_BASE) < 0.01) {
    PASS++; console.log('PASS  | уборка: счета удалены, касса ' + CASH_BASE.toFixed(2) + ' восстановлена');
  } else {
    FAIL++; console.log('FAIL  | уборка неполная: ошибок ' + cleanupErr + ', осталось ' + left
      + ', касса ' + finalCash.toFixed(2) + ' (база ' + CASH_BASE.toFixed(2) + ')');
  }

  console.log('\n──────────────────────────────────────────────');
  console.log('PASS=' + PASS + '  FAIL=' + FAIL);
  await pool.end();
  process.exit(FAIL ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
