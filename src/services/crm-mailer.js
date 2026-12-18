/**
 * ASGARD CRM — CRM Mailer Helper
 * Общий хелпер для отправки писем из CRM-кнопок (ТКП, счета, акты и т.д.)
 * Отправляет с личного ящика сотрудника + BCC на CRM-ящик
 */

'use strict';

const nodemailer = require('nodemailer');
const imapService = require('./imap');
const path = require('path');
const fs = require('fs');

const transportCache = new Map();

/**
 * Получить транспорт для отправки от имени пользователя
 * Приоритет: личный ящик → глобальный CRM ящик
 */
async function getTransportForUser(db, userId) {
  // 1. Пробуем личный ящик
  const personalRes = await db.query(
    'SELECT * FROM user_email_accounts WHERE user_id = $1 AND is_active = true LIMIT 1',
    [userId]
  );

  if (personalRes.rows.length > 0) {
    const acc = personalRes.rows[0];
    const cacheKey = 'personal_' + acc.id;

    if (!transportCache.has(cacheKey)) {
      const transport = nodemailer.createTransport({
        host: acc.smtp_host || 'smtp.yandex.ru',
        port: acc.smtp_port || 465,
        secure: acc.smtp_tls !== false,
        auth: {
          user: acc.smtp_user,
          pass: imapService.decrypt(acc.smtp_pass_encrypted)
        },
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 15000
      });
      transportCache.set(cacheKey, transport);
    }

    return {
      transport: transportCache.get(cacheKey),
      fromEmail: acc.email_address,
      fromName: acc.display_name || '',
      isPersonal: true
    };
  }

  // 2. Fallback — глобальный CRM ящик
  const globalRes = await db.query(
    "SELECT * FROM email_accounts WHERE is_active = true AND (account_type = 'primary' OR is_copy_target = true) ORDER BY is_copy_target DESC LIMIT 1"
  );

  if (globalRes.rows.length > 0) {
    const acc = globalRes.rows[0];
    const cacheKey = 'global_' + acc.id;

    if (!transportCache.has(cacheKey)) {
      const transport = nodemailer.createTransport({
        host: acc.smtp_host,
        port: acc.smtp_port || 587,
        secure: acc.smtp_port === 465,
        auth: {
          user: acc.smtp_user || acc.email_address,
          pass: imapService.decrypt(acc.smtp_pass_encrypted)
        },
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 15000
      });
      transportCache.set(cacheKey, transport);
    }

    return {
      transport: transportCache.get(cacheKey),
      fromEmail: acc.email_address,
      fromName: acc.smtp_from_name || '',
      isPersonal: false
    };
  }

  // 3. Fallback — settings table
  try {
    const settRes = await db.query(
      "SELECT value_json FROM settings WHERE key = 'smtp_config' LIMIT 1"
    );
    if (settRes.rows.length > 0) {
      const cfg = typeof settRes.rows[0].value_json === 'string'
        ? JSON.parse(settRes.rows[0].value_json) : settRes.rows[0].value_json;
      // Support both flat {user,pass} and nested {auth:{user,pass}} formats
      const smtpUser = cfg.user || (cfg.auth && cfg.auth.user);
      const smtpPass = cfg.pass || (cfg.auth && cfg.auth.pass);
      if (cfg.host && smtpUser && smtpPass) {
        const cacheKey = 'settings';
        if (!transportCache.has(cacheKey)) {
          const transport = nodemailer.createTransport({
            host: cfg.host,
            port: parseInt(cfg.port || '587'),
            secure: cfg.secure === true || cfg.port === 465 || parseInt(cfg.port || '587') === 465,
            auth: { user: smtpUser, pass: smtpPass },
            connectionTimeout: 10000,
            greetingTimeout: 10000,
            socketTimeout: 15000
          });
          transportCache.set(cacheKey, transport);
        }
        return {
          transport: transportCache.get(cacheKey),
          fromEmail: cfg.from || smtpUser,
          fromName: cfg.fromName || 'АСГАРД CRM',
          isPersonal: false
        };
      }
    }
  } catch (_) { /* settings not available */ }

  // 4. Fallback — ENV
  if (process.env.SMTP_HOST) {
    const cacheKey = 'env';
    if (!transportCache.has(cacheKey)) {
      const transport = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: parseInt(process.env.SMTP_PORT || '587'),
        secure: process.env.SMTP_SECURE === 'true',
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      });
      transportCache.set(cacheKey, transport);
    }

    return {
      transport: transportCache.get(cacheKey),
      fromEmail: process.env.SMTP_FROM || 'crm@asgard-service.com',
      fromName: 'АСГАРД CRM',
      isPersonal: false
    };
  }

  throw new Error('Не настроен ни один почтовый аккаунт');
}

