'use strict';

/**
 * payment-due-reminder-cron.js — персональные напоминания ИНИЦИАТОРУ счёта
 * о сроке оплаты (D-575, 16.12.2026, заказчик).
 * ═══════════════════════════════════════════════════════════════════════════
 * Постановка заказчика:
 *   «Баринов Витя отправил счёт на согласование с датой оплаты 17.12, а
 *    сегодня 16.12. Директор не согласовал. Срок — уже 17.12. В рабочие дни в
 *    рабочее время с 9 до 18 Вите приходит на почту сообщение: "счёт не
 *    согласован, срок оплаты такой-то, напомните о счёте". Если счетов много —
 *    в отбивке много счетов.
 *    Директор согласовал, но бухгалтерия не оплатила в срок — повторная
 *    отбивка, если срок прошёл.
 *    Срок считается так: просрочка наступает за час до конца рабочего дня дня
 *    оплаты, то есть 17:00 счёт не оплачен — значит он просрочен.
 *    Если срок оплаты не известен или его нет — крона нет. Если срок оплаты
 *    сегодня — крон есть.»
 *
 * ПОЧЕМУ ОТДЕЛЬНЫЙ КРОН. `overdue-invoices-cron.js` (D-560) шлёт дайджест
 * БУХГАЛТЕРИИ И ДИРЕКТОРУ о просроченных к оплате. Этот крон — про другое:
 * получатель — ИНИЦИАТОР счёта, включается ЛИЧНО (галочка на странице
 * «Согласование счетов» / «Оплаты»), покрывает и ещё НЕ согласованный счёт
 * (`awaiting_dir`), и согласованный, но не оплаченный (`pending_payment`).
 * Два крона не пересекаются по получателю и по смыслу письма.
 *
 * ПРАВИЛА, ЧТОБЫ НЕ СПАМИТЬ:
 *   1. Только будни и только рабочее окно (проверка по `work_calendar`, не
 *      по календарю браузера).
 *   2. По каждому счёту — не больше одной отбивки в день: уникальный ключ
 *      `(invoice_id, user_id, kind, due_date)` в `doc_reminder_log`
 *      (миграция V566 добавила туда `invoice_id`).
 *   3. Порог — 17:00 МСК дня оплаты (`business-days.dueDeadlineAt`); если
 *      `due_date` попала на выходной, дедлайн сдвигается на 17:00 следующего
 *      рабочего дня.
 *   4. Срок неизвестен (`due_date` пуст) — молчим.
 *   5. Возвращённые/оплаченные/архивные счета — не трогаем (тот же фильтр,
 *      что в `overdue-invoices-cron`, иначе получались бы письма по возвратам).
 *   6. Много счетов у одного человека — ОДНО письмо со списком.
 *
 * Сроки отправки: каждые 10 минут с 9:00 до 18:00 МСК по будням
 * (cron-выражение в `start`). Дедуп делает повтор безопасным.
 */

const cron = require('node-cron');
const bdays = require('../lib/business-days');

const TZ = 'Europe/Moscow';
const LINK = '/#/approval-payment';
const WORK_START_HOUR = 9;
const WORK_END_HOUR = 18;
let _job = null;

/** Поля-«нельзя слать»: статусы, при которых счёт не ждёт оплаты. */
const NOT_PAYABLE_STATUS = ['paid', 'rejected', 'rework', 'draft', 'awaiting_invoice',
  'archived', 'expired'];
/** payment_status, при которых платить нечего (возврат/уже провели деньги). */
const NOT_PAYABLE_PAY_STATUS = ['rework', 'question', 'paid', 'cash_issued',
  'cash_received', 'expense_reported'];

function todayMsk(now = new Date()) {
  return bdays.todayMsk(now);
}

function ru(ymd) {
  const s = String(ymd || '').slice(0, 10);
  return s ? s.split('-').reverse().join('.') : '';
}

function money(v) {
  return Number(v || 0).toLocaleString('ru-RU', { maximumFractionDigits: 0 }) + ' ₽';
}

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

/**
 * Кандидаты для напоминания: счета со сроком, который уже наступил по
 * правилу 17:00, но ещё не доведены до оплаты.
 *
 * SQL выбирает только строки, которые в принципе могут попасть в письмо:
 * срок задан (COALESCE(pi.due_date, d.payment_due_at) — как в my-invoices),
 * дата не позже сегодняшней, есть инициатор и у него почта. Точный порог
 * 17:00 и рабочий день считаем в JS — единый источник `dueDeadlineAt`.
 *
 * `kind`:
 *   - `payment_dir_pending` — директор ещё не согласовал (`awaiting_dir`);
 *   - `payment_unpaid`      — согласовано, но бухгалтерия не оплатила
 *                             (`pending_payment`).
 *
 * @returns {Promise<Array<object>>}
 */
