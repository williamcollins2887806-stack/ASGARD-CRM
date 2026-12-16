'use strict';

/**
 * src/services/closing-intake.js
 *
 * V498: УПД, счёт-фактура, акт, чек по существующему счёту.
 *
 * ЖАЛОБА (заказчик 16.11.2026): «если на почту CRM приходят УПД или СФ или акт
 * или чек по какому-то счёту, то эти документы нужно добавить в карточку и
 * отметить, что скан получен. Если вдруг не получилось связать, то не создавать
 * строку».
 *
 * ЧТО БЫЛО. `intakeOne` отклонял всё, что не счёт: `not_invoice:waybill`,
 * `not_invoice:act`, `not_invoice:other`. На проде за месяц так потеряно
 * 46 документов: УПД Экоцентра КР-4724 и КР5050, счёт-фактура Гомзяковой,
 * УПД по УЦПБ, расходная накладная. Счета при этом стоят в «ждём
 * закрывающие», хотя документ лежит в почте.
 *
 * ЧТО ДЕЛАЕМ.
 *   1. Ищем строку-счёт (номер → сумма+ИНН → тред письма).
 *   2. Нашли — пишем файл в `attachments`, запись в `closing_json`,
 *      `sf_received_at`, статус `done`. Новой строки НЕТ.
 *   3. Не нашли — строку НЕ создаём, пишем `closing_unlinked` и уведомляем
 *      бухгалтерию. Мусора в реестре не появляется.
 *
 * Формат `closing_json` — тот же, что уже использует фронт
 * (`doc-hub.js`: hasClosingDoc / closingCell / CLOSING_KINDS), поэтому
 * карточка покажет документ без правок UI.
 */

const docAtt = require('./doc-attachments');
const traffic = require('../lib/doc-traffic');

const KYR = '[а-яёА-ЯЁ]';
// ВАЖНО: `\bУПД\b` с кириллицей НЕ работает — в JS `\b` считается только по
// ASCII-слову («УПД» и «_» оба word-символы для \w? нет: \w — ASCII, поэтому
// кириллица для \b не «слово», и граница там, где её нет). Проверено на
// реальном файле «АГПЗ ЧУЗ КБ РЖД-МЕДИЦИНА УПД _9390 от 31.10.26.pdf»:
// /\bУПД\b/ даёт false. Поэтому явные lookaround по кириллице.
const RE_UPD = /(?<![а-яё])УПД(?![а-яё])/i;
const RE_SF = /(?<![а-яё])сч[её]т[-\s]*фактур|(?<![а-яё])СФ(?![а-яё])/i;

/** Вид закрывающего документа для closing_json (значения из CLOSING_KINDS). */
function closingKind(cls, text, fileName) {
  const src = `${text || ''} ${fileName || ''}`;
  if (/универсальн\S*\s+передаточн/i.test(src) || RE_UPD.test(src)) return 'УПД';
  if (RE_SF.test(src)) return 'СФ';
  if (/торг[-\s]?12/i.test(src)) return 'ТОРГ-12';
  if (/кассов\S*\s+чек|товарн\S*\s+чек|\bчек\b/i.test(src)) return 'Чек';
  if (/акт\s+(выполненных|оказанных|сдачи-при[её]мки)/i.test(src)) return 'Акт';
  if ((cls && cls.kind) === 'waybill') return 'УПД';
  if ((cls && cls.kind) === 'act') return 'Акт';
  return 'Иное';
}

/** Кандидат ли это закрывающего документа. */
function isClosingKind(cls, text, fileName) {
  if (!cls) return false;
  if (cls.is_invoice) return false;
  if (cls.kind === 'request' || cls.kind === 'contract' || cls.kind === 'letter') return false;
  if (['waybill', 'act', 'certificate', 'closing'].includes(cls.kind)) return true;
  const src = `${text || ''} ${fileName || ''}`;
  return /универсальн\S*\s+передаточн/i.test(src) || RE_UPD.test(src)
    || RE_SF.test(src) || /кассов\S*\s+чек|товарн\S*\s+чек|торг[-\s]?12/i.test(src);
}

/**
 * Приложить закрывающий документ к счёту.
 *
 * @param {object} db
 * @param {object} opts
 * @param {object} opts.cls         — результат classifyDocument
 * @param {object} opts.parsed      — разобранные реквизиты (номер/сумма/ИНН)
 * @param {string} opts.text        — текст документа
 * @param {number} opts.emailId
 * @param {number} opts.attachmentId
 * @param {string} opts.filePath
 * @param {string} opts.fileName
 * @param {object} [opts.email]     — письмо (для поиска по треду)
 * @param {object} [opts.log]
 * @param {boolean} [opts.dryRun]
 * @returns {Promise<{status:string, doc_id?:number, kind?:string, reason?:string}>}
 */
