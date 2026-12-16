'use strict';
/**
 * Генерация письма-напоминания по обещанию клиента.
 *
 * Собирает контекст (звонок, карточка, связанные звонки, заявка), просит ИИ
 * написать письмо, проверяет на штампы, при сбое падает на шаблон.
 *
 * ПОЧЕМУ ТАК. Шаблонный текст «был звонок от X, обещали документы» заставляет
 * получателя лезть в карточку. Письмо должно само объяснять, о чём речь.
 */

const prompt = require('../prompts/promise-remind-prompt');

/**
 * Собрать контекст для письма.
 * @returns {Promise<{call, relatedCalls, preTender, ownerName, promise}>}
 */
async function loadContext(db, promise) {
  const out = { promise, call: null, relatedCalls: [], preTender: null, ownerName: null };

  // 1. Сам звонок
  if (promise.call_id) {
    try {
      const { rows } = await db.query(
        `SELECT id, transcript, ai_summary, ai_lead_data, client_number,
                started_at, created_at, pre_tender_id
           FROM call_history WHERE id = $1`,
        [promise.call_id]
      );
      out.call = rows[0] || null;
    } catch (_) { /* без звонка тоже сможем */ }
  }

  // 2. Заявка
  const ptId = promise.pre_tender_id || (out.call && out.call.pre_tender_id) || null;
  if (ptId) {
    try {
      const { rows } = await db.query(
        `SELECT id, customer_name, work_title, status, contact_phone, customer_email
           FROM pre_tender_requests WHERE id = $1`,
        [ptId]
      );
      out.preTender = rows[0] || null;
    } catch (_) { /* не критично */ }
  }

  // 3. Другие звонки этого клиента — важно: клиент мог звонить несколько раз,
  //    и в другом разговоре могла быть суть.
  const phone = promise.contact_phone || (out.call && out.call.client_number) || null;
  if (phone) {
    const digits = String(phone).replace(/\D/g, '').slice(-10);
    if (digits.length === 10) {
      try {
        const { rows } = await db.query(
          `SELECT id, ai_summary, started_at, created_at
             FROM call_history
            WHERE RIGHT(REGEXP_REPLACE(COALESCE(client_number, ''), '\\D', '', 'g'), 10) = $1
              AND id <> $2
              AND COALESCE(ai_summary, '') <> ''
            ORDER BY COALESCE(started_at, created_at) DESC
            LIMIT 5`,
          [digits, promise.call_id || 0]
        );
        out.relatedCalls = rows;
      } catch (_) { /* не критично */ }
    }
  }

  // 4. Кто говорил
  if (promise.owner_user_id) {
    try {
      const { rows } = await db.query('SELECT name FROM users WHERE id = $1', [promise.owner_user_id]);
      out.ownerName = rows[0] ? rows[0].name : null;
    } catch (_) { /* не критично */ }
  }

  return out;
}

/**
 * Написать письмо.
 *
 * @param {object} opts
 * @param {object} opts.db
 * @param {object} opts.aiProvider
 * @param {object} opts.promise
 * @param {object} [opts.log]
 * @returns {Promise<{subject:string, body:string, source:string}>}
 */
async function composeLetter(opts) {
  const { db, aiProvider, promise } = opts;
  const log = opts.log || console;

  let ctx;
  try {
    ctx = await loadContext(db, promise);
  } catch (e) {
    log.warn('[PromisedInbound] контекст для письма:', e.message);
    return prompt.buildFallbackLetter(promise);
  }

  // Нет расшифровки и резюме — ИИ писать не из чего, берём шаблон.
  const hasText = (ctx.call && (ctx.call.transcript || ctx.call.ai_summary))
    || ctx.relatedCalls.length;
  if (!hasText || !aiProvider) {
    return prompt.buildFallbackLetter(promise);
  }

  try {
    const p = prompt.buildRemindPrompt({
      promise,
      call: ctx.call,
      relatedCalls: ctx.relatedCalls,
      preTender: ctx.preTender,
      ownerName: ctx.ownerName,
    });

    const completeFn = aiProvider.completeAnalytics || aiProvider.complete || aiProvider;
    const res = await completeFn({
      system: p.system,
      messages: [{ role: 'user', content: p.user }],
      maxTokens: 1200,
      temperature: 0.25,
      model: process.env.PROMISE_MODEL || process.env.CALL_ANALYSIS_MODEL || 'yandex-pro',
      reasoning: { enabled: false },
    });

    const text = typeof res === 'string' ? res : (res && (res.text || res.content)) || '';
    const parsed = prompt.parseLetter(text);

    // ИИ сам может сказать «это не клиент» (22.11.2026). Промпт просит
    // вернуть {skip:true} при признаках внутреннего разговора. Это третий
    // барьер: первые два — номер и сверка имён в send-validator.
    if (parsed && parsed.skip === true) {
      log.warn('[PromisedInbound] ИИ отказался писать письмо: ' + (parsed.reason || 'без причины'));
      return {
        subject: '',
        body: '',
        source: 'skip',
        skip: true,
        skipReason: parsed.reason || 'ИИ счёл разговор внутренним',
      };
    }

    if (!parsed || !parsed.subject || !parsed.body) {
      log.warn('[PromisedInbound] ИИ вернул не JSON — беру шаблон');
      return prompt.buildFallbackLetter(promise);
    }

    // Проверка на ИИ-штампы: если модель всё-таки написала «в рамках» —
    // берём шаблон, чтобы не позориться перед коллегами.
    const cliches = prompt.findCliches(parsed.body + ' ' + parsed.subject);
    if (cliches.length) {
      log.warn('[PromisedInbound] ИИ использовал штампы: ' + cliches.join(', ') + ' — беру шаблон');
      return prompt.buildFallbackLetter(promise);
    }

    // Проверка адресов: модель однажды написала info@asgardservice.ru,
    // которого нет. Если видим несуществующий «наш» домен — заменяем на
    // реальный, а не выбрасываем письмо целиком.
    const fakeEmails = prompt.findFakeEmails(parsed.body);
    if (fakeEmails.length) {
      log.warn('[PromisedInbound] ИИ придумал адреса: ' + fakeEmails.join(', ') + ' — исправляю');
      const { OUR_DOMAINS } = require('./email-guard');
      let fixed = String(parsed.body);
      for (const bad of fakeEmails) {
        const local = bad.split('@')[0];
        // «info» и «секретариат» ведут на общий ящик, остальное — тоже общий.
        const good = (local && /^info$/i.test(local) ? local : 'info') + '@' + OUR_DOMAINS[0];
        fixed = fixed.split(bad).join(good);
      }
      parsed.body = fixed;
    }

    // Проверка длины: «максимум 900 символов» в промпте, но модель может
    // разойтись. Длинное письмо не читают.
    if (String(parsed.body).length > 1500) {
      parsed.body = String(parsed.body).slice(0, 1490) + '…';
    }

    return {
      subject: String(parsed.subject).slice(0, 120),
      body: String(parsed.body).trim(),
      source: 'ai',
    };
  } catch (e) {
    log.warn('[PromisedInbound] ИИ не написал письмо:', e.message);
    return prompt.buildFallbackLetter(promise);
  }
}

module.exports = { loadContext, composeLetter };
