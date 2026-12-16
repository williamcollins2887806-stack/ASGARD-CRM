/**
 * src/services/no-object-reminder-cron.js
 *
 * Напоминание инициатору: у счёта в реестре не указан объект (работа).
 *
 * ПОСТАНОВКА (заказчик 22.11.2026):
 *   «сделай крон чтобы такого рода сообщения приходили всем если работа не
 *    указана в течении 72х часов. по старым не отправляй крон только по новым.
 *    смс инициатору и в копию оф менеджера. именно на почту.»
 *
 * ПОЧЕМУ ЭТО ВАЖНО: без work_id расход не падает в работу, объект не видит
 * своих затрат, а себестоимость объекта занижается. Раньше это замечал только
 * человек, вручную просматривая реестр.
 *
 * ── ГРАНИЦЫ ОКНА (главное) ───────────────────────────────────────────────
 * «Только по новым» реализовано окном created_at: письмо уходит, если счёт
 * пролежал без объекта от 72 до 72+LOOKBACK часов. Счёт, который висел без
 * объекта неделю до включения крона, в окно НЕ попадает — иначе в первый же
 * прогон улетело бы полторы сотни писем по старым долгам.
 *
 *   created_at ∈ [now - (72 + 24), now - 72]
 *
 * Окно сутки, а не «ровно 72 часа назад» — потому что крон может пропустить
 * запуск (рестарт сервиса, ночной деплой). Сутки гарантируют, что каждый счёт
 * получит ровно одно напоминание и не потеряется при пропуске.
 *
 * ── АНТИДУБЛЬ ────────────────────────────────────────────────────────────
 * Отдельная таблица doc_no_object_reminder (счёт → когда отправлено). Нужна,
 * потому что окно сутки пересекается между прогонами: без отметки один и тот
 * же счёт получил бы два письма за сутки.
 *
 * ── КОМУ ─────────────────────────────────────────────────────────────────
 * Инициатор (created_by) в To, офис-менеджер в Cc. Если у счёта нет автора
 * (заведён импортом/контуром) — письмо уходит только офис-менеджеру, чтобы
 * не терять счёт совсем.
 */

'use strict';

const cron = require('node-cron');

let started = false;

const HOURS_BEFORE = 72;   // сколько ждать до напоминания
const LOOKBACK = 24;       // ширина окна (защита от пропущенного прогона)

/** Найти счета, которым пора напоминать. */
async function findDue(db, opts) {
  const o = opts || {};
  // Получатель — ОТВЕТСТВЕННЫЙ, а не автор записи.
  //
  // ДЕФЕКТ (заказчик 22.11.2026): «Гужва → Андросову, это Тумаева, а не
  // Андросов. Тумаева ответственный». Крон брал created_by, а у счёта 2282
  // автор — «Администратор системы» (запись создана скриптом через API), хотя
  // ответственный doc_owner_id = Тумаева. Автор записи и ответственный за
  // документ — разные люди, и напоминание должно идти тому, кто отвечает.
  //
  // В проекте для этого уже есть устоявшийся порядок
  // `COALESCE(doc_owner_id, pm_id)` (reminder-cron.js, closing-candidates.js) —
  // используем его же, чтобы адресат совпадал с остальными напоминаниями.
  // created_by остаётся третьим фолбэком: если ответственный не задан вовсе,
  // лучше написать автору, чем потерять счёт.
  const { rows } = await db.query(
    `SELECT d.id, d.invoice_number, d.invoice_date, d.counterparty_name,
            d.amount_gross, d.created_by, d.doc_owner_id, d.pm_id, d.spend_kind,
            COALESCE(d.doc_owner_id, d.pm_id, d.created_by) AS recipient_id,
            u.name AS recipient_name, u.email AS recipient_email,
            ua.name AS author_name,
            d.created_at
       FROM doc_registry d
       LEFT JOIN users u ON u.id = COALESCE(d.doc_owner_id, d.pm_id, d.created_by)
       LEFT JOIN users ua ON ua.id = d.created_by
      WHERE d.deleted_at IS NULL
        AND d.dir = 'in'
        AND COALESCE(d.package_type,'invoice') = 'invoice'
        AND d.work_id IS NULL
        /* 06.12.2026 (заказчик): «она просит работу даже для офисных расходов».
           Крон брал ЛЮБУЮ строку без work_id — включая офис, склад и «прочее».
           Человек получал письмо «не указан объект» по счёту за канцтовары, где
           объекта и быть не должно; письмо он справедливо принял за баг.

           Объект нужен ТОЛЬКО проектному расходу. Условие то же, что в
           calcIncomplete (doc-registry.js) и computeInvoiceReasons
           (payment-mail.js), — один смысл в трёх местах, иначе фронты расходятся. */
        AND COALESCE(d.spend_kind,'work') = 'work'
        AND COALESCE(d.purpose_asgard,false) = false
        AND COALESCE(d.purpose_consumables,false) = false
        AND d.created_at BETWEEN NOW() - ($1 || ' hours')::interval
                             AND NOW() - ($2 || ' hours')::interval
        AND NOT EXISTS (SELECT 1 FROM doc_no_object_reminder r WHERE r.doc_id = d.id)
      ORDER BY d.created_at
      LIMIT 200`,
    [String(HOURS_BEFORE + LOOKBACK), String(HOURS_BEFORE)]);
  return rows;
}