async function attachClosingDoc(db, opts) {
  const {
    cls, parsed = {}, text = '', emailId = null, attachmentId = null,
    filePath = null, fileName = null, email = null, log = console, dryRun = false,
    excludeDocId = null,
  } = opts || {};

  const kind = closingKind(cls, text, fileName);

  // 1. Ищем счёт: номер → сумма+ИНН → тред письма.
  //
  // ВАЖНО (V498, поймано на проде): `excludeDocId` обязателен, когда у
  // документа УЖЕ есть своя строка в реестре (случай backfill: УПД завели как
  // счёт). Без исключения поиск по сумме находил саму эту строку, и документ
  // прикреплялся сам к себе — счёт 7503 оставался без закрывающего, а УПД
  // получал запись «УПД 9390» в своей же карточке.
  let target = null;
  try {
    target = await docAtt.findTargetDoc(db, {
      invoice_number: parsed.invoice_number,
      amount_gross: parsed.amount_gross,
      // V498: у закрывающего документа ИНН может прийти в любом из двух полей:
      // `parsed.inn` (общий разбор) или `parsed.counterparty_inn` (backfill).
      // Из-за расхождения поиск по сумме не срабатывал и УПД «терялся».
      counterparty_inn: parsed.inn || parsed.counterparty_inn || parsed.seller_inn || null,
      counterparty_name: parsed.counterparty_name,
      email_id: emailId,
      in_reply_to: email && email.in_reply_to,
      thread_id: email && email.thread_id,
      excludeId: excludeDocId ? Number(excludeDocId) : undefined,
    });
  } catch (e) {
    log.warn?.(`[closing] поиск счёта: ${e && e.message}`);
  }

  if (!target) {
    // 2. Не связалось — строку НЕ создаём. Только журнал и уведомление.
    //
    // V500b (18.11.2026): закрывающий документ БЕЗ счёта — это не всегда
    // потеря. Реальный случай: «Акт на оплату услуг самозанятой Гужвы,
    // 50 000 ₽, оплата уже была произведена» — счёта в реестре нет и не
    // должно быть, акт сам является основанием оплаты. Такое письмо нельзя
    // считать сбоем: бухгалтерия получает уведомление «счёт не найден» и
    // ищет несуществующую строку.
    //
    // Поэтому различаем два случая:
    //   • есть счета того же контрагента → вероятно, ошиблись номером/суммой,
    //     уведомляем (это правда стоит проверить);
    //   • счетов контрагента НЕТ вообще → документ вне реестра, пишем
    //     `closing_orphan` и НЕ шлём тревогу: запрос «где счёт» бессмысленный.
    const inn = String(parsed.inn || parsed.counterparty_inn || '').replace(/\D/g, '');
    let sameContractor = 0;
    try {
      const q = inn
        ? `SELECT count(*)::int n FROM doc_registry
            WHERE deleted_at IS NULL AND dir='in'
              AND regexp_replace(COALESCE(counterparty_inn,''), '\\D', '', 'g') = $1`
        : `SELECT count(*)::int n FROM doc_registry
            WHERE deleted_at IS NULL AND dir='in'
              AND lower(trim(COALESCE(counterparty_name,''))) = lower(trim($1))`;
      const r = await db.query(q, [inn || String(parsed.counterparty_name || '')]);
      sameContractor = r.rows[0] ? r.rows[0].n : 0;
    } catch (_) { /* проверка не критична */ }

    if (!sameContractor && (inn || parsed.counterparty_name)) {
      log.info?.(`[closing] ${kind} ${parsed.invoice_number || '(б/н)'}: `
        + `у контрагента нет счетов в реестре — документ сам основание оплаты`);
      if (!dryRun && emailId && attachmentId) {
        await db.query(
          `INSERT INTO doc_email_intake(email_id, attachment_id, status, parse_raw, error)
           VALUES ($1,$2,'rejected',$3::jsonb,$4)
           ON CONFLICT (email_id, attachment_id) WHERE email_id IS NOT NULL AND attachment_id IS NOT NULL
           DO NOTHING`,
          [emailId, attachmentId, JSON.stringify(parsed),
            `closing_orphan:${kind}`]).catch(() => {});
      }
      return { status: 'closing_orphan', kind, reason: 'contractor_has_no_invoices' };
    }

    log.warn?.(`[closing] ${kind} ${parsed.invoice_number || '(б/н)'}: счёт не найден`);
    if (!dryRun && emailId && attachmentId) {
      await db.query(
        `INSERT INTO doc_email_intake(email_id, attachment_id, status, parse_raw, error)
         VALUES ($1,$2,'rejected',$3::jsonb,$4)
         ON CONFLICT (email_id, attachment_id) WHERE email_id IS NOT NULL AND attachment_id IS NOT NULL
         DO NOTHING`,
        [emailId, attachmentId, JSON.stringify(parsed), `closing_unlinked:${kind}`]).catch(() => {});
      await notifyUnlinked(db, { kind, parsed, fileName, emailId, log }).catch(() => {});
    }
    return { status: 'closing_unlinked', kind, reason: 'no_invoice' };
  }

  if (dryRun) return { status: 'closing_attach', doc_id: target.id, kind, dry_run: true };

  // 3. Идемпотентность: этот файл уже в карточке?
  const cur = await db.query(
    `SELECT closing_json, attachments FROM doc_registry WHERE id=$1 AND deleted_at IS NULL`,
    [target.id]);
  const row = cur.rows[0];
  if (!row) return { status: 'closing_unlinked', kind, reason: 'doc_vanished' };

  const list = parseArr(row.closing_json);
  if (attachmentId && list.some((c) => Number(c.attachment_id) === Number(attachmentId))) {
    return { status: 'closing_already', doc_id: target.id, kind };
  }

  const entry = {
    kind,
    number: parsed.invoice_number || '',
    date: parsed.invoice_date || null,
    amount: Number(parsed.amount_gross) > 0 ? Number(parsed.amount_gross) : null,
    file: fileName || null,
    path: filePath || null,
    email_id: emailId || null,
    attachment_id: attachmentId || null,
    added_at: new Date().toISOString(),
    source: 'email',
  };
  const nextClosing = list.concat([entry]);

  // Вложение — в общий список, чтобы файл открывался из карточки.
  const atts = parseArr(row.attachments);
  const seenIds = new Set(atts.map((a) => a && a.attachment_id).filter(Boolean));
  if (attachmentId && !seenIds.has(attachmentId)) {
    atts.push({
      name: fileName || `${kind}.pdf`,
      path: filePath,
      kind: 'closing',
      email_id: emailId || null,
      attachment_id: attachmentId,
    });
  }

  // Статус «ждём закрывающие» → закрыто, отметка скана получена.
  const patch = {
    closing_json: JSON.stringify(nextClosing),
    attachments: JSON.stringify(atts),
  };
  const trial = Object.assign({}, row, { closing_json: nextClosing });
  if (traffic.hasClosingDoc(trial)) {
    if (['wait_sf', 'wait_closing'].includes(String(target.ops_status || ''))) {
      patch.ops_status = 'done';
    }
    patch.sf_due_at = null;
  }

  await db.query(
    `UPDATE doc_registry
        SET closing_json = $2::jsonb,
            attachments = $3::jsonb,
            ops_status = COALESCE($4, ops_status),
            sf_due_at = CASE WHEN $5 THEN NULL ELSE sf_due_at END,
            sf_received_at = COALESCE(sf_received_at, NOW()),
            updated_at = NOW()
      WHERE id = $1`,
    [target.id, patch.closing_json, patch.attachments,
      patch.ops_status || null, patch.sf_due_at === null]);

  if (emailId && attachmentId) {
    // 'closing' недопустим в chk_intake_status — закрывающий прикреплён к
    // счёту, значит статус 'linked'.
    await db.query(
      `INSERT INTO doc_email_intake(email_id, attachment_id, status, parse_raw, doc_id, error)
       VALUES ($1,$2,'linked',$3::jsonb,$4,$5)
       ON CONFLICT (email_id, attachment_id) WHERE email_id IS NOT NULL AND attachment_id IS NOT NULL
       DO NOTHING`,
      [emailId, attachmentId, JSON.stringify(parsed), target.id,
        `closing_for:${target.id}:${kind}`]).catch((e) => {
      console.warn('[closing] отметка intake: ' + (e && e.message));
    });
  }

  log.info?.(`[closing] ${kind} ${entry.number || '(б/н)'} → счёт #${target.id}`);
  return { status: 'closing', doc_id: target.id, kind, entry };
}

