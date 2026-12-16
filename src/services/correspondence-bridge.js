'use strict';

/**
 * src/services/correspondence-bridge.js
 *
 * V503: любое письмо НА БЛАНКЕ — в переписку, с привязкой к объекту учёта.
 *
 * ЗАДАЧА (заказчик 19.11.2026): «любое письмо на оф бланке в наш адрес должно
 * лечь в корреспонденцию, и так же если на почту пришло наше исх — тоже должно
 * лечь в корреспонденцию и связаться со строкой реестра, если есть, либо
 * вложиться в тендер / работу / заявку, если это к ним относится».
 *
 * ДВА НАПРАВЛЕНИЯ:
 *   • OUT — наше исходящее вернулось копией (или пришло с почты сотрудника).
 *     Регистрируем в `correspondence`, ищем счёт по номеру, тендер/работу — по
 *     теме и адресату.
 *   • IN — контрагент прислал письмо на бланке («Исх. № …» от него).
 *     Регистрируем как `direction='in'`, привязываем к тому же.
 *
 * ЧЕГО НЕ ДЕЛАЕМ:
 *   • внутренняя переписка сотрудников (нет номера «Исх. №» и нет бланка) —
 *     это не переписка с контрагентом, в переписку не пишем;
 *   • не создаём строки реестра — письмо не счёт. Оно живёт в корреспонденции;
 *   • не дублируем: один номер — одна запись.
 */

const INVOICE_NO_RE = /сч[её]т\S*\s*(?:на\s+оплату\s*)?[№N]\s*([\wА-Яа-яЁё][\wА-Яа-яЁё./-]{1,40})/i;

/** Признак бланка: исходящий номер + реквизиты организации (ИНН или адрес). */
function looksLikeLetterhead(text) {
  const t = String(text || '');
  const hasOutgoing = /(?:^|\n)\s*исх\.?\s*№/im.test(t);
  if (hasOutgoing) {
    // Настоящий бланк всегда несёт реквизиты: ИНН, адрес, телефон или банк.
    return /ИНН|КПП|БИК|р\/с|юридическ\S*\s+адрес|почтов\S*\s+адрес/i.test(t);
  }

  // V504 (20.11.2026): OCR иногда ТЕРЯЕТ строку «Исх. №» на нашем бланке.
  // Реальный случай — att 1475 («Исх. _261119-01 …», письмо 5638): в тексте
  // есть реквизиты Асгарда, банк, адрес — но строки с номером нет, и письмо
  // уходило в `not_invoice:other`, не попадая в переписку.
  //
  // Второй признак бланка: фирменная шапка (наше имя ИЛИ реквизиты с банком)
  // + наличие содержательного текста. Уведомления CRM под это не подпадают:
  // там нет ни реквизитов, ни банка.
  const hasOurHeader = /асгард[\s-]*сервис|asgard[\s-]*service/i.test(t);
  const hasRequisites = /ИНН\s*\/?\s*КПП|БИК\s*\d{9}|р\/с\s*\d{20}/i.test(t);
  const hasBody = t.length > 400;
  return hasOurHeader && hasRequisites && hasBody;
}

/** Исходящий номер письма. */
function outgoingNumber(text, subject) {
  const s = `${subject || ''}\n${text || ''}`;
  const m = s.match(/(?:^|\n)\s*(?:исх\.?|исходящ\S*)\s*№?\s*[_.]?\s*([\wА-Яа-яЁё][\wА-Яа-яЁё./-]{2,40})/i);
  if (!m) return null;
  return m[1].replace(/[.,;:_]+$/, '').trim();
}

/** Номер счёта, если письмо про счёт. */
function invoiceNumber(text, subject) {
  const m = `${subject || ''}\n${text || ''}`.match(INVOICE_NO_RE);
  return m ? m[1].replace(/[.,;:)]+$/, '').trim() : null;
}

/**
 * Найти объект, к которому относится письмо.
 *
 * Порядок: строка реестра (по номеру счёта) → тендер (по номеру/названию) →
 * работа (по объекту) → заявка (по номеру). Возвращает первый уверенный
 * результат; не угадывает при неоднозначности.
 *
 * @returns {Promise<{kind:string, id:number, label:string}|null>}
 */
