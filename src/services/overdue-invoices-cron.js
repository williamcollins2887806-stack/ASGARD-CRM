'use strict';

/**
 * D-560 (01.12.2026, заказчик): «когда счёт просрочен — срок оплаты прошёл,
 * а он не оплачен — бух и главбух на почту уведомление и пуш в СРМ».
 *
 * 08.12.2026: правило просрочки переписано (жалоба бух):
 *   было — `due_date < сегодня` → согласовали 07.12 вечером, утром 08.12 уже
 *           «просрочено» и пуш;
 *   стало — единый `isPaymentOverdue` из `lib/business-days`:
 *     • оплата сразу (нет due / due ≤ день согласования) → просрочка через
 *       24 часа от `dir_approved_at`, дедлайн только в будний день;
 *     • срок позже дня согласования → в cron попадает только когда
 *       `due_date < сегодня`; пока срок впереди — молчим.
 *
 * ПРАВИЛА, ЧТОБЫ НЕ СПАМИТЬ:
 *   1. Один дайджест в день, утром (`09:40 МСК`).
 *   2. `dedup_key = 'overdue-feed:YYYY-MM-DD:user:<id>'`.
 *   3. Если просроченных нет — ничего не шлём.
 */

const cron = require('node-cron');
const bdays = require('../lib/business-days');

const TZ = 'Europe/Moscow';
let _job = null;

function todayMsk(now = new Date()) {
  return bdays.todayMsk(now);
}

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

function ru(ymd) {
  const s = String(ymd || '').slice(0, 10);
  return s ? s.split('-').reverse().join('.') : '';
}

function money(v) {
  return Number(v || 0).toLocaleString('ru-RU', { maximumFractionDigits: 0 }) + ' ₽';
}

async function recipients(db) {
  const r = await db.query(
    `SELECT id, COALESCE(NULLIF(name,''), login) AS name, email
       FROM users
      WHERE is_active = true AND role IN ('BUH','DIRECTOR_GEN','DIRECTOR_COMM')
      ORDER BY role, id`);
  return r.rows;
}

/**
 * Кандидаты: все pending_payment. Фильтр просрочки — в JS через календарь,
 * чтобы «сразу / позже» и 24ч от согласования считались так же, как в UI.
 */
async function findOverdue(db, now = new Date()) {
  const { rows } = await db.query(
    `SELECT id, supplier_name, amount, due_date, invoice_number,
            dir_approved_at, buh_id, status, payment_status, pay_timing,
            updated_at, created_at
       FROM payment_invoices
      WHERE status = 'pending_payment'
        /* D-560q: в этом статусе лежат ещё две группы, платить по которым
           нельзя: возвращённые бухгалтерией (payment_status='rework'/'question')
           и счета с уже прошедшими деньгами, у которых status не переписали.
           Крон слал по ним «счёт просрочен» (на клоне — 12 возвращённых). */
        /* V573: счёт на паузе инициатора — не просрочка. */
        AND COALESCE(pause_reason, '') = ''
        AND COALESCE(payment_status,'') NOT IN
            ('rework','question','paid','cash_issued','cash_received','expense_reported')
        AND COALESCE(status,'') <> 'paid'
        AND pp_number IS NULL AND pp_date IS NULL
        AND pp_file_path IS NULL AND payment_doc_id IS NULL
      ORDER BY COALESCE(due_date, (dir_approved_at AT TIME ZONE 'Europe/Moscow')::date) ASC NULLS LAST, id ASC`);

  const today = todayMsk(now);
  const year = Number(today.slice(0, 4));
  const cal = await bdays.loadWorkCalendar(db, year);
  // На случай перехода года возле НГ — подтянуть соседний год.
  const nextYear = year + 1;
  if (String(now.getMonth()) === '11') {
    await bdays.loadWorkCalendar(db, nextYear);
  }

  return rows.filter((row) => bdays.isPaymentOverdue(cal, row, now));
}

/**
 * Основной прогон.
 * @param {object} opts.dryRun — только посчитать, никого не уведомлять
 * @param {Date} [opts.now] — для тестов
 */
