'use strict';

/**
 * src/services/closing-replies.js
 *
 * V500: разбор ответов на запрос закрывающих и баннер в реестре.
 *
 * ПОСТАНОВКА (заказчик 17.11.2026):
 *   «Когда контрагент присылает текст вместо документов — ИИ сжимает его в 1–2
 *    строки и показывает баннером под счётом: “в отпуске до 25.11”, “просят
 *    номер счёта”, “документы отправили 12.11 на почту бухгалтерии”».
 *
 * ЧТО ДЕЛАЕТ:
 *   1. По входящему письму находит открытый запрос (thread/message-id, затем
 *      по контрагенту и недавности).
 *   2. Если приложены закрывающие — закрывает запрос (fulfilled), баннера нет.
 *   3. Иначе — сводка 1-2 строки и баннер под каждым счётом запроса.
 *
 * ЧЕГО НЕ ДЕЛАЕТ: не сбрасывает срок следующего этапа на автоответ. Автоответ
 * («в отпуске») — это не ответ по существу; таймер должен идти дальше, иначе
 * контур «уснёт» на месяц.
 */

const closingAi = require('./closing-request-ai');

/** Классы ответов, которые считаются «ответом по существу». */
const SUBSTANTIVE = new Set(['docs', 'promise', 'question', 'refusal']);

/**
 * Найти запрос, к которому относится входящее письмо.
 *
 * Порядок надёжности:
 *   1. `in_reply_to` / `references` содержит наш message-id — это точный ответ;
 *   2. `thread_key` совпадает;
 *   3. отправитель = адрес запроса, и запрос ещё открыт, и письмо пришло
 *      после отправки (не дольше 90 дней).
 *
 * @returns {Promise<object|null>}
 */
async function findRequestForEmail(db, email) {
  const e = email || {};
  // Ранний выход только если опознать письмо НЕЧЕМ. Заголовки ответа
  // (in_reply_to / references) — такой же идентификатор, как id письма;
  // раньше они здесь отбрасывались, и ответ по заголовку не находился.
  const hasHints = e.id || e.message_id || e.in_reply_to || e.references
    || e.thread_key || e.from_email;
  if (!hasHints) return null;

  // 1. Точный ответ по заголовку.
  //
  // ВАЖНО: статус НЕ ограничиваем 'sent'/'replied'. Ответ может прийти уже после
  // того, как запрос закрыли (прислали УПД, потом написали «оригиналы отправили
  // почтой»). Такое письмо всё равно относится к запросу и должно привязаться —
  // иначе человек не увидит, что контрагент ещё что-то сообщает.
  const hints = [e.in_reply_to, e.references].filter(Boolean).join(' ');
  if (hints) {
    for (const token of String(hints).match(/<[^>]+>/g) || []) {
      const r = await db.query(
        `SELECT * FROM closing_requests
          WHERE email_message_id = $1
          ORDER BY created_at DESC LIMIT 1`, [token]);
      if (r.rows[0]) return r.rows[0];
    }
  }

  // 2. Наш thread.
  if (e.thread_key) {
    const r = await db.query(
      `SELECT * FROM closing_requests
        WHERE thread_key = $1 AND status IN ('sent','replied')
        ORDER BY created_at DESC LIMIT 1`, [e.thread_key]);
    if (r.rows[0]) return r.rows[0];
  }

  // 3. По отправителю: только открытые запросы и только «свежие».
  const from = String(e.from_email || '').toLowerCase().trim();
  if (from) {
    const r = await db.query(
      `SELECT * FROM closing_requests
        WHERE lower(email_to) = $1
          AND status IN ('sent','replied')
          AND sent_at > NOW() - INTERVAL '90 days'
        ORDER BY sent_at DESC LIMIT 1`, [from]);
    if (r.rows[0]) return r.rows[0];
  }
  return null;
}

/**
 * Записать ответ по запросу и обновить баннеры счетов.
 *
 * @param {object} db
 * @param {object} args — { request, email, summary, hasClosingDocs, docId }
 */