/** Кто офис-менеджер (Cc). Берём первого активного, можно переопределить env. */
async function resolveOfficeEmail(db) {
  if (process.env.NO_OBJECT_CC) return process.env.NO_OBJECT_CC;
  const { rows } = await db.query(
    `SELECT email FROM users
      WHERE role = 'OFFICE_MANAGER' AND is_active AND email IS NOT NULL AND email <> ''
      ORDER BY id LIMIT 1`);
  return rows[0] ? rows[0].email : null;
}

function buildLetter(d, ccEmail) {
  const money = (n) => Number(n).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ₽';
  const fmt = (iso) => {
    const [y, m, dd] = String(iso || '').slice(0, 10).split('-');
    return y ? `${dd}.${m}.${y}` : '—';
  };
  const who = d.recipient_name || 'коллеги';

  const subject = `Не указан объект: счёт № ${d.invoice_number || 'б/н'} от ${fmt(d.invoice_date)} — ${d.counterparty_name}`;

  const text = [
    `${who}, добрый день.`,
    '',
    'В реестре документов у счёта не заполнено поле «Объект» — из-за этого расход',
    'не падает в работу, и объект не видит свои затраты.',
    '',
    `  Счёт:        № ${d.invoice_number || 'б/н'} от ${fmt(d.invoice_date)}`,
    `  Контрагент:  ${d.counterparty_name}`,
    `  Сумма:       ${money(d.amount_gross)}`,
    `  Карточка:    реестр документов, строка #${d.id}`,
    '',
    'Что сделать: открыть карточку и выбрать работу в поле «Объект».',
    'Если счёт вне объекта (закупка расходников и т.п.) — поставьте пометку',
    'в комментарии, тогда объект не требуется.',
    '',
    '--',
    'АСГАРД · реестр документов',
    ccEmail ? 'Копия — офис-менеджеру.' : '',
  ].filter(Boolean).join('\n');

  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;font-size:14px;line-height:1.55;color:#1e293b">
  <p>${who}, добрый день.</p>
  <p>В реестре документов у счёта <b>не заполнено поле «Объект»</b> — из-за этого расход
  не падает в работу, и объект не видит свои затраты.</p>
  <table cellpadding="6" cellspacing="0" style="border-collapse:collapse;margin:14px 0;font-size:14px">
    <tr><td style="color:#64748b">Счёт</td><td><b>№ ${d.invoice_number || 'б/н'}</b> от ${fmt(d.invoice_date)}</td></tr>
    <tr><td style="color:#64748b">Контрагент</td><td>${d.counterparty_name}</td></tr>
    <tr><td style="color:#64748b">Сумма</td><td><b>${money(d.amount_gross)}</b></td></tr>
    <tr><td style="color:#64748b">Карточка</td><td>реестр документов, строка #${d.id}</td></tr>
  </table>
  <p><b>Что сделать:</b> открыть карточку и выбрать работу в поле «Объект».<br>
  Если счёт вне объекта (закупка расходников и т.п.) — поставьте пометку в комментарии.</p>
  <hr style="border:none;border-top:1px solid #e2e8f0;margin:18px 0">
  <p style="color:#94a3b8;font-size:12px">АСГАРД · реестр документов${ccEmail ? '<br>Копия — офис-менеджеру.' : ''}</p>
</div>`;

  return { subject, text, html };
}

/** Один прогон. */
async function tick(db, opts) {
  const o = opts || {};
  const log = o.log || console;
  const sendFn = o.sendFn || require('./crm-mailer').sendCrmSystemEmail;

  const result = { due: 0, sent: 0, skipped: 0, errors: [] };

  let due = [];
  try {
    due = await findDue(db);
  } catch (e) {
    result.errors.push('find: ' + (e && e.message));
    return result;
  }
  result.due = due.length;
  if (!due.length) return result;

  const cc = await resolveOfficeEmail(db).catch(() => null);

  for (const d of due) {
    // Ответственный — в To. Нет ответственного → только офис-менеджеру.
    const to = (d.recipient_email || '').trim();
    const ccList = cc && cc !== to ? cc : null;

    if (!to && !ccList) {
      result.skipped++;
      continue;
    }

    const { subject, text, html } = buildLetter(d, ccList);

    let res;
    try {
      res = await sendFn(db, {
        to: to || cc,
        cc: to ? ccList : null,
        subject, text, html,
      });
    } catch (e) {
      result.errors.push(`#${d.id}: ${e && e.message}`);
      continue;
    }

    if (res && res.ok) {
      result.sent++;
      try {
        await db.query(
          `INSERT INTO doc_no_object_reminder (doc_id, sent_to, sent_cc, created_at)
           VALUES ($1,$2,$3,NOW())
           ON CONFLICT (doc_id) DO UPDATE SET sent_to=$2, sent_cc=$3, created_at=NOW()`,
          [d.id, to || cc, ccList]);
      } catch (e) {
        result.errors.push(`mark #${d.id}: ${e && e.message}`);
      }
    } else {
      result.skipped++;
      result.errors.push(`#${d.id}: ${(res && (res.skipped || res.error)) || 'not_sent'}`);
    }
  }

  if (result.sent || result.errors.length) {
    log.info?.(`[NoObjectCron] к отправке ${result.due}, отправлено ${result.sent}, `
      + `пропущено ${result.skipped}, ошибок ${result.errors.length}`);
  }
  return result;
}

/**
 * Запуск. Каждый час; отправка выходит в окно 72ч ± сутки.
 * Отключается NO_OBJECT_CRON=0 (тесты, стенд).
 */
function start(db, opts) {
  if (started) return null;
  if (process.env.NO_OBJECT_CRON === '0') return null;
  const o = opts || {};
  const log = o.log || console;

  const job = cron.schedule('20 * * * *', () => {
    tick(db, { log }).catch((e) => log.warn?.('[NoObjectCron] ' + (e && e.message)));
  }, { scheduled: true });

  started = true;
  log.info?.('[NoObjectCron] hourly started (окно 72ч, только новые счета)');
  return job;
}

function stop() {
  started = false;
}

module.exports = { tick, start, stop, findDue, buildLetter, resolveOfficeEmail, HOURS_BEFORE, LOOKBACK };
