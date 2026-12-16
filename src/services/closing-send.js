'use strict';

/**
 * src/services/closing-send.js
 *
 * V500: отправка запросов закрывающих документов.
 *
 * ЗАДАЧА (заказчик 17.11.2026): «письмо красивое и грамотное, за которое не
 * стыдно»; «стоп, автоматом ничего не отправляем».
 *
 * ТРИ ЭТАПА:
 *   1. Email с рабочей почты сотрудника (через crm-mailer).
 *   2. Официальное письмо на бланке ОБС (docx + pdf в correspondence).
 *   3. Претензия — тот же бланк, другой текст.
 *
 * ЧТО ВАЖНО И ЛЕГКО СЛОМАТЬ:
 *   • Письмо уходит ОТ ИМЕНИ человека (userId), а не от «системы»: ответ
 *     контрагента должен вернуться в его ящик и попасть в intake.
 *   • BCC на CRM-ящик обязателен, иначе ответ не разберётся и не появится
 *     баннером (crm-mailer делает это сам, но для этапов 2–3 мы пишем в
 *     correspondence и ждём ответ по thread).
 *   • Каждый счёт получает `sf_requested_at` и `closing_request_id`.
 *   • Повторная отправка по тому же счёту в течение 7 дней блокируется — это
 *     защита от «нажал дважды, контрагент получил два письма».
 */

const crypto = require('crypto');
const closingAi = require('./closing-request-ai');
const closingCandidates = require('./closing-candidates');

/** Срок ответа по этапам, дней. */
const STAGE_DUE_DAYS = { 1: 7, 2: 7, 3: 10 };

/** Тема письма по этапу. */
function subjectFor(stage, company, group) {
  const name = (group && group.canonical_name) || 'контрагент';
  if (stage === 1) return `Закрывающие документы по счетам — ${name}`;
  if (stage === 2) return `О предоставлении первичных документов по счетам — ${name}`;
  return `Претензия о непредоставлении первичных документов — ${name}`;
}

/**
 * Реквизиты компании для письма: имя, адрес, контакты офис-менеджера,
 * адрес CRM-ящика для сканов.
 *
 * Источник — settings.company_profile (тот же, что у бланка ОБС), поэтому
 * письмо и бланк не разойдутся в адресе и телефоне.
 */
