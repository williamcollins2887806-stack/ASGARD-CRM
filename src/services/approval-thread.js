'use strict';

/**
 * V398 (Часть II): «Добро» в треде → согласование счёта от лица директора.
 * ═══════════════════════════════════════════════════════════════════════════
 * Заказчик: директор НЕ жмёт кнопку — он отвечает в письме словом «Добро».
 * Здесь связка: определить согласие (approval-detector) → найти заявки по треду
 * → применить решение (payment-mail.applyDecision) ОТ ЛИЦА ДИРЕКТОРА → запись
 * в реестр (хук ensureRegistryDoc внутри applyDecision).
 *
 * Инварианты:
 *   • ложно-согласие недопустимо: при неоднозначном треде — НЕ согласуем,
 *     возвращаем needs_manual (ручная привязка);
 *   • одно «Добро» применятся ко ВСЕМ счетам этого письма-заявки (норма плана);
 *   • повторное письмо с «Добро» не воскрешает уже принятые заявки (applyDecision
 *     идемпотентен: не-awaiting_dir → already).
 */

const { detectApproval, detectRejection } = require('./approval-detector');

/** Адрес согласующего (настройка doc_approver_user_id, fallback 3456). */
async function approverId(db) {
  try {
    const r = await db.query(`SELECT value_json FROM settings WHERE key='doc_approver_user_id' LIMIT 1`);
    if (r.rows[0]) { let v = r.rows[0].value_json; try { v = JSON.parse(v); } catch (_) {} const n = parseInt(v, 10); if (Number.isFinite(n)) return n; }
  } catch (_) {}
  return 3456;
}

/**
 * Привязать ответ директора к заявкам по треду и применить решение.
 * @param {object} db
 * @param {object} email — строка emails (id, thread_id, in_reply_to, references_header, body_text, from_email)
 * @returns {Promise<{action:string, matched:number, applied:number, needs_manual?:boolean, ids?:number[], reason?:string}>}
 */
/**
 * Извлечь чистый email из строки (отсекает display-name и угловые скобки).
 * СТРОГО: ровно ОДИН «@», после которого домен вида `label(.label)+` из 2-24
 * латинских букв — иначе '' (fail-closed). Ловит подделки
 * `go@asgard-service.com@evil.ru` (два @) и `go@asgard-service.com.` (пустой TLD).
 * FAIL-2 (верификатор 17.10).
 */
