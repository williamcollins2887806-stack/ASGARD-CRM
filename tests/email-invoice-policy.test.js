'use strict';

/**
 * tests/email-invoice-policy.test.js
 *
 * Правило заказчика (18.12.2026): почтовый intake счетов на ящик CRM
 * работает ТОЛЬКО для директоров. Если счёт на почту CRM прислал кто-либо
 * другой — счёт НЕ обрабатывается (нет ни строки реестра, ни заявки), а
 * отправителю один раз уходит автоответ «Воин, врата Асгарда для счетов через
 * почту закрыты... отправьте счёт в СРМ: раздел "Мои заявки"».
 *
 * Проверяем:
 *   1. isDirectorRole — директорские роли, НЕ директор, пустая роль;
 *   2. resolveSenderInfo — кто отправитель (users/aliases/employees), клон БД;
 *   3. шаблон автоответа invoice_email_closed — точный текст «врата Асгарда» + «Мои заявки»;
 *   4. барьер в intakeOne (enforceSenderPolicy=true):
 *      - не-директор (тестовая BUH/PM) + счёт → blocked_not_director, нет doc/заявки,
 *        автоответ в emails (outbound, in_reply_to), запись doc_email_intake rejected;
 *      - директор (тестовая DIRECTOR_GEN) + счёт → заявка создаётся как раньше;
 *      - не-директор + УПД (не счёт) → барьер НЕ срабатывает (не blocked_not_director);
 *      - повтор того же письма → автоответ не дублируется;
 *   5. лимит: без enforceSenderPolicy=true (ручной вызов) барьер не активен —
 *      старые тесты и ручной разбор не ломаются.
 */

process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';
// На клоне не выходим в боевой SMTP: тест идёт 2 секунды вместо 2 минут таймаута.
process.env.SMTP_DISABLED = process.env.SMTP_DISABLED || '1';
const assert = require('assert');

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  PASS ' + msg); }
  else { fail++; console.log('  FAIL ' + msg); }
  assert.ok(cond, msg);
}

const policy = require('../src/services/email-invoice-policy');
const { AUTO_REPLY_TEMPLATES } = require('../src/services/auto-reply-templates');