function parseArr(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch (_) { return []; }
  }
  return [];
}

/** Уведомить бухгалтерию: пришёл закрывающий, счёт не найден. */
async function notifyUnlinked(db, { kind, parsed, fileName, emailId, log }) {
  try {
    const num = parsed && (parsed.invoice_number || 'б/н');
    const amount = Number(parsed && parsed.amount_gross) || 0;
    const msg = `Пришёл ${kind}${num && num !== 'б/н' ? ` № ${num}` : ''}`
      + `${amount ? ` на ${amount.toLocaleString('ru-RU')} ₽` : ''}, счёт не найден`
      + `${fileName ? `: ${fileName}` : ''}. Письмо #${emailId}`;
    const users = await db.query(
      `SELECT id FROM users WHERE is_active = true AND role IN ('BUH','ADMIN') LIMIT 20`);
    for (const u of users.rows) {
      await db.query(
        `INSERT INTO notifications (user_id, title, body, kind, link, created_at)
         VALUES ($1,$2,$3,'doc',$4,NOW())`,
        [u.id, 'Закрывающий документ без счёта', msg, emailId ? `#/doc-hub?email=${emailId}` : null]
      ).catch(() => {});
    }
  } catch (e) {
    log?.warn?.(`[closing] уведомление не отправлено: ${e && e.message}`);
  }
}

module.exports = { attachClosingDoc, isClosingKind, closingKind };
