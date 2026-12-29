'use strict';

/**
 * D-369 (заказчик 23.10.2026): сервис «мои заявки» — единый источник для
 * мобильной страницы и для существующего `GET /api/payment-invoices/my`.
 * ═══════════════════════════════════════════════════════════════════════════
 * ЗАЧЕМ. Заказчик: «сделай на мобильном страницу Мои заявки для всех ролей,
 * покажи ровно то, что показывает десктоп». Значит мобилка не должна собирать
 * свой запрос — иначе списки разойдутся: на десктопе появится фильтр или новое
 * поле, а на телефоне останется старая картина.
 *
 * Поэтому вся выборка «моих счетов» живёт здесь, и её вызывают оба входа:
 *   • `GET /api/payment-invoices/my` (десктоп, вкладка «Счета на оплату»);
 *   • `GET /api/my-requests` (мобилка, новая страница).
 *
 * РОЛИ. Привилегированные (ADMIN, BUH, PROC, HEAD_PM, HEAD_TO, DIRECTOR_*)
 * видят все счета — им нужна сводка. Остальные (PM, TO, WAREHOUSE,
 * OFFICE_MANAGER) — только свои (`created_by = me`). Это то же правило, что
 * было в роуте, вынесено без изменений.
 */

/** Роли, которым доступна сводка по ВСЕМ счетам (не только своим). */
function seesAllInvoices(role) {
  const r = String(role || '');
  return ['ADMIN', 'BUH', 'PROC', 'HEAD_PM', 'HEAD_TO'].includes(r) || /^DIRECTOR/.test(r);
}

/** Человеческий этап счёта для карточки инициатора. */
/**
 * D-560h (третий L3-аудит 12.12.2026): «по счёту двигались деньги».
 * Единый признак для отображения: оплаченный счёт нельзя называть
 * возвращённым, даже если у него остался `payment_status='rework'` от
 * старого пути «оплачено → доработка». `pp_file_path` сюда НЕ входит:
 * скан платёжки мог приложить инициатор до оплаты, это не факт платежа.
 */
const PAID_PAY_STATUSES = new Set(['paid', 'cash_issued', 'cash_received', 'expense_reported']);
function isPaidInvoice(x) {
  if (!x) return false;
  const st = String(x.status || '').toLowerCase();
  const ps = String(x.payment_status || '').toLowerCase();
  if (st === 'paid' || PAID_PAY_STATUSES.has(ps)) return true;
  if (String(x.pp_number || '').trim()) return true;
  if (x.pp_date) return true;
  if (x.payment_doc_id) return true;
  return false;
}

function stageOf(x) {
  /* D-560h: оплаченный счёт — всегда «Оплачен», что бы ни лежало в
     payment_status. Иначе счёт с `payment_status='rework'` показывался
     инициатору как «Возвращён бухгалтерией» и предлагал подать заново. */
  if (isPaidInvoice(x)) return { code: 'paid', label: 'Оплачен', cls: 'ok' };
  /* V573: пауза — флаг поверх статуса. В списке инициатора показываем отдельно. */
  if (x.pause_reason && String(x.pause_reason).trim()
      && (x.status === 'awaiting_dir' || x.status === 'pending_payment')) {
    return { code: 'paused', label: 'На паузе', cls: 'warn' };
  }
  if (x.status === 'awaiting_dir') return { code: 'dir', label: 'У директора', cls: 'warn' };
  // V554: заявка согласована, ждёт счёт — отдельный этап у инициатора.
  if (x.status === 'awaiting_invoice') return { code: 'invoice', label: 'Ждёт счёт', cls: 'warn' };
  if (x.status === 'rejected' && x.initiator_return_reason) {
    return { code: 'rejected', label: 'Возвращён инициатором', cls: 'err' };
  }
  if (x.status === 'rejected') return { code: 'rejected', label: 'Возвращён', cls: 'err' };
  /* D-560i (четвёртый L3-аудит 12.12.2026): возврат ДИРЕКТОРА ставит только
     `status='rework'` (payment_status не трогает). Такой счёт не попадал ни в
     одну ветку и падал в `other`: карточка показывала «Возвращён» без стадии,
     а плитка «Возвращено» его не считала — то есть цифра в шапке расходилась
     с числом строк в реестре (43 в списке против 41 в плитке на клоне).
     Бухгалтерский возврат ставит оба поля и отсекается веткой выше. */
  if (x.status === 'rework' && x.payment_status !== 'rework') {
    return { code: 'rework', label: 'Возвращён директором', cls: 'err' };
  }
  /* D-560 (12.12.2026): возврат БУХГАЛТЕРИЕЙ — это `payment_status='rework'`
     при неизменном `status='pending_payment'` (approvalService.requestRework).
     Раньше эта ветка не проверялась нигде: счёт падал в `other` и на мобиле
     назывался «В работе», на десктопе — сырым «rework». Инициатор не видел,
     что счёт вернули, и не мог его ни переотправить, ни удалить. */
  if (x.payment_status === 'rework') return { code: 'rework', label: 'Возвращён бухгалтерией', cls: 'err' };
  if (x.status === 'archived' && x.replaced_by_invoice_id) {
    return { code: 'expired', label: 'Заменён', cls: 'muted' };
  }
  if (x.status === 'expired' || x.status === 'archived') return { code: 'expired', label: 'В архиве (не согласован)', cls: 'muted' };
  if (x.payment_status === 'paid' || x.status === 'paid') return { code: 'paid', label: 'Оплачен', cls: 'ok' };
  if (x.status === 'pending_payment') return { code: 'buh', label: 'У бухгалтерии', cls: 'info' };
  if (x.status === 'draft') return { code: 'draft', label: 'Черновик', cls: 'muted' };
  return { code: 'other', label: x.status || '—', cls: 'muted' };
}