async function loadCompanyContext(db) {
  const out = {
    name_short: 'ООО «Асгард-Сервис»',
    name_full: 'Общество с ограниченной ответственностью «Асгард-Сервис»',
    inn: '7736244785',
    legal_address: '',
    phone: '',
    email: '',
    site: 'https://asgard-service.com',
    office_manager: 'Тумаева Виктория',
    office_phone: '',
    office_email: '',
    director: 'Кудряшов О.С.',
    director_position: 'Генеральный директор',
    // Адрес, на который просим присылать СКАНЫ закрывающих.
    //
    // Заказчик 17.11.2026: «Сканы на СРМ надо иначе — агент их не увидит!!!»
    // Почта `info@` — это общий ящик, его НЕ разбирает intake: письмо с УПД
    // туда попадёт и останется необработанным. Сканы должны идти на ящик,
    // который читает CRM (`email_accounts.is_copy_target` / настройка
    // `crm_cc_address`), иначе документ не приложится к счёту автоматически.
    crm_email: '',
  };
  try {
    const { loadCompanyProfile } = require('./letter/_shared');
    const p = await loadCompanyProfile(db);
    if (p) {
      out.name_short = p.name_short || out.name_short;
      out.name_full = p.name_full || out.name_full;
      out.inn = p.inn || out.inn;
      out.legal_address = p.legal_address || '';
      out.phone = p.phone || '';
      out.email = p.email || '';
      out.site = p.website || out.site;
      out.director = p.director_name || out.director;
      out.director_position = p.director_position || out.director_position;
    }
  } catch (_) { /* настройки недоступны — дефолты бланка */ }

  // CRM-ящик: приоритет — настройка crm_cc_address, иначе is_copy_target.
  try {
    const { getCrmCopyAddress } = require('./crm-mailer');
    const addr = await getCrmCopyAddress(db);
    if (addr && addr.includes('@')) out.crm_email = String(addr).trim();
  } catch (_) { /* не критично */ }
  if (!out.crm_email) {
    try {
      const r = await db.query(
        `SELECT email_address FROM email_accounts
          WHERE is_copy_target = true AND is_active = true
          ORDER BY id LIMIT 1`);
      if (r.rows[0]) out.crm_email = r.rows[0].email_address;
    } catch (_) { /* не критично */ }
  }

  // Офис-менеджер — тот, кого заказчик указал контактом по документам.
  try {
    const u = await db.query(
      `SELECT name, email, phone FROM users
        WHERE deleted_at IS NULL AND COALESCE(email,'') <> ''
          AND (lower(name) LIKE '%тумаева%' OR lower(name) LIKE '%виктория%')
        ORDER BY id LIMIT 1`);
    if (u.rows[0]) {
      out.office_manager = u.rows[0].name || out.office_manager;
      out.office_email = u.rows[0].email || '';
      out.office_phone = u.rows[0].phone || '';
    }
  } catch (_) { /* не критично */ }
  if (!out.office_phone) out.office_phone = out.phone;
  if (!out.office_email) out.office_email = out.email;
  if (!out.crm_email) out.crm_email = out.office_email;
  return out;
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function money(n) {
  const v = Number(n);
  return (Number.isFinite(v) ? v : 0).toLocaleString('ru-RU', {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  }) + ' ₽';
}

function fmtDate(iso) {
  if (!iso) return '—';
  const [y, m, d] = String(iso).slice(0, 10).split('-');
  return (y && m && d) ? `${d}.${m}.${y}` : String(iso);
}

/**
 * HTML письма этапа 1.
 *
 * Требования, которые нельзя нарушить:
 *   • 600 px, инлайн-стили (внешний CSS в Gmail вырезается);
 *   • таблица счетов с горизонтальными линиями, суммы вправо, tabular-nums;
 *   • блок «Куда присылать» на светлом фоне;
 *   • никаких absolute и float — только табличная вёрстка, иначе в Outlook рвётся;
 *   • тёмная тема: текст задан явно, чтобы не «проваливаться» в белый на белом.
 */
function renderEmailHtml(args) {
  const { stage, company, group, draft } = args || {};
  const docs = (group && group.docs) || [];
  const total = docs.reduce((s, d) => s + (Number(d.amount) || 0), 0);
  const GOLD = '#b8860b';
  const TXT = '#1f2937';
  const MUTED = '#6b7280';
  const LINE = '#e5e7eb';

  const rows = docs.map((d) => `
              <tr>
                <td style="padding:10px 8px;border-bottom:1px solid ${LINE};font-size:14px;color:${TXT};">${esc(d.invoice_number || ('#' + d.id))}</td>
                <td style="padding:10px 8px;border-bottom:1px solid ${LINE};font-size:14px;color:${TXT};white-space:nowrap;">${esc(fmtDate(d.invoice_date))}</td>
                <td align="right" style="padding:10px 8px;border-bottom:1px solid ${LINE};font-size:14px;color:${TXT};white-space:nowrap;font-variant-numeric:tabular-nums;">${esc(money(d.amount))}</td>
              </tr>`).join('');

  const paragraphs = (draft.paragraphs || []).map((p) => `
        <p style="margin:0 0 14px;font-size:15px;line-height:1.65;color:${TXT};">${esc(p)}</p>`).join('');

  const originals = company.legal_address
    ? `<p style="margin:0 0 6px;font-size:14px;line-height:1.6;color:${TXT};"><b>Оригиналы:</b> ${esc(company.legal_address)}</p>`
    : '';
  const office = [
    company.office_manager,
    company.office_phone,
    company.office_email,
  ].filter(Boolean).map(esc).join(' · ');
  // Сканы идут на ящик, который разбирает CRM. Это не косметика: на info@
  // письмо с УПД попадёт в общий ящик и НЕ приложится к счёту — агент его
  // не увидит (заказчик 17.11.2026).
  const scanTo = company.crm_email || company.office_email || '';

  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(subjectFor(stage, company, group))}</title>
</head>
<body style="margin:0;padding:0;background:#f3f4f6;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f3f4f6;padding:24px 12px;">
  <tr>
    <td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0"
             style="width:600px;max-width:600px;background:#ffffff;border-radius:12px;overflow:hidden;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">

        <tr>
          <td style="padding:28px 32px 0;">
            <div style="font-size:17px;font-weight:700;color:${TXT};letter-spacing:-0.02em;">${esc(company.name_short)}</div>
            <div style="height:2px;background:${GOLD};margin:12px 0 0;width:100%;"></div>
          </td>
        </tr>

        <tr>
          <td style="padding:24px 32px 0;">
            <p style="margin:0 0 18px;font-size:15px;line-height:1.65;color:${TXT};font-weight:600;">${esc(draft.greeting)}</p>
            ${paragraphs}
          </td>
        </tr>

        <tr>
          <td style="padding:6px 32px 0;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
              <tr>
                <th align="left" style="padding:8px;border-bottom:2px solid ${TXT};font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:${MUTED};font-weight:600;">Счёт</th>
                <th align="left" style="padding:8px;border-bottom:2px solid ${TXT};font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:${MUTED};font-weight:600;">Дата</th>
                <th align="right" style="padding:8px;border-bottom:2px solid ${TXT};font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:${MUTED};font-weight:600;">Сумма</th>
              </tr>${rows}
              <tr>
                <td style="padding:12px 8px;border-top:2px solid ${GOLD};font-size:14px;font-weight:700;color:${TXT};">Итого</td>
                <td style="padding:12px 8px;border-top:2px solid ${GOLD};"></td>
                <td align="right" style="padding:12px 8px;border-top:2px solid ${GOLD};font-size:15px;font-weight:700;color:${TXT};white-space:nowrap;font-variant-numeric:tabular-nums;">${esc(money(total))}</td>
              </tr>
            </table>
          </td>
        </tr>

        <tr>
          <td style="padding:22px 32px 0;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f9fafb;border-radius:10px;">
              <tr>
                <td style="padding:16px 18px;">
                  <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;color:${MUTED};font-weight:600;margin-bottom:8px;">Куда присылать</div>
                  <p style="margin:0 0 6px;font-size:14px;line-height:1.6;color:${TXT};"><b>Сканы:</b> ответом на это письмо на <b>${esc(scanTo)}</b></p>
                  ${originals}
                  <p style="margin:0;font-size:14px;line-height:1.6;color:${TXT};"><b>Контакт:</b> ${office}</p>
                </td>
              </tr>
            </table>
          </td>
        </tr>

        <tr>
          <td style="padding:22px 32px 26px;">
            <p style="margin:0 0 14px;font-size:15px;line-height:1.65;color:${TXT};">${esc(draft.closing)}</p>
            <!-- Подпись: должность и ФИО. Заказчик 17.11.2026: «Кудряшов О.С. —
                 директор, а не офис-менеджер». Подписант и контактное лицо —
                 разные люди: подписывает директор, вопросы ведёт офис-менеджер. -->
            <p style="margin:0;font-size:15px;line-height:1.6;color:${TXT};">
              <b>${esc(company.director)}</b><br>
              <span style="color:${MUTED};font-size:13px;">${esc(company.director_position || 'Генеральный директор')}, ${esc(company.name_short)}</span>
            </p>
            ${company.office_manager ? `
            <p style="margin:12px 0 0;font-size:12.5px;line-height:1.6;color:${MUTED};">
              Исп.: ${esc(company.office_manager)}${company.office_phone ? ' · ' + esc(company.office_phone) : ''}${company.office_email ? ' · ' + esc(company.office_email) : ''}
            </p>` : ''}
          </td>
        </tr>

        <tr>
          <td style="padding:14px 32px 22px;border-top:1px solid ${LINE};">
            <div style="font-size:12px;line-height:1.6;color:${MUTED};">
              ${esc(company.name_short)}${company.inn ? ' · ИНН ' + esc(company.inn) : ''}<br>
              ${esc(company.legal_address || '')}<br>
              ${esc([company.phone, company.email].filter(Boolean).join(' · '))}
            </div>
          </td>
        </tr>

      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

/**
 * Plain-text версия. Обязательна: часть контрагентов читает почту в терминале,
 * часть корпоративных фильтров режет HTML — без текста письмо выглядит пустым.
 */
function renderEmailText(args) {
  const { stage, company, group, draft } = args || {};
  const docs = (group && group.docs) || [];
  const total = docs.reduce((s, d) => s + (Number(d.amount) || 0), 0);
  const L = [];
  L.push(company.name_short);
  L.push('');
  L.push(draft.greeting);
  L.push('');
  for (const p of draft.paragraphs || []) { L.push(p); L.push(''); }
  L.push('Счета:');
  for (const d of docs) {
    L.push(`  № ${d.invoice_number || ('#' + d.id)} от ${fmtDate(d.invoice_date)} — ${money(d.amount)}`);
  }
  L.push(`  Итого: ${money(total)}`);
  L.push('');
  L.push('Куда присылать:');
  L.push(`  Сканы — ответом на это письмо на ${company.crm_email || company.office_email || ''}`);
  if (company.legal_address) L.push(`  Оригиналы — ${company.legal_address}`);
  L.push(`  Контакт — ${[company.office_manager, company.office_phone, company.office_email].filter(Boolean).join(', ')}`);
  L.push('');
  L.push(draft.closing || '');
  L.push('');
  L.push(`${company.director}`);
  L.push(`${company.director_position || 'Генеральный директор'}, ${company.name_short}`);
  if (company.office_manager) {
    L.push(`Исп.: ${[company.office_manager, company.office_phone, company.office_email].filter(Boolean).join(' · ')}`);
  }
  L.push('');
  L.push('--');
  L.push(`${company.name_short}${company.inn ? ' · ИНН ' + company.inn : ''}`);
  L.push(company.legal_address || '');
  L.push([company.phone, company.email].filter(Boolean).join(' · '));
  return L.join('\n');
}

/**
 * Отправить этап по выбранным счетам.
 *
 * @param {object} db
 * @param {object} args — { docIds, stage, userId, overrides, isTest, testTo, note }
 */
async function sendStage(db, args) {
  const a = args || {};
  const stage = Number(a.stage) || 1;
  const docIds = Array.isArray(a.docIds) ? a.docIds : [];

  const v = await closingCandidates.validateSelection(db, docIds);
  if (!v.groups.length) {
    return { ok: false, error: 'Ни один счёт не подходит', rejected: v.rejected, sent: [] };
  }

  const company = await loadCompanyContext(db);
  const sent = [];
  const skipped = [];
  const isTest = !!a.isTest;
  const testTo = a.testTo ? String(a.testTo).trim() : null;

  for (const g of v.groups) {
    // Адрес: правка из модалки → карточка. Пусто → не отправляем.
    const ov = (a.overrides && a.overrides[g.key]) || {};
    const emailTo = isTest && testTo ? testTo : (String(ov.email || g.email || '').trim());
    const contactPerson = String(ov.contact_person || '').trim() || null;

    if (!emailTo) {
      skipped.push({ key: g.key, name: g.canonical_name, reason: 'no_email' });
      continue;
    }

    const groupForDraft = {
      ...g,
      email: emailTo,
      contact_person: contactPerson,
    };
    const ctx = closingAi.buildContext({ group: groupForDraft, stage, company });
    const draft = await closingAi.composeLetter(ctx, { skipAi: a.skipAi === true });

    const subjectRaw = subjectFor(stage, company, g);
    const subject = isTest ? `[ТЕСТ] ${subjectRaw}` : subjectRaw;
    const html = renderEmailHtml({ stage, company, group: groupForDraft, draft });
    let text = renderEmailText({ stage, company, group: groupForDraft, draft });
    if (isTest) {
      text = 'ТЕСТОВОЕ ПИСЬМО. Реальному контрагенту не отправлялось.\n\n' + text;
    }

    // ── Этап 2/3: официальное письмо на бланке ──────────────────────────
    // Этап 1 — письмо с почты. Этапы 2 и 3 — документ на бланке: заказчик его
    // уже принял по письмам ОБС, и «за которое не стыдно» означает именно его.
    //
    // Письмо всё равно дублируется на почту: без этого контрагент не узнает о
    // претензии, пока не откроет ЭДО. Вложение — собранный docx/pdf.
    //
    // ВАЖНО: бланк собирается и в тестовом прогоне. Иначе «живой тест 3 × 3»
    // проверял бы только этап 1, а самое рискованное (шаблон, подпись, печать,
    // ФИО из Dadata) осталось бы непроверенным до боевой отправки.
    let letter = null;
    let attachments = [];
    if (stage >= 2) {
      try {
        const closingLetter = require('./closing-letter');
        letter = await closingLetter.createLetter(db, {
          group: groupForDraft, stage, draft, userId: a.userId, company,
        });
        if (letter.error) {
          skipped.push({ key: g.key, name: g.canonical_name, reason: 'letter: ' + letter.error });
          continue;
        }
        const attachPath = letter.pdf_path || letter.docx_path;
        if (attachPath && require('fs').existsSync(attachPath)) {
          attachments = [{
            filename: require('path').basename(attachPath),
            path: attachPath,
          }];
        }
        if (!attachments.length) {
          skipped.push({ key: g.key, name: g.canonical_name, reason: 'letter_file_missing' });
          continue;
        }
      } catch (e) {
        skipped.push({ key: g.key, name: g.canonical_name, reason: 'letter_failed: ' + (e && e.message) });
        continue;
      }
    }

    // Отправка письма. Для этапа 1 — письмо с почты без вложения;
    // для этапов 2-3 — тело письма с вложенным бланком.
    let sendRes = null;
    try {
      const { sendCrmEmail } = require('./crm-mailer');
      sendRes = await sendCrmEmail(db, a.userId, {
        to: emailTo,
        subject,
        html,
        text,
        attachments,
        // Ответы должны попадать в CRM: crm-mailer ставит BCC на CRM-ящик сам,
        // но при тестовой отправке на свой адрес BCC отключаем — иначе дубль.
        skipBcc: isTest,
      });
    } catch (e) {
      skipped.push({ key: g.key, name: g.canonical_name, reason: 'mail_failed: ' + (e && e.message) });
      continue;
    }

    if (sendRes && sendRes.ok === false) {
      skipped.push({
        key: g.key, name: g.canonical_name,
        reason: 'mail_skipped: ' + (sendRes.skipped || 'unknown'),
        bad: sendRes.bad || null,
      });
      continue;
    }

    // ── Запись запроса и отметок на счетах ──────────────────────────────
    const dueAt = new Date(Date.now() + (STAGE_DUE_DAYS[stage] || 7) * 86400000);
    const amount = g.amount;
    const ids = g.docs.map((d) => Number(d.id));

    // Нумерация $N идёт ПО ПОРЯДКУ колонок: так разъезд параметров виден сразу
    // и проверяется машинно (см. .deploy/_sqlparam.js → лучше tools/).
    const ins = await db.query(
      `INSERT INTO closing_requests
         (counterparty_inn, supplier_id, counterparty_name, stage, status, channel, is_test,
          doc_ids, doc_count, amount_total, email_to, contact_person, email_subject,
          email_message_id, thread_key, letter_doc_id, correspondence_id,
          sent_at, due_at, started_by, note)
       VALUES ($1,$2,$3,$4,'sent',$5,$6,
               $7::jsonb,$8,$9,$10,$11,$12,
               $13,$14,$15,$16,
               NOW(),$17,$18,$19)
       RETURNING id`,
      [
        g.inn || null, g.supplier_id || null, g.canonical_name || 'Контрагент',
        stage, stage >= 2 ? 'letter' : 'email', isTest,
        JSON.stringify(ids), ids.length, amount,
        emailTo, contactPerson, subject,
        (sendRes && (sendRes.messageId || sendRes.message_id)) || null,
        sendRes && sendRes.threadKey || null,
        letter && letter.doc_id || null,
        letter && letter.correspondence_id || null,
        dueAt, a.userId || null,
        a.note || null,
      ]);
    const requestId = ins.rows[0].id;

    // На счетах: отметка запроса + срок. sf_requested_at нужен, чтобы не
    // просить повторно в течение 7 дней.
    //
    // ВАЖНО: тестовый прогон НЕ ставит отметку. Иначе после «живого теста 3×3»
    // реальные счета выпадают из контура на неделю — контур считает, что
    // контрагенту уже писали, хотя письмо ушло на адрес проверяющего.
    // Это и случилось 17.11.2026: после теста две группы исчезли из отбора.
    if (isTest) {
      await db.query(
        `UPDATE doc_registry
            SET closing_request_id = $2, updated_at = NOW()
          WHERE id = ANY($1::int[]) AND deleted_at IS NULL`,
        [ids, requestId]);
    } else {
      await db.query(
        `UPDATE doc_registry
            SET sf_requested_at = CURRENT_DATE,
                closing_request_id = $2,
                updated_at = NOW()
          WHERE id = ANY($1::int[]) AND deleted_at IS NULL`,
        [ids, requestId]);
    }

    // Аудит: кто и что отправил. Без этого в спорной ситуации не восстановить.
    try {
      await db.query(
        `INSERT INTO doc_registry_audit(doc_id, user_id, action, payload)
         SELECT unnest($1::int[]), $2, 'closing_request_sent',
                jsonb_build_object('request_id', $3, 'stage', $4, 'email_to', $5, 'is_test', $6)`,
        [ids, a.userId || null, requestId, stage, emailTo, isTest]);
    } catch (_) { /* аудит не должен ломать отправку */ }

    sent.push({
      request_id: requestId,
      key: g.key,
      name: g.canonical_name,
      email: emailTo,
      doc_count: ids.length,
      amount,
      stage,
      subject,
      draft_source: draft.source,
      due_at: dueAt.toISOString().slice(0, 10),
      is_test: isTest,
      letter_doc_id: letter && letter.doc_id || null,
      letter_number: letter && letter.number || null,
      recipient_director: letter && letter.recipient && letter.recipient.director_short || null,
      attachment: attachments.length ? attachments[0].filename : null,
    });
  }

  return {
    ok: sent.length > 0,
    stage,
    is_test: isTest,
    sent,
    skipped,
    rejected: v.rejected,
  };
}

module.exports = {
  sendStage,
  loadCompanyContext,
  renderEmailHtml,
  renderEmailText,
  subjectFor,
  STAGE_DUE_DAYS,
  money,
  fmtDate,
};
