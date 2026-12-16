'use strict';
/**
 * verify_d560r_2026_12_13.js — постоянный набор по находкам ТРИНАДЦАТОГО L3-аудита
 * (D-560r): «К оплате» показывало счета, которые платить нельзя.
 *
 * Аудитор нашёл, что возвращённый бухгалтерией счёт (status='pending_payment' +
 * payment_status='rework') оплачивается — это закрыто в D-560o (барьер pay-bank
 * отвечает 409). Но осталась ВТОРАЯ половина того же класса: такой счёт
 * продолжал висеть в очереди «К оплате» у бухгалтерии и директора, в счётчиках
 * и в графике платежей — с кнопкой «Оплатить», которая гарантированно падала.
 * На клоне это 12 счетов на 558 873,73 ₽.
 *
 *  R1 Очередь бухгалтерии (GET /payment-invoices?status=pending_payment) не
 *     содержит возвращённых и счётов с уже прошедшими деньгами.
 *  R2 Счётчики директора (GET /director-summary/queues → toExecute.invoices)
 *     сходятся с очередью: те же строки, та же сумма.
 *  R3 График платежей (GET /doc-registry/payment-schedule) не показывает
 *     возвращённые как «к оплате», но при paid=1 оплаченные не пропадают.
 *  R4 Наличные по возвращённому счёту — 409 (вторая половина FAIL-1).
 *  R5 Банк по возвращённому счёту — 409.
 *  R6 POST /:id/owner не переписывает автора оплаченного счёта (история
 *     платежа и акт сверки ведутся по инициатору).
 *  R7 Контроль: живой pending_payment счёт в очереди ЕСТЬ (иначе R1 можно
 *     пройти пустым списком).
 *
 * Клон asgard_crm_clone + двойник :3100. Свои строки создаёт и удаляет.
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
const tag = () => 'D560R-' + (++seq) + '-' + Math.random().toString(36).slice(2, 6);

async function mkInvoice(status, paymentStatus, amount, extra = {}) {
  const name = tag();
  const r = (await q(
    `INSERT INTO payment_invoices
       (supplier_name, amount, created_by, status, payment_status, submitted_at, line_items_json,
        requires_payment, pp_number, pp_date)
     VALUES ($1,$2,$3,$4,$5,NOW(),$6::jsonb,true,$7,$8) RETURNING id`,
    [name, amount, USERS.proc.id, status, paymentStatus,
      JSON.stringify([{ name: 'Позиция', quantity: 1, unit_price: amount, sum: amount }]),
      extra.pp_number || null, extra.pp_date || null])).rows[0].id;
  return r;
}

const created = [];

async function main() {
  await loadUsers();
  if (!USERS.buh || !USERS.dir) throw new Error('нет пользователя BUH/DIRECTOR в клоне');
  const t = { proc: tok(USERS.proc), buh: tok(USERS.buh), dir: tok(USERS.dir) };
  console.log('clone: ' + BASE + '\n');

  // Живой счёт в очереди — контроль, что выборка не пустая.
  const liveId = await mkInvoice('pending_payment', 'pending_payment', 4321.55); created.push(liveId);
  // Возвращённый бухгалтерией: status остался pending_payment.
  const reworkId = await mkInvoice('pending_payment', 'rework', 5555.55); created.push(reworkId);
  // Счёт с уже прошедшими деньгами, у которого status не переписали.
  const paidId = await mkInvoice('pending_payment', 'paid', 6666.66); created.push(paidId);
  // Оплаченный штатно (для R6).
  const ownerId = await mkInvoice('paid', 'paid', 777.77, { pp_number: 'ПП-R6' }); created.push(ownerId);

  // ══ R1: очередь бухгалтерии ══════════════════════════════════════════════
  {
    const r = await call('GET', '/api/payment-invoices?status=pending_payment&limit=300', t.buh);
    const items = (r.data && r.data.items) || [];
    const ids = new Set(items.map((x) => Number(x.id)));
    const hasLive = ids.has(Number(liveId));
    const hasRework = ids.has(Number(reworkId));
    const hasPaid = ids.has(Number(paidId));
    const leaked = items.filter((x) => ['rework', 'question'].includes(String(x.payment_status || '').toLowerCase()));
    const moneyLeaked = items.filter((x) => String(x.status) === 'paid'
      || ['paid', 'cash_issued', 'cash_received', 'expense_reported'].includes(String(x.payment_status || '').toLowerCase())
      || x.pp_number || x.pp_date || x.pp_file_path || x.payment_doc_id);
    if (r.status === 200 && hasLive && !hasRework && !hasPaid && !leaked.length && !moneyLeaked.length) {
      ok('R1 очередь «К оплате» не содержит возвращённых и оплаченных',
        'HTTP 200, строк ' + items.length + '; живой #' + liveId + ' есть; возвращённый #' + reworkId
        + ' и оплаченный #' + paidId + ' отсутствуют; утечек 0');
    } else {
      bad('R1 в очереди «К оплате» есть счета, которые платить нельзя',
        'HTTP ' + r.status + '; живой=' + hasLive + '; возвращённый в списке=' + hasRework
        + '; оплаченный в списке=' + hasPaid + '; возвращённых ' + leaked.length
        + ', с деньгами ' + moneyLeaked.length
        + (leaked.length ? '; пример #' + leaked[0].id + ' ' + leaked[0].payment_status : ''));
    }
  }

  // ══ R2: счётчики директора сходятся с очередью ════════════════════════════
  {
    const rq = await call('GET', '/api/director-summary/queues', t.dir);
    const queue = await call('GET', '/api/payment-invoices?status=pending_payment&limit=300', t.buh);
    const qItems = (queue.data && queue.data.items) || [];
    const expectSum = Math.round(qItems.reduce((s, x) => s + Number(x.amount || 0), 0) * 100) / 100;
    const cell = rq.data && rq.data.toExecute && rq.data.toExecute.invoices;
    const cnt = cell ? Number(cell.count) : -1;
    const sum = cell ? Math.round(Number(cell.sum) * 100) / 100 : -1;
    if (rq.status === 200 && cnt === qItems.length && Math.abs(sum - expectSum) < 0.02) {
      ok('R2 виджет «Счета к оплате» = очередь (число и сумма)',
        'виджет ' + cnt + ' / ' + sum.toFixed(2) + '; очередь ' + qItems.length + ' / ' + expectSum.toFixed(2));
    } else {
      bad('R2 счётчик «Счета к оплате» расходится с очередью',
        'HTTP ' + rq.status + '; виджет ' + cnt + ' / ' + sum + '; очередь ' + qItems.length + ' / ' + expectSum);
    }
  }

  // ══ R3: график платежей ══════════════════════════════════════════════════
  {
    /* Смотрим ПОД ИНИЦИАТОРОМ: видимость строк графика ограничена владельцем
       (visibilitySql), и под бухгалтером чужой тестовый счёт не виден —
       тогда «скрыт» и «нет доступа» неразличимы. */
    const r = await call('GET', '/api/doc-registry/payment-schedule', t.proc);
    const items = (r.data && r.data.items) || [];
    const ids = new Set(items.map((x) => Number(x.id)));
    const leakedRework = ids.has(Number(reworkId));
    // paid=1 обязан показать оплаченные — иначе «починили» прятаньем.
    const rp = await call('GET', '/api/doc-registry/payment-schedule?paid=1', t.proc);
    const paidItems = (rp.data && rp.data.items) || [];
    const paidVisible = paidItems.some((x) => Number(x.id) === Number(paidId));
    const liveVisible = ids.has(Number(liveId));
    if (r.status === 200 && !leakedRework && paidVisible && liveVisible) {
      ok('R3 график платежей: возвращённый скрыт, оплаченный при paid=1 на месте',
        'строк ' + items.length + ', живой #' + liveId + ' есть, возвращённый #' + reworkId
        + ' отсутствует; при paid=1 оплаченный #' + paidId + ' виден');
    } else {
      bad('R3 график платежей врёт по возвращённым/оплаченным',
        'HTTP ' + r.status + '; живой в графике=' + liveVisible
        + '; возвращённый в графике=' + leakedRework
        + '; оплаченный при paid=1=' + paidVisible);
    }
  }

  // ══ R4: наличные по возвращённому — 409 ══════════════════════════════════
  {
    const r = await call('POST', `/api/approval/payment_invoices/${reworkId}/issue-cash`, t.buh,
      { amount: 5555.55, comment: 'проверка D-560r' });
    const after = (await q('SELECT payment_status, status FROM payment_invoices WHERE id=$1', [reworkId])).rows[0];
    if (r.status === 409 && String(after.payment_status) === 'rework') {
      ok('R4 наличные по возвращённому счёту заблокированы',
        'HTTP 409 ' + (r.data && (r.data.code || r.data.error)) + '; payment_status=' + after.payment_status);
    } else {
      bad('R4 наличные по возвращённому счёту прошли',
        'HTTP ' + r.status + '; payment_status=' + after.payment_status + '/' + after.status);
    }
  }

  // ══ R5: банк по возвращённому — 409 ══════════════════════════════════════
  {
    const r = await call('POST', `/api/payment-invoices/${reworkId}/pay-bank`, t.buh,
      { pp_number: 'ПП-R5-REWORK', pp_date: '2026-12-13' });
    const after = (await q('SELECT payment_status, status, pp_number FROM payment_invoices WHERE id=$1', [reworkId])).rows[0];
    if (r.status === 409 && String(after.payment_status) === 'rework' && !after.pp_number) {
      ok('R5 банк по возвращённому счёту заблокирован',
        'HTTP 409 ' + (r.data && (r.data.code || r.data.error)) + '; payment_status=' + after.payment_status
        + '; ПП не записан');
    } else {
      bad('R5 банк по возвращённому счёту прошёл',
        'HTTP ' + r.status + '; payment_status=' + after.payment_status + '; ПП=' + after.pp_number);
    }
  }

  // ══ R6: автор оплаченного счёта не переписывается ════════════════════════
  {
    const before = (await q('SELECT created_by FROM payment_invoices WHERE id=$1', [ownerId])).rows[0];
    const r = await call('POST', `/api/payment-invoices/${ownerId}/owner`, t.buh, { user_id: USERS.dir.id });
    const after = (await q('SELECT created_by FROM payment_invoices WHERE id=$1', [ownerId])).rows[0];
    if (r.status === 409 && Number(after.created_by) === Number(before.created_by)) {
      ok('R6 автор оплаченного счёта зафиксирован',
        'HTTP 409 ' + (r.data && r.data.code) + '; created_by=' + after.created_by + ' (не изменился)');
    } else {
      bad('R6 автор оплаченного счёта переписан',
        'HTTP ' + r.status + '; created_by ' + before.created_by + ' → ' + after.created_by);
    }
  }

  // ══ R7: переназначение ДО оплаты по-прежнему работает ════════════════════
  {
    const id = await mkInvoice('awaiting_dir', null, 111.11); created.push(id);
    const r = await call('POST', `/api/payment-invoices/${id}/owner`, t.buh, { user_id: USERS.dir.id });
    const after = (await q('SELECT created_by FROM payment_invoices WHERE id=$1', [id])).rows[0];
    if (r.status === 200 && Number(after.created_by) === Number(USERS.dir.id)) {
      ok('R7 переназначение ответственного до оплаты работает',
        'HTTP 200; created_by=' + after.created_by);
    } else {
      bad('R7 переназначение до оплаты сломалось',
        'HTTP ' + r.status + '; created_by=' + after.created_by);
    }
  }

  // ══ R8: attach-invoice по счёту со следом денег ничего не пишет ═══════════
  {
    /* D-560r: аудитор воспроизводил это гонкой и получал 504 (его собственный
       лок реестра упирался в statement_timeout), поэтому проверка была
       недействительной. Здесь — детерминированно, без гонок: счёт в
       `awaiting_dir` с ПП (след денег) → attach обязан отказать, а поля
       остаться прежними. */
    const id = await mkInvoice('awaiting_dir', null, 125000, { pp_number: 'ПП-R8' }); created.push(id);
    await q(`UPDATE payment_invoices SET invoice_number='ORIG-R8' WHERE id=$1`, [id]);
    const before = (await q('SELECT amount, invoice_number FROM payment_invoices WHERE id=$1', [id])).rows[0];
    const r = await call('POST', `/api/payment-invoices/${id}/attach-invoice`, t.proc, {
      file_path: '/uploads/payment-invoices/does-not-matter.pdf',
      file_name: 'hack.pdf',
      invoice_number: 'HACK-R8',
      amount: 999999,
    });
    const after = (await q('SELECT amount, invoice_number, status FROM payment_invoices WHERE id=$1', [id])).rows[0];
    const unchanged = Number(after.amount) === Number(before.amount)
      && String(after.invoice_number) === 'ORIG-R8';
    if (r.status === 409 && unchanged) {
      ok('R8 attach-invoice по счёту со следом денег: отказ, поля не переписаны',
        'HTTP 409 ' + (r.data && r.data.code) + '; amount=' + after.amount
        + ', invoice_number=' + after.invoice_number + ' (было 125000/ORIG-R8)');
    } else {
      bad('R8 attach-invoice переписал поля счёта со следом денег',
        'HTTP ' + r.status + '; amount=' + after.amount + ', invoice_number=' + after.invoice_number);
    }
  }

  // ══ R9: возвращённый счёт не выглядит «оплатить сегодня»/«просрочено» ══════
  {
    /* D-560r: очередь возвращённые не показывает, но их видит ИНИЦИАТОР в
       «Моих заявках», а цвет срока считает `business-days.toneForRow` по
       `status='pending_payment'`. Без отдельной ветки счёт, который бухгалтерия
       вернула на исправление, горел красным «просрочено (сразу, >24ч)» — то есть
       требовал оплаты, которую по нему провести нельзя. */
    const bd = require('../src/lib/business-days');
    const base = {
      dir_approved_at: new Date(Date.now() - 5 * 24 * 3600 * 1000),
      due_date: '2026-12-01', pay_timing: 'immediate',
    };
    const cases = [
      ['rework бухгалтерии', { status: 'pending_payment', payment_status: 'rework' }],
      ['question бухгалтерии', { status: 'pending_payment', payment_status: 'question' }],
      ['rework директора', { status: 'rework', payment_status: null }],
      ['ждёт счёт', { status: 'awaiting_invoice', payment_status: null }],
      ['черновик', { status: 'draft', payment_status: null }],
    ];
    const wrong = [];
    for (const [tag, st] of cases) {
      const row = Object.assign({}, base, st);
      const t = await bd.toneForRow(pool, row);
      const cal = await bd.loadWorkCalendar(pool, 2026);
      const od = bd.isPaymentOverdue(cal, row);
      if (t.tone === 'red' || t.tone === 'yellow' || od) {
        wrong.push(tag + ' → tone=' + t.tone + ' overdue=' + od + ' («' + t.label + '»)');
      }
    }
    if (!wrong.length) {
      ok('R9 возвращённый/неплатежный счёт не красится «оплатить» и не считается просроченным',
        '5 состояний: red/yellow и overdue = 0');
    } else {
      bad('R9 возвращённый счёт требует оплаты', wrong.join(' | '));
    }
  }

  // ══ R10: контроль — реально ждущий оплаты счёт остаётся красным ═══════════
  {
    /* Иначе R9 можно пройти, «покрасив всё серым» и отключив просрочку целиком. */
    const bd = require('../src/lib/business-days');
    const row = {
      status: 'pending_payment', payment_status: 'pending_payment',
      dir_approved_at: new Date(Date.now() - 5 * 24 * 3600 * 1000),
      due_date: '2026-12-01', pay_timing: 'immediate',
    };
    const t = await bd.toneForRow(pool, row);
    const cal = await bd.loadWorkCalendar(pool, 2026);
    if (t.tone === 'red' && bd.isPaymentOverdue(cal, row)) {
      ok('R10 контроль: счёт в очереди оплаты с истёкшим сроком остаётся просроченным',
        'tone=red; «' + t.label + '»');
    } else {
      bad('R10 просрочка перестала работать у настоящей очереди',
        'tone=' + t.tone + '; «' + t.label + '»');
    }
  }

  // ══ R11: остаток кассы читается по порядку вставки, а не по created_at ════
  {
    /* D-560r (класс «деньги»): `cash_balance_log.created_at` = `DEFAULT now()`,
       а `now()` в PostgreSQL — это время BEGIN. Под конкуренцией транзакция,
       ждавшая advisory-lock, стартовала РАНЬШЕ и её `created_at` МЕНЬШЕ, хотя
       строка записана позже. Чтение `ORDER BY created_at DESC` отдавало
       устаревший, ЗАВЫШЕННЫЙ остаток: лимит `amount > balance` пропускал
       выдачу сверх кассы. Здесь — детерминированно, двумя соединениями. */
    const cb = require('../src/lib/cash-balance');
    const base = Number((await q(cb.LAST_BALANCE_SQL)).rows[0].amount);
    const a = await pool.connect();
    const b = await pool.connect();
    let oldWay = null, newWay = null;
    try {
      await a.query('BEGIN');
      await a.query('SELECT pg_sleep(0.4)');   // T_early: BEGIN раньше, пишет позже
      await b.query('BEGIN');
      await b.query(`INSERT INTO cash_balance_log(amount, change_amount, change_type, description)
                     VALUES ($1, -100, 'test_chain', 'R11 late')`, [base - 100]);
      await b.query('COMMIT');
      await a.query(`INSERT INTO cash_balance_log(amount, change_amount, change_type, description)
                     VALUES ($1, -50, 'test_chain', 'R11 early')`, [base - 150]);
      await a.query('COMMIT');
      const expect = Math.round((base - 150) * 100) / 100;
      oldWay = Number((await q(
        'SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount);
      newWay = await cb.getCashBalance(pool);
      if (newWay === expect) {
        ok('R11 остаток кассы = последняя ЗАПИСАННАЯ строка (не «последняя по now()»)',
          'helper ' + newWay.toFixed(2) + ' = ожидаемым ' + expect.toFixed(2)
          + (oldWay !== expect ? '; старый ORDER BY created_at дал бы ' + oldWay.toFixed(2) + ' (завышено)' : ''));
      } else {
        bad('R11 остаток кассы читается устаревшим', 'helper ' + newWay + ' вместо ' + expect
          + (oldWay != null ? '; created_at ' + oldWay : ''));
      }
    } finally {
      a.release(); b.release();
      await q(`DELETE FROM cash_balance_log WHERE change_type='test_chain'`).catch(() => null);
      const now = await cb.getCashBalance(pool);
      if (Math.abs(now - base) > 0.005) {
        await q(`INSERT INTO cash_balance_log(amount, change_amount, change_type, description)
                 VALUES ($1,$2,'audit_restore','D-560r: касса после R11')`,
          [base, Math.round((base - now) * 100) / 100]);
      }
    }
  }

  // ══ R12: журнал кассы сходится (amount = prev + change_amount) ════════════
  {
    /* Инвариант, который нарушали restore-скрипты с `change_amount = 0`:
       строка заявляла новый баланс, а изменение записывала нулевым. На клоне
       так было испорчено 311 строк — и любая проверка цепочки врала. */
    const br = (await q(
      `WITH s AS (SELECT id, amount, change_amount, LAG(amount) OVER (ORDER BY id) prev
                    FROM cash_balance_log)
       SELECT count(*)::int n FROM s
        WHERE prev IS NOT NULL AND ABS(amount - (prev + change_amount)) > 0.005`)).rows[0].n;
    if (br === 0) ok('R12 журнал кассы сходится: amount = prev + change_amount', '0 расхождений');
    else bad('R12 журнал кассы расходится', br + ' строк с amount != prev + change_amount');
  }

  // ══ уборка ═══════════════════════════════════════════════════════════════
  let cleanupErr = 0;
  for (const id of created) {
    try {
      await q('UPDATE payment_invoices SET payment_doc_id=NULL WHERE id=$1', [id]);
      const d = await q('DELETE FROM payment_invoices WHERE id=$1', [id]);
      if (!d.rowCount) { cleanupErr++; console.log('        уборка: счёт #' + id + ' не удалён (rowCount=0)'); }
    } catch (e) { cleanupErr++; console.log('        уборка #' + id + ': ' + e.message); }
  }
  const left = (await q(`SELECT count(*)::int n FROM payment_invoices WHERE supplier_name LIKE 'D560R-%'`)).rows[0].n;
  if (cleanupErr === 0 && left === 0) {
    PASS++; console.log('PASS  | уборка: тестовые счета удалены (осталось ' + left + ')');
  } else {
    FAIL++; console.log('FAIL  | уборка неполная: ошибок ' + cleanupErr + ', осталось ' + left);
  }

  console.log('\n──────────────────────────────────────────────');
  console.log('PASS=' + PASS + '  FAIL=' + FAIL);
  await pool.end();
  process.exit(FAIL ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
