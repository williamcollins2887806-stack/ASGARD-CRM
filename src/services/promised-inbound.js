'use strict';
/**
 * Контроль обещаний «пришлю на почту».
 *
 * ИНЦИДЕНТ (22.11.2026). Звонок #3335: клиент «Нижегородский автокомпонент»
 * сказал, что пришлёт ТЗ на почту. Разговор закончился, все разошлись.
 * Через сутки выяснилось: письмо не пришло, и никто этого не заметил —
 * проверять было некому, потому что в CRM не осталось следа «ждём письмо».
 *
 * ЧТО ДЕЛАЕМ.
 *   1. Разбор звонка замечает обещание и создаёт запись со сроком +24 ч.
 *   2. Планировщик через срок проверяет: появилось ли письмо/заявка от клиента.
 *   3. Не появилось — уведомление тому, кто говорил с клиентом: «тогда-то был
 *      звонок, обещали прислать, ничего не пришло, перезвоните: номер».
 *
 * ПОЧЕМУ НЕ ПРОСТО CRON НА ВСЕ ЗВОНКИ. Обещание — это конкретное событие
 * с конкретным клиентом. Без записи «что именно ждём» проверка невозможна:
 * не с чем сверять, пришло письмо или нет.
 */

/** По умолчанию ждём сутки. Настраивается через settings. */
const DEFAULT_HOURS = 24;

/**
 * Через сколько часов напоминать повторно.
 *
 * Решение заказчика (22.11.2026): первое напоминание через 24 часа, второе —
 * через 72 часа после первого. Раньше стояло 48; 72 даёт человеку время
 * реально дозвониться и получить документы, а не дважды за две суток.
 */
const REPEAT_HOURS = 72;

/** Максимум напоминаний на одно обещание. */
const MAX_REMINDERS = 2;

/**
 * Кому слать напоминание.
 *
 * Решение заказчика (22.11.2026): владелец обещания + РП заявки, если заявка
 * уже забрана из маркетплейса. Смысл: говорит с клиентом один, а ведёт заявку
 * может другой — он тоже должен знать, что клиент не прислал.
 *
 * @returns {Promise<Array<{id:number, name:string, email:string|null}>>}
 */
async function resolveRecipients(db, promise) {
  const out = [];
  const seen = new Set();

  const add = (row) => {
    if (!row || !row.id || seen.has(row.id)) return;
    seen.add(row.id);
    out.push(row);
  };

  // 1. Владелец обещания — тот, кто говорил с клиентом.
  if (promise.owner_user_id) {
    try {
      const { rows } = await db.query(
        'SELECT id, name, email FROM users WHERE id = $1 AND is_active IS NOT FALSE',
        [promise.owner_user_id]
      );
      add(rows[0]);
    } catch (_) { /* продолжаем */ }
  }

  // 2. РП заявки, если она уже забрана из маркетплейса.
  if (promise.pre_tender_id) {
    try {
      const { rows } = await db.query(
        `SELECT u.id, u.name, u.email
           FROM pre_tender_requests pt
           JOIN users u ON u.id = pt.assigned_to
          WHERE pt.id = $1
            AND pt.assigned_to IS NOT NULL
            AND u.role IN ('PM', 'HEAD_PM')`,
        [promise.pre_tender_id]
      );
      add(rows[0]);
    } catch (_) { /* продолжаем */ }
  }

  return out;
}

/** Тема письма. Короткая, чтобы её было видно в списке на телефоне. */
function buildEmailSubject(promise) {
  const who = promise.company || promise.contact_name || 'клиент';
  return `Не прислали: ${who} — обещали ${expectWord(promise.expect_kind)}`;
}

/**
 * Тема по строке из БД.
 *
 * ВАЖНО (22.11.2026): promised_inbound хранит компанию и контакт в своих
 * колонках, а buildEmailSubject ждёт объект. Раньше письмо уходило с темой
 * «Не прислали: клиент» — без названия, и в списке писем нельзя было понять,
 * о ком речь.
 */
function subjectForRow(row, extras = {}) {
  const who = (extras.company || row.company || row.contact_name
    || row.contact_phone || row.client_number || 'клиент');
  return buildEmailSubject({
    company: who,
    contact_name: row.contact_name || null,
    expect_kind: row.expect_kind || 'docs',
  });
}