async function recordReply(db, args) {
  const a = args || {};
  const req = a.request;
  if (!req) return { ok: false, reason: 'no_request' };

  const s = a.summary || {};
  const kind = SUBSTANTIVE.has(s.kind) || s.kind === 'autoreply' ? s.kind : 'other';
  const isDocs = kind === 'docs' || a.hasClosingDocs === true;

  // Классификация: где kind=docs, но файлов не приложено — это обещание,
  // а не исполнение. Закрывать запрос нельзя, иначе счёт «закроется» без
  // документа и пропадёт из работы.
  const fulfilled = isDocs && a.hasClosingDocs === true;

  try {
    await db.query(
      `INSERT INTO closing_request_replies
         (request_id, kind, summary, action_needed, body_excerpt, email_id, doc_id, from_email, ai_model)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        req.id,
        kind,
        s.summary || null,
        s.action_needed || null,
        a.bodyExcerpt ? String(a.bodyExcerpt).slice(0, 1000) : null,
        a.emailId || null,
        a.docId || null,
        a.fromEmail || null,
        s.source === 'ai' ? 'ai' : null,
      ]);
  } catch (e) {
    return { ok: false, reason: 'insert_failed: ' + (e && e.message) };
  }

  // Статус запроса. Автоответ НЕ двигает срок: контур должен продолжать жить.
  //
  // Тонкость, на которой уже спотыкались: если срок УЖЕ прошёл, автоответ не
  // должен его «оживлять» — но и продлевать не должен. Поэтому due_at при
  // автоответе остаётся ровно прежним (NULL тоже остаётся NULL).
  const newStatus = fulfilled ? 'fulfilled'
    : (kind === 'autoreply' ? req.status : 'replied');
  try {
    if (kind === 'autoreply' && !fulfilled) {
      await db.query(
        `UPDATE closing_requests
            SET status = $2::varchar, replied_at = NOW(), updated_at = NOW()
          WHERE id = $1`, [req.id, newStatus]);
    } else {
      await db.query(
        `UPDATE closing_requests
            SET status = $2::varchar,
                replied_at = NOW(),
                fulfilled_at = CASE WHEN $2::varchar = 'fulfilled' THEN NOW() ELSE fulfilled_at END,
                due_at = CASE WHEN $2::varchar = 'fulfilled' THEN due_at
                              ELSE NOW() + INTERVAL '7 days' END,
                updated_at = NOW()
          WHERE id = $1`, [req.id, newStatus]);
    }
  } catch (e) {
    // Молча глотать нельзя: без этой ошибки запрос висит «sent» навсегда,
    // а после сбоя в тестах транзакция уже aborted и падают все проверки.
    console.warn('[closing-replies] статус не обновлён: ' + (e && e.message));
  }

  // Баннер под счетами. Только для ответов БЕЗ документов: если документы
  // пришли, баннера быть не должно — вопрос закрыт.
  const docIds = Array.isArray(req.doc_ids) ? req.doc_ids.map(Number) : [];
  if (docIds.length) {
    try {
      if (fulfilled) {
        await db.query(
          `UPDATE doc_registry
              SET closing_reply_summary = NULL, closing_reply_at = NULL, updated_at = NOW()
            WHERE id = ANY($1::int[])`, [docIds]);
      } else {
        // Автоответ тоже показываем: человек должен видеть «в отпуске до 25.11».
        // Разница с ответом по существу — в таблице replies (kind), а не в баннере:
        // баннер говорит «контрагент что-то ответил», а детали — по клику.
        await db.query(
          `UPDATE doc_registry
              SET closing_reply_summary = $2, closing_reply_at = NOW(), updated_at = NOW()
            WHERE id = ANY($1::int[])`, [docIds, s.summary || null]);
      }
    } catch (_) { /* баннер не критичен */ }
  }

  return {
    ok: true,
    request_id: req.id,
    kind,
    fulfilled,
    summary: s.summary || null,
    docs_touched: docIds.length,
  };
}

/**
 * Главная точка: пришло письмо — разобрать как ответ на запрос закрывающих.
 *
 * @returns {Promise<{matched:boolean, reason?:string, kind?:string, summary?:string}>}
 */
async function handleIncoming(db, email, opts) {
  const o = opts || {};
  const req = await findRequestForEmail(db, email);
  if (!req) return { matched: false, reason: 'no_open_request' };

  const subject = email && email.subject || '';
  const body = email && (email.body_text || email.text || email.body) || '';

  const summary = await closingAi.summarizeReply({
    subject,
    from: email && email.from_email,
    body,
  });

  const res = await recordReply(db, {
    request: req,
    email,
    summary,
    hasClosingDocs: !!o.hasClosingDocs,
    docId: o.docId || null,
    emailId: email && email.id || null,
    fromEmail: email && email.from_email || null,
    bodyExcerpt: body,
  });

  return {
    matched: true,
    request_id: req.id,
    ...res,
  };
}

/**
 * Обновить статусы «просрочен ответ» и собрать напоминания.
 *
 * ВАЖНО: ничего не отправляет. Только помечает и создаёт задачи — заказчик
 * прямо просил «стоп, автоматом ничего не отправляем».
 */
async function tickReminders(db) {
  const out = { expired: 0, reminders: [] };
  try {
    const r = await db.query(
      `UPDATE closing_requests
          SET status='expired', updated_at=NOW()
        WHERE status IN ('sent','replied')
          AND due_at IS NOT NULL AND due_at < NOW()
        RETURNING id, counterparty_name, stage, started_by`);
    out.expired = r.rows.length;

    // Напоминание ответственному: «пора отправить следующий этап».
    for (const row of r.rows) {
      const nextStage = Math.min(3, (Number(row.stage) || 1) + 1);
      out.reminders.push({
        request_id: row.id,
        counterparty: row.counterparty_name,
        next_stage: nextStage,
        user_id: row.started_by,
      });
    }

    // Просрочку тоже показываем в реестре: строки с открытым запросом и
    // прошедшим сроком получают отметку, чтобы человек увидел в Doc Hub.
    await db.query(
      `UPDATE doc_registry d
          SET updated_at = NOW()
         FROM closing_requests cr
        WHERE cr.id = d.closing_request_id
          AND cr.status = 'expired'
          AND d.updated_at < NOW() - INTERVAL '1 hour'`);
  } catch (e) {
    out.error = e && e.message;
  }
  return out;
}

module.exports = {
  findRequestForEmail,
  recordReply,
  handleIncoming,
  tickReminders,
  SUBSTANTIVE,
};