/**
 * D-560 / D-562 (12.12.2026): причина возврата для карточки — одним полем.
 *
 * ИСПРАВЛЕНО ПО ИТОГАМ L3-СЕРТИФИКАЦИИ. В первой версии автор определялся
 * по статусам: `fromBuh = payment_status==='rework' && status!=='rework'`.
 * Это неверно: бухгалтерия ставит ОБА поля — `status='rework'` и
 * `payment_status='rework'` (approvalService.requestRework), поэтому условие
 * давало false, и возврат бухгалтерии подписывался как возврат ДИРЕКТОРА.
 * На проде все 21 возврат сделала бухгалтерия, а API отдавал `dir` — инициатор
 * видел ложного автора.
 *
 * Теперь автор определяется по ИСТОЧНИКУ КОММЕНТАРИЯ, а не по комбинации
 * статусов: если текст лежит в `payment_comment` — вернула бухгалтерия;
 * если в `dir_comment` — директор. Если заполнены оба, решает более поздний
 * (по датам решения), потому что именно он финальный.
 */
function returnReasonOf(x) {
  const status = String(x.status || '');
  const payStatus = String(x.payment_status || '');
  const isReturned = status === 'rejected' || status === 'rework' || payStatus === 'rework';
  if (!isReturned) return { reason: null, by: null, at: null };

  /* D-560h (третий L3-аудит 12.12.2026): `payment_comment` — это не только
     «почему вернули». Бухгалтерия пишет туда и факт оплаты («Оплачено, п/п
     нет», «Синхронизировано с реестром»). Если счёт оплачен и по нему есть
     такой комментарий, функция подписывала его «Возвращён бухгалтерией» с
     причиной «Оплачено, п/п нет» — и инициатору предлагалось «подать заново».
     Оплаченный счёт возвратом не является: у него нет причины возврата, есть
     отметка оплаты. Отсекаем по следам оплаты, а не по тексту. */
  const paidStatuses = new Set(['paid', 'cash_issued', 'cash_received', 'expense_reported']);
  const paid = paidStatuses.has(payStatus.toLowerCase())
    || status.toLowerCase() === 'paid'
    || !!String(x.pp_number || '').trim()
    || !!x.pp_date
    || !!String(x.pp_file_path || '').trim()
    || !!x.payment_doc_id;
  if (paid) return { reason: null, by: null, at: null };

    /* V576: возврат инициатором — отдельный автор, раньше dir/buh. */
    const initText = String(x.initiator_return_reason || '').trim();
    if (initText) {
      return {
        reason: initText,
        by: 'initiator',
        at: x.initiator_returned_at || null,
      };
    }
    // V576: статус rejected с пустой причиной, но выставленным initiator_returned_at
    // — тоже возврат инициатором (текст мог быть очищен при правке).
    if (status === 'rejected' && x.initiator_returned_at) {
      return {
        reason: '',
        by: 'initiator',
        at: x.initiator_returned_at || null,
      };
    }

  const dirText = String(x.dir_comment || '').trim();
  const buhText = String(x.payment_comment || '').trim();
  let by;
  let text;
  if (buhText && dirText) {
    // Оба заполнены: финальный тот, что позже. Если дат нет — верим бухгалтерии:
    // её возврат более поздний по жизненному циклу (директор → бухгалтерия).
    const dt = x.dir_decided_at ? new Date(x.dir_decided_at).getTime() : 0;
    const bt = x.buh_acted_at ? new Date(x.buh_acted_at).getTime() : 0;
    by = bt >= dt ? 'buh' : 'dir';
    text = by === 'buh' ? buhText : dirText;
  } else if (buhText) {
    by = 'buh';
    text = buhText;
  } else if (dirText) {
    by = 'dir';
    text = dirText;
  } else {
    /* D-560f (найдено L3-верификатором 12.12.2026): здесь стояло `by = 'dir'`
       безусловно. На данных это давало ЛОЖНУЮ подпись: 16 из 37 возвращённых
       не имеют ни `dir_comment`, ни `payment_comment` — ни директор, ни
       бухгалтерия комментария не оставляли (15 из 16 вообще не отправлялись,
       их закрыл крон). API при этом писал «возврат сделан директором», а
       `/api/approval/archive` для тех же счетов честно отдавал null: два
       экрана одного продукта подписывали один возврат по-разному.
       Текста нет — значит и автора по тексту не определить. Смотрим только
       на отметки решения: они физический след действия. Нет и их — автор
       неизвестен, `by = null`, и интерфейс обязан сказать «система», а не
       выдумывать человека. */
    const dt = x.dir_decided_at ? new Date(x.dir_decided_at).getTime() : 0;
    const bt = x.buh_acted_at ? new Date(x.buh_acted_at).getTime() : 0;
    by = bt || dt ? (bt >= dt ? 'buh' : 'dir') : null;
    text = null;
  }
  return {
    reason: text || null,
    by,
    at: (by === 'buh' ? (x.buh_acted_at || x.dir_decided_at) : (x.dir_decided_at || x.buh_acted_at))
      || x.updated_at || null,
  };
}