function expectWord(kind) {
  return {
    docs: 'документы',
    request: 'запрос',
    email: 'письмо',
    other: 'материалы',
  }[kind] || 'материалы';
}

/**
 * Отправить напоминание на почту.
 * Возвращает {sent:[адреса], failed:[...], skipped:причина|null}
 */
async function sendRemindEmail(db, promise, opts = {}) {
  const log = opts.log || console;
  const recipients = await resolveRecipients(db, promise);

  if (!recipients.length) {
    return { sent: [], failed: [], skipped: 'некому слать: у владельца и РП нет почты' };
  }

  const withEmail = recipients.filter((r) => r.email && String(r.email).includes('@'));
  if (!withEmail.length) {
    return { sent: [], failed: [], skipped: 'у получателей не заполнена почта в профиле' };
  }

  let crmMailer;
  try {
    crmMailer = require('./crm-mailer');
  } catch (e) {
    return { sent: [], failed: [], skipped: 'crm-mailer недоступен: ' + e.message };
  }
  // Название компании: сначала из обещания, потом из заявки/звонка —
  // иначе тема «Не прислали: клиент» ничего не говорит в списке писем.
  let company = promise.company || null;
  if (!company && promise.pre_tender_id) {
    try {
      const { rows } = await db.query(
        'SELECT customer_name FROM pre_tender_requests WHERE id = $1',
        [promise.pre_tender_id]
      );
      company = rows[0] && rows[0].customer_name;
      if (company && /^из звонка$/i.test(String(company).trim())) company = null;
    } catch (_) { /* не критично */ }
  }
  if (!company && promise.call_id) {
    try {
      const { rows } = await db.query(
        `SELECT COALESCE(ai_lead_data->'company'->>'name', ai_lead_data->>'company_name') AS c
           FROM call_history WHERE id = $1`,
        [promise.call_id]
      );
      company = rows[0] && rows[0].c;
    } catch (_) { /* не критично */ }
  }

  // ПИСЬМО ПИШЕТ ИИ по расшифровке звонка и связанным разговорам (22.11.2026).
  // Шаблон «был звонок от X, обещали документы» заставлял получателя лезть в
  // карточку вспоминать суть. ИИ пишет: о чём говорили, что ждали, что не
  // пришло, что делать. При сбое — фолбэк на шаблон.
  let letter = null;
  try {
    const aiProvider = opts.aiProvider || require('./ai-provider');
    const letterSvc = require('./promise-letter');
    letter = await letterSvc.composeLetter({ db, aiProvider, promise, log });
  } catch (e) {
    log.warn('[PromisedInbound] письмо не сгенерировано: ' + e.message);
  }
  if (!letter) {
    const promptMod = require('../prompts/promise-remind-prompt');
    letter = promptMod.buildFallbackLetter(promise, { company });
  }

  // ИИ сказал «это не клиент» — не отправляем. Третий барьер после
  // проверки номера и сверки имён.
  if (letter && letter.skip === true) {
    log.warn(`[PromisedInbound] #${promise.id} письмо отменено ИИ: ${letter.skipReason}`);
    try {
      await db.query(
        `UPDATE promised_inbound
            SET status = 'cancelled', resolved_by = 'ai_skip',
                resolved_ref = $2, resolved_at = NOW(), updated_at = NOW()
          WHERE id = $1`,
        [promise.id, String(letter.skipReason || '').slice(0, 500)]
      );
    } catch (_) { /* не критично */ }
    return { sent: [], failed: [], skipped: 'ИИ отказался: ' + letter.skipReason };
  }

  const subject = letter.subject || subjectForRow(promise, { company: company || promise.contact_phone || null });
  const body = [
    letter.body,
    '',
    '—',
    'Автоматическое напоминание CRM «Асгард-Сервис».',
    'Если обещание уже выполнено — закройте его в карточке звонка.',
  ].join('\n');

  // ПРОВЕРКА ПЕРЕД ОТПРАВКОЙ (22.11.2026). Заказчик: «научи ИИ перед тем
  // как отправлять текст, не отправлять текст расшифровки без проверки на
  // логичность и не писать заведомо фигню».
  //
  // Инцидент #3337: STT превратил «Хосе» в «Хас», «Асгард» в «Оазгард», и
  // Хосе получил письмо о самом себе. Теперь перед каждой отправкой
  // проверяем: номер наш? компания похожа на нашу? имя похоже на
  // сотрудника? Письмо о звонке уходит тому, о ком оно?
  //
  // БЛОКИРОВКА ПО УМОЛЧАНИЮ: при любом сомнении письмо не уходит, а в лог
  // пишется причина. Лучше не отправить и разобраться вручную, чем
  // отправить чушь человеку о нём самом.
  let callRow = null;
  if (promise.call_id) {
    try {
      const c = await db.query(
        'SELECT id, client_number, to_number, transcript, ai_lead_data FROM call_history WHERE id = $1',
        [promise.call_id]
      );
      callRow = c.rows[0] || null;
    } catch (_) { /* без звонка проверка частичная */ }
  }

  try {
    const validator = require('./send-validator');
    const check = await validator.validateBeforeSend({
      db,
      promise,
      call: callRow,
      recipients: withEmail,
      subject,
      body,
    });
    if (check.blocked) {
      const why = check.reasons.join('; ');
      log.warn(`[PromisedInbound] #${promise.id} ПИСЬМО ЗАБЛОКИРОВАНО: ${why}`);
      // Помечаем обещание как подозрительное, чтобы оно не висело вечно
      // и было видно в отчёте.
      try {
        await db.query(
          `UPDATE promised_inbound
              SET status = 'cancelled',
                  resolved_by = 'validation',
                  resolved_ref = $2,
                  resolved_at = NOW(),
                  updated_at = NOW()
            WHERE id = $1`,
          [promise.id, why.slice(0, 500)]
        );
      } catch (_) { /* не критично */ }
      return { sent: [], failed: [], skipped: 'заблокировано проверкой: ' + why, validation: check };
    }
  } catch (e) {
    // Ошибка самой проверки — тоже не отправляем: неизвестно, что там.
    log.warn(`[PromisedInbound] #${promise.id} проверка упала: ${e.message} — письмо не отправляю`);
    return { sent: [], failed: [], skipped: 'проверка недоступна: ' + e.message };
  }

  const sent = [];
  const failed = [];

  for (const r of withEmail) {
    try {
      // Отправляем ОТ имени получателя: так письмо не выглядит рассылкой и
      // попадает в его ящик «Отправленные». userId обязателен для транспорта.
      await crmMailer.sendCrmEmail(db, r.id, {
        to: r.email,
        subject: subject,
        text: body,
        skipBcc: false,
      });
      sent.push(r.email);
      log.log(`[PromisedInbound] письмо → ${r.email} (${r.name})`);
    } catch (e) {
      failed.push({ email: r.email, error: e.message });
      log.warn(`[PromisedInbound] письмо не ушло на ${r.email}: ${e.message}`);
    }
  }

  return { sent, failed, skipped: null };
}


