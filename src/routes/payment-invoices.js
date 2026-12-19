'use strict';

/**
 * payment_invoices — standalone ТО + волна из закупки.
 * DIR/BUH работают здесь / в #/approval-payment, не в модалке заявки.
 */

const path = require('path');
const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const paymentMail = require('../services/payment-mail');
const { createNotification } = require('../services/notify');
const { stampExpiry } = require('../services/doc-approval-ttl');
const { normalizeUploadUrl, uploadFsPath } = require('../utils/upload-url');
const { enrichCatalogFromLines } = require('../services/catalog-from-invoice');
const itemsCheck = require('../services/invoice-items-check');
const {
  hasPaymentFacts,
  hasInvoiceMoney,
  isInvoicePaused,
} = require('../services/approvalService');

const DIR_ROLES = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
// D-369 (23.10.2026): заказчик попросил «Мои заявки» на мобильном ДЛЯ ВСЕХ
// ролей, у кого страница есть на десктопе. Проверка на проде показала: эти роли
// получали 403 на каждом шаге мастера (создание черновика, отправка, скан) —
// кнопка «Загрузить счёт» у офис-менеджера всегда давала «Недостаточно прав»,
// хотя живые счета в базе у неё есть (заводила через Doc Hub).
// Правило: кто видит раздел «Мои заявки» — тот может подать счёт.
// WAREHOUSE добавлен: склад закупает расходники и обязан уметь это с телефона.
const CREATE_ROLES = ['PROC', 'ADMIN', 'PM', 'HEAD_PM', 'HEAD_TO', 'TO',
  'OFFICE_MANAGER', 'WAREHOUSE', 'BUH', ...DIR_ROLES];
const BUH_ROLES = ['BUH', 'ADMIN'];
// Роли, которым доступен файл счёта. OFFICE_MANAGER и WAREHOUSE добавлены по той
// же причине: иначе человек не может открыть скан СВОЕГО ЖЕ счёта (403).
const FILE_ROLES = [...new Set([...DIR_ROLES, ...BUH_ROLES, 'PROC', 'PM', 'HEAD_PM', 'HEAD_TO', 'TO',
  'OFFICE_MANAGER', 'WAREHOUSE'])];

/**
 * D-369: допустимые ставки НДС по НК РФ.
 *
 * Вынесено из обработчика в общий хелпер, потому что проверка нужна в НЕСКОЛЬКИХ
 * местах. В первой версии она стояла только в `PATCH /:id`, и `POST /` с
 * `vat_rate=12345` отдавал 500 («внутренняя ошибка») вместо понятного 400:
 * колонка `numeric(6,2)`, значение не влезало, а пользователь не понимал, что
 * не так. Любой импорт со ставкой 18 % (старые бумаги) попадал в ту же яму.
 *
 * @returns {object|null} тело ошибки для 400 или null, если ставка допустима
 */
const VALID_VAT_RATES = [0, 5, 7, 10, 20, 22];
function validateVatRate(v) {
  if (v === undefined || v === null || v === '') return null; // «без НДС» — законно
  const n = Number(v);
  if (!Number.isFinite(n) || !VALID_VAT_RATES.includes(n)) {
    return {
      error: 'Недопустимая ставка НДС',
      hint: 'Разрешены: 0, 5, 7, 10, 20, 22 (или пусто — без НДС)',
      allowed: VALID_VAT_RATES
    };
  }
  return null;
}