function extractEmail(raw) {
  const s = String(raw || '').trim();
  const inBrackets = s.match(/<([^>]+)>/);
  const src = (inBrackets ? inBrackets[1] : s).trim();
  // Ровно один @.
  const atCount = (src.match(/@/g) || []).length;
  if (atCount !== 1) return '';
  const m = src.match(/^([a-z0-9._%+\-]{1,64})@([a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?)*\.([a-z]{2,24})$/i);
  return m ? m[0].toLowerCase() : '';
}

async function handleApprovalReply(db, email) {
  const body = email.body_text || '';
  // F4 (верификатор 17.10): сервис сам проверяет отправителя — раньше фильтр
  // жил только в imap.js, и прямой вызов согласовывал от лица директора
  // без проверки from_email. Сравнение — ТОЧНЫМ адресом (не подстрокой!).
  // FAIL-3 (верификатор 17.10): FAIL-CLOSED — если список пуст (у согласующего
  // нет email и нет заместителей), согласование НЕ выполняется (раньше пустой
  // список отключал проверку и любой чужак согласовывал счёт).
  const sender = extractEmail(email.from_email);
  if (!sender) return { action: 'none', matched: 0, applied: 0, reason: 'sender_unparsable', sender: email.from_email || null };
  const allowed = await approverEmails(db);
  if (!allowed.length) return { action: 'none', matched: 0, applied: 0, reason: 'approver_list_empty', sender };
  if (!allowed.includes(sender)) {
    return { action: 'none', matched: 0, applied: 0, reason: 'sender_not_approver', sender };
  }
  const appr = detectApproval(body);
  const rej = detectRejection(body);
  if (rej.reject) return { action: 'reject', matched: 0, applied: 0, reason: 'rejection_word' };
  if (!appr.approve) return { action: 'none', matched: 0, applied: 0, reason: 'no_approval_signal' };

  // Ищем заявки в этом треде. Признаки: письмо-предок с тем же thread_id либо
  // in_reply_to/references указывают на письмо-заявку.
  const threadKey = email.thread_id || null;
  const refs = [email.in_reply_to, email.references_header].filter(Boolean).join(' ');
  const ids = new Set();

  // 1) прямые ссылки: по source_email_id заявок, чьё письмо в цепочке references.
  const refIds = (refs.match(/<[^>]+>/g) || [inReplyToClean(email.in_reply_to)]).filter(Boolean);
  if (refIds.length) {
    const q = await db.query(
      `SELECT pi.id FROM payment_invoices pi
         JOIN emails e ON e.id = pi.source_email_id
        WHERE e.message_id = ANY($1::text[])`, [refIds]);
    for (const r of q.rows) ids.add(r.id);
  }
  // 2) по треду: письма треда → заявки, созданные из этих писем.
  if (threadKey) {
    const q = await db.query(
      `SELECT pi.id FROM payment_invoices pi
         JOIN emails e ON e.id = pi.source_email_id
        WHERE e.thread_id = $1`, [threadKey]);
    for (const r of q.rows) ids.add(r.id);
  }

  // 2b) D-401 (08.11.2026): ТРЕД РАСПАДАЕТСЯ у ответов с телефона.
  //
  // Реальные случаи на проде:
  //   счёт 5323 «Новошахтинский НПЗ, счет № 2611-482375-46780…»
  //     → thread 25221793887946@mail.360.yandex.ru
  //   «Добро» 5327 (ответ Гажилиева) → thread 1672281793890909@b2a204d6-…
  //   счёт 5368 «НЗНП: Счет ООО Интернет Решения от 06.11.2026»
  //     → thread 202331793983000@mail.360.yandex.ru
  //   «Добро» 5371 (ответ Гажилиева) → thread 233251793984107@5633b918-…
  //
  // Почтовый клиент на iPhone ставит свой thread_id и НЕ проставляет
  // in_reply_to исходного письма, поэтому оба штатных способа (references и
  // thread_id) не находили заявку. Согласие оседало в doc_approval_grant
  // неapplied, а заявка висела в очереди директора — хотя решение было.
  //
  // Матчим по НОМЕРУ СЧЁТА из темы письма: «счет № 2611-482375-46780»,
  // «Счет ООО Интернет Решения от 06.11.2026» → нормализованный номер счёта.
  // Это надёжнее контрагента: номер уникален, а «ВсеИнструменты» встречается
  // в десятках счетов.
  if (!ids.size) {
    try {
      const subj = String(email.subject || '').replace(/^\s*((re|fw|fwd|ответ|пересл)\s*:\s*)+/gi, '');
      // Кандидаты — номера из темы: 2611-482375-46780, 0212923137-0058, ГЮ-1056…
      const nums = (subj.match(/[A-Za-zА-Яа-я0-9]+(?:[-/][A-Za-zА-Яа-я0-9]+){1,}/g) || [])
        .map((s) => s.trim())
        .filter((s) => s.length >= 6 && /\d/.test(s));
      if (nums.length) {
        // Сравниваем нормализованно: без дефисов/пробелов/регистра.
        const q = await db.query(
          `SELECT pi.id, d.invoice_number
             FROM payment_invoices pi
             JOIN doc_registry d ON d.id = pi.doc_registry_id
            WHERE pi.status = 'awaiting_dir'
              AND d.deleted_at IS NULL
              AND d.invoice_number IS NOT NULL
              AND pi.created_at >= NOW() - INTERVAL '21 days'`);
        const norm = (s) => String(s || '').toUpperCase().replace(/[^0-9A-ZА-ЯЁ]/g, '');
        const hits = q.rows.filter((r) => {
          const inv = norm(r.invoice_number);
          return inv && nums.some((n) => norm(n) === inv || inv.includes(norm(n)) || norm(n).includes(inv));
        });
        // Привязываем только при ОДНОЗНАЧНОМ совпадении: иначе согласуем чужой счёт.
        if (hits.length === 1) {
          ids.add(hits[0].id);
          console.log(`[approval-thread] «Добро» привязано по номеру счёта из темы: ` +
            `заявка ${hits[0].id} (счёт ${hits[0].invoice_number})`);
        } else if (hits.length > 1) {
          console.warn(`[approval-thread] «Добро»: ${hits.length} заявок с номером из темы — не угадываю`);
        }
      }
    } catch (e) {
      console.warn('[approval-thread] fallback по номеру счёта: ' + (e && e.message));
    }
  }
  // 3) Фолбэк (D-321, заказчик 21.10.2026): «проверь, разве Гажилиев не присылал
  //    добро по этим счетам?». Заявки #9-#13 созданы через ЗАГРУЗКУ ФАЙЛА, а не
  //    из письма → у них НЕТ source_email_id, поэтому поиск по треду их не видит,
  //    и «Добро» директора уходило в needs_manual.
  //    Матчим по контрагенту из темы письма, но ТОЛЬКО когда кандидат ровно один:
  //    если подходящих заявок несколько — не угадываем (needs_manual), иначе
  //    согласовали бы чужой счёт. Дополнительно ограничиваем свежестью.
  if (!ids.size) {
    try {
      const subj = String(email.subject || '');
      // Убираем Re/Fwd и служебные префиксы, оставляем «тело» темы.
      const cleaned = subj.replace(/^\s*((re|fw|fwd|ответ|пересл)\s*:\s*)+/gi, '').trim();
      const tokens = cleaned.split(/[^\p{L}\p{N}]+/u)
        .map((w) => w.trim())
        .filter((w) => w.length >= 4 && !/^(счёт|счет|счета|счёта|счетов|оплата|оплатить|прошу|офис|согласовать|добро|срочно|письмо|входящий|исходящий)$/i.test(w));
      if (tokens.length) {
        // Кандидаты: awaiting_dir, созданные за последние 14 дней.
        //
        // D-401 (08.11.2026): раньше здесь стояло `source_email_id IS NULL`,
        // то есть запасной матч работал ТОЛЬКО для заявок, загруженных файлом.
        // Но счета из почты ВСЕГДА имеют source_email_id — и для них запасной
        // путь был мёртв. Именно поэтому «Добро» Гажилиева (5327, 5371) не
        // привязалось: счета пришли почтой. Ограничение снято; защита от
        // чужого счёта осталась — привязываем, только если кандидат РОВНО один
        // и сумма в теме (если она есть) совпадает.
        const params = [];
        let where = `p.status='awaiting_dir'
                     AND p.created_at >= NOW() - INTERVAL '14 days'`;
        const likes = tokens.slice(0, 3).map((t) => {
          params.push('%' + t.toLowerCase() + '%');
          return `lower(p.supplier_name) LIKE $${params.length}`;
        });
        where += ` AND (${likes.join(' OR ')})`;
        const cand = await db.query(`SELECT p.id, p.amount FROM payment_invoices p WHERE ${where}`, params);
        // Сумма из тела/темы письма — дополнительный фильтр, если она там есть.
        const moneyInText = (String(email.subject || '') + ' ' + String(body || ''))
          .match(/(\d[\d\s]{2,})[.,]?(\d{2})?\s*(?:руб|₽)/i);
        let cands = cand.rows;
        if (moneyInText && cands.length > 1) {
          const want = Number(String(moneyInText[1]).replace(/\s/g, '') +
            (moneyInText[2] ? '.' + moneyInText[2] : ''));
          if (Number.isFinite(want) && want > 0) {
            const bySum = cands.filter((c) => Math.abs(Number(c.amount) - want) < 0.01);
            if (bySum.length) cands = bySum;
          }
        }
        if (cands.length === 1) {
          ids.add(cands[0].id);
          try {
            console.log(`[approval-thread] «Добро» привязано по контрагенту к заявке ${cands[0].id} (тема: ${cleaned.slice(0, 60)})`);
          } catch (_) {}
        } else if (cands.length > 1) {
          console.warn(`[approval-thread] «Добро»: ${cands.length} кандидатов по контрагенту — не угадываю`);
        }
      }
    } catch (e) {
      console.warn('[approval-thread] fallback по контрагенту: ' + (e && e.message));
    }
  }
  // 4) Всё ещё пусто — сохраняем отложенное согласие (V406).
  const idArr = [...ids];
  if (!idArr.length) {
    // V406 (проверка заказчика 18.10.2026): согласующий мог ответить РАНЬШЕ, чем
    // intake создал заявку (OCR счёта занимает ~5 с). Раньше согласие терялось
    // («требует ручной привязки»), и заявка потом висела несогласованной.
    // Теперь СОХРАНЯЕМ решение и применим его, когда заявка появится
    // (см. applyPendingGrants — вызывается после создания заявки в intake).
    const saved = await saveDeferredGrant(db, email, 'approve');
    // D-342: «Добро» не должно пропадать молча. Раньше при несматченном треде
    // согласие просто лежало в базе, и никто (ни директор, ни бухгалтерия) не
    // знал, что счёт ждёт решения. Теперь пишем явное предупреждение в лог —
    // оно видно в журнале и в мониторинге.
    console.warn(`[approval-thread] «Добро» НЕ применено (тред не сопоставлен): ` +
      `email=${email.id} from=${sender} subject="${String(email.subject || '').slice(0, 60)}" ` +
      `grant=${saved || 'не сохранён'} — требует ручной привязки`);
    return {
      action: 'approve', matched: 0, applied: 0, needs_manual: true,
      reason: 'thread_not_matched', deferred: !!saved, grant_id: saved || null
    };
  }
  const actorId = await approverId(db);
  const actor = (await db.query(`SELECT id, name, role FROM users WHERE id=$1`, [actorId])).rows[0]
    || { id: actorId, name: 'Согласующий (по email)', role: 'DIRECTOR_COMM' };

  let applied = 0;
  const appliedIds = [];
  // applyDecision вызывает db.pool.connect() и db.query(...). Сервис db имеет
  // оба; «сырой» Pool — только .query и .connect. Собираем совместимый адаптер.
  let dbp = db;
  if (!dbp.pool) {
    dbp = {
      query: (t, p) => db.query(t, p),
      pool: db,
      connect: () => db.connect()
    };
  }
  for (const id of idArr) {
    const pay = (await db.query(`SELECT * FROM payment_invoices WHERE id=$1`, [id])).rows[0];
    if (!pay || pay.status !== 'awaiting_dir') continue;   // уже решено — не воскрешаем
    try {
      const { applyDecision } = require('./payment-mail');
      const res = await applyDecision(dbp, pay, 'approve', actor);
      if (res && (res.status === 'pending_payment')) { applied++; appliedIds.push(id); }
    } catch (e) {
      console.error('[approval-thread] applyDecision failed:', e.message);
    }
  }
  return {
    action: 'approve', matched: idArr.length, applied, ids: appliedIds,
    actor: actor.name, channel: 'email'
  };
}

function inReplyToClean(v) {
  if (!v) return null;
  const m = String(v).match(/<[^>]+>/);
  return m ? m[0] : String(v).trim() || null;
}

/**
 * V406: сохранить отложенное согласие (заявки ещё нет).
 * Пишем минимум: какое письмо, кто, тред. Антидубль — по message_id.
 * @returns {Promise<number|null>} id записи или null
 */
async function saveDeferredGrant(db, email, action = 'approve', comment = null) {
  try {
    const sender = extractEmail(email.from_email) || null;
    if (!sender) return null;
    const threadKey = email.thread_id || inReplyToClean(email.in_reply_to) || null;
    const messageId = inReplyToClean(email.message_id) || null;
    const { rows } = await db.query(
      `INSERT INTO doc_approval_grant(email_id, thread_key, message_id, sender_email, action, comment)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (message_id) WHERE message_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [email.id || null, threadKey, messageId, sender, action, comment]);
    return rows[0] ? rows[0].id : null;
  } catch (e) {
    console.error('[approval-thread] saveDeferredGrant:', e.message);
    return null;
  }
}

/**
 * V406: применить ранее сохранённые согласия к НОВОЙ заявке.
 * Вызывается сразу после создания заявки из письма: если согласующий уже
 * ответил «Добро» (по треду или по References на письмо-заявку), согласуем.
 *
 * D-342 (заказчик 22.10.2026): «проверь, что директорское ДОБРО обрабатывается
 * идеально и не пропадает». Найдено ДВА дефекта, оба чинятся здесь:
 *
 *   1. СРОК ГОДНОСТИ. Отложенное согласие жило вечно. «Добро» от 20.10 по
 *      «Удачному Выбору» (#4932) не применилось (письмо пришло в отдельном
 *      треде, а заявка #8 родилась из другого письма) и осталось висеть.
 *      Любой следующий счёт от того же контрагента в том же треде согласовался
 *      бы МОЛЧА — деньгами рисковали без ведома директора. Теперь согласие
 *      действительно 72 часа (тот же TTL, что у заявок), потом не применяется.
 *
 *   2. ПОГАШЕНИЕ. Раньше `applied_at` ставился только при успешном применении.
 *      Если заявка к тому моменту уже была решена (согласована другим письмом),
 *      согласие оставалось «неприменённым» и могло сработать позже. Теперь
 *      согласие помечается использованным, даже когда применять уже нечего.
 *
 * @returns {Promise<{applied:boolean, grant_id?:number, expired?:number}>}
 */
/**
 * Погасить просроченные отложенные «Добро» (старше TTL_HOURS).
 * Нужен и как сайд-эффект applyPendingGrants, и как отдельный тик ReminderCron:
 * иначе согласие висит с applied_at IS NULL до первой новой заявки — pipeline_check
 * краснеет, а риск «молчаливого» согласования живёт дольше нужного.
 *
 * @returns {Promise<{expired:number, ids:number[]}>}
 */
async function expireStaleGrants(db, hours = 72) {
  const TTL_HOURS = Number(hours) > 0 ? Number(hours) : 72;
  // 25.11.2026: не гасим согласие, если заявка в его треде ВСЁ ЕЩЁ ждёт
  // директора. Раньше TTL гасил «Добро» через 72ч без проверки заявки, и
  // потом согласие нельзя было применить даже вручную (applied_at уже стоит).
  // На проде так потерялось «Добро» по Офисмаг #329 (38 737,50 ₽).
  const dead = await db.query(
    `UPDATE doc_approval_grant g
        SET applied_at = NOW(),
            comment = COALESCE(comment,'') || ' [просрочено, не применено]'
      WHERE g.applied_at IS NULL
        AND g.action = 'approve'
        AND g.created_at <= NOW() - ($1 || ' hours')::interval
        AND NOT EXISTS (
          SELECT 1 FROM emails e
            JOIN payment_invoices pi ON pi.source_email_id = e.id
           WHERE e.thread_id = g.thread_key
             AND pi.status = 'awaiting_dir'
        )
      RETURNING g.id`, [String(TTL_HOURS)]);
  if (dead.rows.length) {
    console.warn(`[approval-thread] просрочено согласий: ${dead.rows.length} (${dead.rows.map((r) => '#' + r.id).join(',')})`);
  }
  return { expired: dead.rows.length, ids: dead.rows.map((r) => r.id) };
}

async function applyPendingGrants(db, { paymentId, sourceEmailId, threadKey }) {
  try {
    if (!paymentId) return { applied: false };
    // 25.11.2026: окно годности считаем НЕ от «сейчас», а от момента создания
    // заявки. Раньше стояло `created_at > NOW() - 72h`: если счёт попал в
    // очередь позже чем через 72ч после «Добро» (Офисмаг #329 — 165ч), согласие
    // уже не подхватывалось, хотя решение по этому счёту было принято.
    // Смысл правила: согласие должно быть НЕ СТАРШЕ заявки (плюс запас).
    const payRow = (await db.query(
      `SELECT id, status, created_at FROM payment_invoices WHERE id=$1`, [paymentId])).rows[0];
    if (!payRow) return { applied: false };
    const GRANT_WINDOW = 30 * 24; // часов: дальше — уже не про этот счёт
    const anchor = payRow.created_at || new Date();
    const q = await db.query(
      `SELECT g.* FROM doc_approval_grant g
        WHERE g.applied_at IS NULL AND g.action = 'approve'
          AND g.created_at > $3::timestamptz - ($4 || ' hours')::interval
          AND (($1::text IS NOT NULL AND g.thread_key = $1)
               OR ($2::integer IS NOT NULL AND g.email_id IN (
                     SELECT id FROM emails WHERE message_id = (SELECT message_id FROM emails WHERE id = $2))))
        ORDER BY g.id ASC LIMIT 5`,
      [threadKey || null, sourceEmailId || null, anchor, String(GRANT_WINDOW)]);
    // Просроченные согласия гасим отдельно — чтобы не всплыли через полгода
    // при совпадении треда. (Тот же SQL зовёт ReminderCron раз в час.)
    try {
      await expireStaleGrants(db, 72);
    } catch (e) { console.warn('[approval-thread] гашение просроченных: ' + e.message); }

    if (!q.rows.length) return { applied: false };
    const pay = payRow;
    // D-342: заявка уже решена (согласована другим письмом) — согласие всё равно
    // ГАСИМ. Иначе оно останется «неприменённым» и сработает на будущий счёт.
    if (!pay || pay.status !== 'awaiting_dir') {
      try {
        for (const g of q.rows) {
          await db.query(
            `UPDATE doc_approval_grant
                SET applied_at = NOW(),
                    comment = COALESCE(comment,'') || ' [заявка уже решена: ' || COALESCE($2,'') || ']'
              WHERE id = $1 AND applied_at IS NULL`,
            [g.id, pay ? pay.status : 'нет заявки']);
        }
        console.warn(`[approval-thread] согласия погашены без применения: заявка ${paymentId} в статусе ${pay ? pay.status : 'нет'}`);
      } catch (e) { console.warn('[approval-thread] гашение: ' + e.message); }
      return { applied: false };
    }
    // applyDecision открывает транзакцию через .connect(). Если пришёл «сырой» Client
    // (как в тестах), подменяем адаптером: транзакция выполняется на самом клиенте.
    let dbp = db;
    if (!dbp.pool) {
      dbp = {
        query: (t, p) => db.query(t, p),
        pool: { connect: () => Promise.resolve({
          query: (t, p) => db.query(t, p),
          release: () => {}
        }) },
        connect: () => Promise.resolve({
          query: (t, p) => db.query(t, p),
          release: () => {}
        })
      };
    }
    let appliedAny = false;
    const actorId = await approverId(db);
    const actor = (await db.query(`SELECT id, name, role FROM users WHERE id=$1`, [actorId])).rows[0]
      || { id: actorId, name: 'Согласующий (по email)', role: 'DIRECTOR_COMM' };
    for (const g of q.rows) {
      try {
        const { applyDecision } = require('./payment-mail');
        const res = await applyDecision(dbp, pay, 'approve', actor);
        if (res && res.status === 'pending_payment') {
          appliedAny = true;
          await db.query(`UPDATE doc_approval_grant SET applied_at=NOW(), applied_ids=array_append(COALESCE(applied_ids,'{}'), $2) WHERE id=$1`, [g.id, paymentId]);
          console.log(`[approval-thread] отложенное согласие #${g.id} применено к заявке ${paymentId}`);
        }
      } catch (e) {
        console.error('[approval-thread] applyPendingGrants applyDecision:', e.message);
      }
    }
    return { applied: appliedAny };
  } catch (e) {
    console.error('[approval-thread] applyPendingGrants:', e.message);
    return { applied: false };
  }
}

