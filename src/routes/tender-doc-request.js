'use strict';

/**
 * src/routes/tender-doc-request.js — «Запрос документации заказчику».
 *
 * Prefix: `/api/tenders` (регистрация в src/index.js рядом с pm-duty).
 *
 * Зачем отдельный роут, а не Мимир: на этапе анализа РП часто не хватает
 * ведомости, чертежа или протокола. Он должен попросить их письмом, не
 * выходя из карточки, и увидеть, что уже просил раньше.
 *
 * Эндпоинты:
 *   GET  /:id/doc-request/prefill — контакты, тема, тело, прошлые запросы
 *   POST /:id/doc-request         — отправка письма + запись в историю
 *
 * ── Почему sendCrmEmail, а не /api/email/send ────────────────────────────
 * `/api/email/send` шлёт через глобальный SMTP и пишет только `email_log`:
 * письмо не попадает в «Отправленные» РП, ответ заказчика теряется. Здесь
 * берём `sendCrmEmail` — он выбирает личный ящик РП, а если его нет — общий
 * ящик CRM. Это ровно то поведение, которое согласовано с заказчиком.
 */

const crmMailer = require('../services/crm-mailer');
const siteRates = require('../services/site-rates');
const fsSync = require('fs');
const nodePath = require('path');

// ─── Поиск файла документа на диске (для вложений письма) ───────────────────
// Копия логики из routes/files.js: в `filename` часто только basename,
// а файл лежит в uploads/tkp/… — реальный путь в download_url.
const UPLOAD_BASE = nodePath.resolve(process.env.UPLOAD_DIR || './uploads');

function resolveStoredPath(storedPath) {
  if (typeof storedPath !== 'string') return null;
  const trimmed = storedPath.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  const norm = nodePath.normalize(trimmed);
  const resolved = nodePath.resolve(nodePath.isAbsolute(norm) ? norm : nodePath.join(UPLOAD_BASE, norm));
  const rel = nodePath.relative(UPLOAD_BASE, resolved);
  if (!rel || rel.startsWith('..') || nodePath.isAbsolute(rel)) return null;
  return resolved;
}

async function resolveDocumentPath(doc) {
  if (!doc) return null;
  const cands = [];
  const push = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return;
    const a = resolveStoredPath(s.replace(/^\/?uploads\//, ''));
    if (a) cands.push(a);
    const b = resolveStoredPath(s);
    if (b) cands.push(b);
  };
  push(doc.filename);
  push(doc.download_url);
  if (doc.filename && !String(doc.filename).includes('/') && !String(doc.filename).includes('\\')) {
    push('tkp/' + doc.filename);
    push('rp_tkp/' + doc.filename);
  }
  for (const c of cands) {
    try {
      await fsSync.promises.access(c);
      return c;
    } catch (_) { /* следующий */ }
  }
  return null;
}

// Те же роли, что видят карточку РП: запрос документов — часть анализа.
const ALLOWED_ROLES = [
  'ADMIN', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO',
  'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'OFFICE_MANAGER'
];

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

/** Разбор списка адресов из строки или массива. Возвращает уникальные валидные. */
function parseEmails(raw) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '').split(/[,;\s]+/);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = String(item || '').trim().replace(/^.*<([^>]+)>.*$/, '$1');
    if (!s || !EMAIL_RE.test(s)) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

/**
 * Поиск почтовых адресов в тексте документов тендера.
 *
 * Зачем: у тендера поле `tender_email` заполнено не всегда, а в ТЗ и
 * приложениях адрес контактного лица почти всегда есть. Достаём его из
 * уже извлечённого `documents.ocr_text` — второй раз документы не парсим.
 */
