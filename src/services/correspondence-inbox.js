'use strict';

/**
 * src/services/correspondence-inbox.js
 *
 * V502: свои исходящие письма, пришедшие на почту, — в переписку.
 *
 * ЗАДАЧА (заказчик 19.11.2026): «проверь все исх, которые создаются в СРМ и
 * приходят на почту — они попадают в корреспонденцию? если нет, то должны.
 * Чтобы Вика могла посмотреть, откуда что, открыть ворд или пдф».
 *
 * ЧТО БЫЛО. Письмо, отправленное из CRM, возвращается копией в ящик CRM
 * (BCC). Intake видит его, распознаёт как «наш документ» (`ownCompanyLetter`)
 * и… просто возвращает статус `own_document`. В реестр не пишет, в
 * `correspondence` не пишет. Итог на проде: 101 письмо за неделю, ни одного
 * в переписке. Вика не может открыть ни номер, ни файл.
 *
 * ЧТО ДЕЛАЕТ. Регистрирует такое письмо в `correspondence` со ссылкой на
 * исходный файл, чтобы в переписке была строка с номером, адресатом, датой и
 * кнопкой «открыть».
 *
 * ЧЕГО НЕ ДЕЛАЕТ:
 *   • не создаёт строку реестра — письмо уже есть там (его создал отправитель);
 *   • не дублирует запись, если письмо с таким номером уже в переписке;
 *   • не трогает входящие письма контрагентов — только наши исходящие.
 */

const fs = require('fs');
const path = require('path');

/** Номер исходящего из темы или текста: «Исх. № АС-2026-11-161», «261118-04». */
function extractOutgoingNumber(subject, text) {
  const s = `${subject || ''}\n${text || ''}`;
  // Явная форма с «Исх.» — приоритет. Хвост «_» появляется, когда имя файла
  // собрано как «Исх. _261118-04 …» — это тот же номер, без разделителя.
  const expl = s.match(/(?:^|\n)\s*(?:исх\.?|исходящ\S*)\s*№?\s*[_.]?\s*([\wА-Яа-яЁё][\wА-Яа-яЁё./-]{2,40})/i);
  if (expl) return expl[1].replace(/[.,;:_]+$/, '').trim();
  // Наш формат «АС-2026-11-161» где угодно.
  const asForm = s.match(/\b([А-ЯЁ]{2}-\d{4}-\d{2}-\d{1,4})\b/);
  if (asForm) return asForm[1];
  // Формат ОБС «261118-04».
  const obsForm = s.match(/\b(\d{6}-\d{2})\b/);
  if (obsForm) return obsForm[1];
  return null;
}

/** Номер счёта, по которому письмо: «по счёту № УТ-2633», «Счёт №КР-5050». */
function extractInvoiceNumber(subject, text) {
  const s = `${subject || ''}\n${text || ''}`;
  const m = s.match(/сч[её]т\S*\s*(?:на\s+оплату\s*)?[№N]\s*([\wА-Яа-яЁё][\wА-Яа-яЁё./-]{1,40})/i);
  if (!m) return null;
  return m[1].replace(/[.,;:)]+$/, '').trim();
}

/**
 * Зарегистрировать наше исходящее письмо в переписке.
 *
 * @param {object} db
 * @param {object} args — { email, parsed, text, emailId }
 * @returns {Promise<{ok:boolean, correspondence_id?:number, reason?:string}>}
 */