/**
 * Создать обещание по звонку.
 *
 * @param {object} db
 * @param {object} opts
 * @param {number} opts.callId
 * @param {number|null} opts.preTenderId
 * @param {string|null} opts.contactName
 * @param {string|null} opts.contactPhone
 * @param {string|null} opts.contactEmail
 * @param {string|null} opts.company
 * @param {string} opts.expectKind — docs|request|email|other
 * @param {string|null} opts.note
 * @param {number|null} opts.ownerUserId — кто говорил с клиентом
 * @param {number} [opts.hours]
 */
async function createPromise(db, opts) {
  if (!opts || !opts.callId) return null;

  // ВНУТРЕННИЙ ЗВОНОК — НЕ ОБЕЩАНИЕ (22.11.2026). Инцидент #3337: свой
  // сотрудник «обещал прислать документы» сам себе. Второй барьер к тому,
  // что стоит в call-pipeline: если номер звонка — наш (users/employees/
  // карточка компании), обещание не создаём. Барьер нужен потому, что
  // createPromise зовут и напрямую, и из backfill-скриптов.
  try {
    const { isOwnNumber } = require('./call-client-link');
    const contactPhone = opts.contactPhone || null;
    if (contactPhone && await isOwnNumber(db, contactPhone)) {
      console.log(`[PromisedInbound] #${opts.callId}: внутренний номер ${contactPhone} — обещание не создаю`);
      return null;
    }
  } catch (_) { /* проверка не должна ломать создание */ }

  const hours = Number(opts.hours) > 0 ? Number(opts.hours) : await getHours(db);
  const kind = ['docs', 'request', 'email', 'other'].includes(opts.expectKind)
    ? opts.expectKind
    : 'docs';

  // Срок первого напоминания. Решение заказчика: через 24 часа, но только
  // в рабочее время — иначе письмо придёт в субботу в 3 утра и утонет.
  // Для исторических записей (заполняем задним числом) срок может быть в
  // прошлом — тогда workingOnly=false, чтобы оно ушло на ближайшем прогоне.
  let dueAt;
  try {
    const wh = require('./working-hours');
    const raw = new Date(Date.now() + hours * 3600 * 1000);
    // Если срок уже прошёл (backfill) — не сдвигаем в будущее.
    dueAt = raw.getTime() <= Date.now()
      ? raw
      : wh.computeDueAt({ hours, from: new Date(), workingOnly: true });
  } catch (_) {
    dueAt = new Date(Date.now() + hours * 3600 * 1000);
  }

  try {
    const { rows } = await db.query(
      `INSERT INTO promised_inbound
         (call_id, pre_tender_id, contact_name, contact_phone, contact_email, company,
          expect_kind, expectation_note, owner_user_id, promised_at, due_at, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), $10, 'waiting')
       ON CONFLICT (call_id) DO NOTHING
       RETURNING *`,
      [
        opts.callId,
        opts.preTenderId || null,
        opts.contactName || null,
        opts.contactPhone || null,
        opts.contactEmail || null,
        opts.company || null,
        kind,
        opts.note || null,
        opts.ownerUserId || null,
        dueAt,
      ]
    );
    return rows[0] || null;
  } catch (e) {
    // Не ломаем разбор звонка из-за контроля: это надстройка, а не суть.
    console.warn('[PromisedInbound] не создал обещание:', e.message);
    return null;
  }
}