function emailsFromText(text) {
  const src = String(text || '');
  if (!src) return [];
  const found = src.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
  const out = [];
  const seen = new Set();
  for (const e of found) {
    const key = e.toLowerCase();
    if (seen.has(key)) continue;
    // Служебные адреса площадок не предлагаем как контакт заказчика.
    if (/@(zakupki\.gov\.ru|rts-tender\.ru|tektorg\.ru|etpgpb\.ru|fabrikant\.ru|roseltorg\.ru)$/i.test(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

/** Тема письма по умолчанию. Реестровый номер есть не всегда — тогда id. */
function defaultSubject(tender) {
  const num = tender.registry_no || tender.id;
  const who = String(tender.customer_name || '').trim();
  return 'Запрос документации по тендеру №' + num + (who ? ' — ' + who : '');
}

/**
 * Тело письма по умолчанию.
 *
 * Список того, чего не хватает, берём из карточки анализа: вопросы
 * заказчику и незакрытые пункты чек-листа. Это не выдумка — это ровно то,
 * что РП уже отметил как пробел.
 */
function defaultBody(tender, positions, questions) {
  const num = tender.registry_no || tender.id;
  const lines = [];
  lines.push('Добрый день!');
  lines.push('');
  lines.push('По тендеру №' + num
    + (tender.tender_title ? ' «' + String(tender.tender_title).trim() + '»' : '')
    + ' просим направить документы, без которых невозможен достоверный расчёт:');
  lines.push('');
  if (Array.isArray(questions) && questions.length) {
    questions.slice(0, 15).forEach((q, i) => {
      const text = typeof q === 'string' ? q : (q && (q.text || q.question)) || '';
      if (String(text).trim()) lines.push((i + 1) + '. ' + String(text).trim());
    });
  } else {
    // Универсальный список: он полезен, даже если РП ничего не отметил.
    lines.push('1. Ведомость объёмов работ (ВОР / ведомость дефектов) с единицами измерения.');
    lines.push('2. Сроки выполнения работ (даты начала и окончания).');
    lines.push('3. Уточнение: материалы и оборудование — чьи (Подрядчика или Заказчика).');
    lines.push('4. Требования к допускам, лицензиям и аттестации персонала.');
  }
  if (Array.isArray(positions) && positions.length) {
    lines.push('');
    lines.push('Со своей стороны уточняем, что объём в карточке принят по ' + positions.length
      + ' позиц. и будет уточнён после получения ведомости.');
  }
  lines.push('');
  lines.push('Просим ответить в рабочие сроки, указанные в закупочной документации.');
  lines.push('');
  lines.push('С уважением,');
  return lines.join('\n');
}

async function routes(fastify) {
  const db = fastify.db;
  const guard = fastify.requireRoles(ALLOWED_ROLES);

  /** Тендер с нужными полями. Колонки проверяем по факту: на непрокаченном контуре их нет. */
  async function loadTender(tenderId) {
    const cols = await db.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'tenders' AND table_schema = 'public'`
    );
    const have = new Set(cols.rows.map((r) => r.column_name));
    const sel = [
      'id',
      have.has('registry_no') ? 'registry_no' : 'NULL::int AS registry_no',
      have.has('customer_name') ? 'customer_name' : 'NULL::text AS customer_name',
      have.has('tender_title') ? 'tender_title' : 'NULL::text AS tender_title',
      have.has('tender_email') ? 'tender_email' : 'NULL::text AS tender_email',
      have.has('tender_contact') ? 'tender_contact' : 'NULL::text AS tender_contact',
      have.has('tender_phone') ? 'tender_phone' : 'NULL::text AS tender_phone',
      have.has('deleted_at') ? 'deleted_at' : 'NULL::timestamptz AS deleted_at'
    ].join(', ');
    const r = await db.query(`SELECT ${sel} FROM tenders WHERE id = $1 LIMIT 1`, [tenderId]);
    const t = r.rows[0];
    if (!t || t.deleted_at) return null;
    return t;
  }

  // ─── GET /:id/rate-basis ─────────────────────────────────────────────
  /**
   * Категория объекта и ставки для сметы.
   *
   * Зачем отдельный эндпоинт: до него просчёт брал rate_worker/rate_master
   * из дефолтов в коде (5500/7000) — категория объекта ни на что не влияла.
   * Здесь отдаём то, что реально записано в тарифной сетке, плюс категорию
   * из карточки (её ставит Мимир или РП), и честно помечаем источник.
   */
  fastify.get('/:id/rate-basis', { preHandler: [guard] }, async (request, reply) => {
    const tenderId = parseInt(request.params.id, 10);
    if (!Number.isInteger(tenderId) || tenderId <= 0) {
      return reply.code(400).send({ error: 'Некорректный id тендера' });
    }
    const tender = await loadTender(tenderId);
    if (!tender) return reply.code(404).send({ error: 'Тендер не найден' });

    // Категория из карточки анализа: РП мог поправить то, что дал Мимир.
    let category = null;
    let categorySource = 'none';
    try {
      const rv = await db.query(
        `SELECT report_json FROM tender_rp_reviews WHERE tender_id = $1
          ORDER BY id DESC LIMIT 1`,
        [tenderId]
      );
      if (rv.rows[0] && rv.rows[0].report_json) {
        const rj = typeof rv.rows[0].report_json === 'string'
          ? JSON.parse(rv.rows[0].report_json) : rv.rows[0].report_json;
        const raw = rj.site_category;
        if (raw) {
          category = siteRates.normalizeSiteCategory(raw);
          categorySource = rj.site_category_source
            || (rj.site_category_by_mimir ? 'mimir' : 'rp');
        }
      }
    } catch (_) { /* карточки может не быть */ }

    const rates = await siteRates.loadSiteRates(db, category);
    const itr = await siteRates.loadItrRate(db, null);

    return {
      ok: true,
      category: rates.category,
      category_label: siteRates.categoryLabel(rates.category),
      category_source: categorySource,
      categories: siteRates.SITE_CATEGORIES,
      rate_worker: rates.rate_worker,
      rate_master: rates.rate_master,
      rate_itr: itr.rate_itr,
      rate_itr_source: itr.source,
      source: rates.source,
      // Все строки категории — чтобы UI мог показать, из чего выбрана ставка.
      rows: rates.rows
    };
  });

  // ─── GET /:id/doc-request/prefill ────────────────────────────────────
  fastify.get('/:id/doc-request/prefill', { preHandler: [guard] }, async (request, reply) => {
    const tenderId = parseInt(request.params.id, 10);
    if (!Number.isInteger(tenderId) || tenderId <= 0) {
      return reply.code(400).send({ error: 'Некорректный id тендера' });
    }
    const tender = await loadTender(tenderId);
    if (!tender) return reply.code(404).send({ error: 'Тендер не найден' });

    // Контакты из карточки — первыми: это то, что ТО завёл руками.
    const contacts = [];
    const pushContact = (email, source, label) => {
      const e = String(email || '').trim();
      if (!e) return;
      const list = parseEmails(e);
      for (const addr of list) {
        if (contacts.some((c) => c.email.toLowerCase() === addr.toLowerCase())) continue;
        contacts.push({ email: addr, source, label: label || '' });
      }
    };
    pushContact(tender.tender_email, 'card', 'Почта из карточки тендера');

    // Контакт из связанной заявки (pre-tender) — если карточка пришла из почты.
    try {
      const pt = await db.query(
        `SELECT customer_email, customer_name FROM pre_tender_requests
          WHERE tender_id = $1 AND customer_email IS NOT NULL AND btrim(customer_email) <> ''
          ORDER BY id DESC LIMIT 1`,
        [tenderId]
      );
      if (pt.rows[0]) {
        pushContact(pt.rows[0].customer_email, 'pre_tender',
          'Почта из заявки' + (pt.rows[0].customer_name ? ' · ' + pt.rows[0].customer_name : ''));
      }
    } catch (_) { /* таблицы может не быть на старом контуре */ }

    // Почты, найденные в тексте документов тендера.
    try {
      const docs = await db.query(
        `SELECT ocr_text FROM documents
          WHERE tender_id = $1 AND ocr_text IS NOT NULL AND length(ocr_text) > 0
          ORDER BY created_at DESC LIMIT 20`,
        [tenderId]
      );
      for (const d of docs.rows) {
        for (const e of emailsFromText(d.ocr_text).slice(0, 5)) {
          pushContact(e, 'document', 'Найдено в тексте документа');
        }
        if (contacts.filter((c) => c.source === 'document').length >= 8) break;
      }
    } catch (_) { /* ocr_text может отсутствовать */ }

    // Вопросы заказчику из карточки анализа + прошлые запросы.
    let questions = [];
    let positions = [];
    try {
      const rv = await db.query(
        `SELECT report_json FROM tender_rp_reviews WHERE tender_id = $1
          ORDER BY id DESC LIMIT 1`,
        [tenderId]
      );
      if (rv.rows[0] && rv.rows[0].report_json) {
        const rj = typeof rv.rows[0].report_json === 'string'
          ? JSON.parse(rv.rows[0].report_json) : rv.rows[0].report_json;
        questions = Array.isArray(rj.questions_for_customer) ? rj.questions_for_customer : [];
        positions = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
      }
    } catch (_) { /* нет таблицы/битый json — форма всё равно открывается */ }

    let history = [];
    try {
      const hr = await db.query(
        `SELECT r.id, r.to_emails, r.subject, r.status, r.sender_email, r.created_at,
                u.name AS sent_by_name
           FROM tender_doc_requests r
           LEFT JOIN users u ON u.id = r.sent_by_user_id
          WHERE r.tender_id = $1
          ORDER BY r.created_at DESC
          LIMIT 20`,
        [tenderId]
      );
      history = hr.rows;
    } catch (e) {
      // Таблицы ещё нет (миграция не применена) — не ломаем форму.
      fastify.log.warn({ err: e }, 'tender-doc-request: history недоступна');
    }

    return {
      tender: {
        id: tender.id,
        registry_no: tender.registry_no,
        customer_name: tender.customer_name,
        tender_title: tender.tender_title,
        tender_contact: tender.tender_contact,
        tender_phone: tender.tender_phone
      },
      contacts,
      default_subject: defaultSubject(tender),
      default_body: defaultBody(tender, positions, questions),
      questions_count: questions.length,
      positions_count: positions.length,
      history
    };
  });

  // ─── POST /:id/doc-request ───────────────────────────────────────────
  fastify.post('/:id/doc-request', { preHandler: [guard] }, async (request, reply) => {
    const tenderId = parseInt(request.params.id, 10);
    if (!Number.isInteger(tenderId) || tenderId <= 0) {
      return reply.code(400).send({ error: 'Некорректный id тендера' });
    }
    const tender = await loadTender(tenderId);
    if (!tender) return reply.code(404).send({ error: 'Тендер не найден' });

    const b = request.body || {};
    const to = parseEmails(b.to);
    const cc = parseEmails(b.cc);
    const subject = String(b.subject || '').trim().slice(0, 500);
    const body = String(b.body || '').trim();

    if (!to.length) {
      return reply.code(400).send({ error: 'Укажите хотя бы один корректный адрес получателя' });
    }
    if (!subject) {
      return reply.code(400).send({ error: 'Укажите тему письма' });
    }
    if (!body) {
      return reply.code(400).send({ error: 'Тело письма пустое' });
    }

    // Вложения: уже загруженные в documents файлы тендера. На диск здесь
    // ничего не пишем — этим занимается /api/files/upload.
    const rawAtt = Array.isArray(b.attachments) ? b.attachments.slice(0, 20) : [];
    const attachments = [];
    for (const a of rawAtt) {
      const docId = parseInt(a && a.document_id, 10);
      if (!Number.isInteger(docId) || docId <= 0) continue;
      try {
        const dr = await db.query(
          `SELECT id, filename, original_name, mime_type, download_url
             FROM documents WHERE id = $1 AND tender_id = $2 LIMIT 1`,
          [docId, tenderId]
        );
        const doc = dr.rows[0];
        if (!doc) continue;
        attachments.push({
          name: doc.original_name || doc.filename,
          size: a.size || null,
          document_id: doc.id
        });
      } catch (_) { /* пропускаем битую ссылку */ }
    }

    let status = 'sent';
    let messageId = null;
    let senderEmail = null;
    let error = null;

    // ── Вложения: собрать с диска ─────────────────────────────────────────
    // Дефект 26.11.2026: вложения находились в БД (attachments[] выше), но
    // НЕ передавались в sendCrmEmail — письмо уходило без файлов, при этом
    // в ответе и истории выглядело успешным. Здесь читаем файл с диска и
    // передаём в nodemailer как { filename, content }.
    const mailAttachments = [];
    for (const a of attachments) {
      try {
        const dr = await db.query(
          'SELECT filename, original_name, download_url, mime_type FROM documents WHERE id = $1 LIMIT 1',
          [a.document_id]
        );
        const doc = dr.rows[0];
        if (!doc) continue;
        const filePath = await resolveDocumentPath(doc);
        if (!filePath) {
          fastify.log.warn({ docId: a.document_id }, 'doc-request: файл не найден на диске');
          continue;
        }
        mailAttachments.push({
          filename: doc.original_name || doc.filename,
          content: await fsSync.promises.readFile(filePath),
          contentType: doc.mime_type || undefined
        });
      } catch (e) {
        fastify.log.warn({ err: e, docId: a.document_id }, 'doc-request: вложение не прочитано');
      }
    }
    if (attachments.length && !mailAttachments.length) {
      // Ни один файл не прочитался — не отправляем молча без вложений.
      status = 'error';
      error = 'Вложения не найдены на диске — письмо не отправлено';
    }

    try {
      const res = status === 'error' ? { ok: false, skipped: error } : await crmMailer.sendCrmEmail(db, request.user.id, {
        to,
        cc: cc.length ? cc : undefined,
        subject,
        text: body,
        // Вложения передаём как { filename, content } — формат nodemailer.
        // crm-mailer сам допишет в текст строку «вложений N», если её нет.
        attachments: mailAttachments.length ? mailAttachments : undefined,
        // html не задаём: crm-mailer сам соберёт из text, а лишняя разметка
        // в запросе документации только мешает — заказчик читает текст.
        skipBcc: false
      });
      if (res && res.ok === false) {
        status = 'error';
        error = res.skipped === 'unsafe_recipients'
          ? 'Все адреса отклонены проверкой получателей'
          : (res.skipped || 'не отправлено');
      } else {
        messageId = (res && res.messageId) || null;
        senderEmail = (res && res.from) || null;
        if (res && res.dry_run) {
          // SMTP_DISABLED на стенде: письмо не ушло, но запись нужна честная.
          status = 'partial';
          error = 'SMTP отключён на этом контуре (dry-run)';
        }
      }
    } catch (e) {
      status = 'error';
      error = String((e && e.message) || 'ошибка отправки').slice(0, 500);
      fastify.log.error({ err: e }, 'tender-doc-request: send failed');
    }

    let row = null;
    try {
      // FK на users(id): подставленный/битый id уронил бы запись, хотя письмо
      // уже ушло. Пишем NULL, а не выдуманного автора.
      const actorId = Number(request.user && request.user.id) || null;
      const ins = await db.query(
        `INSERT INTO tender_doc_requests
           (tender_id, sent_by_user_id, to_emails, cc_emails, subject, body,
            attachments_json, message_id, sender_email, status, error)
         VALUES ($1, $2, $3::text[], $4::text[], $5, $6, $7::jsonb, $8, $9, $10, $11)
         RETURNING *`,
        [tenderId, actorId, to, cc, subject, body,
          JSON.stringify(attachments), messageId, senderEmail, status, error]
      );
      row = ins.rows[0];
    } catch (e) {
      // Письмо могло уйти, а запись — нет. Не врём «не отправлено»:
      // отдаём success по факту SMTP и отдельный флаг о сбое журнала.
      fastify.log.error({ err: e }, 'tender-doc-request: history insert failed');
      return reply.send({
        ok: status !== 'error',
        status,
        message_id: messageId,
        error,
        saved: false,
        warning: 'Письмо обработано, но запись в историю не сохранилась'
      });
    }

    // Отметка в журнале карточки: РП и ТО видят, что был запрос.
    // Схема V270: (review_id, tender_id, actor_user_id, action, payload_json).
    try {
      const rev = await db.query(
        `SELECT id FROM tender_rp_reviews WHERE tender_id = $1 ORDER BY id DESC LIMIT 1`,
        [tenderId]
      );
      if (rev.rows[0]) {
        await db.query(
          `INSERT INTO tender_rp_review_log (review_id, tender_id, actor_user_id, action, payload_json)
           VALUES ($1, $2, $3, 'doc_request', $4::jsonb)`,
          [rev.rows[0].id, tenderId, request.user.id,
            JSON.stringify({ subject: subject.slice(0, 200), to, status })]
        );
      }
    } catch (_) { /* журнал не критичен для отправки */ }

    return reply.send({
      ok: status !== 'error',
      status,
      message_id: messageId,
      error,
      saved: true,
      request: row
    });
  });
}

module.exports = routes;