async function findDue(db, now = new Date()) {
  const today = todayMsk(now);
  const year = Number(today.slice(0, 4));
  const cal = await bdays.loadWorkCalendar(db, year);
  // Возле Нового года срок может быть в следующем году — догружаем календарь.
  if (Number(today.slice(5, 7)) === 12) {
    await bdays.loadWorkCalendar(db, year + 1).catch(() => null);
  }

  const { rows } = await db.query(
    `SELECT pi.id, pi.supplier_name, pi.amount, pi.invoice_number,
            pi.status, pi.payment_status,
            COALESCE(pi.due_date, d.payment_due_at) AS due_date,
            /* D-576 (16.12.2026): у счёта, ждущего директора, «согласовать до»
               важнее срока оплаты. Для согласованного (pending_payment) дедлайн
               согласования уже неактуален — там срок оплаты. */
            pi.approval_deadline,
            CASE WHEN pi.status = 'awaiting_dir'
                 THEN COALESCE(pi.approval_deadline, pi.due_date, d.payment_due_at)
                 ELSE COALESCE(pi.due_date, d.payment_due_at) END AS eff_date,
            pi.created_by AS initiator_id,
            u.name AS initiator_name, u.email AS initiator_email,
            /* D-577: счёт с графиком частей. Напоминание должно считаться по
               сроку НЕОПЛАЧЕННОЙ части, а не по сроку всего счёта: иначе
               после оплаты первой половины крон молчал бы об остатке. */
            pi.payment_schedule, pi.payment_kind
       FROM payment_invoices pi
       LEFT JOIN doc_registry d ON d.id = pi.doc_registry_id
       LEFT JOIN users u ON u.id = pi.created_by
      WHERE pi.status IN ('awaiting_dir', 'pending_payment')
        /* V573: на паузе напоминание не шлём — инициатор сам остановил очередь. */
        AND COALESCE(pi.pause_reason, '') = ''
        AND (CASE WHEN pi.status = 'awaiting_dir'
                  THEN COALESCE(pi.approval_deadline, pi.due_date, d.payment_due_at)
                  ELSE COALESCE(pi.due_date, d.payment_due_at) END) IS NOT NULL
        AND (CASE WHEN pi.status = 'awaiting_dir'
                  THEN COALESCE(pi.approval_deadline, pi.due_date, d.payment_due_at)
                  ELSE COALESCE(pi.due_date, d.payment_due_at) END) <= $1::date
        AND pi.created_by IS NOT NULL
        AND u.email IS NOT NULL AND u.email <> ''
        AND COALESCE(pi.payment_status, '') NOT IN ('rework','question','paid',
              'cash_issued','cash_received','expense_reported')
        AND COALESCE(pi.status, '') <> 'paid'
        AND pi.pp_number IS NULL AND pi.pp_date IS NULL
        AND pi.payment_doc_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM doc_reminder_log r
           WHERE r.invoice_id = pi.id
             AND r.due_date = (CASE WHEN pi.status = 'awaiting_dir'
                                    THEN COALESCE(pi.approval_deadline, pi.due_date, d.payment_due_at)
                                    ELSE COALESCE(pi.due_date, d.payment_due_at) END)
             AND r.kind IN ('payment_dir_pending', 'payment_unpaid')
        )
      ORDER BY eff_date ASC, pi.id ASC
      LIMIT 500`,
    [today]);

  const out = [];
  for (const row of rows) {
    const status = String(row.status || '');
    const payStatus = String(row.payment_status || '').toLowerCase();
    if (NOT_PAYABLE_STATUS.includes(status)) continue;
    if (NOT_PAYABLE_PAY_STATUS.includes(payStatus)) continue;

    /* D-577: у счёта с графиком частей берём срок ближайшей НЕОПЛАЧЕННОЙ части.
       Если такой части нет — платить нечего, напоминание не нужно. */
    let eff = row.eff_date || row.due_date;
    let partInfo = null;
    try {
      if (String(row.payment_kind || '') === 'partial') {
        const partsSvc = require('./payment-parts');
        const journal = await partsSvc.listPartPayments(db, row.id);
        const plan = partsSvc.paymentPlan(row, journal);
        if (plan.remain <= 0.01) continue;               // всё оплачено — молчим
        const next = plan.next_part;
        if (!next || !next.due_at) continue;             // срок части не задан — молчим
        eff = next.due_at;
        partInfo = { no: next.no, amount: next.amount, total: plan.total_parts, remain: plan.remain };
      }
    } catch (_) { /* нет таблицы журнала — считаем по сроку счёта, как раньше */ }

    const deadline = bdays.dueDeadlineAt(cal, eff, now);
    if (!deadline) continue;                       // срок без даты — молчим
    if (now.getTime() < deadline.getTime()) continue; // ещё не 17:00 дня оплаты

    const kind = status === 'awaiting_dir' ? 'payment_dir_pending' : 'payment_unpaid';
    out.push({
      ...row,
      kind,
      due_date: bdays.ymdOf(eff) || eff,
      due_date_raw: bdays.ymdOf(row.due_date) || row.due_date,
      approval_deadline: row.approval_deadline ? bdays.ymdOf(row.approval_deadline) : null,
      part: partInfo,
    });
  }
  return out;
}