/**
 * Список «моих» счетов на оплату.
 *
 * @param {object} db — pg Client/Pool
 * @param {{id:number, role:string}} user — текущий пользователь
 * @param {{all?:boolean, limit?:number}} [opts]
 *   all=true (только для привилегированных) — вернуть все счета, а не свои.
 * @returns {Promise<{items:Array, total:number, kpi:object, scope:'all'|'mine'}>}
 */
async function myInvoices(db, user, opts = {}) {
  const role = String((user && user.role) || '');
  const userId = user && user.id;
  const privileged = seesAllInvoices(role);
  // `all` уважаем ТОЛЬКО у привилегированных: иначе PM мог бы попросить ?all=1
  // и увидеть чужие счета. Это та же защита, что была в роуте.
  const wantAll = !!opts.all && privileged;
  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 200, 1), 500);
  /* D-560 (12.12.2026): отдельный реестр «Возвращённые».
     Раньше возвращённые искали глазами в общем списке: директор/бухгалтерия
     получают ВСЕ счета компании (261 шт.), а лимит был 200 — реестр обрезался,
     и счёт, возвращённый неделю назад, из выдачи выпадал вовсе. Заказчик:
     «не видно отозванные счета с комментарием». Фильтр режет выборку на
     сервере ДО лимита, поэтому возвращённые видны всегда, независимо от
     количества остальных счетов. */
  const onlyReturned = !!opts.returned;

  const params = [];
  const conds = [];
  if (!wantAll) {
    params.push(userId);
    conds.push('pi.created_by = $1');
  }
  if (onlyReturned) {
    /* D-560h: оплаченный счёт с `payment_status='rework'` — не возврат.
       Без этого отсечения в реестре «Возвращённые» висели оплаченные счета
       с причиной «Оплачено, п/п нет». */
    conds.push(`(pi.status IN ('rejected','rework') OR pi.payment_status = 'rework')
      AND pi.status <> 'paid'
      AND COALESCE(pi.payment_status,'') NOT IN ('paid','cash_issued','cash_received','expense_reported')
      AND pi.pp_number IS NULL AND pi.pp_date IS NULL AND pi.payment_doc_id IS NULL`);
  }
  const where = conds.length ? ' WHERE ' + conds.join(' AND ') : '';

  const { rows } = await db.query(
    `SELECT pi.id, pi.supplier_name, pi.amount, pi.status, pi.payment_status, pi.pay_timing,
            /* D-561: у счетов из почты срок лежит в реестре (payment_due_at),
               в заявке он NULL. Без COALESCE инициатор видел «срок не указан»
               у счёта со сроком 22.01.2027. */
            COALESCE(pi.due_date, d.payment_due_at) AS due_date,
            d.payment_due_at,
            pi.created_at, pi.updated_at, pi.invoice_number, pi.invoice_date,
            pi.basis_text, pi.file_path, pi.file_name, pi.doc_registry_id,
            pi.contract_basis_number, pi.contract_missing, pi.work_hint,
            pi.vat_amount, pi.vat_rate, pi.amount_net,
              pi.spend_kind, pi.sf_due_at, pi.service_done_at, pi.sf_basis,
              pi.counterparty_inn,
              -- V483: за чей счёт доставка — иначе в «Моих заявках» нечего показать.
              pi.delivery_payer, pi.delivery_payer_note, pi.delivery_payer_source,
            pi.initiator_intent, pi.pp_number, pi.payee_requisites,
            /* D-576 (16.12.2026): дедлайн согласования и ручная метка «Срочный».
               Без этих колонок телефон («Мои заявки» → /api/my-requests) не видел
               баннер СРОЧНО и не сортировал срочные первыми. */
            pi.is_urgent, pi.approval_deadline,
            /* V573: пауза и возврат инициатора. */
            pi.pause_reason, pi.paused_at, pi.paused_by,
            pi.initiator_return_reason, pi.initiator_returned_at,
            pi.replaced_by_invoice_id, pi.replaces_invoice_id,
            pau.name AS paused_by_name,
            /* 04.12.2026 (заказчик): «ни инициатор ни директор не видят
               платёжки». Колонки платёжки существовали (V540), но в «Мои
               заявки» не отдавались вовсе: инициатор видел «Оплачен» и не мог
               открыть документ, подтверждающий платёж. Отдаём путь/имя/номер —
               URL собирает decoratePayment. */
            pi.pp_file_path, pi.pp_file_name, pi.pp_date, pi.buh_acted_at,
            pi.payment_doc_id, pi.buh_id,
            /* 04.12.2026: записка инициатора бухгалтерии — инициатор должен
               видеть свою просьбу и ОТВЕТ на неё, иначе канал в одну сторону. */
            pi.initiator_buh_note, pi.initiator_buh_note_at, pi.initiator_buh_note_read_at,
            pi.initiator_buh_note_reply, pi.initiator_buh_note_by,
            /* D-577: график частей и журнал платежей — остаток считает
               payment-parts. Без журнала телефон видел бы «не оплачено»
               у счёта, где первая часть уже прошла. */
            pi.payment_kind, pi.payment_schedule,
            buh.name AS buh_name,
            nbu.name AS initiator_buh_note_by_name,
            pi.approval_expires_at, pi.dir_approved_at, pi.buh_acted_at,
            pi.submitted_at, pi.batch_id, pi.created_by,
            pi.line_items_json,
            /* D-560 (12.12.2026): причина возврата. Инициатор получал
               «Возвращён» без объяснения — dir_comment не выбирался вовсе,
               а мобильная шторка ждала его в строке списка. */
            pi.dir_comment, pi.payment_comment, pi.dir_decided_at,
            /* D-561: признак «переделка» — счёт уже согласовывали и вернули.
               Инициатор видит это в «Моих заявках», директор — в очереди. */
            pi.payment_source, pi.dir_payment_source,
            pi.prev_dir_approved_by, pi.prev_dir_approved_at, pi.prev_dir_comment,
            pi.prev_return_comment, pi.prev_return_by, pi.prev_return_at,
            COALESCE(pi.resubmit_count, 0) AS resubmit_count,
            pi.last_resubmit_at, pi.last_resubmit_by,
            pav.name AS prev_dir_approved_name,
            prv.name AS prev_return_by_name,
            d.initiator_obs_wanted, d.obs_letter_doc_id, d.obs_letter_status,
            d.pay_status AS registry_pay_status,
            u.name AS initiator_name,
            -- 04.12.2026 (заказчик): «видно, кто согласовал счёт» — инициатору и
            -- бухгалтерии. dir_approved_by писался давно, но имени в ответе
            -- не было, поэтому наклейку «Согласовано» нечем было подписать.
            pi.dir_approved_by,
            dau.name AS dir_approved_name,
            dau.role AS dir_approved_role,
            d.work_id AS registry_work_id, w.work_title AS work_title,
            -- D-543: рук. проекта и его имя — для умного фильтра на «Счетах на оплату».
            -- Раньше отдавали только work_title, и фильтр «по РП» пришлось бы
            -- строить по клиентской догадке. pm_id — из works (FK users).
            w.pm_id AS pm_id, pmu.name AS pm_name,
            (SELECT count(*)::int FROM price_records pr WHERE pr.doc_registry_id = pi.doc_registry_id) AS lines_count
       FROM payment_invoices pi
       LEFT JOIN users u ON u.id = pi.created_by
       LEFT JOIN users dau ON dau.id = pi.dir_approved_by
       LEFT JOIN users buh ON buh.id = pi.buh_id
       LEFT JOIN users nbu ON nbu.id = pi.initiator_buh_note_by
       LEFT JOIN users pav ON pav.id = pi.prev_dir_approved_by
       LEFT JOIN users prv ON prv.id = pi.prev_return_by
       LEFT JOIN users pau ON pau.id = pi.paused_by
       LEFT JOIN doc_registry d ON d.id = pi.doc_registry_id
       /* D-574: объект работ — из счёта, если в карточке реестра пусто. */
       LEFT JOIN works w ON w.id = COALESCE(pi.work_id, d.work_id)
       LEFT JOIN users pmu ON pmu.id = w.pm_id
       ${where}
      ORDER BY
        /* D-590 (26.12.2026, заказчик): срочные счета — первыми в «Моих заявках»,
           но ТОЛЬКО пока счет ждёт действий (не оплачен и не в архиве).
           Раньше флаг ставил оплаченный счёт навсегда наверх — «срочный»
           висел первым даже после оплаты. Теперь после оплаты он уходит в
           общий блок «Оплачен» (по стадии и id), как и остальные.
           ВАЖНО: COALESCE на ОБА слагаемых — иначе false OR NULL = NULL,
           а в Postgres NULL при DESC идёт ПЕРВЫМ. */
        CASE WHEN pi.status NOT IN ('paid','archived','expired')
                  AND COALESCE(pi.payment_status,'') NOT IN
                      ('paid','cash_issued','cash_received','expense_reported')
                  AND pi.pp_number IS NULL AND pi.pp_date IS NULL
                  AND pi.payment_doc_id IS NULL
                  AND (COALESCE(pi.is_urgent, false)
                       OR COALESCE(pi.initiator_intent, '') = 'urgent')
             THEN 0 ELSE 1 END,
        CASE pi.status WHEN 'awaiting_invoice' THEN 0 WHEN 'awaiting_dir' THEN 1
                       WHEN 'pending_payment' THEN 2 WHEN 'rejected' THEN 3
                       WHEN 'paid' THEN 4 ELSE 5 END,
        pi.id DESC
      LIMIT ${limit}`,
    params
  );

  /* D-577: журнал платежей по частям — ОДИН запрос на всю пачку, а не N+1.
     Строки без графика не нуждаются в нём, но лишний запрос дешевле, чем
     30 отдельных. Ошибку глотаем: карточка обязана открыться и на клоне
     без миграции V568. */
  try {
    const ids = rows.map((r) => Number(r.id)).filter((n) => Number.isFinite(n) && n > 0);
    if (ids.length) {
      const jr = await db.query(
        `SELECT payment_invoice_id, part_no, amount, pp_number, pp_date, paid_at
           FROM payment_invoice_payments
          WHERE payment_invoice_id = ANY($1::int[])
          ORDER BY part_no ASC, id ASC`, [ids]);
      const byPay = new Map();
      for (const p of jr.rows) {
        const k = Number(p.payment_invoice_id);
        if (!byPay.has(k)) byPay.set(k, []);
        byPay.get(k).push(p);
      }
      for (const r of rows) r.part_payments = byPay.get(Number(r.id)) || [];
    }
  } catch (_) { /* нет таблицы журнала — считаем по графику */ }

  const items = rows.map((x) => {
    // Число позиций: в реестре (price_records) ИЛИ в самой заявке (line_items_json).
    // У черновиков реестра ещё нет — там только line_items_json, и без этого
    // счётчик показывал 0 у свежего счёта, хотя позиции распознаны.
    let lines = Number(x.lines_count) || 0;
    if (!lines && Array.isArray(x.line_items_json)) lines = x.line_items_json.length;
    const base = { ...x };
    delete base.line_items_json;
    // D-576: отдаём телефону то же, что десктопу — метку «Срочный» и дату
    // «согласовать до». Без этих строк телефон не видел баннер СРОЧНО.
    base.is_urgent = x.is_urgent === true || x.initiator_intent === 'urgent';
    base.approval_deadline = x.approval_deadline || null;
    base.has_approval_deadline = !!x.approval_deadline;
    /* V573: пауза и возврат инициатора — телефон рисует плашку и кнопки. */
    base.pause_reason = x.pause_reason || null;
    base.paused_at = x.paused_at || null;
    base.paused_by = x.paused_by || null;
    base.paused_by_name = x.paused_by_name || null;
    base.is_paused = !!(x.pause_reason && String(x.pause_reason).trim());
    base.pause_label = base.is_paused ? ('На паузе: ' + String(x.pause_reason).trim()) : null;
    base.initiator_return_reason = x.initiator_return_reason || null;
    base.initiator_returned_at = x.initiator_returned_at || null;
    base.replaced_by_invoice_id = x.replaced_by_invoice_id || null;
    base.replaces_invoice_id = x.replaces_invoice_id || null;
    // D-561: показываем фактический срок — из заявки, иначе из реестра документов.
    base.due_date = x.due_date || x.payment_due_at || null;
    delete base.payment_due_at;
    /* 04.12.2026: платёжка и записка бухгалтерии. Считаем здесь, чтобы
       мобильная карточка и десктоп показывали одно и то же (у мобилки нет
       своего decoratePayment).
       D-560h (третий аудит 12.12.2026): `paid` здесь учитывал только
       'paid', а наличные/отчёт о расходах — нет. Счёт с
       `payment_status='cash_issued'` считался неоплаченным и попадал в
       «возвращённые». Признак берём из общей `isPaidInvoice`. */
    const paid = isPaidInvoice(x);
    const ppNum = x.pp_number ? String(x.pp_number).trim() : '';
    const ppDt = x.pp_date ? String(x.pp_date).slice(0, 10).split('-').reverse().join('.') : '';
    base.paid_at = x.buh_acted_at || x.pp_date || null;
    base.paid_by_name = x.buh_name || null;
    base.pp_number = x.pp_number || null;
    base.pp_date = x.pp_date || null;
    base.pp_file_name = x.pp_file_name || null;
    base.has_pp_file = !!(x.pp_file_path && String(x.pp_file_path).trim());
    base.has_pp = !!(x.pp_file_path || ppNum || x.payment_doc_id);
    base.pp_file_url = base.has_pp_file ? `/api/payment-invoices/${x.id}/pp-file` : null;
    base.pp_label = (ppNum && ppDt) ? `ПП №${ppNum} от ${ppDt}`
      : (ppNum ? `ПП №${ppNum}` : (ppDt ? `ПП от ${ppDt}` : (base.has_pp_file ? 'Платёжное поручение' : null)));
    base.initiator_buh_note = x.initiator_buh_note || null;
    base.has_initiator_buh_note = !!(x.initiator_buh_note && String(x.initiator_buh_note).trim());
    base.initiator_buh_note_at = x.initiator_buh_note_at || null;
    base.initiator_buh_note_by_name = x.initiator_buh_note_by_name || null;
    base.initiator_buh_note_reply = x.initiator_buh_note_reply || null;
    base.has_initiator_buh_reply = !!(x.initiator_buh_note_reply && String(x.initiator_buh_note_reply).trim());
    /* D-577 (16.12.2026, заказчик): «система видела остаток оплаты например
       50 %». У мобилки своего decoratePayment нет — остаток и части считаем
       здесь той же функцией, что и десктоп, иначе телефон показывал бы
       «оплачен» у счёта с непокрытым остатком. */
    try {
      const partsSvc = require('./payment-parts');
      const sched = partsSvc.parseSchedule(x.payment_schedule);
      if (sched.length) {
        // D-577: журнал платежей подмешан ЗАРАНЕЕ одним запросом на всю пачку
        // (см. attachPartPayments в myInvoices) — здесь только расчёт.
        const plan = partsSvc.paymentPlan(x, Array.isArray(x.part_payments) ? x.part_payments : []);
        base.is_partial = plan.is_partial;
        base.parts = plan.parts.map((p) => ({
          no: p.no, pct: p.pct, amount: p.amount, due_at: p.due_at,
          is_paid: p.is_paid, paid_amount: p.paid || 0,
          pp_number: (p.payment && p.payment.pp_number) || null,
        }));
        base.total_parts = plan.total_parts;
        base.paid_parts = plan.paid_parts;
        base.paid_amount = plan.paid;
        base.remain_amount = plan.remain;
        base.next_part_no = plan.next_part ? plan.next_part.no : null;
        base.parts_label = plan.total_parts
          ? `Оплачено ${plan.paid_parts} из ${plan.total_parts}`
            + (plan.remain > 0
              ? `, остаток ${Number(plan.remain).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₽`
              : '')
          : null;
      } else {
        base.is_partial = false;
        base.parts = [];
      }
    } catch (_) { base.parts = base.parts || []; }
    /* V573: частичные платежи видны инициатору даже если график не сохранён
       (журнал payment_invoice_payments — источник факта денег). */
    base.has_payment_parts = Array.isArray(x.part_payments) && x.part_payments.length > 0;
    if (base.has_payment_parts && !(Number(base.paid_parts) > 0)) {
      base.paid_parts = x.part_payments.length;
      base.paid_amount = x.part_payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
      base.is_partial = true;
    }
    if (base.has_payment_parts && !base.parts_label) {
      base.parts_label = `Оплачено частями: ${base.paid_parts || x.part_payments.length}`;
    }
    // «Ждёт ответа» — вопрос есть, ответа нет и бухгалтерия ещё не прочитала.
    base.buh_note_awaiting = base.has_initiator_buh_note && !base.has_initiator_buh_reply
      && !x.initiator_buh_note_read_at;
    base.paid = paid;
    // D-560: причина возврата — готовая строка для карточки.
    const ret = returnReasonOf(x);
    base.return_reason = ret.reason;
    base.returned_by = ret.by;
    base.returned_at = ret.at;
    /* D-560h (третий L3-аудит 12.12.2026): оплаченный счёт не «возвращён»,
       даже если у него остался `payment_status='rework'` (так бывало после
       старого пути «оплачено → доработка»). `returnReasonOf` для оплаченных
       уже отдаёт пусто; здесь гасим и сам флаг, иначе карточка рисовала
       «Возвращён» с кнопкой «подать заново» у счёта, по которому заплатили. */
    base.is_returned = !paid && (!!ret.reason
      || String(x.status) === 'rejected' || String(x.payment_status) === 'rework');
    /* D-560 (исправлено по итогам L3-сертификации 12.12.2026).
       В первой версии здесь стояло «возврат без причины = счёт возвращён до
       30.11.2026». Это оказалось ЛОЖЬЮ на данных: из 16 «беспричинных» ни один
       не был возвращён до 30.11 — все закрыты 03.12–12.12.2026, а 15 из 16
       вообще никогда не отправлялись (submitted_at IS NULL, doc_registry_id
       IS NULL). Это брошенные черновики, которые закрыл крон, а не возвраты
       человеком. Показывать им «до 30.11.2026» значит выдумывать факт и
       снимать ответственность с системы за свежие молчаливые возвраты.

       Поэтому различаем три случая:
         • причина есть           → показываем текст и автора;
         • причина есть, но её нет → `return_reason_missing` + `return_reason_gap`
                                     = 'never_submitted' | 'legacy' | 'bug';
         • черновик не отправлялся → это НЕ возврат, а авто-закрытие. */
    const neverSubmitted = !x.submitted_at && !x.doc_registry_id;
    base.return_reason_missing = base.is_returned && !ret.reason;
    base.return_reason_gap = base.return_reason_missing
      ? (neverSubmitted ? 'never_submitted' : 'unknown')
      : null;
    base.auto_closed = base.is_returned && neverSubmitted;
    /* D-561 (14.12.2026, заказчик): «в карточках мои заявки для ОБС-счетов
       баннер ОБС + кнопка скачать ворд/пдф письма». Признак и письмо отдаём
       здесь, потому что мобилка своего decoratePayment не имеет и берёт поля
       ровно из этого ответа. */
    base.is_obs = x.payment_source === 'obs'
      || x.dir_payment_source === 'obs'
      || x.initiator_obs_wanted === true;
    base.obs_letter_doc_id = x.obs_letter_doc_id || null;
    base.has_obs_letter = !!x.obs_letter_doc_id;
    base.obs_letter_status = x.obs_letter_status || null;
    try { Object.assign(base, require('../lib/prev-approval').prevApprovalOf(x)); } catch (_) { /* не блокируем список */ }
    /* D-574 (14.12.2026, заказчик): инициатор видел «Вид расхода: не указан»
       при выбранном объекте работ. `spend_kind` у счёта из мастера пуст, а
       объект есть в `work_id`/`work_title`. Отдаём готовую подпись с сервера —
       один расчёт для десктопа и телефона, фронт больше не догадывается. */
    let spend = null;
    try {
      const { spendLabel } = require('../lib/spend-label');
      spend = spendLabel({
        spend_kind: x.spend_kind || null,
        dept_code: x.dept_code || null,
        work_title: x.work_title || null,
        work_id: x.work_id || x.registry_work_id || null,
      });
    } catch (_) { /* подпись не критична для списка */ }
    return {
      ...base,
      stage: stageOf(x),
      spend,
      work_title: x.work_title || null,
      lines_count: lines,
      is_mine: Number(x.created_by) === Number(userId)
    };
  });
  // D-559: цвет срока по рабочим дням — инициатор видит, когда платить.
  try {
    const bdays = require('../lib/business-days');
    for (const it of items) {
      const t = await bdays.toneForRow(db, it);
      it.due_tone = t.tone;
      it.due_label = t.label;
    }
  } catch (e) {
    console.warn('[my-invoices] тон срока: ' + (e && e.message));
  }

  // KPI — те же пять плиток, что на десктопе (procurement-page.js:1802-1842),
  // чтобы мобильная шапка и десктопная считали одинаково.
  const sum = (arr) => arr.reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const byCode = (code) => items.filter((x) => x.stage.code === code);
  // ВАЖНО: плитки «Срочные» здесь сознательно нет. Поле `initiator_intent='urgent'`
  // читается в трёх местах (approval.js:427, approvalService.js:1315,
  // procurement-page.js:1799), но НЕ выставляется нигде при создании счёта —
  // на проде 0 из 41. Считать по нему KPI значило бы рисовать всегда ноль.
  const kpi = {
    total: items.length,
    total_sum: Math.round(sum(items) * 100) / 100,
    dir: byCode('dir').length,
    dir_sum: Math.round(sum(byCode('dir')) * 100) / 100,
    buh: byCode('buh').length,
    buh_sum: Math.round(sum(byCode('buh')) * 100) / 100,
    paid: byCode('paid').length,
    paid_sum: Math.round(sum(byCode('paid')) * 100) / 100,
    rejected: byCode('rejected').length,
    draft: byCode('draft').length,
    expired: byCode('expired').length
  };
  // D-560: возвраты директора и бухгалтерии — одним счётчиком. Плитка нужна
  // и инициатору, и директору: сейчас на мобиле нет отдельного фильтра.
  kpi.returned = byCode('rejected').length + byCode('rework').length;
  kpi.returned_sum = Math.round(
    (sum(byCode('rejected')) + sum(byCode('rework'))) * 100) / 100;

  /* D-560b (L3-верификация 12.12.2026): плитки считались по ЗАГРУЖЕННЫМ строкам,
     а выборка обрезана лимитом. На клоне это давало «Всего 200» при 270 счётах,
     «Черновики 0» при 9 реальных (черновики стоят последними в ORDER BY и в
     лимит не попадают) и «Возвращено 33» при 37. Цифра в шапке обязана
     совпадать с реальностью, поэтому точные значения берём из SQL — тем же
     правилом приоритета, что и stageOf(), иначе счётчики разойдутся с карточками. */
  try {
    const acc = await countByStage(db, user, { all: wantAll });
    Object.assign(kpi, acc);
  } catch (e) {
    // Подсчёт не критичен для списка: при сбое остаются значения по выборке.
    console.warn('[my-invoices] точный KPI не посчитан:', e && e.message);
  }

  return { items, total: kpi.total, kpi, scope: wantAll ? 'all' : 'mine' };
}