/**
 * Получить адрес CRM-ящика для BCC-копии
 */
async function getCrmBccAddress(db) {
  try {
    const res = await db.query(
      "SELECT email_address FROM email_accounts WHERE (is_copy_target = true OR account_type = 'primary') AND is_active = true ORDER BY is_copy_target DESC LIMIT 1"
    );
    return res.rows[0]?.email_address || null;
  } catch (e) {
    return null;
  }
}

/**
 * B1 (плана часть II, блокер): адрес CRM для копии при согласовании.
 * Настройка `crm_cc_address` (settings) приоритетнее, иначе — is_copy_target.
 */
async function getCrmCopyAddress(db) {
  try {
    const s = await db.query(`SELECT value_json FROM settings WHERE key='crm_cc_address' LIMIT 1`);
    if (s.rows[0]) {
      let v = s.rows[0].value_json;
      try { v = JSON.parse(v); } catch (_) { /* строка как есть */ }
      if (typeof v === 'string' && v.includes('@')) return v.trim();
    }
  } catch (_) { /* настройки может не быть */ }
  return getCrmBccAddress(db);
}

/**
 * Отправить письмо от имени пользователя с BCC на CRM
 * @param {Object} db - database pool
 * @param {number} userId - ID пользователя
 * @param {Object} mailOptions - { to, subject, text, html, attachments, icalEvent, skipAttachmentMention, skipBcc }
 *   icalEvent — iMIP (Outlook/Yandex/Gmail): { method:'REQUEST'|'CANCEL', content, filename? }
 * @returns {Promise<Object>} { success, messageId, from }
 */
