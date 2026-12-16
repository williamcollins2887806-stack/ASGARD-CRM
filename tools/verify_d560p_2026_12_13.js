'use strict';
/**
 * verify_d560p_2026_12_13.js — проверка дефектов ОДИННАДЦАТОГО L3-аудита (D-560p).
 *
 * Четыре находки аудитора:
 *  P1  `payment_doc_id` — шестой признак денег — не входил в барьер документа:
 *      удаление/подмена файла проходили, FK обнулял ссылку, счёт удалялся.
 *  P2  `return-cash` печатал деньги: повторный возврат, возврат больше выданного,
 *      5 параллельных возвратов — все 200; касса +50 400 ₽ при выдаче 100 ₽.
 *  P3  `issue-cash` выдавал больше суммы документа (50 000 ₽ по счёту на 100 ₽).
 *  P4  После полного возврата `expense-report` проходил — двойной учёт.
 *
 * Клон asgard_crm_clone + :3100. Строки за собой удаляет, кассу компенсирует.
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
const cash = async () => parseFloat((await q(
  'SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount);

async function loadUsers() {
  const pick = async (roles) => (await q(
    `SELECT id, role, name FROM users WHERE is_active=true AND role = ANY($1::text[]) ORDER BY id LIMIT 1`, [roles])).rows[0];
  USERS.proc = await pick(['PROC', 'PM', 'OFFICE_MANAGER']);
  USERS.buh = await pick(['BUH', 'BUH_MAIN', 'ACCOUNTANT']);
  USERS.dir = await pick(['DIRECTOR_GEN', 'DIRECTOR']);
  USERS.admin = await pick(['ADMIN']);
}

let seq = 0;
async function mkInvoice(tag, amount) {
  seq++;
  return (await q(
    `INSERT INTO payment_invoices
       (supplier_name, amount, created_by, status, payment_status, submitted_at, line_items_json)
     VALUES ($1,$2,$3,'pending_payment','pending_payment',NOW(),$4::jsonb) RETURNING id`,
    ['D560P-' + tag + '-' + seq + '-' + Math.random().toString(36).slice(2, 6), amount,
      USERS.proc.id, JSON.stringify([{ name: 'Позиция', quantity: 1, unit_price: amount, sum: amount }])])).rows[0].id;
}

async function mkDoc(tag) {
  return (await q(
    `INSERT INTO documents (filename, original_name, download_url, type, size, uploaded_by)
     VALUES ($1,$2,$3,'other',10,$4) RETURNING id`,
    ['d560p-' + tag + '-' + seq + '.pdf', 'd560p.pdf', '/uploads/payment-invoices/d560p-' + tag + '-' + seq + '.pdf',
      USERS.proc.id])).rows[0].id;
}

const created = [];
const docs = [];

async function main() {
  await loadUsers();
  if (!USERS.buh || !USERS.dir) throw new Error('нет BUH/DIRECTOR в клоне');
  const t = { proc: tok(USERS.proc), buh: tok(USERS.buh), dir: tok(USERS.dir) };
  /* D-560r (13.12.2026): набор проверяет выдачу наличных, значит касса должна
     быть платёжеспособной. Раньше стартовый баланс брался «как есть»: после
     чужого упавшего прогона (или audit_d560l, убитого посередине) он уползал
     к 500 ₽, и P2/P3/P4 падали с HTTP 400 «недостаточно средств» — тест
     сообщал о дефекте оплаты там, где кончились деньги на клоне. Подтягиваем
     к базовому балансу клона; переопределяется CASH_BASE. */
  const CASH_BASE = Number(process.env.CASH_BASE || 662300);
  const cashNow = await cash();
  if (cashNow < CASH_BASE - 0.01) {
    await q(`INSERT INTO cash_balance_log(amount, change_amount, change_type, description)
             VALUES ($1,$2,'audit_restore','D-560p: касса клона подтянута к базовому балансу перед прогоном')`,
      [CASH_BASE, Math.round((CASH_BASE - cashNow) * 100) / 100]);
    console.log('касса клона была ' + cashNow.toFixed(2) + ' → подтянута к ' + CASH_BASE.toFixed(2) + '\n');
  }
  const startCash = await cash();
  console.log('касса на старте: ' + startCash.toFixed(2) + '\n');

  // ══ P1: payment_doc_id — шестой признак денег ═════════════════════════════
  {
    // P1a: оплаченный счёт — удаление файла запрещено (регресс).
    const id = await mkInvoice('P1a', 100); created.push(id);
    const doc = await mkDoc('P1a'); docs.push(doc);
    await q(`UPDATE payment_invoices SET status='paid', payment_status='paid',
                payment_method='bank_transfer', pp_number='P1A', payment_doc_id=$2 WHERE id=$1`, [id, doc]);
    const del = await call('DELETE', `/api/files/${doc}`, t.proc);
    const row = (await q('SELECT payment_doc_id FROM payment_invoices WHERE id=$1', [id])).rows[0];
    if (del.status === 409 && Number(row.payment_doc_id) === Number(doc)) {
      ok('P1a оплаченный счёт: файл удалить нельзя, ссылка цела', 'DELETE → 409; payment_doc_id=' + row.payment_doc_id);
    } else {
      bad('P1a оплаченный счёт: файл удалён', 'DELETE → ' + del.status + '; payment_doc_id=' + row.payment_doc_id);
    }

    // P1b: ГЛАВНОЕ — счёт без денежных статусов, где payment_doc_id единственный след.
    const id2 = await mkInvoice('P1b', 100); created.push(id2);
    const doc2 = await mkDoc('P1b'); docs.push(doc2);
    await q(`UPDATE payment_invoices SET payment_doc_id=$2 WHERE id=$1`, [id2, doc2]);
    const before = (await q('SELECT payment_doc_id FROM payment_invoices WHERE id=$1', [id2])).rows[0];
    const del2 = await call('DELETE', `/api/files/${doc2}`, t.proc);
    const after = (await q('SELECT payment_doc_id FROM payment_invoices WHERE id=$1', [id2])).rows[0];
    if (del2.status === 409 && Number(after.payment_doc_id) === Number(doc2)) {
      ok('P1b payment_doc_id — единственный след: файл удалить нельзя', 'DELETE → 409; ссылка цела');
    } else {
      bad('P1b payment_doc_id — единственный след: файл удалён, ссылка обнулена',
        'DELETE → ' + del2.status + '; payment_doc_id ' + before.payment_doc_id + ' → ' + after.payment_doc_id);
    }

    // P1c: прямой DELETE из documents (в обход маршрута) — держит ли триггер.
    let trigBlocked = false, trigMsg = '';
    try {
      await q('DELETE FROM documents WHERE id=$1', [doc2]);
    } catch (e) {
      trigBlocked = true; trigMsg = String(e.message).slice(0, 120);
    }
    const alive = (await q('SELECT payment_doc_id FROM payment_invoices WHERE id=$1', [id2])).rows[0];
    if (trigBlocked && Number(alive.payment_doc_id) === Number(doc2)) {
      ok('P1c триггер БД держит прямой DELETE документа платёжного счёта', trigMsg);
    } else {
      bad('P1c триггер пропустил прямой DELETE', 'blocked=' + trigBlocked + '; ссылка=' + alive.payment_doc_id);
    }

    // P1d: подмена filename через generic CRUD.
    const put = await call('PUT', `/api/data/documents/${doc2}`, t.admin || t.proc,
      { filename: 'HIJACK-' + doc2 + '.pdf' });
    const fname = (await q('SELECT filename FROM documents WHERE id=$1', [doc2])).rows[0];
    if (put.status === 409 && !String(fname.filename).startsWith('HIJACK')) {
      ok('P1d generic PUT не подменяет filename платёжного документа', 'PUT → 409; filename=' + fname.filename);
    } else {
      bad('P1d generic PUT подменил filename', 'PUT → ' + put.status + '; filename=' + fname.filename);
    }

    // P1e: прямой UPDATE filename — держит ли триггер V562.
    let updBlocked = false, updMsg = '';
    try {
      await q(`UPDATE documents SET filename='HIJACK2.pdf' WHERE id=$1`, [doc2]);
    } catch (e) { updBlocked = true; updMsg = String(e.message).slice(0, 120); }
    const fname2 = (await q('SELECT filename FROM documents WHERE id=$1', [doc2])).rows[0];
    if (updBlocked && !String(fname2.filename).startsWith('HIJACK2')) {
      ok('P1e триггер БД держит подмену filename платёжного документа', updMsg);
    } else {
      bad('P1e триггер пропустил подмену filename', 'blocked=' + updBlocked + '; filename=' + fname2.filename);
    }

    // P1f: контроль — документ без привязок удаляется штатно (с реальным файлом на диске).
    const fs = require('fs');
    const freeName = 'd560p-free-' + seq + '.txt';
    const uploadDir = path.join(process.cwd(), 'uploads');
    const freePath = path.join(uploadDir, freeName);
    let freeDoc = null;
    try {
      fs.mkdirSync(uploadDir, { recursive: true });
      fs.writeFileSync(freePath, 'probe');
      freeDoc = (await q(
        `INSERT INTO documents (filename, original_name, download_url, type, size, uploaded_by)
         VALUES ($1,$2,$3,'other',5,$4) RETURNING id`,
        [freeName, freeName, '/uploads/' + freeName, USERS.proc.id])).rows[0].id;
      docs.push(freeDoc);
      const delFree = await call('DELETE', `/api/files/${freeDoc}`, t.proc);
      const gone = (await q('SELECT id FROM documents WHERE id=$1', [freeDoc])).rowCount === 0;
      if (delFree.status === 200 && gone) {
        ok('P1f контроль: документ без привязок удаляется', 'DELETE → 200; строки в БД нет');
      } else if (delFree.status === 404) {
        // Маршрут ищет файл на диске; в клоне uploads может не быть — это не
        // дефект инварианта, но и не PASS: фиксируем как провал контроля.
        bad('P1f контроль: файл не найден на диске (404)', JSON.stringify(delFree.data).slice(0, 200));
      } else {
        bad('P1f контроль: свободный документ не удаляется',
          'DELETE → ' + delFree.status + '; строка удалена=' + gone);
      }
    } catch (e) {
      bad('P1f контроль упал', e.message);
    } finally {
      try { fs.unlinkSync(freePath); } catch (_) { /* нет файла — норм */ }
    }
  }

  // ══ P3: issue-cash не больше суммы документа ═════════════════════════════
  {
    const id = await mkInvoice('P3', 100); created.push(id);
    const before = await cash();
    const r = await call('POST', `/api/approval/payment_invoices/${id}/issue-cash`, t.buh,
      { amount: 50000, comment: 'P3 больше суммы' });
    const after = await cash();
    const row = (await q('SELECT payment_status, cash_issued_amount FROM payment_invoices WHERE id=$1', [id])).rows[0];
    if (r.status === 409 && after === before) {
      ok('P3 выдача больше суммы счёта отклонена, касса не тронута',
        'HTTP 409 ' + (r.data && r.data.code) + '; касса ' + before + ' → ' + after);
    } else {
      bad('P3 выдача больше суммы счёта прошла', 'HTTP ' + r.status + '; касса ' + before + ' → ' + after
        + '; payment_status=' + row.payment_status);
    }

    // P3b: контроль — выдача по сумме проходит и учитывается в cash_issued_amount.
    const id2 = await mkInvoice('P3b', 300); created.push(id2);
    const b2 = await cash();
    const r2 = await call('POST', `/api/approval/payment_invoices/${id2}/issue-cash`, t.buh,
      { amount: 300, comment: 'P3b по сумме' });
    const a2 = await cash();
    const row2 = (await q('SELECT cash_issued_amount FROM payment_invoices WHERE id=$1', [id2])).rows[0];
    if (r2.status === 200 && Math.abs((b2 - a2) - 300) < 0.01 && Number(row2.cash_issued_amount) === 300) {
      ok('P3b контроль: выдача по сумме проходит, учёт cash_issued_amount = 300',
        'касса ' + b2 + ' → ' + a2);
    } else {
      bad('P3b контроль: выдача по сумме сломана', 'HTTP ' + r2.status + '; касса ' + b2 + ' → ' + a2
        + '; cash_issued_amount=' + row2.cash_issued_amount);
    }
  }

  // ══ P2: return-cash не печатает деньги ═══════════════════════════════════
  {
    const id = await mkInvoice('P2', 100); created.push(id);
    const t0 = await cash();
    const iss = await call('POST', `/api/approval/payment_invoices/${id}/issue-cash`, t.buh,
      { amount: 100, comment: 'P2 выдача' });
    const conf = await call('POST', `/api/approval/payment_invoices/${id}/confirm-cash`, t.proc, {});
    const ret = await call('POST', `/api/approval/payment_invoices/${id}/return-cash`, t.proc,
      { amount: 100, comment: 'P2 возврат' });
    const t1 = await cash();
    if (iss.status === 200 && conf.status === 200 && ret.status === 200 && Math.abs(t1 - t0) < 0.01) {
      ok('P2 цепочка выдача → подтверждение → возврат сходится к исходному балансу',
        'касса ' + t0 + ' → ' + t1);
    } else {
      bad('P2 цепочка не сходится', 'issue=' + iss.status + ' confirm=' + conf.status
        + ' return=' + ret.status + '; касса ' + t0 + ' → ' + t1);
    }

    // P2a: повторный возврат (всё уже вернули).
    const b2 = await cash();
    const ret2 = await call('POST', `/api/approval/payment_invoices/${id}/return-cash`, t.proc,
      { amount: 100, comment: 'P2 повторный' });
    const a2 = await cash();
    if (ret2.status === 409 && Math.abs(a2 - b2) < 0.01) {
      ok('P2a повторный возврат отклонён, касса не выросла',
        'HTTP 409 ' + (ret2.data && ret2.data.code) + '; касса ' + b2 + ' → ' + a2);
    } else {
      bad('P2a повторный возврат прошёл — деньги из воздуха',
        'HTTP ' + ret2.status + '; касса ' + b2 + ' → ' + a2);
    }

    // P2b: возврат больше выданного.
    const id3 = await mkInvoice('P2b', 500); created.push(id3);
    await call('POST', `/api/approval/payment_invoices/${id3}/issue-cash`, t.buh, { amount: 100, comment: 'P2b' });
    await call('POST', `/api/approval/payment_invoices/${id3}/confirm-cash`, t.proc, {});
    const b3 = await cash();
    const ret3 = await call('POST', `/api/approval/payment_invoices/${id3}/return-cash`, t.proc,
      { amount: 50000, comment: 'P2b больше выданного' });
    const a3 = await cash();
    if (ret3.status === 409 && Math.abs(a3 - b3) < 0.01) {
      ok('P2b возврат больше выданного отклонён', 'HTTP 409; касса ' + b3 + ' → ' + a3);
    } else {
      bad('P2b возврат больше выданного прошёл', 'HTTP ' + ret3.status + '; касса ' + b3 + ' → ' + a3);
    }

    // P2c: пять параллельных возвратов по 100 ₽ из 100 ₽ выданных.
    const id4 = await mkInvoice('P2c', 100); created.push(id4);
    await call('POST', `/api/approval/payment_invoices/${id4}/issue-cash`, t.buh, { amount: 100, comment: 'P2c' });
    await call('POST', `/api/approval/payment_invoices/${id4}/confirm-cash`, t.proc, {});
    const b4 = await cash();
    const res = await Promise.all([0, 1, 2, 3, 4].map(() =>
      call('POST', `/api/approval/payment_invoices/${id4}/return-cash`, t.proc, { amount: 100, comment: 'P2c' })));
    const a4 = await cash();
    const wins = res.filter((x) => x.status === 200).length;
    /* D-560r: условие `wins <= 1` пропускало случай `wins = 0` — «деньги не
       напечатали» верно, но и «вернули ровно один раз» неверно. Плюс дельта
       кассы считалась от баланса, который мог остаться невосстановленным
       прошлым прогоном. Теперь: успех РОВНО один и касса выросла РОВНО на 100. */
    if (wins === 1 && Math.abs((a4 - b4) - 100) < 0.01) {
      ok('P2c 5 параллельных возвратов: прошёл ровно один', '200-ответов ' + wins + '; касса '
        + b4 + ' → ' + a4);
    } else {
      bad('P2c параллельные возвраты: успехов ' + wins + ', ожидался ровно 1', 'касса '
        + b4 + ' → ' + a4 + ' (ожидался рост ровно на 100)');
    }

    // ══ P4: после полного возврата отчёт о расходах запрещён ══════════════
    const id5 = await mkInvoice('P4', 1000); created.push(id5);
    await call('POST', `/api/approval/payment_invoices/${id5}/issue-cash`, t.buh, { amount: 1000, comment: 'P4' });
    await call('POST', `/api/approval/payment_invoices/${id5}/confirm-cash`, t.proc, {});
    const fullRet = await call('POST', `/api/approval/payment_invoices/${id5}/return-cash`, t.proc,
      { amount: 1000, comment: 'P4 полный возврат' });
    const rep = await call('POST', `/api/approval/payment_invoices/${id5}/expense-report`, t.proc,
      { comment: 'P4 отчёт после полного возврата' });
    const row5 = (await q('SELECT payment_status, cash_issued_amount, cash_returned_amount FROM payment_invoices WHERE id=$1', [id5])).rows[0];
    if (fullRet.status === 200 && rep.status === 409) {
      ok('P4 после полного возврата отчёт о расходах отклонён (нет двойного учёта)',
        'return=200, expense-report=409 ' + (rep.data && rep.data.code)
        + '; issued=' + row5.cash_issued_amount + ' returned=' + row5.cash_returned_amount);
    } else {
      bad('P4 двойной учёт: отчёт прошёл при нулевом остатке на руках',
        'return=' + fullRet.status + ' expense-report=' + rep.status
        + '; issued=' + row5.cash_issued_amount + ' returned=' + row5.cash_returned_amount);
    }

    // P4b: контроль — частичный возврат не мешает отчёту.
    const id6 = await mkInvoice('P4b', 1000); created.push(id6);
    await call('POST', `/api/approval/payment_invoices/${id6}/issue-cash`, t.buh, { amount: 1000, comment: 'P4b' });
    await call('POST', `/api/approval/payment_invoices/${id6}/confirm-cash`, t.proc, {});
    const partRet = await call('POST', `/api/approval/payment_invoices/${id6}/return-cash`, t.proc,
      { amount: 400, comment: 'P4b частичный' });
    const rep2 = await call('POST', `/api/approval/payment_invoices/${id6}/expense-report`, t.proc,
      { comment: 'P4b отчёт по остатку' });
    if (partRet.status === 200 && rep2.status === 200) {
      ok('P4b контроль: после частичного возврата отчёт по остатку проходит',
        'return=200, expense-report=200');
    } else {
      bad('P4b контроль сломан: частичный возврат мешает отчёту',
        'return=' + partRet.status + ' expense-report=' + rep2.status);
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
    try { await q('DELETE FROM documents WHERE id=$1', [d]); } catch (_) { /* держит триггер — норма */ }
  }
  const endCash = await cash();
  /* D-560r: возвращаем к базовому балансу клона, а не к `startCash` —
     просевший старт закреплял утечку в следующий прогон. */
  const delta = Math.round((CASH_BASE - endCash) * 100) / 100;
  if (delta !== 0) {
    await q(`INSERT INTO cash_balance_log(amount, change_amount, change_type, description)
             VALUES ($1,$2,'audit_restore','D-560p: касса клона возвращена к базовому балансу')`, [CASH_BASE, delta]);
  }
  const left = (await q(`SELECT count(*)::int n FROM payment_invoices WHERE supplier_name LIKE 'D560P-%'`)).rows[0].n;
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
