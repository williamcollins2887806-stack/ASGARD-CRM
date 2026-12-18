'use strict';

/**
 * src/services/email-invoice-policy.js
 *
 * Правило заказчика (18.12.2026): почтовый intake счетов на ящик CRM работает
 * ТОЛЬКО для директоров. Если счёт на почту CRM прислал кто-либо другой
 * (сотрудник, РП, бухгалтерия, внешний отправитель), счёт НЕ обрабатывается и
 * в ответ уходит автоуведомление: «Воин, врата Асгарда для счетов через почту
 * закрыты...» — с подсказкой отправить счёт через СРМ («Мои заявки»).
 *
 * Здесь — единая точка проверки роли отправителя и отправки уведомления,
 * чтобы не размножать список директоров по коду.
 */

const DIRECTOR_ROLES = ['DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
const EMAIL_INVOICE_CLOSED_MODE = 'invoice_email_closed';

/** Должность директора? */
function isDirectorRole(role) {
  const r = String(role || '').toUpperCase().trim();
  if (!r) return false;
  return DIRECTOR_ROLES.includes(r) || r === 'DIRECTOR' || r.startsWith('DIRECTOR_');
}

/** Достать чистый адрес из «Имя <addr@dom>» / «addr@dom». */
function extractAddr(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/<([^>]+)>/);
  const src = (m ? m[1] : s).trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(src) ? src.toLowerCase() : '';
}

/**
 * Определить роль отправителя письма по его адресу.
 * Источники (в порядке надёжности): users.email, user_email_aliases, employees.email.
 *
 * @returns {Promise<{address:string, roles:string[], isDirector:boolean, matched:boolean}>}
 */
async function resolveSenderInfo(db, email) {
  let from = String((email && (email.from_email || email.from)) || '').trim();
  if (!from && email && email.id) {
    try {
      const r = await db.query('SELECT from_email FROM emails WHERE id=$1', [email.id]);
      if (r.rows && r.rows[0]) from = String(r.rows[0].from_email || '');
    } catch (_) { /* письма нет — адрес пустой */ }
  }
  const addr = extractAddr(from);
  if (!addr) return { address: '', roles: [], isDirector: false, matched: false };
  const roles = new Set();
  try {
    const r = await db.query(
      `SELECT role FROM users WHERE lower(email)=$1 AND COALESCE(is_active,true)=true`,
      [addr]);
    for (const row of (r.rows || [])) if (row.role) roles.add(String(row.role));
  } catch (_) { /* таблица/поле недоступны */ }
  if (!roles.size) {
    try {
      const r = await db.query(
        `SELECT u.role FROM user_email_aliases a
           JOIN users u ON u.id = a.user_id
          WHERE lower(a.email)=$1 AND COALESCE(u.is_active,true)=true`,
        [addr]);
      for (const row of (r.rows || [])) if (row.role) roles.add(String(row.role));
    } catch (_) { /* алиасов нет */ }
  }
  if (!roles.size) {
    try {
      const r = await db.query(
        `SELECT u.role FROM employees e
           JOIN users u ON u.id = e.user_id
          WHERE lower(e.email)=$1 AND COALESCE(u.is_active,true)=true`,
        [addr]);
      for (const row of (r.rows || [])) if (row.role) roles.add(String(row.role));
    } catch (_) { /* сотрудников нет */ }
  }
  const list = [...roles];
  return {
    address: addr,
    roles: list,
    isDirector: list.some(isDirectorRole),
    matched: list.length > 0,
  };
}

/**
 * Быстрый пре-фильтр: письмо/вложения «похожи на СЧЁТ НА ОПЛАТУ».
 *
 * Важно: УПД, акт, счёт-фактура, ТОРГ-12, чек — это ЗАКРЫВАЮЩИЕ документы,
 * а не счёт на оплату. Их intake должен по-прежнему прикреплять к карточке
 * счёта независимо от роли отправителя. Поэтому закрывающие маркеры
 * исключаем, а «счёт» без уточнения «на оплату» считаем счётом только если
 * нет признаков закрывающего документа.
 */
function looksLikeInvoiceEmail(email, attachments) {
  const subject = String((email && email.subject) || '');
  const body = String((email && (email.body_text || email.body)) || '');
  const names = (attachments || []).map((a) => String((a && (a.original_filename || a.filename)) || ''));
  const hay = `${subject}\n${names.join('\n')}`;
  const low = hay.toLowerCase();

  // Закрывающие документы и заявки — НЕ счёт на оплату (даже если внутри есть «итого»/«сумма»).
  const CLOSING_RE = /(универсальн\S*\s+передаточн|(?<![а-яёa-z])упд(?![а-яёa-z])|сч[её]т[-\s]*фактур|сч[её]т\s+фактур|(?<![а-яёa-z])акт(?![а-яёa-z])|торг[-\s]?12|товарн\S*\s+накладн|кассов\S*\s+чек|товарн\S*\s+чек|заявк[аи]\b|договор\S*\s*(?:поставк|подряд|оказан|аренд|лизинг))/i;
  const INVOICE_RE = /(сч[её]т\s+на\s+оплату|(?:^|[^а-яёa-z])сч[её]т\s*(?:№|n|no|номер)|(?:^|[^а-яёa-z])invoice(?![а-яёa-z])|(?:^|[^а-яёa-z])инвойс(?![а-яёa-z])|(?:^|[^а-яёa-z])сч[её]т[_\-\s.]*\d)/i;
  if (CLOSING_RE.test(low) && !INVOICE_RE.test(hay)) return false;
  if (INVOICE_RE.test(hay)) return true;

  // Счёт в теле письма (банковские реквизиты + просьба оплатить).
  if (/(бик\s*[:№]?\s*\d{9}|р\/?сч?\s*[:№]?\s*\d{20}|к\/сч?\s*[:№]?\s*\d{20})/i.test(body)
      && /(к\s+оплате|итого|на\s+сумму|прошу\s+оплатить|просим\s+оплатить)/i.test(body)) {
    return true;
  }
  // «счёт» в теме без закрывающих маркеров.
  return /(^|[^а-яёa-z])сч[её]т([^а-яёa-z]|$)/i.test(subject) && !CLOSING_RE.test(low);
}