async function runOnce(db, log, opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date();
  const today = todayMsk(now);
  const rows = await findOverdue(db, now);

  if (!rows.length) {
    log?.info?.('[OverdueCron] tick: 0 просроченных');
    return { overdue: 0, notified: 0 };
  }

  const total = rows.reduce((s, x) => s + Number(x.amount || 0), 0);
  const n = rows.length;
  const word = plural(n, 'счёт', 'счёта', 'счетов');
  const title = `🔴 Просрочена оплата: ${n} ${word}`;

  const lines = rows.slice(0, 8).map((x) => {
    const num = x.invoice_number ? ` №${x.invoice_number}` : '';
    const mode = bdays.paymentDueMode(x);
    const duePart = x.due_date
      ? `срок ${ru(x.due_date)}`
      : (mode === 'immediate' ? 'оплата сразу (>24ч)' : 'без срока');
    return `• #${x.id}${num} — ${x.supplier_name || 'контрагент не указан'}, ` +
      `${money(x.amount)}, ${duePart}`;
  });
  if (n > 8) lines.push(`…и ещё ${n - 8}`);
  const message = `${n} ${word} на ${money(total)} с просроченным сроком оплаты.\n` +
    lines.join('\n');

  if (opts.dryRun) {
    return { overdue: n, total, notified: 0, preview: { title, message, ids: rows.map((r) => r.id) } };
  }

  const users = await recipients(db);
  if (!users.length) {
    log?.warn?.('[OverdueCron] нет получателей (BUH/DIRECTOR)');
    return { overdue: n, total, notified: 0 };
  }

  let sent = 0;

  for (const u of users) {
    const dedup = `overdue-feed:${today}:user:${u.id}`;
    try {
      const ins = await db.query(
        `INSERT INTO notifications (user_id, type, title, message, link, is_read, created_at, dedup_key)
         VALUES ($1, 'payment', $2, $3, $4, false, NOW(), $5)
         -- D-544: индекс notifications_dedup_key_uniq — ЧАСТИЧНЫЙ
         -- (WHERE dedup_key IS NOT NULL AND dedup_key <> ''), поэтому
         -- ON CONFLICT (dedup_key) без того же WHERE не матчит его:
         -- Postgres отвечает «there is no unique or exclusion constraint
         -- matching the ON CONFLICT specification» и уведомление НЕ создаётся.
         -- На проде это давало notified=0 все 8 прогонов за 48ч (12.12.2026).
         ON CONFLICT (dedup_key) WHERE (dedup_key IS NOT NULL AND dedup_key <> '') DO NOTHING
         RETURNING id`,
        [u.id, title, message, '/#/approval-payment', dedup]);
      if (!ins.rowCount) continue;
      sent++;
      try {
        const { sendToUser } = require('../routes/sse');
        const cnt = await db.query(
          'SELECT COUNT(*) FROM notifications WHERE user_id = $1 AND is_read = false', [u.id]);
        sendToUser(u.id, 'notification', {
          title, message, type: 'payment', link: '/#/approval-payment',
          unread_count: parseInt(cnt.rows[0].count, 10),
        });
      } catch (_) { /* SSE может быть недоступен */ }
    } catch (e) {
      log?.warn?.('[OverdueCron] notify ' + u.id + ': ' + (e && e.message));
    }
  }

  let mailed = 0;
  try {
    const { sendCrmSystemEmail } = require('./crm-mailer');
    const html = `<div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;font-size:14px;color:#1a1a1a">
      <h2 style="margin:0 0 8px;color:#c8293b">Просрочена оплата: ${n} ${word}</h2>
      <p style="margin:0 0 12px">Общая сумма — <b>${money(total)}</b>.</p>
      <table style="border-collapse:collapse;width:100%;max-width:720px">
        <thead><tr style="background:#f2f4f8;text-align:left">
          <th style="padding:6px 8px;border:1px solid #dde2ea">Счёт</th>
          <th style="padding:6px 8px;border:1px solid #dde2ea">Контрагент</th>
          <th style="padding:6px 8px;border:1px solid #dde2ea;text-align:right">Сумма</th>
          <th style="padding:6px 8px;border:1px solid #dde2ea">Срок оплаты</th>
        </tr></thead><tbody>
        ${rows.map((x) => `<tr>
          <td style="padding:6px 8px;border:1px solid #dde2ea">#${x.id}${x.invoice_number ? ' №' + x.invoice_number : ''}</td>
          <td style="padding:6px 8px;border:1px solid #dde2ea">${x.supplier_name || '—'}</td>
          <td style="padding:6px 8px;border:1px solid #dde2ea;text-align:right">${money(x.amount)}</td>
          <td style="padding:6px 8px;border:1px solid #dde2ea;color:#c8293b;font-weight:600">${x.due_date ? ru(x.due_date) : 'сразу (>24ч)'}</td>
        </tr>`).join('')}
        </tbody></table>
      <p style="margin:14px 0 0">
        <a href="https://asgard-crm.ru/#/approval-payment"
           style="display:inline-block;padding:9px 16px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none">
          Открыть очередь оплаты</a>
      </p>
      <p style="margin:14px 0 0;font-size:12px;color:#6b7280">
        Письмо отправлено автоматически: для оплаты «сразу» прошло более 24 часов
        с согласования (будни), либо календарный срок оплаты уже прошёл.</p>
    </div>`;
    for (const u of users) {
      if (!u.email) continue;
      try {
        const r = await sendCrmSystemEmail(db, {
          to: u.email,
          subject: `${title} · ${money(total)}`,
          text: message,
          html,
          email_type: 'overdue_payment',
        });
        if (r && r.ok) mailed++;
      } catch (e) {
        log?.warn?.('[OverdueCron] mail ' + u.email + ': ' + (e && e.message));
      }
    }
  } catch (e) {
    log?.warn?.('[OverdueCron] mail: ' + (e && e.message));
  }

  log?.info?.(`[OverdueCron] overdue=${n} total=${total} notified=${sent} mailed=${mailed}`);
  return { overdue: n, total, notified: sent, mailed };
}

function start(db, log) {
  if (_job) return;
  // 09:40 МСК — до начала разгона дня, но после утренней почты.
  // cron: 40 6 = 06:40 UTC = 09:40 МСК (UTC+3).
  _job = cron.schedule('40 6 * * *', () => {
    runOnce(db, log).catch((err) => log?.error?.({ err }, '[OverdueCron] tick failed'));
  }, { timezone: TZ });
  log?.info?.('[OverdueCron] started (daily 09:40 MSK)');
}

function stop() { if (_job) { _job.stop(); _job = null; } }

module.exports = { start, stop, runOnce, findOverdue, todayMsk, plural, recipients };