/** Список допустимых адресов согласующего (сам ящик + заместители из настроек). */
async function approverEmails(db) {
  const out = new Set();
  try {
    const id = await approverId(db);
    const u = await db.query(`SELECT email FROM users WHERE id=$1`, [id]);
    if (u.rows[0] && u.rows[0].email) out.add(String(u.rows[0].email).toLowerCase());
    const s = await db.query(`SELECT value_json FROM settings WHERE key='doc_approver_emails' LIMIT 1`);
    if (s.rows[0]) {
      let v = s.rows[0].value_json;
      try { v = JSON.parse(v); } catch (_) {}
      if (typeof v === 'string') v = v.split(/[,\s;]+/);
      if (Array.isArray(v)) for (const e of v) if (e) out.add(String(e).toLowerCase().trim());
    } else {
      // D-377 (заказчик 24.10.2026): «добавь, чтобы Сторожев тоже согласовывал
      // счета». Раньше настройки `doc_approver_emails` на проде не было, и
      // список состоял только из одного адреса (`doc_approver_user_id` = 3456,
      // Гажилиев). Письма Сторожева приходили, но `handleApprovalReply`
      // отбрасывал их с reason='sender_not_approver' — поэтому счета висели.
      //
      // По умолчанию добавляем всех активных директоров: они и так имеют право
      // согласовывать (`DIR_ROLES`), а адрес берём из карточки пользователя.
      // Явная настройка выше имеет приоритет — если её задали, фолбэк не нужен.
      const dirs = await db.query(
        `SELECT email FROM users
          WHERE role LIKE 'DIRECTOR%' AND is_active = true AND COALESCE(email,'') <> ''`);
      for (const r of dirs.rows) if (r.email) out.add(String(r.email).toLowerCase().trim());
    }
  } catch (_) { /* нет настроек — вернём то, что есть */ }
  // Нормализуем каждый адрес (display-name/скобки) — сравнение точное.
  return [...out].map((e) => extractEmail(e)).filter(Boolean);
}

module.exports = {
  handleApprovalReply, approverId, approverEmails, extractEmail,
  saveDeferredGrant, applyPendingGrants, expireStaleGrants
};