async function sendCrmEmail(db, userId, mailOptions) {
  // D-216-класс: на стенде (asgard_crm_test) не выходим в боевой SMTP — тест сводного
  // прогона висел на реальной отправке. SMTP_DISABLED=1 → имитируем отправку,
  // возвращаем dry-run ответ. Боевой код ветку не задействует.
  if (process.env.SMTP_DISABLED === '1' || process.env.SMTP_DISABLED === 'true') {
    return { dry_run: true, skipped: 'smtp_disabled', to: mailOptions && mailOptions.to, subject: mailOptions && mailOptions.subject };
  }
  // ЗАЩИТА (заказчик 19.10.2026): не отправляем на тестовые/несуществующие ящики.
  // Рассылки уходили на test_admin@test.asgard.local и т.п. → домен не существует,
  // Yandex слал bounce, в ящике накопилось 653 письма. Проверяем ВСЕ адреса To/Cc/Bcc.
  try {
    const { isSafeRecipient } = require('../lib/user-filters');
    const asList = (v) => (Array.isArray(v) ? v : (v ? [v] : []));
    const pickAddr = (v) => String(v || '').replace(/^.*<([^>]+)>.*$/, '$1').trim();
    const all = [...asList(mailOptions.to), ...asList(mailOptions.cc), ...asList(mailOptions.bcc)].map(pickAddr);
    const bad = all.filter((a) => a && !isSafeRecipient(a));
    if (bad.length && bad.length === all.filter(Boolean).length) {
      // Все получатели небезопасны — не отправляем вовсе.
      return { ok: false, skipped: 'unsafe_recipients', to: mailOptions && mailOptions.to, bad };
    }
    if (bad.length) {
      // Часть адресов плохая — вычищаем их, шлём остальным.
      const keep = (v) => asList(v).filter((a) => isSafeRecipient(pickAddr(a)));
      mailOptions = { ...mailOptions, to: keep(mailOptions.to), cc: keep(mailOptions.cc), bcc: keep(mailOptions.bcc) };
    }
  } catch (_) { /* фильтр не должен ломать отправку */ }
  const { transport, fromEmail, fromName, isPersonal } = await getTransportForUser(db, userId);

  const from = fromName ? `"${fromName}" <${fromEmail}>` : fromEmail;

  // BCC на CRM-ящик (можно отключить: skipBcc / noBcc)
  // Также не дублируем, если To уже = CRM-ящик или совпадает с from.
  const crmBccRaw = (mailOptions.skipBcc || mailOptions.noBcc) ? null : await getCrmBccAddress(db);
  const toNorm = String(Array.isArray(mailOptions.to) ? mailOptions.to[0] : (mailOptions.to || ''))
    .toLowerCase().replace(/^.*<([^>]+)>.*$/, '$1').trim();
  const fromNorm = String(fromEmail || '').toLowerCase().trim();
  const crmNorm = String(crmBccRaw || '').toLowerCase().trim();
  const crmBcc = (crmNorm && crmNorm !== fromNorm && crmNorm !== toNorm) ? crmBccRaw : null;
  let bccList = mailOptions.bcc ? (Array.isArray(mailOptions.bcc) ? [...mailOptions.bcc] : [mailOptions.bcc]) : [];
  // B1 (плана, блокер): для согласований CRM ставим в Cc, а не BCC — при BCC
  // получатель не видит адрес CRM и «Ответить» уходит мимо неё. ccCrm=true
  // переносит CRM-адрес в Cc и отключает BCC-копию.
  let ccList = mailOptions.cc ? (Array.isArray(mailOptions.cc) ? [...mailOptions.cc] : [mailOptions.cc]) : [];
  if (mailOptions.skipBcc || mailOptions.noBcc) {
    bccList = [];
  } else if (mailOptions.ccCrm) {
    const copyAddr = await getCrmCopyAddress(db);
    const copyNorm = String(copyAddr || '').toLowerCase().trim();
    if (copyNorm && copyNorm !== fromNorm && copyNorm !== toNorm && !ccList.some((c) => String(c).toLowerCase().includes(copyNorm))) {
      ccList.push(copyAddr);
    }
  } else if (crmBcc) {
    bccList.push(crmBcc);
  }

  // Авто-упоминание вложений в тексте (не для iMIP — там клиент сам предлагает «Принять»)
  let textBody = mailOptions.text || '';
  const attachments = mailOptions.attachments || [];
  const skipMention = mailOptions.skipAttachmentMention || !!mailOptions.icalEvent;
  if (!skipMention && attachments.length > 0 && textBody && !textBody.match(/вложени/i)) {
    const names = attachments.map(a => a.filename || 'файл').join(', ');
    textBody += `\n\nВо вложении: ${names}`;
  }

  const options = {
    from,
    to: mailOptions.to,
    subject: mailOptions.subject,
    text: textBody,
    html: mailOptions.html || '',
    attachments
  };

  // iMIP: nodemailer кладёт text/calendar; method=… в multipart/alternative
  if (mailOptions.icalEvent && mailOptions.icalEvent.content) {
    const method = String(mailOptions.icalEvent.method || 'REQUEST').toUpperCase();
    options.icalEvent = {
      filename: mailOptions.icalEvent.filename || 'invite.ics',
      method,
      content: mailOptions.icalEvent.content
    };
  }

  if (ccList.length > 0) options.cc = Array.isArray(mailOptions.cc) ? ccList : ccList.join(', ');
  if (bccList.length > 0) options.bcc = bccList.join(', ');

  // Retry на обрыв SMTP (прод: field-manage crew email ECONNRESET).
  const RETRYABLE = /ECONNRESET|ETIMEDOUT|ESOCKETTIMEDOUT|EPIPE|socket hang up/i;
  let result;
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      result = await transport.sendMail(options);
      lastErr = null;
      break;
    } catch (mailErr) {
      lastErr = mailErr;
      const code = String((mailErr && (mailErr.code || mailErr.message)) || '');
      if (attempt < 3 && RETRYABLE.test(code)) {
        await new Promise((r) => setTimeout(r, 400 * attempt));
        continue;
      }
      throw mailErr;
    }
  }
  if (lastErr) throw lastErr;

  // Логируем отправку
  try {
    const toList = Array.isArray(mailOptions.to)
      ? mailOptions.to
      : String(mailOptions.to || '').split(',').map((s) => s.trim()).filter(Boolean);
    await db.query(`
      INSERT INTO emails (
        direction, message_id, from_email, from_name,
        to_emails, subject, body_text, snippet,
        email_type, is_read, is_crm_copy, sent_by_user_id,
        email_date, account_id
      ) VALUES (
        'outbound', $1, $2, $3,
        $4, $5, $6, $7,
        'crm_outbound', true, true, $8,
        NOW(), $9
      )
    `, [
      result.messageId, fromEmail, fromName,
      JSON.stringify(toList.map((address) => ({ address, name: '' }))),
      mailOptions.subject, (mailOptions.text || '').slice(0, 5000), (mailOptions.text || '').slice(0, 250),
      userId, null
    ]);

    // Сохраняем вложения на диск и в email_attachments
    if (attachments.length > 0) {
      const emailRow = await db.query(
        'SELECT id FROM emails WHERE message_id = $1 ORDER BY id DESC LIMIT 1',
        [result.messageId]
      );
      const emailId = emailRow.rows[0]?.id;
      if (emailId) {
        const uploadDir = process.env.UPLOAD_DIR || './uploads';
        const sentDir = path.join(uploadDir, 'email_sent');
        fs.mkdirSync(sentDir, { recursive: true });

        for (const att of attachments) {
          try {
            // Колонки как в schema/IMAP: file_path + mime_type (не filepath/content_type).
            // 06.11.2026: INSERT с filepath валил сохранение вложений исходящих писем.
            const safeName = String(att.filename || 'file').replace(/[^\w.\-а-яА-ЯёЁ]+/gi, '_').slice(0, 180);
            const fname = `${emailId}_${Date.now()}_${safeName}`;
            const filePath = path.join(sentDir, fname);
            if (att.content && Buffer.isBuffer(att.content)) {
              fs.writeFileSync(filePath, att.content);
            }
            await db.query(
              `INSERT INTO email_attachments (email_id, filename, original_filename, mime_type, size, file_path)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [emailId, safeName, att.filename || 'file',
               att.contentType || 'application/octet-stream',
               att.content?.length || 0, `email_sent/${fname}`]
            );
          } catch (attErr) {
            console.error('[CRM-Mailer] Attachment save error:', attErr.message);
          }
        }
      }
    }
  } catch (e) {
    console.error('[CRM-Mailer] Log error:', e.message);
  }

  return { success: true, messageId: result.messageId, from: fromEmail };
}

// ─────────────────────────────────────────────────────────────────────────────
// sendAutoReply (Wave-2 fixer F1, §2.6 plan)
//
// Отправка ответных писем в той же ветке (header In-Reply-To/References).
// Используется в:
//   - imap.js после INSERT inbox_applications (corporate_forward → corporate_received,
//     external_direct → external_received).
//   - /assign-pm — НЕ вызываем (mode='assigned' = пуш PM-у, письма клиенту нет).
//   - /reject уже шлёт ответ напрямую в inbox_applications_ai.js:578 — НЕ ломаем.
//
// Если SMTP не настроен (нет user_email_accounts / email_accounts / settings.smtp_config
// / ENV.SMTP_HOST) — fallback: INSERT строки в emails с in_reply_to/references_header
// + status подсказка через snippet, чтобы запись была проверяема в smoke-тесте на клоне.
// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// Тексты автоответов вынесены в `auto-reply-templates.js` (D-448): их должен
// уметь проверять тест без поднятия БД/SMTP, иначе проверка «linked не обещает
// создание» остаётся проверкой наличия строки в исходнике, а не поведения.
// ─────────────────────────────────────────────────────────────────────────────
const { AUTO_REPLY_TEMPLATES } = require('./auto-reply-templates');

async function _getAnyTransport(db) {
  // Глобальный CRM ящик (primary/copy_target)
  try {
    const globalRes = await db.query(
      "SELECT * FROM email_accounts WHERE is_active = true AND (account_type = 'primary' OR is_copy_target = true) ORDER BY is_copy_target DESC LIMIT 1"
    );
    if (globalRes.rows.length > 0) {
      const acc = globalRes.rows[0];
      const cacheKey = 'autoreply_global_' + acc.id;
      if (!transportCache.has(cacheKey)) {
        transportCache.set(cacheKey, nodemailer.createTransport({
          host: acc.smtp_host,
          port: acc.smtp_port || 587,
          secure: acc.smtp_port === 465,
          auth: {
            user: acc.smtp_user || acc.email_address,
            pass: imapService.decrypt(acc.smtp_pass_encrypted)
          },
          connectionTimeout: 10000,
          greetingTimeout: 10000,
          socketTimeout: 15000
        }));
      }
      return {
        transport: transportCache.get(cacheKey),
        fromEmail: acc.email_address,
        fromName: acc.smtp_from_name || 'АСГАРД CRM',
        accountId: acc.id
      };
    }
  } catch (_) { /* fall through */ }

  // settings.smtp_config
  try {
    const settRes = await db.query(
      "SELECT value_json FROM settings WHERE key = 'smtp_config' LIMIT 1"
    );
    if (settRes.rows.length > 0) {
      const cfg = typeof settRes.rows[0].value_json === 'string'
        ? JSON.parse(settRes.rows[0].value_json) : settRes.rows[0].value_json;
      const smtpUser = cfg.user || (cfg.auth && cfg.auth.user);
      const smtpPass = cfg.pass || (cfg.auth && cfg.auth.pass);
      if (cfg.host && smtpUser && smtpPass) {
        const cacheKey = 'autoreply_settings';
        if (!transportCache.has(cacheKey)) {
          transportCache.set(cacheKey, nodemailer.createTransport({
            host: cfg.host,
            port: parseInt(cfg.port || '587'),
            secure: cfg.secure === true || cfg.port === 465 || parseInt(cfg.port || '587') === 465,
            auth: { user: smtpUser, pass: smtpPass },
            connectionTimeout: 10000,
            greetingTimeout: 10000,
            socketTimeout: 15000
          }));
        }
        return {
          transport: transportCache.get(cacheKey),
          fromEmail: cfg.from || smtpUser,
          fromName: cfg.fromName || 'АСГАРД CRM',
          accountId: null
        };
      }
    }
  } catch (_) { /* fall through */ }

  // ENV
  if (process.env.SMTP_HOST) {
    const cacheKey = 'autoreply_env';
    if (!transportCache.has(cacheKey)) {
      transportCache.set(cacheKey, nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: parseInt(process.env.SMTP_PORT || '587'),
        secure: process.env.SMTP_SECURE === 'true',
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      }));
    }
    return {
      transport: transportCache.get(cacheKey),
      fromEmail: process.env.SMTP_FROM || 'crm@asgard-service.com',
      fromName: 'АСГАРД CRM',
      accountId: null
    };
  }

  return null;
}

/**
 * Отправляет автоответ клиенту в той же ветке.
 * @param {Object} db — pg pool
 * @param {Object} opts
 * @param {number} opts.emailId — исходное письмо (emails.id)
 * @param {number|null} [opts.applicationId] — inbox_applications.id (если отбивка идёт по нему)
 * @param {number} [opts.preTenderId] — pre_tender_requests.id фактической заявки (D-448)
 * @param {boolean} [opts.linked] — письмо добавлено к существующей заявке, а не создало новую
 * @param {string} opts.mode — corporate_received | external_received | assigned | rejected
 * @param {Object} [opts.log] — request.log (опционально)
 * @returns {Promise<{ok:boolean, sent:boolean, fallback?:boolean, reason?:string, messageId?:string}>}
 */
async function sendAutoReply(db, opts) {
  const log = (opts && opts.log) || console;
  const safeLog = (lvl, ...args) => {
    try {
      if (log && typeof log[lvl] === 'function') log[lvl](...args);
      else if (log && typeof log.log === 'function') log.log(...args);
    } catch (_) { /* swallow */ }
  };

  if (!opts || !opts.mode) {
    return { ok: false, sent: false, reason: 'mode_required' };
  }
  const tmplFn = AUTO_REPLY_TEMPLATES[opts.mode];
  if (tmplFn === undefined) {
    return { ok: false, sent: false, reason: 'unknown_mode' };
  }
  if (tmplFn === null) {
    // assigned / rejected — намеренно no-op
    return { ok: true, sent: false, reason: 'mode_noop' };
  }
  const emailId = opts.emailId;
  if (!emailId) {
    return { ok: false, sent: false, reason: 'email_id_required' };
  }

  // Берём исходное письмо + applicationId-данные
  let origEmail;
  try {
    const r = await db.query(
      `SELECT id, message_id, from_email, from_name, subject, to_emails, cc_emails,
              references_header, in_reply_to, account_id
         FROM emails WHERE id = $1`,
      [emailId]
    );
    origEmail = r.rows[0];
  } catch (e) {
    safeLog('warn', '[sendAutoReply] read emails failed:', e.message);
    return { ok: false, sent: false, reason: 'orig_email_read_failed' };
  }
  if (!origEmail) {
    return { ok: false, sent: false, reason: 'orig_email_not_found' };
  }
  const replyTo = origEmail.from_email;
  if (!replyTo) {
    return { ok: false, sent: false, reason: 'no_from_email' };
  }
  // Тема: добавляем 'Re: ' если ещё не начинается с 'Re:'/'RE:'
  const origSubject = origEmail.subject || '(без темы)';
  const subject = /^re:\s*/i.test(origSubject)
    ? origSubject
    : 'Re: ' + origSubject;

  // ai_summary из inbox_applications (для corporate_received).
  // D-448: если applicationId не передан (отбивка после создания заявки),
  // берём сводку по самому письму — иначе в текст уйдёт пустой блок.
  let aiSummary = '';
  if (opts.mode === 'corporate_received') {
    try {
      if (opts.applicationId) {
        const ar = await db.query(
          `SELECT ai_summary FROM inbox_applications WHERE id = $1`,
          [opts.applicationId]
        );
        aiSummary = (ar.rows[0]?.ai_summary || '').slice(0, 1500);
      } else {
        const ar = await db.query(
          `SELECT ai_summary FROM inbox_applications WHERE email_id = $1 ORDER BY id DESC LIMIT 1`,
          [emailId]
        );
        aiSummary = (ar.rows[0]?.ai_summary || '').slice(0, 1500);
      }
    } catch (_) { /* ai_summary опционален */ }
  }

  const tmpl = tmplFn({
    applicationId: opts.applicationId,
    preTenderId: opts.preTenderId,
    linked: opts.linked,
    aiSummary,
    origSubject
  });
  const textBody = tmpl.text;

  // In-Reply-To/References — только если у исходного письма есть message_id
  const origMessageId = origEmail.message_id || null;
  const inReplyToHeader = origMessageId
    ? (origMessageId.startsWith('<') ? origMessageId : '<' + origMessageId + '>')
    : null;
  // References = previous References + In-Reply-To (если есть)
  let referencesHeader = null;
  if (origMessageId) {
    const prev = origEmail.references_header
      ? String(origEmail.references_header).trim()
      : '';
    referencesHeader = (prev ? prev + ' ' : '') + inReplyToHeader;
  }

  const transportObj = await _getAnyTransport(db);
  const headers = {};
  if (inReplyToHeader) {
    headers['In-Reply-To'] = inReplyToHeader;
    headers['References'] = referencesHeader || inReplyToHeader;
  }

  let messageId = null;
  let sent = false;
  let fallback = false;

  /* D-216-класс: на стенде (asgard_crm_test) не выходим в боевой SMTP.
     sendCrmEmail/sendCrmSystemEmail уже уважают SMTP_DISABLED, а sendAutoReply
     пытался подключиться к localhost и тест висел 2 минуты на таймауте. */
  const smtpDisabled = process.env.SMTP_DISABLED === '1' || process.env.SMTP_DISABLED === 'true';
  if (smtpDisabled) {
    safeLog('info', '[sendAutoReply] SMTP_DISABLED — fallback to emails-insert only');
    fallback = true;
  } else if (transportObj) {
    try {
      const fromCombined = transportObj.fromName
        ? `"${transportObj.fromName}" <${transportObj.fromEmail}>`
        : transportObj.fromEmail;
      const result = await transportObj.transport.sendMail({
        from: fromCombined,
        to: replyTo,
        subject,
        text: textBody,
        headers
      });
      messageId = result.messageId;
      sent = true;
    } catch (e) {
      safeLog('warn', '[sendAutoReply] sendMail failed → fallback to emails-insert only:', e.message);
      fallback = true;
    }
  } else {
    safeLog('info', '[sendAutoReply] no SMTP configured — fallback to emails-insert only');
    fallback = true;
  }

  // Запись в таблицу emails — всегда, для прослеживаемости (smoke-тест читает in_reply_to)
  try {
    const fromEmail = (transportObj && transportObj.fromEmail) || 'crm@asgard-service.com';
    const fromName = (transportObj && transportObj.fromName) || 'АСГАРД CRM';
    const accountId = (transportObj && transportObj.accountId) || null;
    if (!messageId) {
      messageId = `<autoreply-${Date.now()}-${Math.random().toString(36).slice(2, 10)}@asgard-crm>`;
    }
    await db.query(
      `INSERT INTO emails (
         direction, message_id, in_reply_to, references_header,
         from_email, from_name, to_emails,
         subject, body_text, snippet,
         email_type, ai_classification, is_read, account_id,
         email_date, created_at
       ) VALUES (
         'outbound', $1, $2, $3,
         $4, $5, $6,
         $7, $8, $9,
         $10, $12, true, $11,
         NOW(), NOW()
       )`,
      [
        messageId,
        inReplyToHeader,
        referencesHeader,
        fromEmail,
        fromName,
        JSON.stringify([{ address: replyTo, name: origEmail.from_name || '' }]),
        subject,
        textBody.slice(0, 5000),
        textBody.slice(0, 250),
        // emails.email_type CHECK ограничен значениями direct_request/platform_tender/
        // newsletter/internal/crm_outbound/unknown — пишем 'crm_outbound', а тип режима
        // храним в ai_classification (для отладки/трассировки).
        'crm_outbound',
        accountId,
        `autoreply_${opts.mode}`
      ]
    );
  } catch (e) {
    safeLog('warn', '[sendAutoReply] emails INSERT failed:', e.message);
  }

  return { ok: true, sent, fallback, messageId, mode: opts.mode, inReplyTo: inReplyToHeader };
}

/**
 * Отправить письмо ОТ КОМПАНИИ (CRM-ящик), а не от личного ящика сотрудника.
 *
 * ── Зачем (требование РП 15.11.2026) ──────────────────────────────────────
 * «Запрос документов у ТО» — это письмо организации: заказчик и ТО должны
 * отвечать в общий ящик, а не в личный ящик РП. Личный ящик уходит в отпуск,
 * меняется, и переписка теряется.
 *
 * Использует тот же транспорт, что автоответы CRM: primary/copy_target →
 * settings.smtp_config. Имя отправителя — из `smtp_from_name` (АСГАРД CRM),
 * адрес — ящик компании.
 *
 * @param {object} db
 * @param {object} mailOptions — { to, subject, text, html, replyTo?, attachments?, cc? }
 * @returns {Promise<{ok:boolean, messageId:string|null, from:string|null, skipped?:string}>}
 */
async function sendCrmSystemEmail(db, mailOptions) {
  if (process.env.SMTP_DISABLED === '1' || process.env.SMTP_DISABLED === 'true') {
    return { ok: true, dry_run: true, skipped: 'smtp_disabled', to: mailOptions && mailOptions.to };
  }
  const mo = mailOptions || {};

  // Защита от несуществующих адресов — та же, что в sendCrmEmail.
  try {
    const { isSafeRecipient } = require('../lib/user-filters');
    const asList = (v) => (Array.isArray(v) ? v : (v ? [v] : []));
    const pickAddr = (v) => String(v || '').replace(/^.*<([^>]+)>.*$/, '$1').trim();
    const all = [...asList(mo.to), ...asList(mo.cc), ...asList(mo.bcc)].map(pickAddr).filter(Boolean);
    const bad = all.filter((a) => !isSafeRecipient(a));
    if (all.length && bad.length === all.length) {
      return { ok: false, messageId: null, from: null, skipped: 'unsafe_recipients', bad };
    }
  } catch (_) { /* фильтр не должен ломать отправку */ }

  let t = null;
  try {
    t = await _getAnyTransport(db);
  } catch (e) {
    return { ok: false, messageId: null, from: null, skipped: 'no_transport', error: e.message };
  }
  if (!t || !t.transport) {
    return { ok: false, messageId: null, from: null, skipped: 'no_transport' };
  }

  const from = t.fromName ? `"${t.fromName}" <${t.fromEmail}>` : t.fromEmail;
  // Исходящее письмо регистрируем в `emails` ДО отправки — чтобы ответ ТО
  // нашёлся по `in_reply_to` (imap.js:1262 «Thread match»).
  //
  // ── Зачем (требование РП 15.11.2026) ──────────────────────────────────
  // «ТО ответил на письмо, в копии стоит CRM — CRM получила доки и подгрузила
  // их к анализу и продолжила его; к моменту, когда РП зайдёт, всё готово».
  //
  // Для этого цепочка должна существовать: `<message-id>` исходящего письма
  // пишется в `emails.message_id` вместе с `linked_tender_id`. Ответ ТО
  // приходит с `in_reply_to = <наш message-id>` → imap находит тендер →
  // вложения падают в `documents.tender_id` → анализ продолжается сам.
  //
  // Без этой записи `linked_tender_id` был NULL, и imap не мог ответить на
  // вопрос «к какому тендеру относится письмо»: документы приезжали без
  // привязки, а РП должен был вручную искать их в общем ящике.
  let messageId = null;
  try {
    const info = await t.transport.sendMail({
      from,
      to: mo.to,
      cc: mo.cc || undefined,
      bcc: mo.bcc || undefined,
      replyTo: mo.replyTo || undefined,
      subject: mo.subject,
      text: mo.text,
      html: mo.html || '',
      attachments: mo.attachments || []
    });
    messageId = (info && info.messageId) || null;
    if (mo.tender_id) {
      // Запись должна быть ДО ответа ТО, поэтому пишем сразу после sendMail:
      // messageId известен только тут, а почтовый клиент уже мог доставить.
      await db.query(
        `INSERT INTO emails (
           direction, message_id, in_reply_to, references_header,
           from_email, from_name, to_emails,
           subject, body_text, snippet,
           email_type, ai_classification, is_read, account_id,
           linked_tender_id, email_date, created_at
         ) VALUES (
           'outbound', $1, NULL, NULL,
           $2, $3, $4,
           $5, $6, $7,
           $8, NULL, true, NULL,
           $9, NOW(), NOW()
         )
         ON CONFLICT (message_id) DO UPDATE SET linked_tender_id = EXCLUDED.linked_tender_id`,
        [
          messageId || `<crmreq-${Date.now()}@asgard-crm>`,
          t.fromEmail, t.fromName || 'АСГАРД', String(mo.to || ''),
          String(mo.subject || ''), String(mo.text || ''), String(mo.text || '').slice(0, 200),
          mo.email_type || 'tender_docs_request', Number(mo.tender_id)
        ]
      );
    }
    return { ok: true, messageId, from };
  } catch (e) {
    return { ok: false, messageId, from, error: e.message };
  }
}

module.exports = {
  getTransportForUser,
  getCrmBccAddress,
  getCrmCopyAddress,
  sendCrmEmail,
  sendAutoReply,
  // Служебный транспорт CRM (primary/copy_target → settings.smtp_config).
  // Экспортируется, чтобы системные письма уходили ОТ КОМПАНИИ, а не от
  // личного ящика сотрудника: «запрос документов у ТО» — это письмо
  // организации, и отвечать на него должны в общий ящик, а не в личный.
  getCrmTransport: _getAnyTransport,
  // Письмо от компании (CRM-ящик). Для системных запросов.
  sendCrmSystemEmail,
  // D-448: шаблоны автоответа наружу — чтобы тест проверял ПОВЕДЕНИЕ
  // («linked не обещает создание»), а не наличие строки в исходнике.
  AUTO_REPLY_TEMPLATES
};