async function resolveLink(db, ctx) {
  const c = ctx || {};

  // 1. Счёт в реестре — самый точный признак.
  const inv = invoiceNumber(c.text, c.subject);
  if (inv) {
    try {
      const norm = inv.replace(/[^0-9a-zA-Zа-яА-ЯёЁ/]/g, '').toLowerCase();
      const r = await db.query(
        `SELECT d.id, d.invoice_number, d.counterparty_name, d.work_id, d.contract_id
           FROM doc_registry d
          WHERE d.deleted_at IS NULL
            AND lower(regexp_replace(coalesce(d.invoice_number,''),
                  '[^0-9a-zA-Zа-яА-ЯёЁ/]', '', 'g')) = $1
          ORDER BY d.id DESC LIMIT 2`, [norm]);
      if (r.rows.length === 1) {
        const d = r.rows[0];
        return {
          kind: 'doc',
          id: d.id,
          label: `Счёт ${d.invoice_number || ('#' + d.id)}${d.counterparty_name ? ' · ' + d.counterparty_name : ''}`,
          work_id: d.work_id || null,
          contract_id: d.contract_id || null,
        };
      }
    } catch (_) { /* ниже пробуем другие типы */ }
  }

  // 2. Тендер — по номеру процедуры в теме/тексте.
  const tn = String(c.subject || '').match(/(?:№|N|No)\s*(\d{4,}[-\w/]*)/);
  if (tn) {
    try {
      const r = await db.query(
        `SELECT id, tender_number, tender_title FROM tenders
          WHERE tender_number ILIKE $1 ORDER BY id DESC LIMIT 2`, [`%${tn[1]}%`]);
      if (r.rows.length === 1) {
        return { kind: 'tender', id: r.rows[0].id, label: `Тендер № ${r.rows[0].tender_number}` };
      }
    } catch (_) { /* таблицы/колонки может не быть */ }
  }

  // 3. Работа — по названию объекта в теме.
  const subj = String(c.subject || '');
  if (subj.length > 10) {
    try {
      const words = subj.replace(/[^\wА-Яа-яЁё\s-]/g, ' ').split(/\s+/)
        .filter((w) => w.length >= 5).slice(0, 3);
      if (words.length) {
        const r = await db.query(
          `SELECT id, work_title, object_name FROM works
            WHERE work_title ILIKE $1 OR object_name ILIKE $1
            ORDER BY id DESC LIMIT 2`, [`%${words[0]}%`]);
        if (r.rows.length === 1) {
          return {
            kind: 'work', id: r.rows[0].id,
            label: `Работа: ${r.rows[0].work_title || r.rows[0].object_name}`,
          };
        }
      }
    } catch (_) { /* необязательно */ }
  }

  return null;
}

/**
 * Зарегистрировать письмо на бланке в переписке.
 *
 * @param {object} db
 * @param {object} args — { email, text, direction ('out'|'in'), emailId,
 *                          number, filePath, attachmentName, userId }
 * @returns {Promise<{ok:boolean, correspondence_id?:number, link?:object, reason?:string}>}
 */
async function saveLetterhead(db, args) {
  const a = args || {};
  const email = a.email || {};
  const direction = a.direction === 'in' ? 'in' : 'out';
  const text = String(a.text || email.body_text || '');
  const subject = String(email.subject || a.subject || '');

  const number = a.number || outgoingNumber(text, subject);
  if (!number) return { ok: false, reason: 'no_outgoing_number' };

  // Не дублируем: номер + направление — уникальная пара.
  try {
    const dup = await db.query(
      `SELECT id FROM correspondence
        WHERE deleted_at IS NULL AND direction = $1
          AND lower(trim(number)) = lower(trim($2)) LIMIT 1`, [direction, number]);
    if (dup.rows[0]) return { ok: true, correspondence_id: dup.rows[0].id, reason: 'already' };
  } catch (_) { /* продолжаем */ }

  const link = await resolveLink(db, { text, subject });

  const counterparty = direction === 'in'
    ? (a.counterparty || String(email.from_email || '').replace(/@.*$/, '') || null)
    : (a.counterparty || guessOurCounterparty(subject));

  const body = text || subject;
  try {
    const ins = await db.query(
      `INSERT INTO correspondence
         (direction, date, number, subject, body, content, counterparty,
          status, doc_type, letter_kind, doc_title, doc_sub,
          signing_status, file_path, work_id, tender_id, created_by, created_at, updated_at)
       VALUES ($1::varchar, CURRENT_DATE, $2::text, $3::text, $4::text, $4::text, $5::text,
               'sent', 'letter', 'free', $3::text, $6::text,
               'sent', $7::text, $8, $9, $10, NOW(), NOW())
       RETURNING id`,
      [
        direction, number, subject || `Письмо № ${number}`, body.slice(0, 20000),
        counterparty,
        link && link.kind === 'doc' && link.label ? link.label : null,
        a.filePath || null,
        link && link.kind === 'work' ? link.id : (link && link.work_id) || null,
        link && link.kind === 'tender' ? link.id : null,
        a.userId || null,
      ]);
    return { ok: true, correspondence_id: ins.rows[0].id, number, link, direction };
  } catch (e) {
    // Гонка по уникальному номеру — это не ошибка, запись уже есть.
    if (/duplicate key/i.test(String(e && e.message))) {
      const again = await db.query(
        `SELECT id FROM correspondence WHERE lower(trim(number)) = lower(trim($1))
          AND direction = $2 LIMIT 1`, [number, direction]).catch(() => ({ rows: [] }));
      return { ok: true, correspondence_id: again.rows[0] && again.rows[0].id, reason: 'already' };
    }
    return { ok: false, reason: 'insert_failed: ' + (e && e.message) };
  }
}

/** Адресат нашего письма — из темы («— ООО «X»», «для ООО X»). */
function guessOurCounterparty(subject) {
  const m = String(subject || '').match(/(?:—|-|для)\s*((?:ООО|АО|ПАО|ИП)\s*[«"']?[^,;]{2,60})/i);
  return m ? m[1].trim() : null;
}

module.exports = {
  looksLikeLetterhead,
  saveLetterhead,
  resolveLink,
  outgoingNumber,
  invoiceNumber,
};
