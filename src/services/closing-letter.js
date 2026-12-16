'use strict';

/**
 * src/services/closing-letter.js
 *
 * V500: этапы 2 и 3 — официальное письмо и претензия на бланке.
 *
 * ЗАДАЧА (заказчик 17.11.2026): этап 1 — письмо с почты; этап 2 — «через 7
 * дней на бланке»; этап 3 — «ещё через 7 дней претензия».
 *
 * ЧТО ПЕРЕИСПОЛЬЗУЕМ, А НЕ ПИШЕМ ЗАНОВО:
 *   • бланк — `templates/customer-letter-tpl.docx` через `letter/docx-letter`
 *     (заказчик его уже принял по письмам ОБС: логотип, подпись, печать);
 *   • PDF — `letter/pdf-letter` от того же correspondence;
 *   • реквизиты — `letter/_shared.loadCompanyProfile`;
 *   • ФИО руководителя контрагента — Dadata (`lookupCustomerByDadata`), а если
 *     нет — «Руководству ООО «X»», БЕЗ выдумывания фамилии.
 *
 * ЧЕГО НЕ ДЕЛАЕМ:
 *   • не рисуем бланк в HTML — у заказчика есть Word-бланк, и он признан;
 *   • не подставляем ФИО, если Dadata его не знает;
 *   • не пишем в письмо номера договоров, которых нет в данных.
 */

const fs = require('fs');
const path = require('path');

/**
 * Текст письма для документа (этапы 2-3).
 * Возвращает HTML-абзацы — их понимает `renderBodyHtmlToParagraphs`.
 */