/**
 * Заблокировать обработку счёта от не-директора и один раз отправить автоответ.
 *
 * @returns {Promise<{status:'blocked_not_director', reason:string, role:string, notified:boolean}>}
 */
async function blockInvoiceEmailForNonDirector(db, opts = {}) {
  const { email, emailId: rawEmailId, attachmentId = null } = opts || {};
  const info = opts.senderInfo || await resolveSenderInfo(db, email);
  const emailId = rawEmailId || (email && email.id) || null;
  const roleLabel = (info.roles && info.roles[0]) || (info.matched ? 'other' : 'unknown');
  const errTag = 'invoice_email_closed:' + roleLabel;

  // 1) Журнал: отмечаем, что вложение отклонено, без создания реестра/заявки.
  let already = false;
  try {
    if (emailId) {
      const ex = attachmentId
        ? await db.query(
          `SELECT id FROM doc_email_intake WHERE email_id=$1 AND attachment_id=$2 LIMIT 1`,
          [emailId, attachmentId])
        : await db.query(
          `SELECT id FROM doc_email_intake WHERE email_id=$1 AND error LIKE 'invoice_email_closed:%' LIMIT 1`,
          [emailId]);
      already = !!(ex.rows && ex.rows[0]);
    }
    if (emailId && attachmentId && !already) {
      await db.query(
        `INSERT INTO doc_email_intake(email_id, attachment_id, status, parse_raw, error)
         VALUES ($1,$2,'rejected',$3::jsonb,$4)
         ON CONFLICT (email_id, attachment_id) WHERE email_id IS NOT NULL AND attachment_id IS NOT NULL
         DO UPDATE SET status='rejected', error=EXCLUDED.error, parse_raw=EXCLUDED.parse_raw, updated_at=NOW()`,
        [emailId, attachmentId, JSON.stringify({
          blocked: 'invoice_email_closed',
          sender_role: roleLabel,
          sender: info.address || null,
        }), errTag]);
    } else if (emailId && !attachmentId && !already) {
      await db.query(
        `INSERT INTO doc_email_intake(email_id, attachment_id, status, parse_raw, error)
         VALUES ($1,NULL,'rejected',$2::jsonb,$3)`,
        [emailId, JSON.stringify({
          blocked: 'invoice_email_closed',
          sender_role: roleLabel,
          sender: info.address || null,
        }), errTag]);
    }
  } catch (e) {
    console.warn('[email-invoice-policy] журнал блокировки: ' + (e && e.message));
  }

  // 2) Автоответ — один раз на письмо (если ранее по нему уже писали — не спамим).
  //    Не отвечаем самим себе: если отправитель — ящик CRM/системный робот,
  //    автоответ вернулся бы в тот же ящик и мог бы зациклиться.
  let notified = false;
  const skipReply = !info.address
    || /^(no-?reply|postmaster|mailer-daemon|bounces?)@/i.test(info.address)
    || await isSystemMailbox(db, info.address);
  if (emailId && !already && !skipReply) {
    try {
      const { sendAutoReply } = require('./crm-mailer');
      const res = await sendAutoReply(db, {
        emailId,
        mode: EMAIL_INVOICE_CLOSED_MODE,
        log: console,
      });
      notified = !!(res && (res.ok || res.sent || res.fallback));
    } catch (e) {
      console.warn('[email-invoice-policy] автоответ не отправлен: ' + (e && e.message));
    }
  }
  return {
    status: 'blocked_not_director',
    reason: 'director_only',
    role: roleLabel,
    notified,
  };
}

/** Ящик компании/CRM (сам себя не уведомляем, иначе возможен цикл). */
async function isSystemMailbox(db, addr) {
  const a = String(addr || '').trim().toLowerCase();
  if (!a) return false;
  try {
    const r = await db.query(
      `SELECT 1 FROM email_accounts WHERE lower(email_address)=$1 AND COALESCE(is_active,true)=true LIMIT 1`,
      [a]);
    if (r.rows && r.rows[0]) return true;
  } catch (_) { /* таблица недоступна — не блокируем */ }
  return false;
}

module.exports = {
  DIRECTOR_ROLES,
  EMAIL_INVOICE_CLOSED_MODE,
  isDirectorRole,
  extractAddr,
  resolveSenderInfo,
  looksLikeInvoiceEmail,
  isSystemMailbox,
  blockInvoiceEmailForNonDirector,
};
