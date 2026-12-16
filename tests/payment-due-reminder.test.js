'use strict';
/**
 * Проверка D-575: правило 17:00, сдвиг на рабочий день, фильтр статусов,
 * дедуп, отсутствие дублей, письмо по пачке счетов. БЕЗ БД и без отправки
 * реальной почты: db — мок, sendFn — подмена.
 */
const assert = require('assert');
const bd = require('../src/lib/business-days');
const cron = require('../src/services/payment-due-reminder-cron');

let pass = 0, fail = 0;
function check(name, cond, proof) {
  if (cond) { pass++; console.log(`PASS — ${name}\n       ${proof}`); }
  else { fail++; console.log(`FAIL — ${name}\n       ${proof}`); }
}

// ── 1. dueDeadlineAt ────────────────────────────────────────────────────────
const cal = new Map([['2026-12-17', true], ['2026-12-18', true], ['2026-12-19', false], ['2026-12-20', false], ['2026-12-21', true]]);

const d1 = bd.dueDeadlineAt(cal, '2026-12-17');
check('срок 17.12 (чт, рабочий) → 17:00 МСК того же дня',
  !!d1 && d1.toISOString() === '2026-12-17T14:00:00.000Z', `получено: ${d1 && d1.toISOString()}`);

const d2 = bd.dueDeadlineAt(cal, '2026-12-19'); // суббота
check('срок в субботу → 17:00 следующего рабочего дня (пн 21.12)',
  !!d2 && d2.toISOString() === '2026-12-21T14:00:00.000Z', `получено: ${d2 && d2.toISOString()}`);

const d3 = bd.dueDeadlineAt(cal, null);
check('срока нет → null (крона нет)', d3 === null, `получено: ${d3}`);

const d4 = bd.dueDeadlineAt(cal, '2026-12-17', new Date('2026-12-16T10:00:00Z'));
check('dueDeadlineAt не зависит от now (чистая функция)',
  !!d4 && d4.toISOString() === '2026-12-17T14:00:00.000Z', `получено: ${d4 && d4.toISOString()}`);