async function registerOwnOutgoing(db, args) {
  const a = args || {};
  const email = a.email || {};
  const subject = String(email.subject || '');
  const text = String(a.text || email.body_text || '');

  // Номер и файл можно передать снаружи: при backfill они надёжнее берутся
  // из ИМЕНИ файла («Исх. _261118-04 … .pdf»), чем из тела письма.
  const number = a.overrideNumber || extractOutgoingNumber(subject, text);
  const invoiceNo = a.overrideInvoice || extractInvoiceNumber(subject, text);

  // Без номера регистрировать нечего: в переписке нужен идентификатор.
  // Такие письма (уведомления CRM, дайджесты) — не переписка с контрагентом.
  if (!number) return { ok: false, reason: 'no_number' };

  // Уже есть — не дублируем. Один и тот же исходящий возвращается копией
  // и от отправителя, и из BCC CRM.
  try {
    const dup = await db.query(
      `SELECT id FROM correspondence
        WHERE deleted_at IS NULL AND direction = 'out'
          AND lower(trim(number)) = lower(trim($1))
        LIMIT 1`, [number]);
    if (dup.rows[0]) return { ok: true, correspondence_id: dup.rows[0].id, reason: 'already' };
  } catch (_) { /* продолжаем */ }

  // Адресат: для своих писем получатель — контрагент, а не наш ящик.
  const counterparty = (a.parsed && (a.parsed.counterparty_name || a.parsed.payee_name))
    || guessCounterparty(subject) || null;

  // Файл: переданный снаружи (backfill по имени вложения), иначе первое
  // вложение письма. Без файла запись всё равно нужна: в переписке будет
  // номер и тема, а файл подтянется из реестра по номеру.
  let filePath = null;
  let attachName = null;
  if (a.overrideAttachmentId) {
    try {
      const one = await db.query(
        `SELECT filename, original_filename, file_path
           FROM email_attachments WHERE id = $1`, [a.overrideAttachmentId]);
      if (one.rows[0]) {
        filePath = one.rows[0].file_path || null;
        attachName = one.rows[0].original_filename || one.rows[0].filename || null;
      }
    } catch (_) { /* ниже пробуем по письму */ }
  }
  if (!filePath) {
    try {
      const atts = await db.query(
        `SELECT filename, original_filename, file_path, mime_type
           FROM email_attachments WHERE email_id = $1
          ORDER BY (mime_type = 'application/pdf') DESC, id LIMIT 1`, [a.emailId]);
      if (atts.rows[0]) {
        filePath = atts.rows[0].file_path || null;
        attachName = atts.rows[0].original_filename || atts.rows[0].filename || null;
      }
    } catch (_) { /* без файла тоже годится */ }
  }

  // Счёт, к которому относится письмо: по номеру из темы.
  let invoiceDocId = null;
  if (invoiceNo) {
    try {
      const d = await db.query(
        `SELECT id FROM doc_registry
          WHERE deleted_at IS NULL AND dir = 'in'
            AND lower(regexp_replace(coalesce(invoice_number,''), '[^0-9a-zA-Zа-яА-ЯёЁ/]', '', 'g'))
              = lower(regexp_replace($1, '[^0-9a-zA-Zа-яА-ЯёЁ/]', '', 'g'))
          ORDER BY id DESC LIMIT 1`, [invoiceNo]);
      if (d.rows[0]) invoiceDocId = d.rows[0].id;
    } catch (_) { /* связь необязательна */ }
  }

  const body = text || subject;
  try {
    const ins = await db.query(
      `INSERT INTO correspondence
         (direction, date, number, subject, body, content, counterparty,
          status, doc_type, letter_kind, doc_title, doc_sub,
          signing_status, file_path, created_by, created_at, updated_at)
       VALUES ('out', CURRENT_DATE, $1, $2::text, $3::text, $3::text, $4::text,
               'sent', 'letter', 'free', $2::text, $5::text,
               'sent', $6::text, $7, NOW(), NOW())
       RETURNING id`,
      [
        number,
        subject || `Исходящее № ${number}`,
        body.slice(0, 20000),
        counterparty,
        invoiceNo ? `по счёту № ${invoiceNo}` : null,
        filePath,
        a.userId || null,
      ]);
    return {
      ok: true,
      correspondence_id: ins.rows[0].id,
      number,
      invoice_doc_id: invoiceDocId,
      attachment: attachName,
    };
  } catch (e) {
    return { ok: false, reason: 'insert_failed: ' + (e && e.message) };
  }
}

/** Адресат из темы: «… — ООО «X»», «Re: … для ООО X». */
function guessCounterparty(subject) {
  const s = String(subject || '');
  const m = s.match(/(?:—|-|для)\s*((?:ООО|АО|ПАО|ИП)\s*[«"']?[^,;]{2,60})/i);
  return m ? m[1].trim() : null;
}

module.exports = { registerOwnOutgoing, extractOutgoingNumber, extractInvoiceNumber };