async function getHours(db) {
  try {
    const { rows } = await db.query(
      "SELECT value_json FROM settings WHERE key = 'promised_inbound_hours'"
    );
    const v = rows.length ? parseInt(String(rows[0].value_json).replace(/"/g, ''), 10) : NaN;
    return Number.isFinite(v) && v > 0 ? v : DEFAULT_HOURS;
  } catch (_) {
    return DEFAULT_HOURS;
  }
}

/**
 * Проверить, пришло ли то, что ждали.
 *
 * ВАЖНО (22.11.2026): первая версия давала ЛОЖНЫЕ СРАБАТЫВАНИЯ. Условие
 * «создана заявка по телефону ИЛИ по названию после обещания» находило
 * САМУ ЖЕ заявку из этого звонка — она создаётся через минуту после разговора.
 * В итоге #3209, #3238, #3335 считались «пришло», хотя документов не было.
 *
 * Правильная логика: заявка из ЭТОГО ЖЕ звонка не считается подтверждением.
 * Признак получения — письмо от клиента, ЛИБО заявка, созданная из ПИСЬМА
 * (source_type='email'), ЛИБО вложение в существующей заявке.
 *
 * @returns {{arrived:boolean, by:string|null, ref:string|null, why:string}}
 */
async function checkArrived(db, promise) {
  const since = promise.promised_at || promise.created_at;

  // 1. Письмо от клиента — самый надёжный признак.
  if (promise.contact_email) {
    try {
      // Колонка называется email_date (см. V001, таблица emails).
      const { rows } = await db.query(
        `SELECT id, subject FROM emails
          WHERE LOWER(from_email) = LOWER($1)
            AND COALESCE(email_date, created_at) >= $2
          ORDER BY COALESCE(email_date, created_at) ASC
          LIMIT 1`,
        [promise.contact_email, since]
      );
      if (rows.length) {
        return { arrived: true, by: 'email', ref: String(rows[0].id), why: 'письмо от клиента' };
      }
    } catch (_) { /* нет таблицы/колонки — идём дальше */ }
  }

  // 2. Заявка, созданная ИЗ ПИСЬМА после обещания.
  //    Заявка из этого же звонка (source_type='phone') НЕ считается:
  //    она появляется автоматически через минуту и ничего не доказывает.
  {
    const params = [since];
    const cond = [];
    if (promise.contact_phone) {
      params.push(String(promise.contact_phone).replace(/\D/g, '').slice(-10));
      cond.push(`RIGHT(REGEXP_REPLACE(COALESCE(pt.contact_phone, ''), '\\D', '', 'g'), 10) = $${params.length}`);
    }
    if (promise.company) {
      params.push(String(promise.company).trim().toLowerCase());
      cond.push(`LOWER(COALESCE(pt.customer_name, '')) LIKE '%' || $${params.length} || '%'`);
    }
    if (cond.length) {
      try {
        const { rows } = await db.query(
          `SELECT pt.id, pt.source_type, pt.email_id
             FROM pre_tender_requests pt
            WHERE pt.created_at >= $1
              AND COALESCE(pt.source_type, '') = 'email'
              AND (${cond.join(' OR ')})
            ORDER BY pt.created_at ASC
            LIMIT 1`,
          params
        );
        if (rows.length) {
          return {
            arrived: true, by: 'pre_tender_from_email', ref: String(rows[0].id),
            why: 'заявка создана из письма',
          };
        }
      } catch (_) { /* пропускаем */ }
    }
  }

  // 3. Вложение в заявке, привязанной к обещанию, появилось после обещания.
  //    Клиент мог прислать ТЗ в ответ на наше письмо — оно ляжет вложениями.
  if (promise.pre_tender_id) {
    try {
      const { rows } = await db.query(
        `SELECT ea.id, ea.filename
           FROM pre_tender_requests pt
           JOIN emails e ON e.id = pt.email_id
           JOIN email_attachments ea ON ea.email_id = e.id
          WHERE pt.id = $1
            AND COALESCE(e.email_date, e.created_at) >= $2
          ORDER BY ea.id DESC
          LIMIT 1`,
        [promise.pre_tender_id, since]
      );
      if (rows.length) {
        return {
          arrived: true, by: 'attachment', ref: String(rows[0].id),
          why: 'вложение «' + (rows[0].filename || 'файл') + '» в заявке',
        };
      }
    } catch (_) { /* нет колонок — пропускаем */ }
  }

  return { arrived: false, by: null, ref: null, why: 'нет письма и вложений после обещания' };
}

/**
 * Прогон: найти просроченные обещания, проверить, напомнить.
 *
 * @param {object} db
 * @param {object} opts
 * @param {function} opts.notify — (userId, {title,message,link,type}) => Promise
 * @param {object} [opts.log]
 * @returns {{checked:number, arrived:number, reminded:number}}
 */
async function runCheck(db, opts) {
  const notify = (opts && opts.notify) || (async () => {});
  const log = (opts && opts.log) || console;
  const stats = { checked: 0, arrived: 0, reminded: 0, emailed: 0 };

  let rows = [];
  try {
    const r = await db.query(
      `SELECT p.*, u.name AS owner_name, ch.client_number, ch.ai_summary
         FROM promised_inbound p
         LEFT JOIN users u ON u.id = p.owner_user_id
         LEFT JOIN call_history ch ON ch.id = p.call_id
        WHERE p.status = 'waiting'
          AND p.due_at <= NOW()
        ORDER BY p.due_at ASC
        LIMIT 100`
    );
    rows = r.rows;
  } catch (e) {
    log.warn('[PromisedInbound] запрос просроченных:', e.message);
    return stats;
  }

  for (const p of rows) {
    stats.checked++;
    try {
      const res = await checkArrived(db, p);
      if (res.arrived) {
        await db.query(
          `UPDATE promised_inbound
              SET status = 'arrived', checked_at = NOW(),
                  resolved_by = $2, resolved_ref = $3, resolved_at = NOW(),
                  updated_at = NOW()
            WHERE id = $1`,
          [p.id, res.by, res.ref]
        );
        stats.arrived++;
        log.log(`[PromisedInbound] #${p.id}: пришло (${res.by} ${res.ref})`);
        continue;
      }

      // Не пришло — напоминаем владельцу и РП заявки.
      if (!p.owner_user_id && !p.pre_tender_id) {
        // Некому напоминать: закрываем, чтобы не висело вечно.
        await db.query(
          `UPDATE promised_inbound SET status = 'closed', checked_at = NOW(),
                  resolved_by = 'expired', resolved_at = NOW(), updated_at = NOW()
            WHERE id = $1`,
          [p.id]
        );
        continue;
      }

      // 1. Уведомление внутри CRM (колокольчик + push).
      if (p.owner_user_id) {
        await notify(p.owner_user_id, buildRemindMessage(p));
        stats.reminded++;
      }

      // 2. Письмо на почту — владельцу и РП заявки (решение заказчика).
      //    Заказчик просил именно «уведомление на почту СРМ»: внутри CRM без
      //    письма человек мог не увидеть напоминание вовсе.
      let mailRes = { sent: [], failed: [], skipped: null };
      try {
        mailRes = await sendRemindEmail(db, p, { log });
        stats.emailed += mailRes.sent.length;
      } catch (e) {
        log.warn(`[PromisedInbound] #${p.id} почта: ${e.message}`);
      }

      const nextCount = (p.remind_count || 0) + 1;
      const done = nextCount >= MAX_REMINDERS;
      // Второе напоминание — через 72 часа, и только в рабочее время.
      // Напоминание в субботу в 3 утра утонет до понедельника.
      const wh = require('./working-hours');
      const nextDue = done
        ? null
        : wh.computeDueAt({ hours: REPEAT_HOURS, from: new Date(), workingOnly: true });

      await db.query(
        `UPDATE promised_inbound
            SET remind_count = $2,
                last_reminded_at = NOW(),
                checked_at = NOW(),
                status = $3,
                due_at = CASE WHEN $4::boolean THEN due_at ELSE $5::timestamptz END,
                updated_at = NOW()
          WHERE id = $1`,
        [p.id, nextCount, done ? 'reminded' : 'waiting', done, nextDue]
      );
      log.log(
        `[PromisedInbound] #${p.id}: напоминание ${nextCount}/${MAX_REMINDERS}` +
        (mailRes.sent.length ? `, писем ${mailRes.sent.length}` : '') +
        (mailRes.skipped ? ` (почта: ${mailRes.skipped})` : '') +
        (nextDue ? `, следующее ${nextDue.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })}` : '')
      );
    } catch (e) {
      log.warn(`[PromisedInbound] #${p.id}:`, e.message);
    }
  }

  return stats;
}

/**
 * Текст напоминания. Пишем по-человечески и конкретно: что за звонок,
 * что обещали, чего не хватает, куда перезвонить.
 *
 * Про название: строка из БД может не иметь company (старые записи, звонки
 * без распознанного контрагента). Подставляем подпись «клиент», но в письме
 * лучше показать номер — по нему человек поймёт, о ком речь.
 */
function buildRemindMessage(p) {
  const when = p.promised_at ? new Date(p.promised_at) : new Date(p.created_at || Date.now());
  const dateStr = when.toLocaleString('ru-RU', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
  const phone = p.contact_phone || (p.client_number ? String(p.client_number) : '');
  // Кого называем: компания -> контакт -> номер -> «клиент»
  const who = p.company || p.contact_name || phone || 'клиент';
  const what = {
    docs: 'документы (ТЗ, ведомость)',
    request: 'запрос на участие',
    email: 'письмо',
    other: 'материалы',
  }[p.expect_kind] || 'материалы';

  const lines = [
    `${dateStr} был звонок от «${who}». Обещали направить ${what} на почту.`,
    'За прошедшие сутки на почту CRM ничего не пришло и заявка не создана.',
  ];
  // Номер добавляем, только если он не попал в название.
  if (phone && phone !== String(who)) lines.push(`Перезвоните: ${phone}`);
  if (p.expectation_note) lines.push(`Из разговора: ${p.expectation_note}`);

  return {
    title: 'Обещали прислать, но не прислали',
    message: lines.join('\n'),
    type: 'telephony',
    link: p.call_id ? `#/telephony?call=${p.call_id}` : '#/telephony',
  };
}

/** Вручную закрыть обещание (клиент прислал мимо почты, договорились иначе). */
async function closePromise(db, id, { by = 'manual', ref = null } = {}) {
  await db.query(
    `UPDATE promised_inbound
        SET status = 'closed', resolved_by = $2, resolved_ref = $3,
            resolved_at = NOW(), updated_at = NOW()
      WHERE id = $1`,
    [id, by, ref]
  );
}

/** Обещания по звонку — для карточки. */
async function forCall(db, callId) {
  const { rows } = await db.query(
    'SELECT * FROM promised_inbound WHERE call_id = $1 ORDER BY id DESC LIMIT 1',
    [callId]
  );
  return rows[0] || null;
}

module.exports = {
  DEFAULT_HOURS,
  REPEAT_HOURS,
  MAX_REMINDERS,
  createPromise,
  getHours,
  checkArrived,
  runCheck,
  buildRemindMessage,
  buildEmailSubject,
  subjectForRow,
  resolveRecipients,
  sendRemindEmail,
  closePromise,
  forCall,
};