function num(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

function statusLabel(status, paymentStatus, payTiming, pauseReason) {
  // V573: пауза — флаг поверх статуса, подпись отдельная.
  if (pauseReason && String(pauseReason).trim()) return 'На паузе';
  // D-316: черновик инициатора — ещё НЕ отправлен директору.
  if (status === 'draft') return 'Черновик';
  if (status === 'paid' || paymentStatus === 'paid') return 'Оплачен';
  if (status === 'rejected') return 'Отклонён';
  if (status === 'rework') return 'На доработке';
  // V554: заявка согласована, ждёт счёт — в бух не уходит.
  if (status === 'awaiting_invoice') return 'Ждёт счёт';
  if (paymentStatus === 'pending_payment' || status === 'pending_payment') {
    return payTiming === 'deferred' ? 'Одобрен, ждёт даты оплаты' : 'Ожидает оплаты';
  }
  if (status === 'awaiting_dir') return 'Ожидает директора';
  if (status === 'archived') return 'В архиве';
  return status || '—';
}

/** Нормализация имени контрагента для сравнения при подмене. */
function normSupplierName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/['"`«»]/g, '')
    .replace(/\b(ооо|оао|ао|зао|пао|ип|общество с ограниченной ответственностью)\b/gi, '')
    .replace(/[^a-zа-яё0-9]/gi, '')
    .trim();
}

function sameCounterparty(oldPay, newFields) {
  const oldSid = oldPay.supplier_id != null ? Number(oldPay.supplier_id) : null;
  const newSid = newFields.supplier_id != null && newFields.supplier_id !== '' ? Number(newFields.supplier_id) : null;
  const oldInn = String(oldPay.counterparty_inn || '').replace(/\D/g, '');
  const newInn = String(newFields.counterparty_inn || newFields.inn || '').replace(/\D/g, '');
  const a = normSupplierName(oldPay.supplier_name);
  const b = normSupplierName(newFields.supplier_name || newFields.counterparty_name);
  if (oldInn.length >= 10 && newInn.length >= 10) {
    if (oldInn !== newInn) return false;
    return true;
  }
  if (oldSid && newSid) {
    if (oldSid !== newSid) return false;
    if (a && b && a !== b) return false;
    return true;
  }
  return !!(a && b && a === b);
}

function amountWithin15(oldAmount, newAmount) {
  const oldA = Number(oldAmount) || 0;
  const newA = Number(newAmount) || 0;
  if (!(newA > 0)) return false;
  if (!(oldA > 0)) return false;
  return newA <= oldA * 1.15 + 0.01;
}

/** Метаданные строки реестра для PI (заявка vs счёт). */
async function registryMetaForPay(db, pay) {
  if (!pay) return null;
  const id = pay.doc_registry_id;
  if (!id) {
    const byPi = await db.query(
      `SELECT id, package_type, request_kind, request_route, request_terms, request_period,
              request_linked_doc_id, invoice_number, invoice_date
         FROM doc_registry
        WHERE payment_invoice_id=$1 AND deleted_at IS NULL
        ORDER BY (package_type='request') DESC, id DESC LIMIT 1`,
      [pay.id]).catch(() => ({ rows: [] }));
    return byPi.rows[0] || null;
  }
  const r = await db.query(
    `SELECT id, package_type, request_kind, request_route, request_terms, request_period,
            request_linked_doc_id, invoice_number, invoice_date
       FROM doc_registry WHERE id=$1 AND deleted_at IS NULL`, [id]).catch(() => ({ rows: [] }));
  return r.rows[0] || null;
}

async function ensureUploadDir() {
  const dir = path.join(process.cwd(), 'uploads', 'payment-invoices');
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

/**
 * V544: удалить скан черновика с диска.
 *
 * Зачем: при удалении записи файл оставался в `uploads/payment-invoices` навсегда
 * (за 2 месяца накопились сотни «мёртвых» сканов, которые никто не откроет).
 *
 * Безопасность: удаляем ТОЛЬКО внутри `uploads/payment-invoices` и только
 * регулярные файлы. Путь приходит из БД, но проверяем границу всё равно —
 * иначе подделанная запись (`../../.env`) снесла бы чужой файл.
 * Ошибка удаления НЕ валит запрос: запись из очереди должна исчезнуть в любом случае.
 *
 * @returns {Promise<boolean>} true, если файл реально удалён
 */
async function removeInvoiceFile(filePath) {
  const raw = String(filePath || '').trim();
  if (!raw) return false;
  try {
    const { uploadFsPath } = require('../utils/upload-url');
    const full = uploadFsPath(raw);
    if (!full) return false;
    const base = path.resolve(process.cwd(), 'uploads', 'payment-invoices');
    const abs = path.resolve(full);
    if (abs !== base && !abs.startsWith(base + path.sep)) return false; // выход за пределы
    const st = await fsp.lstat(abs).catch(() => null);
    if (!st || !st.isFile()) return false;
    await fsp.unlink(abs);
    return true;
  } catch (_) {
    return false;
  }
}

async function buildLineItemsFromImport(db, procurementId, importId) {
  const { rows } = await db.query(
    `SELECT pi.id, pi.name, pi.quantity, pi.unit_price, pi.total_price
     FROM procurement_items pi
     WHERE pi.procurement_id=$1 AND pi.invoice_import_id=$2
       AND COALESCE(pi.item_status,'pending')<>'cancelled'
     ORDER BY pi.id`,
    [procurementId, importId]
  );
  return rows.map(r => ({
    item_id: r.id,
    name: r.name,
    qty: num(r.quantity),
    unit_price: num(r.unit_price),
    total: num(r.total_price)
  }));
}

async function createFromProcurementWave(db, {
  procurementId, importId, actorId, basisText, payTiming
}) {
  const pack = await db.query(
    `SELECT ii.*, pr.work_id, pr.title AS proc_title
     FROM procurement_invoice_imports ii
     JOIN procurement_requests pr ON pr.id = ii.procurement_id
     WHERE ii.id=$1 AND ii.procurement_id=$2`,
    [importId, procurementId]
  );
  const imp = pack.rows[0];
  if (!imp) throw Object.assign(new Error('Счёт не найден'), { statusCode: 404 });

  const filePath = normalizeUploadUrl(imp.file_path);
  if (!filePath) {
    throw Object.assign(new Error('Сначала загрузите файл счёта'), { statusCode: 400 });
  }

  const existing = await db.query(
    `SELECT id FROM payment_invoices WHERE invoice_import_id=$1 AND status NOT IN ('rejected') LIMIT 1`,
    [importId]
  );
  if (existing.rows[0]) return existing.rows[0];

  const lines = await buildLineItemsFromImport(db, procurementId, importId);
  const amount = num(imp.total_sum) || lines.reduce((s, l) => s + (l.total || l.unit_price * l.qty), 0);
  const basis = basisText || `Закупка #${procurementId}${imp.proc_title ? ': ' + imp.proc_title : ''}`;
  const timing = payTiming === 'deferred' ? 'deferred' : 'immediate';

  const { rows } = await db.query(
    `INSERT INTO payment_invoices(
       status, supplier_name, supplier_id, amount, due_date, file_path, file_name,
       basis_type, basis_text, work_id, procurement_id, invoice_import_id,
       line_items_json, requires_payment, created_by, pay_timing
     ) VALUES(
       'awaiting_dir', $1, $2, $3, NULL, $4, $5,
       'work', $6, $7, $8, $9,
       $10::jsonb, true, $11, $12
     ) RETURNING *`,
    [
      imp.supplier_name || null,
      imp.supplier_id || null,
      amount,
      filePath,
      imp.file_name || null,
      basis,
      imp.work_id || null,
      procurementId,
      importId,
      JSON.stringify(lines),
      actorId,
      timing
    ]
  );
  // V398: TTL согласования директора (72ч) — на каждую новую заявку.
  if (rows[0] && rows[0].status === 'awaiting_dir') {
    try { await stampExpiry(db, rows[0].id); } catch (_) { /* не критично */ }
  }
  return rows[0];
}

async function afterPaid(db, payment) {
  if (payment.invoice_import_id) {
    await db.query(
      `UPDATE procurement_invoice_imports SET approval_status='paid', paid_at=NOW() WHERE id=$1`,
      [payment.invoice_import_id]
    );
  }
  if (payment.procurement_id) {
    const open = await db.query(
      `SELECT COUNT(*)::int n FROM procurement_invoice_imports
       WHERE procurement_id=$1 AND approval_status IN ('draft','pm_returned','awaiting_pm','pm_approved','awaiting_dir','dir_approved')`,
      [payment.procurement_id]
    );
    const uncovered = await db.query(
      `SELECT COUNT(*)::int n FROM procurement_items
       WHERE procurement_id=$1 AND parent_item_id IS NULL AND COALESCE(item_status,'pending')<>'cancelled'
         AND invoice_import_id IS NULL`,
      [payment.procurement_id]
    );
    if (open.rows[0].n === 0 && uncovered.rows[0].n === 0) {
      await db.query(
        `UPDATE procurement_requests SET status='paid', updated_at=NOW() WHERE id=$1 AND status NOT IN ('delivered','closed','partially_delivered')`,
        [payment.procurement_id]
      );
    }
  }
  let docRow = null;
  try {
    const { upsertFromPaymentInvoice } = require('../services/doc-registry-upsert');
    docRow = await upsertFromPaymentInvoice(db, payment);
  } catch (e) {
    console.warn('[payment-invoices] doc_registry upsert:', e && e.message);
  }
  await autoWorkExpense(db, payment, docRow);
  // V544 (03.12.2026): офисный счёт должен попадать в реестр офисных расходов
  // СРАЗУ при оплате, а не «когда кто-нибудь откроет карточку реестра».
  // Раньше ensureOfficeExpenseForDoc вызывался только из PUT карточки —
  // оплата из очереди оставляла офисный расход невидимым для отчётов.
  await autoOfficeExpense(db, payment, docRow);
  return docRow;
}

/**
 * V544: завести офисный расход для оплаченного счёта (spend_kind='office').
 * Логика создания живёт в doc-registry.js::ensureOfficeExpenseForDoc —
 * дублировать её нельзя (разъедется категория и дубль-гард).
 */
async function autoOfficeExpense(db, payment, docRow) {
  if (!payment || !docRow || !docRow.id) return null;
  const sk = String(payment.spend_kind || docRow.spend_kind || '');
  if (sk !== 'office') return null;
  if (docRow.office_expense_id) return docRow.office_expense_id;
  if (docRow.work_id) return null;      // расход по объекту — не офисный
  try {
    const { ensureOfficeExpenseForDoc } = require('../services/office-expense-for-doc');
    const id = await ensureOfficeExpenseForDoc(db, null, docRow, payment.buh_id || payment.created_by);
    if (id) console.log(`[payment-invoices] офисный расход #${id} по счёту #${payment.id}`);
    return id;
  } catch (e) {
    // Оплата уже прошла — откатывать нельзя. Фиксируем и идём дальше.
    console.warn('[payment-invoices] auto office_expense:', e && e.message);
    return null;
  }
}

/**
 * E5 (21.09.2026, D-236). «Оплатили → расход у проекта» раньше требовало ручного шага:
 * после оплаты счёта в расходах работы (`work_expenses`) ничего не появлялось, хотя реестр
 * карточку уже получал. Здесь досоздаём расход, если счёт привязан к работе.
 *
 * Идемпотентность — на стороне `insertWorkExpense`: upsert по (`source_table`, `source_key`)
 * = ('payment_invoices', '<id>'), плюс unique-индекс V071:20. Повторное срабатывание
 * `afterPaid` (например, ре-подтверждение оплаты) обновит ту же строку, а не создаст вторую.
 * Умышленно НЕ трогаем расход, если по этой карточке реестра он уже заведён вручную
 * (`doc_registry.work_expense_id`) — ручная запись главнее, у неё своя категория.
 */
async function autoWorkExpense(db, payment, docRow) {
  // V544 (03.12.2026): гейт по ВИДУ расхода, а не только по наличию work_id.
  // У заявок до D-368 вид расхода в реестр не переносился, и `work_id` мог
  // остаться от прежнего выбора: офисный/складской счёт создавал расход
  // в стройке. Считаем «работой» только явный spend_kind='work' (или пустой —
  // тогда ведём себя как раньше, чтобы не потерять исторические заявки).
  const sk = String(payment && payment.spend_kind || '').trim();
  const isWorkExpense = (sk === '' || sk === 'work');
  if (!payment || !payment.work_id || !isWorkExpense) {
    // D-333 (заказчик 21.10.2026): раньше здесь был МОЛЧАЛИВЫЙ `return null` —
    // счёт оплачивался, расход в проект не создавался и нигде не подсвечивался.
    // Теперь помечаем карточку реестра неполной с понятной причиной, чтобы
    // инициатор дозаполнил объект, и расход не потерялся.
    // V544: для не-work видов метку НЕ ставим — им объект не нужен по правилам
    // реестра, иначе офисный счёт горит синим без причины (класс D-238).
    if (isWorkExpense) {
      try {
        if (docRow && docRow.id) {
          await db.query(
            `UPDATE doc_registry
                SET is_incomplete = true,
                    incomplete_reasons = (SELECT array_agg(DISTINCT x) FROM unnest(
                      COALESCE(incomplete_reasons,'{}'::text[]) || ARRAY['no_work_for_expense']) AS x)
              WHERE id=$1 AND work_id IS NULL`, [docRow.id]);
        }
      } catch (_) { /* пометка не должна ломать оплату */ }
    }
    return null;
  }
  if (docRow && docRow.work_expense_id) return docRow.work_expense_id; // ручная запись уже есть
  try {
    const { insertWorkExpense } = require('../services/work-expense-writer');

    // D-328 (заказчик 21.10.2026): «проверь, что все счета идут в расходы по
    // проектам, сверяясь с дублями, чтобы не занести два раза одно и то же».
    //
    // Защита по source_key ловит только ПОВТОР того же счёта. Но на проде нашлись
    // 4 пары, где по ОДНОМУ счёту в реестре есть ДВЕ строки (разные id, напр.
    // #505 и #506, счет №5560) — каждая даёт свой source_key, и расход
    // создавался дважды: 166 398 ₽ лишних. Поэтому перед вставкой проверяем
    // «уже есть расход по этому объекту с тем же номером документа и суммой».
    const invNo = docRow && docRow.invoice_number ? String(docRow.invoice_number).trim() : '';
    const amt = num(payment.amount);
    if (invNo && amt > 0) {
      const dup = await db.query(
        `SELECT id FROM work_expenses
          WHERE work_id = $1
            AND lower(trim(coalesce(doc_number,''))) = lower($2)
            AND abs(amount - $3) < 0.01
            AND COALESCE(status,'') <> 'rejected'
          LIMIT 1`,
        [payment.work_id, invNo, amt]
      );
      if (dup.rows[0]) {
        // Расход уже есть — связываем карточку с ним, второй не создаём.
        if (docRow && docRow.id) {
          await db.query(
            `UPDATE doc_registry SET work_expense_id=$2, updated_at=NOW()
              WHERE id=$1 AND work_expense_id IS NULL`, [docRow.id, dup.rows[0].id]);
        }
        return dup.rows[0].id;
      }
    }
    // V544 (03.12.2026): при пустом номере счёта («no_invoice_number») проверка
    // выше не срабатывает вовсе — и повторная оплата того же счёта давала ВТОРОЙ
    // расход по объекту. Добавляем фолбэк: тот же объект + та же сумма + та же дата.
    if (amt > 0) {
      const since = payment.buh_acted_at
        ? String(payment.buh_acted_at).slice(0, 10)
        : new Date().toISOString().slice(0, 10);
      const dup2 = await db.query(
        `SELECT id FROM work_expenses
          WHERE work_id = $1
            AND abs(amount - $2) < 0.01
            AND COALESCE(status,'') <> 'rejected'
            AND date = $3::date
            AND COALESCE(source_table,'') = 'doc_registry'
          LIMIT 1`,
        [payment.work_id, amt, since]
      );
      if (dup2.rows[0]) {
        if (docRow && docRow.id) {
          await db.query(
            `UPDATE doc_registry SET work_expense_id=$2, updated_at=NOW()
              WHERE id=$1 AND work_expense_id IS NULL`, [docRow.id, dup2.rows[0].id]);
        }
        return dup2.rows[0].id;
      }
    }

    // ЕДИНЫЙ ключ расхода по счёту (expense-dedup-object, 17.10.2026): до этого
    // link-expense писал 'doc_registry:<id>', а здесь — '<payId>' → один счёт давал
    // ДВА расхода по объекту. Когда есть карточка реестра — ключ по её id.
    const dedupKey = docRow && docRow.id ? `invoice:${docRow.id}` : `payment:${payment.id}`;
    /* D-577 (16.12.2026): у счёта, оплаченного ЧАСТЯМИ, расход по объекту
       должен появиться на сумму ОПЛАЧЕННОЙ части, а не всего счёта. Иначе
       себестоимость объекта завышается на неоплаченный остаток — ровно та
       ошибка, которую чинили руками 16.12.2026 по счёту № 136 (741 150 вместо
       370 575). Сумму берём из журнала платежей; если журнала нет — сумму счёта. */
    let expenseAmount = num(payment.amount);
    try {
      const partsSvc = require('../services/payment-parts');
      const journal = await partsSvc.listPartPayments(db, payment.id);
      if (journal.length) {
        const paid = journal.reduce((s, p) => s + (Number(p.amount) || 0), 0);
        if (paid > 0) expenseAmount = Math.round(paid * 100) / 100;
      }
    } catch (_) { /* журнала нет — считаем как раньше */ }
    // Категория по умолчанию — «материалы (безнал)»: счёт поставщику. Это ВИД расхода, а не основание
    // (основание — work_id, см. блок G). Бухгалтер правит категорию в расходах, если закупка иная.
    //
    // НДС (V443, 27.10.2026): до этого вызова НДС из счёта НЕ передавался вовсе —
    // по базе из 1177 связанных расходов вычет 549 тыс. из 33,2 млн, то есть
    // 32,6 млн ₽ входящего НДС просто не доезжало до отчёта и прибыль по объектам
    // была занижена.
    //
    // ВАЖНО (правка по ревью верификатора 27.10.2026): НДС берём ИЗ ЗАЯВКИ
    // (`payment.vat_amount` / `vat_rate` / `amount_net`), а карточку реестра —
    // только как запасной источник. Причина: `upsertFromPaymentInvoice`
    // создаёт карточку с `vat_amount=0, has_vat=false, amount_net=gross`
    // (см. src/services/doc-registry-upsert.js:102-107) — там НДС заведомо
    // обнулён. Читать НДС из карточки означало терять его так же, как до правки.
    const vat = require('../services/vat-calc');
    const payVat = vat.money(payment.vat_amount);
    const payNet = payment.amount_net != null ? vat.money(payment.amount_net) : null;
    const payRate = vat.normalizeRate(payment.vat_rate);
    const docVat = docRow ? vat.money(docRow.vat_amount) : 0;
    const docNet = docRow && docRow.amount_net != null ? vat.money(docRow.amount_net) : null;
    const docRate = docRow ? vat.normalizeRate(docRow.vat_rate) : null;

    // Приоритет: заявка → карточка реестра → НДС неизвестен (не выдумываем).
    const usePay = payVat > 0;
    const useDoc = !usePay && docVat > 0;
    const hasVat = usePay || useDoc;
    const fullVatAmount = usePay ? payVat : (useDoc ? docVat : null);
    const fullVatNet = usePay ? payNet : (useDoc ? docNet : null);
    const vatRate = usePay ? payRate : (useDoc ? docRate : null);

    /* D-577: расход — на оплаченную часть, значит и НДС к вычету берём
       ПРОПОРЦИОНАЛЬНО оплаченному. Иначе по счёту, оплаченному на 50 %,
       в вычет ушёл бы весь НДС, и прибыль по объекту была бы занижена. */
    const grossFull = num(payment.amount) || 0;
    const paidRatio = grossFull > 0 ? Math.min(expenseAmount / grossFull, 1) : 1;
    const vatAmount = hasVat && fullVatAmount != null
      ? Math.round(fullVatAmount * paidRatio * 100) / 100 : null;
    const vatNet = hasVat && fullVatNet != null
      ? Math.round(fullVatNet * paidRatio * 100) / 100 : null;

    const expense = await insertWorkExpense(db, {
      work_id: payment.work_id,
      category: 'materials',
      subcategory: 'other',
      amount: expenseAmount,
      date: payment.buh_acted_at ? String(payment.buh_acted_at).slice(0, 10) : new Date().toISOString().slice(0, 10),
      description: `Оплата счёта #${payment.id}${payment.supplier_name ? ': ' + payment.supplier_name : ''}`,
      supplier: payment.supplier_name || null,
      doc_number: docRow && docRow.invoice_number ? docRow.invoice_number : null,
      // НДС из счёта — чтобы вычет попал в финансовый отчёт.
      vat_rate: hasVat ? vatRate : null,
      vat_amount: hasVat ? vatAmount : null,
      amount_ex_vat: hasVat ? (vatNet != null ? vatNet : vat.money(expenseAmount - vatAmount)) : null,
      // База: сумма заявки — это сумма к оплате (с НДС), как и amount_gross в реестре.
      vat_basis: hasVat ? 'gross' : null,
      payment_method: 'bank',
      source_table: 'doc_registry',
      source_id: docRow && docRow.id ? docRow.id : null,
      source_key: dedupKey,
      created_by: payment.buh_id || payment.dir_approved_by || payment.created_by || null
    });
    if (docRow && docRow.id && expense && expense.id) {
      await db.query(
        `UPDATE doc_registry SET work_expense_id=$2, updated_at=NOW() WHERE id=$1 AND work_expense_id IS NULL`,
        [docRow.id, expense.id]
      );
    }
    return expense && expense.id;
  } catch (e) {
    // Оплата уже состоялась и откатывать её из-за ошибки расхода нельзя — фиксируем и идём дальше.
    console.warn('[payment-invoices] auto work_expense:', e && e.message);
    return null;
  }
}

/**
 * D-378: перенести выбор директора «как платим» на строку реестра и,
 * если выбран ОБС, поставить генерацию письма в фон.
 *
 * Почему в фоне. Генерация PDF — это puppeteer + рендер страницы, секунды.
 * Директор не должен ждать. Поэтому в реестре сразу ставится
 * `obs_letter_status='generating'`, UI показывает серую плашку
 * «Формируется…», а по завершении статус станет 'ready' или 'failed'.
 *
 * @param {object} db — pg
 * @param {object} fastify — для logger и повторного db
 * @param {object} pay — заявка payment_invoices
 * @param {string} paySrc — 'regular' | 'obs'
 * @param {object} actor — req.user
 * @param {object} result — ответ applyDecision (может содержать docId)
 */
async function applyPaymentSourceToRegistry(db, fastify, pay, paySrc, actor, result) {
  try {
    // Строка реестра могла быть создана внутри applyDecision (ensureRegistryDoc).
    let docId = (result && result.docId) || pay.doc_registry_id;
    if (!docId) {
      const r = await db.query(
        `SELECT id FROM doc_registry WHERE payment_invoice_id=$1 AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`,
        [pay.id]);
      docId = r.rows[0] && r.rows[0].id;
    }
    if (!docId) return;

    // D-378 (дефект от верификатора 25.10.2026): здесь не было ни аудита, ни
    // защиты от повторной генерации. Два вызова dir-approve (или повторный
    // клик) запускали ДВА Chrome на один документ и плодили письма.
    //
    // Теперь переход в 'generating' — атомарный: UPDATE с условием
    // «письма ещё нет и генерация не идёт». Если строка не обновилась,
    // значит письмо уже готово или собирается — второй раз не запускаем.
    const claim = await db.query(
      `UPDATE doc_registry
          SET payment_source=$2,
              obs_letter_status = CASE WHEN $2 = 'obs' THEN 'generating' ELSE 'none' END,
              updated_by=$3, updated_at=NOW()
        WHERE id=$1
          AND ($2 <> 'obs'
               OR (
                    COALESCE(obs_letter_status, 'none') <> 'generating'
                    AND (
                      COALESCE(obs_letter_doc_id, 0) = 0
                      OR NOT EXISTS (
                           SELECT 1 FROM doc_registry l
                            WHERE l.id = doc_registry.obs_letter_doc_id
                              AND l.deleted_at IS NULL
                         )
                    )
                  ))
        RETURNING id`,
      [docId, paySrc, actor && actor.id ? actor.id : null]);

    // Аудит способа оплаты — так же, как в PATCH /payment-source.
    // Раньше главный путь (согласование директором) не оставлял следа вообще.
    try {
      await db.query(
        `INSERT INTO doc_registry_audit(doc_id, user_id, action, payload)
         VALUES ($1, $2, 'payment_source', $3::jsonb)`,
        [docId, (actor && actor.id) || null, JSON.stringify({ to: paySrc, via: 'dir_approve' })]);
    } catch (e) {
      if (fastify && fastify.log) fastify.log.warn('[obs-letter] аудит payment_source: ' + e.message);
    }

    // Уже занято другой генерацией или письмо готово — выходим без второго Chrome.
    if (!claim.rowCount) {
      if (fastify && fastify.log) {
        fastify.log.info(`[obs-letter] письмо для реестра ${docId} уже есть или формируется — пропуск`);
      }
      return;
    }

    if (paySrc !== 'obs') return;

    const obsLetter = require('../services/obs-letter');
    const log = fastify && fastify.log ? fastify.log : console;

    setImmediate(async () => {
      try {
        const res = await obsLetter.generateObsLetterPdf(db, docId);

        // Письмо — отдельная строка реестра (dir='out'), чтобы попасть
        // в карточку вложением и в нумерацию исходящих.
        // D-378: в attachments пишем ПУБЛИЧНЫЙ url (/uploads/...), а не
        // абсолютный путь на диске — иначе файл не открывается.
        const ins = await db.query(
          `INSERT INTO doc_registry
             (dir, package_type, ops_status, pay_status, counterparty_name,
              amount_gross, amount_net, vat_amount, vat_rate, has_vat,
              spend_kind, created_by, updated_by, receive_channel, comment_text,
              invoice_number, invoice_date, attachments)
           VALUES
             ('out','letter','done','n_a',$1,
              0,0,0,0,false,
              'work',$2,$2,'manual',$3,
              $4,$5,$6)
           RETURNING id`,
          [
            'Для ОБС по счёту № ' + (pay.invoice_number || pay.id),
            actor && actor.id ? actor.id : null,
            'Письмо для оплаты через ОБС по счёту № ' + (pay.invoice_number || pay.id),
            'Исх. ' + res.number,
            new Date(),
            JSON.stringify([{ name: res.fileName, url: res.url, kind: 'obs_letter' }]),
          ]);

        const letterDocId = ins.rows[0] && ins.rows[0].id;

        await db.query(
          `UPDATE doc_registry
              SET obs_letter_status='ready', obs_letter_doc_id=$2, obs_letter_error=NULL, updated_at=NOW()
            WHERE id=$1`, [docId, letterDocId || null]);

        log.info(`[obs-letter] готово: счёт #${pay.id} → реестр ${docId}, письмо ${letterDocId} №${res.number}`);
      } catch (e) {
        const msg = String((e && e.message) || e).slice(0, 500);
        log.error(`[obs-letter] сбой: счёт #${pay.id} реестр ${docId}: ${msg}`);
        try {
          await db.query(
            `UPDATE doc_registry SET obs_letter_status='failed', obs_letter_error=$2, updated_at=NOW()
              WHERE id=$1`, [docId, msg]);
        } catch (e2) { log.error(`[obs-letter] статус сбоя не записан: ${e2.message}`); }
      }
    });
  } catch (e) {
    // Согласование уже состоялось — откатывать его из-за письма нельзя.
    // Фиксируем причину в комментарии директора, чтобы бухгалтерия знала.
    const msg = String((e && e.message) || e);
    if (fastify && fastify.log) fastify.log.warn('[obs-letter] перенос способа оплаты: ' + msg);
    try {
      await db.query(
        `UPDATE payment_invoices
            SET dir_comment = COALESCE(NULLIF(dir_comment,''), '') ||
                CASE WHEN COALESCE(dir_comment,'') = '' THEN '' ELSE ' | ' END ||
                $2, updated_at=NOW()
          WHERE id=$1`, [pay.id, 'Письмо ОБС не сформировано: ' + msg.slice(0, 200)]);
    } catch (_) { /* */ }
  }
}

/**
 * D-548 (01.12.2026, заказчик): подпись «что за расход» для директора.
 *
 * Директор видел в строке только сумму и контрагента, и чтобы понять, на что
 * расход, открывал карточку. Теперь категория видна сразу:
 *   • работа  → «Работы · <объект>»     (и РП, если есть)
 *   • офис    → «Офис · <отдел>»
 *   • склад   → «Склад»
 *   • прочее  → «Прочее»
 *
 * Считаем на сервере, чтобы десктоп и телефон показывали ОДИН текст: иначе
 * два фронта разъедутся при первой же правке формулировки.
 *
 * D-559: сама функция вынесена в `src/lib/spend-label.js` — её же использует
 * очередь бухгалтерии (`approval.js`). Здесь оставлен только импорт, чтобы не
 * держать две копии словаря отделов.
 */
const { spendLabel } = require('../lib/spend-label');

/**
 * 04.12.2026: короткое имя человека для наклеек — «Сторожев А.А.».
 *
 * Полное ФИО («Сторожев Алексей Александрович») в узкой наклейке не влезает
 * и ломает строку. Фамилия + инициалы читаются мгновенно и однозначны.
 * Если в имени одно слово — возвращаем как есть.
 *
 * @param {string|null} full
 * @returns {string} короткое имя или ''
 */
function shortPersonName(full) {
  const s = String(full || '').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  const parts = s.split(' ');
  if (parts.length < 2) return s;
  const surname = parts[0];
  const initials = parts.slice(1)
    .map((p) => String(p).charAt(0).toUpperCase())
    .filter(Boolean)
    .map((c) => c + '.')
    .join('');
  return initials ? `${surname} ${initials}` : surname;
}

/**
 * 04.12.2026: путь к файлу вложенного документа (платёжка) → URL для клиента.
 * Отдаём через тот же auth-роут, что и скан счёта, чтобы права проверялись
 * одинаково (D-226: право на файл не шире права видеть счёт).
 */
function hasFileOf(row, col) {
  const v = row && row[col];
  if (!v || !String(v).trim()) return null;
  return row && row.id ? `/api/payment-invoices/${row.id}/pp-file` : null;
}

/**
 * Подпись платёжки для карточек: «ПП №123 от 05.12.2026», иначе — «Платёжка».
 * Показывается инициатору и директору под суммой; без неё они видели только
 * слово «Оплачен» и не знали, чем подтверждена оплата.
 */
function ppFileLabel(row) {
  if (!row) return null;
  const num = row.pp_number ? String(row.pp_number).trim() : '';
  const dt = row.pp_date ? String(row.pp_date).slice(0, 10).split('-').reverse().join('.') : '';
  if (num && dt) return `ПП №${num} от ${dt}`;
  if (num) return `ПП №${num}`;
  if (dt) return `ПП от ${dt}`;
  if (row.pp_file_path) return 'Платёжное поручение';
  return null;
}

function decoratePayment(row) {
  if (!row) return row;
  const file_path = normalizeUploadUrl(row.file_path);
  const hasDDItems = Array.isArray(row.part_payments) ? row.part_payments : [];
  const has_file = !!(row.file_path || row.file_name);
  const items = itemsCheck.checkItemsVsAmount(row);
  return {
    ...row,
    file_path,
    has_file,
    /* V573: следы денег для UI — частичные платежи (журнал) и статус оплаты
       в реестре. По ним инициатор не видит кнопок, которые сервер отклонит. */
    has_payment_parts: hasDDItems.length > 0,
    paid_parts_count: hasDDItems.length,
    registry_pay_status: row.registry_pay_status || row.pay_status || null,
    // D1 (21.09): `file_url` — ТОЛЬКО когда файл реально есть. Раньше URL проставлялся всегда,
    // и модалка счёта БЕЗ вложения строила /file, получала 404 (ошибка в консоли), а превью
    // показывало «не удалось загрузить» вместо честного «файл не приложен».
    file_url: has_file && row.id ? `/api/payment-invoices/${row.id}/file` : null,
    status_label: statusLabel(row.status, row.payment_status, row.pay_timing, row.pause_reason),
    // 04.12.2026 (заказчик): «видно, кто согласовал счёт» — наклейка в карточке
    // «Моих заявок» и в очереди бухгалтерии. `dir_approved_by` писался давно,
    // но имени никто не отдавал. shortName — для тесных наклеек («Сторожев А.А.»),
    // approved_label — готовый текст, чтобы десктоп и телефона печатали одно.
    dir_approved_name: row.dir_approved_name || null,
    dir_approved_short: shortPersonName(row.dir_approved_name),
    dir_approved_label: (() => {
      const short = shortPersonName(row.dir_approved_name);
      if (!row.dir_approved_at) return null;
      return short ? `Согласовано: ${short}` : 'Согласовано';
    })(),
    dir_approved_at: row.dir_approved_at || null,
    // 01.12.2026: просьба инициатора «оплатить через ОБС». Живёт в карточке
    // реестра (doc_registry.initiator_obs_wanted), а не в заявке. Директору она
    // нужна в деталке, чтобы подставить готовый выбор и подтвердить/снять его.
    // Передаём как есть; если карточки нет — null, деталка будет «с РС».
    // 01.12.2026 (заказчик): «комментарий видит бухгалтер». Раньше dir_note
    // писался в БД и НИГДЕ не читался: ни в очереди оплаты, ни в карточке.
    initiator_obs_wanted: row.initiator_obs_wanted === true,
    // Записка директора бухгалтерии. Показываем и в списке (баннер на строке),
    // и в карточке. Обрезаем на клиенте только для превью — полный текст
    // приходит в GET /:id.
    dir_note: row.dir_note || null,
    has_dir_note: !!(row.dir_note && String(row.dir_note).trim()),
    // D-564 (02.12.2026, заказчик): комментарий ИНИЦИАТОРА директору —
    // «зачем оплачивать этот счёт». Поле есть в `pi.*`, но `decoratePayment`
    // собирает ответ вручную, поэтому без этой строки оно терялось.
    initiator_note: row.initiator_note || null,
    has_initiator_note: !!(row.initiator_note && String(row.initiator_note).trim()),
    // D-565: платёжное поручение — номер, дата и файл. Нужны в карточке
    // оплаченного счёта, чтобы бухгалтерия могла предъявить документ.
    pp_number: row.pp_number || null,
    pp_date: row.pp_date || null,
    pp_file_path: row.pp_file_path || null,
    pp_file_name: row.pp_file_name || null,
    has_pp_file: !!(row.pp_file_path && String(row.pp_file_path).trim()),
    /* 04.12.2026 (заказчик): «ни инициатор ни директор не видят платёжки».
       Платёжка лежала только в БД и открывалась ЛИШЬ в модалке бухгалтера в
       момент оплаты. После оплаты документ исчезал из интерфейса: инициатор
       видел слово «Оплачен» и не мог проверить, что деньги ушли.
       Теперь отдаём прямую ссылку + человеческую подпись, чтобы её рисовали
       все три карточки (инициатор, директор, реестр). */
    pp_file_url: hasFileOf(row, 'pp_file_path'),
    pp_label: ppFileLabel(row),
    has_pp: !!(row.pp_file_path || row.pp_number || row.payment_doc_id),
    paid_at: row.buh_acted_at || row.pp_date || null,
    paid_by_name: row.buh_name || null,
    // 04.12.2026 (продолжение): канал «инициатор → бухгалтерия». Отдельный от
    // `initiator_note` (тот уходит ДИРЕКТОРУ до согласования). Бухгалтер видит
    // баннер в карточке, инициатор — ответ.
    initiator_buh_note: row.initiator_buh_note || null,
    has_initiator_buh_note: !!(row.initiator_buh_note && String(row.initiator_buh_note).trim()),
    initiator_buh_note_at: row.initiator_buh_note_at || null,
    initiator_buh_note_by_name: row.initiator_buh_note_by_name || null,
    initiator_buh_note_unread: !!(String(row.initiator_buh_note || '').trim() && !row.initiator_buh_note_read_at),
    initiator_buh_note_reply: row.initiator_buh_note_reply || null,
    has_initiator_buh_reply: !!(row.initiator_buh_note_reply && String(row.initiator_buh_note_reply).trim()),
    // Сверка позиций с итогом: UI показывает баннер, approve/pay блокируются на бэке.
    items_sum_mismatch: !items.ok,
    items_sum: items.items_sum,
    items_n: items.n_items,
    // D-548: «что за расход» одной строкой. Считаем на сервере, чтобы десктоп
    // и мобилка печатали одинаковый текст.
    spend: spendLabel(row),
    // Кто отвечает: РП объекта, иначе ответственный по документу (doc_owner).
    // Директору нужно знать, к кому идти с вопросом, не открывая карточку.
    responsible: row.work_pm_name || row.doc_owner_name || null,
    responsible_role: row.work_pm_name ? 'РП' : (row.doc_owner_name ? 'ответственный' : null),
    // D-549: счёт прошёл без директора / превысил лимит автосогласования.
    auto_approved: row.auto_approved === true,
    auto_approve_reason: row.auto_approve_reason || null,
    auto_approve_rule: row.auto_approve_rule || null,
    limit_exceeded_rule: row.limit_exceeded_rule || null,
    /* D-561 (14.12.2026, заказчик): «переделка» — счёт уже согласовывали
       и вернули. Готовые поля, чтобы десктоп и телефон печатали одно. */
    ...(() => {
      try { return require('../lib/prev-approval').prevApprovalOf(row); } catch (_) { return {}; }
    })(),
    /* D-561 (14.12.2026, заказчик): «рядом с кнопкой скачать счёт нужна кнопка
       скачать ворд/пдф письма по ОБС». Письмо живёт отдельной строкой реестра;
       берём САМОЕ СВЕЖЕЕ живое письмо, привязанное к карточке счёта, — если
       человек пересоздал письмо, скачается последнее, а не первое. */
    obs_letter_doc_id: row.obs_letter_doc_id || null,
    has_obs_letter: !!(row.obs_letter_doc_id),
    obs_letter_status: row.obs_letter_status || null,
    /* D-561 (14.12.2026, заказчик): «для ОБС-счетов баннер ОБС». Признак
       собираем в одном месте: заявка могла быть помечена инициатором
       (initiator_obs_wanted), директором (dir_payment_source) или карточкой
       реестра (payment_source) — все три означают «платим через ОБС». */
    is_obs: row.payment_source === 'obs'
      || row.dir_payment_source === 'obs'
      || row.registry_payment_source === 'obs'
      || row.initiator_obs_wanted === true,
    /* D-577 (16.12.2026, заказчик): «система видела остаток оплаты например
       50%». Части и остаток считаем ЗДЕСЬ, чтобы десктоп, мобилка и реестр
       печатали одни и те же числа. Источник факта — журнал
       payment_invoice_payments (V568), а не `paid_at` в графике: график мог
       поправить человек, а деньги — нет. */
    ...(() => {
      try {
        const parts = require('../services/payment-parts');
        const sched = parts.parseSchedule(row.payment_schedule);
        if (!sched.length) {
          return { parts: [], total_parts: 0, paid_parts: 0, paid_amount: null,
            remain_amount: null, next_part: null, next_part_no: null, is_partial: false };
        }
        const journal = Array.isArray(row.part_payments) ? row.part_payments : [];
        const plan = parts.paymentPlan(row, journal);
        return {
          is_partial: plan.is_partial,
          parts: plan.parts.map((p) => ({
            no: p.no,
            pct: p.pct,
            amount: p.amount,
            due_at: p.due_at,
            paid_at: p.paid_at,
            is_paid: p.is_paid,
            paid_amount: p.paid || 0,
            pp_number: (p.payment && p.payment.pp_number) || null,
            pp_date: (p.payment && p.payment.pp_date) || null,
            note: p.note,
          })),
          total_parts: plan.total_parts,
          paid_parts: plan.paid_parts,
          paid_amount: plan.paid,
          remain_amount: plan.remain,
          next_part: plan.next_part,
          next_part_no: plan.next_part ? plan.next_part.no : null,
          /* Готовая подпись — десктоп и телефон печатают один текст. */
          parts_label: plan.total_parts
            ? `Оплачено ${plan.paid_parts} из ${plan.total_parts}` +
              (plan.remain > 0 ? `, остаток ${Number(plan.remain).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₽` : '')
            : null,
        };
      } catch (_) {
        return {
          parts: [], total_parts: 0, paid_parts: 0, paid_amount: null,
          remain_amount: null, next_part: null, next_part_no: null, is_partial: false };
      }
    })(),
    /* D-577: отметка «СРОЧНО» и дедлайн согласования живут в проде с V567.
       На стендах без миграции колонок нет — отдаём безопасные значения. */
    approval_deadline: row.approval_deadline || null,
    has_approval_deadline: !!row.approval_deadline,
    is_urgent: row.is_urgent === true
      || row.initiator_intent === 'urgent',
    approval_deadline_days: (() => {
      if (!row.approval_deadline) return null;
      const d = String(row.approval_deadline).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
      const today = new Date();
      const a = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
      const [y, m, dd] = d.split('-').map(Number);
      const b = Date.UTC(y, m - 1, dd);
      return Math.round((b - a) / 86400000);
    })(),
    /* V573: пауза и возврат инициатора + связь подмены. */
    pause_reason: row.pause_reason || null,
    paused_at: row.paused_at || null,
    paused_by: row.paused_by || null,
    paused_by_name: row.paused_by_name || null,
    is_paused: !!(row.pause_reason && String(row.pause_reason).trim()),
    pause_label: (row.pause_reason && String(row.pause_reason).trim())
      ? ('На паузе: ' + String(row.pause_reason).trim())
      : null,
    initiator_return_reason: row.initiator_return_reason || null,
    initiator_returned_at: row.initiator_returned_at || null,
    replaced_by_invoice_id: row.replaced_by_invoice_id || null,
    replaces_invoice_id: row.replaces_invoice_id || null,
  };
}

async function routes(fastify) {
  const db = fastify.db;

  /**
   * D-577: подмешать журнал платежей по частям к строкам списка.
   * Один запрос на партию (ANY($1)), а не N+1: список директора — до 300 строк.
   * Если таблицы ещё нет (старый клон без V568) — молча пустой массив,
   * карточка обязана открыться.
   */
  async function attachPartPayments(rows) {
    const list = Array.isArray(rows) ? rows : [rows];
    const ids = list.map((r) => r && Number(r.id)).filter((n) => Number.isFinite(n) && n > 0);
    if (!ids.length) return list;
    let byPay = new Map();
    try {
      const r = await db.query(
        `SELECT payment_invoice_id, part_no, amount, pp_number, pp_date,
                pp_file_path, pp_file_name, paid_at, comment
           FROM payment_invoice_payments
          WHERE payment_invoice_id = ANY($1::int[])
          ORDER BY part_no ASC, id ASC`, [ids]);
      for (const p of r.rows) {
        const k = Number(p.payment_invoice_id);
        if (!byPay.has(k)) byPay.set(k, []);
        byPay.get(k).push(p);
      }
    } catch (_) { byPay = new Map(); }
    for (const row of list) {
      if (!row) continue;
      row.part_payments = byPay.get(Number(row.id)) || [];
    }
    return list;
  }

  fastify.get('/', { preHandler: [fastify.authenticate] }, async (req) => {
    const status = req.query.status || null;
    // 17.10: initiator_name в списке — мобильному и директору видно «от кого счёт».
    // 01.12.2026: + просьба инициатора «оплатить через ОБС» из карточки реестра.
    //
    // D-548 (01.12.2026, заказчик): «в строке согласования которую видит директор
    // на компе и телефоне нужен баннер — что за расход, какая категория: если
    // работа — что за работа и объект; если офис — какой отдел; если склад — склад.
    // Плюс если есть РП или ответственный — показать его».
    //
    // Данные лежат в карточке реестра (doc_registry), а не в заявке: spend_kind,
    // dept_code, work_id. Раньше директор видел только сумму и контрагента и
    // должен был открывать карточку, чтобы понять, на что расход.
    const base = `SELECT pi.*,
                         -- D-561 (заказчик 01.12.2026): «есть счета платить в январе и
                         -- феврале — но я их не вижу / срок неправильно указывается».
                         -- Срок оплаты при разборе письма пишется в реестр
                         -- (doc_registry.payment_due_at), а pi.due_date остаётся NULL.
                         -- Колонка идёт ПОСЛЕ pi.*, поэтому перекрывает её в ответе.
                         COALESCE(pi.due_date, d.payment_due_at) AS due_date,
                         d.pay_status AS registry_pay_status,
                         u.name AS initiator_name, s.inn AS supplier_inn,
                         d.initiator_obs_wanted,
                         d.payment_source AS registry_payment_source,
                         d.obs_letter_doc_id, d.obs_letter_status,
                         /* D-561: прошлое решение директора — чтобы карточка
                            счёта в «Моих заявках» тоже показывала «переделку». */
                         pi.prev_dir_approved_by, pi.prev_dir_approved_at, pi.prev_dir_comment,
                         pi.prev_return_comment, pi.prev_return_by, pi.prev_return_at,
                         COALESCE(pi.resubmit_count, 0) AS resubmit_count,
                         pi.last_resubmit_at, pi.last_resubmit_by,
                         pav.name AS prev_dir_approved_name,
                         prv.name AS prev_return_by_name,
                         pau.name AS paused_by_name,
                         d.comment_text AS registry_comment,
                         COALESCE(pi.spend_kind, d.spend_kind) AS spend_kind,
                         d.dept_code,
                         d.work_id AS registry_work_id,
                         w.work_title AS work_title,
                         w.pm_id AS work_pm_id,
                         pmu.name AS work_pm_name,
                         own.name AS doc_owner_name,
                         -- Склад: вид расхода warehouse. Своего поля у склада нет,
                         -- поэтому подпись строится из spend_kind (см. spendLabel).
                         d.counterparty_name AS registry_counterparty,
                         -- 04.12.2026: кто оплатил и кто написал записку бухгалтерии.
                         -- Без имён карточка показывала «Оплачено» без автора, а
                         -- баннер записки — без подписи.
                         buh.name AS buh_name,
                         nbu.name AS initiator_buh_note_by_name
                    FROM payment_invoices pi
                    LEFT JOIN users u ON u.id = pi.created_by
                    LEFT JOIN suppliers s ON s.id = pi.supplier_id
                    LEFT JOIN doc_registry d ON d.id = pi.doc_registry_id
                    /* D-574 (14.12.2026): объект работ — из счёта, если в
                       карточке реестра пусто. У счёта из мастера карточки ещё
                       нет, но pi.work_id уже заполнен — иначе директор видел
                       «❔ Вид расхода не указан» при указанной работе. */
                    LEFT JOIN works w ON w.id = COALESCE(pi.work_id, d.work_id)
                    LEFT JOIN users pmu ON pmu.id = w.pm_id
                    LEFT JOIN users own ON own.id = d.doc_owner_id
                    LEFT JOIN users buh ON buh.id = pi.buh_id
                    LEFT JOIN users nbu ON nbu.id = pi.initiator_buh_note_by
                    LEFT JOIN users pav ON pav.id = pi.prev_dir_approved_by
                    LEFT JOIN users prv ON prv.id = pi.prev_return_by
                    LEFT JOIN users pau ON pau.id = pi.paused_by`;
    // 08.12.2026: согласованные (pending_payment) — сверху свежие по dir_approved_at,
    // лимит 100 (заказчик: остальное смотреть на десктопе). На согласовании
    // оставляем срочность как раньше.
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 300);
    let q;
    if (status === 'pending_payment') {
      /* D-560q (двенадцатый L3-аудит 13.12.2026): «К оплате» — это РЕАЛЬНАЯ
         очередь, а не всё, у чего `status='pending_payment'`. В этом статусе
         лежат ещё две группы, платить по которым нельзя:
           1) возвращённые бухгалтерией (`payment_status='rework'/'question'`) —
              инициатору сказали «исправьте и подайте заново»;
           2) счета, по которым деньги УЖЕ ушли (`paid`, `cash_issued`,
              `cash_received`, `expense_reported`), а `status` не переписали.
         На клоне это 12 счетов на 558 873,73 ₽ (возвращённые) плюс следы
         оплаты. Бухгалтерия и директор видели их в очереди с кнопкой
         «Оплатить», сервер отвечал 409 — список и счётчики врали.
         Условие то же, что в барьере pay-bank, чтобы список и действие
         не расходились. */
      q = await db.query(
        `${base} WHERE pi.status=$1
           AND COALESCE(pi.payment_status,'') NOT IN
               ('rework','question','paid','cash_issued','cash_received','expense_reported')
           AND COALESCE(pi.status,'') <> 'paid'
           AND pi.pp_number IS NULL AND pi.pp_date IS NULL
           AND pi.pp_file_path IS NULL AND pi.payment_doc_id IS NULL
         ORDER BY COALESCE(pi.dir_approved_at, pi.updated_at) DESC NULLS LAST, pi.id DESC
         LIMIT $2`, [status, limit]);
    } else if (status) {
      /* D-576: для очереди директора (`awaiting_dir`) — срочные первыми,
         затем по дате «согласовать до» (ближайшие выше), затем по сроку
         оплаты. Раньше был просто `pi.id DESC`. */
      q = await db.query(
        status === 'awaiting_dir'
          ? `${base} WHERE pi.status=$1
             ORDER BY (COALESCE(pi.is_urgent, false) OR COALESCE(pi.initiator_intent,'') = 'urgent') DESC,
                      COALESCE(pi.approval_deadline, DATE '9999-12-31') ASC,
                      COALESCE(pi.due_date, d.payment_due_at, DATE '9999-12-31') ASC,
                      pi.id DESC LIMIT $2`
          : `${base} WHERE pi.status=$1 ORDER BY pi.id DESC LIMIT $2`,
        [status, limit]);
    } else {
      q = await db.query(`${base} ORDER BY pi.id DESC LIMIT $1`, [limit]);
    }
    const rows = q.rows;
    await attachPartPayments(rows);
    const rowsDecorated = rows.map(decoratePayment);
    // D-559: цвет срока по рабочим дням — считаем здесь, где есть db и календарь.
    try {
      const bdays = require('../lib/business-days');
      for (const it of rowsDecorated) {
        const t = await bdays.toneForRow(db, it);
        it.due_tone = t.tone;
        it.due_label = t.label;
        it.due_rule = t.rule;
      }
    } catch (e) {
      if (fastify && fastify.log) fastify.log.warn('[payment-invoices] тон срока: ' + e.message);
    }
    return { items: rowsDecorated };
  });

  /**
   * V411: «Мои счета на оплату» — для ИНИЦИАТОРА (любая роль).
   * Заказчик 18.10.2026: сотрудник должен видеть, что стало с его счётом:
   * у директора → согласован → у бухгалтерии → оплачен / возвращён.
   * Раньше бэк был, а списка для инициатора НЕ было — он не знал результата.
   */
  /**
   * D-560 (12.12.2026): реестр возвращённых счетов.
   *
   * Заказчик: «и инициатор, и директор должны видеть отозванные счета с
   * комментарием; без комментариев не должно быть». Отдаём ровно возвращённые
   * (`rejected` от директора, `rework` от директора ИЛИ `payment_status=rework`
   * от бухгалтерии) с готовой причиной в каждой строке.
   *
   * ВАЖНО ПРО ЛИМИТ. Фильтр стоит в SQL, а не в клиенте: у директора 261 счёт
   * компании при лимите 200 — возвращённые выпадали из общего списка, и
   * «отдельного реестра» не получалось ни на телефоне, ни на десктопе.
   */
  // ═══════════════════════════════════════════════════════════════════════════
  // D-575 (16.12.2026, заказчик): личные настройки напоминаний о сроке оплаты.
  // ОБЪЯВЛЕНО ДО '/:id', иначе Fastify примет «reminder-settings» за id.
  // ═══════════════════════════════════════════════════════════════════════════
  fastify.get('/reminder-settings', { preHandler: [fastify.authenticate] }, async (req) => {
    const uid = Number(req.user && req.user.id);
    let s = null;
    try {
      const r = await db.query(
        `SELECT payment_due_reminder, payment_due_email, payment_due_cc
           FROM user_notification_settings WHERE user_id = $1`, [uid]);
      s = r.rows[0] || null;
    } catch { /* таблицы/колонок нет — отдаём дефолты */ }
    let defaultEmail = '';
    try {
      const u = await db.query('SELECT email FROM users WHERE id = $1', [uid]);
      defaultEmail = String((u.rows[0] && u.rows[0].email) || '');
    } catch { /* нет пользователя */ }
    return {
      enabled: s ? s.payment_due_reminder === true : false,
      email: s && s.payment_due_email ? String(s.payment_due_email) : '',
      cc: s && Array.isArray(s.payment_due_cc) ? s.payment_due_cc : [],
      defaultEmail,
    };
  });

  fastify.put('/reminder-settings', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const uid = Number(req.user && req.user.id);
    const b = req.body || {};
    const enabled = b.enabled === true || b.enabled === 'true';
    const emailRaw = String(b.email == null ? '' : b.email).trim();
    const { isSafeRecipient } = require('../lib/user-filters');

    if (emailRaw && !isSafeRecipient(emailRaw)) {
      return reply.code(400).send({
        error: 'Некорректный адрес почты',
        hint: 'Укажите реальный адрес вида name@company.ru',
      });
    }
    const cc = Array.isArray(b.cc)
      ? b.cc.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    if (cc.length > 5) {
      return reply.code(400).send({ error: 'В копию можно добавить не больше 5 адресов' });
    }
    const badCc = cc.filter((a) => !isSafeRecipient(a));
    if (badCc.length) {
      return reply.code(400).send({
        error: 'Некорректный адрес в копии: ' + badCc.join(', '),
      });
    }

    await db.query(
      `INSERT INTO user_notification_settings
         (user_id, payment_due_reminder, payment_due_email, payment_due_cc, updated_at)
       VALUES ($1, $2, NULLIF($3, ''), $4::jsonb, NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         payment_due_reminder = EXCLUDED.payment_due_reminder,
         payment_due_email    = EXCLUDED.payment_due_email,
         payment_due_cc       = EXCLUDED.payment_due_cc,
         updated_at           = NOW()`,
      [uid, enabled, emailRaw, JSON.stringify(cc)]);

    return { ok: true, enabled, email: emailRaw, cc };
  });

  fastify.get('/returned', { preHandler: [fastify.authenticate] }, async (req) => {
    const { myInvoices, countReturned, seesAllInvoices } = require('../services/my-invoices');
    const role = String((req.user && req.user.role) || '');
    // Привилегированные видят все возвращённые компании, остальные — свои.
    const all = seesAllInvoices(role) ? String((req.query && req.query.all) || '1') !== '0' : false;
    const res = await myInvoices(db, req.user, { all, returned: true, limit: 500 });
    /* D-560b: `total` — по COUNT(*), а не по длине обрезанной выборки. Иначе
       плитка «Возвращено» расходится с реальностью на больших объёмах. */
    const cnt = await countReturned(db, req.user, { all });
    return {
      items: res.items.map((x) => decoratePayment(x)),
      total: cnt.total,
      total_sum: cnt.total_sum,
      kpi: { ...res.kpi, returned: cnt.total, returned_sum: cnt.total_sum },
      scope: res.scope
    };
  });

  fastify.get('/my', { preHandler: [fastify.authenticate] }, async (req) => {
    // D-369 (23.10.2026): тело вынесено в services/my-invoices.js — тот же код
    // использует мобильный эндпоинт /api/my-requests. Иначе десктоп и телефон
    // разъедутся при любой правке фильтра или нового поля.
    const { myInvoices } = require('../services/my-invoices');
    const all = String((req.query && req.query.all) || '') === '1';
    const res = await myInvoices(db, req.user, { all });
    // D-369 (дефект, найденный верификатором): сервис отдаёт «сырые» строки,
    // а десктоп ждёт вычисляемые поля от decoratePayment — has_file, file_url,
    // status_label. Без них на десктопе пропали кнопка «Скачать счёт» и подпись
    // статуса (procurement-page.js:1878, :498, :570-582).
    return {
      items: res.items.map((x) => decoratePayment(x)),
      total: res.total,
      kpi: res.kpi,
      scope: res.scope
    };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // V411/V412: превью счёта — ОБЪЯВЛЕНО ДО '/:id', иначе Fastify примет
  // «preview» за id (роут '/:id' перехватывает и отдаёт 404 «не найдено»).
  // ═══════════════════════════════════════════════════════════════════════════
  fastify.get('/preview/:id', async (req, reply) => {
    // D-370: авторизация ДВУМЯ способами — заголовок ИЛИ `?token`.
    //
    // Раньше работал только `?token`: у роута нет `preHandler: [authenticate]`,
    // поэтому `req.user` всегда пуст, и запрос с обычным `Authorization:
    // Bearer ...` получал 401. Мобильный просмотрщик подставляет токен в URL и
    // потому работал, а любой код, который шлёт заголовок (десктоп, тесты,
    // fetch из скрипта), — нет.
    let user = req.user;
    if (!user) {
      const hdr = String(req.headers.authorization || '');
      const bearer = hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : '';
      const qt = String((req.query && req.query.token) || '');
      const raw = bearer || qt;
      if (raw) { try { user = fastify.jwt.verify(raw); } catch (_) { user = null; } }
    }
    if (!user) return reply.code(401).send({ error: 'Token required' });
    if (!FILE_ROLES.includes(user.role)) return reply.code(403).send({ error: 'Нет доступа' });
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const row = (await db.query('SELECT file_path, file_name, created_by FROM payment_invoices WHERE id=$1', [id])).rows[0];
    if (!row || !row.file_path) return reply.code(404).send({ error: 'Файл не приложен' });
    const { uploadFsPath } = require('../utils/upload-url');
    const full = uploadFsPath(row.file_path);
    if (!full || !fs.existsSync(full)) return reply.code(404).send({ error: 'Файл не найден на диске' });
    const ocrPdf = require('../services/pdf-ocr');
    const ext = String(full).toLowerCase().split('.').pop();
    // Картинка — отдаём как есть (это уже превью).
    if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(ext)) {
      reply.header('Cache-Control', 'private, max-age=60');
      const { safeContentType } = require('../lib/upload-ext');
      const ct = safeContentType('.' + ext, null);
      return reply.type(ct).send(fs.createReadStream(full));
    }
    // PDF — рендерим первую страницу в PNG через тот же poppler, что и OCR.
    if (ext === 'pdf') {
      try {
        const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pv-'));
        const prefix = path.join(tmpDir, 'p');
        const { execFile } = require('child_process');
        // pdftoppm на Windows лежит в пакете poppler — берём путь из pdf-ocr,
        // иначе ENOENT и превью «недоступно».
        const bin = ocrPdf.PDFTOPPM_BIN || process.env.PDFTOPPM_BIN || 'pdftoppm';
        await new Promise((resolve, reject) => {
          execFile(bin, ['-png', '-r', '110', '-f', '1', '-l', '1', full, prefix],
            { timeout: 25000 }, (err) => (err ? reject(err) : resolve()));
        });
        const files = (await fsp.readdir(tmpDir)).filter((f) => f.endsWith('.png')).sort();
        if (!files.length) throw new Error('нет страниц');
        const png = await fsp.readFile(path.join(tmpDir, files[0]));
        fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        reply.header('Cache-Control', 'private, max-age=60');
        return reply.type('image/png').send(png);
      } catch (e) {
        fastify.log.warn('[preview] render failed: ' + e.message);
        return reply.code(415).send({ error: 'Не удалось построить превью', hint: 'откройте оригинал' });
      }
    }

    // ── Word / Excel / текст / архив ────────────────────────────────────────
    //
    // 04.12.2026: убрали тупик 415 — файлы стали видны.
    // 05.12.2026 (заказчик): «предпросмотр ворд и эксель сломан. просто текст
    // показывает, а не превью эксель и ворд».
    //
    // Первая версия рисовала ИЗВЛЕЧЁННЫЙ ТЕКСТ. Для счёта этого мало: человек
    // сверяет реквизиты глазами по документу, а не по выжимке без таблиц и
    // шапки. Теперь сначала пробуем НАСТОЯЩУЮ вёрстку: LibreOffice конвертирует
    // документ в PDF, poppler рисует страницу в PNG. Извлечённый текст остаётся
    // фолбэком — если LibreOffice недоступен (локальный Windows) или файл
    // битый, лучше текст, чем ничего.
    try {
      const docText = require('../services/invoice-doc-text');
      const real = await docText.renderDocumentPreviewPng(full, row.file_name);
      if (real && real.png && real.png.length > 2000) {
        reply.header('Cache-Control', 'private, max-age=60');
        reply.header('X-Asgard-Preview-Source', real.source || 'document');
        return reply.type('image/png').send(real.png);
      }
      // Не вышло вёрсткой — отдаём текст (с пометкой источника, чтобы UI/логи
      // было видно, что это выжимка, а не документ).
      const got = await docText.extractForPreviewCached(full, row.file_name);
      if (got.ok) {
        const png = await docText.renderTextPreviewPng(got.text);
        if (png) {
          reply.header('Cache-Control', 'private, max-age=60');
          reply.header('X-Asgard-Preview-Source', 'text');
          return reply.type('image/png').send(png);
        }
      }
      fastify.log.info(`[preview] #${id}: ${got.reason || 'render_failed'} (${ext})`);
    } catch (e) {
      fastify.log.warn('[preview] doc render failed: ' + e.message);
    }

    // Финальный фолбэк: отдаём ОРИГИНАЛ. Word/Excel браузер скачает, PDF/фото
    // откроет сам — лучше, чем пустое место. `safeContentType` не даст отдать
    // исполняемый тип (<img> с HTML был бы XSS в домене CRM).
    const { safeContentType, inlineSafetyHeaders } = require('../lib/upload-ext');
    const storedExt = require('path').extname(full).toLowerCase();
    const ct = safeContentType(storedExt, null);
    reply.header('Content-Type', ct);
    reply.header('Content-Disposition',
      `attachment; filename="${encodeURIComponent(row.file_name || require('path').basename(full))}"`);
    for (const [k, v] of Object.entries(inlineSafetyHeaders(storedExt))) reply.header(k, v);
    // `fsp` — это fs/promises: createReadStream есть только у синхронного fs.
    return reply.send(fs.createReadStream(full));
  });

  fastify.get('/:id', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    const pay = rows[0];
    // Доступ к карточке: автор заявки, директора, бухгалтерия, ADMIN (V411).
    // Раньше карточку мог открыть любой авторизованный — теперь по принадлежности.
    const r = String(req.user.role || '');
    const isPriv = ['ADMIN', 'BUH', 'PROC', 'HEAD_PM', 'HEAD_TO'].includes(r) || /^DIRECTOR/.test(r);
    if (!isPriv && Number(pay.created_by) !== Number(req.user.id)) {
      return reply.code(403).send({ error: 'Нет доступа к этой заявке' });
    }
    // 17.10: «от кого счёт» + связь с реестром/поставщиком — бухгалтеру и директору
    // нужно видеть больше: кто инициатор, что за счёт, реквизиты контрагента.
    // 04.12.2026: имена для платёжки и записки бухгалтерии. Раньше `SELECT *`
    // их не давал, и `paid_by_name`/`initiator_buh_note_by_name` приходили null
    // — баннер показывался без автора.
    try {
      /* D-561 (14.12.2026, заказчик): «рядом с кнопкой скачать счёт нужна кнопка
         скачать ворд/пдф письма по ОБС». Письмо живёт в карточке реестра
         (`doc_registry.obs_letter_doc_id`), а `SELECT *` из payment_invoices его
         не видит: `decoratePayment` отдавал `has_obs_letter: false` и карточка
         не показывала кнопку. Читаем ОБС-поля реестра тем же запросом, что имена. */
      const who = await db.query(
        `SELECT buh.name AS buh_name, nbu.name AS initiator_buh_note_by_name,
                pav.name AS prev_dir_approved_name, prv.name AS prev_return_by_name,
                pau.name AS paused_by_name,
                d.initiator_obs_wanted, d.obs_letter_doc_id, d.obs_letter_status,
                d.payment_source AS registry_payment_source,
                d.pay_status AS registry_pay_status
           FROM payment_invoices pi
           LEFT JOIN users buh ON buh.id = pi.buh_id
           LEFT JOIN users nbu ON nbu.id = pi.initiator_buh_note_by
           LEFT JOIN users pav ON pav.id = pi.prev_dir_approved_by
           LEFT JOIN users prv ON prv.id = pi.prev_return_by
           LEFT JOIN users pau ON pau.id = pi.paused_by
           LEFT JOIN doc_registry d ON d.id = pi.doc_registry_id AND d.deleted_at IS NULL
          WHERE pi.id=$1`, [id]);
      if (who.rows[0]) {
        rows[0].buh_name = who.rows[0].buh_name;
        rows[0].initiator_buh_note_by_name = who.rows[0].initiator_buh_note_by_name;
        rows[0].prev_dir_approved_name = who.rows[0].prev_dir_approved_name;
        rows[0].prev_return_by_name = who.rows[0].prev_return_by_name;
        rows[0].paused_by_name = who.rows[0].paused_by_name;
        rows[0].initiator_obs_wanted = who.rows[0].initiator_obs_wanted === true;
        rows[0].obs_letter_doc_id = who.rows[0].obs_letter_doc_id || null;
        rows[0].obs_letter_status = who.rows[0].obs_letter_status || null;
        rows[0].registry_pay_status = who.rows[0].registry_pay_status || null;
        /* Признак ОБС: `payment_source` есть и в заявке, и в реестре — если у
           заявки пусто, берём из реестра, иначе карточка теряла баннер. */
        if (!rows[0].payment_source && who.rows[0].registry_payment_source) {
          rows[0].payment_source = who.rows[0].registry_payment_source;
        }
      }
    } catch (_) { /* имена и ОБС-письмо не критичны для карточки */ }
    // D-577: части и остаток считаются по журналу — подмешиваем до decoratePayment.
    await attachPartPayments(rows);
    const out = decoratePayment(rows[0]);
    /* D-560e (верификатор 12.12.2026): карточка счёта не отдавала причину
       возврата. В реестре (`/my-requests`, `/returned`) поля есть, а здесь —
       только сырые `payment_comment` / `dir_comment`, поэтому мобильная шторка,
       открытая по `GET /payment-invoices/:id`, показывала «Причина не указана»
       у счёта, где комментарий бухгалтерии на месте (#553). Считаем тем же
       сервисом — один источник истины, без дублирования правил. */
    try {
      const { returnReasonOf, isPaidInvoice } = require('../services/my-invoices');
      const ret = returnReasonOf(rows[0]);
      out.return_reason = ret.reason;
      out.returned_by = ret.by;
      out.returned_at = ret.at;
      out.is_returned = !!ret.reason
        || ((String(rows[0].status) === 'rejected'
          || String(rows[0].payment_status) === 'rework')
          /* D-560h: оплаченный счёт не «возвращён», даже если у него остался
             payment_status='rework' (старый путь «оплачено → доработка»).
             Иначе карточка рисовала «Возвращён» и предлагала «подать заново». */
          && !isPaidInvoice(rows[0]));
      const neverSubmitted = !rows[0].submitted_at && !rows[0].doc_registry_id;
      out.return_reason_missing = out.is_returned && !ret.reason;
      out.auto_closed = out.is_returned && neverSubmitted;
      /* Дата возврата: возврат бухгалтерии не пишет dir_decided_at, поэтому
         одного COALESCE по нему не хватало (34 из 37 пустых — D-560b п. 7). */
      if (!out.returned_at) {
        out.returned_at = rows[0].dir_decided_at || rows[0].buh_acted_at
          || rows[0].updated_at || null;
      }
    } catch (_) { /* причина не критична для остальных полей карточки */ }
    // 01.12.2026: просьба инициатора «оплатить через ОБС» + текущий контур
    // карточки реестра. Нужны директору в деталке, чтобы подставить выбор
    // и показать, что просил инициатор.
    try {
      if (rows[0].doc_registry_id) {
        const dr = await db.query(
          `SELECT d.initiator_obs_wanted, d.payment_source, d.spend_kind, d.dept_code,
                  d.work_id, d.doc_owner_id,
                  w.work_title, w.pm_id, pmu.name AS pm_name, own.name AS owner_name
             FROM doc_registry d
             /* D-574: объект — из счёта, если в карточке реестра пусто. */
             LEFT JOIN works w ON w.id = COALESCE($2::int, d.work_id)
             LEFT JOIN users pmu ON pmu.id = w.pm_id
             LEFT JOIN users own ON own.id = d.doc_owner_id
            WHERE d.id=$1`,
          [rows[0].doc_registry_id, rows[0].work_id || null]);
        if (dr.rows[0]) {
          const r0 = dr.rows[0];
          out.initiator_obs_wanted = r0.initiator_obs_wanted === true;
          out.registry_payment_source = r0.payment_source || null;
          // D-548: подпись «что за расход» + ответственный — те же, что в списке.
          out.spend_kind = out.spend_kind || r0.spend_kind || null;
          /* D-573 (06.12.2026): отдел мог быть выбран инициатором в мастере и
             сохранён в самом платеже (pi.dept_code), а карточки реестра на
             момент согласования ещё нет. Брали только r0.dept_code — у счёта
             без карточки директор видел «отдел не указан». */
          out.dept_code = out.dept_code || r0.dept_code || null;
          out.work_title = r0.work_title || null;
          out.spend = spendLabel({
            spend_kind: out.spend_kind,
            dept_code: out.dept_code,
            work_title: r0.work_title,
            work_id: rows[0].work_id || null,
          });
          out.responsible = r0.pm_name || r0.owner_name || null;
          out.responsible_role = r0.pm_name ? 'РП' : (r0.owner_name ? 'ответственный' : null);
        }
      }
      /* D-574 (14.12.2026, заказчик): у счёта БЕЗ карточки реестра (отправлен
         из мастера) объекта работ в ответе не было вовсе — директор в деталке
         видел «❔ Вид расхода не указан» при заполненном pi.work_id. Ветка
         выше работает только при doc_registry_id. Дочитываем работу напрямую. */
      if (!rows[0].doc_registry_id && rows[0].work_id) {
        const wq = await db.query(
          `SELECT w.work_title, w.pm_id, pmu.name AS pm_name
             FROM works w LEFT JOIN users pmu ON pmu.id = w.pm_id
            WHERE w.id=$1`, [rows[0].work_id]);
        if (wq.rows[0]) {
          out.work_title = out.work_title || wq.rows[0].work_title || null;
          out.responsible = out.responsible || wq.rows[0].pm_name || null;
          out.responsible_role = out.responsible_role || (wq.rows[0].pm_name ? 'РП' : null);
        }
      }
      // Подпись строим ВСЕГДА — и с карточкой, и без неё.
      out.spend = spendLabel({
        spend_kind: out.spend_kind,
        dept_code: out.dept_code,
        work_title: out.work_title,
        work_id: rows[0].work_id || null,
      });
    } catch (_) { /* украшение карточки не должно её ломать */ }
    try {
      if (rows[0].created_by) {
        const u = await db.query(`SELECT name, role FROM users WHERE id=$1`, [rows[0].created_by]);
        out.initiator_name = u.rows[0] ? u.rows[0].name : null;
        out.initiator_role = u.rows[0] ? u.rows[0].role : null;
      }
      if (rows[0].supplier_id) {
        const s = await db.query(`SELECT inn, kpp, ogrn, phone, email, address, bik, bank_name, rs, ks FROM suppliers WHERE id=$1`, [rows[0].supplier_id]);
        out.supplier = s.rows[0] || null;
      }
      if (rows[0].doc_registry_id) {
        const d = await db.query(
          `SELECT id, invoice_number, invoice_date, counterparty_inn, sf_basis, service_done_at, payment_kind,
                  package_type, request_kind, request_route, request_terms, request_period, request_linked_doc_id
             FROM doc_registry WHERE id=$1`, [rows[0].doc_registry_id]);
        out.registry_doc = d.rows[0] || null;
      }
      // Название привязанной работы — модалка инициатора показывает, что уже выбрано.
      if (rows[0].work_id) {
        const w = await db.query(`SELECT id, work_title, object_name, city, address FROM works WHERE id=$1`, [rows[0].work_id]);
        if (w.rows[0]) {
          out.work_label = w.rows[0].work_title || w.rows[0].object_name || ('Работа #' + w.rows[0].id);
          out.work_obj = w.rows[0];
        }
      }
    } catch (_) { /* доп. данные не критичны */ }
    // V498: те же флаги, что в /approval/pending-dir — модалка по прямой ссылке
    // не теряет режим «заявка».
    try {
      const meta = await registryMetaForPay(db, rows[0]);
      if (meta) {
        out.package_type = meta.package_type || null;
        out.is_request = String(meta.package_type || '') === 'request';
        out.request_kind = meta.request_kind || null;
        out.request_route = meta.request_route || null;
        out.request_terms = meta.request_terms || null;
        out.request_period = meta.request_period || null;
        out.request_linked_doc_id = meta.request_linked_doc_id || null;
        out.request_has_invoice = !!meta.request_linked_doc_id;
        if (!out.registry_doc) {
          out.registry_doc = {
            id: meta.id,
            invoice_number: meta.invoice_number,
            invoice_date: meta.invoice_date,
            package_type: meta.package_type,
          };
        }
      } else {
        out.is_request = false;
      }
    } catch (_) {
      out.is_request = false;
    }
    return out;
  });

  /**
   * Поиск работ (объектов) для выбора вручную — когда автоподбор не сработал.
   * Заказчик 18.10.2026: «показывать инициатору список работ на выбор — да».
   *
   * ВАЖНО: объявлен ДО `/:id`, иначе Fastify примет «work-search» за id.
   * Если передан `hint` (подсказка из счёта) — работаем тем же сопоставителем
   * (`matchWork`), что и авто-привязка: он вернёт либо единственную работу,
   * либо список кандидатов с оценкой. Это гарантирует, что ручной выбор и
   * автопривязка видят ОДНИ и те же варианты.
   */
  /**
   * D-369 (23.10.2026): поиск договора-основания для счёта.
   *
   * ЗАЧЕМ ОТДЕЛЬНЫЙ ЭНДПОИНТ. Десктоп (`procurement-batch.js:874`) и мобилка
   * звали `/api/contracts?limit=300` — такого роута НЕТ (проверено: 404
   * «Endpoint не найден»), договоры живут в таблице `contracts` и доступны
   * только через `/api/data/contracts`, который открыт не всем ролям. Поэтому:
   *   • на десктопе подпись «Проверяем по реестру договоров» висела вечно,
   *     а договор к счёту не привязывался;
   *   • на мобилке поле договора было мёртвым, ошибка проглатывалась в catch.
   *
   * Здесь тот же поиск, но под авторизацией счёта и без лишних прав на data-API:
   * ищем по номеру или контрагенту, отдаём `contract_id` для PATCH.
   *
   * ПОРЯДОК РЕГИСТРАЦИИ: этот роут объявлен ПОСЛЕ `/:id` (строка 381), и это
   * работает только потому, что fastify/find-my-way отдаёт приоритет статическому
   * сегменту над параметром. Если роутер когда-нибудь поменяют на «первый совпал»,
   * поиск договоров сломается. Безопаснее держать его выше `/:id`.
   */
  fastify.get('/contract-search', { preHandler: [fastify.authenticate] }, async (req) => {
    const q = String((req.query && req.query.q) || '').trim();
    const limit = Math.min(Math.max(parseInt((req.query && req.query.limit), 10) || 8, 1), 30);
    if (q.length < 2) return { items: [], reason: 'short_query' };
    try {
      const { rows } = await db.query(
        `SELECT id, number, counterparty_name, subject,
                COALESCE(signed_date, start_date) AS contract_date,
                amount, status
           FROM contracts
          WHERE COALESCE(TRIM(number), '') <> ''
            AND (number ILIKE $1 OR counterparty_name ILIKE $1 OR COALESCE(subject,'') ILIKE $1)
          ORDER BY COALESCE(signed_date, start_date) DESC NULLS LAST, id DESC
          LIMIT $2`,
        ['%' + q + '%', limit]
      );
      return {
        items: rows.map((c) => ({
          id: c.id,
          number: c.number,
          counterparty_name: c.counterparty_name || null,
          subject: c.subject || null,
          contract_date: c.contract_date || null,
          amount: c.amount != null ? Number(c.amount) : null,
          status: c.status || null
        }))
      };
    } catch (e) {
      // Таблицы может не быть на старых стендах — не роняем мастер.
      return { items: [], reason: 'db_error', detail: e && e.message };
    }
  });

  /**
   * 06.12.2026 (заказчик): «модалка должна показывать какие договоры есть у
   * контрагента, если это по договору, и если в счёте указано основание по
   * договору — подсвечивать это».
   *
   * Раньше договоры можно было получить только ОТДЕЛЬНЫМ окном поиска: человек
   * должен был сам догадаться нажать «Выбрать договор из базы». Модалка не
   * подсказывала, что у этого поставщика договоры вообще есть, — и основание
   * из счёта (распознанный номер) не подсвечивалось как «нашёлся такой договор».
   *
   * Здесь отдаём договоры КОНКРЕТНОГО контрагента (по ИНН, иначе по имени) плюс
   * признак, совпало ли основание из счёта с одним из них. Фронт по этому
   * списку рисует и подсказку, и подсветку.
   */
  fastify.get('/counterparty-contracts', { preHandler: [fastify.authenticate] }, async (req) => {
    const q = req.query || {};
    const inn = String(q.inn || '').replace(/\D/g, '');
    const name = String(q.name || '').trim();
    const basis = String(q.basis || '').trim();   // номер договора-основания из счёта
    const limit = Math.min(Math.max(parseInt(q.limit, 10) || 20, 1), 50);
    if (!inn && name.length < 2) return { items: [], matched: null };

    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-zа-яё0-9/-]/g, '');
    try {
      // ИНН надёжнее имени (кавычки/регистр расходятся), но в contracts он лежит
      // в ДВУХ местах и по-разному:
      //   • customer_inn — ИНН ЗАКАЗЧИКА (наша сторона) у договоров с заказчиком;
      //   • counterparty_id — ИНН КОНТРАГЕНТА у договоров с поставщиком.
      // 06.12.2026 (проверка «Атом»): договор #190 имел counterparty_id=6140014477
      // и ПУСТОЙ customer_inn — поиск «по ИНН» возвращал 0, хотя договор есть.
      // Смотрим оба поля: это не ослабление, а правильное чтение схемы.
      const { rows } = await db.query(
        `SELECT id, number, counterparty_name, subject, amount,
                COALESCE(signed_date, start_date) AS contract_date, status,
                customer_inn, counterparty_id
           FROM contracts
          WHERE COALESCE(TRIM(number), '') <> ''
            AND COALESCE(status, '') <> 'moved'
            AND (
              ($1 <> '' AND (
                 regexp_replace(COALESCE(customer_inn,''), '\\D', '', 'g') = $1
                 OR regexp_replace(COALESCE(counterparty_id,''), '\\D', '', 'g') = $1
              ))
              OR ($2 <> '' AND lower(TRIM(counterparty_name)) = lower(TRIM($2)))
            )
          ORDER BY COALESCE(signed_date, start_date) DESC NULLS LAST, id DESC
          LIMIT $3`,
        [inn, name, limit]
      );
      const items = rows.map((c) => ({
        id: c.id,
        number: c.number,
        counterparty_name: c.counterparty_name || null,
        subject: c.subject || null,
        amount: c.amount != null ? Number(c.amount) : null,
        contract_date: c.contract_date || null,
        status: c.status || null,
      }));
      // Совпало ли основание из счёта с одним из договоров этого контрагента.
      const nb = norm(basis);
      const matched = nb ? (items.find((c) => norm(c.number) === nb) || null) : null;
      return { items, matched, basis: basis || null };
    } catch (e) {
      return { items: [], matched: null, reason: 'db_error', detail: e && e.message };
    }
  });

  fastify.get('/work-search', { preHandler: [fastify.authenticate] }, async (req) => {
    const q = String((req.query && req.query.q) || '').trim();
    const hint = String((req.query && req.query.hint) || '').trim();
    const limit = Math.min(parseInt((req.query && req.query.limit) || '20', 10) || 20, 50);
    const { matchWork } = require('../services/contract-match');
    const map = (w) => {
      // D-332b (заказчик 21.10.2026): «откуда эти работы? почему пропал
      // нормальный список?». Часть работ получила мусорное `work_title` от
      // ТОР-парсера: «Сроки работ: 2026-10-16 — 2026-10-18\n\nОбъём: 0.03 м³\n\n
      // Пасивация маслопровода». В списке выбора это нечитаемо.
      // Берём ПОСЛЕДНЮЮ содержательную строку (там и есть суть работы).
      const clean = (v) => {
        const raw = String(v || '');
        if (!raw) return '';
        const parts = raw.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
        const meaningful = parts.filter((x) => !/^(сроки работ|объём|объем|стоимость|итого)\s*[:\-]/i.test(x));
        const pick = meaningful.length ? meaningful[meaningful.length - 1] : raw;
        return pick.replace(/\s+/g, ' ').trim();
      };
      const title = clean(w.work_title);
      const obj = clean(w.object_name);
      // object_name часто = город в нижнем регистре («краснодар») — это НЕ
      // название. Предпочитаем work_title; объект — только если он содержательный.
      const objLooksLikeName = obj.length >= 12 || /[А-ЯЁA-Z]/.test(obj.slice(0, 1));
      return {
        id: w.id,
        label: title || (objLooksLikeName ? obj : '') || ('Работа #' + w.id),
        object_name: obj || null,
        address: w.address || w.object_address || null,
        city: w.city || null,
        customer: w.customer_name || null,
        status: w.work_status || null,
        score: w._score != null ? w._score : undefined
      };
    };

    // 1. Подсказка из счёта: используем тот же движок, что и авто-привязка.
    if (hint) {
      const m = await matchWork(db, hint).catch(() => ({ found: false, candidates: [] }));
      const cands = m.found ? [m.work, ...(m.candidates || [])] : (m.candidates || []);
      if (cands.length) {
        return {
          items: cands.map(map),
          suggested_id: m.found && m.work ? m.work.id : null,
          reason: m.reason
        };
      }
      // Ничего похожего — падаем в обычный поиск по строке подсказки.
      q2Search(hint.replace(/^объект[а-яё]*\s*[:\-—]?\s*/i, '').trim());
    }
    // 2. Свободный поиск по строке.
    const { rows } = await q2Search(q, limit);
    return { items: rows.map(map), suggested_id: null };

    async function q2Search(term, lim = limit) {
      const t = String(term || '').trim();
      const params = [];
      let where = 'deleted_at IS NULL';
      if (t) {
        params.push('%' + t + '%');
        where += ` AND (work_title ILIKE $1 OR object_name ILIKE $1 OR address ILIKE $1
                   OR object_address ILIKE $1 OR customer_name ILIKE $1 OR city ILIKE $1 OR work_number ILIKE $1)`;
      }
      return await db.query(
        `SELECT id, work_title, object_name, address, object_address, city, customer_name, work_status
           FROM works WHERE ${where}
          ORDER BY (work_status = 'active') DESC NULLS LAST, id DESC
          LIMIT ${lim}`, params
      ).catch(() => ({ rows: [] }));
    }
  });

  /**
   * Привязать объект (работу) к заявке — когда автоподбор не сработал.
   * Заказчик (18.10.2026): показывать инициатору список работ на выбор.
   * Права: инициатор заявки, PROC/TO/PROC-пул или привилегированные роли.
   * Менять можно только до решения директора (awaiting_dir): после согласования
   * объект влияет на расходы — там уже нельзя молча перевешивать.
   */
  fastify.post('/:id/work', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const b = req.body || {};
    const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id]);
    const pay = rows[0];
    if (!pay) return reply.code(404).send({ error: 'Не найдено' });
    const r = String(req.user.role || '');
    const isOwner = Number(pay.created_by) === Number(req.user.id);
    const isPriv = ['ADMIN', 'BUH', 'PROC', 'HEAD_PM', 'HEAD_TO'].includes(r) || /^DIRECTOR/.test(r);
    if (!isOwner && !isPriv) return reply.code(403).send({ error: 'Привязать объект может инициатор счёта или закупки' });
    /* D-579 (19.12.2026, заказчик): черновик (status='draft') — это счёт,
       который ещё НЕ отправлялся директору. Пользователь (Тапенов, 63×409 по
       счёту 665) пытался привязать объект в модалке черновика — сервер отвечал
       «Счёт уже рассмотрен директором», хотя решения не было. Разрешаем
       привязку на draft и awaiting_dir: до решения директора объект — обычное
       поле заявки. После решения (pending_payment и далее) — по-прежнему 409. */
    if (pay.status !== 'awaiting_dir' && pay.status !== 'draft') {
      return reply.code(409).send({ error: 'Счёт уже рассмотрен директором — объект не меняем', status: pay.status });
    }
    const workId = b.work_id == null || b.work_id === '' ? null : parseInt(b.work_id, 10);
    if (workId != null && !Number.isFinite(workId)) return reply.code(400).send({ error: 'Неверный work_id' });
    if (workId != null) {
      const w = await db.query('SELECT id, work_title, object_name FROM works WHERE id=$1 AND deleted_at IS NULL', [workId]);
      if (!w.rows[0]) return reply.code(404).send({ error: 'Объект не найден' });
    }
    const { rows: upd } = await db.query(
      `UPDATE payment_invoices SET work_id=$2, updated_at=NOW() WHERE id=$1 RETURNING *`, [id, workId]);
    // Синхронизируем карточку реестра (иначе расход по объекту не создастся).
    if (pay.doc_registry_id) {
      await db.query(`UPDATE doc_registry SET work_id=$2, updated_at=NOW() WHERE id=$1`, [pay.doc_registry_id, workId]).catch(() => {});
    }
    return { ok: true, work_id: upd[0].work_id, payment: decoratePayment(upd[0]) };
  });

  /**
   * V410 (заказчик 19.10.2026): переназначить ОТВЕТСТВЕННОГО за счёт.
   * Зачем: счета шлют десятки сотрудников с разных (в т.ч. личных) почт. Если
   * отправитель не опознан — заявка висит на офис-менеджере (Тумаевой), и она
   * ставит верного сотрудника ОДНИМ действием. При этом почта отправителя
   * ЗАПОМИНАЕТСЯ как алиас (user_email_aliases) — следующее письмо с неё
   * подтянет владельца само, без ручной работы.
   * Права: офис-менеджер, ADMIN, директора, бухгалтерия.
   */
  fastify.post('/:id/owner', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const r = String(req.user.role || '');
    const canReassign = ['ADMIN', 'BUH', 'OFFICE_MANAGER', 'PROC'].includes(r) || /^DIRECTOR/.test(r);
    if (!canReassign) return reply.code(403).send({ error: 'Переназначить ответственного может офис-менеджер, бухгалтерия или директор' });
    const newOwnerId = parseInt((req.body && req.body.user_id), 10);
    if (!Number.isFinite(newOwnerId)) return reply.code(400).send({ error: 'Неверный user_id' });
    const u = await db.query('SELECT id, name, role FROM users WHERE id=$1', [newOwnerId]);
    if (!u.rows[0]) return reply.code(404).send({ error: 'Пользователь не найден' });

    const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id]);
    const pay = rows[0];
    if (!pay) return reply.code(404).send({ error: 'Не найдено' });
    /* D-560q (двенадцатый L3-аудит 13.12.2026): у ОПЛАЧЕННОГО счёта
       переназначение автора переписывало историю — «кто заказал и внёс счёт»
       менялось после того, как деньги ушли, а `payment_doc_id`/ПП оставались.
       Акт сверки и разбор спора ведутся по инициатору: после оплаты он
       зафиксирован. Переназначение — до платежа. */
    if (hasPaymentFacts(pay)) {
      return reply.code(409).send({
        error: 'Счёт уже оплачен — ответственного менять нельзя',
        hint: 'Инициатор зафиксирован в истории платежа. Если счёт был заведён не тем сотрудником, '
          + 'это оформляется служебной запиской, а не правкой оплаченной карточки.',
        code: 'owner_paid_forbidden',
      });
    }
    const prevOwner = pay.created_by;

    await db.query('UPDATE payment_invoices SET created_by=$2, updated_at=NOW() WHERE id=$1', [id, newOwnerId]);
    if (pay.doc_registry_id) {
      await db.query('UPDATE doc_registry SET doc_owner_id=$2, created_by=$2, updated_by=$2, updated_at=NOW() WHERE id=$1',
        [pay.doc_registry_id, newOwnerId]).catch(() => {});
    }

    // Выучить алиас: почта отправителя письма → назначенный сотрудник.
    // Д-3 (верификатор 19.10.2026): НЕ перезаписываем достоверные привязки.
    // Учим ТОЛЬКО когда адрес ни в users.email, ни в employees.email не найден
    // (иначе подделанный `From` навсегда перевесит живого владельца корп. адреса).
    // И только INSERT — существующую запись не трогаем (DO NOTHING).
    let learned = null;
    try {
      const src = pay.source_email_id
        ? (await db.query('SELECT from_email FROM emails WHERE id=$1', [pay.source_email_id])).rows[0]
        : null;
      if (src && src.from_email) {
        const m = String(src.from_email).match(/<([^>]+)>/);
        const addr = String((m ? m[1] : src.from_email)).trim().toLowerCase();
        if (addr.includes('@')) {
          const known = await db.query(
            `SELECT 1 FROM users WHERE lower(email)=$1 AND is_active IS NOT FALSE
             UNION ALL
             SELECT 1 FROM employees e JOIN users u ON u.id=e.user_id
              WHERE lower(e.email)=$1 AND u.is_active IS NOT FALSE
             LIMIT 1`, [addr]);
          if (!known.rows.length) {
            const ins = await db.query(
              `INSERT INTO user_email_aliases(email, user_id, source, label, created_by)
               VALUES($1,$2,'learned',$3,$4)
               ON CONFLICT (lower(email)) DO NOTHING
               RETURNING id`,
              [addr, newOwnerId, u.rows[0].name || null, req.user.id]).catch(() => ({ rows: [] }));
            if (ins.rows && ins.rows.length) learned = addr;
          }
        }
      }
    } catch (_) { /* алиас — не блокер */ }

    // Уведомить нового ответственного и офис-менеджера (кто и что перевесил).
    try {
      const { createNotification } = require('../services/notify');
      Promise.resolve(createNotification(db, {
        user_id: newOwnerId,
        title: `Счёт #${id}: вы назначены ответственным`,
        message: `${pay.supplier_name || ''} — ${pay.amount || ''}`,
        type: 'payment_invoice_owner_changed',
        link: `#/my-procurement`
      })).catch(() => {});
      if (prevOwner && Number(prevOwner) !== Number(req.user.id)) {
        Promise.resolve(createNotification(db, {
          user_id: prevOwner,
          title: `Счёт #${id}: ответственный изменён`,
          message: `Теперь за счёт отвечает ${u.rows[0].name || ('#' + newOwnerId)}`,
          type: 'payment_invoice_owner_changed',
          link: `#/my-procurement`
        })).catch(() => {});
      }
    } catch (_) { /* уведомления не критичны */ }

    return { ok: true, owner_id: newOwnerId, prev_owner_id: prevOwner, learned_alias: learned };
  });

  // ─── 04.12.2026: файл ПЛАТЁЖКИ инициатору и директору ──────────────────────
  //
  // Жалоба заказчика: «ни инициатор ни директор не видят платёжки». Платёжка
  // хранилась в `pp_file_path`, но отдавалась ТОЛЬКО в модалке бухгалтера при
  // оплате. После оплаты документ исчезал: инициатор видел «Оплачен» и не мог
  // убедиться, что деньги ушли и по каким реквизитам.
  //
  // Права — те же, что у скана счёта (D-226): право на файл не шире права
  // видеть сам счёт. Здесь добавляем «оплачен» в условие видимости: после
  // оплаты счёт уже не в очереди (`awaiting_dir`/`pending_payment`), но
  // инициатор и директор должны продолжать видеть закрывающий документ.
  fastify.get('/:id/pp-file', { preHandler: [fastify.requireRoles(FILE_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const { rows } = await db.query(
      `SELECT pp_file_path, pp_file_name, created_by, status, payment_status FROM payment_invoices WHERE id=$1`, [id]);
    const row = rows[0];
    if (!row) return reply.code(404).send({ error: 'Счёт не найден' });
    if (!row.pp_file_path) return reply.code(404).send({ error: 'Платёжка не приложена' });

    const role = String(req.user.role || '');
    const isOwner = Number(row.created_by) === Number(req.user.id);
    const privileged = DIR_ROLES.includes(role) || BUH_ROLES.includes(role);
    /* Права: платёжка — банковский документ с реквизитами.
       Доступ ТОЛЬКО инициатору счёта и тем, кто решает/платит (директора,
       бухгалтерия, ADMIN). Остальным — ничего, даже если счёт в их очереди.

       Так было не сразу: первая версия пускала «FILE_ROLES при условии, что
       счёт оплачен», и это открывало платёжку ЛЮБОМУ PM компании на любом
       оплаченном счёте (проверено тестом: чужой PM получал 200). Широкий
       `FILE_ROLES` уместен для скана самого счёта — он и так виден очереди, —
       но не для выписки банка. */
    if (!privileged && !isOwner) {
      return reply.code(403).send({ error: 'Нет доступа к платёжке' });
    }

    const full = uploadFsPath(row.pp_file_path);
    if (!full || !fs.existsSync(full)) {
      return reply.code(404).send({ error: 'Файл платёжки не найден на диске' });
    }
    const name = row.pp_file_name || path.basename(full);
    const ext = path.extname(full).toLowerCase();
    const { safeContentType } = require('../lib/upload-ext');
    const ct = safeContentType(ext, null);
    reply.header('Content-Type', ct);
    // Платёжка — банковский документ. Отдаём inline (PDF/картинка), остальное
    // скачиванием; `.html` и прочее исполняемое в браузере — только attachment.
    const inline = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(ct);
    reply.header('Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(name)}"`);
    return reply.send(fs.createReadStream(full));
  });

  // Auth-gated file stream
  fastify.get('/:id/file', { preHandler: [fastify.requireRoles(FILE_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const { rows } = await db.query('SELECT file_path, file_name, created_by, status, pay_timing, payment_status FROM payment_invoices WHERE id=$1', [id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    // D-226/#4 (21.09, независимый верификатор): право на ФАЙЛ не шире права видеть САМ счёт.
    // Раньше файл раздавался широкому списку ролей (в т.ч. PM), хотя очередь директора им
    // отдаёт 403 — то есть роль, которой счёт не виден, могла выкачать его реквизиты.
    // Разрешаем: директор/бухгалтер/ADMIN (решают и платят), инициатор счёта, либо роль из FILE_ROLES
    // только если счёт в публичной очереди (ждёт решения/оплаты) — т.е. реально «виден» в своём разделе.
    const r = String(req.user.role || '');
    const isDir = DIR_ROLES.includes(r);
    const isBuh = BUH_ROLES.includes(r);
    const isOwner = Number(rows[0].created_by) === Number(req.user.id);
    const visible = rows[0].status === 'awaiting_dir' || rows[0].payment_status === 'pending_payment';
    if (!isDir && !isBuh && !isOwner && !(FILE_ROLES.includes(r) && visible)) {
      return reply.code(403).send({ error: 'Нет доступа к файлу счёта' });
    }
    const fsPath = uploadFsPath(rows[0].file_path);
    if (!fsPath || !fs.existsSync(fsPath)) {
      return reply.code(404).send({ error: 'Файл счёта не найден на диске' });
    }
    const name = rows[0].file_name || path.basename(fsPath);
    // D-220 (20.09): тип — по расширению РЕАЛЬНОГО файла на диске (а не по имени из БД),
    // неизвестное/исполняемое → attachment/octet-stream. Иначе `.html` исполнялся inline.
    const ext = path.extname(fsPath).toLowerCase();
    const { safeContentType } = require('../lib/upload-ext');
    const ct = safeContentType(ext, null);
    reply.header('Content-Type', ct);
    if (ct === 'application/octet-stream') {
      reply.header('Content-Disposition', `attachment; filename="${encodeURIComponent(name)}"`);
    } else {
      reply.header('Content-Disposition', `inline; filename="${encodeURIComponent(name)}"`);
    }
    return reply.send(fs.createReadStream(fsPath));
  });

  // Standalone create (ТО / закупщик)
  fastify.post('/', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const b = req.body || {};
    const amount = num(b.amount);
    // V412: разрешаем создать карточку с нулевой суммой, когда есть ФАЙЛ.
    // Это потоковая загрузка (модалка партии): файл загружен → карточка создана →
    // OCR заполнит сумму. Раньше требовалось amount>0, и загрузка падала.
    const allowZeroAmount = !!(b.file_path || b.file_name);
    if (amount <= 0 && !(b.line_items && b.line_items.length) && !allowZeroAmount) {
      return reply.code(400).send({ error: 'Укажите сумму или позиции' });
    }
    const filePath = normalizeUploadUrl(b.file_path);
    if (!filePath) {
      return reply.code(400).send({ error: 'Прикрепите файл счёта' });
    }
    if (!(b.supplier_name || b.supplier_id)) {
      // V412: при потоковой загрузке поставщик ещё не распознан — ставим заглушку,
      // OCR заменит её. Иначе загрузка падала бы на пустом поле.
      if (!allowZeroAmount) return reply.code(400).send({ error: 'Укажите поставщика' });
      b.supplier_name = 'Распознаётся…';
    }
    // V544-fix3 (03.12.2026): модалка шлёт `line_items_json`, а здесь читался
    // только `line_items` — позиции МОЛЧА терялись при создании черновика.
    // Из-за этого гейт «позиции ≠ сумма» не срабатывал на новых заявках, а
    // разобранные OCR позиции не доезжали ни до реестра, ни до каталога.
    const lines = Array.isArray(b.line_items) ? b.line_items
      : (Array.isArray(b.line_items_json) ? b.line_items_json : []);
    const sum = amount > 0 ? amount : lines.reduce((s, l) => s + num(l.unit_price) * num(l.qty || l.quantity || 1), 0);
    // D-369: та же проверка ставки, что в PATCH. POST с vat_rate=18 отдавал
    // 500 от numeric-overflow — импорты и интеграции получали «внутреннюю
    // ошибку» вместо понятного «ставка должна быть 0/5/7/10/20/22».
    const vatErr = validateVatRate(b.vat_rate);
    if (vatErr) return reply.code(400).send(vatErr);
    const timing = b.pay_timing === 'deferred' ? 'deferred' : 'immediate';
    // V404: автоподбор договора-основания из реестра + объект/работа.
    // Заказчик: «договора в счёте нет в CRM — как подсветится?» → помечаем
    // contract_missing, договор молча НЕ создаём.
    let contractId = b.contract_id || null;
    let contractMissing = false;
    if (!contractId && b.contract_basis_number) {
      try {
        const { matchContract, matchWork } = require('../services/contract-match');
        const cm = await matchContract(db, { number: b.contract_basis_number, counterpartyName: b.supplier_name });
        if (cm.found) contractId = cm.contract.id; else contractMissing = true;
        if (!b.work_id && b.work_hint) {
          const wm = await matchWork(db, b.work_hint);
          if (wm.found) b.work_id = wm.work.id;
        }
      } catch (e) { fastify.log.warn('[payment-invoices] contract match: ' + e.message); }
    }
    const { rows } = await db.query(
      `INSERT INTO payment_invoices(
         status, supplier_name, supplier_id, amount, due_date, file_path, file_name,
         basis_type, basis_text, work_id, contract_id, line_items_json, requires_payment, created_by, pay_timing,
         contract_basis_number, contract_missing, work_hint, invoice_number, invoice_date,
         spend_kind, sf_due_at, service_done_at, sf_basis,
         counterparty_inn, comment_text,
         vat_amount, vat_rate, amount_net,
         -- V483: за чей счёт доставка (ставит мастер или ИИ при распознавании).
         delivery_payer, delivery_payer_note, delivery_payer_source,
         -- D-566 (02.12.2026, заказчик): комментарий инициатора директору.
         -- Без этой колонки текст, введённый в модалке «Новое согласование»,
         -- молча отбрасывался — поля в форме не было, а если бы и было,
         -- сервер бы его не сохранил.
         initiator_note,
         dept_code, payment_kind, receive_channel,
         contract_mode, contract_label, contract_date,
         purpose_customer, purpose_asgard, purpose_consumables,
         counterparty_email, counterparty_phone, initiator_obs_wanted,
         payment_schedule,
         approval_deadline, is_urgent, initiator_intent,
         draft_updated_at
       ) VALUES(
         'draft', $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10, $11::jsonb, true, $12, $13,
         $14, $15, $16, $17, $18,
         $19, $20::date, $21::date, $22,
         $23, $24,
         $25::numeric, $26::numeric, $27::numeric,
         $28, $29, $30,
         $31,
         $32, $33, $34,
         $35, $36, $37::date,
         $38, $39, $40,
         $41, $42, $43,
         $44::jsonb,
         $45::date, $46, $47,
         NOW()
       ) RETURNING *`,
      [
        b.supplier_name || null,
        b.supplier_id || null,
        sum,
        b.due_date || null,
        filePath,
        b.file_name || null,
        b.basis_type || 'other',
        b.basis_text || null,
        b.work_id || null,
        contractId,
        JSON.stringify(lines),
        req.user.id,
        timing,
        b.contract_basis_number || null,
        contractMissing,
        // work_hint — varchar(200). Без обрезки PATCH/INSERT даёт 22001 (18× с 7.12).
        b.work_hint ? String(b.work_hint).trim().slice(0, 200) || null : null,
        b.invoice_number || null,
        b.invoice_date || null,
        // D-368: вид расхода и условия закрывающих. Валидируем белым списком —
        // CHECK-констрейнт иначе отклонит вставку.
        ['work', 'warehouse', 'office', 'other'].includes(String(b.spend_kind || '')) ? b.spend_kind : null,
        b.sf_due_at || null,
        b.service_done_at || null,
        ['invoice', 'service'].includes(String(b.sf_basis || '')) ? b.sf_basis : null,
        b.counterparty_inn || null,
        b.comment_text || null,
        // D-369: НДС сохраняем уже при создании черновика. Раньше INSERT его не
        // принимал — если пользователь закрывал шторку между POST и PATCH (или
        // PATCH падал по сети), НДС терялся навсегда и счёт уходил с НДС 0.
        b.vat_amount != null ? Number(b.vat_amount) : null,
        b.vat_rate != null ? Number(b.vat_rate) : null,
        b.amount_net != null ? Number(b.amount_net) : null,
        // V483: за чей счёт доставка. Белый список — иначе CHECK отклонит вставку.
        ['included', 'ours_separate', 'supplier', 'other', 'none'].includes(String(b.delivery_payer || ''))
          ? b.delivery_payer : null,
        b.delivery_payer_note ? String(b.delivery_payer_note).slice(0, 200) : null,
        ['ai', 'manual'].includes(String(b.delivery_payer_source || ''))
          ? b.delivery_payer_source : (b.delivery_payer ? 'manual' : null),
        // D-566: комментарий инициатора директору — 2000 символов, обрезаем.
        b.initiator_note ? String(b.initiator_note).trim().slice(0, 2000) || null : null,
        // ═══ V544: поля реестра. Валидируем белыми списками — CHECK-констрейнт
        // в payment_invoices иначе отклонит вставку и счёт не создастся.
        ['office', 'chancery', 'tender', 'pdo', 'pto',
          'directorate', 'it', 'hr', 'buh', 'other'].includes(String(b.dept_code || ''))
          ? b.dept_code : null,
        ['prepay', 'postpay', 'partial'].includes(String(b.payment_kind || ''))
          ? b.payment_kind : null,
        ['edo', 'scan', 'original'].includes(String(b.receive_channel || ''))
          ? b.receive_channel : null,
        ['linked', 'created', 'once', 'general', 'none'].includes(String(b.contract_mode || ''))
          ? b.contract_mode : 'none',
        b.contract_label ? String(b.contract_label).trim().slice(0, 200) || null : null,
        b.contract_date || null,
        b.purpose_customer === true,
        b.purpose_asgard === true,
        b.purpose_consumables === true,
        b.counterparty_email ? String(b.counterparty_email).trim().slice(0, 200) || null : null,
        b.counterparty_phone ? String(b.counterparty_phone).trim().slice(0, 200) || null : null,
        b.initiator_obs_wanted === true,
        JSON.stringify(Array.isArray(b.payment_schedule) ? b.payment_schedule : []),
        // D-576: «Согласовать до» + «Срочный счёт» (см. ту же логику в PATCH).
        (b.approval_deadline && /^\d{4}-\d{2}-\d{2}$/.test(String(b.approval_deadline).slice(0, 10)))
          ? String(b.approval_deadline).slice(0, 10) : null,
        b.is_urgent === true,
        b.is_urgent === true ? 'urgent' : (b.initiator_intent === 'urgent' ? 'urgent' : null),
      ]
    );
    const pay = rows[0];
    // D-322 (заказчик 21.10.2026): «когда человек на вкладке согласования
    // отправляет заявку — должен добавить поставщика, если такого нет».
    // Если поставщик не выбран из справочника, а имя/ИНН есть — находим или
    // заводим карточку сразу, иначе в платёжке не будет реквизитов.
    //
    // D-370 (найдено на сквозном прогоне). При потоковой загрузке сюда
    // приходит заглушка `supplier_name = 'Распознаётся…'` и пустой ИНН.
    // Раньше из неё заводилась НАСТОЯЩАЯ карточка поставщика «Распознаётся…»
    // (id=28 на стенде), после чего ВСЕ счета с неустановленным контрагентом
    // привязывались к ней: в платёжке оказывались реквизиты чужого поставщика,
    // а поля ИНН/КПП оставались пустыми. Распознавание потом заполняло имя,
    // но `supplier_id` уже указывал на мусорную карточку.
    //
    // Поэтому заглушку и пустой ИНН в справочник не пускаем: поставщика
    // заведёт распознавание (recognizeAndFill) или сама отправка.
    const isStubSupplier = !b.supplier_name || b.supplier_name === 'Распознаётся…';
    if (!pay.supplier_id && !isStubSupplier && (b.supplier_name || b.counterparty_inn)) {
      try {
        const { ensureSupplier } = require('../services/supplier-resolve');
        const dcOwn = require('../services/doc-classifier');
        const ownInnStr2 = await dcOwn.ownInn(db).catch(() => '');
        const sup = await ensureSupplier(db, {
          inn: b.counterparty_inn || null,
          counterparty_name: b.supplier_name || null
        }, { ownInn: ownInnStr2, createdBy: req.user.id });
        if (sup.id) {
          await db.query('UPDATE payment_invoices SET supplier_id=$2, updated_at=NOW() WHERE id=$1', [pay.id, sup.id]);
          pay.supplier_id = sup.id;
          if (sup.created) fastify.log.info(`[payment-invoices] заведён поставщик #${sup.id} «${b.supplier_name}»`);
        }
      } catch (e) {
        fastify.log.warn('[payment-invoices] ensureSupplier on create: ' + (e && e.message));
      }
    }
    // D-316 (заказчик 20.10.2026): «почему я закрыл и вышел, а счета ушли
    // директору без подтверждения?». Здесь РАНЬШЕ было:
    //   • stampExpiry() — TTL согласования 72ч
    //   • paymentMail.sendDirectorMail() — письмо директору
    //   • createNotification() — уведомления всем директорам
    // То есть загрузка файла == отправка директору, а кнопка «Отправить»
    // была бутафорией. Теперь карточка создаётся ЧЕРНОВИКОМ (status='draft'):
    // ни письма, ни TTL, ни уведомлений. Отправка — POST /:id/submit после
    // явного подтверждения пользователя.
    try {
      // V544 (03.12.2026): каталог/маркетплейс наполняем ТОЛЬКО по реальным
      // позициям счёта. Раньше здесь стоял вызов ДО распознавания: `lines` пуст,
      // срабатывал header-fallback и в каталог попадала карточка «Счёт #495»
      // с ценой всей суммы. Наполнение переехало в recognizeAndFill, где
      // позиции уже разобраны и известны номер/дата счёта.
      //
      // Если позиции пришли сразу с формой (ручной ввод) — наполняем и здесь,
      // но с привязкой к документу и источником payment_invoice.
      if (lines.length) {
        await enrichCatalogFromLines(db, {
          lines,
          supplierName: pay.supplier_name,
          supplierId: pay.supplier_id,
          userId: req.user.id,
          source: 'quote',
          invoiceSource: 'payment_invoice',
          invoiceNumber: pay.invoice_number || null,
          invoiceDate: pay.invoice_date || null
        });
      }
    } catch (e) {
      fastify.log.warn('[payment-invoices] catalog enrich: ' + e.message);
    }

    // D-320 (заказчик 21.10.2026): «что за "Распознаётся…"? Если счёт не успел
    // распознаться до отправки — распознавать в фоне и добирать данные, а не
    // показывать его сырым».
    //
    // Раньше карточка с файлом создавалась с заглушкой «Распознаётся…»/0 ₽, и
    // если инициатор сразу нажимал «Отправить», директор видел мусор в очереди.
    // Теперь OCR+разбор запускаются СРАЗУ после создания (не блокируя ответ) и
    // добирают поставщика, ИНН, сумму, номер, дату, срок и объект.
    // Отправка директору без ключевых полей блокируется отдельно (см. /submit).
    if (!b.supplier_name || b.supplier_name === 'Распознаётся…' || !(sum > 0)) {
      scheduleRecognize(fastify, pay.id);
    }
    return { ...decoratePayment(pay), mail: { sent: false, reason: 'draft' }, recognizing: true };
  });

  /**
   * D-320: фоновое распознавание только что загруженного счёта.
   * Не блокирует HTTP-ответ, ошибки не ломают создание карточки.
   * Идемпотентно: повторный запуск перезаписывает только «пустые»/заглушечные поля.
   */
  function scheduleRecognize(fastify, paymentId) {
    const run = async () => {
      try {
        await recognizeAndFill(db, fastify.log, paymentId);
      } catch (e) {
        fastify.log.warn('[payment-invoices] background recognize #' + paymentId + ': ' + (e && e.message));
      }
    };
    // setImmediate: ответ уходит пользователю первым, OCR — после.
    if (typeof setImmediate === 'function') setImmediate(() => { run(); });
    else setTimeout(() => { run(); }, 0);
  }

  /**
   * Распознать файл заявки и добрать данные. Используется и в фоне, и из
   * POST /:id/recognize (кнопка «Распознать заново»).
   * @returns {Promise<{ok:boolean, fields?:object, reason?:string}>}
   */
  async function recognizeAndFill(db, log, paymentId) {
    const pay = (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [paymentId])).rows[0];
    if (!pay) return { ok: false, reason: 'not_found' };
    /* D-560l: распознавание «добирает пустое», но при пустых денежных полях
       (`amount`, `vat_amount`, `amount_net`, `invoice_number`) пишет их из скана.
       У счёта с движением денег это переписало бы сумму, по которой уже
       проведён платёж. Отказываем здесь, а не только на маршруте `/recognize`:
       функция вызывается ещё из `attach-invoice` и авторазбора. */
    if (isInvoicePaused(pay)) return { ok: false, reason: 'paused_forbidden' };
    if (hasPaymentFacts(pay)) return { ok: false, reason: 'paid_forbidden' };
    if (!pay.file_path) return { ok: false, reason: 'no_file' };

    // Текст файла: тот же конвейер, что у почтового intake (PDF → OCR/слой, картинки → OCR).
    let text = '';
    try {
      const nodePath = require('node:path');
      const fs = require('fs');
      const baseUploads = nodePath.resolve(process.env.UPLOAD_DIR || process.env.UPLOADS_DIR || nodePath.join(process.cwd(), 'uploads'));
      // D-320: путь бывает абсолютным (/uploads/…), относительным (uploads/…) или
      // без префикса — пробуем все варианты, иначе файл «не находится».
      const rawPath = String(pay.file_path || '');
      const rel = rawPath.replace(/^\/?uploads\//i, '').replace(/^[\\/]+/, '');
      const candidates = [
        rawPath,
        nodePath.join(process.cwd(), rawPath.replace(/^\/+/, '')),
        nodePath.join(baseUploads, rel),
        nodePath.join(process.cwd(), 'public', rawPath.replace(/^\/+/, ''))
      ];
      const full = candidates.find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } });
      if (!full) return { ok: false, reason: 'file_missing' };
      // 04.12.2026 (заказчик): «Ворд и эксель нельзя согласовать — модалка их не
      // видит». Здесь стояли две ветки (pdf / картинка) и `unsupported_type` на
      // всё остальное: .docx и .xlsx доезжали до диска, карточка создавалась, но
      // текст не извлекался — поля оставались пустыми, отправка блокировалась
      // «нет поставщика». Теперь разбор ОДИН для любого формата, чтобы десктоп,
      // телефон и почтовый intake не разъезжались.
      const docText = require('../services/invoice-doc-text');
      const got = await docText.extractInvoiceFileText(full, pay.file_name);
      if (!got.ok) {
        // Файл НЕ теряем: причина уходит в ответ, поля человек заполнит руками.
        return { ok: false, reason: got.reason || 'no_text', message: got.message, engine: got.engine };
      }
      text = got.text;
    } catch (e) {
      return { ok: false, reason: 'ocr_error: ' + (e && e.message) };
    }
    if (!String(text).trim()) return { ok: false, reason: 'no_text' };

    // Тип документа: наше исходящее письмо счётом не считаем (D-319).
    const dc = require('../services/doc-classifier');
    const ownInnStr = await dc.ownInn(db).catch(() => '');
    const cls = dc.classifyDocument(text, { ownInn: ownInnStr, fileName: pay.file_name });
    if (cls.kind === 'letter') {
      // Помечаем карточку: это не счёт. Отправлять директору её нельзя.
      await db.query(
        `UPDATE payment_invoices SET supplier_name=COALESCE(NULLIF(supplier_name,'Распознаётся…'),
            'Документ без счёта (письмо)'), updated_at=NOW() WHERE id=$1`, [paymentId]);
      return { ok: false, reason: 'not_invoice', kind: cls.kind, fields: {} };
    }

    const { extractInvoice } = require('../services/invoice-extract');
    let parsed = extractInvoice(text, { ownInn: ownInnStr });
    // ИИ-разбор — как в почтовом intake (основной путь), если доступен.
    try {
      const aiEx = require('../services/invoice-ai-extract');
      const ai = await aiEx.extractByAI(text, { db });
      if (ai && ai.ok && ai.data) {
        const merged = aiEx.mergeWithRegex(ai.data, parsed);
        parsed = merged.parsed;
      }
    } catch (_) { /* регулярки уже дали что смогли */ }

    // V498/V554: заявка (перевозка/утилизация) — не гоняем как счёт.
    // Создаём строку реестра package_type=request и отдаём поля заявки.
    if (cls.kind === 'request') {
      const reqIntake = require('../services/request-intake');
      const freshPay = (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [paymentId])).rows[0] || pay;
      // Дозаполним пустые поля PI из разбора, чтобы stub-гейт на submit прошёл.
      const isStubName = !freshPay.supplier_name || freshPay.supplier_name === 'Распознаётся…';
      const patchReq = [];
      const valsReq = [paymentId];
      const execName = freshPay.supplier_name && !isStubName
        ? freshPay.supplier_name
        : (parsed.counterparty_name || parsed.payee_name || null);
      if (isStubName && execName) {
        valsReq.push(String(execName).slice(0, 200));
        patchReq.push(`supplier_name=$${valsReq.length}`);
      }
      const amt = Number(freshPay.amount) > 0 ? Number(freshPay.amount)
        : (Number(parsed.amount_gross) > 0 ? Number(parsed.amount_gross) : null);
      if (!(Number(freshPay.amount) > 0) && amt) {
        valsReq.push(amt); patchReq.push(`amount=$${valsReq.length}`);
      }
      if (!freshPay.invoice_number && (parsed.invoice_number || null)) {
        valsReq.push(String(parsed.invoice_number).slice(0, 60));
        patchReq.push(`invoice_number=$${valsReq.length}`);
      }
      if (!freshPay.invoice_date && parsed.invoice_date) {
        valsReq.push(parsed.invoice_date);
        patchReq.push(`invoice_date=$${valsReq.length}::date`);
      }
      if (!freshPay.counterparty_inn && parsed.inn) {
        valsReq.push(String(parsed.inn).replace(/\D/g, '').slice(0, 12));
        patchReq.push(`counterparty_inn=$${valsReq.length}`);
      }
      if (patchReq.length) {
        await db.query(
          `UPDATE payment_invoices SET ${patchReq.join(', ')}, updated_at=NOW() WHERE id=$1`,
          valsReq);
      }
      const payAfter = (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [paymentId])).rows[0] || freshPay;
      let reqRes;
      try {
        reqRes = await reqIntake.createRequestFromPayment(db, {
          payment: payAfter,
          text,
          parsed,
          filePath: payAfter.file_path,
          fileName: payAfter.file_name,
          userId: payAfter.created_by,
          log: log || console,
        });
      } catch (e) {
        return { ok: false, reason: 'request_create_failed', kind: 'request', error: e.message, fields: {} };
      }
      const kind = reqRes.kind || reqIntake.detectRequestKind(text);
      return {
        ok: true,
        kind: 'request',
        is_request: true,
        doc_registry_id: reqRes.docId,
        fields: {
          supplier_name: payAfter.supplier_name,
          inn: payAfter.counterparty_inn || parsed.inn || null,
          invoice_number: payAfter.invoice_number || reqRes.number || null,
          invoice_date: payAfter.invoice_date || null,
          amount: Number(payAfter.amount) || reqRes.amount || null,
          amount_net: Number(payAfter.amount) || reqRes.amount || null,
          vat_amount: 0,
          vat_rate: 0,
          request_kind: kind,
          request_route: reqRes.route || reqIntake.extractRoute(text),
          request_terms: reqRes.terms || reqIntake.detectTerms(text),
          request_period: reqRes.period || reqIntake.extractPeriod(text),
          package_type: 'request',
          is_request: true,
          lines: Array.isArray(parsed.lines) ? parsed.lines : [],
        },
      };
    }

    // Добираем ТОЛЬКО пустые/заглушечные поля: ручные правки не затираем.
    const isStub = !pay.supplier_name || pay.supplier_name === 'Распознаётся…';
    const patch = [];
    const vals = [];
    const setIf = (col, val, cast) => {
      if (val == null || val === '') return;
      vals.push(val);
      patch.push(`${col}=$${vals.length}${cast || ''}`);
    };
    if (isStub && parsed.counterparty_name) setIf('supplier_name', parsed.counterparty_name);
    // D-370: ИНН распознаётся (parsed.inn), но в карточку не попадал — поле
    // оставалось пустым, и бухгалтерия не видела реквизит в заявке.
    // Раньше ИНН жил только в `suppliers`, куда его писала ensureSupplier.
    // Условие через `!pay.counterparty_inn` недостаточно: после POST там может
    // лежать пустая строка, и `!''` === true даёт запись, а вот проверка
    // `pay.counterparty_inn` в других местах ведёт себя иначе. Сравниваем строго.
    const curInn = String(pay.counterparty_inn || '').trim();
    if (!curInn && parsed.inn) setIf('counterparty_inn', String(parsed.inn));
    if (!(Number(pay.amount) > 0) && parsed.amount_gross != null) setIf('amount', parsed.amount_gross, '::numeric');
    if (!pay.invoice_number && parsed.invoice_number) setIf('invoice_number', parsed.invoice_number);
    if (!pay.invoice_date && parsed.invoice_date) setIf('invoice_date', parsed.invoice_date, '::date');
    if (!pay.due_date && parsed.payment_due_at) setIf('due_date', parsed.payment_due_at, '::date');
    if (pay.vat_amount == null && parsed.vat_amount != null) setIf('vat_amount', parsed.vat_amount, '::numeric');
    if (pay.vat_rate == null && parsed.vat_rate != null) setIf('vat_rate', parsed.vat_rate, '::numeric');
    if (pay.amount_net == null && parsed.amount_net != null) setIf('amount_net', parsed.amount_net, '::numeric');
    if (!pay.contract_basis_number && parsed.contract_basis && parsed.contract_basis.number) {
      setIf('contract_basis_number', parsed.contract_basis.number);
    }
    if (!pay.work_hint && parsed.work_hint) {
      setIf('work_hint', String(parsed.work_hint).trim().slice(0, 200));
    }
    // V483: за чей счёт доставка. Только «добираем пустое»: если человек уже
    // выбрал вариант вручную — распознавание его не перебивает, даже если ИИ
    // увидел в счёте другое. Источник помечаем 'ai', чтобы UI мог показать
    // «распознано, проверьте».
    if (!pay.delivery_payer && parsed.delivery_payer) {
      setIf('delivery_payer', parsed.delivery_payer, '::text');
      setIf('delivery_payer_source', 'ai', '::text');
    }
    // 09.12.2026: позиции из AI/regex жили в parsed.lines, но в PI НЕ писались —
    // только в каталог. Сканы NAPS2 (#560/#561) проходили OCR+AI, а
    // line_items_json оставался [] → FAIL конвейера «карточки неполные».
    // Добираем пустое; ручные позиции не затираем.
    {
      const curLines = Array.isArray(pay.line_items_json) ? pay.line_items_json : [];
      const parsedLines = Array.isArray(parsed.lines) ? parsed.lines : [];
      if (!curLines.length && parsedLines.length) {
        setIf('line_items_json', JSON.stringify(parsedLines), '::jsonb');
      }
    }
    /* 15.12.2026: если ни регулярки, ни ИИ в этом проходе не дали позиций,
       пробуем общий сервис (регулярки + повторный ИИ по уже извлечённому
       тексту; OCR заново не гоняем). Запись — только при сходке с итогом. */
    {
      const parsedLines = Array.isArray(parsed.lines) ? parsed.lines : [];
      const curLines = Array.isArray(pay.line_items_json) ? pay.line_items_json : [];
      if (!parsedLines.length && !curLines.length) {
        try {
          const { linesFromText, saveLines } = require('../services/invoice-lines-fill');
          const got = await linesFromText(text, { db });
          if (got.lines.length) {
            const fresh = (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [paymentId])).rows[0] || pay;
            const saved = await saveLines(db, fresh, got.lines);
            if (saved.ok) {
              parsed.lines = got.lines;
              log?.info?.(`[recognize] #${paymentId}: позиций ${got.lines.length} (${got.source})`);
            }
          }
        } catch (e) {
          log?.warn?.('[payment-invoices] lines fallback: ' + (e && e.message));
        }
      }
    }

    // Поставщик по ИНН (если он есть и это не наш ИНН — D-319).
    // D-322 (заказчик 21.10.2026): «если поставщика нет — пусть он заводит
    // карточку сам». Раньше при отсутствии карточки supplier_id оставался пуст,
    // и в платёжке не было реквизитов (бухгалтерия вбивала руками). Теперь
    // создаём карточку из распознанных реквизитов счёта.
    if (parsed.inn && String(parsed.inn) !== String(ownInnStr || '')) {
      try {
        const { ensureSupplier } = require('../services/supplier-resolve');
        const sup = await ensureSupplier(db, parsed, { ownInn: ownInnStr, createdBy: pay.created_by });
        // D-370: перепривязываем и тогда, когда стоит МУСОРНАЯ карточка
        // «Распознаётся…» (раньше её заводил POST /). Без этого счёт навсегда
        // оставался с поставщиком-заглушкой и без реквизитов в платёжке.
        let stale = false;
        if (pay.supplier_id) {
          const cur = await db.query('SELECT name, inn FROM suppliers WHERE id=$1', [pay.supplier_id]).catch(() => ({ rows: [] }));
          const cn = cur.rows[0];
          stale = !!cn && (!cn.inn && (!cn.name || cn.name === 'Распознаётся…'));
        }
        if (sup.id && (!pay.supplier_id || (stale && sup.id !== pay.supplier_id))) {
          setIf('supplier_id', sup.id, '::int');
        }
        if (sup.created) log?.info?.(`[recognize] #${paymentId}: заведён поставщик #${sup.id} «${parsed.counterparty_name}»`);
      } catch (e) {
        log?.warn?.('[payment-invoices] ensureSupplier: ' + (e && e.message));
      }
    }

    // Объект и договор — тем же сопоставителем, что в intake.
    try {
      const { matchWork, matchContract } = require('../services/contract-match');
      const hint = pay.work_hint || parsed.work_hint;
      if (!pay.work_id && hint) {
        const wm = await matchWork(hint);
        if (wm.found && wm.work) setIf('work_id', wm.work.id, '::int');
      }
      const cnum = pay.contract_basis_number || (parsed.contract_basis && parsed.contract_basis.number);
      if (!pay.contract_id && cnum) {
        const cm = await matchContract(db, {
          number: cnum,
          counterpartyInn: parsed.inn,
          counterpartyName: parsed.counterparty_name || pay.supplier_name
        });
        if (cm.found && cm.contract) setIf('contract_id', cm.contract.id, '::int');
      }
    } catch (_) { /* не критично */ }

    if (patch.length) {
      vals.push(paymentId);
      /* D-560m (восьмой L3-аудит 13.12.2026): гейт `hasPaymentFacts` выше — в
         JS, а сам UPDATE шёл без условий. Между чтением записи и записью платёж
         успевает пройти, и распознавание дописывает сумму/номер оплаченного
         счёта. Барьер продублирован в самом UPDATE: промах = ничего не пишем. */
      await db.query(
        `UPDATE payment_invoices SET ${patch.join(', ')}, updated_at=NOW()
          WHERE id=$${vals.length}
            AND COALESCE(payment_status,'') NOT IN
                ('paid','cash_issued','cash_received','expense_reported')
            AND COALESCE(status,'') <> 'paid'
            AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
            AND payment_doc_id IS NULL
            AND COALESCE(pause_reason,'') = ''`,
        vals);
    }
    log?.info?.(`[recognize] #${paymentId}: обновлено полей ${patch.length}, текст ${String(text).length} симв.`);

    // ═══ V544 (03.12.2026): каталог/маркетплейс наполняем ЗДЕСЬ, после OCR.
    //
    // Раньше это делал POST создания черновика — ДО распознавания. Позиций ещё
    // не было, срабатывал header-fallback, и на витрину попадала «карточка»
    // с названием «Счёт #495» и ценой всей суммы. Теперь строки берём из
    // разбора и передаём привязку к документу (номер/дата), чтобы история цен
    // связалась с реестром.
    try {
      const parsedLines = Array.isArray(parsed.lines) ? parsed.lines : [];
      if (parsedLines.length) {
        const { enrichCatalogFromLines } = require('../services/catalog-from-invoice');
        const docId = pay.doc_registry_id || (await db.query(
          `SELECT id FROM doc_registry WHERE payment_invoice_id=$1 AND deleted_at IS NULL LIMIT 1`,
          [paymentId]).catch(() => ({ rows: [] }))).rows[0]?.id || null;
        await enrichCatalogFromLines(db, {
          lines: parsedLines,
          supplierName: parsed.counterparty_name || pay.supplier_name,
          supplierId: pay.supplier_id || null,
          userId: pay.created_by,
          source: 'quote',
          invoiceSource: 'payment_invoice',
          docRegistryId: docId,
          invoiceNumber: parsed.invoice_number || pay.invoice_number || null,
          invoiceDate: parsed.invoice_date || pay.invoice_date || null
        });
        log?.info?.(`[recognize] #${paymentId}: каталог — позиций ${parsedLines.length}, документ ${docId || '—'}`);
      }
    } catch (e) {
      // Каталог не должен ломать распознавание счёта.
      log?.warn?.('[payment-invoices] catalog after OCR: ' + (e && e.message));
    }

    return { ok: true, fields: parsed, updated: patch.length, engine: parsed._ai_used ? 'ai' : 'regex' };
  }

  /**
   * D-316: отправить черновик (или пачку черновиков) директору.
   * Единственная точка, где уходит письмо. Явное действие пользователя.
   */
  /**
   * D-366 (заказчик 23.10.2026): «когда пользователь от балды начнёт тестировать
   * систему и создавать черновики — он засорит мусором реестр».
   *
   * Проверено: черновик заявки строку реестра НЕ создаёт (реестр появляется
   * только после отправки заявки или ручного ввода). Но сами черновики копятся
   * в очереди и мешают: человек видит «черновик заявки» и не понимает, работает
   * это или нет.
   *
   * Правило: черновик без движения дольше DOC_DRAFT_TTL_HOURS (по умолчанию 7
   * суток) помечается 'rejected' с причиной «заброшен». НЕ удаляем: файл и
   * данные остаются, при необходимости бухгалтерия восстановит.
   *
   * Вызывается ежедневно кроном и вручную: POST /api/payment-invoices/cleanup-drafts
   */
  fastify.post('/cleanup-drafts', { preHandler: [fastify.requireRoles(['ADMIN', 'BUH', 'PROC'])] }, async (req, reply) => {
    const hours = parseInt(req.body && req.body.hours, 10) || parseInt(process.env.DOC_DRAFT_TTL_HOURS || '168', 10);
    const dry = !!(req.body && req.body.dry);
    const q = `
      SELECT id, supplier_name, amount, created_by, created_at
        FROM payment_invoices
       WHERE status='draft'
         AND COALESCE(doc_registry_id, 0) = 0
         AND created_at < NOW() - ($1 || ' hours')::interval
       ORDER BY created_at`;
    const { rows } = await db.query(q, [String(hours)]);
    if (dry) return { dry: true, hours, would_close: rows.length, items: rows };

    let closed = 0;
    for (const r of rows) {
      /* D-560k (шестой L3-аудит 13.12.2026): оплаченный черновик закрывался с
         причиной «не был отправлен» — то есть счёту с деньгами писался
         комментарий возврата, а статус становился `rejected`. Условие по
         оплате — в самом UPDATE. */
      const res = await db.query(
        `UPDATE payment_invoices SET status='rejected', updated_at=NOW(),
            dir_comment = COALESCE(dir_comment, 'Черновик не был отправлен за ' || $2 || ' ч и закрыт автоматически')
          WHERE id=$1 AND status='draft'
            AND COALESCE(payment_status,'') NOT IN
                ('paid','cash_issued','cash_received','expense_reported')
            AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
            AND payment_doc_id IS NULL
          RETURNING id`, [r.id, hours]);
      if (res.rowCount) closed++;
    }
    if (closed) fastify.log.info(`[payment-invoices] заброшенных черновиков закрыто: ${closed} (старше ${hours}ч)`);
    return { ok: true, hours, closed };
  });

  fastify.post('/submit', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const b = req.body || {};
    const ids = (Array.isArray(b.ids) ? b.ids : [b.id]).map((x) => parseInt(x, 10)).filter(Number.isFinite);
    if (!ids.length) return reply.code(400).send({ error: 'Передайте id или ids — что отправлять' });
    const role = String(req.user.role || '');
    const isPriv = ['ADMIN', 'BUH', 'PROC'].includes(role) || /^DIRECTOR/.test(role);
    // Только свои черновики (или привилегированные роли).
    const found = await db.query(
      `SELECT * FROM payment_invoices
        WHERE id = ANY($1::int[]) AND ($2::bool OR created_by = $3)`,
      [ids, isPriv, req.user.id]
    );
    if (!found.rows.length) return reply.code(404).send({ error: 'Черновики не найдены' });

    const submitted = [];
    const skipped = [];
    const recognizing = [];
    const autoApproved = [];   // D-549: ушли бухгалтерии без директора
    /* D-575 (14.12.2026): причина пропуска должна быть понятна человеку.
       Раньше `/submit` возвращал только машинный `reason` ('not_draft' и др.),
       и мобилка печатала «Директору ничего не ушло — проверьте поля» без
       причины — админ нажимал «Отправить» на возвращённом счёте и не понимал,
       что делать. Десктоп разбирал коды сам (procurement-batch.js), мобилка —
       нет. Один словарь на сервере: оба клиента показывают один текст. */
    const skipText = (id, reason) => {
      switch (reason) {
        case 'not_draft':
          /* Самый частый случай: админ жмёт «Отправить» на счёте, который уже
             подан или возвращён. Раньше здесь был молчаливый пропуск. */
          return `Счёт #${id} уже отправлен — повторная отправка не нужна. `
            + 'Если его вернули на доработку, в карточке нажмите «Подать заново директору».';
        case 'paid_forbidden':
          return `Счёт #${id}: по нему уже двигались деньги — отправка отменена, разбирается бухгалтерия.`;
        case 'no_file':
          return `Счёт #${id}: нет файла счёта — директору нечего смотреть, приложите документ.`;
        case 'recognizing':
          return `Счёт #${id} ещё распознаётся — дождитесь суммы и отправьте снова.`;
        case 'duplicate_suspect':
          return `Счёт #${id}: похоже на дубль — сверьте с оригиналом.`;
        case 'not_owner':
          return `Счёт #${id}: отправлять может только автор или руководитель.`;
        case 'not_found':
          return `Счёт #${id} не найден.`;
        default:
          return `Счёт #${id}: не отправлен (${reason}).`;
      }
    };
    for (const pay of found.rows) {
      if (pay.status !== 'draft') {
        skipped.push({ id: pay.id, reason: 'not_draft', message: skipText(pay.id, 'not_draft') });
        continue;
      }
      /* D-560l (седьмой L3-аудит 13.12.2026): черновик с уже проведёнными
         деньгами (наличные выданы, но статус остался draft) отправлялся
         дальше и терял след оплаты. Такой черновик не подаём: сначала
         бухгалтерия разбирается с платежом. */
      if (hasPaymentFacts(pay)) {
        skipped.push({ id: pay.id, reason: 'paid_forbidden', message: skipText(pay.id, 'paid_forbidden') });
        continue;
      }
      // Без файла директору отправлять нечего — это была ошибка UX, а не смысл.
      if (!pay.file_path && !pay.file_name && !(Array.isArray(pay.line_items_json) && pay.line_items_json.length)) {
        skipped.push({ id: pay.id, reason: 'no_file', message: skipText(pay.id, 'no_file') });
        continue;
      }
      // D-320 (заказчик 21.10.2026): не показывать директору «Распознаётся…» и 0 ₽.
      // Если ключевые поля пусты — НЕ отправляем, а сначала распознаём в фоне.
      // Директор получает только счёт с поставщиком и суммой.
      const stub = !pay.supplier_name || pay.supplier_name === 'Распознаётся…' || !(Number(pay.amount) > 0);
      if (stub) {
        scheduleRecognize(fastify, pay.id);
        recognizing.push(pay.id);
        skipped.push({ id: pay.id, reason: 'recognizing', message: skipText(pay.id, 'recognizing') });
        continue;
      }
      // V498: заявка — позиции не обязательны.
      const regBefore = await registryMetaForPay(db, pay);
      const isRequestPay = regBefore && String(regBefore.package_type) === 'request';

      // Позиции ≠ итог (#368): не отправляем директору. Черновик остаётся —
      // счёт не теряется, инициатор правит позиции по PDF и жмёт снова.
      if (!isRequestPay) {
        const itemsGate = itemsCheck.checkItemsVsAmount(pay);
        if (!itemsGate.ok) {
          await itemsCheck.markItemsMismatch(db, pay);
          skipped.push({
            id: pay.id,
            reason: itemsCheck.CODE,
            items_sum: itemsGate.items_sum,
            amount: itemsGate.amount,
            message: itemsGate.message,
          });
          continue;
        }
      }
      // ── D-577: график частей обязан сходиться с суммой счёта ──────────────
      // Иначе в реестр и в ОБС-письмо уедет документ с дырявым графиком:
      // «части на 600 000» при счёте на 741 150 — и остаток посчитается неверно.
      // Проверяем ДО дубль-гарда и до письма директору.
      if (String(pay.payment_kind || '') === 'partial') {
        const partsGate = require('../services/payment-parts').checkParts(pay);
        if (!partsGate.ok) {
          skipped.push({ id: pay.id, reason: partsGate.code, message: `Счёт #${pay.id}: ${partsGate.message}` });
          continue;
        }
      }
      // ── V546 (04.12.2026): дубль счёта, у которого OCR не взял номер/дату.
      //
      // Реальный случай: счёт «341/116» на 249 264,97 ₽ загрузили второй раз
      // файлом «…(1).pdf». На копии номер и дата не распознались, проверка
      // «номер+сумма+дата» промахнулась — и директору ушёл дубль, а в реестре
      // появилась ВТОРАЯ карточка на те же деньги.
      // Ищем по паре «контрагент + сумма» в окне 60 дней и держим в черновиках.
      try {
        const dup = await db.query(
          `SELECT dup_id, reason FROM payment_invoice_find_duplicate($1)`, [pay.id]);
        if (dup.rows[0]) {
          const d = dup.rows[0];
          skipped.push({
            id: pay.id,
            reason: 'duplicate_suspect',
            duplicate_of: d.dup_id,
            message: `Похоже на дубль: тот же контрагент и сумма, что у счёта #${d.dup_id}. `
              + 'Сверьте с оригиналом — если это другой документ, поправьте сумму или номер и отправьте снова.'
          });
          continue;
        }
      } catch (e) {
        // Функции может не быть на старом клоне — проверка не должна блокировать отправку.
        fastify.log.warn('[payment-invoices] duplicate guard: ' + (e && e.message));
      }
      // ── V544 (03.12.2026): гейт полноты реестра ДО отправки.
      //
      // Жалоба: счёт отправляли, а потом шли в «Реестр документов» дозаполнять
      // отдел / объект / комментарий. Причина была в том, что этих полей не было
      // ни в модалке, ни в таблице. Теперь они есть — и отправка без них
      // блокируется, иначе в реестре снова появятся синие карточки.
      //
      // Проверяем только то, что реально ломает отчётность:
      //   • работы без объекта — расход не попадёт в проект (D-333);
      //   • офис без отдела — расход не попадёт в отчётность подразделения;
      //   • «прочее» без комментария — непонятно, что это за расход.
      // Склад/расходники объект и отдел не требуют.
      {
        const sk = String(pay.spend_kind || '');
        const missing = [];
        if (sk === 'work' && !pay.work_id) missing.push('no_work_for_expense');
        if (sk === 'office' && !String(pay.dept_code || '').trim()) missing.push('no_dept');
        if (sk === 'other' && !String(pay.comment_text || '').trim()) missing.push('no_other_comment');
        if (missing.length) {
          // Метки в БД не пишем: `incomplete_reasons` живёт в doc_registry,
          // а строки реестра на этом этапе ещё нет (её создаст согласование).
          // Фронт получает перечень и подсвечивает поля в самой заявке.
          const texts = {
            no_work_for_expense: 'выберите объект работ — иначе расход не попадёт в проект',
            no_dept: 'выберите отдел — офисный расход должен попасть в отчётность подразделения',
            no_other_comment: 'опишите в комментарии, что это за расход'
          };
          skipped.push({
            id: pay.id,
            reason: missing[0],
            reasons: missing,
            message: 'Дозаполните в заявке: ' + missing.map((m) => texts[m] || m).join('; ')
          });
          continue;
        }
      }

      // ── D-549 (01.12.2026): автосогласование для отдельных контрагентов ──
      //
      // Заказчик: «счета от этих контрагентов уходят бухгалтеру без согласования
      // директора, система видит ИНН». Манго, ППР, ОССП, Яндекс Такси, Саммит
      // Системс, Ликард — список и лимиты в настройке, правит офис-менеджер,
      // директора и админ.
      //
      // ВАЖНО ПОРЯДОК: правило проверяем ПОСЛЕ гейтов (файл, распознан, позиции).
      // Иначе автосогласование протащило бы бухгалтерии счёт с расходящимися
      // позициями — а это ровно то, что гейт ловит.
      let auto = null;
      let overLimit = null;
      try {
        const autoApprove = require('../services/auto-approve');
        const rule = await autoApprove.matchRule(db, {
          inn: pay.supplier_inn || pay.counterparty_inn,
          amount: pay.amount,
          supplierName: pay.supplier_name,
        });
        if (rule.matched && (rule.mode === 'unlimited' || rule.mode === 'within_limit')) {
          auto = rule;
        } else if (rule.matched && rule.mode === 'over_limit') {
          // Счёт выше лимита — директору, но с пометкой, чтобы он видел причину.
          overLimit = { limit: rule.limit, amount: Number(pay.amount), inn: rule.rule && rule.rule.inn, name: rule.rule && rule.rule.name };
        }
      } catch (e) {
        // Правило сломалось — ведём себя как раньше: счёт идёт директору.
        fastify.log.warn('[auto-approve] проверка правила: ' + (e && e.message));
      }

      // V554: заявку нельзя автосогласовать в pending_payment — нет счёта.
      if (auto && isRequestPay) auto = null;

      if (auto) {
        // Сразу бухгалтерии. Статусы те же, что ставит dir-approve:
        // pending_payment + payment_status, чтобы очередь оплаты и KPI
        // посчитали счёт без отдельной ветки.
        /* D-560l (седьмой L3-аудит 13.12.2026): `payment_status='pending_payment'`
           ставился безусловно. Черновик с `payment_status='cash_issued'`
           (наличные уже выданы, статус остался draft) после `POST /submit`
           терял след денег — HTTP 200, `pending_payment`, и счёт можно было
           оплатить второй раз. Условие по оплате — в самом UPDATE. */
        const autoUpd = await db.query(
          `UPDATE payment_invoices
              SET status='pending_payment', payment_status='pending_payment',
                  auto_approved=true, auto_approve_reason=$2,
                  auto_approve_rule=$3::jsonb, limit_exceeded_rule=NULL,
                  submitted_at=NOW(), dir_approved_at=NOW(), updated_at=NOW()
            WHERE id=$1 AND status='draft'
              AND COALESCE(payment_status,'') NOT IN
                  ('paid','cash_issued','cash_received','expense_reported')
              AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
              AND payment_doc_id IS NULL
            RETURNING id`,
          [pay.id, auto.mode,
            JSON.stringify({
              inn: auto.rule.inn, name: auto.rule.name,
              limit: auto.limit, unlimited: auto.mode === 'unlimited',
            })]);
        if (!autoUpd.rowCount) {
          /* След денег есть — автосогласование не применяем: счёт уходит
             директору обычным путём, факт оплаты остаётся как был. */
          auto = null;
          fastify.log.warn('[auto-approve] #' + pay.id + ': по счёту двигались деньги — оставлен ручной путь');
        }
      }
      if (auto) {
        // D-558 (12.12.2026): автосогласование уводит счёт сразу к бухгалтерии,
        // но карточку реестра создаёт только `applyDecision` на согласовании
        // директором. Здесь согласования нет — карточка не появлялась вовсе:
        // счёт #579 (ООО «Индевар») оказался в `pending_payment` без документа
        // реестра и без ответственного (два предупреждения конвейера). Заводим
        // сами, тем же путём, что и ручное согласование.
        try {
          const { ensureRegistryDoc } = require('../services/payment-mail');
          const docId = await ensureRegistryDoc(db, pay.id);
          if (!docId) fastify.log.warn('[auto-approve] карточка реестра не создана для #' + pay.id);
        } catch (e) {
          fastify.log.warn('[auto-approve] ensureRegistryDoc: ' + (e && e.message));
        }
        autoApproved.push({
          id: pay.id,
          supplier: pay.supplier_name || null,
          amount: Number(pay.amount) || 0,
          mode: auto.mode,
          limit: auto.limit,
          reason: auto.mode === 'unlimited' ? 'без ограничений' : ('в пределах лимита ' + auto.limit + ' ₽'),
        });
      } else {
        await db.query(
          `UPDATE payment_invoices
              SET status='awaiting_dir', submitted_at=NOW(), updated_at=NOW(),
                  auto_approved=false, auto_approve_reason=NULL, auto_approve_rule=NULL,
                  limit_exceeded_rule=$2::jsonb
            WHERE id=$1 AND status='draft'`,
          [pay.id, overLimit ? JSON.stringify(overLimit) : null]);
      }
      // D-341 / D-369 (23.10.2026): переносим вид расхода, сроки и метку
      // «не хватает данных» из заявки в строку реестра.
      //
      // Раньше здесь было ДВА независимых блока (флаг и перенос), и они
      // расходились с `ensureRegistryDoc` — тот писал `'other'` литералом.
      // Теперь вся логика в одной функции `applyInvoiceFields`, которую
      // вызывает и согласование директором. Один код — одно поведение.
      //
      // Правило объекта: метка `no_work_for_expense` нужна только расходам по
      // РАБОТАМ без объекта. Складу и «прочему» объект не нужен — раньше они
      // получали ложное требование «выберите объект», что расходилось со штатным
      // `calcIncomplete` (doc-registry.js:180-183).
      try {
        const { applyInvoiceFields } = require('../services/payment-mail');
        const docId = pay.doc_registry_id || (await db.query(
          `SELECT id FROM doc_registry WHERE payment_invoice_id=$1 AND deleted_at IS NULL LIMIT 1`, [pay.id]
        )).rows[0]?.id || null;
        // Если строки реестра ещё нет (обычный черновик из мастера) — она
        // появится только после согласования, и там поля заберутся из заявки.
        if (docId) await applyInvoiceFields(db, pay, docId);
      } catch (e) {
        fastify.log.warn('[payment-invoices] перенос spend_kind/сроков: ' + (e && e.message));
      }
      // ── D-551: привязать поставщика до решения ────────────────────────────
      // Случай Виктории (ППР #475): счёт пришёл без ИНН и без supplier_id, и в
      // карточке писало «контрагента нет в базе», хотя он есть. Ищем тремя
      // путями и пишем ссылку СРАЗУ — автосогласование уводит счёт бухгалтерии,
      // где реквизиты нужны для платёжки, а карточки реестра может ещё не быть.
      if (!pay.supplier_id) {
        try {
          const { resolveSupplierId } = require('../services/payment-mail');
          const sid = await resolveSupplierId(db, pay);
          if (sid) {
            await db.query('UPDATE payment_invoices SET supplier_id=$2, updated_at=NOW() WHERE id=$1 AND supplier_id IS NULL',
              [pay.id, sid]);
            pay.supplier_id = sid;
          }
        } catch (e) {
          fastify.log.warn('[payment-invoices] привязка поставщика: ' + (e && e.message));
        }
      }

      try { await stampExpiry(db, pay.id); } catch (_) { /* не критично */ }
      // D-317: расписание эскалации — первое напоминание через 12 ч без решения.
      // ВАЖНО (D-549): только для счетов, которые реально ждут директора.
      // Автосогласованный счёт не должен попадать в эскалацию «директор молчит»:
      // его никто не держит, он уже у бухгалтерии.
      if (!auto) {
        try {
          const esc = require('../services/approval-escalation');
          await esc.scheduleForInvoice(db, pay.id);
        } catch (_) { /* расписание не должно ломать отправку */ }
      }
      // D-549 (дефект, найденный Викторией 01.12.2026): «нажала отправить, счёт
      // написал, что ушёл директору, хотя в журнале стоит у бухгалтера».
      //
      // Причина: push был БЕЗУСЛОВНЫЙ, и автосогласованный счёт попадал в
      // `submitted`. Дальше `sendDirectorMail` слал директору письмо про счёт,
      // который к нему не идёт, а фронт показывал «Ушло директору».
      // Теперь в `submitted` только те, кто реально ждёт решения директора.
      if (!auto) submitted.push(pay.id);
    }

    // Письмо: одно на партию (директору удобнее), как и раньше.
    let mail = { sent: false, reason: 'nothing_to_send' };
    if (submitted.length) {
      try {
        mail = submitted.length > 1
          ? await paymentMail.sendDirectorMailBatch(db, submitted)
          : await paymentMail.sendDirectorMail(db, submitted[0]);
      } catch (e) {
        fastify.log.warn('[payment-invoices] submit mail: ' + e.message);
        mail = { sent: false, reason: 'mail_error', error: e.message };
      }
      const dirs = await db.query(`SELECT id FROM users WHERE role IN('DIRECTOR_GEN','DIRECTOR_COMM','DIRECTOR_DEV') AND is_active=true`);
      const agg = await db.query(
        `SELECT COALESCE(SUM(amount),0)::numeric AS total, count(*)::int AS n,
                string_agg(DISTINCT COALESCE(supplier_name,'поставщик'), ', ') AS sups
           FROM payment_invoices WHERE id = ANY($1::int[])`, [submitted]);
      const a = agg.rows[0] || { total: 0, n: 0, sups: '' };
      for (const d of dirs.rows) {
        try {
          /* D-558: текст пуша про новый счёт. Раньше в заголовке был голый
             «Счёт #435 к согласованию», а в теле «5000 ₽ · поставщик» — по
             такому не понять, срочно или нет. Теперь: контрагент в заголовке,
             сумма и что сделать в теле, ссылка сразу на карточку счёта. */
          const one = submitted.length === 1
            ? (await db.query(
                `SELECT id, supplier_name, amount FROM payment_invoices WHERE id=$1`, [submitted[0]]
              )).rows[0]
            : null;
          const sup = (one && one.supplier_name) || a.sups || 'поставщик';
          const money = one ? Number(one.amount) || 0 : Number(a.total) || 0;
          const moneyStr = money.toLocaleString('ru-RU', { maximumFractionDigits: 2 });

          await createNotification(db, {
            user_id: d.id,
            title: submitted.length > 1
              ? `Новые счета: ${a.n} — нужны ваши решения`
              : `Новый счёт: ${String(sup).slice(0, 42)}`,
            message: submitted.length > 1
              ? `${moneyStr} ₽ · всего ${a.n} счёта ждут согласования`
              : `${moneyStr} ₽ · ждёт вашего согласования`,
            type: 'payment',
            link: submitted.length > 1
              ? '#/approval-payment'
              : `#/approval-payment?id=${submitted[0]}`
          });
        } catch (_) { /* уведомление не критично */ }
      }
    }
    // ── D-549: автосогласованные счета — уведомить бухгалтерию ─────────────
    // Директору пуш на каждый такой счёт НЕ отправляем: он сам просил, чтобы
    // эти контрагенты шли мимо него. Дайджест «N счетов прошли без вас» —
    // отдельной задачей в reminder-cron, а не спамом на каждый счёт.
    if (autoApproved.length) {
      try {
        const buh = await db.query(
          `SELECT id FROM users WHERE is_active=true AND role='BUH'`);
        const total = autoApproved.reduce((s, x) => s + (Number(x.amount) || 0), 0);
        // D-570: один счёт → сразу в карточку; пачка → список (иначе непонятно какой открыть).
        const firstId = autoApproved[0] && autoApproved[0].id;
        const buhLink = (autoApproved.length === 1 && firstId)
          ? `#/approval-payment?id=${firstId}`
          : '#/approval-payment';
        for (const u of buh.rows) {
          await createNotification(db, {
            user_id: u.id,
            title: autoApproved.length > 1
              ? `Счета без согласования: ${autoApproved.length} шт.`
              : 'Счёт без согласования директора',
            message: `${Math.round(total)} ₽ · ${autoApproved.map((x) => x.supplier || 'поставщик').filter(Boolean).slice(0, 3).join(', ')}`,
            type: 'payment_auto_approved',
            link: buhLink,
          });
        }
      } catch (e) {
        fastify.log.warn('[auto-approve] уведомление бухгалтерии: ' + (e && e.message));
      }
    }

    return {
      ok: submitted.length > 0 || autoApproved.length > 0,
      submitted, skipped, mail,
      /* D-575: готовая причина отказа — для клиентов, которые показывают одно
         сообщение. Пусто, когда всё ушло. Мобилка раньше печатала
         «Директору ничего не ушло — проверьте поля» и не говорила, ЧТО не так. */
      message: skipped.length
        ? (skipped.map((s) => s.message || `Счёт #${s.id}: не отправлен (${s.reason})`).join(' '))
        : null,
      // D-320: эти счёта распознаются в фоне — отправятся, когда появятся
      // поставщик и сумма (пользователю показываем «распознаём, подождите»).
      recognizing,
      // D-549: ушли бухгалтерии минуя директора — фронт покажет это инициатору.
      auto_approved: autoApproved,
      // Письмо директору при автосогласовании не отправлялось — говорим честно,
      // чтобы клиент не показывал «ушло директору» по пустому submitted.
      mail_status: autoApproved.length && !submitted.length ? 'auto_approved' : undefined,
    };
  });

  /**
   * D-577 (16.12.2026, заказчик): «Оплата частями» — сохранить график.
   *
   * Заказчик: «надо разделить счёт так, чтобы Аделина могла второй раз загрузить
   * счёт, а система видела остаток оплаты, например 50 %». Второй раз счёт
   * загружать больше НЕ НУЖНО: у одной карточки появляется график из частей,
   * и система сама знает, сколько осталось.
   *
   * Тело: { stages: [{pct, amount, due_at, note}, …] }
   * Проверка суммы частей = сумма счёта — на сервере, не на клиенте: иначе
   * дырявый график доедет до реестра и до ОБС-письма.
   */
  fastify.put('/:id/parts', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });

    const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id]);
    const pay = rows[0];
    if (!pay) return reply.code(404).send({ error: 'Счёт не найден' });

    const role = String(req.user.role || '');
    const isPriv = ['ADMIN', 'BUH', 'PROC'].includes(role) || /^DIRECTOR/.test(role);
    if (!isPriv && Number(pay.created_by) !== Number(req.user.id)) {
      return reply.code(403).send({ error: 'Менять части счёта может только автор или руководитель' });
    }
    // Деньги уже двигались — график не переписываем, иначе остаток разойдётся
    // с фактическими платежами (класс D-560l: след денег стёрт правкой карточки).
    // V576 follow-up (верификатор 18.12.2026): hasPaymentFacts смотрит только
    // поля payment_invoices, а частичный платёж живёт в журнале
    // payment_invoice_payments — используем hasInvoiceMoney (видит журнал и реестр).
    if (await hasInvoiceMoney(db, pay)) {
      return reply.code(409).send({
        error: 'По счёту уже двигались деньги — график частей менять нельзя',
        hint: 'Если части были другими, оформите корректировку в бухгалтерии.',
        code: 'parts_locked_paid',
      });
    }

    const body = req.body || {};
    // Снятие графика: счёт снова обычный, платится целиком.
    if (body.clear === true || body.payment_kind === 'postpay') {
      await db.query(
        `UPDATE payment_invoices SET payment_kind=NULL, payment_schedule='[]'::jsonb, updated_at=NOW()
          WHERE id=$1`, [id]);
      // V576 follow-up: карточка реестра держит копию графика — чистим и её,
      // иначе светофор/ОБС-письмо продолжают видеть снятый график.
      try {
        await db.query(
          `UPDATE doc_registry SET payment_kind=NULL, payment_schedule='[]'::jsonb, updated_at=NOW()
            WHERE deleted_at IS NULL AND (id=$1 OR payment_invoice_id=$2)`,
          [pay.doc_registry_id || null, pay.id]);
      } catch (_) { /* реестр может отсутствовать у черновика */ }
      return { ok: true, cleared: true, parts: [] };
    }

    const stagesInput = Array.isArray(body.stages) ? body.stages
      : (Array.isArray(body.payment_schedule) ? body.payment_schedule : null);
    if (!stagesInput) {
      return reply.code(400).send({ error: 'Передайте stages: [{pct, amount, due_at}, …]' });
    }

    const partsSvc = require('../services/payment-parts');
    const res = await partsSvc.saveParts(db, pay, stagesInput);
    if (!res.ok) {
      return reply.code(400).send({ error: res.message, code: res.reason, schedule: res.schedule });
    }
    return { ok: true, payment_kind: 'partial', schedule: res.schedule };
  });

  /**
   * D-316: сохранить правки черновика (без отправки).
   * Раньше PATCH-роута не было ВООБЩЕ — модалка партии звала PATCH
   * `/api/payment-invoices/:id` с намерением «сохранить правки», получала 404,
   * а ошибку глотала `.catch(() => {})`. Пользователь правил сумму/поставщика
   * «успешно», а в базу уходило распознанное.
   */
  fastify.patch('/:id', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const b = req.body || {};
    const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id]);
    const pay = rows[0];
    if (!pay) return reply.code(404).send({ error: 'Счёт не найден' });
    const role = String(req.user.role || '');
    const isPriv = ['ADMIN', 'BUH', 'PROC'].includes(role) || /^DIRECTOR/.test(role);
    if (!isPriv && Number(pay.created_by) !== Number(req.user.id)) {
      return reply.code(403).send({ error: 'Можно править только свои счета' });
    }
    // Черновик — полная правка. После отправки директору/в оплату разрешаем
    // ТОЛЬКО правку позиций: иначе при items_sum_mismatch (#368) счёт зависнет
    // навечно — PATCH раньше отвечал 409, а добро/оплата уже заблокированы.
    const bodyKeys = Object.keys(b).filter((k) => b[k] !== undefined);
    const linesOnly = bodyKeys.length > 0
      && bodyKeys.every((k) => k === 'line_items_json' || k === 'line_items');
    /* D-562 (12.12.2026): возвращённый счёт (rejected / rework) раньше нельзя
       было ни поправить, ни переотправить — только удалить и загрузить заново
       (заказчик: «у инициатора нет способа исправить причину возврата»).
       Позиции возвращённого счёта правим так же, как у счёта на согласовании:
       инициатор чинит номенклатуру по замечанию и подаёт счёт заново.
       Сумма, НДС и контрагент при этом остаются заблокированы. */
    const returnedStatus = pay.status === 'rejected' || pay.status === 'rework'
      || pay.payment_status === 'rework';
    const canFixLines = linesOnly
      && (pay.status === 'awaiting_dir'
        || pay.status === 'pending_payment'
        || pay.payment_status === 'pending_payment'
        || returnedStatus);
    // V483 (заказчик 10.11.2026): «за чей счёт доставка» уточняет бухгалтерия —
    // обычно уже ПОСЛЕ отправки директору, когда счёт прочитан и вопрос возник.
    // Поэтому этот один признак (и его пояснение) разрешаем править не в
    // черновике — как и позиции. Ничего денежного здесь нет: сумму, НДС и
    // контрагента по-прежнему менять нельзя, счёт не возвращается в черновик.
    const DELIVERY_KEYS = ['delivery_payer', 'delivery_payer_note'];
    const deliveryOnly = bodyKeys.length > 0 && bodyKeys.every((k) => DELIVERY_KEYS.includes(k));
    const canFixDelivery = deliveryOnly
      && ['draft', 'awaiting_dir', 'pending_payment'].includes(String(pay.status || ''));
    /* D-564 (02.12.2026, заказчик): «инициатор может написать комментарий
       директору — зачем оплачивать этот счёт».
       Комментарий осмысленнее ВСЕГО уже после отправки: человек отправил, а
       потом вспомнил, что надо объяснить. Поэтому разрешаем править один этот
       текст в статусах до принятия решения. Ничего денежного тут нет: сумма,
       НДС и контрагент по-прежнему заблокированы, счёт в черновик не
       возвращается. Только СВОЙ комментарий — чужой не переписываем. */
    const NOTE_KEYS = ['initiator_note'];
    const noteOnly = bodyKeys.length > 0 && bodyKeys.every((k) => NOTE_KEYS.includes(k));
    const canFixNote = noteOnly
      && Number(pay.created_by) === Number(req.user.id)
      && ['draft', 'awaiting_dir', 'pending_payment'].includes(String(pay.status || ''));
    /* D-576 (16.12.2026, заказчик): «Согласовать до» и «Срочный счёт» —
       инициатор может поставить/снять их и после отправки, пока директор
       ещё не решил (статус `awaiting_dir`). Это нейтральные поля: денег не
       касаются, сумму/НДС не меняют. */
    const INTENT_KEYS = ['approval_deadline', 'is_urgent'];
    const intentOnly = bodyKeys.length > 0 && bodyKeys.every((k) => INTENT_KEYS.includes(k));
    const canFixIntent = intentOnly
      && Number(pay.created_by) === Number(req.user.id)
      && pay.status === 'awaiting_dir';
    /* D-560l (седьмой L3-аудит 13.12.2026): черновик с уже выданными деньгами.
       `submit` такие счета не подаёт и оставляет в `draft`, а PATCH для черновика
       разрешал ПОЛНУЮ правку — включая `amount`. На клоне: черновик с
       `payment_status='cash_issued'` → PATCH amount → касса списана по старой
       сумме, счёт показывает новую. Деньги двигались — денежные поля закрыты;
       остаются только нейтральные «доставка» и комментарий инициатора. */
    if (hasPaymentFacts(pay) && !deliveryOnly && !noteOnly && !intentOnly) {
      return reply.code(409).send({
        error: 'По счёту уже двигались деньги — правка недоступна',
        hint: 'Сумма, позиции и реквизиты оплаченного счёта не меняются. '
          + 'Исправление оформляется корректировкой у бухгалтерии.',
        code: 'patch_paid_forbidden',
      });
    }
    if (isInvoicePaused(pay)) {
      return reply.code(409).send({
        error: 'Счёт на паузе инициатора: ' + String(pay.pause_reason).trim(),
        hint: 'Снимите паузу, чтобы менять счёт.',
        code: 'invoice_paused',
      });
    }
    if (pay.status !== 'draft' && !canFixLines && !canFixDelivery && !canFixNote && !canFixIntent) {
      return reply.code(409).send({
        error: 'Счёт уже отправлен — правка недоступна',
        hint: 'Согласованный счёт меняется через корректировку у бухгалтерии. '
          + 'Исключения: можно поправить позиции (если сумма позиций не сходится с итогом) '
          + 'и «за чей счёт доставка».'
      });
    }

    const FIELDS = ['amount', 'supplier_name', 'supplier_id', 'invoice_number', 'invoice_date',
      'due_date', 'vat_amount', 'vat_rate', 'amount_net', 'basis_type', 'basis_text',
      'contract_basis_number', 'work_id', 'work_hint', 'pay_timing', 'comment_text',
      // D-564 (02.12.2026, заказчик): «инициатор пишет комментарий директору —
      // зачем оплачивать этот счёт». Поле в БД было (V404), но заполнялось
      // ТОЛЬКО из письма; руками через API записать было нельзя.
      'initiator_note',
      'file_path', 'file_name', 'contract_id',
      // D-368 (23.10.2026): поля, которые модалка уже рисовала, но не сохраняла.
      // Вид расхода критичен: без него офисный счёт не попадал в реестр офисных
      // расходов, а проектный — не привязывался к объекту (спенд-категория
      // определяла, куда именно упадёт расход). Сроки и основание СФ нужны
      // бухгалтерии для планирования закрывающих.
      'spend_kind', 'sf_due_at', 'service_done_at', 'sf_basis',
      // D-369: ИНН — введённое в мастере раньше терялось (колонки не было).
      // `comment_text` уже есть в списке выше — второй раз добавлять нельзя:
      // PostgreSQL падает с 42601 «multiple assignments to same column».
      'counterparty_inn',
      // V483: за чей счёт доставка. Отдельного правила в цикле не нужно —
      // ниже валидируется белым списком, а право править после отправки даёт
      // canFixDelivery выше.
      'delivery_payer', 'delivery_payer_note',
      // ═══ V544 (03.12.2026): поля реестра, которых в заявке не было.
      // Без записи сюда PATCH молча отбрасывал введённое — и человек шёл
      // дозаполнять реестр сразу после отправки (ровно та жалоба).
      'dept_code', 'payment_kind', 'payment_schedule', 'receive_channel',
      'contract_mode', 'contract_label', 'contract_date',
      'purpose_customer', 'purpose_asgard', 'purpose_consumables',
      'counterparty_email', 'counterparty_phone', 'initiator_obs_wanted',
      // D-576 (16.12.2026): дедлайн согласования и ручная метка «Срочный».
      'approval_deadline', 'is_urgent',
      'line_items_json'];
    const sets = [];
    const params = [];
    // D-369 (найдено верификатором): ставки вне НК РФ отбивались 500 от
    // numeric-overflow, а не понятной 400. Колонка numeric(6,2), API открыт —
    // любой клиент или импорт мог прислать 12345 и получить «server_error».
    const vatErr = validateVatRate(b.vat_rate);
    if (vatErr) return reply.code(400).send(vatErr);
    // line_items — алиас тела для line_items_json.
    if (b.line_items !== undefined && b.line_items_json === undefined) {
      b.line_items_json = b.line_items;
    }
    for (const k of FIELDS) {
      if (b[k] === undefined) continue;
      if (canFixLines && k !== 'line_items_json') continue;
      // При правке «только доставка» после отправки — остальные поля не трогаем,
      // иначе через этот путь можно было бы подменить сумму согласованного счёта.
      if (canFixDelivery && !DELIVERY_KEYS.includes(k)) continue;
      // D-564: правка «только комментарий» не должна протащить остальные поля.
      if (canFixNote && !NOTE_KEYS.includes(k)) continue;
      // D-576: правка «только срочность/дедлайн» не протаскивает прочие поля.
      if (canFixIntent && !INTENT_KEYS.includes(k)) continue;
      if (k === 'initiator_note' && b[k] != null) {
        // Обрезаем до разумного: это записка человеку, а не хранилище.
        b[k] = String(b[k]).trim().slice(0, 2000) || null;
      }
      // Белый список видов расхода: мусорное значение сломало бы CHECK-констрейнт.
      if (k === 'spend_kind' && b[k] != null && !['work', 'warehouse', 'office', 'other'].includes(String(b[k]))) {
        continue;
      }
      if (k === 'sf_basis' && b[k] != null && !['invoice', 'service'].includes(String(b[k]))) {
        continue;
      }
      // V483: доставка — белый список значений. Пустая строка = «уточнить»
      // (NULL), это законное действие: бухгалтерия сняла ошибочный выбор.
      if (k === 'delivery_payer') {
        const v = b[k] == null || b[k] === '' ? null : String(b[k]);
        if (v !== null && !['included', 'ours_separate', 'supplier', 'other', 'none'].includes(v)) continue;
        params.push(v);
        sets.push(`${k}=$${params.length}`);
        // Источник помечаем ручным — чтобы распознавание не перезаписало выбор.
        params.push(v ? 'manual' : null);
        sets.push(`delivery_payer_source=$${params.length}`);
        continue;
      }
      if (k === 'delivery_payer_note') {
        params.push(b[k] ? String(b[k]).slice(0, 200) : null);
        sets.push(`${k}=$${params.length}`);
        continue;
      }
      // work_hint — varchar(200). Раньше падал в общий params.push → 500 на длинном
      // тексте (объект/комментарий из формы). delivery_payer_note уже режется выше.
      if (k === 'work_hint') {
        params.push(b[k] ? String(b[k]).trim().slice(0, 200) || null : null);
        sets.push(`${k}=$${params.length}`);
        continue;
      }
      if (k === 'line_items_json') {
        const lines = Array.isArray(b[k]) ? b[k] : [];
        params.push(JSON.stringify(lines));
        sets.push(`${k}=$${params.length}::jsonb`);
        continue;
      }
      // ═══ V544: белые списки для новых полей реестра. В doc_registry стоят
      // CHECK-констрейнты — мусор сломал бы перенос на этапе согласования.
      if (k === 'dept_code') {
        const v = b[k] == null || b[k] === '' ? null : String(b[k]);
        const ok = ['office', 'chancery', 'tender', 'pdo', 'pto',
          'directorate', 'it', 'hr', 'buh', 'other'];
        if (v !== null && !ok.includes(v)) continue;
        params.push(v);
        sets.push(`${k}=$${params.length}`);
        continue;
      }
      if (k === 'payment_kind') {
        const v = b[k] == null || b[k] === '' ? null : String(b[k]);
        if (v !== null && !['prepay', 'postpay', 'partial'].includes(v)) continue;
        params.push(v);
        sets.push(`${k}=$${params.length}`);
        continue;
      }
      if (k === 'receive_channel') {
        const v = b[k] == null || b[k] === '' ? null : String(b[k]);
        if (v !== null && !['edo', 'scan', 'original'].includes(v)) continue;
        params.push(v);
        sets.push(`${k}=$${params.length}`);
        continue;
      }
      if (k === 'contract_mode') {
        const v = b[k] == null || b[k] === '' ? 'none' : String(b[k]);
        if (!['linked', 'created', 'once', 'general', 'none'].includes(v)) continue;
        params.push(v);
        sets.push(`${k}=$${params.length}`);
        continue;
      }
      if (k === 'payment_schedule') {
        const sched = Array.isArray(b[k]) ? b[k] : [];
        params.push(JSON.stringify(sched));
        sets.push(`${k}=$${params.length}::jsonb`);
        continue;
      }
      if (k === 'purpose_customer' || k === 'purpose_asgard' || k === 'purpose_consumables'
        || k === 'initiator_obs_wanted') {
        // Булевы флаги: принимаем только явные true/false, иначе не трогаем.
        if (typeof b[k] !== 'boolean') continue;
        params.push(b[k]);
        sets.push(`${k}=$${params.length}`);
        continue;
      }
      if (k === 'counterparty_email' || k === 'counterparty_phone' || k === 'contract_label') {
        params.push(b[k] ? String(b[k]).trim().slice(0, 200) : null);
        sets.push(`${k}=$${params.length}`);
        continue;
      }
      if (k === 'contract_date') {
        params.push(b[k] || null);
        sets.push(`${k}=$${params.length}::date`);
        continue;
      }
      /* D-576: дедлайн согласования (DATE) и метка «Срочный».
         is_urgent синхронизируем с initiator_intent: включили — ставим
         'urgent', сняли — возвращаем NULL, если инициатор не выбирал другой
         intent. Чтение при этом учитывает оба поля (decoratePayment). */
      if (k === 'approval_deadline') {
        const v = b[k] == null || b[k] === '' ? null : String(b[k]).trim().slice(0, 10);
        if (v !== null && !/^\d{4}-\d{2}-\d{2}$/.test(v)) continue;
        params.push(v);
        sets.push(`${k}=$${params.length}::date`);
        continue;
      }
      if (k === 'is_urgent') {
        if (typeof b[k] !== 'boolean') continue;
        params.push(b[k]);
        sets.push(`is_urgent=$${params.length}`);
        params.push(b[k] ? 'urgent' : null);
        sets.push(`initiator_intent=$${params.length}`);
        continue;
      }
      params.push(b[k]);
      const cast = (k === 'invoice_date' || k === 'due_date' || k === 'sf_due_at' || k === 'service_done_at') ? '::date'
        : (k === 'amount' || k === 'vat_amount' || k === 'vat_rate' || k === 'amount_net') ? '::numeric'
          : (k === 'supplier_id' || k === 'work_id' || k === 'contract_id') ? '::int' : '';
      sets.push(`${k}=$${params.length}${cast}`);
    }
    if (!sets.length) return decoratePayment(pay);
    params.push(id);
    // Для draft — WHERE status='draft' (гонка «уже отправили»).
    // Для awaiting_dir / pending_payment / возвращённых — только правка позиций
    // (canFixLines): возвращённый счёт должен остаться в своём статусе, чтобы
    // инициатор видел причину возврата до повторной подачи.
    const upd = await db.query(
      pay.status === 'draft'
        ? `UPDATE payment_invoices SET ${sets.join(', ')}, draft_updated_at=NOW(), updated_at=NOW()
            WHERE id=$${params.length} AND status='draft' RETURNING *`
        : `UPDATE payment_invoices SET ${sets.join(', ')}, updated_at=NOW()
            WHERE id=$${params.length}
              AND (status='awaiting_dir' OR status='pending_payment'
                   OR payment_status='pending_payment'
                   OR status='rejected' OR status='rework' OR payment_status='rework')
          RETURNING *`,
      params);
    if (!upd.rows[0]) {
      return reply.code(409).send({ error: 'Не удалось сохранить — статус счёта изменился' });
    }
    const fresh = upd.rows[0];
    /* V576 follow-up (верификатор 18.12.2026): PATCH черновика с
       payment_kind/payment_schedule должен синхронизировать карточку реестра,
       если она уже привязана (payment_invoice_id), — иначе реестр остаётся
       со старым/пустым графиком. */
    if (typeof b.payment_kind !== 'undefined' || typeof b.payment_schedule !== 'undefined') {
      const kindProvided = typeof b.payment_kind !== 'undefined';
      const schedProvided = typeof b.payment_schedule !== 'undefined';
      const schedVal = schedProvided && Array.isArray(fresh.payment_schedule)
        ? JSON.stringify(fresh.payment_schedule) : null;
      try {
        await db.query(
          `UPDATE doc_registry SET
             payment_kind = CASE WHEN $2::boolean THEN $3 ELSE payment_kind END,
             payment_schedule = CASE WHEN $4::boolean THEN COALESCE($5::jsonb, '[]'::jsonb) ELSE payment_schedule END,
             updated_at = NOW()
           WHERE deleted_at IS NULL AND (id = $1 OR payment_invoice_id = $6)`,
          [fresh.doc_registry_id || null, kindProvided, kindProvided ? (fresh.payment_kind || null) : null,
            schedProvided, schedVal, fresh.id]);
      } catch (_) { /* реестр может отсутствовать у черновика */ }
    }
    const gate = itemsCheck.checkItemsVsAmount(fresh);
    if (gate.ok) await itemsCheck.clearItemsMismatch(db, fresh);
    else await itemsCheck.markItemsMismatch(db, fresh);
    return decoratePayment(fresh);
  });

  /**
   * D-316 / 08.12.2026: удалить черновик ИЛИ возвращённый счёт.
   *
   * Разрешено: `draft` (ещё не слали), `rejected` / `rework` (директор или бух
   * вернули — инициатор может выкинуть, если чинить не будет).
   * Запрещено: очередь директора, ждёт счёт, к оплате, оплачен, архив —
   * иначе можно стереть живую оплату.
   */
  fastify.delete('/:id', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const { rows } = await db.query(
      `SELECT id, status, payment_status, created_by, file_path, doc_registry_id,
              supplier_name, amount, pp_number, pp_date, pp_file_path, payment_doc_id
         FROM payment_invoices WHERE id=$1`, [id]);
    const pay = rows[0];
    if (!pay) return reply.code(404).send({ error: 'Счёт не найден' });
    const role = String(req.user.role || '');
    const isPriv = ['ADMIN', 'BUH', 'PROC'].includes(role) || /^DIRECTOR/.test(role);
    if (!isPriv && Number(pay.created_by) !== Number(req.user.id)) {
      return reply.code(403).send({ error: 'Можно удалять только свои счета' });
    }
    /* D-560f (найдено L3-верификатором 12.12.2026): проверяли только `status`.
       Счёт, возвращённый бухгалтерией, живёт как `status='pending_payment'` +
       `payment_status='rework'` — интерфейс рисовал «Удалить возвращённый счёт»
       (и обещал «скан и запись пропадут»), а сервер отвечал 409. 12 счетов
       из 37 были такими: кнопка есть, действия нет.
       Возврат для доработки — это НЕ оплаченный счёт: денег по нему не ушло,
       очередь оплаты его не держит (`payment_status='rework'`). Удалять можно,
       как и возврат директора; след остаётся в doc_registry_audit. */
    /* D-560g (второй аудит 12.12.2026, класс «деньги»): предыдущая правка
       пропускала по `payment_status='rework'` ЛЮБУЮ строку, включая уже
       оплаченную. Воспроизводилось так: оплаченный счёт (status='paid',
       pp_number заполнен) → директор жмёт «на доработку» → approvalService
       ставит status='rework', НЕ трогая payment_status='paid' → DELETE
       проходит по `status='rework'` и стирает оплаченный счёт навсегда.
       Второй путь: строка status='paid' + payment_status='rework' напрямую.
       Теперь наличие ЛЮБОГО следа оплаты запрещает удаление, каким бы ни был
       статус: платёжное поручение (номер/дата/файл) — это факт ушедших денег,
       и стереть его нельзя ни из какого экрана. */
    /* D-560h (третий аудит 12.12.2026): предикат не покрывал наличный контур и
       платёжный документ. Счёт с `payment_status='cash_issued'` (деньги выданы
       наличными) или с `payment_doc_id` удалялся по `status='rework'` — то есть
       стереть след выдачи наличных было можно. Плюс `buh_acted_at` без ПП:
       бухгалтерия уже работала по счёту. Все эти признаки теперь в
       `hasPaymentFacts()` — один источник и для удаления, и для запрета
       доработки/переподачи (approvalService), чтобы правила не расходились. */
    const paidTraces = hasPaymentFacts(pay);
    const isPaid = paidTraces;
    if (isPaid) {
      return reply.code(409).send({
        error: 'По счёту уже двигались деньги (оплата, наличные или платёжный документ) — удалить нельзя.',
        hint: 'Такие счета остаются в реестре навсегда: они — основание для акта сверки.',
        code: 'delete_paid_forbidden',
        status: pay.status,
        payment_status: pay.payment_status || null,
        pp_number: pay.pp_number || null,
      });
    }
    const isReturned = pay.payment_status === 'rework';
    const DELETABLE = new Set(['draft', 'rejected', 'rework']);
    if (!DELETABLE.has(pay.status) && !isReturned) {
      const why = {
        awaiting_dir: 'Счёт у директора — сначала отзовите, потом удалите черновик.',
        awaiting_invoice: 'Заявка согласована и ждёт счёт — удалить нельзя.',
        pending_payment: 'Счёт согласован и ждёт оплаты — удалить нельзя.',
        paid: 'Оплаченный счёт удалить нельзя.',
        expired: 'Счёт в архиве по сроку — удалить нельзя.',
        archived: 'Счёт в архиве — удалить нельзя.',
      }[pay.status];
      return reply.code(409).send({
        error: why || 'Счёт в этом статусе удалить нельзя',
        hint: 'Удаляются только черновик и возвращённый (отклонённый) счёт.',
        code: 'delete_not_allowed',
        status: pay.status,
      });
    }
    // V544: файл на диске тоже убираем — иначе uploads/payment-invoices копит
    // сканы «мёртвых» черновиков/возвратов. Удаление файла НЕ критично: если он
    // занят или его нет, запись всё равно должна исчезнуть из очереди.
    // V573: если на тот же файл ссылается ДРУГАЯ заявка (например, временный
    // черновик мастера подмены после in_place) — файл не трогаем, иначе
    // удаляется скан только что подменённого счёта.
    let fileGone = false;
    if (pay.file_path) {
      const refs = await db.query(
        `SELECT
           (SELECT count(*) FROM payment_invoices WHERE id<>$1 AND file_path=$2) AS pi,
           (SELECT count(*) FROM doc_registry WHERE deleted_at IS NULL
              AND (original_path_url=$2 OR attachments::text LIKE '%' || $2 || '%')) AS dr`,
        [id, pay.file_path]).catch(() => ({ rows: [{ pi: 0, dr: 0 }] }));
      const r0 = refs.rows[0] || { pi: 0, dr: 0 };
      if (Number(r0.pi) === 0 && Number(r0.dr) === 0) {
        fileGone = await removeInvoiceFile(pay.file_path);
      }
    }
    try {
      if (pay.doc_registry_id) {
        await db.query(
          `INSERT INTO doc_registry_audit(doc_id, user_id, action, payload)
           VALUES ($1, $2, 'invoice_delete', $3::jsonb)`,
          [pay.doc_registry_id, req.user.id, JSON.stringify({
            invoice_id: id, from_status: pay.status,
            supplier_name: pay.supplier_name || null, amount: pay.amount,
          })]
        ).catch(() => {});
      }
    } catch (_) { /* аудит не блокирует удаление */ }
    const del = await db.query(
      `DELETE FROM payment_invoices
        WHERE id=$1
          AND (status = ANY($2::text[]) OR payment_status = 'rework')
          AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
          AND payment_doc_id IS NULL
          AND status <> 'paid'
          AND COALESCE(payment_status,'') NOT IN
              ('paid','cash_issued','cash_received','expense_reported')`,
      [id, [...DELETABLE]]);
    if (!del.rowCount) {
      /* D-560g: сюда попадаем и при гонке, и когда между проверкой и DELETE
         появилось платёжное поручение. Второй случай — не «статус изменился»,
         а «оплаченный счёт не удаляем»: говорим прямо. */
      const now = (await db.query(
        `SELECT status, payment_status, pp_number FROM payment_invoices WHERE id=$1`, [id])).rows[0];
      if (now && (now.pp_number || now.status === 'paid' || now.payment_status === 'paid')) {
        return reply.code(409).send({
          error: 'Счёт оплачен — удалить нельзя.',
          code: 'delete_paid_forbidden',
          status: now.status,
          pp_number: now.pp_number || null,
        });
      }
      return reply.code(409).send({
        error: 'Статус счёта изменился — обновите список',
        code: 'delete_raced',
      });
    }
    return { ok: true, deleted: id, from_status: pay.status, file_removed: fileGone };
  });

  /**
   * V544: массовое удаление СВОИХ черновиков.
   * Зачем: люди тестируют, плодят черновики и просят «убрать всё лишнее» —
   * по одному это 20 кликов. Чужие и отправленные не трогаем никогда.
   *
   * Тело: { ids: [1,2,3] } либо { all: true } (все свои черновики).
   */
  fastify.post('/drafts/delete', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const b = req.body || {};
    const role = String(req.user.role || '');
    const isPriv = ['ADMIN', 'BUH', 'PROC'].includes(role) || /^DIRECTOR/.test(role);
    let ids = Array.isArray(b.ids) ? b.ids.map((x) => parseInt(x, 10)).filter(Number.isFinite) : [];
    if (!ids.length && b.all === true) {
      const own = await db.query(
        `SELECT id FROM payment_invoices
          WHERE status='draft' AND ($1::bool OR created_by=$2)`, [isPriv, req.user.id]);
      ids = own.rows.map((r) => r.id);
    }
    if (!ids.length) return reply.code(400).send({ error: 'Нечего удалять' });

    // Только черновики и только доступные роли/автору — остальные в skipped.
    /* D-560i (четвёртый L3-аудит 12.12.2026): массовое удаление проверяло
       только `status='draft'` и потому стирало черновик, у которого уже есть
       платёжные факты — номер/дата/файл ПП, `payment_doc_id`, `cash_issued`
       (бывает у счёта, вернувшегося в правку). Одиночный DELETE такие счета
       бережёт, `/drafts/delete` — нет: одна кнопка «убрать все лишние»
       уничтожала основание для акта сверки. Правило теперь одно на оба пути. */
    const { rows } = await db.query(
      `SELECT id, status, created_by, file_path, payment_status, pp_number, pp_date,
              pp_file_path, payment_doc_id
         FROM payment_invoices WHERE id = ANY($1::int[])`,
      [ids]);
    const deleted = [];
    const skipped = [];
    for (const r of rows) {
      if (r.status !== 'draft') { skipped.push({ id: r.id, reason: 'not_draft' }); continue; }
      if (hasPaymentFacts(r)) { skipped.push({ id: r.id, reason: 'paid_forbidden' }); continue; }
      if (!isPriv && Number(r.created_by) !== Number(req.user.id)) {
        skipped.push({ id: r.id, reason: 'not_owner' });
        continue;
      }
      await removeInvoiceFile(r.file_path);
      const del = await db.query(
        `DELETE FROM payment_invoices WHERE id=$1 AND status='draft'
            AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
            AND payment_doc_id IS NULL
            AND COALESCE(payment_status,'') NOT IN
                ('paid','cash_issued','cash_received','expense_reported')`, [r.id]);
      if (del.rowCount) deleted.push(r.id);
      else skipped.push({ id: r.id, reason: 'raced' });
    }
    const missing = ids.filter((id) => !rows.some((r) => Number(r.id) === id));
    for (const id of missing) skipped.push({ id, reason: 'not_found' });
    return { ok: true, deleted, skipped };
  });

  /** D-316: мои черновики — «сохранил, вышел, вернулся». */
  fastify.get('/drafts', { preHandler: [fastify.authenticate] }, async (req) => {
    const role = String(req.user.role || '');
    const isPriv = ['ADMIN', 'BUH', 'PROC'].includes(role) || /^DIRECTOR/.test(role);
    const showAll = String((req.query && req.query.all) || '') === '1' && isPriv;
    const { rows } = await db.query(
      `SELECT pi.*, u.name AS initiator_name
         FROM payment_invoices pi LEFT JOIN users u ON u.id=pi.created_by
        WHERE pi.status='draft' ${showAll ? '' : 'AND pi.created_by=$1'}
        ORDER BY pi.draft_updated_at DESC NULLS LAST, pi.id DESC LIMIT 200`,
      showAll ? [] : [req.user.id]);
    return { items: rows.map(decoratePayment) };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // V411: ПАРТИЯ счетов на согласование (заказчик 19.10.2026).
  // «10 счетов — 10 заявок или одна?» → ОДНА заявка (партия), но директор решает
  // по КАЖДОМУ счёту выборочно. Статус по счёту живёт в payment_invoices.status,
  // поэтому «часть согласовал, часть отклонил» работает бесплатно.
  // ═══════════════════════════════════════════════════════════════════════════

  /** Создать партию из N счетов (уже загруженных, суммы могут быть 0 до OCR). */
  fastify.post('/batches', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const b = req.body || {};
    const ids = Array.isArray(b.invoice_ids) ? b.invoice_ids.map((x) => parseInt(x, 10)).filter(Number.isFinite) : [];
    if (!ids.length) return reply.code(400).send({ error: 'Передайте invoice_ids — счета для партии' });
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      // Проверяем, что счета существуют и принадлежат отправителю (или он привилегированный).
      const role = String(req.user.role || '');
      const isPriv = ['ADMIN', 'BUH', 'PROC'].includes(role) || /^DIRECTOR/.test(role);
      const own = await client.query(
        `SELECT id, amount FROM payment_invoices
          WHERE id = ANY($1::int[]) AND ($2::bool OR created_by = $3)`,
        [ids, isPriv, req.user.id]);
      if (!own.rows.length) return reply.code(404).send({ error: 'Счета не найдены' });
      const total = own.rows.reduce((s, r) => s + Number(r.amount || 0), 0);
      const ttl = await db.query(`SELECT value_json FROM settings WHERE key='doc_approval_ttl_hours' LIMIT 1`).catch(() => ({ rows: [] }));
      let hours = 72;
      if (ttl.rows[0]) { try { hours = parseInt(JSON.parse(ttl.rows[0].value_json), 10) || 72; } catch (_) {} }
      const batch = (await client.query(
        `INSERT INTO payment_batches(created_by, title, comment_text, total_amount, invoices_count, expires_at)
         VALUES($1,$2,$3,$4,$5, NOW() + ($6 || ' hours')::interval) RETURNING *`,
        [req.user.id, b.title || null, b.comment_text || null, total, own.rows.length, String(hours)])).rows[0];
      await client.query(
        `UPDATE payment_invoices SET batch_id=$1, updated_at=NOW()
          WHERE id = ANY($2::int[]) AND batch_id IS NULL`,
        [batch.id, own.rows.map((r) => r.id)]);
      await client.query('COMMIT');
      return { ok: true, batch, invoice_ids: own.rows.map((r) => r.id) };
    } catch (e) {
      await client.query('ROLLBACK');
      fastify.log.error('[payment-invoices] batch create: ' + e.message);
      return reply.code(500).send({ error: 'Не удалось создать партию' });
    } finally {
      client.release();
    }
  });

  /** Партия целиком: шапка + все счета с их статусами (экран директора/бухгалтера). */
  fastify.get('/batches/:id', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const b = (await db.query(
      `SELECT b.*, u.name AS initiator_name, u.role AS initiator_role
         FROM payment_batches b LEFT JOIN users u ON u.id = b.created_by WHERE b.id=$1`, [id])).rows[0];
    if (!b) return reply.code(404).send({ error: 'Партия не найдена' });
    const r = String(req.user.role || '');
    const isPriv = ['ADMIN', 'BUH', 'PROC'].includes(r) || /^DIRECTOR/.test(r);
    if (!isPriv && Number(b.created_by) !== Number(req.user.id)) {
      return reply.code(403).send({ error: 'Нет доступа к партии' });
    }
    const items = (await db.query(
      `SELECT pi.*, d.counterparty_inn, d.work_id AS reg_work_id, w.work_title,
              dau.name AS dir_approved_name
         FROM payment_invoices pi
         LEFT JOIN doc_registry d ON d.id = pi.doc_registry_id
         LEFT JOIN works w ON w.id = COALESCE(pi.work_id, d.work_id)
         LEFT JOIN users dau ON dau.id = pi.dir_approved_by
        WHERE pi.batch_id=$1 ORDER BY pi.id`, [id])).rows;
    // Сводка решений: сколько уже согласовано/отклонено (для индикатора выборочности).
    const summary = {
      total: items.length,
      approved: items.filter((x) => x.status === 'pending_payment' || x.payment_status === 'paid').length,
      rejected: items.filter((x) => x.status === 'rejected').length,
      pending: items.filter((x) => x.status === 'awaiting_dir').length
    };
    return { batch: b, items: items.map(decoratePayment), summary };
  });

  /**
   * ВЫБОРОЧНОЕ решение директора по партии: { approve: [id], reject: [id], comment }.
   * Счета вне списков остаются awaiting_dir (директор решит позже).
   */
  fastify.post('/batches/:id/decide', { preHandler: [fastify.requireRoles(DIR_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const b = req.body || {};
    const toArr = (v) => (Array.isArray(v) ? v.map((x) => parseInt(x, 10)).filter(Number.isFinite) : []);
    const approveIds = toArr(b.approve);
    const rejectIds = toArr(b.reject);
    if (!approveIds.length && !rejectIds.length) {
      return reply.code(400).send({ error: 'Отметьте счета: approve[] и/или reject[]' });
    }
    const batch = (await db.query('SELECT * FROM payment_batches WHERE id=$1', [id])).rows[0];
    if (!batch) return reply.code(404).send({ error: 'Партия не найдена' });
    const timing = b.pay_timing === 'deferred' ? 'deferred' : 'immediate';
    const actor = { id: req.user.id, name: req.user.name || 'Директор', role: req.user.role };
    const { applyDecision } = require('../services/payment-mail');
    const dbp = { query: (t, p) => db.query(t, p), pool: db, connect: () => db.connect() };
    const done = { approved: [], rejected: [], skipped: [] };
    for (const pid of approveIds) {
      const pay = (await db.query('SELECT * FROM payment_invoices WHERE id=$1 AND batch_id=$2', [pid, id])).rows[0];
      if (!pay || pay.status !== 'awaiting_dir') { done.skipped.push(pid); continue; }
      /* D-560j: оплаченный счёт в партии не согласуем — иначе повторная оплата. */
      if (hasPaymentFacts(pay)) { done.skipped.push(pid); continue; }
      /* V573: счёт на паузе — пропускаем в партии. */
      if (isInvoicePaused(pay)) { done.skipped.push({ id: pid, reason: 'paused' }); continue; }
      try {
        // Применяем как обычное согласование директора — единая логика (расходы, реестр, бух).
        await db.query(`UPDATE payment_invoices SET pay_timing=$2 WHERE id=$1`, [pid, timing]);
        const res = await applyDecision(dbp, pay, 'approve', actor);
        if (res && res.status === 'pending_payment') done.approved.push(pid); else done.skipped.push(pid);
      } catch (e) { fastify.log.error('[batch decide approve] ' + e.message); done.skipped.push(pid); }
    }
    for (const pid of rejectIds) {
      const pay = (await db.query('SELECT * FROM payment_invoices WHERE id=$1 AND batch_id=$2', [pid, id])).rows[0];
      if (!pay || pay.status !== 'awaiting_dir') { done.skipped.push(pid); continue; }
      /* D-560j: партия — тот же обход. Оплаченный счёт не отклоняем и НЕ
         пишем ему причину: иначе у оплаченного остаётся «возврат». */
      if (hasPaymentFacts(pay)) { done.skipped.push(pid); continue; }
      if (isInvoicePaused(pay)) { done.skipped.push({ id: pid, reason: 'paused' }); continue; }
      try {
        // D-560: отклонение по партии тоже обязано оставить причину. Раньше
        // dir_comment оставался NULL, и инициатор получал «Возвращён» с пустой
        // причиной — ровно то, на что жаловался заказчик. Причина одна на всю
        // партию (поле `comment`), при отсутствии — понятный текст по умолчанию.
        const reason = String(b.comment || '').trim().slice(0, 1000)
          || 'Возвращено директором при согласовании партии — уточните замечания у директора.';
        await db.query(`UPDATE payment_invoices SET dir_comment=$2, updated_at=NOW() WHERE id=$1`, [pid, reason]);
        pay.dir_comment = reason;
        await applyDecision(dbp, pay, 'reject', actor, { reason });
        done.rejected.push(pid);
      } catch (e) { fastify.log.error('[batch decide reject] ' + e.message); done.skipped.push(pid); }
    }
    // Пересчитываем статус партии по факту решений по счетам.
    const after = (await db.query(
      `SELECT
         count(*)::int AS total,
         count(*) FILTER (WHERE status='awaiting_dir')::int AS pending,
         count(*) FILTER (WHERE status='pending_payment' OR payment_status='paid')::int AS approved,
         count(*) FILTER (WHERE status='rejected')::int AS rejected
       FROM payment_invoices WHERE batch_id=$1`, [id])).rows[0];
    let bstatus = 'awaiting_dir';
    if (after.pending === 0) {
      if (after.approved && after.rejected) bstatus = 'mixed';
      else if (after.approved) bstatus = 'approved';
      else bstatus = 'rejected';
    } else if (after.approved || after.rejected) {
      bstatus = 'partially_approved';
    }
    // D-308: касты обязательны. $2 связан дважды (SET status=$2 и CASE-сравнение),
    // поэтому без ::text Postgres падал на 42P08 «inconsistent types deduced for
    // parameter $2» (text vs varchar). Ошибка пряталась в .catch(()=>{}) — партии
    // счетов молча не обновлялись: status и dir_approved_by оставались прежними.
    try {
      await db.query(
        `UPDATE payment_batches SET status=$2::varchar,
                dir_approved_at=CASE WHEN $2::text <> 'awaiting_dir' THEN NOW() ELSE NULL END,
                dir_approved_by=CASE WHEN $2::text <> 'awaiting_dir' THEN $3::int ELSE NULL END,
                updated_at=NOW()
          WHERE id=$1`, [id, bstatus, req.user.id]);
    } catch (err) {
      req.log.error({ err, batchId: id }, '[payment-batches] статус партии не обновлён');
      throw err;
    }
    return { ok: true, batch_status: bstatus, ...done, summary: after };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // V411: ПРЕВЬЮ и РАСПОЗНАВАНИЕ загруженного счёта (заказчик 19.10.2026).
  // «Превью недоступно — скачайте или откройте. Надо видеть что загрузил».
  // «Хочу видеть загрузку 0-100%, когда 100% — счёт распознан».
  // Решение: PDF рендерим в PNG первой страницы (стабильно в любом браузере),
  // распознаём тем же OCR-контуром, что и почта — единая логика.
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Распознать загруженный счёт и вернуть ПОЛЯ для автозаполнения формы
   * (номер/дата/сумма/НДС/поставщик/договор/срок/позиции).
   * Не создаёт заявку — только разбор: фронт подставляет значения, человек правит.
   */
  fastify.post('/:id/recognize', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const row = (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id])).rows[0];
    if (!row) return reply.code(404).send({ error: 'Счёт не найден' });
    if (!row.file_path) return reply.code(400).send({ error: 'Файл не приложен' });
    /* D-560l (седьмой L3-аудит 13.12.2026): распознавание переписывало поля
       оплаченного счёта — на клоне `amount` 1 ₽ → 205 280 ₽ при неизменном
       `status='paid'` и живом ПП. Сумма оплаты переставала совпадать с
       платежом. По счёту с движением денег распознавание не запускаем. */
    if (hasPaymentFacts(row)) {
      return reply.code(409).send({
        error: 'Счёт уже оплачен — распознавание перезапишет сумму платежа',
        hint: 'Поля оплаченного счёта не меняются автоматически. Правьте вручную, если нужно.',
        code: 'recognize_paid_forbidden',
      });
    }
    if (isInvoicePaused(row)) {
      return reply.code(409).send({
        error: 'Счёт на паузе инициатора: ' + String(row.pause_reason).trim(),
        hint: 'Сначала снимите паузу.',
        code: 'invoice_paused',
      });
    }
    try {
      const { uploadFsPath } = require('../utils/upload-url');
      // 04.12.2026: здесь было «не PDF → значит картинка» (`mime = /\.png$/ ?
      // 'image/png' : 'image/jpeg'`). Для .docx/.xlsx это означало скормить
      // документ OCR как JPEG и получить мусор вместо полей. Теперь один
      // экстрактор на все форматы — тот же, что в фоновом распознавании.
      const docText = require('../services/invoice-doc-text');
      const full = uploadFsPath(row.file_path);
      if (!full || !fs.existsSync(full)) return reply.code(404).send({ error: 'Файл не найден', path: row.file_path });
      const got = await docText.extractInvoiceFileText(full, row.file_name);
      if (!got.ok) {
        // Честный ответ вместо 500: файл приложен, разбор не удался.
        return reply.code(200).send({
          ok: false,
          engine: got.engine || 'none',
          confidence: 0,
          reason: got.reason || 'no_text',
          error: got.message || docText.messageFor(got.reason),
          fields: {},
        });
      }
      const text = got.text;
      // ИИ-разбор (основной путь) + фолбэк на регулярки — тот же контур, что у почты.
      const { extractInvoice } = require('../services/invoice-extract');
      const aiEx = require('../services/invoice-ai-extract');
      const dc = require('../services/doc-classifier');
      const ownInnStr = await dc.ownInn(db).catch(() => '');
      let parsed = extractInvoice(text || '', { ownInn: ownInnStr });
      let aiUsed = false;
      try {
        const ai = await aiEx.extractByAI(text || '');
        if (ai && ai.ok && ai.data) {
          parsed = aiEx.mergeWithRegex(ai.data, parsed).parsed;
          aiUsed = true;
        }
      } catch (_) { /* фолбэк на регулярки */ }
      // D-569: ИНН есть, имени нет — подтянуть из справочника (tesseract часто
      // режет «Поставщик Общество с …» так, что regex имени пуст).
      let resolvedSupplierId = null;
      try {
        const { ensureSupplier } = require('../services/supplier-resolve');
        const sup = await ensureSupplier(db, parsed, { ownInn: ownInnStr, createdBy: row.created_by });
        if (sup && sup.id) {
          resolvedSupplierId = sup.id;
          if (!parsed.counterparty_name && (sup.name || sup.reason === 'inn_only')) {
            const nm = (await db.query('SELECT name FROM suppliers WHERE id=$1', [sup.id])).rows[0];
            if (nm && nm.name) parsed.counterparty_name = nm.name;
          }
        }
      } catch (_) { /* справочник не блокер */ }
      // Обновляем счёт распознанными полями (сумма/№/дата/НДС), НЕ трогая ручные правки
      // статуса. Человек всё равно может поправить через PATCH.
      /* D-560n (девятый L3-аудит 13.12.2026): OCR — секунды разбора, и за это
         время счёт успевают оплатить. Гейт `hasPaymentFacts` выше проверяет
         СНИМОК до разбора, а UPDATE шёл вообще без условий: на клоне сумма
         оплаченного счёта переписывалась с 1 000 ₽ на 634 248 ₽ при живом ПП.
         Барьер продублирован в самом UPDATE — как в `recognizeAndFill`. */
      try {
        await db.query(
          `UPDATE payment_invoices SET
             amount = COALESCE(NULLIF($2,0), amount),
             supplier_name = COALESCE(NULLIF($3,''), supplier_name),
             supplier_id = COALESCE($12::int, supplier_id),
             counterparty_inn = COALESCE(NULLIF($13,''), counterparty_inn),
             invoice_number = COALESCE(NULLIF($4,''), invoice_number),
             invoice_date = COALESCE($5::date, invoice_date),
             due_date = COALESCE($6::date, due_date),
             vat_amount = COALESCE($7, vat_amount),
             vat_rate = COALESCE($9, vat_rate),
             amount_net = COALESCE($10, amount_net),
             contract_basis_number = COALESCE(NULLIF($8,''), contract_basis_number),
             -- V483: доставка — добираем только пустое (ручной выбор не перебиваем).
             delivery_payer = COALESCE(NULLIF($11,''), delivery_payer),
             delivery_payer_source = CASE
               WHEN delivery_payer IS NULL AND NULLIF($11,'') IS NOT NULL THEN 'ai'
               ELSE delivery_payer_source END,
             updated_at = NOW()
           WHERE id=$1
             AND COALESCE(payment_status,'') NOT IN
                 ('paid','cash_issued','cash_received','expense_reported')
             AND COALESCE(status,'') <> 'paid'
             AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
             AND payment_doc_id IS NULL
             AND COALESCE(pause_reason,'') = ''`,
          [id, parsed.amount_gross || 0, parsed.counterparty_name || '',
            parsed.invoice_number || '', parsed.invoice_date || null,
            parsed.payment_due_at || null, parsed.vat_amount != null ? parsed.vat_amount : null,
            (parsed.contract_basis && parsed.contract_basis.number) || '',
            parsed.vat_rate != null ? parsed.vat_rate : null,
            parsed.amount_net != null ? parsed.amount_net : null,
            parsed.delivery_payer || '',
            resolvedSupplierId,
            parsed.inn || '']).catch(() => {});
      } catch (_) { /* запись полей — не блокер */ }
      return {
        ok: true,
        engine: aiUsed ? 'ai' : 'regex',
        confidence: parsed.confidence || 0,
        fields: {
          supplier_name: parsed.counterparty_name || null,
          supplier_id: resolvedSupplierId,
          inn: parsed.inn || null,
          kpp: parsed.kpp || null,
          amount: parsed.amount_gross || null,
          amount_net: parsed.amount_net || null,
          vat_amount: parsed.vat_amount != null ? parsed.vat_amount : null,
          vat_rate: parsed.vat_rate != null ? parsed.vat_rate : null,
          has_vat: parsed.has_vat,
          invoice_number: parsed.invoice_number || null,
          invoice_date: parsed.invoice_date || null,
          payment_due_at: parsed.payment_due_at || null,
          contract_number: (parsed.contract_basis && parsed.contract_basis.number) || null,
          // V483: за чей счёт доставка — чтобы форма распознавания показала
          // результат сразу, не дожидаясь перезагрузки карточки.
          delivery_payer: parsed.delivery_payer || null,
          bank_name: parsed.bank_name || null,
          bik: parsed.bik || null,
          rs: parsed.rs || null,
          ks: parsed.ks || null,
          lines: Array.isArray(parsed.lines) ? parsed.lines : []
        },
        text_preview: (text || '').slice(0, 1200)
      };
    } catch (e) {
      fastify.log.error('[recognize] #' + id + ' ' + (e && e.stack ? e.stack.slice(0, 400) : e.message));
      return reply.code(500).send({ error: 'Не удалось распознать', detail: String((e && e.message) || e).slice(0, 200) });
    }
  });

  // multipart upload file for standalone
  fastify.post('/upload', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const data = await req.file();
    if (!data) return reply.code(400).send({ error: 'Нет файла' });
    const dir = await ensureUploadDir();
    // D-220 (20.09): расширение из белого списка (MIME → каноничный ext), а не из имени клиента.
    // `uploads/payment-invoices/*` раздаётся статикой → `.html` исполнялся в домене CRM.
    const { safeStoredExt } = require('../lib/upload-ext');
    const ext = safeStoredExt(data.mimetype, data.filename, { allow: 'doc' });
    if (!ext) return reply.code(415).send({ error: 'Недопустимый тип файла' });
    const stem = String(data.filename || 'invoice').replace(/[^\w.\-а-яА-ЯёЁ]+/gi, '_').replace(/\.[^.]*$/, '').slice(0, 110) || 'invoice';
    const fname = `${Date.now()}_${stem}${ext}`;
    const full = path.join(dir, fname);
    await fsp.writeFile(full, await data.toBuffer());
    const file_path = normalizeUploadUrl(`uploads/payment-invoices/${fname}`);
    return { file_path, file_name: data.filename || fname };
  });

  /**
   * V554: приложить счёт к согласованной заявке (status=awaiting_invoice).
   *
   * Тело: multipart file ИЛИ JSON { file_path, file_name } после /upload.
   * Создаёт строку реестра package_type=invoice, линкует к заявке,
   * переключает PI на счёт и возвращает в awaiting_dir для согласования оплаты.
   */
  fastify.post('/:id/attach-invoice', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id]);
    const pay = rows[0];
    if (!pay) return reply.code(404).send({ error: 'Не найдено' });
    const role = String(req.user.role || '');
    const isPriv = ['ADMIN', 'BUH', 'PROC'].includes(role) || /^DIRECTOR/.test(role);
    if (!isPriv && Number(pay.created_by) !== Number(req.user.id)) {
      return reply.code(403).send({ error: 'Нет доступа' });
    }
    if (pay.status !== 'awaiting_invoice' && pay.status !== 'awaiting_dir') {
      return reply.code(409).send({
        error: 'Приложить счёт можно к заявке в статусе «Ждёт счёт»',
        status: pay.status,
      });
    }
    /* D-560k (шестой L3-аудит 13.12.2026): `payment_status=NULL` стирал след
       выданных наличных. На клоне: заявка со `payment_status='cash_issued'` →
       attach-invoice → `payment_status=NULL` → dir-approve → pay-bank = счёт
       оплачен ВТОРОЙ раз (наличные плюс банк). Счёт с движением денег
       прикладывать нельзя: это уже другая операция, а не «жду счёт».
       Проверяем ДО работы с файлом, чтобы отказ был по причине, а не «нет файла». */
    if (isInvoicePaused(pay)) {
      return reply.code(409).send({
        error: 'Счёт на паузе инициатора: ' + String(pay.pause_reason).trim(),
        hint: 'Снимите паузу, чтобы приложить счёт.',
        code: 'invoice_paused',
      });
    }
    if (hasPaymentFacts(pay)) {
      return reply.code(409).send({
        error: 'По этой заявке уже двигались деньги — приложить счёт нельзя',
        hint: 'Выдача наличных или платёж по заявке уже проведены. Оформите отдельную операцию.',
        code: 'attach_paid_forbidden',
      });
    }
    const meta = await registryMetaForPay(db, pay);
    if (!meta || String(meta.package_type) !== 'request') {
      return reply.code(400).send({ error: 'Это не заявка — счёт уже в контуре оплаты' });
    }
    if (meta.request_linked_doc_id) {
      return reply.code(409).send({
        error: 'Счёт уже привязан',
        invoice_doc_id: meta.request_linked_doc_id,
      });
    }

    let filePath = null;
    let fileName = null;
    const ct = String(req.headers['content-type'] || '');
    if (ct.includes('multipart/form-data')) {
      const data = await req.file();
      if (!data) return reply.code(400).send({ error: 'Нет файла' });
      const dir = await ensureUploadDir();
      const { safeStoredExt } = require('../lib/upload-ext');
      const ext = safeStoredExt(data.mimetype, data.filename, { allow: 'doc' });
      if (!ext) return reply.code(415).send({ error: 'Недопустимый тип файла' });
      const stem = String(data.filename || 'invoice').replace(/[^\w.\-а-яА-ЯёЁ]+/gi, '_').replace(/\.[^.]*$/, '').slice(0, 110) || 'invoice';
      const fname = `${Date.now()}_${stem}${ext}`;
      const full = path.join(dir, fname);
      await fsp.writeFile(full, await data.toBuffer());
      filePath = normalizeUploadUrl(`uploads/payment-invoices/${fname}`);
      fileName = data.filename || fname;
    } else {
      const b = req.body || {};
      filePath = b.file_path ? normalizeUploadUrl(String(b.file_path)) : null;
      fileName = b.file_name || null;
    }
    if (!filePath) return reply.code(400).send({ error: 'Нужен файл счёта (file или file_path)' });

    // Поля счёта из тела (мастер/мобилка) — до recognize, чтобы не оставить
    // номер заявки и не упереться в uq_doc_registry_dedup на строке request.
    const bodyFields = (ct.includes('multipart/form-data') ? {} : (req.body || {}));

    /* D-560p (десятый L3-аудит 13.12.2026): «приложить счёт» писало сумму и
       номер СРАЗУ, а статус меняло в самом конце. Между этими точками заявку
       успевали согласовать и оплатить: на клоне оплаченная строка оставалась с
       подменённой суммой (999999 вместо 125000) и с отвязанным реестром.
       Теперь порядок такой:
         1. файл — под барьером по деньгам (нужен для OCR);
         2. OCR — до транзакции: он пишет ту же строку и иначе упрётся в свою же
            блокировку;
         3. одна транзакция: `FOR UPDATE` + захват заявки из очереди + поля + реестр.
       `FOR UPDATE` держит строку до коммита, поэтому pay-bank/dir-approve либо
       успевают ДО (и тогда барьер по деньгам откажет), либо ждут коммита и видят
       уже `awaiting_dir`. */
    const fileUpd = await db.query(
      `UPDATE payment_invoices SET file_path=$2, file_name=$3, updated_at=NOW()
        WHERE id=$1
          AND COALESCE(payment_status,'') NOT IN
              ('paid','cash_issued','cash_received','expense_reported')
          AND COALESCE(status,'') <> 'paid'
          AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
          AND payment_doc_id IS NULL
          AND COALESCE(pause_reason,'') = ''`,
      [id, filePath, fileName]);
    if (!fileUpd.rowCount) {
      return reply.code(409).send({
        error: 'По этой заявке уже двигались деньги — приложить счёт нельзя',
        hint: 'Выдача наличных или платёж по заявке уже проведены. Оформите отдельную операцию.',
        code: 'attach_paid_forbidden',
      });
    }

    const rec = await recognizeAndFill(db, fastify.log, id);
    if (rec && rec.reason === 'paused_forbidden') {
      return reply.code(409).send({
        error: 'Счёт на паузе инициатора — распознавание недоступно',
        hint: 'Снимите паузу, чтобы распознать счёт.',
        code: 'invoice_paused',
      });
    }
    if (rec && rec.kind === 'request') {
      // Классификатор снова увидел заявку — не линкуем как счёт.
      return reply.code(400).send({
        error: 'Файл похож на заявку, а не на счёт. Загрузите счёт исполнителя.',
        kind: 'request',
      });
    }

    const client = typeof db.connect === 'function' ? await db.connect() : db;
    const ownTx = client !== db;
    if (ownTx) await client.query('BEGIN');
    let committed = false;
    const attachFail = async (status, payload) => {
      if (ownTx) await client.query('ROLLBACK').catch(() => {});
      return reply.code(status).send(payload);
    };
    try {
    const locked = (await client.query(
      'SELECT * FROM payment_invoices WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!locked) return attachFail(404, { error: 'Не найдено' });
    if (isInvoicePaused(locked)) {
      return attachFail(409, {
        error: 'Счёт на паузе инициатора: ' + String(locked.pause_reason).trim(),
        hint: 'Снимите паузу, чтобы приложить счёт.',
        code: 'invoice_paused',
      });
    }
    if (hasPaymentFacts(locked)) {
      return attachFail(409, {
        error: 'По этой заявке уже двигались деньги — приложить счёт нельзя',
        hint: 'Выдача наличных или платёж по заявке уже проведены. Оформите отдельную операцию.',
        code: 'attach_paid_forbidden',
      });
    }
    if (!['awaiting_invoice', 'awaiting_dir'].includes(String(locked.status || ''))) {
      return attachFail(409, {
        error: 'Приложить счёт можно к заявке в статусе «Ждёт счёт»',
        status: locked.status,
      });
    }
    const claim = await client.query(
      `UPDATE payment_invoices
          SET status='awaiting_dir', payment_status=NULL, doc_registry_id=NULL,
              submitted_at=COALESCE(submitted_at, NOW()), updated_at=NOW()
        WHERE id=$1
          AND status IN ('awaiting_invoice','awaiting_dir')
          AND COALESCE(payment_status,'') NOT IN
              ('paid','cash_issued','cash_received','expense_reported')
          AND COALESCE(status,'') <> 'paid'
          AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
          AND payment_doc_id IS NULL
          AND COALESCE(pause_reason,'') = ''
        RETURNING id`, [id]);
    if (!claim.rowCount) {
      return attachFail(409, {
        error: 'По этой заявке уже двигались деньги — приложить счёт нельзя',
        hint: 'Выдача наличных или платёж по заявке уже проведены. Оформите отдельную операцию.',
        code: 'attach_paid_forbidden',
      });
    }

    const patchCols = [];
    const patchVals = [id];
    if (bodyFields.invoice_number) {
      patchVals.push(String(bodyFields.invoice_number).trim().slice(0, 120));
      patchCols.push(`invoice_number=$${patchVals.length}`);
    } else if (locked.invoice_number) {
      // Номер заявки ≠ номер счёта: иначе INSERT invoice конфликтует с request.
      patchVals.push(`${String(locked.invoice_number).trim()}-сч`);
      patchCols.push(`invoice_number=$${patchVals.length}`);
    }
    if (bodyFields.amount != null && Number(bodyFields.amount) > 0) {
      patchVals.push(Number(bodyFields.amount));
      patchCols.push(`amount=$${patchVals.length}`);
    }
    if (bodyFields.supplier_name) {
      patchVals.push(String(bodyFields.supplier_name).trim().slice(0, 300));
      patchCols.push(`supplier_name=$${patchVals.length}`);
    }
    if (bodyFields.invoice_date) {
      patchVals.push(String(bodyFields.invoice_date).slice(0, 10));
      patchCols.push(`invoice_date=$${patchVals.length}::date`);
    }
    if (patchCols.length) {
      const patch = await client.query(
        `UPDATE payment_invoices SET ${patchCols.join(', ')}, updated_at=NOW()
          WHERE id=$1
            AND COALESCE(payment_status,'') NOT IN
                ('paid','cash_issued','cash_received','expense_reported')
            AND COALESCE(status,'') <> 'paid'
            AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
            AND payment_doc_id IS NULL
            AND COALESCE(pause_reason,'') = ''`,
        patchVals);
      if (!patch.rowCount) {
        return attachFail(409, {
          error: 'По этой заявке уже двигались деньги — приложить счёт нельзя',
          code: 'attach_paid_forbidden',
        });
      }
    }

    const pay2 = (await client.query('SELECT * FROM payment_invoices WHERE id=$1', [id])).rows[0];
    // Создаём строку-счёт (ensureRegistryDoc), не трогая строку-заявку.
    // Сначала отвяжем PI от request, чтобы ensureRegistryDoc не пытался лить
    // invoice-поля в заявку (ветка 2 уже отсекает request).
    await client.query(
      `UPDATE doc_registry SET payment_invoice_id=NULL, updated_at=NOW()
        WHERE id=$1 AND package_type='request'`, [meta.id]);

    const { ensureRegistryDoc: ensureInv } = require('../services/payment-mail');
    const invoiceDocId = await ensureInv(client, id);
    if (!invoiceDocId) {
      return attachFail(500, { error: 'Не удалось создать строку счёта в реестре' });
    }

    try {
      const reqMatch = require('../services/request-match');
      await reqMatch.linkRequest(client, invoiceDocId, meta.id, { reason: 'attach_invoice', log: fastify.log });
    } catch (e) {
      fastify.log.warn('[attach-invoice] link: ' + (e && e.message));
    }

    /* D-560k (шестой L3-аудит 13.12.2026): `payment_status=NULL` стирал след
       выданных наличных. D-560p: финальная привязка к строке-счёту — тоже под
       барьером по деньгам, чтобы откат не «воскресил» оплаченную заявку. */
    const att = await client.query(
      `UPDATE payment_invoices
          SET status='awaiting_dir', payment_status=NULL, doc_registry_id=$2,
              submitted_at=COALESCE(submitted_at, NOW()), updated_at=NOW()
        WHERE id=$1
          AND COALESCE(payment_status,'') NOT IN
              ('paid','cash_issued','cash_received','expense_reported')
          AND COALESCE(status,'') <> 'paid'
          AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
          AND payment_doc_id IS NULL
        RETURNING id`,
      [id, invoiceDocId]);
    if (!att.rowCount) {
      return attachFail(409, {
        error: 'По этой заявке уже двигались деньги — приложить счёт нельзя',
        code: 'attach_paid_forbidden',
      });
    }
    if (ownTx) await client.query('COMMIT');
    committed = true;

    // Уведомить директоров — снова в очереди, уже как счёт.
    try {
      const dirs = await db.query(
        `SELECT id FROM users WHERE is_active=true AND (role LIKE 'DIRECTOR%' OR role='ADMIN') LIMIT 20`);
      const { createNotification } = require('../services/notify');
      for (const u of dirs.rows) {
        await createNotification(db, {
          user_id: u.id,
          title: `Счёт по заявке #${id} на согласование`,
          message: `${pay2.supplier_name || ''} · ${Number(pay2.amount) || 0} ₽`,
          type: 'payment',
          link: `#/approval-payment?id=${id}`,
        });
      }
    } catch (_) { /* пуш не блокер */ }

    const out = decoratePayment(
      (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id])).rows[0]);
    out.request_doc_id = meta.id;
    out.invoice_doc_id = invoiceDocId;
    out.is_request = false;
    out.attached = true;
    return out;
    } finally {
      if (ownTx) {
        if (!committed) await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    }
  });

  // Director can set pay_timing on approve
  fastify.post('/:id/dir-approve', { preHandler: [fastify.requireRoles(DIR_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return reply.code(404).send({ error: 'Не найдено' });
    const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    if (rows[0].status !== 'awaiting_dir') return reply.code(409).send({ error: 'Счёт не на согласовании директора' });
    /* D-560j (пятый L3-аудит 13.12.2026): оплаченный счёт не согласуем. Барьер
       в `paymentMail.applyDecision` сработал бы, но уже ПОСЛЕ записи
       `payment_source`/`dir_payment_source` и правки строки реестра — то есть
       с частично применённым решением. Проверяем на входе. */
    if (hasPaymentFacts(rows[0])) {
      return reply.code(409).send({
        error: 'Счёт уже оплачен — согласование не требуется',
        hint: 'Платёж проведён. Если нужно исправить, сторнируйте его в бухгалтерии.',
        code: 'approve_paid_forbidden',
      });
    }
    if (isInvoicePaused(rows[0])) {
      return reply.code(409).send({
        error: 'Счёт на паузе инициатора: ' + String(rows[0].pause_reason).trim(),
        code: 'invoice_paused',
      });
    }

    // Позиции ≠ итог: не согласуем. Статус awaiting_dir сохраняется — счёт
    // остаётся в очереди директора, пока инициатор не поправит позиции.
    // V498: для заявки позиции не требуем.
    const regDir = await registryMetaForPay(db, rows[0]);
    const isRequestDir = regDir && String(regDir.package_type) === 'request';
    if (!isRequestDir) {
      const itemsGate = itemsCheck.checkItemsVsAmount(rows[0]);
      if (!itemsGate.ok) {
        await itemsCheck.markItemsMismatch(db, rows[0]);
        return reply.code(409).send({
          error: itemsGate.message,
          code: itemsCheck.CODE,
          items_sum: itemsGate.items_sum,
          amount: itemsGate.amount,
        });
      }
    }

    // 30.11.2026 (заказчик): «когда директор нажимает согласовать, его спросят:
    // платим через ОБС или с РС, и поле комментарий. Комментарий видит бухгалтер».
    //
    // Это ОТМЕНЯЕТ прежнее правило D-386 («контур выбирает только бухгалтерия»).
    // Директор теперь решает способ оплаты в момент согласования; бухгалтерия
    // может его поменять позже в карточке — это остаётся у неё.
    //
    // Пишем в ОТДЕЛЬНЫЕ колонки, а не в payment_source:
    //   • dir_payment_source — что решил директор (с автором и датой);
    //   • dir_note — сообщение для бухгалтерии (не путать с dir_comment,
    //     который идёт инициатору как причина возврата).
    // Так видно и решение директора, и текущий контур карточки, если бухгалтерия
    // его переопределит.
    const rawSrc = req.body && req.body.payment_source;
    const dirSrc = (rawSrc === 'obs' || rawSrc === 'regular') ? rawSrc : null;
    const dirNote = req.body && typeof req.body.dir_note === 'string'
      ? req.body.dir_note.trim().slice(0, 2000) : '';
    const rawNote = req.body && typeof req.body.comment === 'string' ? req.body.comment : '';
    // Старые клиенты шлют только comment — тогда он же и записка для бухгалтерии.
    const noteForBuh = dirNote || (rawNote ? rawNote.trim().slice(0, 2000) : '');

    if (dirSrc) {
      await db.query(
        `UPDATE payment_invoices
            SET dir_payment_source=$2, dir_decided_at=NOW(), updated_at=NOW()
          WHERE id=$1`, [id, dirSrc]);
      rows[0].dir_payment_source = dirSrc;
    }
    if (noteForBuh) {
      await db.query(
        `UPDATE payment_invoices SET dir_note=$2, updated_at=NOW() WHERE id=$1`,
        [id, noteForBuh]);
      rows[0].dir_note = noteForBuh;
      // 01.12.2026 (заказчик): «нужен пуш, если директор поставил комментарий».
      //
      // Зачем отдельным пушем, а не общим «счёт согласован»: бухгалтерия и так
      // видит новые счета в очереди. Пуш здесь — про то, что директор ПРОСИТ
      // что-то учесть при оплате (контур ОБС, условия, уточнение). Без него
      // записка лежала в карточке, и о ней узнавали постфактум.
      try {
        const buh = await db.query(
          `SELECT id FROM users WHERE is_active = true AND role = 'BUH' LIMIT 20`);
        const { createNotification } = require('../services/notify');
        const who = (rows[0].supplier_name || ('Счёт #' + id)).toString().slice(0, 60);
        for (const u of buh.rows) {
          await createNotification(db, {
            user_id: u.id,
            title: 'Директор оставил комментарий к счёту',
            message: who + ': ' + String(noteForBuh).slice(0, 160),
            type: 'payment_dir_note',
            // D-570: сразу в карточку этого счёта, не в общий список.
            link: `#/approval-payment?id=${id}`,
          });
        }
        if (fastify && fastify.log) {
          fastify.log.info(`[dir-note] пуш бухгалтерии по счёту ${id}: ${buh.rows.length} получателей`);
        }
      } catch (e) {
        // Пуш не должен ломать согласование: решение уже записано.
        if (fastify && fastify.log) fastify.log.warn('[dir-note] пуш не отправлен: ' + e.message);
      }
    }

    const timing = (req.body && req.body.pay_timing) || rows[0].pay_timing;
    if (timing === 'deferred' || timing === 'immediate') {
      await db.query(`UPDATE payment_invoices SET pay_timing=$2, updated_at=NOW() WHERE id=$1`, [id, timing]);
      rows[0].pay_timing = timing;
    }
    // D1 (21.09): комментарий-причина сохраняем отдельно — он уходит инициатору.
    const dirComment = rawNote.trim().slice(0, 1000);
    if (dirComment) {
      await db.query(`UPDATE payment_invoices SET dir_comment=$2, updated_at=NOW() WHERE id=$1`, [id, dirComment]);
      rows[0].dir_comment = dirComment;
    }

    // Директор сказал «через ОБС» — переводим контур карточки и строку реестра.
    // Инициатор мог поставить ОБС заранее; директор это подтверждает или меняет.
    if (dirSrc) {
      await db.query(`UPDATE payment_invoices SET payment_source=$2, updated_at=NOW() WHERE id=$1`,
        [id, dirSrc]);
      rows[0].payment_source = dirSrc;
      if (rows[0].doc_registry_id) {
        await db.query(
          `UPDATE doc_registry
              SET payment_source=$2,
                  obs_account_id = CASE WHEN $2 = 'obs' THEN COALESCE(obs_account_id, $3) ELSE obs_account_id END,
                  updated_at=NOW()
            WHERE id=$1`,
          [rows[0].doc_registry_id, dirSrc, req.body?.obs_account_id || null]).catch(() => {});
      }
    }

    // D-386: способ оплаты НЕ перезаписываем. Бухгалтерия могла выбрать его
    // заранее (или выберет после согласования) — решение директора не должно
    // сбрасывать контур обратно в 'regular'.
    const paySrc = rows[0].payment_source || null;

    const result = await paymentMail.applyDecision(db, rows[0], 'approve', req.user);

    // Применяем способ оплаты к строке реестра ТОЛЬКО если бухгалтерия его уже
    // определила. Если контура ещё нет — заявка уходит в оплату, а контур
    // бухгалтерия выберет в карточке счёта (там же договор и лимит).
    // Письмо для ОБС генерируем АСИНХРОННО: согласование не должно ждать
    // puppeteer, иначе кнопка «Согласовать» висит несколько секунд.
    if (result && result.status === 'pending_payment' && paySrc) {
      await applyPaymentSourceToRegistry(db, fastify, rows[0], paySrc, req.user, result);
    }

    return { ...result, payment_source: paySrc };
  });

  fastify.post('/:id/dir-reject', { preHandler: [fastify.requireRoles(DIR_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return reply.code(404).send({ error: 'Не найдено' });
    const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    if (rows[0].status !== 'awaiting_dir') return reply.code(409).send({ error: 'Счёт не на согласовании директора' });
    // D1 (21.09): комментарий при возврате — иначе инициатор не понимает, что исправить.
    //
    // 30.11.2026 (заказчик): «при возврате счёта на доработку или отмене
    // ОБЯЗАТЕЛЬНЫЙ комментарий для инициатора». Раньше правило проверялось
    // только на фронте в модалке причины — прямой POST без комментария
    // проходил, и инициатор получал «возвращено» без объяснения.
    // Теперь проверка здесь, на сервере: отказ с 400 и понятным текстом.
    const dirComment = req.body && typeof req.body.comment === 'string'
      ? req.body.comment.trim().slice(0, 1000) : '';
    if (!dirComment) {
      return reply.code(400).send({
        error: 'Укажите причину возврата',
        hint: 'Инициатор увидит этот текст — без него непонятно, что исправлять.',
        field: 'comment',
        code: 'comment_required',
      });
    }
    /* D-560j (пятый L3-аудит 13.12.2026): проверка ДО записи комментария.
       Раньше `dir-reject` писал `dir_comment`, и только потом `applyDecision`
       отклонял запрос — у оплаченного счёта оставалась чужая причина возврата,
       хотя статус не менялся. Ссылка из письма и партия идут тем же сервисом,
       но у них комментарий пишется тоже до вызова — проверяем здесь. */
    if (hasPaymentFacts(rows[0])) {
      return reply.code(409).send({
        error: 'Счёт уже оплачен — отклонить его нельзя',
        hint: 'Если платёж ошибочный, оформите возврат средств в бухгалтерии.',
        code: 'reject_paid_forbidden',
      });
    }
    if (isInvoicePaused(rows[0])) {
      return reply.code(409).send({
        error: 'Счёт на паузе инициатора: ' + String(rows[0].pause_reason).trim(),
        code: 'invoice_paused',
      });
    }
    /* D-560j: комментарий пишет сам `applyDecision` внутри своей транзакции —
       и только если решение разрешено. Раньше `dir_comment` сохранялся ДО
       вызова, и запрещённый возврат оставлял у оплаченного счёта чужую
       причину при неизменном статусе. */
    rows[0].dir_comment = dirComment;
    return await paymentMail.applyDecision(db, rows[0], 'reject', req.user, { reason: dirComment });
  });

  /**
   * V573: пауза / снятие паузы / возврат инициатором / отзыв / подмена.
   * Логика — в payment-invoice-initiator.js.
   */
  const initiatorSvc = require('../services/payment-invoice-initiator');

  async function loadPayOr404(id, reply) {
    if (!Number.isFinite(id)) {
      reply.code(400).send({ error: 'Неверный ID' });
      return null;
    }
    const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id]);
    if (!rows[0]) {
      reply.code(404).send({ error: 'Счёт не найден' });
      return null;
    }
    return rows[0];
  }

  function sendInitiatorErr(reply, e) {
    const code = e.statusCode || 500;
    return reply.code(code).send({
      error: e.message || 'Ошибка',
      code: e.code || undefined,
      field: e.field || undefined,
      status: e.status || undefined,
      hint: e.hint || undefined,
    });
  }

  fastify.post('/:id/pause', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const pay = await loadPayOr404(parseInt(req.params.id, 10), reply);
    if (!pay) return;
    try {
      const fresh = await initiatorSvc.pauseInvoice(db, {
        pay, user: req.user, reason: req.body && req.body.reason,
      });
      return { ok: true, payment: decoratePayment(fresh) };
    } catch (e) { return sendInitiatorErr(reply, e); }
  });

  fastify.post('/:id/unpause', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const pay = await loadPayOr404(parseInt(req.params.id, 10), reply);
    if (!pay) return;
    try {
      const fresh = await initiatorSvc.unpauseInvoice(db, {
        pay, user: req.user,
        dueDate: req.body && (req.body.due_date || req.body.dueDate),
      });
      return { ok: true, payment: decoratePayment(fresh) };
    } catch (e) { return sendInitiatorErr(reply, e); }
  });

  fastify.post('/:id/initiator-return', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const pay = await loadPayOr404(parseInt(req.params.id, 10), reply);
    if (!pay) return;
    try {
      const fresh = await initiatorSvc.initiatorReturn(db, {
        pay, user: req.user, reason: req.body && req.body.reason,
      });
      return { ok: true, payment: decoratePayment(fresh) };
    } catch (e) { return sendInitiatorErr(reply, e); }
  });

  /**
   * V573 / D-545: отозвать в черновик из awaiting_dir ИЛИ pending_payment
   * (если денег ещё не было).
   */
  fastify.post('/:id/withdraw', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const pay = await loadPayOr404(parseInt(req.params.id, 10), reply);
    if (!pay) return;
    try {
      return await initiatorSvc.withdrawInvoice(db, { pay, user: req.user });
    } catch (e) { return sendInitiatorErr(reply, e); }
  });

  fastify.post('/:id/substitute', { preHandler: [fastify.requireRoles(CREATE_ROLES)] }, async (req, reply) => {
    const pay = await loadPayOr404(parseInt(req.params.id, 10), reply);
    if (!pay) return;
    const b = req.body || {};
    try {
      const result = await initiatorSvc.substituteInvoice(db, {
        pay,
        user: req.user,
        filePath: normalizeUploadUrl(b.file_path),
        fileName: b.file_name || null,
        fields: b.fields || b,
        confirmNewChain: b.confirm_new_chain === true || b.confirmNewChain === true,
        removeInvoiceFile,
      });
      if (result.needs_confirm) return result;
      return {
        mode: result.mode,
        old_invoice_id: result.old_invoice_id,
        invoice: decoratePayment(result.invoice),
      };
    } catch (e) { return sendInitiatorErr(reply, e); }
  });

  /**
   * D-552 (01.12.2026, заказчик): «нужен реестр оплаченных счетов с датой
   * оплаты, чтобы посмотреть историю».
   *
   * Отдаём отдельным списком, а не фильтром по статусу: бухгалтерии нужна
   * история с датами, кто оплатил, номером ПП и суммой — то есть то, чем
   * закрывают период и отвечают на вопросы «когда мы это заплатили».
   *
   * Параметры: from, to (дата оплаты), search (контрагент/номер/ПП), limit.
   */
  fastify.get('/paid-register', { preHandler: [fastify.requireRoles([...BUH_ROLES, ...DIR_ROLES, 'PROC', 'HEAD_PM'])] },
    async (req) => {
      const q = req.query || {};
      const from = q.from ? String(q.from).slice(0, 10) : null;
      const to = q.to ? String(q.to).slice(0, 10) : null;
      const search = String(q.search || '').trim();
      const limit = Math.min(Math.max(parseInt(q.limit, 10) || 300, 1), 1000);

      const params = [];
      let where = `WHERE (pi.status='paid' OR pi.payment_status='paid')`;
      if (from) { params.push(from); where += ` AND COALESCE(pi.buh_acted_at, pi.pp_date)::date >= $${params.length}::date`; }
      if (to) { params.push(to); where += ` AND COALESCE(pi.buh_acted_at, pi.pp_date)::date <= $${params.length}::date`; }
      if (search) {
        params.push('%' + search + '%');
        where += ` AND (pi.supplier_name ILIKE $${params.length} OR pi.invoice_number ILIKE $${params.length}
                       OR pi.pp_number ILIKE $${params.length} OR u.name ILIKE $${params.length})`;
      }

      const { rows } = await db.query(
        `SELECT pi.id, pi.supplier_name, pi.amount, pi.invoice_number, pi.invoice_date,
                pi.pp_number, pi.pp_date, pi.payment_comment,
                pi.buh_acted_at, pi.updated_at,
                -- D-552: дата оплаты — ТОЛЬКО реальные отметки. Раньше брали
                -- COALESCE с updated_at, и старые счета получали дату «оплаты»
                -- из последнего изменения записи (например, миграции) — это ложь
                -- в истории платежей. Если отметки нет — честно показываем NULL.
                COALESCE(pi.buh_acted_at, pi.pp_date) AS paid_at,
                u.name AS paid_by, pi.payment_doc_id, pi.auto_approved,
                pi.payee_requisites, pi.file_name
           FROM payment_invoices pi
           LEFT JOIN users u ON u.id = pi.buh_id
           ${where}
          ORDER BY COALESCE(pi.buh_acted_at, pi.pp_date) DESC NULLS LAST
          LIMIT ${limit}`, params);

      const items = rows.map((r) => ({
        ...r,
        paid_at: r.paid_at || null,
        // Пометка «без ПП» — чтобы история не выглядела неполной.
        no_pp: !r.pp_number && !r.payment_doc_id,
        amount: Number(r.amount) || 0,
      }));
      const total = items.reduce((s, x) => s + x.amount, 0);
      return { items, total: Math.round(total * 100) / 100, count: items.length };
    });

  // BUH pay with optional payment slip
  fastify.post('/:id/pay-bank', { preHandler: [fastify.requireRoles(BUH_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return reply.code(404).send({ error: 'Не найдено' });
    const { rows } = await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    const pay = rows[0];
    /* D-552 (01.12.2026, жалоба бухгалтерии): «не может отметить оплату,
       хотя админ смог».
       ПРИЧИНА: здесь требовался строго `payment_status='pending_payment'`,
       а на проде есть счета с `status='pending_payment'` и
       `payment_status='awaiting_payment'` — ЛЕГАСИ-значение, которого нет
       ни в одной ветке кода (писалось старым импортом). Такие счета видит
       бухгалтерия в очереди, но оплатить не может: 409 «не в очереди».
       Теперь решаем по `status` (он и есть источник истины: dir-approve и
       автосогласование ставят именно его), а `payment_status` выравниваем. */
    /* D-560k (шестой L3-аудит 13.12.2026): `inQueue` считался по
       `payment_status` — и счёт, лежащий У ДИРЕКТОРА после переподачи
       (`status='awaiting_dir'`, `payment_status` остался `pending_payment`),
       проходил проверку и оплачивался без повторного согласования.
       Источник истины — `status`: его ставят dir-approve и автосогласование.
       Легаси `awaiting_payment` принимаем только если статус тоже не
       возвращён/не черновик. */
    /* D-560l (седьмой L3-аудит 13.12.2026): `status` источником истины НЕ
       является для наличных. `issue-cash` меняет только `payment_status`, а
       `status` оставляет `pending_payment` — поэтому счёт с выданными
       наличными оставался в очереди и оплачивался банком ВТОРОЙ раз
       (воспроизведено: 200, `payment_status` `cash_issued` → `paid`, касса не
       восстановлена). То же с `expense_reported` и с готовым `pp_number`.
       Проверка факта денег — отдельно от статуса, до всего остального. */
    if (isInvoicePaused(pay)) {
      return reply.code(409).send({
        error: 'Счёт на паузе инициатора: ' + String(pay.pause_reason).trim(),
        code: 'invoice_paused',
      });
    }
    if (hasPaymentFacts(pay)) {
      const ps = String(pay.payment_status || '').toLowerCase();
      return reply.code(409).send({
        error: ps === 'cash_issued'
          ? 'По счёту уже выданы наличные — оплатить его банком нельзя'
          : ps === 'expense_reported'
            ? 'По счёту уже отчитались о расходах — оплатить его банком нельзя'
            : 'Счёт уже оплачен — повторный платёж невозможен',
        hint: 'Если платёж ошибочный, оформите возврат средств в бухгалтерии.',
        code: 'pay_bank_paid_forbidden',
        payment_status: pay.payment_status || null,
      });
    }
    /* D-560o (десятый L3-аудит 13.12.2026): «не оплачено» ≠ «в очереди оплаты».
       Счёт, возвращённый бухгалтерией на доработку, имеет
       `status='pending_payment'`, а `payment_status='rework'` — и проходил
       очередь: на клоне 12 таких счетов на 558 873,73 ₽ оплачивались банком,
       хотя инициатору сказали «исправьте и подайте заново». Тот же счёт
       висел в «Счетах к оплате», и мобилка рисовала кнопку «Оплатить».
       Очередь — это `payment_status='pending_payment'` (или 'awaiting_payment'),
       а не отсутствие факта денег. */
    const payStatus = String(pay.payment_status || '').toLowerCase();
    const inQueue = String(pay.status || '') === 'pending_payment'
      && (payStatus === 'pending_payment' || payStatus === 'awaiting_payment');
    if (!inQueue) {
      return reply.code(409).send({
        error: pay.status === 'awaiting_dir'
          ? 'Счёт ждёт решения директора — оплатить можно только после согласования'
          : (payStatus === 'rework' || payStatus === 'question')
            ? 'Бухгалтерия вернула счёт на доработку — сначала исправьте и подайте заново'
            : 'Счёт не в очереди оплаты',
        code: payStatus === 'rework' || payStatus === 'question'
          ? 'not_in_payment_queue_rework'
          : 'not_in_payment_queue',
        status: pay.status,
        payment_status: pay.payment_status,
      });
    }
    // Позиции ≠ итог: не оплачиваем. Счёт остаётся pending_payment.
    const itemsGatePay = itemsCheck.checkItemsVsAmount(pay);
    if (!itemsGatePay.ok) {
      await itemsCheck.markItemsMismatch(db, pay);
      return reply.code(409).send({
        error: itemsGatePay.message,
        code: itemsCheck.CODE,
        items_sum: itemsGatePay.items_sum,
        amount: itemsGatePay.amount,
      });
    }
    const comment = (req.body && req.body.comment) || null;
    const documentId = (req.body && req.body.document_id) || null;
    const skipPp = !!(req.body && req.body.skip_pp);
    // V401: № и дата платёжного поручения — бухгалтерия вводит при оплате.
    const ppNumber = (req.body && req.body.pp_number) ? String(req.body.pp_number).slice(0, 40) : null;
    const ppDate = (req.body && req.body.pp_date) ? String(req.body.pp_date).slice(0, 10) : null;
    /* D-565 (02.12.2026): файл самой платёжки. Клиент грузит его в
       `/api/payment-invoices/upload` и присылает путь. Без этого бухгалтерия
       «приложила ПП», а в карточке его не было — история платежа без документа.

       04.12.2026: путь проверяем ПУТЁМ, а не буквами. Раньше стоял регексп
       `[A-Za-z0-9._\/-]+`, и файл с РУССКИМ именем («Платежка_512.png» —
       как их реально называют бухгалтеры) молча отбрасывался: `pp_file_path`
       оставался NULL, и инициатор снова не видел платёжку. Ошибки не было
       ни в логе, ни на экране — ровно тот класс, что ищем.

       Теперь: путь обязан лежать ВНУТРИ `uploads/payment-invoices/` (после
       resolve, чтобы `..` не вывел наружу) и существовать на диске. */
    const ppFilePath = (() => {
      const v = req.body && req.body.pp_file_path;
      if (!v) return null;
      const raw = String(v).slice(0, 500).replace(/\\/g, '/').trim();
      const norm = raw.startsWith('/') ? raw : '/' + raw;
      const { uploadFsPath } = require('../utils/upload-url');
      const uploadsRoot = path.resolve(process.cwd(), 'uploads', 'payment-invoices');
      const full = uploadFsPath(norm);
      if (!full) return null;
      const resolved = path.resolve(full);
      // containment: файл только из каталога платёжек, не «../» и не чужой каталог.
      if (!resolved.startsWith(uploadsRoot + path.sep)) return null;
      if (!fs.existsSync(resolved)) return null;
      return normalizeUploadUrl(norm);
    })();
    const ppFileName = (req.body && req.body.pp_file_name) ? String(req.body.pp_file_name).slice(0, 200) : null;
    if (!documentId && !skipPp && !(req.body && req.body.allow_no_pp)) {
      // soft: still allow if comment explains; UI should send skip_pp
    }
    // V401: снимок реквизитов получателя на момент оплаты (для истории/повторов).
    let payeeRequisites = null;
    try {
      const d = await db.query(
        `SELECT COALESCE(pi.supplier_name, d.counterparty_name) AS name,
                COALESCE(s.inn, d.counterparty_inn) AS inn, s.kpp, s.bik, s.bank_name, s.rs, s.ks
           FROM payment_invoices pi
           LEFT JOIN doc_registry d ON d.id = pi.doc_registry_id
           LEFT JOIN suppliers s ON s.id = pi.supplier_id
          WHERE pi.id = $1`, [id]);
      if (d.rows[0]) payeeRequisites = d.rows[0];
    } catch (_) { /* реквизиты не критичны для оплаты */ }
    /* ═══════════════════════════════════════════════════════════════════════
       D-577 (16.12.2026, заказчик): счёт, который платят ЧАСТЯМИ.

       Бухгалтерия присылает `part_no` (номер этапа из payment_schedule).
       Тогда закрывать счёт в 'paid' НЕЛЬЗЯ: у него остаётся остаток, и
       вторая часть оплачивается отдельным платежом с другим ПП.

       Что делаем:
         • пишем платёж в журнал payment_invoice_payments (этап + ПП + файл);
         • переводим заявку в 'pending_payment' (остаётся в очереди!) вместо 'paid';
         • `payment_status='pending_payment'` — иначе очередь оплаты её скроет;
         • остаток и doc_registry.pay_status='partial' пересчитает триггер V568.

       Если `part_no` не пришёл, но у счёта ЕСТЬ график частей — берём
       ближайшую неоплаченную часть. Молча закрыть весь счёт в таком случае
       нельзя: бухгалтерия заплатила бы 50 %, а система сочла 100 %.
       ═══════════════════════════════════════════════════════════════════════ */
    const partsSvc = require('../services/payment-parts');
    const existingPays = await partsSvc.listPartPayments(db, id);
    const plan = partsSvc.paymentPlan(pay, existingPays);
    const hasSchedule = plan.has_schedule || (String(pay.payment_kind || '') === 'partial' && plan.parts.length > 0);

    let partNo = null;
    if (req.body && req.body.part_no !== undefined && req.body.part_no !== null && req.body.part_no !== '') {
      partNo = parseInt(req.body.part_no, 10);
      if (!Number.isFinite(partNo)) {
        return reply.code(400).send({ error: 'Неверный номер части счёта', code: 'part_no_invalid' });
      }
    } else if (hasSchedule && plan.next_part) {
      // График есть, номер не пришёл — платим ближайшую неоплаченную часть.
      partNo = plan.next_part.no;
    }

    /* Счёт с графиком, но все части уже оплачены — второй раз платить нечего.
       Раньше сюда попадали свободно и получали `paid` повторно. */
    if (hasSchedule && partNo == null) {
      return reply.code(409).send({
        error: 'Все части счёта уже оплачены — платить нечего',
        code: 'all_parts_paid',
        paid: plan.paid,
        remain: plan.remain,
      });
    }

    let partAmount = null;
    if (partNo != null) {
      const stage = plan.parts.find((p) => p.no === partNo);
      if (!stage) {
        return reply.code(400).send({
          error: `В графике счёта нет части № ${partNo + 1}`,
          code: 'part_not_found',
        });
      }
      if (stage.is_paid) {
        return reply.code(409).send({
          error: `Часть № ${partNo + 1} уже оплачена` + (stage.payment && stage.payment.pp_number
            ? ` (ПП № ${stage.payment.pp_number})` : ''),
          hint: 'Вторая часть — отдельный платёж. Если это ошибка, оформите возврат в бухгалтерии.',
          code: 'part_already_paid',
          part_no: partNo,
        });
      }
      // V576 follow-up: недоплаченную часть можно ДОПЛАТИТЬ. База — остаток
      // по части (сумма части минус уже внесённое), а не вся сумма этапа.
      const remainPartKop = Math.max(Math.round(stage.amount * 100) - Math.round((Number(stage.paid) || 0) * 100), 0);
      const stageRemain = remainPartKop / 100;
      const want = req.body && req.body.amount != null ? Number(req.body.amount) : stageRemain;
      if (!(want > 0)) {
        return reply.code(400).send({ error: 'У части не указана сумма', code: 'part_amount_invalid' });
      }
      if (want > stageRemain + 0.01) {
        return reply.code(400).send({
          error: `Сумма платежа (${want}) больше остатка части № ${partNo + 1} (${stageRemain})`,
          code: 'part_amount_exceeds',
        });
      }
      partAmount = Math.round(want * 100) / 100;

      /* Записываем платёж ДО закрытия заявки: если журнал не запишется,
         деньги уже ушли бы, а след потерялся (класс D-560l). */
      const rec = await partsSvc.recordPartPayment(db, {
        pay, partNo, amount: partAmount,
        ppNumber, ppDate, ppFilePath, ppFileName,
        paymentDocId: documentId, comment,
        actorId: req.user.id, method: 'bank_transfer',
      });
      if (!rec.ok) {
        const statusFor = rec.reason === 'part_already_paid' ? 409
          : (rec.reason === 'part_amount_exceeds' || rec.reason === 'amount_invalid' || rec.reason === 'part_not_found') ? 400
            : 500;
        return reply.code(statusFor).send({
          error: rec.reason === 'part_already_paid'
            ? `Часть № ${partNo + 1} уже оплачена — второй платёж по ней запрещён`
            : rec.reason === 'part_amount_exceeds'
              ? 'Сумма платежа больше остатка части счёта'
              : rec.reason === 'amount_invalid'
                ? 'Сумма платежа должна быть больше нуля'
                : 'Не удалось записать платёж по части счёта',
          code: rec.reason,
          detail: rec.error || null,
        });
      }

      /* Остаток после этого платежа. Если он ещё есть — счёт остаётся
         в очереди оплаты (pending_payment), а не закрывается. */
      const after = partsSvc.paymentPlan(
        { ...pay, payment_schedule: (await db.query(
          `SELECT payment_schedule FROM payment_invoices WHERE id=$1`, [id])).rows[0].payment_schedule },
        await partsSvc.listPartPayments(db, id));
      const fullyPaid = after.remain <= 0.01;

      if (!fullyPaid) {
        /* V576 (верификатор 18.12.2026): при частичной оплате НЕ пишем
           `payment_doc_id` в payment_invoices — он уже сохранён в журнале
           payment_invoice_payments.payment_doc_id. Иначе следующий pay-bank
           (вторая часть) обрывался на hasPaymentFacts → 409 pay_bank_paid_forbidden. */
        await db.query(
          `UPDATE payment_invoices SET
             status='pending_payment', payment_status='pending_payment',
             payment_method='bank_transfer',
             payment_comment=CASE
               WHEN COALESCE($1,'') = '' THEN payment_comment
               WHEN COALESCE(payment_comment,'') = '' THEN $1
               ELSE payment_comment || E'\n' || $1
             END,
             buh_id=$2, buh_acted_at=NOW(),
             updated_at=NOW()
           WHERE id=$3`,
          [`Оплачена часть ${partNo + 1} из ${after.total_parts} — ${partAmount} ₽`
            + (ppNumber ? `, ПП № ${ppNumber}` : '')
            + `. Остаток ${after.remain} ₽.` + (comment ? ' ' + comment : ''),
          req.user.id, id]);

        createNotification(db, {
          user_id: pay.created_by,
          title: `Счёт #${id}: оплачена часть ${partNo + 1} из ${after.total_parts}`,
          message: `Ушло ${partAmount} ₽, остаток ${after.remain} ₽`,
          type: 'payment',
          link: `#/payment-invoices?id=${id}`,
        }).catch(() => {});

        return {
          success: true,
          status: 'pending_payment',
          partial: true,
          part_no: partNo,
          part_amount: partAmount,
          paid: after.paid,
          remain: after.remain,
          next_part: after.next_part ? after.next_part.no : null,
        };
      }
      /* Остатка нет — падаем в обычное закрытие счёта ниже: триггер уже
         поставил реестру 'paid', а послеPaid создаст расход и карточку. */
    }

      /* V576 (верификатор 18.12.2026): частичный платёж — не факт закрытия счёта.
         На старых прогонах partial-ветка писала payment_doc_id/pp_* в саму
         заявку, и финальное закрытие падало на барьерах UPDATE. При финальном
         платеже части эти поля уже в журнале payment_invoice_payments, поэтому
         снимаем барьер по ним в этом UPDATE (покупатель — график частей). */
      const partialClose = hasSchedule && partNo != null;
      const upd = await db.query(
        `UPDATE payment_invoices SET
           status='paid', payment_method='bank_transfer', payment_status='paid',
           /* D-560l (седьмой L3-аудит 13.12.2026): payment_comment и
              payment_doc_id писались напрямую и затирали след прошлой операции:
              оплата без нового файла отвязывала ПП-документ (180 -> NULL),
              а пустой комментарий стирал причину. Пишем только то, что пришло.
              D-560m (восьмой аудит): непустой комментарий ЗАМЕНЯЛ причину
              возврата бухгалтерии. Теперь текст дописывается новой строкой. */
           payment_comment=CASE
             WHEN COALESCE($1,'') = '' THEN payment_comment
             WHEN COALESCE(payment_comment,'') = '' THEN $1
             ELSE payment_comment || E'\n' || $1
           END,
           payment_doc_id=COALESCE($2, payment_doc_id), buh_id=$3, buh_acted_at=NOW(),
           pp_number=COALESCE($5, pp_number), pp_date=COALESCE($6::date, pp_date),
           pp_file_path=COALESCE($8, pp_file_path), pp_file_name=COALESCE($9, pp_file_name),
           payee_requisites=COALESCE($7::jsonb, payee_requisites), updated_at=NOW()
         WHERE id=$4
           AND status NOT IN ('draft','rejected','rework','archived','expired','awaiting_dir')
           AND payment_status IN ('pending_payment','awaiting_payment')
           AND COALESCE(payment_status,'') NOT IN
               ('paid','cash_issued','cash_received','expense_reported')
           ${partialClose
    ? `/* финальный платёж части: факт денег/ПП — в журнале payment_invoice_payments */
              AND EXISTS (
                SELECT 1 FROM payment_invoice_payments p
                 WHERE p.payment_invoice_id = payment_invoices.id
              )`
    : `AND pp_number IS NULL AND pp_date IS NULL AND pp_file_path IS NULL
              AND payment_doc_id IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM payment_invoice_payments p
                 WHERE p.payment_invoice_id = payment_invoices.id
              )`}
           AND COALESCE(pause_reason,'') = ''`,
        [comment, documentId, req.user.id, id, ppNumber, ppDate, payeeRequisites ? JSON.stringify(payeeRequisites) : null, ppFilePath, ppFileName]
      );
    // S5: побочные эффекты (расход, карточка Doc Hub, уведомления) — ТОЛЬКО при
    // реальном переходе. Иначе 8 параллельных запросов плодят дубли.
    /* D-560k: раньше здесь отвечали `{success:true, already:true}` на ЛЮБОЙ
       промах UPDATE — то есть на отказ «счёт уже оплачен» и на отказ «счёт
       не в очереди» клиент получал зелёный ответ, и бухгалтерия считала,
       что оплатила. Теперь отказ честный: 409 с причиной. */
    if (!upd.rowCount) {
      const now = (await db.query(
        `SELECT status, payment_status, pp_number, pp_date, pp_file_path, payment_doc_id
           FROM payment_invoices WHERE id=$1`, [id])).rows[0];
      const alreadyPaid = now && (String(now.status) === 'paid'
        || ['paid', 'cash_issued', 'cash_received', 'expense_reported']
          .includes(String(now.payment_status || ''))
        || hasPaymentFacts(now));
      if (alreadyPaid) {
        /* D-560m (восьмой L3-аудит 13.12.2026): здесь стоял безусловный
           `{success:true, already:true, status:'paid'}`. На клоне бухгалтер
           получал зелёный ответ, хотя банковский платёж НЕ прошёл:
           - гонка «касса успела первой» → в БД `cash_issued`, а банк отвечал
             «успех, уже оплачено» (16 из 84 раундов в аудите);
           - параллельный второй платёж с другим № ПП → 200 «оплачено»,
             а платёжка второго не сохранялась.
           Идемпотентность законна ТОЛЬКО когда счёт действительно оплачен
           БАНКОМ и повторяет тот же платёж (номер ПП совпал или не передан).
           Всё остальное — честный 409 с причиной. */
        const paidByBank = String(now.status) === 'paid'
          && String(now.payment_status || '') === 'paid';
        const samePp = !ppNumber
          || (now.pp_number && String(now.pp_number).trim() === String(ppNumber).trim());
        if (paidByBank && samePp) {
          return { success: true, already: true, status: 'paid', pp_number: now.pp_number || null };
        }
        if (!paidByBank) {
          /* Деньги уже двигались, но НЕ банком (наличные, отчёт о расходе)
             или след есть при незакрытом статусе — второй платёж запрещён. */
          return reply.code(409).send({
            error: 'По счёту уже двигались деньги — банковский платёж невозможен',
            hint: now.payment_status === 'cash_issued'
              ? 'Наличные уже выданы из кассы. Проведите сторнирование в бухгалтерии.'
              : 'Проведите сторнирование платежа в бухгалтерии.',
            code: 'pay_bank_paid_forbidden',
            status: now.status,
            payment_status: now.payment_status || null,
            pp_number: now.pp_number || null,
          });
        }
        return reply.code(409).send({
          error: 'Счёт уже оплачен другим платёжным поручением',
          hint: `Проведён ПП № ${now.pp_number}. Если это новый платёж — оформите корректировку в бухгалтерии.`,
          code: 'pay_bank_paid_forbidden',
          status: now.status,
          payment_status: now.payment_status || null,
          pp_number: now.pp_number || null,
        });
      }
      return reply.code(409).send({
        error: now && now.status === 'awaiting_dir'
          ? 'Счёт ждёт решения директора — оплатить можно только после согласования'
          : 'Счёт не в очереди оплаты',
        code: 'not_in_payment_queue',
        status: now ? now.status : null,
      });
    }
    // 04.12.2026: бухгалтер сам открыл карточку и отметил оплату — значит,
    // вопрос инициатора он видел. Снимаем «непрочитанное», чтобы баннер не
    // висел вечно (иначе через неделю на всех оплаченных счетах мигают
    // старые вопросы).
    await db.query(
      `UPDATE payment_invoices
          SET initiator_buh_note_read_at = COALESCE(initiator_buh_note_read_at, NOW())
        WHERE id=$1 AND initiator_buh_note IS NOT NULL`, [id]).catch(() => {});
    await afterPaid(db, pay);
    if (pay.created_by && pay.created_by !== req.user.id) {
      createNotification(db, {
        user_id: pay.created_by,
        title: `Счёт #${id} оплачен`,
        // Платёжка — главное, что нужно инициатору: он видел «Оплачен» и не мог
        // проверить документ. В уведомлении сразу называем ПП.
        message: [comment, ppNumber ? `ПП №${ppNumber}` : (ppFilePath ? 'платёжка приложена' : '')]
          .filter(Boolean).join(' · ') || 'Оплата через ПП',
        type: 'payment',
        link: pay.procurement_id ? `#/procurement?id=${pay.procurement_id}` : `#/payment-invoices?id=${id}`
      }).catch(() => {});
    }
    return { success: true, status: 'paid' };
  });

  /* ─── 04.12.2026: канал «инициатор → бухгалтерия» ──────────────────────────
   *
   * Заказчик: «нужно чтобы инициатор мог написать комментарий бухгалтеру как
   * директору… бухгалтер когда откроет карточку увидит баннер комментарий».
   *
   * Раньше был только `initiator_note` — записка ДИРЕКТОРУ до согласования.
   * После согласования инициатору писать было некуда: уточнить реквизиты,
   * попросить оплатить раньше, предупредить о счёте-замене.
   *
   * Права: пишет только инициатор счёта (создатель) или ADMIN. Читает —
   * инициатор (свой текст + ответ), бухгалтерия, директора.
   */
  fastify.post('/:id/buh-note', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const b = req.body || {};
    const text = String(b.text == null ? (b.note || '') : b.text).trim().slice(0, 2000);

    const { rows } = await db.query(
      `SELECT id, created_by, status, payment_status FROM payment_invoices WHERE id=$1`, [id]);
    const pay = rows[0];
    if (!pay) return reply.code(404).send({ error: 'Счёт не найден' });

    const role = String(req.user.role || '');
    const isOwner = Number(pay.created_by) === Number(req.user.id);
    const isAdmin = role === 'ADMIN';
    if (!isOwner && !isAdmin) {
      return reply.code(403).send({ error: 'Написать бухгалтерии может только инициатор счёта' });
    }
    // Чистка: пустой текст = снять записку. Это осознанное действие, а не ошибка.
    if (!text) {
      await db.query(
        `UPDATE payment_invoices
            SET initiator_buh_note=NULL, initiator_buh_note_at=NULL, initiator_buh_note_by=NULL,
                initiator_buh_note_read_at=NULL, updated_at=NOW()
          WHERE id=$1`, [id]);
      return { ok: true, cleared: true };
    }

    await db.query(
      `UPDATE payment_invoices
          SET initiator_buh_note=$2,
              initiator_buh_note_at=NOW(),
              initiator_buh_note_by=$3,
              -- Новый текст = новое непрочитанное, даже если предыдущее читали.
              initiator_buh_note_read_at=NULL,
              updated_at=NOW()
        WHERE id=$1`, [id, text, req.user.id]);

    // Пуш бухгалтерии: без него записка ждала бы, пока кто-то откроет карточку.
    try {
      const buh = await db.query(
        `SELECT id FROM users WHERE is_active = true AND role = 'BUH' LIMIT 20`);
      const who = (pay && pay.id) ? `Счёт #${id}` : 'Счёт';
      const supplier = String(b.supplier_name || '').slice(0, 60);
      for (const u of buh.rows) {
        await createNotification(db, {
          user_id: u.id,
          title: 'Инициатор написал бухгалтерии',
          message: `${who}${supplier ? ' · ' + supplier : ''}: ${text.slice(0, 150)}`,
          type: 'payment_buh_note',
          // Сразу в карточку этого счёта, а не в общий список (как D-570).
          link: `#/approval-payment?id=${id}`,
        });
      }
    } catch (e) {
      fastify.log.warn('[buh-note] пуш не отправлен: ' + (e && e.message));
    }

    return { ok: true, note: text, at: new Date().toISOString() };
  });

  /** Прочитано бухгалтерией — снимает баннер «новое сообщение». */
  fastify.post('/:id/buh-note/read', { preHandler: [fastify.requireRoles(BUH_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    await db.query(
      `UPDATE payment_invoices
          SET initiator_buh_note_read_at = COALESCE(initiator_buh_note_read_at, NOW())
        WHERE id=$1`, [id]);
    return { ok: true };
  });

  /**
   * Ответ бухгалтерии на вопрос инициатора. Иначе инициатор видел свой вопрос
   * без ответа и шёл выяснять в мессенджер — то есть канал работал в одну сторону.
   */
  fastify.post('/:id/buh-note/reply', { preHandler: [fastify.requireRoles([...BUH_ROLES, ...DIR_ROLES])] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const text = String((req.body && (req.body.text || req.body.reply)) || '').trim().slice(0, 2000);
    const { rows } = await db.query(
      `SELECT id, created_by, initiator_buh_note FROM payment_invoices WHERE id=$1`, [id]);
    const pay = rows[0];
    if (!pay) return reply.code(404).send({ error: 'Счёт не найден' });

    await db.query(
      `UPDATE payment_invoices
          SET initiator_buh_note_reply=NULLIF($2,''),
              initiator_buh_note_read_at=COALESCE(initiator_buh_note_read_at, NOW()),
              updated_at=NOW()
        WHERE id=$1`, [id, text]);

    // Ответ адресован инициатору — он должен узнать о нём сразу.
    if (text && pay.created_by && Number(pay.created_by) !== Number(req.user.id)) {
      try {
        await createNotification(db, {
          user_id: pay.created_by,
          title: 'Бухгалтерия ответила по счёту',
          message: `Счёт #${id}: ${text.slice(0, 150)}`,
          type: 'payment_buh_note_reply',
          link: `#/payment-invoices?id=${id}`,
        });
      } catch (e) {
        fastify.log.warn('[buh-note] ответ: пуш не отправлен: ' + (e && e.message));
      }
    }
    return { ok: true, reply: text || null };
  });

  fastify.decorate('createPaymentInvoiceFromWave', async (opts) => {
    const pay = await createFromProcurementWave(db, opts);
    await db.query(
      `UPDATE procurement_invoice_imports SET approval_status='awaiting_dir', sent_to_dir_at=NOW() WHERE id=$1`,
      [opts.importId]
    );
    const mail = await paymentMail.sendDirectorMail(db, pay.id);
    const dirs = await db.query("SELECT id FROM users WHERE role IN('DIRECTOR_GEN','DIRECTOR_COMM','DIRECTOR_DEV') AND is_active=true");
    for (const d of dirs.rows) {
      createNotification(db, {
        user_id: d.id,
        title: `Счёт #${pay.id} к согласованию`,
        message: `${pay.amount} ₽ · заявка #${opts.procurementId}`,
        type: 'payment',
        link: `#/payment-invoices?id=${pay.id}`
      });
    }
    return { payment: decoratePayment(pay), mail };
  });

  routes.createFromProcurementWave = createFromProcurementWave;
  routes.afterPaid = afterPaid;
}

routes.createFromProcurementWave = createFromProcurementWave;
routes.afterPaid = afterPaid;
routes.sendDirectorMail = (db, id) => paymentMail.sendDirectorMail(db, id);
routes.normalizeUploadUrl = normalizeUploadUrl;

module.exports = routes;