// ─── 1. Роли и адреса ─────────────────────────────────────────────────────
console.log('\n=== Роли и адрес ===');
{
  for (const r of ['DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'DIRECTOR', 'director_gen']) {
    ok(policy.isDirectorRole(r), `${r} → директор`);
  }
  for (const r of ['ADMIN', 'BUH', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'OFFICE_MANAGER', 'PROC', 'WAREHOUSE', '', null]) {
    ok(!policy.isDirectorRole(r), `${JSON.stringify(r)} → НЕ директор`);
  }
  ok(policy.extractAddr('Олег Гажилиев <Go@Asgard-Service.com>') === 'go@asgard-service.com', 'адрес с display-name и регистром');
  ok(policy.extractAddr('not-an-email') === '', 'не адрес → пусто');
  ok(policy.extractAddr('') === '', 'пусто → пусто');
}

// ─── 2. Шаблон автоответа ─────────────────────────────────────────────────
console.log('\n=== Текст автоответа ===');
{
  const fn = AUTO_REPLY_TEMPLATES.invoice_email_closed;
  ok(typeof fn === 'function', 'шаблон invoice_email_closed зарегистрирован');
  const t = fn({}).text;
  ok(/Воин,\s*врата Асгарда для счетов через почту закрыты/.test(t), 'фраза «Воин, врата Асгарда… закрыты»');
  ok(/Мои заявки/.test(t), 'подсказка «Мои заявки»');
  ok(/отправить на согласование/.test(t) && /отследить статус/.test(t), '«отправить на согласование» и «отследить статус»');
  ok(/АСГАРД CRM/.test(t), 'подпись АСГАРД CRM');
  // Префикс темы добавляет sendAutoReply (Re:), проверим, что шаблон его не ломает.
  ok(fn({}).subjectPrefix === 'Re: ', 'префикс темы Re:');
}

// ─── 3. Живые проверки на клоне БД ─────────────────────────────────────────
(async () => {
  const { Pool } = require('pg');
  const db = new Pool({
    host: '127.0.0.1', port: 5432, database: 'asgard_crm_test',
    user: 'asgard', password: process.env.DB_PASSWORD || '123456789',
  });

  const dirEmail = 'test_director_gen@test.asgard.local';
  const buhEmail = 'test_buh@test.asgard.local';
  const pmEmail = 'test_pm@test.asgard.local';
  const tag = Date.now() % 1000000;
  const INVOICE = `СЧЁТ № ${tag} от 18.12.2026
Поставщик: ООО «ПОЛИТИКА-ТЕСТ»
ИНН 7721793895 КПП 771201001
Банк: ПАО СБЕРБАНК БИК 044525225
р/с 40702810600000012345 к/с 30101810400000000225
Итого без НДС: 10 000,00
НДС: 2 000,00
Всего к оплате: 12 000,00`;
  const UPD = `УНИВЕРСАЛЬНЫЙ ПЕРЕДАТОЧНЫЙ ДОКУМЕНТ № ${tag}
Поставщик: ООО «ПОЛИТИКА-ТЕСТ» ИНН 7721793895
Покупатель: ООО «Асгард-Сервис» ИНН 7736244785
Сумма: 12000,00`;

  console.log('\n=== resolveSenderInfo ===');
  {
    const d = await policy.resolveSenderInfo(db, { from_email: `Тест Директор <${dirEmail}>` });
    ok(d.isDirector === true && d.roles.includes('DIRECTOR_GEN'), `директор распознан: ${JSON.stringify(d.roles)}`);
    const b = await policy.resolveSenderInfo(db, { from_email: buhEmail });
    ok(b.isDirector === false && b.roles.includes('BUH'), `бухгалтер — не директор: ${JSON.stringify(b.roles)}`);
    const p = await policy.resolveSenderInfo(db, { from_email: pmEmail });
    ok(p.isDirector === false && p.roles.includes('PM'), `РП — не директор: ${JSON.stringify(p.roles)}`);
    const ext = await policy.resolveSenderInfo(db, { from_email: 'supplier@external.example.ru' });
    ok(ext.isDirector === false && ext.matched === false, 'внешний отправитель — не директор');
  }

  console.log('\n=== looksLikeInvoiceEmail ===');
  ok(policy.looksLikeInvoiceEmail({ subject: 'Офис: счёт на оплату № 5', body_text: '' }, []) === true, 'тема «счёт на оплату» → счёт');
  ok(policy.looksLikeInvoiceEmail({ subject: 'Fwd: запрос 60427', body_text: 'договор поставки' }, []) === false, 'тема «запрос» без счёта → не счёт');
  ok(policy.looksLikeInvoiceEmail({ subject: 'x', body_text: '' }, [{ filename: 'Счет_1023.pdf' }]) === true, 'вложение «Счёт_1023.pdf» → счёт');

  let mailboxId = (await db.query(
    `SELECT id FROM email_accounts WHERE email_address='crm@asgard-service.com' ORDER BY id LIMIT 1`)).rows[0]?.id;
  let createdAccount = null;
  if (!mailboxId) {
    const ins = await db.query(
      `INSERT INTO email_accounts(name, email_address, account_type, is_active, is_copy_target)
       VALUES ('CRM test','crm@asgard-service.com','primary',true,true)
       ON CONFLICT (email_address) DO UPDATE SET is_active=true
       RETURNING id`);
    mailboxId = ins.rows[0].id;
    createdAccount = mailboxId;
  }
  const mailboxAccount = mailboxId;
  const created = { emails: [], docs: [], pays: [] };

  async function makeEmail(subject, body, fromEmail) {
    const r = await db.query(
      `INSERT INTO emails(account_id, direction, from_email, subject, body_text, is_crm_copy, email_date, synced_at)
       VALUES ($1,'inbound',$2,$3,$4,true,NOW(),NOW()) RETURNING id`,
      [mailboxAccount, fromEmail, subject, body]);
    created.emails.push(r.rows[0].id);
    return r.rows[0].id;
  }

  async function countOutboundReply(emailId) {
    const r = await db.query(
      `SELECT count(*)::int AS n FROM emails
        WHERE direction='outbound' AND in_reply_to = (SELECT message_id FROM emails WHERE id=$1)
           OR (direction='outbound' AND snippet LIKE 'Здравствуйте! Воин, врата Асгарда%'
               AND to_emails::text LIKE '%' || COALESCE((SELECT from_email FROM emails WHERE id=$1),'@@') || '%')`,
      [emailId]);
    return r.rows[0] ? r.rows[0].n : 0;
  }

  const intake = require('../src/services/doc-email-intake');

  console.log('\n=== Барьер: не-директор (BUH) + счёт ===');
  {
    const eid = await makeEmail('Офис: счёт на оплату', INVOICE, buhEmail);
    const r = await intake.intakeEmail(db, {
      email: { id: eid, from_email: buhEmail, subject: 'Офис: счёт на оплату', body_text: INVOICE },
      invoices: [{ attachment: { id: 880001 + tag }, text: INVOICE, __isInvoice: true }],
      enforceSenderPolicy: true,
    });
    ok(r.count === 1 && r.results[0].status === 'blocked_not_director', `intakeEmail → blocked_not_director (${JSON.stringify(r.results[0] && r.results[0].status)})`);
    const docs = await db.query(`SELECT id FROM doc_registry WHERE invoice_number=$1`, [String(tag)]);
    ok(docs.rowCount === 0, 'строка реестра НЕ создана');
    const pays = await db.query(`SELECT id FROM payment_invoices WHERE source_email_id=$1`, [eid]);
    ok(pays.rowCount === 0, 'заявка на оплату НЕ создана');
    const jr = await db.query(`SELECT status, error FROM doc_email_intake WHERE email_id=$1 AND attachment_id=$2`, [eid, 880001 + tag]);
    ok(jr.rows[0] && jr.rows[0].status === 'rejected' && /^invoice_email_closed:/.test(jr.rows[0].error || ''),
      `журнал: rejected + invoice_email_closed (${jr.rows[0] && jr.rows[0].error})`);
    const rep = await db.query(
      `SELECT id, direction, subject, body_text FROM emails
        WHERE direction='outbound' AND body_text LIKE '%врата Асгарда для счетов через почту закрыты%'
          AND created_at > NOW() - INTERVAL '5 minutes'
        ORDER BY id DESC LIMIT 5`);
    ok(rep.rowCount >= 1, 'автоответ записан в emails (outbound)');
    const last = rep.rows[0];
    ok(last && /^Re:\s/.test(last.subject), `тема ответа Re: (${last && last.subject})`);
    ok(last && /Мои заявки/.test(last.body_text), 'в автоответе есть «Мои заявки»');

    console.log('\n=== Повтор того же письма: автоответ не дублируется ===');
    const before = rep.rowCount;
    const r2 = await intake.intakeEmail(db, {
      email: { id: eid, from_email: buhEmail, subject: 'Офис: счёт на оплату', body_text: INVOICE },
      invoices: [{ attachment: { id: 880001 + tag }, text: INVOICE, __isInvoice: true }],
      enforceSenderPolicy: true,
    });
    ok(r2.results[0].status === 'blocked_not_director', 'повтор тоже заблокирован');
    const rep2 = await db.query(
      `SELECT count(*)::int AS n FROM emails
        WHERE direction='outbound' AND body_text LIKE '%врата Асгарда для счетов через почту закрыты%'
          AND created_at > NOW() - INTERVAL '5 minutes'`);
    ok(rep2.rows[0].n === before, `новых автоответов нет (${rep2.rows[0].n} = ${before})`);
  }

  console.log('\n=== Барьер: РП (PM) + счёт → тоже закрыто ===');
  {
    const eid = await makeEmail('Запрос 60427', INVOICE.replace(String(tag), String(tag + 1)), pmEmail);
    const r = await intake.intakeEmail(db, {
      email: { id: eid, from_email: pmEmail, subject: 'Запрос 60427', body_text: INVOICE },
      invoices: [{ attachment: { id: 880101 + tag }, text: INVOICE, __isInvoice: true }],
      enforceSenderPolicy: true,
    });
    ok(r.results[0].status === 'blocked_not_director', 'РП → blocked_not_director');
    const docs = await db.query(`SELECT id FROM doc_registry WHERE invoice_number=$1`, [String(tag)]);
    ok(docs.rowCount === 0, 'РП: строка реестра не создана');
  }

  console.log('\n=== Директор + счёт → заявка создаётся ===');
  {
    const invDir = INVOICE.replace(String(tag), String(tag + 2));
    const eid = await makeEmail('Офис: счёт на оплату (директор)', invDir, dirEmail);
    const r = await intake.intakeEmail(db, {
      email: { id: eid, from_email: dirEmail, subject: 'Офис: счёт на оплату (директор)', body_text: invDir },
      invoices: [{ attachment: { id: 880201 + tag }, text: invDir, __isInvoice: true }],
      enforceSenderPolicy: true,
    });
    const res = r.results[0];
    console.log('  status=' + res.status + ' doc=' + res.doc_id + ' pay=' + res.payment_invoice_id);
    ok(res.status !== 'blocked_not_director', 'директор НЕ заблокирован');
    ok(res.status === 'created' && res.doc_id && res.payment_invoice_id, 'директор: созданы doc + заявка');
    if (res.doc_id) created.docs.push(res.doc_id);
    if (res.payment_invoice_id) created.pays.push(res.payment_invoice_id);
    const reply = await db.query(
      `SELECT count(*)::int AS n FROM emails
        WHERE direction='outbound' AND body_text LIKE '%врата Асгарда%'
          AND to_emails::text ILIKE $1`,
      ['%' + dirEmail + '%']);
    ok(reply.rows[0].n === 0, 'директору автоответ «врата закрыты» НЕ уходил');
  }

  console.log('\n=== Не-директор + УПД (не счёт) → барьер НЕ срабатывает ===');
  {
    const eid = await makeEmail('УПД № 940056 от 08.12.2026', UPD, buhEmail);
    const r = await intake.intakeEmail(db, {
      email: { id: eid, from_email: buhEmail, subject: 'УПД № 940056', body_text: UPD },
      invoices: [{ attachment: { id: 880301 + tag }, text: UPD, __isInvoice: false }],
      enforceSenderPolicy: true,
    });
    const res = r.results[0] || {};
    ok(res.status !== 'blocked_not_director', `УПД от бухгалтера НЕ заблокирован политикой (status=${res.status})`);
    if (res.doc_id) created.docs.push(res.doc_id);
    if (res.payment_invoice_id) created.pays.push(res.payment_invoice_id);
  }

  console.log('\n=== Без enforceSenderPolicy барьер не активен (ручной разбор) ===');
  {
    const inv = INVOICE.replace(String(tag), String(tag + 3));
    const eid = await makeEmail('Ручной разбор', inv, buhEmail);
    const r = await intake.intakeEmail(db, {
      email: { id: eid, from_email: buhEmail, subject: 'Ручной разбор', body_text: inv },
      invoices: [{ attachment: { id: 880401 + tag }, text: inv, __isInvoice: true }],
    });
    const res = r.results[0];
    ok(res.status !== 'blocked_not_director', 'без флага — старое поведение (не blocked)');
    if (res.doc_id) created.docs.push(res.doc_id);
    if (res.payment_invoice_id) created.pays.push(res.payment_invoice_id);
  }

  // Уборка своих данных
  try {
    if (created.docs.length) {
      await db.query(`DELETE FROM doc_email_intake WHERE doc_id = ANY($1::int[])`, [created.docs]);
      await db.query(`DELETE FROM doc_registry WHERE id = ANY($1::int[])`, [created.docs]);
    }
    if (created.pays.length) await db.query(`DELETE FROM payment_invoices WHERE id = ANY($1::int[])`, [created.pays]);
    if (created.emails.length) {
      await db.query(`DELETE FROM email_attachments WHERE email_id = ANY($1::int[])`, [created.emails]);
      await db.query(`DELETE FROM doc_email_intake WHERE email_id = ANY($1::int[])`, [created.emails]);
      await db.query(`DELETE FROM emails WHERE id = ANY($1::int[])`, [created.emails]);
    }
    await db.query(`DELETE FROM emails WHERE direction='outbound' AND body_text LIKE '%врата Асгарда для счетов через почту закрыты%' AND created_at > NOW() - INTERVAL '10 minutes'`);
    // Автоответы, которые sendAutoReply записал в emails (мы их не собирали в created.emails).
    await db.query(`DELETE FROM emails WHERE created_at > NOW() - INTERVAL '5 minutes' AND (subject LIKE 'Re:%' AND from_email='crm@asgard-service.com')`);
    if (createdAccount) {
      await db.query(`UPDATE emails SET account_id=NULL WHERE account_id=$1`, [createdAccount]).catch(() => {});
      await db.query(`DELETE FROM email_accounts WHERE id=$1`, [createdAccount]).catch(() => {});
    }
  } catch (e) {
    console.warn('cleanup: ' + e.message);
  }

  await db.end();
  console.log('\n────────────────────────────');
  console.log(`ИТОГ почтовой политики счетов: PASS ${pass} / FAIL ${fail}`);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('CRASH', e); process.exit(1); });