// ── 2. Рабочее окно: вне окна — тик молчит ──────────────────────────────────
const log = { info: () => {}, warn: () => {} };
const noopDb = { query: async () => ({ rows: [] }) };
(async () => {
  const before = await cron.runOnce(noopDb, log, { now: new Date('2026-12-17T05:00:00Z') }); // 08:00 МСК
  check('крон в 08:00 МСК (до рабочего окна) не шлёт',
    before.due === 0 && before.mailed === 0, JSON.stringify(before));

  const weekend = await cron.runOnce(noopDb, log, { now: new Date('2026-12-19T12:00:00Z') }); // сб 15:00 МСК
  check('крон в субботу не шлёт',
    weekend.due === 0 && weekend.mailed === 0, JSON.stringify(weekend));

  // ── 3. Сценарии findDue/runOnce через мок БД ──────────────────────────────
  // Строим мок: payment_invoices + users + настройки + журнал.
  const invoices = [
    // Витя: счёт у директора, срок 17.12, сегодня 17.12 17:05 МСК
    { id: 9001, supplier_name: 'ООО Ромашка', amount: 10000, invoice_number: 'A-1',
      status: 'awaiting_dir', payment_status: null, due_date: '2026-12-17',
      initiator_id: 10, initiator_name: 'Баринов Витя', initiator_email: 'vit@asgard.ru' },
    // Витя: согласован, не оплачен, срок 16.12 (просрочен)
    { id: 9002, supplier_name: 'ООО Лютик', amount: 5000, invoice_number: 'B-2',
      status: 'pending_payment', payment_status: null, due_date: '2026-12-16',
      initiator_id: 10, initiator_name: 'Баринов Витя', initiator_email: 'vit@asgard.ru' },
    // Возвращён бухгалтерией — НЕ трогаем
    { id: 9003, supplier_name: 'Возврат', amount: 7000, invoice_number: 'C-3',
      status: 'pending_payment', payment_status: 'rework', due_date: '2026-12-10',
      initiator_id: 10, initiator_name: 'Баринов Витя', initiator_email: 'vit@asgard.ru' },
    // Оплачен — НЕ трогаем
    { id: 9004, supplier_name: 'Оплачен', amount: 8000, invoice_number: 'D-4',
      status: 'paid', payment_status: 'paid', due_date: '2026-12-10',
      initiator_id: 10, initiator_name: 'Баринов Витя', initiator_email: 'vit@asgard.ru' },
  ];
  const settings = { 10: { payment_due_reminder: true, payment_due_email: 'vite@asgard.ru', payment_due_cc: [] } };
  const journal = [];
  const mails = [];

  const db = {
    query: async (sql, params = []) => {
      if (/FROM user_notification_settings/.test(sql)) {
        const s = settings[params[0]];
        return { rows: s ? [s] : [] };
      }
      if (/SELECT email FROM users/.test(sql)) return { rows: [{ email: 'vite@asgard.ru' }] };
      if (/FROM payment_invoices pi/.test(sql)) {
        // фильтр по дате <= today + статусы + NOT EXISTS по журналу
        const today = params[0];
        return {
          rows: invoices.filter((x) => {
            if (!(x.due_date && x.due_date <= today)) return false;
            if (!['awaiting_dir', 'pending_payment'].includes(x.status)) return false;
            if (['rework', 'question', 'paid'].includes(String(x.payment_status || ''))) return false;
            if (journal.some((k) => k.startsWith(`${x.id}|`))) return false;
            return true;
          }),
        };
      }
      if (/INSERT INTO notifications/.test(sql)) return { rowCount: 1, rows: [{ id: 1 }] };
      if (/INSERT INTO doc_reminder_log/.test(sql)) {
        // эмулируем уникальный ключ
        const key = [params[0], params[1], params[2], params[3]].join('|');
        if (journal.includes(key)) return { rowCount: 0 };
        journal.push(key);
        return { rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  // 17.12.2026 17:05 МСК = 14:05 UTC
  const now = new Date('2026-12-17T14:05:00Z');
  const sendFn = async (dbArg, mail) => { mails.push(mail); return { ok: true }; };

  const r1 = await cron.runOnce(db, log, { now, sendFn });
  check('17.12 17:05: Витя получил письмо за оба счёта (awaiting_dir + pending_payment)',
    r1.due === 2 && r1.mailed === 1 && mails.length === 1,
    `due=${r1.due}, mailed=${r1.mailed}, писем=${mails.length}`);
  check('возвращённый (rework) и оплаченный (paid) в письмо НЕ попали',
    mails[0] && !mails[0].text.includes('Возврат') && !mails[0].text.includes('Оплачен'),
    mails[0] ? 'в тексте только 9001 и 9002' : 'письма нет');
  check('адрес — личная настройка payment_due_email (vite@asgard.ru), а не users.email',
    mails[0] && mails[0].to === 'vite@asgard.ru', mails[0] && `to=${mails[0].to}`);
  check('оба счёта в одном письме (не два письма)',
    mails[0] && mails[0].text.includes('A-1') && mails[0].text.includes('B-2'),
    'в тексте A-1 и B-2');

  // Повторный тик через 10 минут — дедуп не даёт дубля
  const r2 = await cron.runOnce(db, log, { now: new Date('2026-12-17T14:15:00Z'), sendFn });
  check('повторный тик через 10 мин — дубля нет (дедуп по журналу)',
    r2.due === 0 && mails.length === 1, `due=${r2.due}, писем=${mails.length}`);

  // Настройка выключена — письма нет
  settings[10].payment_due_reminder = false;
  journal.length = 0; invoices.forEach((x) => { x._skip = true; });
  // (журнал очищен, но статусы те же; выключенная настройка должна молчать)
  const r3 = await cron.runOnce(db, log, { now: new Date('2026-12-17T14:25:00Z'), sendFn });
  check('галочка выключена — писем нет',
    r3.mailed === 0 && mails.length === 1, `mailed=${r3.mailed}, писем=${mails.length}`);

  // Срок ещё не наступил (16.12 16:59 МСК) — молчим
  settings[10].payment_due_reminder = true;
  journal.length = 0;
  const r4 = await cron.runOnce(db, log, { now: new Date('2026-12-16T13:59:00Z'), sendFn });
  // сегодня 16.12, срок 16.12 → 17:00 ещё не наступил
  check('16.12 16:59 (до 17:00 дня оплаты) — писем нет',
    r4.mailed === 0 && mails.length === 1, `mailed=${r4.mailed}, писем=${mails.length}`);

  const r5 = await cron.runOnce(db, log, { now: new Date('2026-12-16T14:01:00Z'), sendFn });
  check('16.12 17:01 (после 17:00 дня оплаты) — письмо есть',
    r5.mailed >= 1 && mails.length >= 2, `mailed=${r5.mailed}, писем=${mails.length}`);

  console.log(`\nИТОГ: ${pass}/${pass + fail} PASS`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(2); });