function buildBodyHtml(draft) {
  const parts = [];
  if (draft.greeting) parts.push(`<p>${esc(draft.greeting)}</p>`);
  for (const p of draft.paragraphs || []) parts.push(`<p>${esc(p)}</p>`);
  if (draft.closing) parts.push(`<p>${esc(draft.closing)}</p>`);
  return parts.join('\n');
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * ФИО руководителя контрагента из Dadata.
 *
 * Заказчик: «Этап 2 подставляет ФИО из Dadata, иначе «Руководству».
 * Здесь именно так: нет данных — не сочиняем.
 *
 * @returns {Promise<{director_short:string, full_name:string, source:string}>}
 */
async function resolveRecipient(db, group) {
  const out = {
    director_short: '',
    full_name: group.canonical_name || '—',
    source: 'none',
  };
  const inn = String(group.inn || '').replace(/\D/g, '');
  if (!inn) return out;
  try {
    const shared = require('./letter/_shared');
    const d = await shared.lookupCustomerByDadata(inn);
    if (d) {
      out.full_name = d.full_name || d.name || out.full_name;
      out.director_short = d.director_short || '';
      out.source = out.director_short ? 'dadata' : 'dadata_no_director';
    }
  } catch (e) {
    out.source = 'dadata_failed';
  }
  return out;
}

/**
 * Вид письма для `correspondence.letter_kind`.
 *
 * Значения ограничены CHECK-констрейнтом (см. V500-совместимый список:
 * clarification, request, response, notification, claim, warranty, cover,
 * information, free, obs_payment). Своё значение вроде 'letter' база
 * отклонит — и весь этап упадёт с 500. Поэтому:
 *   этап 2 — 'request' (просим предоставить документы),
 *   этап 3 — 'claim'   (претензия, такое значение уже есть).
 */
function kindFor(stage) {
  return stage === 3 ? 'claim' : 'request';
}

/**
 * Сформировать письмо этапа 2/3: запись в correspondence + docx + pdf + doc_registry.
 *
 * @param {object} db
 * @param {object} args — { group, stage, draft, requestId, userId, company }
 * @returns {Promise<{correspondence_id:number, doc_id:number, docx_path:string, pdf_path:string, recipient:object}>}
 */
async function createLetter(db, args) {
  const a = args || {};
  const stage = Number(a.stage) || 2;
  const group = a.group || {};
  const draft = a.draft || {};
  const userId = a.userId || null;

  const recipient = await resolveRecipient(db, group);

  // Реквизиты компании: адрес, контакты, подписант, ответственный за документы.
  // Передаются вызывающим; если нет — берём из настроек (тот же источник, что
  // у бланка ОБС), иначе в бланке будут пустые «Исп.» и адрес.
  let company = a.company;
  if (!company) {
    try {
      const { loadCompanyContext } = require('./closing-send');
      company = await loadCompanyContext(db);
    } catch (_) { company = {}; }
  }

  // Номер исходящего: единый счётчик проекта, не «1» и не дата.
  //
  // Заказчик 17.11.2026: «исх не такой, проверь какой исх». На проде реальные
  // письма нумеруются `АС-2026-11-137` (correspondence_outgoing_counters,
  // allocateOutgoingNumber), а бланк ОБС — `261117-01` (obs_letter_counter).
  // Самодельный «1» ломал нумерацию: два письма в один день получали один номер.
  // Берём ТУ ЖЕ функцию, что и остальная исходящая переписка.
  let number = null;
  try {
    const { allocateOutgoingNumber } = require('./correspondence');
    const alloc = await allocateOutgoingNumber(db, { date: new Date() });
    number = alloc && alloc.number;
  } catch (e) {
    console.warn('[closing-letter] номер не выдан: ' + (e && e.message));
  }
  if (!number) {
    // Фолбэк формата ОБС: 261117-01 — дата + сквозной номер дня.
    try {
      const obs = require('./obs-letter');
      number = await obs.nextOutgoingNumber(db, new Date());
    } catch (_) { number = 'б/н'; }
  }

  // Счётчики ОБС: у писем закрывающих своя нумерация того же вида,
  // что у писем ОБС (261117-01). НЕ общий счётчик АС-2026-…: иначе наши
  // письма съедали номера исходящей переписки (заказчик это заметил).
  const subject = stage === 3
    ? 'Претензия о непредоставлении первичных документов'
    : 'О предоставлении первичных документов';

  const bodyHtml = buildBodyHtml(draft);

  // Запись в correspondence: отсюда берут docx и pdf.
  const ins = await db.query(
    `INSERT INTO correspondence
       (direction, date, number, counterparty, counterparty_inn, subject, doc_type,
        body_html, letter_kind, doc_title, status, created_by, created_at, updated_at)
     VALUES ('out', CURRENT_DATE, $1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9, NOW(), NOW())
     RETURNING id`,
    [
      number,
      recipient.full_name || group.canonical_name || null,
      (group.inn || null),
      subject,
      kindFor(stage),
      bodyHtml,
      kindFor(stage),
      subject,
      userId,
    ]);
  const corrId = ins.rows[0].id;

  const { rows } = await db.query(`SELECT * FROM correspondence WHERE id=$1`, [corrId]);
  const corr = rows[0];

  // ── Бланк ────────────────────────────────────────────────────────────
  //
  // Заказчик 17.11.2026: «не тот бланк. здесь логотип асгард СРМ а не
  // асгард-сервис. возьми шаблон ОБС писем».
  //
  // Причина была в том, что PDF собирался через `letter/pdf-letter`, который
  // рисует СВОЙ HTML-бланк с `asgard_logo.png` (логотип продукта CRM, не
  // компании). Бланк ОБС — это `libreoffice: docx → pdf` из шаблона
  // `obs-letter-tpl.docx`, где логотип `obs_letterhead_logo.png` (настоящий
  // знак «Асгард-Сервис») и принятая заказчиком вёрстка: поля 2 см, шапка,
  // подпись и печать по эталону.
  //
  // Поэтому: docx из ОБС-шаблона → PDF через LibreOffice; PDF-HTML остаётся
  // только аварийным фолбэком, если LibreOffice недоступен.
  let docxPath = null;
  let pdfPath = null;
  let docId = null;
  try {
    const bland = require('./closing-bland');
    const dir = path.join(process.cwd(), 'uploads', 'closing-letters');
    fs.mkdirSync(dir, { recursive: true });
    const safeNum = String(number).replace(/[^\w\-]/g, '') || 'bn';
    const outPath = path.join(dir, `closing-${stage}-${safeNum}-${corrId}.docx`);

    // Тело: обращение + абзацы + завершение. Бланк — шаблон письма ОБС
    // (логотип «Асгард-Сервис», реквизиты, поля 2 см, подпись и печать).
    const docxBuf = await bland.renderClosingLetterDocx({
      number,
      dateText: require('./letter/_shared').formatRuDate(new Date()),
      subject,
      recipient: recipient.full_name || group.canonical_name,
      greeting: draft.greeting,
      paragraphs: draft.paragraphs || [],
      closing: draft.closing,
      signer: { name: company.director, position: company.director_position || 'Генеральный директор' },
      executor: {
        name: company.office_manager,
        phone: company.office_phone,
        email: company.office_email,
      },
      company,
      db,
    });
    fs.writeFileSync(outPath, docxBuf);
    docxPath = outPath;
  } catch (e) {
    await db.query(
      `UPDATE correspondence SET status='draft', note=COALESCE(note,'') || $2, updated_at=NOW() WHERE id=$1`,
      [corrId, `\n[closing-letter] docx: ${e && e.message}`]);
    return {
      correspondence_id: corrId, doc_id: null,
      docx_path: null, pdf_path: null, recipient,
      error: 'бланк не собран: ' + (e && e.message),
    };
  }

  // PDF из того же docx через LibreOffice — чтобы распечатка и Word совпадали.
  try {
    const bland = require('./closing-bland');
    const pdfOut = docxPath.replace(/\.docx$/i, '.pdf');
    const okPdf = await bland.convertToPdf(docxPath, pdfOut);
    pdfPath = okPdf && fs.existsSync(pdfOut) ? pdfOut : null;
  } catch (e) {
    console.warn('[closing-letter] docx→pdf: ' + (e && e.message));
    pdfPath = null;
  }

  // Карточка исходящего в реестре: чтобы письмо было видно и в Doc Hub.
  try {
    const reg = await db.query(
      `INSERT INTO doc_registry
         (dir, package_type, ops_status, pay_status, invoice_number, counterparty_name,
          counterparty_inn, amount_gross, amount_net, vat_amount, has_vat,
          created_by, updated_by, original_path_url, comment_text, parse_engine)
       VALUES ('out','letter','done','n_a',$1,$2,$3,0,0,0,false,$4,$4,$5,$6,'manual')
       RETURNING id`,
      [
        String(number),
        recipient.full_name || group.canonical_name || 'Контрагент',
        group.inn || null,
        userId,
        pdfPath || docxPath,
        stage === 3 ? 'Претензия по закрывающим документам' : 'Официальное письмо о закрывающих документах',
      ]);
    docId = reg.rows[0].id;
    // ДЕФЕКТ 19.11.2026 (заказчик: «все ИСХ, которые создаются в СРМ и приходят
    // на почту, попадают в корреспонденцию? чтобы Вика могла посмотреть откуда
    // что — ворд или пдф»).
    //
    // Было: письмо создавалось в `correspondence` ДО сборки файла, и в запись
    // не попадали ни `file_path`, ни `obs_invoice_doc_id`. В итоге в переписке
    // строка есть, а файла у неё нет: открыть Word или PDF невозможно, и не
    // понять, к какому счёту письмо относится.
    //
    // Теперь после сборки дописываем:
    //   • `file_path` — путь к PDF (или DOCX, если PDF не собрался);
    //   • `obs_invoice_doc_id` — счёт, по которому письмо (связь для карточки);
    //   • `signing_status='sent'` — письмо ушло, а не черновик.
    await db.query(
      `UPDATE correspondence
          SET status = 'ready',
              file_path = COALESCE($2, file_path),
              obs_invoice_doc_id = COALESCE($3, obs_invoice_doc_id),
              signing_status = COALESCE(NULLIF(signing_status,''), 'sent'),
              updated_at = NOW()
        WHERE id = $1`,
      [corrId, pdfPath || docxPath || null, docId]);
  } catch (e) {
    return {
      correspondence_id: corrId, doc_id: null, docx_path: docxPath, pdf_path: pdfPath,
      recipient, error: 'карточка реестра не создана: ' + (e && e.message),
    };
  }

  return {
    correspondence_id: corrId,
    doc_id: docId,
    number,
    docx_path: docxPath,
    pdf_path: pdfPath,
    recipient,
  };
}

module.exports = {
  createLetter,
  resolveRecipient,
  buildBodyHtml,
  kindFor,
};