/**
 * Собрать письмо по пачке счетов одного инициатора.
 * Много счетов → одна таблица, не N писем.
 */
function buildLetter(initiatorName, items) {
  const n = items.length;
  const total = items.reduce((s, x) => s + Number(x.amount || 0), 0);
  const word = plural(n, 'счёт', 'счёта', 'счетов');
  const name = String(initiatorName || '').trim() || 'коллеги';

  const dirItems = items.filter((x) => x.kind === 'payment_dir_pending');
  const unpaidItems = items.filter((x) => x.kind === 'payment_unpaid');
  const subject = dirItems.length && !unpaidItems.length
    ? `Счёт не согласован: ${n} ${word} на ${money(total)}`
    : unpaidItems.length && !dirItems.length
      ? `Счёт не оплачен в срок: ${n} ${word} на ${money(total)}`
      : `Срок оплаты: ${n} ${word} на ${money(total)}`;

  const line = (x) => {
    const num = x.invoice_number ? ` № ${x.invoice_number}` : '';
    const what = x.kind === 'payment_dir_pending'
      ? 'директор ещё не согласовал'
      : 'согласован, но не оплачен';
    /* D-576: для ждущего директора подписываем «согласовать до», а не «срок
       оплаты» — иначе письмо про 100-дневную отсрочку выглядело бы бессрочным. */
    const isDir = x.kind === 'payment_dir_pending';
    const label = isDir ? 'согласовать до' : 'срок оплаты';
    const raw = isDir
      ? (x.approval_deadline || x.due_date_raw || x.due_date)
      : (x.due_date_raw || x.due_date);
    /* D-577: для счёта с графиком частей подписываем, КАКАЯ часть просрочена —
       иначе «счёт № 136 просрочен» после оплаты половины не говорит, что
       осталось 370 575 ₽ по второй части. */
    const partTxt = x.part
      ? `, часть ${x.part.no + 1} из ${x.part.total} на ${money(x.part.amount)}`
      : '';
    return `  • #${x.id}${num} — ${x.supplier_name || 'контрагент не указан'}, ${money(x.amount)}`
      + `${partTxt}, ${label} ${ru(raw)}: ${what}`;
  };

  const text = [
    `${name}, добрый день.`,
    '',
    'Срок наступил, но счёт(а) не доведены до оплаты:',
    '',
    ...items.map(line),
    '',
    `Итого: ${n} ${word} на ${money(total)}.`,
    'Откройте очередь оплаты и напомните о счёте, если он застрял.',
    '',
    `Очередь оплаты: https://asgard-crm.ru${LINK}`,
    '',
    '--',
    'АСГАРД · согласование счетов',
    'Письмо отправлено автоматически. Отключить напоминания можно на странице «Согласование счетов».',
  ].join('\n');

  const rowsHtml = items.map((x) => {
    const isDir = x.kind === 'payment_dir_pending';
    const raw = isDir
      ? (x.approval_deadline || x.due_date_raw || x.due_date)
      : (x.due_date_raw || x.due_date);
    const col = isDir ? 'Согласовать до' : 'Срок оплаты';
    return `<tr>
      <td style="padding:6px 8px;border:1px solid #dde2ea">#${x.id}${x.invoice_number ? ' № ' + x.invoice_number : ''}</td>
      <td style="padding:6px 8px;border:1px solid #dde2ea">${x.supplier_name || '—'}</td>
      <td style="padding:6px 8px;border:1px solid #dde2ea;text-align:right">${money(x.amount)}</td>
      <td style="padding:6px 8px;border:1px solid #dde2ea">${ru(raw)}</td>
      <td style="padding:6px 8px;border:1px solid #dde2ea;font-weight:600">${isDir ? 'не согласован' : 'не оплачен'}</td>
    </tr>`;
  }).join('');

  const colDue = items.some((x) => x.kind === 'payment_dir_pending') ? 'Согласовать до' : 'Срок оплаты';

  const html = `<div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;font-size:14px;color:#1a1a1a">
    <h2 style="margin:0 0 8px;color:#c8293b">${subject}</h2>
    <p style="margin:0 0 12px">${name}, добрый день. Срок наступил, но счёт(а) не доведены до оплаты.
      Общая сумма — <b>${money(total)}</b>.</p>
    <table style="border-collapse:collapse;width:100%;max-width:760px">
      <thead><tr style="background:#f2f4f8;text-align:left">
        <th style="padding:6px 8px;border:1px solid #dde2ea">Счёт</th>
        <th style="padding:6px 8px;border:1px solid #dde2ea">Контрагент</th>
        <th style="padding:6px 8px;border:1px solid #dde2ea;text-align:right">Сумма</th>
        <th style="padding:6px 8px;border:1px solid #dde2ea">${colDue}</th>
        <th style="padding:6px 8px;border:1px solid #dde2ea">Состояние</th>
      </tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    <p style="margin:14px 0 0">
      <a href="https://asgard-crm.ru${LINK}"
         style="display:inline-block;padding:9px 16px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none">
        Открыть очередь оплаты</a>
    </p>
    <p style="margin:14px 0 0;font-size:12px;color:#6b7280">
      Письмо отправлено автоматически: наступил срок оплаты (17:00 дня оплаты).
      Отключить напоминания можно на странице «Согласование счетов».</p>
  </div>`;

  return { subject, text, html };
}