/**
 * D-560b (L3-верификация 12.12.2026): ТОЧНЫЕ счётчики плиток.
 *
 * `myInvoices` отдаёт строки с лимитом, поэтому `items.length` и подсчёт по
 * массиву занижают цифры в шапке: на клоне «Всего» показывало 200 при 270
 * счетах, «Черновики» — 0 при 9 (черновики последние в ORDER BY и в лимит не
 * попадают), «Возвращено» — 33 при 37. Плитка обязана совпадать с реальностью.
 *
 * CASE повторяет приоритет `stageOf()` один в один — иначе счётчик разойдётся
 * с тем, что видно в карточках (ровно этот класс расхождения и ловили).
 */
async function countByStage(db, user, opts = {}) {
  const role = String((user && user.role) || '');
  const privileged = seesAllInvoices(role);
  const params = [];
  const conds = [];
  if (!(opts.all && privileged)) {
    params.push(user && user.id);
    conds.push(`pi.created_by = $${params.length}`);
  }
  const where = conds.length ? ' WHERE ' + conds.join(' AND ') : '';
  const { rows } = await db.query(
    `SELECT
       count(*)::int AS total,
       COALESCE(SUM(st.amount), 0) AS total_sum,
       count(*) FILTER (WHERE st.code = 'dir')::int AS dir,
       COALESCE(SUM(st.amount) FILTER (WHERE st.code = 'dir'), 0) AS dir_sum,
       count(*) FILTER (WHERE st.code = 'buh')::int AS buh,
       COALESCE(SUM(st.amount) FILTER (WHERE st.code = 'buh'), 0) AS buh_sum,
       count(*) FILTER (WHERE st.code = 'paid')::int AS paid,
       COALESCE(SUM(st.amount) FILTER (WHERE st.code = 'paid'), 0) AS paid_sum,
       count(*) FILTER (WHERE st.code = 'rejected')::int AS rejected,
       count(*) FILTER (WHERE st.code = 'draft')::int AS draft,
       count(*) FILTER (WHERE st.code = 'expired')::int AS expired,
       count(*) FILTER (WHERE st.code IN ('rejected','rework'))::int AS returned,
       COALESCE(SUM(st.amount) FILTER (WHERE st.code IN ('rejected','rework')), 0) AS returned_sum
    FROM (
       SELECT pi.amount,
              CASE
                /* D-560h: оплаченный счёт — «paid», даже если у него остался
                   payment_status='rework'. Иначе счёт попадал в «Возвращено»
                   и в карточке предлагался «подать заново» по оплаченному. */
                WHEN pi.status = 'paid' THEN 'paid'
                WHEN COALESCE(pi.payment_status,'') IN
                     ('paid','cash_issued','cash_received','expense_reported') THEN 'paid'
                WHEN pi.pp_number IS NOT NULL OR pi.pp_date IS NOT NULL
                     OR pi.payment_doc_id IS NOT NULL THEN 'paid'
                WHEN pi.status = 'awaiting_dir' THEN 'dir'
                WHEN pi.status = 'awaiting_invoice' THEN 'invoice'
                WHEN pi.status = 'rejected' THEN 'rejected'
                WHEN pi.payment_status = 'rework' THEN 'rework'
                /* D-560i: возврат директора — это status='rework' без
                   payment_status. Без этой строки такой счёт попадал в
                   'other', и плитка «Возвращено» была меньше реестра. */
                WHEN pi.status = 'rework' THEN 'rework'
                WHEN pi.status IN ('expired','archived') THEN 'expired'
                WHEN pi.status = 'pending_payment' THEN 'buh'
                WHEN pi.status = 'draft' THEN 'draft'
                ELSE 'other'
              END AS code
         FROM payment_invoices pi${where}
     ) st`, params);
  const r = rows[0] || {};
  const money = (v) => Math.round((Number(v) || 0) * 100) / 100;
  return {
    total: Number(r.total) || 0,
    total_sum: money(r.total_sum),
    dir: Number(r.dir) || 0,
    dir_sum: money(r.dir_sum),
    buh: Number(r.buh) || 0,
    buh_sum: money(r.buh_sum),
    paid: Number(r.paid) || 0,
    paid_sum: money(r.paid_sum),
    rejected: Number(r.rejected) || 0,
    draft: Number(r.draft) || 0,
    expired: Number(r.expired) || 0,
    returned: Number(r.returned) || 0,
    returned_sum: money(r.returned_sum),
  };
}