/** Адрес и настройки получателя: личная настройка → fallback users.email. */
async function resolveSettings(db, userId, fallbackEmail) {
  try {
    const r = await db.query(
      `SELECT payment_due_reminder, payment_due_email, payment_due_cc
         FROM user_notification_settings WHERE user_id = $1`, [userId]);
    const s = r.rows[0] || {};
    const to = String(s.payment_due_email || '').trim() || String(fallbackEmail || '').trim();
    const cc = Array.isArray(s.payment_due_cc)
      ? s.payment_due_cc.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 5)
      : [];
    return { enabled: s.payment_due_reminder === true, to, cc };
  } catch {
    // Таблицы/колонок может не быть на старом клоне — тогда настройка
    // считается выключенной: молча письма не шлём.
    return { enabled: false, to: '', cc: [] };
  }
}

/**
 * Один прогон.
 * @param {object} opts.dryRun — только посчитать, никого не уведомлять
 * @param {Date} [opts.now] — для тестов
 * @param {Function} [opts.sendFn] — подмена отправки (тесты)
 */
async function runOnce(db, log, opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date();
  // Рабочее окно и будни. Например в 08:59 и 18:01 МСК крон молчит.
  const hourMsk = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, hour: '2-digit', hour12: false,
  }).format(now));
  const mskHour = hourMsk === 24 ? 0 : hourMsk;
  const ymd = todayMsk(now);
  const year = Number(ymd.slice(0, 4));
  const cal = await bdays.loadWorkCalendar(db, year).catch(() => null);
  const dUtc = new Date(ymd + 'T00:00:00Z');
  const workday = bdays.isWorkingDay(cal, dUtc);
  if (!workday || mskHour < WORK_START_HOUR || mskHour >= WORK_END_HOUR) {
    log?.info?.(`[PaymentDueReminder] tick ${ymd} ${mskHour}:xx — вне рабочего окна/буднего дня, пропуск`);
    return { due: 0, notified: 0, mailed: 0, skipped: 0 };
  }

  const due = await findDue(db, now);
  if (!due.length) {
    log?.info?.('[PaymentDueReminder] tick: 0 счетов к напоминанию');
    return { due: 0, notified: 0, mailed: 0, skipped: 0 };
  }

  // Группируем по инициатору: одно письмо на человека со списком счетов.
  const byUser = new Map();
  for (const row of due) {
    const uid = Number(row.initiator_id);
    if (!byUser.has(uid)) byUser.set(uid, []);
    byUser.get(uid).push(row);
  }

  const sendFn = opts.sendFn || require('./crm-mailer').sendCrmSystemEmail;
  const result = { due: due.length, notified: 0, mailed: 0, skipped: 0, errors: [] };

  for (const [uid, items] of byUser) {
    const first = items[0];
    const st = await resolveSettings(db, uid, first.initiator_email);
    if (!st.enabled) { result.skipped += items.length; continue; }
    if (!st.to) { result.skipped += items.length; continue; }

    const letter = buildLetter(first.initiator_name, items);

    if (opts.dryRun) {
      result.mailed++;
      continue;
    }

    // Уведомление в CRM (лента + push) — по одному на инициатора в день.
    try {
      const dedup = `payment-due-reminder:${ymd}:user:${uid}`;
      const insN = await db.query(
        `INSERT INTO notifications (user_id, type, title, message, link, is_read, created_at, dedup_key)
         VALUES ($1, 'payment', $2, $3, $4, false, NOW(), $5)
         ON CONFLICT (dedup_key) WHERE (dedup_key IS NOT NULL AND dedup_key <> '') DO NOTHING
         RETURNING id`,
        [uid, letter.subject, items.map((x) => `#${x.id} ${x.supplier_name || ''}, ${money(x.amount)}, срок ${ru(x.due_date)}`).join('\n'), LINK, dedup]);
      if (insN.rowCount) {
        try {
          const { sendToUser } = require('../routes/sse');
          const cnt = await db.query(
            'SELECT COUNT(*) FROM notifications WHERE user_id = $1 AND is_read = false', [uid]);
          sendToUser(uid, 'notification', {
            title: letter.subject,
            message: `Срок оплаты наступил: ${items.length} ${plural(items.length, 'счёт', 'счёта', 'счетов')}`,
            type: 'payment', link: LINK,
            unread_count: parseInt(cnt.rows[0].count, 10),
          });
        } catch { /* SSE недоступен */ }
      }
    } catch (e) {
      result.errors.push(`notify ${uid}: ${e && e.message}`);
    }

    // Почта. Факт отправки фиксируем ПОСЛЕ успеха — если письмо не ушло,
    // дедуп не запишет, и следующий тик попробует снова.
    let res;
    try {
      res = await sendFn(db, {
        to: st.to,
        cc: st.cc.length ? st.cc : undefined,
        subject: letter.subject,
        text: letter.text,
        html: letter.html,
        email_type: 'payment_due_reminder',
      });
    } catch (e) {
      result.errors.push(`mail ${st.to}: ${e && e.message}`);
      continue;
    }
    if (!res || !res.ok) {
      result.errors.push(`mail ${st.to}: ${(res && (res.skipped || res.error)) || 'not_sent'}`);
      continue;
    }
    result.mailed++;

    // Журнал: по одному ключу (invoice_id + due_date + kind) на строку.
    for (const it of items) {
      try {
        await db.query(
          `INSERT INTO doc_reminder_log (invoice_id, user_id, kind, due_date, sent_at, error)
           VALUES ($1, $2, $3, $4::date, NOW(), NULL)
           ON CONFLICT (invoice_id, user_id, kind, due_date) WHERE invoice_id IS NOT NULL DO NOTHING`,
          [it.id, uid, it.kind, it.due_date]);
      } catch (e) {
        result.errors.push(`log #${it.id}: ${e && e.message}`);
      }
    }
    result.notified += items.length;
  }

  if (result.notified || result.errors.length) {
    log?.info?.(`[PaymentDueReminder] к отправке ${result.due}, писем ${result.mailed}, `
      + `уведомлений ${result.notified}, пропущено ${result.skipped}, ошибок ${result.errors.length}`);
  }
  return result;
}

/**
 * Запуск: каждые 10 минут с 9:00 до 18:00 МСК по будням (UTC сдвинуто на −3).
 * Внутри — проверка рабочего дня по `work_calendar`.
 * Отключается PAYMENT_DUE_REMINDER_CRON=0 (тесты, стенд).
 */
function start(db, log) {
  if (_job) return _job;
  if (process.env.PAYMENT_DUE_REMINDER_CRON === '0') {
    log?.info?.('[PaymentDueReminder] disabled via PAYMENT_DUE_REMINDER_CRON=0');
    return null;
  }
  _job = cron.schedule('*/10 6-14 * * 1-5', () => {
    runOnce(db, log).catch((err) => log?.error?.({ err }, '[PaymentDueReminder] tick failed'));
  }, { timezone: TZ });
  log?.info?.('[PaymentDueReminder] started (каждые 10 мин, 9:00-18:00 MSK, будни)');
  return _job;
}

function stop() { if (_job) { _job.stop(); _job = null; } }

module.exports = {
  start, stop, runOnce, findDue, buildLetter, resolveSettings, todayMsk,
  WORK_START_HOUR, WORK_END_HOUR,
};