/**
 * D-560b (L3-верификация 12.12.2026): ТОЧНОЕ число возвращённых счетов.
 *
 * `myInvoices(..., {returned:true})` ограничен лимитом (сейчас 500, раньше 200),
 * и при большом объёме `items.length` занижает итог — из-за этого плитка
 * «Возвращено» показывала 33 при реальных 37. Здесь считаем COUNT(*) по тому же
 * условию видимости, без выборки строк.
 *
 * D-560i (четвёртый L3-аудит 12.12.2026) — два расхождения с самим списком:
 *   1) оплаченные счета с `payment_status='rework'` считались возвращёнными:
 *      плитка «Возвращено» показывала 40 при 37 строках в реестре. Условие
 *      теперь буква в букву как в `myInvoices({returned:true})`;
 *   2) `opts.all` игнорировался: директор/бухгалтерия видели в списке возвраты
 *      всей компании, а в плитке — только свои. Параметр прокинут снаружи.
 */
async function countReturned(db, user, opts = {}) {
  const role = String((user && user.role) || '');
  const privileged = seesAllInvoices(role);
  const params = [];
  const conds = [`((pi.status IN ('rejected','rework') OR pi.payment_status = 'rework')
      AND pi.status <> 'paid'
      AND COALESCE(pi.payment_status,'') NOT IN ('paid','cash_issued','cash_received','expense_reported')
      AND pi.pp_number IS NULL AND pi.pp_date IS NULL AND pi.payment_doc_id IS NULL)`];
  if (!(opts.all && privileged)) {
    params.push(user && user.id);
    conds.push(`pi.created_by = $${params.length}`);
  }
  const { rows } = await db.query(
    `SELECT count(*)::int AS n, COALESCE(SUM(pi.amount), 0) AS s
       FROM payment_invoices pi
      WHERE ${conds.join(' AND ')}`, params);
  return {
    total: Number(rows[0] && rows[0].n) || 0,
    total_sum: Math.round((Number(rows[0] && rows[0].s) || 0) * 100) / 100,
  };
}

module.exports = { myInvoices, countReturned, seesAllInvoices, stageOf, returnReasonOf, isPaidInvoice };
