'use strict';

/**
 * Doc Hub API — doc_registry (+ audit). Не путать с payment_invoices.
 */

const path = require('path');
const fs = require('fs');
const fsp = require('fs').promises;
const { randomUUID } = require('crypto');
const { enrichCatalogFromLines } = require('../services/catalog-from-invoice');
const excelSvc = require('../services/doc-registry-excel');
const ExcelJS = require('exceljs');
const { visibilitySql, assertDocVisible, canUseScopeAll } = require('../lib/doc-visibility');
const traffic = require('../lib/doc-traffic');
const { isTrafficLightEnabled } = require('../lib/feature-flags');
const reconSvc = require('../services/doc-reconciliation');
const { ensureSupplier } = require('../services/supplier-resolve');
const { validCounterpartyInn, digitsInn } = require('../services/counterparty-inn');

let normalizeUploadUrl = (p) => p;
try { ({ normalizeUploadUrl } = require('../utils/upload-url')); } catch (_) { /* optional */ }

const ALLOWED = [
  'ADMIN', 'BUH', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'DIRECTOR',
  'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'PROC', 'WAREHOUSE', 'OFFICE_MANAGER'
];
const WH_ROLES = new Set(['WAREHOUSE', 'ADMIN', 'BUH']);
const WH_CHAIN = ['none', 'await', 'received', 'to_office', 'buh_ok'];
const JSON_COLS = new Set(['attachments', 'parsed_json', 'closing_json', 'onec_payload', 'payment_schedule']);
const WRITE_COLS = [
  'dir', 'package_type', 'ops_status', 'invoice_number', 'invoice_date',
  'counterparty_name', 'counterparty_inn', 'counterparty_email', 'counterparty_phone',
  'supplier_id', 'customer_id', 'work_id', 'contract_id', 'contract_mode', 'contract_label',
  'contract_date', 'contract_has_scan', 'contract_has_original',
  'amount_gross', 'amount_net', 'vat_amount', 'vat_rate', 'has_vat',
  'payment_due_at', 'sf_due_at', 'delivery_due_at', 'delivery_note', 'pay_status',
  'closing_json', 'receive_channel', 'reconciliation_note', 'vitya_state', 'spend_kind',
  'purpose_customer', 'purpose_asgard', 'purpose_consumables', 'comment_text',
  'wh_status', 'procurement_id', 'payment_invoice_id', 'office_expense_id',
  'work_expense_id', 'billing_invoice_id', 'billing_act_id',
  'attachments', 'original_path_url', 'parsed_json',
  'is_incomplete', 'incomplete_reasons', 'onec_id', 'onec_synced_at', 'onec_payload',
  'edo_status', 'edo_external_id', 'doc_owner_id', 'pm_id',
  // V394: условия оплаты/СФ/акты (correction_* — только через action, не здесь).
  'payment_kind', 'payment_schedule', 'sf_basis', 'service_done_at', 'no_payment_terms',
  'sf_requested_at', 'sf_received_at', 'recon_requested_at', 'recon_received_at', 'recon_due_at',
  'currency', 'amount_currency',
  // D-306: свободная подпись «чьими руками внесено» внутри общего аккаунта.
  'doc_owner_note',
  // V473: способ оплаты и ОБС-счёт. Нужны, чтобы тест и человек могли завести
  // счёт сразу как ОБС (без переключения контура бухгалтерией).
  'payment_source', 'obs_account_id', 'subcontract_id',
  // V483: за чей счёт доставка. Правка из карточки реестра — PUT /:id.
  'delivery_payer', 'delivery_payer_note',
  // V534: отдел для офисных расходов (вместо объекта работ).
  'dept_code',
  // V535: просьба инициатора «оплатить через ОБС» — директор подтверждает/снимает.
  'initiator_obs_wanted',
  // V498: поля заявки. Редактируются из карточки заявки.
  'request_kind', 'request_route', 'request_terms', 'request_period',
  'request_linked_doc_id'
];

// D-306c: автор подписи НЕ принимается из тела запроса — только из сессии.
// Иначе клиент мог бы подписаться чужим именем и увидеть чужие подсказки.
const OWNER_NOTE_AUTHOR_COL = 'doc_owner_note_by';

const JOIN_SQL = `SELECT d.*,
  COALESCE(w.work_title, w.object_name) AS work_title,
  w.work_number AS work_number,
  uo.name AS doc_owner_name, up.name AS pm_name,
  -- D-362 (заказчик 23.10.2026): «реестр не видит, что счёт уже в оплате или у
  -- директора». Реестр отдавал только payment_invoice_id — по нему нельзя было
  -- отличить «заявки нет» от «ждёт директора» от «ждёт оплаты». Теперь статус
  -- заявки едет вместе со строкой: список и карточка показывают этап, а кнопка
  -- «В очередь оплаты» не даёт создать вторую заявку.
  pi.status AS payment_invoice_status,
  pi.payment_status AS payment_invoice_pay_status,
  pi.amount AS payment_invoice_amount,
  pi.due_date AS payment_invoice_due,
  /* D-576 (16.12.2026, заказчик): дедлайн согласования и метка «Срочный»
     живут в заявке; реестр показывает их через JOIN, как срок оплаты. */
  pi.approval_deadline AS approval_deadline,
  pi.is_urgent AS is_urgent,
  /* V573: пауза инициатора в реестре документов. */
  pi.pause_reason AS payment_pause_reason,
  pi.paused_at AS payment_paused_at,
  pi.created_by AS payment_invoice_created_by,
  (pi.file_path IS NOT NULL AND length(trim(pi.file_path)) > 0) AS payment_invoice_has_file,
  -- 04.12.2026 (заказчик): «инициатор должен видеть платёжку в карточке счёта
  -- в реестре документов». Платёжка живёт в заявке (payment_invoices.pp_file_*,
  -- V540) — дублировать её в doc_registry НЕЛЬЗЯ: две копии разъедутся
  -- (класс D-378). Отдаём через JOIN по payment_invoice_id, единственный
  -- источник истины остаётся в заявке.
  pi.pp_file_path AS pp_file_path,
  pi.pp_file_name AS pp_file_name,
  pi.pp_number AS pp_number,
  pi.pp_date AS pp_date,
  pi.buh_acted_at AS paid_at,
  pi.payment_comment AS payment_comment,
  buh.name AS paid_by_name,
  -- Записка инициатора бухгалтерии: бухгалтер открывает карточку из реестра —
  -- баннер должен быть и здесь, а не только в очереди оплаты.
  pi.initiator_buh_note AS initiator_buh_note,
  pi.initiator_buh_note_at AS initiator_buh_note_at,
  pi.initiator_buh_note_read_at AS initiator_buh_note_read_at,
  pi.initiator_buh_note_reply AS initiator_buh_note_reply,
  nbu.name AS initiator_buh_note_by_name,
  -- 01.12.2026: записка директора бухгалтерии (пишется при dir-approve).
  -- Отдаём в строке реестра, чтобы бухгалтер видел баннер под счётом,
  -- а не узнавал о просьбе из звонка.
  pi.dir_note AS dir_note,
  pi.dir_payment_source AS dir_payment_source,
  -- D-549: счёт прошёл бухгалтерии без директора / превысил лимит.
  pi.auto_approved AS auto_approved,
  pi.auto_approve_reason AS auto_approve_reason,
  pi.auto_approve_rule AS auto_approve_rule,
  pi.limit_exceeded_rule AS limit_exceeded_rule,
  -- V473: что именно показать в плашке ОБС. Название ОБС-счёта («ОБС «АГПЗ»»)
  -- и номер исходящего спрашивают в банке и в переписке; раньше их надо было
  -- открывать в карточке по одному.
  oa.name AS obs_account_name,
  ol.invoice_number AS obs_letter_number,
  -- V483: за чей счёт доставка. Поле живёт в двух местах: в строке реестра
  -- (ручной выбор бухгалтерии) и в заявке на оплату (распознавание ИИ + мастер).
  -- Отдаём ОБА, а плашка читает COALESCE(d, pi): один источник истины выбирается
  -- на месте, обратной записи нет — иначе две копии разъехались бы.
  pi.delivery_payer AS invoice_delivery_payer,
  pi.delivery_payer_note AS invoice_delivery_payer_note,
  -- V499: канон контрагента и историю написаний отдаём вместе со строкой.
  -- Заказчик 17.11.2026: «не должно быть разного написания и разных карточек
  -- с одним ИНН». В реестре имя остаётся как в счёте (это факт документа), но
  -- рядом едет «правильное» имя из справочника — по нему группируются запросы
  -- закрывающих и по нему подписываются письма.
  sup.canonical_name AS supplier_canonical_name,
  sup.name_aliases AS supplier_name_aliases,
  COALESCE(sup.email, d.counterparty_email) AS contact_email,
  COALESCE(sup.phone, d.counterparty_phone) AS contact_phone
 FROM doc_registry d
 LEFT JOIN works w ON w.id = d.work_id
 LEFT JOIN users uo ON uo.id = d.doc_owner_id
 LEFT JOIN users up ON up.id = d.pm_id
 LEFT JOIN obs_accounts oa ON oa.id = d.obs_account_id
 LEFT JOIN doc_registry ol ON ol.id = d.obs_letter_doc_id AND ol.deleted_at IS NULL
 LEFT JOIN payment_invoices pi ON pi.id = d.payment_invoice_id AND COALESCE(pi.status,'') <> 'rejected'
 LEFT JOIN users buh ON buh.id = pi.buh_id
 LEFT JOIN users nbu ON nbu.id = pi.initiator_buh_note_by
 LEFT JOIN suppliers sup ON sup.id = d.supplier_id AND sup.deleted_at IS NULL`;

function num(v) { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; }
function today() { return new Date().toISOString().slice(0, 10); }

/** При валидном ИНН — ensureSupplier + зеркало customers + supplier_id на строке. */
async function linkCounterpartySupplier(db, docRow, userId) {
  if (!docRow || !docRow.id) return docRow;
  const inn = digitsInn(docRow.counterparty_inn);
  const name = String(docRow.counterparty_name || '').trim();
  if (!validCounterpartyInn(inn) || !name) return docRow;
  if (docRow.supplier_id) return docRow;
  try {
    const r = await ensureSupplier(db, {
      inn,
      counterparty_name: name,
      kpp: null
    }, { createdBy: userId });
    if (r && r.id) {
      await db.query(
        `UPDATE doc_registry SET supplier_id=$2, counterparty_inn=$3, updated_at=NOW() WHERE id=$1`,
        [docRow.id, r.id, inn]
      );
      docRow.supplier_id = r.id;
      docRow.counterparty_inn = inn;
    }
  } catch (_) { /* non-fatal */ }
  return docRow;
}

// V394 (план, S6): контроль «есть срок оплаты ИЛИ галочка оплачено» включается
// настройкой и применяется ТОЛЬКО к строкам, созданным не раньше указанной даты —
// иначе весь исторический архив разом станет «неполным» (синим).
const NO_PAYMENT_TERMS_ENABLED = process.env.DOC_NO_PAYMENT_TERMS === '1';
const NO_PAYMENT_TERMS_SINCE = process.env.DOC_NO_PAYMENT_TERMS_SINCE
  ? new Date(process.env.DOC_NO_PAYMENT_TERMS_SINCE)
  : new Date('2026-10-20T00:00:00Z');

/** Человекочитаемое имя строки реестра для уведомлений. */
function docLabel(row) {
  if (!row) return 'документ';
  const n = row.invoice_number ? `Счёт ${row.invoice_number}` : `Документ #${row.id}`;
  return row.counterparty_name ? `${n} · ${row.counterparty_name}` : n;
}

/**
 * Уведомить владельца/РП строки (doc_owner_id или pm_id) — не автора действия.
 * Тихая ошибка: уведомление не должно ломать основное действие.
 */
async function notifyDocOwner(db, row, title, message) {
  try {
    const target = row.doc_owner_id || row.pm_id;
    if (!target) return;
    const { createNotification } = require('../services/notify');
    await createNotification(db, {
      user_id: target, title, message: message || '', type: 'doc_registry',
      link: `#/doc-hub?doc_id=${row.id}`
    });
  } catch (e) { /* уведомление не критично */ }
}

function normalizeVatRate(raw, hasVat) {
  if (!hasVat) return 0;
  if (raw == null || raw === '') return 0.22;
  let rate = num(raw);
  if (rate > 1) rate = rate / 100;
  if (rate < 0) rate = 0;
  const allowed = [0, 0.05, 0.1, 0.2, 0.22];
  const hit = allowed.find((a) => Math.abs(a - rate) < 0.0001);
  return hit != null ? hit : 0.22;
}

function computeAmounts(b = {}) {
  const hasVat = !(b.has_vat === false || b.has_vat === 'false' || b.has_vat === 0 || b.has_vat === '0');
  const rate = normalizeVatRate(b.vat_rate, hasVat);
  const gross = num(b.amount_gross);
  if (!hasVat) {
    return { amount_gross: gross, amount_net: gross, vat_amount: 0, vat_rate: 0, has_vat: false };
  }
  if (b.amount_net != null && b.amount_net !== '' && Number.isFinite(parseFloat(b.amount_net))) {
    const net = num(b.amount_net);
    const vat = (b.vat_amount != null && b.vat_amount !== '')
      ? num(b.vat_amount)
      : Math.max(0, +(gross - net).toFixed(2));
    return { amount_gross: gross, amount_net: net, vat_amount: vat, vat_rate: rate, has_vat: true };
  }
  if (rate === 0) {
    return { amount_gross: gross, amount_net: gross, vat_amount: 0, vat_rate: 0, has_vat: true };
  }
  const net = +(gross / (1 + rate)).toFixed(2);
  return { amount_gross: gross, amount_net: net, vat_amount: +(gross - net).toFixed(2), vat_rate: rate, has_vat: true };
}

function calcIncomplete(row) {
  const r = [];
  if (!(row.invoice_number || '').toString().trim()) r.push('no_invoice_number');
  // D-350 (23.10.2026): сумма 0 — это НЕ «полная карточка».
  // На проде документ #1608 («Учебный комбинат Магистр») имел amount_gross=0,
  // is_incomplete=false и пустые причины: ИИ не нашёл сумму, а валидация
  // промолчала. Такой счёт нельзя ни оплатить, ни сверить — он обязан быть
  // помечен, иначе молча уйдёт в работу.
  if (!(Number(row.amount_gross) > 0)) r.push('no_amount');
  // 30.11.2026: «НДС потерян» — сумма = нетто + 0 при непустом НДС и ставке.
  // Реальный #2175 (Ситилинк, 113 980): нетто 93 426,23, vat_amount 0, ставка
  // 22 % — расхождение 20 553,77 ₽. Сумма вычета считается по vat_amount,
  // поэтому ноль здесь — потеря в отчётности, а не косметика. Всего на проде
  // 8 таких счетов, и у 6 метки не было вовсе: строка выглядела заполненной.
  if (row.has_vat === true && Number(row.amount_gross) > 0
      && Number(row.amount_net) > 0 && !(Number(row.vat_amount) > 0)
      && Number(row.amount_gross) - Number(row.amount_net) >= 0.02) {
    r.push('vat_lost');
  }
  if (!row.invoice_date) r.push('no_invoice_date');
  if (!(row.counterparty_name || '').toString().trim()) r.push('no_counterparty');
  const mode = row.contract_mode || 'none';
  // once/general/none не дают no_contract; только linked без contract_id
  if (mode === 'linked' && !row.contract_id) r.push('no_contract');
  // no_payment_due убран (D-238): срок оплаты в Excel почти не заполнен,
  // из-за этого 100% реестра горело «неполным».
  // V394 (план, S6): новая причина no_payment_terms — но ТОЛЬКО для строк,
  // созданных после включения контроля (иначе массовое посинение архива).
  if (NO_PAYMENT_TERMS_ENABLED && !row.no_payment_terms && !row.payment_due_at
      && String(row.payment_kind || '') !== 'partial'
      && row.created_at && new Date(row.created_at) >= NO_PAYMENT_TERMS_SINCE) {
    r.push('no_payment_terms');
  }
  const sk = row.spend_kind || 'work';
  const needsWork = sk === 'work';
  if (row.dir === 'in' && needsWork && !row.work_id && !row.purpose_asgard && !row.purpose_consumables) {
    r.push('no_work');
  }
  // D-333 (заказчик 21.10.2026): «если стоит расход на проект, но не заполнен сам
  // проект — просим дозаполнить, чтобы расходы не пропустились и точно упали в проект».
  //
  // Проблема реальная: `autoWorkExpense` при пустом work_id МОЛЧА возвращал null —
  // счёт оплачивался, расход в проект не попадал и нигде не подсвечивался.
  //
  // НО подсвечивать надо ТОЛЬКО платежи, а не весь архив: на проде 203 строки без
  // объекта, из них 196 — исторический импорт БЕЗ заявки на оплату (расхода по ним
  // не будет в принципе). Их синение — ложный шум (класс D-238).
  // Условие: есть привязанная заявка (значит счёт реально идёт в оплату) и
  // расход по объекту ожидается.
  if (row.dir === 'in' && !row.work_id && row.payment_invoice_id) {
    // 06.11.2026: объект нужен только для «работы». Офис / склад / прочее —
    // в общий реестр без work_id (как в batch UI и computeInvoiceReasons).
    //
    // 30.11.2026 (Хосе): офисный расход привязывается к ОТДЕЛУ, а не к объекту.
    //
    // ВАЖНО 30.11.2026 (заказчик): «старые счета без отдела не помечай синими».
    // Отдел — НОВОЕ поле. У 324 офисных счетов его физически нет, потому что
    // поле появилось сегодня. Требовать его задним числом — значит покрасить
    // в «дозаполнить» весь архив офисных расходов, чего делать нельзя.
    //
    // Правило: отдел подсказываем, но НЕ блокируем карточку. Метка no_dept
    // ставится только строкам, созданным ПОСЛЕ включения поля (V534), — там
    // человек уже видел выбор и мог его заполнить.
    const sk2 = String(row.spend_kind || '');
    const exempt = row.purpose_asgard || row.purpose_consumables
      || sk2 === 'office' || sk2 === 'warehouse' || sk2 === 'other';
    if (!exempt && !r.includes('no_work')) r.push('no_work_for_expense');
    // no_dept НЕ добавляем: старые офисные счета иначе горят синим.
  }
  // «Прочее» — обязателен комментарий, что это за расход (вместо выбора работы).
  // Только у платежей: иначе синеет весь архивный импорт без комментария.
  if (row.dir === 'in' && String(row.spend_kind || '') === 'other'
      && row.payment_invoice_id
      && !String(row.comment_text || '').trim()) {
    r.push('no_other_comment');
  }
  return { is_incomplete: r.length > 0, incomplete_reasons: r };
}

/**
 * P0 (верификатор 17.10.2026): файлы актов сверки — конфиденциальные (суммы,
 * печати, реквизиты). Раньше они лежали в `uploads/doc-hub/`, а весь `uploads/`
 * раздаётся статикой БЕЗ авторизации → файл акта выкачивался анонимом по
 * предсказуемому URL, ACL-прокси обходился.
 * Здесь — приватный подкаталог, который статика не отдаёт вовсе (см. onRequest
 * барьер в src/index.js); доступ только через ACL-роут.
 */
const PRIVATE_UPLOAD_SUBDIR = 'private';
const RECON_SUBDIR = 'recon';
function reconPrivateDir() {
  return path.join(process.env.UPLOAD_DIR || './uploads', PRIVATE_UPLOAD_SUBDIR, RECON_SUBDIR);
}

function normPath(p) { return normalizeUploadUrl(p) || p; }

/**
 * P0 (верификатор 17.10.2026): безопасный путь к файлу внутри uploads.
 * Класс дефекта — path traversal: `file_url = 'uploads/../.env'` читал ЛЮБОЙ файл
 * от имени бухгалтера (JWT_SECRET, DB_PASSWORD) мимо ACL и whitelist типов.
 * Здесь жёстко:
 *   • отбрасываем ведущее `uploads/` и любой абсолютный/дисковый префикс;
 *   • запрещаем `..` и NUL;
 *   • resolve и проверка, что итог ЛЕЖИТ ВНУТРИ uploads (а не просто «начинается с»);
 *   • необязательно — ограничение подкаталогом (doc-hub).
 * @returns {string|null} абсолютный путь или null, если путь недопустим
 */
function safeUploadPath(fileUrl, opts = {}) {
  const raw = String(fileUrl || '').trim();
  if (!raw || raw.includes('\u0000')) return null;
  // Убираем схему, ведущие слэши и префикс uploads/ — путь должен быть относительным.
  let rel = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[\\/]+/, '').replace(/^uploads[\\/]/i, '');
  if (/^[a-z]:/i.test(rel)) return null;            // дисковый путь Windows (C:...)
  rel = rel.replace(/\\/g, '/');
  if (rel.split('/').some((seg) => seg === '..')) return null;  // никакого выхода наверх
  const base = path.resolve(process.env.UPLOAD_DIR || './uploads');
  const full = path.resolve(base, rel);
  // Строгая проверка границы: внутри base (а не «начинается с base»).
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  if (opts.subdir) {
    const sub = path.resolve(base, String(opts.subdir));
    if (full !== sub && !full.startsWith(sub + path.sep)) return null;
  }
  return full;
}

/**
 * S4: текстовые поля реестра приходят из писем/ИИ и видны другим (баннер, дайджест).
 * Хранится plain-text: срезаем HTML-теги и управляющие символы, ограничиваем длину.
 * Полноценный sanitize-html тут не нужен — поле не HTML, но нельзя хранить разметку.
 */
const sanitizeHtmlLib = require('sanitize-html');
function sanitizeText(v, maxLen = 4000) {
  if (v == null) return v;
  const s = String(v);
  if (!s) return s;
  // Убираем HTML-теги и оставляем чистый текст (без разметки).
  const plain = sanitizeHtmlLib(s, { allowedTags: [], allowedAttributes: {} });
  return plain.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').slice(0, maxLen);
}
const TEXT_COLS = new Set([
  'counterparty_name', 'counterparty_email', 'counterparty_phone', 'comment_text',
  'contract_label', 'delivery_note', 'receive_channel', 'reconciliation_note',
  'vitya_state', 'invoice_number', 'onec_id', 'edo_status', 'edo_external_id',
  'doc_owner_note',
  // V483: пояснение к «иное» в доставке — свободный текст, чистим как остальные.
  'delivery_payer_note'
]);

/** Рекурсивная очистка строк внутри объектов/массивов (N3). */
function sanitizeDeep(v, depth = 0) {
  if (depth > 6) return v;
  if (typeof v === 'string') return sanitizeText(v, 2000);
  if (Array.isArray(v)) return v.map((x) => sanitizeDeep(x, depth + 1));
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) o[k] = sanitizeDeep(v[k], depth + 1);
    return o;
  }
  return v;
}

function pickBody(b) {
  const out = {};
  for (const k of WRITE_COLS) if (b[k] !== undefined) out[k] = b[k];
  if (Array.isArray(out.attachments)) {
    out.attachments = out.attachments.map((a) => {
      if (typeof a === 'string') return normPath(a);
      if (a && typeof a === 'object') {
        const c = { ...a };
        if (c.url) c.url = normPath(c.url);
        if (c.path) c.path = normPath(c.path);
        return c;
      }
      return a;
    });
  }
  if (out.original_path_url) out.original_path_url = normPath(out.original_path_url);
  // 30.11.2026: объект (work_id) действителен только для вида «Работа».
  // Офис / склад / прочее к стройке не относятся — если фронт всё же прислал
  // work_id (старый кэш, ручной API-вызов), обнуляем. Иначе карточка хранит
  // объект, которого не должно быть, и UI/отчёты показывают ложную привязку.
  if (out.work_id !== undefined) {
    const sk = String(out.spend_kind || '').trim();
    if (sk && sk !== 'work') out.work_id = null;
  }
  // S4: санитайз текстовых полей (из писем/ИИ/ручного ввода) перед записью.
  for (const k of TEXT_COLS) {
    if (out[k] !== undefined && out[k] !== null) out[k] = sanitizeText(out[k]);
  }
  // V483: значение доставки — только из белого списка. Иначе CHECK-констрейнт
  // отклонит UPDATE и весь PUT карточки упадёт 500. Пустая строка = «уточнить».
  if (out.delivery_payer !== undefined) {
    const v = out.delivery_payer == null || out.delivery_payer === '' ? null : String(out.delivery_payer);
    out.delivery_payer = (v && ['included', 'ours_separate', 'supplier', 'other', 'none'].includes(v))
      ? v : null;
  }
  // N3: вложенные структуры (attachments/closing_json/parsed_json/onec_payload)
  // тоже несут тексты и рендерятся в UI — чистим строки рекурсивно.
  for (const k of ['attachments', 'closing_json', 'parsed_json', 'onec_payload']) {
    if (out[k] !== undefined && out[k] !== null) out[k] = sanitizeDeep(out[k]);
  }
  if (b.line_items && out.parsed_json === undefined) out.parsed_json = b.line_items;
  return out;
}

function decorate(row, viewerId, extra) {
  if (!row) return row;
  const t = today();
  const payDue = row.payment_due_at ? String(row.payment_due_at).slice(0, 10) : null;
  const sfDue = row.sf_due_at ? String(row.sf_due_at).slice(0, 10) : null;
  // Светофор — единое ядро (src/lib/doc-traffic.js). Если трафик уже посчитан
  // SQL-выражением (d.traffic), не дублируем; иначе считаем JS-зеркалом.
  const trafficInfo = row.traffic ? { color: row.traffic } : traffic.trafficOf({ ...row, ...(payDue ? { payment_due_at: payDue } : {}), ...(sfDue ? { sf_due_at: sfDue } : {}) }, { today: t });
  const out = {
    ...row,
    original_path_url: normPath(row.original_path_url),
    overdue_pay: !!(payDue && payDue < t && traffic.payDeadlineActive(row)),
    // D-305 / 06.11.2026: просрочка СФ снимается любым закрывающим (УПД/акт/чек),
    // а не только sf_received_at — иначе баннер «нужна СФ» горит после УПД.
    overdue_sf: !!(sfDue && sfDue < t && !traffic.hasClosingDoc(row)
      && ['wait_sf', 'wait_closing'].includes(row.ops_status)),
    traffic: trafficInfo.color,
    traffic_reason: trafficInfo.reason
  };
  // D-306c (заказчик 20.10.2026): «эти фильтры другие не должны видеть —
  // только пользователь их видит». Подпись под-ответственного приватна:
  // чужую не отдаём наружу вовсе (ни в списке, ни в карточке), иначе коллега
  // на общем аккаунте АГПЗ увидит ФИО соседа и сможет его подставить.
  // Автор подписи тоже не уходит на фронт — это рабочая привязка, не данные.
  if (viewerId != null) {
    const mine = Number(row.doc_owner_note_by) === Number(viewerId);
    if (!mine) out.doc_owner_note = null;
    out.doc_owner_note_mine = mine;
  }
  delete out.doc_owner_note_by;
  // V473: может ли СМОТРЯЩИЙ создать письмо для ОБС по этой строке. Решает
  // сервер, а не роль в localStorage: инициатор и ответственный видят кнопку
  // на своих счетах, Путков — на всех (у него полный обзор реестра).
  if (extra && extra.canCreateObsLetter !== undefined) {
    out.can_create_obs_letter = !!extra.canCreateObsLetter;
  }
  /* 04.12.2026 (заказчик): платёжка и записка бухгалтерии в карточке реестра.
     Раньше в реестре об оплате говорили только статус и сумма: документа,
     которым заплатили, не было видно ни инициатору, ни директору. Собираем
     готовые поля здесь, чтобы десктоп и мобилка печатали одинаково. */
  {
    const piId = row.payment_invoice_id ? Number(row.payment_invoice_id) : null;
    const hasPpFile = !!(row.pp_file_path && String(row.pp_file_path).trim());
    const ppNum = row.pp_number ? String(row.pp_number).trim() : '';
    const ppDt = row.pp_date ? String(row.pp_date).slice(0, 10).split('-').reverse().join('.') : '';
    out.has_pp_file = hasPpFile;
    out.pp_number = row.pp_number || null;
    out.pp_date = row.pp_date ? String(row.pp_date).slice(0, 10) : null;
    out.pp_file_name = row.pp_file_name || null;
    // URL — только когда файл реально есть: иначе кнопка ведёт в 404.
    out.pp_file_url = hasPpFile && piId ? `/api/payment-invoices/${piId}/pp-file` : null;
    out.pp_label = (ppNum && ppDt) ? `ПП №${ppNum} от ${ppDt}`
      : (ppNum ? `ПП №${ppNum}` : (ppDt ? `ПП от ${ppDt}` : (hasPpFile ? 'Платёжное поручение' : null)));
    out.has_pp = !!(hasPpFile || ppNum);
    out.paid_at = row.paid_at || null;
    out.paid_by_name = row.paid_by_name || null;
    out.payment_comment = row.payment_comment || null;
    /* V573: пауза инициатора — реестр показывает плашку и даёт кнопку подмены. */
    out.payment_pause_reason = row.payment_pause_reason || null;
    out.payment_paused_at = row.payment_paused_at || null;
    out.payment_is_paused = !!(row.payment_pause_reason && String(row.payment_pause_reason).trim());
    out.payment_pause_label = out.payment_is_paused
      ? ('На паузе: ' + String(row.payment_pause_reason).trim()) : null;
    /* D-589 (26.12.2026): карточка реестра показывает «Согласовать до» и
       «Срочный счёт» — они живут в заявке (payment_invoices), а не в реестре.
       Раньше карточка ВСЕГДА слала PATCH в заявку при сохранении, и для
       счетов в статусе после awaiting_dir (pending_payment/paid/rework)
       сервер отвечал 409, хотя человек всего лишь жал «Сохранить» в реестре.
       Отдаём признак, можно ли править эти поля сейчас: инициатору (или
       ADMIN/PROC/директору — у них PATCH-права на чужие счета нет, см.
       payment-invoices.js isPriv в PATCH) в статусах draft/awaiting_dir/
       pending_payment/rejected/rework, кроме счетов с признаками оплаты/паузы. */
    const paySt = String(row.payment_invoice_status || '').toLowerCase();
    const payPs = String(row.payment_invoice_pay_status || '').toLowerCase();
    const isInvoiceAuthor = viewerId != null
      && Number(row.payment_invoice_created_by) === Number(viewerId);
    const hasMoneyTraces = !!(
      paySt === 'paid' || payPs === 'paid'
      || payPs === 'cash_issued' || payPs === 'cash_received' || payPs === 'expense_reported'
      || String(row.pp_number || '').trim() || row.pp_date || row.has_pp || row.has_pp_file
      || Number(row.paid_amount || 0) > 0 || row.pay_status === 'partial'
    );
    const intentEditableStatus = ['draft', 'awaiting_dir', 'pending_payment', 'rejected', 'rework'].includes(paySt);
    /* Право правки — как в PATCH /api/payment-invoices/:id: только АВТОР заявки
       (сервер сверяет created_by с req.user.id), статус допускает правку,
       денег ещё не было и счёт не на паузе. */
    out.payment_intent_editable = !!row.payment_invoice_id
      && isInvoiceAuthor && intentEditableStatus && !hasMoneyTraces && !out.payment_is_paused;
    out.payment_intent_locked_reason = out.payment_intent_editable
      ? null
      : (!row.payment_invoice_id ? 'no_invoice'
        : (!isInvoiceAuthor ? 'not_owner'
          : (out.payment_is_paused ? 'paused'
            : (hasMoneyTraces ? 'paid'
              : (paySt === 'archived' ? 'archived' : 'not_draft')))));
    // Записка инициатора бухгалтерии (баннер в карточке). `unread` нужен,
    // чтобы снимать его после прочтения, а не показывать вечно.
    const noteText = String(row.initiator_buh_note || '').trim();
    out.initiator_buh_note = noteText || null;
    out.has_initiator_buh_note = !!noteText;
    out.initiator_buh_note_at = row.initiator_buh_note_at || null;
    out.initiator_buh_note_by_name = row.initiator_buh_note_by_name || null;
    out.initiator_buh_note_unread = !!(noteText && !row.initiator_buh_note_read_at);
    out.initiator_buh_note_reply = row.initiator_buh_note_reply || null;
    out.has_initiator_buh_reply = !!(row.initiator_buh_note_reply && String(row.initiator_buh_note_reply).trim());
    // Технические колонки наружу не отдаём — они уже собраны в поля выше.
    delete out.pp_file_path;
    delete out.initiator_buh_note_read_at;
  }
  return out;
}

function linesOf(doc) {
  const pj = doc && doc.parsed_json;
  if (Array.isArray(pj)) return pj;
  if (pj && Array.isArray(pj.lines)) return pj.lines;
  return [];
}

function attachmentsOf(doc) {
  let a = doc && doc.attachments;
  if (typeof a === 'string') try { a = JSON.parse(a); } catch (_) { a = []; }
  return Array.isArray(a) ? a : [];
}

function fireCatalog(fastify, db, doc, userId) {
  if (!doc || doc.dir !== 'in') return;
  const lines = linesOf(doc);
  if (!lines.length) return;
  Promise.resolve()
    .then(() => enrichCatalogFromLines(db, {
      lines, supplierName: doc.counterparty_name, supplierId: doc.supplier_id, userId, source: 'quote',
      docRegistryId: doc.id, invoiceDate: doc.invoice_date, invoiceNumber: doc.invoice_number
    }))
    .catch((e) => fastify.log.warn('[doc-registry] catalog: ' + (e && e.message)));
}

async function markCatalogPending(db, docId, doc) {
  // Soft-флаг: разбор позиций в фоне. НЕ должен синить карточку
  // «дозаполнить» — иначе ручная загрузка счёта (Попихин #2305) висела
  // неполной при заполненных полях и уже полученной СФ.
  const reasons = Array.isArray(doc.incomplete_reasons) ? [...doc.incomplete_reasons] : [];
  if (!reasons.includes('catalog_parse_pending')) reasons.push('catalog_parse_pending');
  const blocking = reasons.filter((x) => x !== 'catalog_parse_pending');
  await db.query(
    `UPDATE doc_registry SET is_incomplete=$3, incomplete_reasons=$2::text[], updated_at=NOW() WHERE id=$1`,
    [docId, reasons, blocking.length > 0]
  );
}

async function parseLinesFromAi(text) {
  const aiProvider = require('../services/ai-provider');
  const r = await aiProvider.complete({
    system: 'Извлеки из текста счёта список позиций. Верни СТРОГО JSON {"supplier":"","items":[{"name":"","article":"","quantity":1,"unit":"шт","unit_price":0}]} без markdown.',
    messages: [{ role: 'user', content: 'Счёт:\n\n' + String(text).slice(0, 14000) }],
    maxTokens: 4000,
    temperature: 0.1
  });
  const m = (r && r.text || '').match(/\{[\s\S]*\}/);
  const j = m ? JSON.parse(m[0]) : null;
  return {
    items: j && Array.isArray(j.items) ? j.items : [],
    supplier: j && j.supplier ? j.supplier : null
  };
}

async function runParseCatalog(db, doc, opts = {}) {
  let lines = [];
  let supplierHint = null;
  if (Array.isArray(opts.items) && opts.items.length) {
    lines = opts.items;
  } else if (opts.text && String(opts.text).trim()) {
    const parsed = await parseLinesFromAi(opts.text);
    lines = parsed.items;
    supplierHint = parsed.supplier;
  } else if (opts.buffer) {
    const { parseProcurementExcel } = require('../utils/excel-parser');
    lines = await parseProcurementExcel(opts.buffer);
  }
  lines = (lines || []).filter((x) => x && (x.name || x.invoice_name || x.item_name));
  const parsed_json = lines;
  await db.query(
    `UPDATE doc_registry SET parsed_json=$2::jsonb, updated_at=NOW() WHERE id=$1`,
    [doc.id, JSON.stringify(parsed_json)]
  );
  let catalog = { products_touched: 0, price_records: 0 };
  if (lines.length) {
    catalog = await enrichCatalogFromLines(db, {
      lines,
      supplierName: supplierHint || doc.counterparty_name,
      supplierId: doc.supplier_id,
      userId: opts.userId,
      source: 'quote',
      docRegistryId: doc.id, invoiceDate: doc.invoice_date, invoiceNumber: doc.invoice_number
    });
    const reasons = (Array.isArray(doc.incomplete_reasons) ? doc.incomplete_reasons : [])
      .filter((x) => x !== 'catalog_parse_pending');
    await db.query(
      `UPDATE doc_registry SET incomplete_reasons=$2::text[],
         is_incomplete=$3, updated_at=NOW() WHERE id=$1`,
      [doc.id, reasons, reasons.length > 0]
    );
  }
  return { lines, catalog };
}

function maybeScheduleParse(fastify, db, doc, userId) {
  if (!doc || doc.dir !== 'in') return;
  const lines = linesOf(doc);
  if (lines.length) {
    fireCatalog(fastify, db, doc, userId);
    return;
  }
  const atts = attachmentsOf(doc);
  if (!atts.length) return;
  Promise.resolve()
    .then(async () => {
      // 1) Excel-вложение → parse lines
      // 2) .txt / .json со строками (тест/ручной скан без OCR)
      // 3) иначе PDF/фото → catalog_parse_pending (не блокируем документ)
      let buffer = null;
      let text = null;
      let items = null;
      for (const a of atts) {
        const url = typeof a === 'string' ? a : (a && (a.url || a.path));
        if (!url) continue;
        const lower = String(url).toLowerCase();
        try {
          const { uploadFsPath } = require('../utils/upload-url');
          const fsPath = uploadFsPath(url);
          if (/\.(xlsx|xls)$/.test(lower)) {
            buffer = await fsp.readFile(fsPath);
            break;
          }
          if (/\.(txt|json|csv)$/.test(lower)) {
            text = await fsp.readFile(fsPath, 'utf8');
            try {
              const j = JSON.parse(text);
              if (Array.isArray(j)) items = j;
              else if (j && Array.isArray(j.items)) items = j.items;
            } catch (_) { /* plain text → AI path below */ }
            break;
          }
        } catch (_) { /* skip */ }
      }
      if (buffer || items || (text && String(text).trim())) {
        await runParseCatalog(db, doc, { buffer, items, text: items ? null : text, userId });
        return;
      }
      await markCatalogPending(db, doc.id, doc);
    })
    .catch(async (e) => {
      fastify.log.warn('[doc-registry] parse schedule: ' + (e && e.message));
      try { await markCatalogPending(db, doc.id, doc); } catch (_) { /* ignore */ }
    });
}

async function audit(db, docId, userId, action, payload) {
  await db.query(
    `INSERT INTO doc_registry_audit(doc_id,user_id,action,payload) VALUES($1,$2,$3,$4::jsonb)`,
    [docId, userId || null, action, JSON.stringify(payload || {})]
  );
}

async function findDup(db, row) {  if (!row.invoice_number || !row.invoice_date) return null;
  const params = [
    String(row.counterparty_name || '').trim().toLowerCase(),
    String(row.invoice_number || '').trim().toLowerCase(),
    row.invoice_date, num(row.amount_gross), row.dir || 'in'
  ];
  let sql = `SELECT id FROM doc_registry WHERE deleted_at IS NULL
    AND lower(trim(counterparty_name))=$1 AND lower(trim(COALESCE(invoice_number,'')))=$2
    AND invoice_date=$3::date AND amount_gross=$4 AND dir=$5`;
  if (row.excludeId) { params.push(row.excludeId); sql += ` AND id<>$${params.length}`; }
  const { rows } = await db.query(sql + ' LIMIT 1', params);
  return rows[0] || null;
}

function bindVal(k, v) {
  if (JSON_COLS.has(k)) return typeof v === 'string' ? v : JSON.stringify(v == null ? (k === 'closing_json' ? [] : {}) : v);
  if (k === 'incomplete_reasons') return Array.isArray(v) ? v : [];
  return v;
}

function cast(k, i) {
  if (JSON_COLS.has(k)) return `$${i}::jsonb`;
  if (k === 'incomplete_reasons') return `$${i}::text[]`;
  return `$${i}`;
}

function buildFilters(q, userId, role) {
  const params = [];
  let where = ' WHERE d.deleted_at IS NULL';
  // Единая матрица видимости (S1/S2): scope=all доступен не всем ролям,
  // принадлежность строки проверяется по роли, а не только по doc_owner/pm.
  where += visibilitySql(params, role, userId, { scope: q.scope });
  const eq = (col, val) => { params.push(val); where += ` AND ${col}=$${params.length}`; };
  if (q.dir) eq('d.dir', q.dir);
  if (q.ops_status) {
    const raw = String(q.ops_status);
    if (raw.includes(',')) {
      params.push(raw);
      where += ` AND d.ops_status = ANY(string_to_array($${params.length}, ','))`;
    } else eq('d.ops_status', raw);
  }
  if (q.wh_status) {
    const raw = String(q.wh_status);
    if (raw.includes(',')) {
      params.push(raw);
      where += ` AND d.wh_status = ANY(string_to_array($${params.length}, ','))`;
    } else eq('d.wh_status', raw);
  }
  if (q.work_id) eq('d.work_id', parseInt(q.work_id, 10));
  // Мультивыбор ответственных: doc_owner_id=1,2,3 / pm_id=1,2 (см. фильтр в UI)
  const manyIds = (col, raw) => {
    const vals = String(raw).split(',').map((s) => parseInt(s, 10)).filter((n) => !isNaN(n));
    if (!vals.length) return;
    params.push(vals);
    where += ` AND ${col} = ANY($${params.length}::int[])`;
  };
  if (q.doc_owner_id) manyIds('d.doc_owner_id', q.doc_owner_id);
  if (q.pm_id) manyIds('d.pm_id', q.pm_id);
  // D-306: под-ответственный — свободная подпись внутри общего аккаунта.
  // D-306c (заказчик 20.10.2026): «эти фильтры другие не должны видеть —
  // только пользователь их видит». Поэтому фильтр идёт ТОЛЬКО по своим
  // подписям: чужие «Пираев С.» на том же аккаунте в выдачу не подмешиваются.
  // Мультивыбор тех же значений, что в подсказках (см. /owner-notes).
  // Сравнение без регистра: «Пираев С.» == «пираев с.».
  // Разделитель в query — «||», потому что в ФИО бывает запятая
  // («Иванов И., Петров П.»), и split по запятой развалил бы фильтр.
  if (q.owner_note) {
    const notes = String(q.owner_note).split('||').map((s) => s.trim()).filter(Boolean);
    if (notes.length) {
      params.push(notes.map((s) => s.toLowerCase()));
      const iP = params.length;
      params.push(userId);
      where += ` AND lower(BTRIM(COALESCE(d.doc_owner_note,''))) = ANY($${iP}::text[])`
        + ` AND d.${OWNER_NOTE_AUTHOR_COL} = $${params.length}`;
    }
  }
  // Отдельный режим «мои строки» для подписи не нужен: фронт подставляет
  // ФИО пользователя в тот же owner_note (он знает своё имя из сессии).
  if (q.counterparty) { params.push(`%${q.counterparty}%`); where += ` AND d.counterparty_name ILIKE $${params.length}`; }
  if (q.q) {
    params.push(`%${q.q}%`);
    const i = params.length;
    where += ` AND (d.counterparty_name ILIKE $${i} OR d.invoice_number ILIKE $${i} OR COALESCE(d.comment_text,'') ILIKE $${i} OR COALESCE(w.work_title,w.object_name,'') ILIKE $${i})`;
  }
  const t = today();
  // Светофор — единое SQL-ядро (см. src/lib/doc-traffic.js).
  const payOver = traffic.overduePaySql('d');
  const sfOver = traffic.overdueSfSql('d');
  if (q.overdue_pay === '1' || q.overdue_pay === 'true') where += ` AND ${payOver}`;
  if (q.overdue_sf === '1' || q.overdue_sf === 'true') where += ` AND ${sfOver}`;
  const qColor = String(q.traffic || '').toLowerCase();
  if (['red', 'blue', 'yellow', 'green'].includes(qColor)) {
    where += ` AND (${traffic.trafficSql('d')}) = '${qColor}'`;
  }
  // План §12: фильтр/светофор за флагом. Флаг проверяется в роуте (buildFilters
  // не async) — см. вызов в GET /; здесь только парсинг параметра.
  if (q.incomplete === '1' || q.incomplete === 'true') where += ' AND d.is_incomplete';
  if (q.no_onec === '1' || q.no_onec === 'true') where += ` AND (d.onec_id IS NULL OR trim(d.onec_id)='')`;

  // D-383: письма для ОБС — НЕ отдельные строки реестра счетов.
  //
  // Дефект (заказчик 27.10.2026: «почему я в реестре счетов вижу ИСХ... разве
  // исх это счёт?»). При генерации письма создавалась строка doc_registry с
  // package_type='letter' и dir='out', и она попадала в общий список наравне
  // со счетами: в колонке «Счёт» стояло «Исх. 261027-09», сумма 0 ₽, статус
  // «Закрыто». Читать реестр стало невозможно.
  //
  // Правильно: письмо — ВЛОЖЕНИЕ счёта. Фильтр добавлен в buildFilters
  // (см. блок D-383 там). Здесь только комментарий, чтобы не дублировать код.


  // D-378: способ оплаты. Значения фиксированные, подстановки нет.
  const paySrc = String(q.payment_source || '').toLowerCase();
  if (paySrc === 'obs' || paySrc === 'regular') {
    where += ` AND d.payment_source = '${paySrc}'`;
  }
  // «Без письма ОБС» — очередь на генерацию: ОБС выбран, письма ещё нет.
  // Именно этот фильтр нужен Диме, чтобы одной кнопкой видеть, где работать.
  if (q.obs_letter_missing === '1' || q.obs_letter_missing === 'true') {
    where += ` AND d.payment_source = 'obs'
               AND COALESCE(d.obs_letter_doc_id, 0) = 0
               AND d.obs_letter_status IN ('none','failed')`;
  }
  // V483: за чей счёт доставка. Уточнение («unknown») — это NULL в ОБОИХ
  // местах: в строке реестра и в заявке. Читаем через тот же COALESCE, что и
  // плашка, иначе фильтр показывал бы не то, что видит человек.
  //
  // ВАЖНО: подзапрос, а не алиас `pi`. buildFilters используется и в COUNT/KPI,
  // где JOIN на payment_invoices не подключён — обращение к pi.* дало бы
  // «missing FROM-clause entry» и 500 на всём реестре.
  const DELIVERY_VALS = ['included', 'ours_separate', 'supplier', 'other', 'none'];
  // Связь реестр↔заявка бывает заполнена в ОБЕ стороны: `d.payment_invoice_id`
  // (ставит ensureRegistryDoc) и `pi.doc_registry_id` (ставит intake). Читаем
  // обе, иначе счёт, у которого заполнена только обратная ссылка, не попадёт
  // в фильтр, хотя плашка его значение покажет.
  const DELIVERY_SQL = `COALESCE(d.delivery_payer,
    (SELECT pi2.delivery_payer FROM payment_invoices pi2
      WHERE (pi2.id = d.payment_invoice_id OR pi2.doc_registry_id = d.id)
        AND COALESCE(pi2.status,'') <> 'rejected'
      ORDER BY (pi2.id = d.payment_invoice_id) DESC NULLS LAST
      LIMIT 1))`;
  const deliv = String(q.delivery || '').toLowerCase();
  if (deliv === 'unknown') {
    where += ` AND ${DELIVERY_SQL} IS NULL`;
  } else if (DELIVERY_VALS.includes(deliv)) {
    params.push(deliv);
    where += ` AND ${DELIVERY_SQL} = $${params.length}`;
  }
  const kpi = (q.kpi || '').toLowerCase();
  if (kpi === 'pay') where += ` AND ${payOver}`;
  else if (kpi === 'sf') where += ` AND ((d.ops_status IN ('wait_sf','wait_closing') AND NOT ${traffic.closingDocSql('d')}) OR (${sfOver}))`;
  else if (kpi === 'wh') where += ` AND d.wh_status IN ('await','received','to_office')`;
  else if (kpi === 'out') where += ` AND d.dir='out'`;
  else if (kpi === '1c' || kpi === 'no_1c') where += ` AND (d.onec_id IS NULL OR trim(d.onec_id)='')`;
  else if (kpi === 'incomplete') where += ' AND d.is_incomplete';

  // D-383: письма для ОБС — НЕ строки реестра счетов.
  //
  // Дефект (заказчик 27.10.2026: «почему я в реестре счетов вижу ИСХ... разве
  // исх это счёт?»). При генерации письма создавалась строка doc_registry с
  // package_type='letter' и dir='out', и она попадала в общий список наравне
  // со счетами: «Счёт Исх. 261027-09», 0 ₽, «Закрыто».
  //
  // Письмо — ВЛОЖЕНИЕ счёта. Строка остаётся в базе (на неё ссылается
  // obs_letter_doc_id, из неё берётся файл), но в списке не показывается.
  // `include_letters=1` — только для отладки и выгрузок.
  const includeLetters = String(q.include_letters || '') === '1' || String(q.include_letters || '') === 'true';
  if (!includeLetters) {
    where += ` AND d.package_type <> 'letter'`;
  }

  // Quarters by document date (invoice_date), not created_at
  const qtr = parseInt(q.quarter, 10);
  if (qtr >= 1 && qtr <= 4) {
    params.push(qtr);
    where += ` AND d.invoice_date IS NOT NULL AND EXTRACT(QUARTER FROM d.invoice_date)=$${params.length}`;
  }
  const year = parseInt(q.year, 10);
  if (year >= 2000 && year <= 2100) {
    params.push(year);
    where += ` AND d.invoice_date IS NOT NULL AND EXTRACT(YEAR FROM d.invoice_date)=$${params.length}`;
  }
  return { where, params };
}

module.exports = async function docRegistryRoutes(fastify) {
  const db = fastify.db || fastify.pg;
  const auth = { preHandler: [fastify.requireRoles(ALLOWED)] };

  /**
   * D-334: создать/связать расход проекта для строки реестра, если появился объект.
   * ═══════════════════════════════════════════════════════════════════════════
   * Вызывается при сохранении карточки (PUT) и при привязке объекта в заявке.
   *
   * ПОРЯДОК (как просил заказчик — «сначала проверяем, потом привязываем»):
   *   1. уже есть work_expense_id → ничего не делаем;
   *   2. есть расход с ключом `invoice:<docId>` → связываем;
   *   3. есть расход по тому же объекту с тем же номером документа и суммой
   *      (защита от дублей, D-328) → связываем;
   *   4. иначе создаём новый расход.
   *
   * @returns {Promise<number|null>} id расхода
   */
  async function ensureExpenseForDoc(db2, log, doc, userId) {
    if (!doc || !doc.id || !doc.work_id) return null;
    if (doc.work_expense_id) return doc.work_expense_id;
    if (String(doc.dir || '') !== 'in') return null;          // исходящие — не расход
    if (!(Number(doc.amount_gross) > 0)) return null;

    // 2. Расход уже создан по этому счёту (любой путь: оплата или ручная привязка).
    //
    // 06.12.2026 (аудит расходов): у одной связи ДВА формата ключа.
    //   • `invoice:<id>`       — оплата заявки (payment-invoices.js:364) и этот роут;
    //   • `doc_registry:<id>`  — импорт из Excel (doc-registry-excel.js:212).
    // Поиск шёл только по `invoice:`, поэтому расход, созданный импортом, не
    // находился → создавался ВТОРОЙ расход по тому же счёту (двойной учёт) либо
    // счёт оставался без связи. Ищем ОБА варианта.
    const byKey = await db2.query(
      `SELECT id FROM work_expenses
        WHERE source_table='doc_registry' AND source_key = ANY($1::text[])
          AND COALESCE(status,'') <> 'rejected'
        ORDER BY id
        LIMIT 1`, [[`invoice:${doc.id}`, `doc_registry:${doc.id}`]]);
    if (byKey.rows[0]) {
      await db2.query(
        `UPDATE doc_registry SET work_expense_id=$2, updated_at=NOW()
          WHERE id=$1 AND work_expense_id IS NULL`, [doc.id, byKey.rows[0].id]);
      return byKey.rows[0].id;
    }

    // 3. Тот же счёт мог быть заведён под другой строкой реестра (дубль-строка).
    const invNo = String(doc.invoice_number || '').trim();
    if (invNo) {
      const byMatch = await db2.query(
        `SELECT id FROM work_expenses
          WHERE work_id=$1
            AND lower(trim(coalesce(doc_number,''))) = lower($2)
            AND abs(amount - $3) < 0.01
            AND COALESCE(status,'') <> 'rejected'
          LIMIT 1`, [doc.work_id, invNo, Number(doc.amount_gross)]);
      if (byMatch.rows[0]) {
        await db2.query(
          `UPDATE doc_registry SET work_expense_id=$2, updated_at=NOW()
            WHERE id=$1 AND work_expense_id IS NULL`, [doc.id, byMatch.rows[0].id]);
        log?.info?.(`[doc-registry] расход для #${doc.id} связан с существующим #${byMatch.rows[0].id}`);
        return byMatch.rows[0].id;
      }
    }

    // 4. Создаём.
    const { insertWorkExpense } = require('../services/work-expense-writer');
    const hasVat = doc.has_vat !== false && Number(doc.vat_amount) > 0;
    const expense = await insertWorkExpense(db2, {
      work_id: doc.work_id,
      /* 06.12.2026 (баг, найден при восстановлении расходов): здесь стояло
         `category: doc.spend_kind === 'office' ? 'office' : ...`. Но CHECK
         `chk_work_expenses_category` такой категории НЕ разрешает — вставка
         падала, и офисный счёт оставался без расхода молча (ошибка уходила в
         catch вызывающего). Допустимые: cash/subcontract/per_diem/fot/materials/
         tickets/accommodation/transfer/other. Офис → 'other', склад → 'materials'. */
      category: doc.spend_kind === 'office' ? 'other'
        : doc.spend_kind === 'warehouse' ? 'materials' : 'materials',
      subcategory: 'other',
      amount: Number(doc.amount_gross) || 0,
      date: doc.invoice_date ? String(doc.invoice_date).slice(0, 10) : new Date().toISOString().slice(0, 10),
      description: `Счёт ${doc.invoice_number || ('#' + doc.id)}${doc.counterparty_name ? ': ' + doc.counterparty_name : ''}`,
      supplier: doc.counterparty_name || null,
      doc_number: doc.invoice_number || null,
      payment_method: 'bank',
      vat_rate: hasVat ? Number(doc.vat_rate) : null,
      vat_amount: hasVat ? Number(doc.vat_amount) : null,
      source_table: 'doc_registry',
      source_id: doc.id,
      source_key: `invoice:${doc.id}`,
      created_by: userId || doc.created_by || null
    });
    if (expense && expense.id) {
      await db2.query(
        `UPDATE doc_registry SET work_expense_id=$2, updated_at=NOW()
          WHERE id=$1 AND work_expense_id IS NULL`, [doc.id, expense.id]);
      log?.info?.(`[doc-registry] создан расход #${expense.id} по счёту #${doc.id} (объект ${doc.work_id})`);
      return expense.id;
    }
    return null;
  }

  /**
   * D-335: офисный/складской счёт без объекта не должен теряться из картины компании.
   * Создаёт запись в office_expenses (реестр офисных расходов) и связывает её со строкой.
   *
   * Правила:
   *   1. только входящие, только spend_kind='office' (офис/АХО), без work_id;
   *   2. уже связан → возвращаем id;
   *   3. та же сумма + номер документа уже есть в реестре → связываем, не дублируем;
   *   4. статус: документ уже оплачен/в оплате → 'approved' (согласование пройдено),
   *      иначе 'pending' (попадёт директору на согласование, как обычный офисный расход).
   *
   * @returns {Promise<number|null>} id офисного расхода
   */
  async function ensureOfficeExpenseForDoc(db2, log, doc, userId) {
    // V544: логика вынесена в сервис — её же зовёт оплата счёта
    // (payment-invoices.js::autoOfficeExpense). Держать две копии нельзя:
    // разъедется категория или дубль-гард.
    const svc = require('../services/office-expense-for-doc');
    return svc.ensureOfficeExpenseForDoc(db2, log, doc, userId);
  }

  /**
   * N3: ответ о дубле не раскрывает id чужой строки (оракул существования).
   * Факт дубля сообщаем всегда, id — только если строка видна роли.
   */
  async function dupBody(db, req, dup) {
    if (!dup) return { error: 'Дубликат' };
    const visible = await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, dup.id);
    return visible ? { error: 'Дубликат', existing_id: dup.id } : { error: 'Дубликат' };
  }

  /**
   * S2: строку может открыть/изменить только тот, кому она видна по матрице.
   * Возвращает doc либо отправляет 404 и возвращает null.
   */
  async function loadVisibleDoc(req, reply, id) {
    if (isNaN(id)) { reply.code(400).send({ error: 'Неверный ID' }); return null; }
    const ok = await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id);
    if (!ok) { reply.code(404).send({ error: 'Не найдено' }); return null; }
    const { rows } = await db.query(`${JOIN_SQL} WHERE d.id=$1 AND d.deleted_at IS NULL`, [id]);
    if (!rows[0]) { reply.code(404).send({ error: 'Не найдено' }); return null; }
    return rows[0];
  }

  fastify.get('/', auth, async (req) => {
    const q = req.query || {};
    const { where, params } = buildFilters(q, req.user.id, req.user.role);
    const limit = Math.min(Math.max(parseInt(q.limit, 10) || 50, 1), 200);
    const page = Math.max(parseInt(q.page, 10) || 1, 1);
    // ── Сортировка реестра (заказчик 19.10.2026) ──────────────────────────
    // Было жёстко `invoice_date DESC`. Нужна сортировка и по ДАТЕ ВНЕСЕНИЯ
    // (created_at), и по сумме, и в обе стороны. ТОЛЬКО белый список — никакой
    // подстановки пользовательской строки в SQL.
    const SORT_COLS = { invoice_date: 'd.invoice_date', created_at: 'd.created_at', id: 'd.id', amount_gross: 'd.amount_gross' };
    const sortRaw = String(q.sort || 'invoice_date').toLowerCase();
    const sortCol = SORT_COLS[sortRaw] || SORT_COLS.invoice_date;
    const orderRaw = String(q.order || 'desc').toLowerCase();
    const orderDir = orderRaw === 'asc' ? 'ASC' : 'DESC';
    const sort = sortRaw in SORT_COLS ? sortRaw : 'invoice_date';
    const orderSql = `ORDER BY ${sortCol} ${orderDir} NULLS LAST, d.id DESC`;
    // D-306: НЕ использовать String.replace() с шаблонной строкой-заменой —
    // в SQL светофора есть regex с `$'` (`!~ '^[А-ЯЁ]...$'`), и replace трактует
    // `$'` как «остаток строки», вставляя JOIN_SQL в середину выражения.
    // Результат: с 20.10.2026 список реестра падал 500 у ВСЕХ ролей
    // («syntax error at or near "no"»). Подстановка только через функцию.
    const listSql = JOIN_SQL.replace('SELECT d.*,', () => `SELECT d.*, (${traffic.trafficSql('d')}) AS traffic,`);
    const [cnt, list] = await Promise.all([
      db.query(`SELECT COUNT(*)::int n FROM doc_registry d LEFT JOIN works w ON w.id=d.work_id${where}`, params),
      db.query(`${listSql}${where} ${orderSql} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, (page - 1) * limit])
    ]);
    // План §12: флаг отдаётся фронту, чтобы UI показывал светофор/корректировки
    // только когда фича включена. Данные (traffic) приходят всегда — их не жалко.
    const enabled = await isTrafficLightEnabled(db);
    // V473: право на письмо для ОБС — считаем один раз на список.
    // Глобальное право (бухгалтерия/админ/офис/полный обзор) даёт кнопку на
    // всех строках; иначе — только на своих (created_by/doc_owner_id/pm_id).
    const obsGlobal = await (async () => {
      const rr = String(req.user.role || '').toUpperCase();
      if (['ADMIN', 'BUH', 'OFFICE_MANAGER'].includes(rr)) return true;
      try {
        const f = await db.query('SELECT doc_full_view FROM users WHERE id=$1', [req.user.id]);
        return !!(f.rows[0] && f.rows[0].doc_full_view);
      } catch (_) { return false; }
    })();
    const myself = Number(req.user.id) || 0;
    const canCreate = (r) => obsGlobal
      || Number(r.created_by) === myself
      || Number(r.doc_owner_id) === myself
      || Number(r.pm_id) === myself;

    return {
      items: list.rows.map((r) => decorate(r, req.user.id, { canCreateObsLetter: canCreate(r) })),
      total: cnt.rows[0].n, page, limit, sort, traffic_light: enabled,
    };
  });

  fastify.get('/kpi', auth, async (req) => {
    const q = { ...(req.query || {}) };
    delete q.kpi; delete q.overdue_pay; delete q.overdue_sf; delete q.incomplete; delete q.no_onec; delete q.wh_status; delete q.dir;
    const { where, params } = buildFilters(q, req.user.id, req.user.role);
    const t = today();
    params.push(t);
    const ti = `$${params.length}`;
    const tSql = traffic.trafficSql('d');
    const { rows } = await db.query(
      `SELECT COUNT(*)::int AS "all",
        COUNT(*) FILTER (WHERE d.payment_due_at IS NOT NULL AND d.payment_due_at::date < ${ti}::date
          AND COALESCE(d.pay_status,'none') NOT IN ('paid','n_a'))::int AS pay,
        COUNT(*) FILTER (WHERE (
            (d.ops_status IN ('wait_sf','wait_closing') AND NOT ${traffic.closingDocSql('d')})
            OR (d.sf_due_at IS NOT NULL AND d.sf_due_at::date < ${ti}::date
                AND d.ops_status IN ('wait_sf','wait_closing')
                AND NOT ${traffic.closingDocSql('d')})
          ))::int AS sf,
        COUNT(*) FILTER (WHERE d.sf_due_at IS NOT NULL AND d.sf_due_at::date < ${ti}::date
          AND d.ops_status IN ('wait_sf','wait_closing')
          AND NOT ${traffic.closingDocSql('d')})::int AS sf_overdue,
        COUNT(*) FILTER (WHERE d.wh_status IN ('await','received','to_office'))::int AS wh,
        COUNT(*) FILTER (WHERE d.dir='out')::int AS out,
        COUNT(*) FILTER (WHERE d.onec_id IS NULL OR trim(d.onec_id)='')::int AS no_1c,
        COUNT(*) FILTER (WHERE d.is_incomplete)::int AS incomplete,
        COUNT(*) FILTER (WHERE (${tSql}) = 'red')::int AS traffic_red,
        COUNT(*) FILTER (WHERE (${tSql}) = 'blue')::int AS traffic_blue,
        COUNT(*) FILTER (WHERE (${tSql}) = 'yellow')::int AS traffic_yellow,
        COUNT(*) FILTER (WHERE (${tSql}) = 'green')::int AS traffic_green,
        -- V483: очередь на уточнение доставки. Тот же COALESCE, что у плашки и
        -- фильтра: строка реестра приоритетнее значения из заявки.
        COUNT(*) FILTER (WHERE d.dir='in' AND COALESCE(d.delivery_payer,
          (SELECT pi2.delivery_payer FROM payment_invoices pi2
            WHERE (pi2.id = d.payment_invoice_id OR pi2.doc_registry_id = d.id)
              AND COALESCE(pi2.status,'') <> 'rejected'
            ORDER BY (pi2.id = d.payment_invoice_id) DESC NULLS LAST
            LIMIT 1)) IS NULL
          AND COALESCE(d.pay_status,'') NOT IN ('paid','n_a')
          AND COALESCE(d.ops_status,'') <> 'done')::int AS delivery_unknown
       FROM doc_registry d LEFT JOIN works w ON w.id=d.work_id${where}`,
      params
    );
    return rows[0] || { all: 0, pay: 0, sf: 0, wh: 0, out: 0, no_1c: 0, incomplete: 0, traffic_red: 0, traffic_blue: 0, traffic_yellow: 0, traffic_green: 0, delivery_unknown: 0 };
  });

  fastify.get('/facets', auth, async (req) => {
    const scope = ((req.query || {}).scope || 'mine').toLowerCase();
    const params = [];
    let scopeSql = ' WHERE d.deleted_at IS NULL';
    // Единая матрица видимости (S1): фасеты не должны показывать чужое.
    scopeSql += visibilitySql(params, req.user.role, req.user.id, { scope });
    try {
      const [cp, ops, owners, pms, works, notes] = await Promise.all([
        db.query(
          `SELECT DISTINCT TRIM(d.counterparty_name) AS name FROM doc_registry d ${scopeSql}
           AND TRIM(COALESCE(d.counterparty_name,''))<>'' ORDER BY 1 LIMIT 500`, params
        ),
        db.query(
          `SELECT DISTINCT d.ops_status FROM doc_registry d ${scopeSql} AND d.ops_status IS NOT NULL ORDER BY 1`, params
        ),
        db.query(
          `SELECT DISTINCT u.id, u.name FROM doc_registry d
           INNER JOIN users u ON u.id=d.doc_owner_id ${scopeSql} ORDER BY u.name NULLS LAST LIMIT 300`, params
        ),
        db.query(
          `SELECT DISTINCT u.id, u.name FROM doc_registry d
           INNER JOIN users u ON u.id=d.pm_id ${scopeSql} ORDER BY u.name NULLS LAST LIMIT 300`, params
        ),
        db.query(
          `SELECT DISTINCT w.id, COALESCE(w.work_title, w.object_name) AS title
           FROM doc_registry d INNER JOIN works w ON w.id=d.work_id ${scopeSql}
           ORDER BY 2 NULLS LAST LIMIT 500`, params
        ),
        // D-306c: подсказки под-ответственных — ТОЛЬКО свои подписи.
        // Заказчик: «эти фильтры другие не должны видеть». Поэтому в SQL
        // жёстко автор = текущий пользователь: подпись, которую вписала
        // коллега на том же аккаунте АГПЗ, сюда не попадает.
        db.query(
          `SELECT BTRIM(d.doc_owner_note) AS note, count(*)::int AS n
             FROM doc_registry d ${scopeSql}
              AND d.doc_owner_note IS NOT NULL AND BTRIM(d.doc_owner_note) <> ''
              AND d.doc_owner_note_by = $${params.length + 1}
            GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 300`,
          [...params, req.user.id]
        )
      ]);
      return {
        counterparties: cp.rows.map((r) => r.name).filter(Boolean),
        ops_status: ops.rows.map((r) => r.ops_status).filter(Boolean),
        doc_owners: owners.rows,
        pms: pms.rows,
        works: works.rows,
        // D-306: подсказки под-ответственных с числом строк, чтобы в фильтре
        // было видно «Пираев С. · 12». Собираем из уже введённых значений —
        // справочник не нужен, как в Excel.
        owner_notes: notes.rows
      };
    } catch (e) {
      fastify.log.warn('[doc-registry] facets: ' + (e && e.message));
      return { counterparties: [], ops_status: [], doc_owners: [], pms: [], works: [] };
    }
  });

  /**
   * V394: экран «Входящие СФ» для кладовщика — минимум полей.
   * Все входящие СФ, ожидающие получения/подтверждения. Роль WAREHOUSE/ADMIN/BUH.
   */
  /**
   * D-306: подсказки под-ответственных для карточки документа.
   * Заказчик: «в следующий документ зашли и выбрали либо прошлое фио, либо
   * новое написали — и уже стало 2».
   *
   * D-306c (заказчик 20.10.2026): «эти фильтры другие не должны видеть —
   * только внутри аккаунта, только пользователь их видит». Поэтому отдаём
   * ТОЛЬКО подписи текущего пользователя (doc_owner_note_by = он из сессии).
   * Подпись, которую вписала коллега на том же аккаунте АГПЗ, сюда не попадает.
   * Приоритет в списке — подписи того же аккаунта; чужие аккаунты не скрываем,
   * это его собственный рабочий список.
   * Свободный ввод не ограничиваем: чего нет в списке — вводится руками.
   */
  fastify.get('/owner-notes', auth, async (req) => {
    const p = [];
    const vis = visibilitySql(p, req.user.role, req.user.id, { scope: 'all' });
    const ownerId = parseInt((req.query || {}).doc_owner_id, 10);
    // Автор подписи — только из сессии, никогда из query (иначе чужой список).
    p.push(req.user.id);
    const iAuthor = p.length;
    p.push(Number.isFinite(ownerId) ? ownerId : null);
    const iOwner = p.length;
    const { rows } = await db.query(
      `SELECT BTRIM(d.doc_owner_note) AS note,
              count(*)::int AS n,
              bool_or(d.doc_owner_id = $${iOwner}) AS same_owner
         FROM doc_registry d
        WHERE d.deleted_at IS NULL
          AND d.doc_owner_note IS NOT NULL AND BTRIM(d.doc_owner_note) <> ''
          AND d.doc_owner_note_by = $${iAuthor}
          ${vis}
        GROUP BY 1
        ORDER BY bool_or(d.doc_owner_id = $${iOwner}) DESC, count(*) DESC, 1
        LIMIT 200`, p
    );
    return { notes: rows.map((r) => ({ note: r.note, count: r.n, same_owner: r.same_owner })) };
  });

  fastify.get('/incoming-sf', auth, async (req, reply) => {
    if (!WH_ROLES.has(req.user.role)) {
      return reply.code(403).send({ error: 'Экран доступен складу, бухгалтерии и админу' });
    }
    const q = req.query || {};
    const p = [];
    let where = ` WHERE d.deleted_at IS NULL AND d.dir='in'
      AND (d.ops_status IN ('wait_sf','wait_closing') OR d.sf_received_at IS NOT NULL)`;
    where += visibilitySql(p, req.user.role, req.user.id, { scope: q.scope });
    if (q.only_pending === '1') where += ` AND d.sf_received_at IS NULL`;
    const { rows } = await db.query(
      `SELECT d.id, d.invoice_number, d.invoice_date, d.counterparty_name, d.supplier_id,
              d.amount_gross, d.sf_due_at, d.sf_received_at, d.ops_status, d.wh_status,
              d.spend_kind, d.doc_owner_id, d.attachments, d.original_path_url,
              u.name AS owner_name
         FROM doc_registry d LEFT JOIN users u ON u.id = d.doc_owner_id
        ${where} ORDER BY d.sf_due_at NULLS LAST, d.id DESC LIMIT 300`, p);
    return {
      items: rows.map((r) => ({
        id: r.id, invoice_number: r.invoice_number, invoice_date: r.invoice_date,
        counterparty_name: r.counterparty_name, amount: Number(r.amount_gross) || 0,
        sf_due_at: r.sf_due_at, sf_received_at: r.sf_received_at,
        ops_status: r.ops_status, wh_status: r.wh_status, owner_name: r.owner_name,
        scan: r.original_path_url || (Array.isArray(r.attachments) && r.attachments[0]
          ? (typeof r.attachments[0] === 'string' ? r.attachments[0] : (r.attachments[0].url || r.attachments[0].path))
          : null)
      })),
      total: rows.length
    };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Архив и график (паритет с «Выплатами», замечание заказчика 16.10.2026).
  // ─────────────────────────────────────────────────────────────────────────

  /** Годы, по которым есть строки (для селектора архива). */
  fastify.get('/archive/years', auth, async (req) => {
    const p = [];
    const vis = visibilitySql(p, req.user.role, req.user.id, { scope: (req.query || {}).scope });
    const { rows } = await db.query(
      `SELECT DISTINCT EXTRACT(YEAR FROM COALESCE(d.invoice_date, d.created_at::date))::int AS y
         FROM doc_registry d WHERE d.deleted_at IS NULL${vis}
        ORDER BY 1 DESC LIMIT 12`, p);
    return { years: rows.map((r) => r.y).filter(Boolean) };
  });

  /** Сводка за месяц: суммы по видам расхода и по светофору. */
  fastify.get('/archive/:year/:month', auth, async (req) => {
    const y = parseInt(req.params.year, 10);
    const m = parseInt(req.params.month, 10);
    if (!y || !m || m < 1 || m > 12) return { rows: [] };
    const p = [y, m];
    const vis = visibilitySql(p, req.user.role, req.user.id, { scope: (req.query || {}).scope });
    const tSql = traffic.trafficSql('d');
    const { rows } = await db.query(
      `SELECT d.spend_kind,
              count(*)::int AS cnt,
              sum(d.amount_gross)::numeric AS amount,
              count(*) FILTER (WHERE (${tSql})='red')::int AS red,
              count(*) FILTER (WHERE (${tSql})='blue')::int AS blue,
              count(*) FILTER (WHERE (${tSql})='yellow')::int AS yellow,
              count(*) FILTER (WHERE (${tSql})='green')::int AS green
         FROM doc_registry d
        WHERE d.deleted_at IS NULL
          AND EXTRACT(YEAR FROM COALESCE(d.invoice_date, d.created_at::date))=$1
          AND EXTRACT(MONTH FROM COALESCE(d.invoice_date, d.created_at::date))=$2${vis}
        GROUP BY d.spend_kind ORDER BY 3 DESC NULLS LAST`, p);
    const totals = rows.reduce((a, r) => ({
      cnt: a.cnt + r.cnt, amount: a.amount + (Number(r.amount) || 0),
      red: a.red + r.red, blue: a.blue + r.blue, yellow: a.yellow + r.yellow, green: a.green + r.green
    }), { cnt: 0, amount: 0, red: 0, blue: 0, yellow: 0, green: 0 });
    return { year: y, month: m, rows, totals };
  });

  /** Помесячный ряд: документы (сумма) и оплачено — для графика. */
  fastify.get('/monthly-series/:year', auth, async (req) => {
    const y = parseInt(req.params.year, 10);
    if (!y) return { series: [] };
    const p = [y];
    const vis = visibilitySql(p, req.user.role, req.user.id, { scope: (req.query || {}).scope });
    const { rows } = await db.query(
      `SELECT EXTRACT(MONTH FROM COALESCE(d.invoice_date, d.created_at::date))::int AS mon,
              count(*)::int AS cnt,
              COALESCE(sum(d.amount_gross),0)::numeric AS docs,
              /* D-577: оплачено — по факту денег; частичный платёж считается
                 своей суммой, иначе график «документы и оплачено» врал. */
              COALESCE(sum(CASE WHEN d.pay_status IN ('paid','n_a') THEN d.amount_gross
                                WHEN d.pay_status = 'partial' THEN COALESCE(d.paid_amount, 0)
                                ELSE 0 END),0)::numeric AS paid
         FROM doc_registry d
        WHERE d.deleted_at IS NULL
          AND EXTRACT(YEAR FROM COALESCE(d.invoice_date, d.created_at::date))=$1${vis}
        GROUP BY 1 ORDER BY 1`, p);
    const series = Array.from({ length: 12 }, (_, i) => {
      const hit = rows.find((r) => r.mon === i + 1);
      return { mon: i + 1, cnt: hit ? hit.cnt : 0, docs: hit ? Number(hit.docs) : 0, paid: hit ? Number(hit.paid) : 0 };
    });
    return { year: y, series };
  });

  /**
   * D-291 (заказчик 20.10.2026): «Я не нашёл график оплат — ты его не сделал?»
   * Верно, не было. Теперь: счета с известным сроком оплаты, сгруппированные
   * по дням, плюс сводка KPI (просрочено / на этой неделе / в этом месяце).
   * Источник срока: payment_due_at; для частичной оплаты — ближайший неоплаченный
   * этап из payment_schedule.
   */
  /**
   * D-292 (заказчик 20.10.2026): «я рассчитывал, что график будет показывать
   * ТОЛЬКО счета, которые согласовал директор».
   *
   * Было две ошибки:
   *  1) Источником был doc_registry.payment_due_at. Но согласование живёт в
   *     payment_invoices (awaiting_dir → pending_payment), а у реестра своя
   *     жизнь: срок заполнен лишь у 2 из 1518 неоплаченных, и в него попадали
   *     счета, которые директор ЕЩЁ НЕ согласовал (awaiting_dir).
   *  2) В KPI/списке оказывались несогласованные счета на суммы, которые
   *     никогда не пойдут в оплату.
   *
   * Теперь источник истины — payment_invoices:
   *    • include approved=true (по умолчанию) → только status='pending_payment'
   *      (директор согласовал, ждёт оплаты) + уже оплаченные, если запрошены;
   *    • approved=false → режим «на согласовании» (awaiting_dir), чтобы было
   *      видно, что ещё не подтверждено, — но НЕ смешивая с оплатой.
   *
   * Срок берём payment_invoices.due_date; если пусто — подтягиваем из
   * реестра (doc_registry.payment_due_at) как фолбэк. Для частичной оплаты —
   * ближайший неоплаченный этап payment_schedule.
   */
  fastify.get('/payment-schedule', auth, async (req) => {
    const q = req.query || {};
    const now = new Date();
    const from = q.from || new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString().slice(0, 10);
    const to = q.to || new Date(now.getFullYear(), now.getMonth() + 2, 0).toISOString().slice(0, 10);
    // Какие статусы показываем: только согласованные (по умолчанию) или только
    // ожидающие решения директора.
    const approvedOnly = String(q.approved == null ? 'true' : q.approved) !== 'false';
    const inclPaid = String(q.paid || '') === '1';

    const p = [];
    const statuses = approvedOnly
      ? (inclPaid ? ['pending_payment', 'paid'] : ['pending_payment'])
      : ['awaiting_dir'];
    p.push(statuses);
    const pStatuses = 1;

    // Общий круг видимости строк реестра (та же матрица, что в списке документов).
    // Проверяем по doc_registry, потому что видимость описана для её колонок.
    //
    // D-318: $1 уже занят массивом статусов, а `visibilitySql` нумерует свои
    // параметры ОТ НАЧАЛА переданного массива. Если дать ей отдельный массив,
    // для РП/HEAD_PM/HEAD_TO получалось `d.doc_owner_id = $1`, где $1 — это
    // `["pending_payment"]::text[]`, и Postgres отвечал 42883
    // «operator does not exist: integer = text[]» → график отдавал 503.
    //
    // Правильно (как во всех остальных роутах файла): передать ТОТ ЖЕ массив
    // `p`, в который уйдут параметры запроса, — тогда нумерация сквозная.
    const vis = visibilitySql(p, req.user.role, req.user.id, { scope: 'all' });

    /* D-560q (двенадцатый L3-аудит 13.12.2026): в `status='pending_payment'`
       лежат ещё две группы, которые НЕ пойдут в оплату:
         1) возвращённые бухгалтерией (`payment_status='rework'/'question'`);
         2) счета с уже прошедшими деньгами, у которых `status` не переписали.
       В графике платежей они стояли как «к оплате» — суммы, которые не уйдут,
       пока инициатор не исправит. Скрываем ТОЛЬКО режим «что предстоит
       оплатить»: при `paid=1` бухгалтерия смотрит историю, и прятать
       оплаченные нельзя — иначе «починка» станет потерей данных. */
    const queueClause = inclPaid ? '' : `AND NOT (
            pi.status = 'pending_payment'
            AND (
              COALESCE(pi.payment_status,'') IN
                ('rework','question','paid','cash_issued','cash_received','expense_reported')
              OR pi.pp_number IS NOT NULL OR pi.pp_date IS NOT NULL
              OR pi.pp_file_path IS NOT NULL OR pi.payment_doc_id IS NOT NULL
            )
          )`;

    // D-318b (верификатор 21.10.2026): прежняя клауза `(d.id IS NULL OR …)`
    // пускала ЛЮБУЮ заявку без привязанной строки реестра всем ролям. В режиме
    // «не согласованные» это отдавало РП чужие суммы (проверено: 5 заявок на
    // 505 790 ₽). Заявка без реестра принадлежит своему инициатору — по нему и
    // ограничиваем. Если видимость полная (`vis === ''`), ограничения нет.
    let linkClause = '';
    if (vis) {
      p.push(req.user.id);
      linkClause = ` AND ((d.id IS NOT NULL AND (true${vis})) OR (d.id IS NULL AND pi.created_by = $${p.length}))`;
    }

    const { rows } = await db.query(
      `SELECT pi.id, pi.status, pi.payment_status, pi.invoice_number, pi.amount,
              pi.due_date, pi.supplier_name, pi.pay_timing,
              pi.doc_registry_id, pi.created_by,
              d.payment_due_at AS reg_due, d.payment_kind, d.payment_schedule,
              d.payment_source,
              -- V473: название ОБС-счёта и номер исходящего берём ИЗ СВЯЗАННЫХ
              -- таблиц, а не из колонок doc_registry: таких колонок нет.
              -- Прямая ссылка на d.obs_letter_number/d.obs_account_name давала
              -- 42703 undefined_column и 500 на всём графике оплат.
              oa.name AS obs_account_name,
              ol.invoice_number AS obs_letter_number,
              u.name AS owner_name
         FROM payment_invoices pi
         LEFT JOIN doc_registry d ON d.id = pi.doc_registry_id AND d.deleted_at IS NULL
         LEFT JOIN obs_accounts oa ON oa.id = d.obs_account_id
         LEFT JOIN doc_registry ol ON ol.id = d.obs_letter_doc_id AND ol.deleted_at IS NULL
         LEFT JOIN users u ON u.id = COALESCE(d.doc_owner_id, pi.created_by)
        WHERE pi.status = ANY($${pStatuses}::text[])
          AND COALESCE(pi.payment_status,'') <> 'rejected'
          ${queueClause}
          ${linkClause}
        ORDER BY COALESCE(pi.due_date, d.payment_due_at) ASC NULLS LAST, pi.id ASC`,
      p);

    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const iso = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d || '').slice(0, 10));

    // Счета БЕЗ срока — не прячем: показываем отдельной группой «срок не указан»,
    // иначе согласованный счёт исчезает из графика и кажется потерянным.
    const items = rows.map((r) => {
      let due = iso(r.due_date || r.reg_due);
      let amount = Number(r.amount) || 0;
      if (String(r.payment_kind || '') === 'partial' && r.payment_schedule) {
        let sched = r.payment_schedule;
        if (typeof sched === 'string') { try { sched = JSON.parse(sched); } catch (_) { sched = null; } }
        if (Array.isArray(sched)) {
          const next = sched
            .filter((s) => s && !s.paid_at && s.due_at)
            .sort((a, b) => String(a.due_at).localeCompare(String(b.due_at)))[0];
          if (next) { due = iso(next.due_at); amount = Number(next.amount) || amount; }
        }
      }
      const dueDate = due ? new Date(due + 'T00:00:00') : null;
      const overdue = !!(dueDate && !Number.isNaN(dueDate.getTime()) && dueDate < today);
      return {
        id: r.id,
        registry_id: r.doc_registry_id || null,
        counterparty_name: r.supplier_name || '—',
        invoice_number: r.invoice_number,
        amount,
        amount_total: Number(r.amount) || 0,
        due_at: due || null,
        has_due: !!due,
        overdue,
        owner_name: r.owner_name || null,
        payment_kind: r.payment_kind || null,
        status: r.status,
        pay_status: r.payment_status || null,
        approved: r.status === 'pending_payment' || r.status === 'paid',
        // V473: в графике оплат должно быть видно, что платим через ОБС и по
        // какому исходящему — бухгалтерия готовит платёжку и письмо в банк
        // именно по этим двум реквизитам.
        payment_source: r.payment_source || 'regular',
        obs_account_name: r.obs_account_name || null,
        obs_letter_number: r.obs_letter_number || null,
      };
    });

    // Группировка по дням — только счета С ДАТОЙ (бессрочные в календарь не лезут).
    const byDay = {};
    for (const it of items) {
      if (!it.due_at) continue;
      const k = it.due_at;
      if (!byDay[k]) byDay[k] = { date: k, count: 0, amount: 0, overdue: false, ids: [] };
      byDay[k].count += 1;
      byDay[k].amount += it.amount;
      byDay[k].ids.push(it.id);
      if (it.overdue) byDay[k].overdue = true;
    }

    // KPI.
    const weekEnd = new Date(today); weekEnd.setDate(weekEnd.getDate() + 7);
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const sum = (arr) => arr.reduce((a, x) => a + x.amount, 0);
    const withDue = items.filter((x) => x.has_due);
    const inRange = (x, a, b) => {
      if (!x.has_due) return false;
      const d = new Date(x.due_at + 'T00:00:00');
      return !Number.isNaN(d.getTime()) && d >= a && d <= b;
    };
    const kpi = {
      overdue: { count: items.filter((x) => x.overdue).length, amount: sum(items.filter((x) => x.overdue)) },
      week: { count: withDue.filter((x) => inRange(x, today, weekEnd)).length, amount: sum(withDue.filter((x) => inRange(x, today, weekEnd))) },
      month: { count: withDue.filter((x) => inRange(x, today, monthEnd)).length, amount: sum(withDue.filter((x) => inRange(x, today, monthEnd))) },
      no_due: { count: items.filter((x) => !x.has_due).length, amount: sum(items.filter((x) => !x.has_due)) },
      total: { count: items.length, amount: sum(items) }
    };

    return {
      from, to, today: iso(today),
      approved_only: approvedOnly,
      items, byDay: Object.values(byDay).sort((a, b) => a.date.localeCompare(b.date)),
      kpi
    };
  });


  const RECON_ROLES = new Set(['BUH', 'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'DIRECTOR', 'OFFICE_MANAGER']);

  /** Настройки регламента актов (не хардкод). */
  async function reconSettings() {
    const keys = ['doc_recon_quarter_deadline_day', 'doc_recon_year_deadline'];
    const { rows } = await db.query(`SELECT key, value_json FROM settings WHERE key = ANY($1::text[])`, [keys]);
    const m = {};
    for (const r of rows) {
      let v = r.value_json;
      try { v = JSON.parse(v); } catch (_) { /* строка как есть */ }
      m[r.key] = v;
    }
    return {
      quarterDay: parseInt(m.doc_recon_quarter_deadline_day, 10) || 10,
      yearDeadline: (typeof m.doc_recon_year_deadline === 'string' && m.doc_recon_year_deadline) || '01-15'
    };
  }

  /** Список актов: план (по контрагентам с оборотами за период) + сохранённые. */
  fastify.get('/reconciliation', auth, async (req) => {
    const q = req.query || {};
    const year = parseInt(q.year, 10) || new Date().getFullYear();
    const quarter = parseInt(q.quarter, 10) || 0;
    const cfg = await reconSettings();
    // FAIL-3 (верификатор 17.10): сохранённые акты содержат balance_rub и
    // file_url подписанного файла — их видят ТОЛЬКО привилегированные роли
    // (как и деталь). Раньше SELECT * отдавал чужой акт любому PM.
    const canSeeSaved = canUseScopeAll(req.user.role);
    let saved = [];
    if (canSeeSaved) {
      const sRes = await db.query(
        `SELECT * FROM doc_reconciliation_acts WHERE period_year=$1 AND period_quarter=$2 ORDER BY due_at NULLS LAST`,
        [year, quarter]);
      saved = sRes.rows;
    }
    // Кандидаты: контрагенты с документами (оплата/услуга) за период.
    const { from, to } = reconSvc.periodRange(year, quarter);
    const p = [from, to];
    // ВАЖНО (найдено 17.10 при проверке в браузере): акт сверки — бухгалтерская
    // функция по КОНТРАГЕНТУ, а не личный список. С scope='mine' бухгалтер видел
    // ПУСТОЙ список (строки заведены не им), хотя в детали суммы были. Для
    // привилегированных — всегда period целиком, как уже сделано в /detail.
    const listScope = canUseScopeAll(req.user.role) ? 'all' : (q.scope || 'mine');
    const vis = visibilitySql(p, req.user.role, req.user.id, { scope: listScope });
    // Кандидаты по ИНН.
    //
    // Счётчики способа получения (ЭДО / скан / оригинал) считаются в том же
    // агрегате ниже — раньше это была отдельная константа CH_SQL.
    //
    // ВАЖНО (найдено 11.11.2026 на проде): `receive_channel` заполняли руками и
    // вразнобой — кроме 'edo' живут 'эдо' (18 счетов), 'оригинал' (2),
    // 'manual' (2). Точное сравнение с 'edo' теряло этих контрагентов: акт
    // получал «канал не задан», хотя по факту бумага/ЭДО известны. Поэтому
    // нормализуем в SQL: lower + срез пробелов.
    // ОДИН агрегат вместо двух запросов (было: «по ИНН» + «по имени» → склейка
    // в JS). Дефект старой схемы (найден 11.11.2026 по жалобе заказчика «вижу
    // акты сверки и написано требуется запросить»): у одного контрагента
    // появлялось ДВА акта — 7 счетов без ИНН давали строку по имени, а счета
    // с ИНН — отдельную строку по ИНН. Пример с прода: «ООО «ВсеИнструменты.ру»»
    // 7 счетов без ИНН + те же 3 счета с ИНН 7722753969 → два акта, две суммы,
    // у одного из них «канал?», хотя у второго ЭДО.
    //
    // Правило склейки (осторожное, чтобы НЕ слепить разные юрлица):
    //   • есть ИНН                    → группа по ИНН (как было);
    //   • ИНН пуст, а у этого имени
    //     в периоде РОВНО один ИНН    → приклеиваем к нему (частая ситуация:
    //                                   счёт пришёл без ИНН, но контрагент
    //                                   в базе известен);
    //   • ИНН пуст и имён-тёзок
    //     несколько (разные ИНН)      → оставляем отдельной группой по имени:
    //                                   слепить два разных ООО нельзя.
    // Имя нормализуем (кавычки, регистр, пробелы), иначе «ООО «X»» и «ООО "X"»
    // снова разъедутся.
    const NAME_KEY_SQL = `lower(btrim(regexp_replace(COALESCE(d.counterparty_name,''), '["«»]', '', 'g')))`;
    const { rows: cands } = await db.query(
      `WITH base AS (
         SELECT d.counterparty_name,
                d.amount_gross,
                d.pay_status,
                d.receive_channel,
                NULLIF(btrim(COALESCE(d.counterparty_inn,'')), '') AS inn,
                ${NAME_KEY_SQL} AS name_key
           FROM doc_registry d
          WHERE d.deleted_at IS NULL AND d.dir='in'
            AND COALESCE(d.invoice_date, d.service_done_at) BETWEEN $1::date AND $2::date
            AND (d.pay_status IN ('paid','n_a') OR d.service_done_at IS NOT NULL)${vis}
            AND COALESCE(btrim(d.counterparty_name),'') <> ''
       ),
       by_name AS (
         SELECT name_key,
                count(DISTINCT inn) AS inn_variants,
                max(inn)            AS the_inn
           FROM base GROUP BY name_key
       ),
       keyed AS (
         SELECT b.*,
                CASE WHEN b.inn IS NOT NULL THEN 'inn:' || b.inn
                     WHEN n.inn_variants = 1 THEN 'inn:' || n.the_inn
                     ELSE 'name:' || b.name_key END AS grp
           FROM base b JOIN by_name n ON n.name_key = b.name_key
       )
       SELECT CASE WHEN grp LIKE 'inn:%' THEN substr(grp, 5) ELSE NULL END AS inn,
              max(counterparty_name) AS name,
              count(*)::int AS docs,
              sum(amount_gross)::numeric AS amount,
              /* D-577: оплаченная сумма — по факту денег, а не бинарным
                 «paid/n_a». Иначе счёт, оплаченный на 50 %, в акте сверки
                 выглядел бы либо полностью неоплаченным, либо полностью
                 оплаченным, и баланс с контрагентом разошёлся бы. */
              sum(CASE WHEN pay_status IN ('paid','n_a') THEN amount_gross
                       WHEN pay_status = 'partial' THEN COALESCE(paid_amount, 0)
                       ELSE 0 END)::numeric AS paid_sum,
              count(*) FILTER (WHERE lower(btrim(COALESCE(receive_channel,''))) IN ('edo','эдо'))::int AS edo_n,
              count(*) FILTER (WHERE lower(btrim(COALESCE(receive_channel,''))) IN ('scan','original','скан','оригинал'))::int AS paper_n,
              count(*) FILTER (WHERE lower(btrim(COALESCE(receive_channel,''))) <> '')::int AS ch_n
         FROM keyed GROUP BY grp
        ORDER BY 3 DESC NULLS LAST LIMIT 500`,
      p
    ).catch(() => ({ rows: [] }));
    // Сумма взаимозачётов по актам периода — чтобы баланс в СПИСКЕ совпадал
    // с балансом в детали (раньше в списке стояло «—», а внутри были суммы).
    const adjByInn = new Map();
    const adjByName = new Map();
    for (const s of saved) {
      const list = Array.isArray(s.manual_adjustments) ? s.manual_adjustments : [];
      const sum = list.reduce((a, x) => a + (Number(x && x.amount) || 0), 0);
      if (s.counterparty_inn) adjByInn.set(s.counterparty_inn, Math.round(sum * 100) / 100);
      else if (s.counterparty_name) adjByName.set(String(s.counterparty_name).trim().toLowerCase(), Math.round(sum * 100) / 100);
    }
    const byKey = new Map();
    // Нормализация имени — та же, что в SQL (кавычки, регистр, пробелы). Нужна,
    // чтобы сохранённый акт находился по кандидату: раньше «ООО «X»» и
    // «ООО "X"» давали разные ключи → акт терялся и в списке снова появлялось
    // «требуется запросить», хотя акт уже есть.
    const nameKey = (v) => String(v || '').toLowerCase().replace(/["«»]/g, '').trim();
    for (const c of cands) {
      const paidSum = Number(c.paid_sum) || 0;
      const docsSum = Number(c.amount) || 0;
      // Ключ: при наличии ИНН — по ИНН, иначе по нормализованному имени (как в saved).
      const key = c.inn ? c.inn : ('name:' + nameKey(c.name));
      const adj = adjByInn.get(c.inn) || adjByName.get(nameKey(c.name)) || 0;
      byKey.set(key, {
        inn: c.inn || null, name: c.name, docs: c.docs, amount: docsSum, paid_sum: paidSum,
        balance_rub: Math.round((paidSum - docsSum + adj) * 100) / 100,
        due_at: reconSvc.periodDeadline(year, quarter, cfg),
        status: null, received_at: null,
        // V483: распределение способа получения закрывающих за период.
        // Считается в том же агрегате SQL — см. комментарий у NAME_KEY_SQL.
        channel_stats: {
          edo: Number(c.edo_n) || 0,
          paper: Number(c.paper_n) || 0,
          defined: Number(c.ch_n) || 0
        }
      });
    }
    for (const s of saved) {
      const k = s.counterparty_inn || ('name:' + nameKey(s.counterparty_name));
      const cur = byKey.get(k) || {
        inn: s.counterparty_inn, name: s.counterparty_name, docs: 0, amount: 0, paid_sum: 0,
        balance_rub: Math.round((adjByName.get(String(s.counterparty_name || '').trim().toLowerCase()) || 0) * 100) / 100,
        channel_stats: { edo: 0, paper: 0, defined: 0 }
      };
      cur.due_at = s.due_at || cur.due_at;
      cur.status = s.status; cur.received_at = s.received_at;
      // V483: комментарий акта и ручной выбор канала. Раньше список их вообще
      // не отдавал — бухгалтерия видела «пусто», хотя в детали текст был.
      cur.comment = s.comment || null;
      cur.receive_channel_override = s.receive_channel || 'auto';
      // file_url отдаём флагом (есть/нет) + имя файла; сам файл — через ACL-прокси по act_id,
      // прямые /uploads/ не авторизованы (см. /reconciliation/:id/file).
      cur.has_file = !!s.file_url;
      cur.file_name = (s.file_meta && s.file_meta.name) || null;
      cur.adjustments_count = Array.isArray(s.manual_adjustments) ? s.manual_adjustments.length : 0;
      cur.act_id = s.id;
      byKey.set(k, cur);
    }
    // V483: итоговый способ подписания акта. Приоритет:
    //   1) ручной выбор бухгалтерии (act.receive_channel <> 'auto');
    //   2) авто: > 50 % счетов периода получены по ЭДО → 'edo';
    //   3) канал нигде не заполнен → 'unknown' («канал не задан»), НЕ «оригинал»:
    //      утверждать про бумагу без единого факта — выдумка;
    //   4) иначе 'original'.
    // Функция вынесена наружу, чтобы её же использовать в /detail.
    for (const cur of byKey.values()) {
      const st = cur.channel_stats || { edo: 0, paper: 0, defined: 0 };
      const ov = String(cur.receive_channel_override || 'auto');
      cur.receive_channel = (ov && ov !== 'auto')
        ? ov
        : (st.defined === 0 ? 'unknown' : (st.edo * 2 > st.defined ? 'edo' : 'original'));
      cur.receive_channel_auto = !(ov && ov !== 'auto');
    }
    return {
      period: { year, quarter, ...reconSvc.periodRange(year, quarter) },
      due_at: reconSvc.periodDeadline(year, quarter, cfg),
      items: Array.from(byKey.values())
    };
  });

  /** Детальная сверка по контрагенту: документы + баланс. */
  fastify.get('/reconciliation/detail', auth, async (req) => {
    const q = req.query || {};
    const year = parseInt(q.year, 10) || new Date().getFullYear();
    const quarter = parseInt(q.quarter, 10) || 0;
    // Верификатор 17.10: деталь ДОЛЖНА уважать матрицу видимости — иначе PM
    // получал обороты по чужим контрагентам (утечка сумм до ~5 млн ₽).
    // Для привилегированных (BUH/ADMIN/директора) акт сверки — бухгалтерская
    // функция по КОНТРАГЕНТУ, а не личный список: они видят период целиком
    // (scope='all'). Не-привилегированные (PM/PROC/TO/WAREHOUSE) остаются
    // ограничены своей матрицей независимо от scope.
    const reconScope = canUseScopeAll(req.user.role) ? 'all' : (q.scope || 'mine');
    // act_id (если акт уже сохранён) — чтобы учесть взаимозачёты в балансе.
    // V483: ищем по ИНН, а если его нет — по НОРМАЛИЗОВАННОМУ имени (кавычки,
    // регистр). Раньше сравнение было точным: акт, сохранённый как «ООО "X"»,
    // не находился для «ООО «X»» — деталь показывала пустой комментарий и
    // «канал не задан», хотя акт есть. Тот же нормализатор, что в списке.
    let actId = null;
    if (q.inn) {
      const a = await db.query(`SELECT id FROM doc_reconciliation_acts WHERE counterparty_inn=$1 AND period_year=$2 AND period_quarter=$3`, [q.inn, year, quarter]).catch(() => ({ rows: [] }));
      actId = a.rows[0] ? a.rows[0].id : null;
    }
    if (!actId && q.name) {
      const a = await db.query(
        `SELECT id FROM doc_reconciliation_acts
          WHERE lower(btrim(regexp_replace(COALESCE(counterparty_name,''), '["«»]', '', 'g')))
                = lower(btrim(regexp_replace($1::text, '["«»]', '', 'g')))
            AND period_year=$2 AND period_quarter=$3`,
        [String(q.name), year, quarter]).catch(() => ({ rows: [] }));
      actId = a.rows[0] ? a.rows[0].id : null;
    }
    const detail = await reconSvc.buildReconciliation(db, {
      inn: q.inn || null, name: q.name || null, year, quarter, actId,
      role: req.user.role, userId: req.user.id, scope: reconScope
    });
    const cfg = await reconSettings();
    // Флаг наличия файла акта + имя — для кнопки скачивания (сам файл через ACL).
    let has_file = false; let file_name = null;
    let actComment = null; let actChannel = 'auto';
    if (actId) {
      const fm = await db.query(
        `SELECT file_url, file_meta, comment, receive_channel FROM doc_reconciliation_acts WHERE id=$1`,
        [actId]).catch(() => ({ rows: [] }));
      if (fm.rows[0]) {
        actComment = fm.rows[0].comment || null;
        actChannel = fm.rows[0].receive_channel || 'auto';
        if (fm.rows[0].file_url) {
          has_file = true;
          file_name = (fm.rows[0].file_meta && fm.rows[0].file_meta.name) || null;
        }
      }
    }
    // V483: способ подписания АКТА. Считаем тем же правилом, что и в списке
    // (/reconciliation): ручной выбор > авто по большинству счетов контрагента
    // за период > 'unknown', если канал нигде не заполнен. Иначе бухгалтерия
    // видела бы в списке «ЭДО», а в детали — другое.
    let channelStats = { edo: 0, paper: 0, defined: 0 };
    try {
      // Те же условия периода/видимости, что в списке кандидатов.
      const { from, to } = reconSvc.periodRange(year, quarter);
      const cp = [from, to];
      // V483: группа контрагента — как в списке. Если ИНН известен, берём счета
      // И ПО ИНН, И по этому имени без ИНН (их склеивает список) — иначе канал в
      // детали считался бы только по счетам с ИНН, а в списке — по всем, и
      // плашки «ЭДО»/«оригинал» расходились бы.
      let filt = '';
      if (q.inn) {
        cp.push(q.inn);
        filt = ` AND (d.counterparty_inn = $${cp.length} OR (NULLIF(btrim(COALESCE(d.counterparty_inn,'')),'') IS NULL
                   AND lower(btrim(regexp_replace(COALESCE(d.counterparty_name,''), '["«»]', '', 'g')))
                       = (SELECT min(lower(btrim(regexp_replace(COALESCE(counterparty_name,''), '["«»]', '', 'g'))))
                            FROM doc_registry WHERE counterparty_inn = $${cp.length})))`;
      } else if (q.name) {
        cp.push(String(q.name));
        filt = ` AND lower(btrim(regexp_replace(COALESCE(d.counterparty_name,''), '["«»]', '', 'g')))
                   = lower(btrim(regexp_replace($${cp.length}::text, '["«»]', '', 'g')))`;
      }
      const r = await db.query(
        `SELECT count(*) FILTER (WHERE lower(btrim(COALESCE(d.receive_channel,''))) IN ('edo','эдо'))::int AS edo_n,
                count(*) FILTER (WHERE lower(btrim(COALESCE(d.receive_channel,''))) IN ('scan','original','скан','оригинал'))::int AS paper_n,
                count(*) FILTER (WHERE lower(btrim(COALESCE(d.receive_channel,''))) <> '')::int AS ch_n
           FROM doc_registry d
          WHERE d.deleted_at IS NULL AND d.dir='in'
            AND COALESCE(d.invoice_date, d.service_done_at) BETWEEN $1::date AND $2::date${filt}`,
        cp).catch(() => ({ rows: [] }));
      if (r.rows[0]) {
        channelStats = {
          edo: Number(r.rows[0].edo_n) || 0,
          paper: Number(r.rows[0].paper_n) || 0,
          defined: Number(r.rows[0].ch_n) || 0
        };
      }
    } catch (_) { /* статистика канала — не блокер детали */ }
    const receiveChannel = (actChannel && actChannel !== 'auto')
      ? actChannel
      : (channelStats.defined === 0 ? 'unknown'
        : (channelStats.edo * 2 > channelStats.defined ? 'edo' : 'original'));
    return {
      ...detail, act_id: actId, has_file, file_name,
      comment: actComment,
      receive_channel: receiveChannel,
      receive_channel_override: actChannel || 'auto',
      receive_channel_stats: channelStats,
      due_at: reconSvc.periodDeadline(year, quarter, cfg)
    };
  });

  /** Отметить «запрошен» / «получен» + приложить файл от контрагента. */
  fastify.post('/reconciliation/status', auth, async (req, reply) => {
    if (!RECON_ROLES.has(String(req.user.role || '').toUpperCase())) {
      return reply.code(403).send({ error: 'Доступно бухгалтерии, офису и директорам' });
    }
    const b = req.body || {};
    const year = parseInt(b.year, 10); const quarter = parseInt(b.quarter, 10) || 0;
    if (!year) return reply.code(400).send({ error: 'year обязателен' });
    const status = ['planned', 'requested', 'received', 'overdue'].includes(b.status) ? b.status : 'requested';
    const inn = b.inn || null;
    const name = b.name || null;
    if (!inn && !name) return reply.code(400).send({ error: 'inn или name обязательны' });
    const cfg = await reconSettings();
    const dueAt = reconSvc.periodDeadline(year, quarter, cfg);
    // upsert по уникальному ключу (ИНН либо нормализованное имя)
    const existing = await db.query(
      inn
        ? `SELECT id FROM doc_reconciliation_acts WHERE counterparty_inn=$1 AND period_year=$2 AND period_quarter=$3`
        : `SELECT id FROM doc_reconciliation_acts WHERE lower(trim(counterparty_name))=$1 AND period_year=$2 AND period_quarter=$3`,
      [inn || String(name).trim().toLowerCase(), year, quarter]);
    // V483 (дефект, найден 10.11.2026): раньше этот обработчик ЗАТИРАЛ данные
    // акта при каждом нажатии «Запросить»/«Получен»:
    //   • `comment: sanitizeText(String(b.comment || ''))` — фронт комментарий не
    //     передаёт вовсе, значит в базе оставалась пустая строка: текст, который
    //     бухгалтерия написала, молча исчезал;
    //   • `file_url: b.file_url ? … : null` — то же с загруженным файлом акта:
    //     нажатие «получен» второй раз обнуляло ссылку на сам акт;
    //   • `received_at: status==='received' ? … : null` — повторное «запрошен»
    //     стирало дату получения, то есть отменяло факт получения;
    //   • `requested_at` перезаписывался текущей датой даже при «получен».
    // Теперь собираем ТОЛЬКО переданные ключи, а даты не откатываем назад.
    const fields = {
      counterparty_inn: inn, counterparty_name: name, period_year: year, period_quarter: quarter,
      due_at: dueAt, status
    };
    if (status === 'received') {
      // Получение фиксируем один раз: повторное нажатие не сдвигает дату.
      fields.received_at = new Date().toISOString();
      fields.received_by = req.user.id;
    }
    // file_url принимаем ТОЛЬКО если он безопасен (внутри uploads). Иначе
    // значение вида `uploads/../.env` отравило бы базу и дало чтение
    // произвольных файлов при скачивании. Не передан ключ — не трогаем вовсе.
    if (b.file_url !== undefined) {
      fields.file_url = b.file_url
        ? (() => { const p = safeUploadPath(b.file_url); return p ? normPath(b.file_url) : null; })()
        : null;
    }
    // Комментарий правим только если ключ реально пришёл в теле.
    if (b.comment !== undefined) {
      fields.comment = sanitizeText(String(b.comment || ''), 2000);
    }
    // requested_at — дата ПЕРВОГО запроса; повторные нажатия её не сдвигают.
    if (!existing.rows[0] || status !== 'received') {
      if (b.requested_at) fields.requested_at = b.requested_at;
      else if (!existing.rows[0]) fields.requested_at = new Date().toISOString().slice(0, 10);
      fields.requested_by = req.user.id;
    }
    let actId;
    if (existing.rows[0]) {
      const set = Object.keys(fields).map((k, i) => `${k}=$${i + 1}`).join(', ');
      const { rows } = await db.query(
        `UPDATE doc_reconciliation_acts SET ${set}, updated_at=NOW() WHERE id=$${Object.keys(fields).length + 1} RETURNING *`,
        [...Object.values(fields), existing.rows[0].id]);
      actId = rows[0].id;
    } else {
      const cols = Object.keys(fields);
      const { rows } = await db.query(
        `INSERT INTO doc_reconciliation_acts (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`,
        Object.values(fields));
      actId = rows[0].id;
    }
    await audit(db, actId, req.user.id, 'recon_' + status, { inn, name, year, quarter });
    // A2 (светофор по актам): поле recon_due_at в doc_registry до этого НИКТО не
    // заполнял — ветка «акт не получен → красный/жёлтый» в doc-traffic.js была мёртвой.
    // Теперь при запросе акта помечаем документы контрагента за период: срок + запрос.
    // При получении — снимаем срок (акт закрыт). Это делает светофор живым.
    try {
      const { from, to } = reconSvc.periodRange(year, quarter);
      const mp = [from, to];
      let mw = `deleted_at IS NULL AND dir='in'
        AND COALESCE(invoice_date, service_done_at) BETWEEN $1::date AND $2::date`;
      if (inn) { mp.push(inn); mw += ` AND counterparty_inn=$${mp.length}`; }
      else { mp.push(String(name).trim().toLowerCase()); mw += ` AND lower(trim(counterparty_name))=$${mp.length}`; }
      if (status === 'received') {
        await db.query(
          `UPDATE doc_registry SET recon_received_at=CURRENT_DATE, recon_due_at=NULL, updated_at=NOW()
            WHERE ${mw} AND (recon_received_at IS NULL OR recon_received_at < CURRENT_DATE)`, mp);
      } else {
        mp.push(dueAt);
        await db.query(
          `UPDATE doc_registry SET recon_due_at=$${mp.length}::date,
             recon_requested_at=COALESCE(recon_requested_at, CURRENT_DATE), updated_at=NOW()
            WHERE ${mw} AND recon_received_at IS NULL`, mp);
      }
    } catch (e) {
      fastify.log.warn('[doc-registry] recon traffic mark: ' + (e && e.message));
    }
    return { ok: true, act_id: actId, status };
  });

  /**
   * V483: комментарий и способ подписания АКТа сверки.
   *
   * ЗАЧЕМ отдельный роут. `POST /reconciliation/status` меняет ЖИЗНЕННЫЙ ЦИКЛ
   * акта (запрошен/получен) и трогает светофор по документам — для правки
   * заметки это слишком много прав. Здесь только два поля: `comment` и
   * `receive_channel`; статус, файл и даты не касаемся.
   *
   * body: { inn?, name?, year, quarter, comment?, receive_channel? }
   *   receive_channel: 'auto' | 'edo' | 'scan' | 'original'
   *   'auto' — вернуть автоопределение по большинству счетов контрагента.
   *
   * Активно НЕ создаёт акт без need: если акта нет, а пришёл только комментарий
   * (или канал) — создаём запись, иначе писать некуда. Статус у новой записи
   * остаётся 'planned': написать заметку ≠ запросить акт.
   */
  fastify.post('/reconciliation/comment', auth, async (req, reply) => {
    if (!RECON_ROLES.has(String(req.user.role || '').toUpperCase())) {
      return reply.code(403).send({ error: 'Доступно бухгалтерии, офису и директорам' });
    }
    const b = req.body || {};
    const year = parseInt(b.year, 10);
    const quarter = parseInt(b.quarter, 10) || 0;
    if (!year) return reply.code(400).send({ error: 'year обязателен' });
    const inn = b.inn || null;
    const name = b.name || null;
    if (!inn && !name) return reply.code(400).send({ error: 'inn или name обязательны' });

    const fields = {
      counterparty_inn: inn,
      counterparty_name: name,
      period_year: year,
      period_quarter: quarter
    };
    if (b.comment !== undefined) {
      // Пустая строка — законное значение: «стёрли заметку».
      fields.comment = sanitizeText(String(b.comment || ''), 2000);
    }
    if (b.receive_channel !== undefined) {
      const ch = String(b.receive_channel || '').toLowerCase();
      if (!['auto', 'edo', 'scan', 'original'].includes(ch)) {
        return reply.code(400).send({ error: "receive_channel: 'auto' | 'edo' | 'scan' | 'original'" });
      }
      fields.receive_channel = ch;
    }
    if (fields.comment === undefined && fields.receive_channel === undefined) {
      return reply.code(400).send({ error: 'Нечего сохранять: нужен comment или receive_channel' });
    }

    const existing = await db.query(
      inn
        ? `SELECT id FROM doc_reconciliation_acts WHERE counterparty_inn=$1 AND period_year=$2 AND period_quarter=$3`
        : `SELECT id FROM doc_reconciliation_acts WHERE lower(trim(counterparty_name))=$1 AND period_year=$2 AND period_quarter=$3`,
      [inn || String(name).trim().toLowerCase(), year, quarter]);

    let actId;
    if (existing.rows[0]) {
      const keys = Object.keys(fields);
      const set = keys.map((k, i) => `${k}=$${i + 1}`).join(', ');
      const { rows } = await db.query(
        `UPDATE doc_reconciliation_acts SET ${set}, updated_at=NOW()
          WHERE id=$${keys.length + 1} RETURNING id, comment, receive_channel`,
        [...Object.values(fields), existing.rows[0].id]);
      actId = rows[0].id;
      return { ok: true, act_id: actId, comment: rows[0].comment, receive_channel: rows[0].receive_channel };
    }

    // Акта ещё нет: создаём со статусом 'planned'. Срок и requested_* НЕ ставим —
    // заметка не означает, что акт запрошен у контрагента.
    const insCols = [...Object.keys(fields), 'status', 'receive_channel'];
    const insVals = [...Object.values(fields), 'planned', fields.receive_channel || 'auto'];
    const { rows } = await db.query(
      `INSERT INTO doc_reconciliation_acts (${insCols.join(',')}, created_at, updated_at)
       VALUES (${insVals.map((_, i) => `$${i + 1}`).join(',')}, NOW(), NOW())
       RETURNING id, comment, receive_channel`,
      insVals);
    actId = rows[0].id;
    await audit(db, actId, req.user.id, 'recon_note', { inn, name, year, quarter });
    return { ok: true, act_id: actId, comment: rows[0].comment, receive_channel: rows[0].receive_channel };
  });

  /**
   * Загрузка файла акта от контрагента (бухгалтерия).
   * Безопасность — класс D-220: расширение из белого списка (не из имени клиента),
   * лимит размера, файл кладём в uploads/doc-hub/, раздаём только через ACL-прокси.
   */
  fastify.post('/reconciliation/file', auth, async (req, reply) => {
    if (!RECON_ROLES.has(String(req.user.role || '').toUpperCase())) {
      return reply.code(403).send({ error: 'Загружать акт может бухгалтерия, офис и директора' });
    }
    const b = {};
    let filePart = null;
    if (typeof req.isMultipart === 'function' && req.isMultipart()) {
      for await (const part of req.parts()) {
        if (part.type === 'file' && !filePart) {
          filePart = { buffer: await part.toBuffer(), filename: part.filename, mimetype: part.mimetype };
        } else if (part.fieldname) b[part.fieldname] = part.value;
      }
    } else {
      Object.assign(b, req.body || {});
    }
    const year = parseInt(b.year, 10);
    const quarter = parseInt(b.quarter, 10) || 0;
    const inn = b.inn || null;
    const name = b.name || null;
    if (!year) return reply.code(400).send({ error: 'year обязателен' });
    if (!inn && !name) return reply.code(400).send({ error: 'inn или name обязательны' });
    if (!filePart || !filePart.buffer) return reply.code(400).send({ error: 'Файл не загружен' });
    if (filePart.buffer.length > 20 * 1024 * 1024) return reply.code(413).send({ error: 'Файл больше 20 МБ' });

    const { safeStoredExt, safeContentType } = require('../lib/upload-ext');
    const ext = safeStoredExt(filePart.mimetype, filePart.filename, { allow: 'doc' });
    if (!ext) return reply.code(415).send({ error: 'Недопустимый тип файла' });

    const dir = reconPrivateDir();
    await fsp.mkdir(dir, { recursive: true }, { mode: 0o700 });
    const fname = `recon_${year}_${quarter || 'y'}_${randomUUID()}${ext}`;
    await fsp.writeFile(path.join(dir, fname), filePart.buffer, { mode: 0o600 });
    // Путь храним БЕЗ публичного префикса uploads/ — файл вне статики; ACL-роут
    // собирает путь через safeUploadPath и знает про private/recon.
    const url = `${PRIVATE_UPLOAD_SUBDIR}/${RECON_SUBDIR}/${fname}`;

    const cfg = await reconSettings();
    const dueAt = reconSvc.periodDeadline(year, quarter, cfg);
    const fileMeta = {
      name: String(b.name_file || filePart.filename || fname).replace(/[<>"'`]/g, '').slice(0, 200),
      size: filePart.buffer.length,
      mimetype: safeContentType(ext, filePart.mimetype),
      uploaded_at: new Date().toISOString(),
      by: req.user.id
    };
    {
      const existing = await db.query(
        inn
          ? `SELECT id FROM doc_reconciliation_acts WHERE counterparty_inn=$1 AND period_year=$2 AND period_quarter=$3`
          : `SELECT id FROM doc_reconciliation_acts WHERE lower(trim(counterparty_name))=$1 AND period_year=$2 AND period_quarter=$3`,
        [inn || String(name).trim().toLowerCase(), year, quarter]);
      let actId;
      if (existing.rows[0]) {
        const { rows } = await db.query(
          `UPDATE doc_reconciliation_acts
              SET file_url=$2, file_meta=$3::jsonb, status='received', received_at=NOW(), received_by=$4, updated_at=NOW()
            WHERE id=$1 RETURNING *`,
          [existing.rows[0].id, url, JSON.stringify(fileMeta), req.user.id]);
        actId = rows[0].id;
      } else {
        const { rows } = await db.query(
          `INSERT INTO doc_reconciliation_acts
             (counterparty_inn, counterparty_name, period_year, period_quarter, due_at,
              status, file_url, file_meta, received_at, received_by)
           VALUES ($1,$2,$3,$4,$5::date,'received',$6,$7::jsonb,NOW(),$8) RETURNING *`,
          [inn, name, year, quarter, dueAt, url, JSON.stringify(fileMeta), req.user.id]);
        actId = rows[0].id;
      }
      // Светофор: помечаем получение акта на всех документах контрагента за период,
      // чтобы просрочка акта исчезла из красных строк (поле читает doc-traffic.js).
      const { from, to } = reconSvc.periodRange(year, quarter);
      const markParams = [from, to];
      let markWhere = `deleted_at IS NULL AND dir='in' AND COALESCE(invoice_date, service_done_at) BETWEEN $1::date AND $2::date`;
      if (inn) { markParams.push(inn); markWhere += ` AND counterparty_inn=$${markParams.length}`; }
      else { markParams.push(String(name).trim().toLowerCase()); markWhere += ` AND lower(trim(counterparty_name))=$${markParams.length}`; }
      await db.query(
        `UPDATE doc_registry SET recon_received_at=CURRENT_DATE, recon_due_at=NULL, updated_at=NOW()
          WHERE ${markWhere} AND (recon_received_at IS NULL OR recon_received_at < CURRENT_DATE)`,
        markParams).catch(() => {});
      await audit(db, actId, req.user.id, 'recon_file_upload', { year, quarter, inn, name, size: fileMeta.size });
      return { ok: true, act_id: actId, file_url: url, file_name: fileMeta.name, status: 'received' };
    }
  });

  /** Скачивание файла акта — только через ACL (прямой /uploads/ не авторизован). */
  fastify.get('/reconciliation/:id/file', auth, async (req, reply) => {
    if (!RECON_ROLES.has(String(req.user.role || '').toUpperCase())) {
      return reply.code(403).send({ error: 'Файл акта доступен бухгалтерии, офису и директорам' });
    }
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    const { rows } = await db.query(`SELECT file_url, file_meta, counterparty_name FROM doc_reconciliation_acts WHERE id=$1`, [id]);
    if (!rows[0] || !rows[0].file_url) return reply.code(404).send({ error: 'Файл не найден' });
    // P0 (верификатор 17.10.2026): path traversal. Раньше путь склеивался напрямую,
    // и file_url вида `uploads/../.env` читал ЛЮБОЙ файл от имени бухгалтера
    // (JWT_SECRET, DB_PASSWORD…). Теперь: resolve + проверка границы каталога.
    // Файлы актов лежат в приватном private/recon (вне статики) — ограничиваем и им.
    const fsPath = safeUploadPath(rows[0].file_url, { subdir: path.join(PRIVATE_UPLOAD_SUBDIR, RECON_SUBDIR) })
      || safeUploadPath(rows[0].file_url, { subdir: 'doc-hub' })
      || safeUploadPath(rows[0].file_url);
    if (!fsPath) return reply.code(400).send({ error: 'Недопустимый путь к файлу' });
    if (!fs.existsSync(fsPath)) return reply.code(404).send({ error: 'Файл отсутствует на диске' });
    const ext = path.extname(fsPath).toLowerCase();
    const { safeContentType } = require('../lib/upload-ext');
    const ct = safeContentType(ext, null);
    const name = (rows[0].file_meta && rows[0].file_meta.name) || path.basename(fsPath);
    reply.header('Content-Type', ct);
    reply.header('Content-Disposition', `${ct === 'application/octet-stream' ? 'attachment' : 'inline'}; filename="${encodeURIComponent(name)}"`);
    return reply.send(fs.createReadStream(fsPath));
  });

  /**
   * Взаимозачёты акта (manual_adjustments): добавить/удалить ручную корректировку.
   * Влияет на баланс: Σ оплат − Σ документов + Σ корректировок.
   */
  fastify.post('/reconciliation/adjustment', auth, async (req, reply) => {
    if (!RECON_ROLES.has(String(req.user.role || '').toUpperCase())) {
      return reply.code(403).send({ error: 'Взаимозачёты ведёт бухгалтерия, офис и директора' });
    }
    const b = req.body || {};
    const year = parseInt(b.year, 10);
    const quarter = parseInt(b.quarter, 10) || 0;
    const inn = b.inn || null;
    const name = b.name || null;
    const actIdIn = parseInt(b.act_id, 10);
    // Находим акт: по переданному id либо по контрагенту+периоду. Если акта ещё
    // нет, а бухгалтер добавляет взаимозачёт — акт создаём (он и так нужен).
    let actId = Number.isFinite(actIdIn) ? actIdIn : null;
    if (!actId) {
      if (!year || (!inn && !name)) return reply.code(400).send({ error: 'Нужен act_id либо year + inn/name' });
      const cfg = await reconSettings();
      const dueAt = reconSvc.periodDeadline(year, quarter, cfg);
      const found = await db.query(
        inn
          ? `SELECT id FROM doc_reconciliation_acts WHERE counterparty_inn=$1 AND period_year=$2 AND period_quarter=$3`
          : `SELECT id FROM doc_reconciliation_acts WHERE lower(trim(counterparty_name))=$1 AND period_year=$2 AND period_quarter=$3`,
        [inn || String(name).trim().toLowerCase(), year, quarter]);
      actId = found.rows[0] ? found.rows[0].id : (await db.query(
        `INSERT INTO doc_reconciliation_acts (counterparty_inn, counterparty_name, period_year, period_quarter, due_at, status, requested_at, requested_by)
         VALUES ($1,$2,$3,$4,$5::date,'planned',CURRENT_DATE,$6) RETURNING id`,
        [inn, name, year, quarter, dueAt, req.user.id])).rows[0].id;
    }
    const { rows: act } = await db.query(`SELECT id, manual_adjustments FROM doc_reconciliation_acts WHERE id=$1`, [actId]);
    if (!act[0]) return reply.code(404).send({ error: 'Акт не найден' });
    const list = Array.isArray(act[0].manual_adjustments) ? [...act[0].manual_adjustments] : [];
    if (b.remove_at != null) {
      const idx = parseInt(b.remove_at, 10);
      if (!Number.isFinite(idx) || idx < 0 || idx >= list.length) return reply.code(400).send({ error: 'Неверный индекс корректировки' });
      list.splice(idx, 1);
    } else {
      const amount = Number(b.amount);
      if (!Number.isFinite(amount) || amount === 0) return reply.code(400).send({ error: 'amount — ненулевое число' });
      const note = sanitizeText(String(b.note || '').trim(), 500);
      if (!note) return reply.code(400).send({ error: 'Комментарий обязателен: что за взаимозачёт' });
      list.push({ amount: Math.round(amount * 100) / 100, note, at: new Date().toISOString(), by: req.user.id });
    }
    const { rows } = await db.query(
      `UPDATE doc_reconciliation_acts SET manual_adjustments=$2::jsonb, updated_at=NOW() WHERE id=$1 RETURNING *`,
      [actId, JSON.stringify(list)]);
    await audit(db, actId, req.user.id, 'recon_adjustment', { removed: b.remove_at != null });
    return { ok: true, act_id: actId, manual_adjustments: rows[0].manual_adjustments };
  });

  fastify.post('/check-duplicate', auth, async (req) => {
    const hit = await findDup(db, req.body || {});
    if (!hit) return { duplicate: false };
    // N3 (v2, верификатор 16.10): пре-проверка не должна быть оракулом
    // существования чужой строки. Если строка не видна роли — для неё это
    // «дубликата нет»; реальный конфликт всё равно поймает POST/PUT (409,
    // без чужого id) на уровне БД. Иначе перебором пар (поставщик, №) можно
    // узнать, у кого что есть, даже не зная id.
    const visible = await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, hit.id);
    return visible ? { duplicate: true, id: hit.id } : { duplicate: false };
  });

  fastify.post('/export-1c', auth, async (req, reply) => {
    const ids = Array.isArray((req.body || {}).ids)
      ? req.body.ids.map((x) => parseInt(x, 10)).filter((n) => !isNaN(n)) : [];
    const params = [];
    // F2: экспорт обязан уважать видимость (иначе дампит все несвязанные строки любой роли).
    const vis = visibilitySql(params, req.user.role, req.user.id, { scope: req.query && req.query.scope });
    let sql = `SELECT d.id,d.dir,d.invoice_number,d.invoice_date,d.counterparty_name,d.amount_gross,d.amount_net,d.vat_amount,d.work_id,d.onec_id,d.ops_status
               FROM doc_registry d WHERE d.deleted_at IS NULL${vis}`;
    if (ids.length) { params.push(ids); sql += ` AND d.id=ANY($${params.length}::int[])`; }
    else sql += ` AND (d.onec_id IS NULL OR trim(d.onec_id)='')`;
    const { rows } = await db.query(sql + ' ORDER BY d.id', params);
    // S4: CSV formula injection — значения, начинающиеся с =,+,-,@,\t, префиксуем '.
    const esc = (v) => {
      let s = String(v == null ? '' : v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return `"${s.replace(/"/g, '""')}"`;
    };
    const head = 'id;dir;invoice_number;invoice_date;counterparty_name;amount_gross;amount_net;vat_amount;work_id;onec_id;ops_status';
    const body = rows.map((r) =>
      [r.id, r.dir, r.invoice_number, r.invoice_date, r.counterparty_name, r.amount_gross, r.amount_net, r.vat_amount, r.work_id, r.onec_id, r.ops_status].map(esc).join(';')
    );
    const csv = [head, ...body].join('\n');
    reply.header('Content-Type', 'application/json; charset=utf-8');
    return { csv, count: rows.length };
  });

  /**
   * Выгрузка реестра в Excel по форме исходного файла «Реестр счетов 2026»
   * (27 колонок). Работает СТРОГО по текущим фильтрам и берёт ВСЕ совпавшие
   * строки (не только загруженную страницу) — «убрали фильтр → все строки».
   */
  fastify.get('/export-xlsx', auth, async (req, reply) => {
    const { where, params } = buildFilters(req.query || {}, req.user && req.user.id, req.user && req.user.role);
    // 15.12.2026 (Виктор Баринов): выгрузка по ТЕКУЩЕМУ фильтру — те же поля,
    // что видит пользователь в карточке/списке реестра, без файлов. Сортировка —
    // та же, что у списка (sort/order из query), чтобы Excel совпадал с экраном.
    const SORT_COLS = { invoice_date: 'd.invoice_date', created_at: 'd.created_at', id: 'd.id', amount_gross: 'd.amount_gross' };
    const sortRaw = String((req.query || {}).sort || 'invoice_date').toLowerCase();
    const sortCol = SORT_COLS[sortRaw] || SORT_COLS.invoice_date;
    const orderDir = String((req.query || {}).order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const { rows } = await db.query(
      `${JOIN_SQL}${where} ORDER BY ${sortCol} ${orderDir} NULLS LAST, d.id DESC`, params
    );

    const vatLabel = (r) => {
      if (r.has_vat === false) return 'без НДС';
      const rate = r.vat_rate != null ? Number(r.vat_rate) : 0;
      return rate ? Math.round(rate * 100) + '%' : 'без НДС';
    };
    const closArr = (r) => {
      let arr = r.closing_json;
      if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch (_) { arr = []; } }
      return Array.isArray(arr) ? arr : [];
    };
    const clos = (r, field) => {
      const arr = closArr(r);
      if (!arr.length) return '';
      const v = arr[0][field];
      return v == null ? '' : v;
    };
    const iso = (v) => (v ? String(v).slice(0, 10) : null);
    // Человеческий статус — зеркало statusLabel(row) из public/assets/js/doc-hub.js.
    // OP_STATUS_LABELS/statusFromRow в этом модуле нет (были бы ReferenceError).
    const OPS_LABELS = {
      draft: 'Черновик', wait_pay: 'К оплате', paid: 'Оплачен', wait_sf: 'Ждём СФ',
      wait_closing: 'Ждём закрывающие', wh_transfer: 'У склада', out_sent: 'Исходящий',
      done: 'Готово', cancelled: 'Отмена'
    };
    const statusForRow = (r) => {
      if (r.overdue_pay || r.pay_status === 'overdue') return 'Просрочка оплаты';
      if (r.pay_status === 'paid' && Array.isArray(r.closing_json) && r.closing_json.length && !r.is_incomplete) return 'Закрыто';
      if (r.ops_status === 'done' && Array.isArray(r.closing_json) && r.closing_json.length) return 'Закрыто';
      if (r.wh_status === 'to_office') return 'В пути в офис';
      if (r.wh_status === 'await' || r.ops_status === 'wh_transfer') return 'У склада';
      if (r.is_incomplete) return 'Дозаполнить';
      return OPS_LABELS[r.ops_status] || 'В работе';
    };
    const payLabel = (r) => {
      const ps = String(r.pay_status || '').toLowerCase();
      /* D-577: «оплачен частично» — бухгалтерия и директор должны видеть
         остаток, а не слово «Оплачен». Текст с суммой остатка отдаёт
         `partial_label`, здесь — короткая метка для колонки. */
      if (ps === 'partial') {
        const rem = Number(r.remain_amount);
        return Number.isFinite(rem)
          ? `Оплачен частично (остаток ${rem.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₽)`
          : 'Оплачен частично';
      }
      if (ps === 'paid') return 'Оплачен';
      if (ps === 'n_a') return 'Не требуется';
      if (ps === 'approved_by_dir') return 'Согласовано директором';
      if (r.overdue_pay || ps === 'overdue') return 'Просрочка оплаты';
      if (r.payment_invoice_status === 'awaiting_dir') return 'У директора';
      if (r.payment_invoice_status === 'pending_payment') return 'У бухгалтерии';
      if (r.payment_invoice_status === 'rejected' || r.payment_invoice_status === 'rework') return 'Возвращён';
      if (r.dir === 'in' && r.payment_invoice_id) return 'В очереди оплаты';
      return 'Не отправлен';
    };
    const spendLabel = (k) => ({ work: 'Работы', warehouse: 'Склад', office: 'Офис', other: 'Прочее' }[k] || '');
    const moneyStyle = { numFmt: '#,##0.00" ₽"' };

    const HEADERS = [
      '№', 'Направление', 'Статус', 'Статус оплаты', 'Номер счёта', 'Дата счёта',
      'Контрагент', 'ИНН', 'Контрагент — E-mail', 'Контрагент — Телефон',
      'Объект', 'Номер объекта', 'Вид расхода', 'Отдел', 'Договор', 'Дата договора',
      'Сумма с НДС', 'Сумма без НДС', 'НДС', 'Ставка НДС', 'Валюта',
      'Срок оплаты', 'Срок СФ', 'Срок доставки', 'Получение', 'Назначение',
      'На объект Заказчика', 'Собственность АСГАРД', 'Расходники',
      'Ответственный за документы', 'Ответственный за работу (РП)',
      'Способ оплаты', 'ОБС-счёт', 'Оплата', 'Закрывающие документы — Номер',
      'Закрывающие документы — Дата', 'Закрывающие документы — Сумма',
      'Услуга оказана', 'Акт сверки', 'Доставка', 'Комментарий', 'Ссылка на 1С'
    ];
    const yesNo = (b) => (b ? 'да' : '');

    const wb = new ExcelJS.Workbook();
    wb.creator = 'ASGARD CRM';
    const ws = wb.addWorksheet('Реестр счетов', { views: [{ state: 'frozen', ySplit: 2 }] });

    // Титульная строка: понятно, что это и на какую дату.
    ws.mergeCells(1, 1, 1, HEADERS.length);
    const titleCell = ws.getCell(1, 1);
    titleCell.value = `Реестр счетов и документов · ${rows.length} строк · выгружено ${new Date().toLocaleString('ru-RU')}`;
    titleCell.font = { bold: true, size: 12 };
    titleCell.alignment = { vertical: 'middle', horizontal: 'left' };
    ws.getRow(1).height = 22;

    const headRow = ws.addRow(HEADERS);
    headRow.height = 30;
    headRow.eachCell((cell) => {
      cell.font = { bold: true };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3A5F' } };
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFBDC3C7' } },
        bottom: { style: 'thin', color: { argb: 'FFBDC3C7' } },
        left: { style: 'thin', color: { argb: 'FFBDC3C7' } },
        right: { style: 'thin', color: { argb: 'FFBDC3C7' } }
      };
    });

    let rowNo = 0;
    for (const r of rows) {
      rowNo += 1;
      const cl = closArr(r)[0] || {};
      const wsRow = ws.addRow([
        rowNo,
        r.dir === 'out' ? 'исх.' : 'вх.',
        statusForRow(r),
        payLabel(r),
        r.invoice_number || 'б/н',
        iso(r.invoice_date),
        r.counterparty_name || '',
        r.counterparty_inn || '',
        r.counterparty_email || '',
        r.counterparty_phone || '',
        r.work_title || '',
        r.work_number || '',
        spendLabel(r.spend_kind),
        r.dept_code || '',
        r.contract_label || '',
        iso(r.contract_date),
        Number(r.amount_gross) || 0,
        r.amount_net != null ? Number(r.amount_net) : null,
        r.vat_amount != null ? Number(r.vat_amount) : null,
        vatLabel(r),
        r.currency || 'RUB',
        iso(r.payment_due_at),
        iso(r.sf_due_at),
        iso(r.delivery_due_at),
        r.receive_channel || '',
        [yesNo(r.purpose_customer), yesNo(r.purpose_asgard), yesNo(r.purpose_consumables)].join(' / '),
        yesNo(r.purpose_customer),
        yesNo(r.purpose_asgard),
        yesNo(r.purpose_consumables),
        r.doc_owner_name || '',
        r.pm_name || '',
        r.payment_source === 'obs'
          ? ('ОБС' + (r.obs_account_name ? ' — ' + r.obs_account_name : ''))
          : (r.payment_source === 'regular' ? 'Расчётный счёт' : ''),
        r.obs_account_name || '',
        (r.pp_number || r.pp_date)
          ? ('ПП' + (r.pp_number ? ' №' + r.pp_number : '') + (r.pp_date ? ' от ' + String(r.pp_date).slice(0, 10).split('-').reverse().join('.') : ''))
          : (r.pay_status === 'paid' ? 'Оплачен' : ''),
        cl.no || '',
        iso(cl.date),
        cl.sum != null && cl.sum !== '' ? Number(cl.sum) || 0 : null,
        iso(r.service_done_at),
        r.reconciliation_note || '',
        r.delivery_payer_note || r.delivery_note || '',
        r.comment_text || '',
        r.onec_id || ''
      ]);
      // Оформление строки: границы, перенос длинного текста, денежные форматы.
      wsRow.eachCell((cell, colNo) => {
        cell.alignment = { vertical: 'top', wrapText: colNo === 7 || colNo === 11 || colNo === 41 || colNo === 42 };
        cell.border = {
          top: { style: 'hair', color: { argb: 'FFD5D8DC' } },
          bottom: { style: 'hair', color: { argb: 'FFD5D8DC' } },
          left: { style: 'hair', color: { argb: 'FFD5D8DC' } },
          right: { style: 'hair', color: { argb: 'FFD5D8DC' } }
        };
        if (colNo === 17 || colNo === 18 || colNo === 19 || colNo === 37) cell.numFmt = '#,##0.00';
        if (colNo === 1) cell.alignment = { vertical: 'top', horizontal: 'center' };
      });
    }

    // Ширины колонок: читабельно, дата/номер/сумма не «####», длинные поля — с переносом.
    const widths = [5, 11, 22, 18, 14, 12, 32, 12, 24, 18, 32, 14, 14, 16, 28, 12,
      16, 16, 14, 12, 8, 12, 12, 12, 14, 22, 14, 14, 14, 24, 24, 18, 22, 20, 14, 14, 16, 14, 22, 20, 32, 18];
    widths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    ws.autoFilter = { from: { row: 2, column: 1 }, to: { row: 2, column: HEADERS.length } };

    const buf = await wb.xlsx.writeBuffer();
    const fname = `Реестр счетов ${new Date().toISOString().slice(0, 10)}.xlsx`;
    reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="doc-registry.xlsx"; filename*=UTF-8''${encodeURIComponent(fname)}`)
      .header('Cache-Control', 'no-store');
    return reply.send(Buffer.from(buf));
  });

  fastify.post('/import-1c', auth, async (req) => {
    let rowsIn = (req.body && req.body.rows) || (Array.isArray(req.body) ? req.body : null);
    if (!rowsIn && typeof req.isMultipart === 'function' && req.isMultipart()) {
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          const text = (await part.toBuffer()).toString('utf8');
          try { rowsIn = JSON.parse(text); }
          catch (_) {
            rowsIn = text.split(/\r?\n/).slice(1).filter(Boolean).map((line) => {
              const c = line.split(';').map((s) => s.replace(/^"|"$/g, ''));
              return { id: c[0], invoice_number: c[2], counterparty_name: c[4], onec_id: c[9] || c[1] };
            });
          }
        } else if (part.fieldname === 'rows') {
          try { rowsIn = JSON.parse(part.value); } catch (_) { /* ignore */ }
        }
      }
    }
    if (!Array.isArray(rowsIn) || !rowsIn.length) return { matched: 0, unmatched: 0, items: [], error: 'Нет строк' };
    const items = [];
    let matched = 0; let unmatched = 0;
    for (const row of rowsIn) {
      const onecId = row.onec_id != null ? String(row.onec_id).trim() : '';
      if (!onecId) { unmatched++; items.push({ status: 'no_onec_id' }); continue; }
      let docId = row.id ? parseInt(row.id, 10) : NaN;
      if (isNaN(docId)) {
        const hit = await findDup(db, row);
        docId = hit ? hit.id : null;
      }
      if (!docId) { unmatched++; items.push({ onec_id: onecId, status: 'unmatched' }); continue; }
      // S2: нельзя писать в чужую строку (write-IDOR) — проверяем видимость.
      if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, docId))) {
        unmatched++; items.push({ id: docId, onec_id: onecId, status: 'forbidden' }); continue;
      }
      await db.query(
        `UPDATE doc_registry SET onec_id=$2, onec_synced_at=NOW(), updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL`,
        [docId, onecId]
      );
      matched++; items.push({ id: docId, onec_id: onecId, status: 'matched' });
    }
    return { matched, unmatched, items };
  });

  fastify.post('/excel/dry-run', auth, async (req, reply) => {
    const rows = (req.body && req.body.rows) || [];
    if (!Array.isArray(rows)) return reply.code(400).send({ error: 'rows[]' });
    // S2: dry-run не должен быть оракулом существования чужих строк —
    // показываем только те дубли, что видит текущая роль.
    const res = await excelSvc.dryRun(db, rows);
    if (res && Array.isArray(res.items)) {
      const params = [];
      const vis = visibilitySql(params, req.user.role, req.user.id, { scope: 'all' });
      try {
        const visible = new Set((await db.query(
          `SELECT d.id FROM doc_registry d WHERE d.deleted_at IS NULL${vis}`, params)).rows.map((r) => r.id));
        const hiddenFound = [];
        for (const it of res.items) {
          if (it && it.existing_id && !visible.has(it.existing_id)) { hiddenFound.push(it.existing_id); it.existing_id = null; if (it.action === 'skip-duplicate') it.action = 'needs-manual'; }
        }
        if (hiddenFound.length) res.hidden_duplicates = hiddenFound.length;
      } catch (_) { /* не валим dry-run из-за проверки */ }
    }
    return res;
  });

  fastify.post('/excel/apply', auth, async (req, reply) => {
    const rows = (req.body && req.body.rows) || [];
    if (!Array.isArray(rows)) return reply.code(400).send({ error: 'rows[]' });
    // S2/S4: apply создаёт строки с произвольным doc_owner_id и без санитайза —
    // разрешаем только привилегированным ролям и санитайзим строки.
    if (!canUseScopeAll(req.user.role)) {
      return reply.code(403).send({ error: 'Импорт Excel доступен только офису, бухгалтерии, директорам и админу' });
    }
    const cleaned = rows.map((r) => {
      const o = { ...r };
      for (const k of Object.keys(o)) {
        if (['counterparty_name', 'counterparty_email', 'counterparty_phone', 'comment_text', 'contract_label', 'invoice_number'].includes(k) && typeof o[k] === 'string') {
          o[k] = sanitizeText(o[k]);
        }
      }
      return o;
    });
    return excelSvc.apply(db, cleaned, req.user.id);
  });

  fastify.post('/', auth, async (req, reply) => {
    const b = req.body || {};
    if (!b.dir || !['in', 'out'].includes(b.dir)) return reply.code(400).send({ error: 'invalid_dir', message: 'Не указано направление документа.', hint: 'Выберите «входящий» или «исходящий» и повторите.' });
    const draft = {
      ...pickBody(b), ...computeAmounts(b),
      dir: b.dir,
      package_type: b.package_type || 'invoice',
      ops_status: b.ops_status || 'draft',
      counterparty_name: b.counterparty_name || '',
      contract_mode: b.contract_mode || 'none',
      wh_status: b.wh_status || 'none',
      pay_status: b.pay_status || 'none',
      doc_owner_id: b.doc_owner_id != null ? b.doc_owner_id : req.user.id,
      created_by: req.user.id,
      updated_by: req.user.id
    };
    Object.assign(draft, calcIncomplete(draft));
    // D-306c: при создании подпись, если её вписали, принадлежит автору —
    // иначе она стала бы «ничьей» и не показалась бы даже ему.
    if (String(draft.doc_owner_note || '').trim()) draft[OWNER_NOTE_AUTHOR_COL] = req.user.id;
    const dup = await findDup(db, draft);
    if (dup) return reply.code(409).send(await dupBody(db, req, dup));

    const cols = [...Object.keys(draft).filter((k) => WRITE_COLS.includes(k) || k === 'created_by' || k === 'updated_by' || k === OWNER_NOTE_AUTHOR_COL)];
    const vals = cols.map((k) => bindVal(k, draft[k]));
    try {
      const { rows } = await db.query(
        `INSERT INTO doc_registry(${cols.join(',')}) VALUES(${cols.map((k, i) => cast(k, i + 1)).join(',')}) RETURNING *`,
        vals
      );
      await audit(db, rows[0].id, req.user.id, 'create', { id: rows[0].id });
      await linkCounterpartySupplier(db, rows[0], req.user.id);
      maybeScheduleParse(fastify, db, rows[0], req.user.id);
      return decorate(rows[0], req.user.id);
    } catch (e) {
      if (e.code === '23505') {
        const again = await findDup(db, draft);
        return reply.code(409).send(await dupBody(db, req, again));
      }
      throw e;
    }
  });

  fastify.get('/:id', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    const row = await loadVisibleDoc(req, reply, id);
    if (!row) return reply;
    return decorate(row, req.user.id);
  });

  fastify.put('/:id', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });
    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    const cur = await db.query('SELECT * FROM doc_registry WHERE id=$1 AND deleted_at IS NULL', [id]);
    if (!cur.rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    // V576: счёт на паузе инициатора не правим через карточку реестра.
    try {
      const pz = await db.query(
        `SELECT pause_reason FROM payment_invoices
          WHERE (id=$1 OR doc_registry_id=$2)
            AND COALESCE(pause_reason,'') <> ''
          LIMIT 1`,
        [cur.rows[0].payment_invoice_id || null, id]);
      if (pz.rows[0]) {
        return reply.code(409).send({
          error: 'Счёт на паузе инициатора: ' + String(pz.rows[0].pause_reason).trim(),
          hint: 'Снимите паузу, чтобы менять карточку.',
          code: 'invoice_paused',
        });
      }
    } catch (_) { /* таблицы заявок может не быть на стенде */ }
    const b = req.body || {};
    const merged = { ...cur.rows[0], ...pickBody(b) };
    // 30.11.2026: при переключении вида на офис/склад/прочее объект ОБНУЛЯЕТСЯ
    // и в существующей карточке. Раньше `...cur.rows[0]` сохранял старый
    // work_id, которого в теле не было, — карточка продолжала числиться за
    // стройкой (8 таких строк на проде), и офис «требовал работу».
    {
      const skMerged = String(merged.spend_kind || '').trim();
      if (skMerged && skMerged !== 'work') merged.work_id = null;
    }
    if (['amount_gross', 'has_vat', 'vat_rate', 'amount_net', 'vat_amount'].some((k) => b[k] !== undefined)) {
      Object.assign(merged, computeAmounts({ ...cur.rows[0], ...b }));
    }
    Object.assign(merged, calcIncomplete(merged));
    const dup = await findDup(db, { ...merged, excludeId: id });
    if (dup) return reply.code(409).send(await dupBody(db, req, dup));

    const patch = { ...pickBody(b), ...computeAmounts({ ...cur.rows[0], ...b }), ...calcIncomplete(merged), updated_by: req.user.id };
    // Тот же сброс — в самом UPDATE: иначе объект остаётся в БД.
    if (merged.work_id === null && cur.rows[0].work_id != null) patch.work_id = null;
    // D-306c: автор подписи ставится из сессии, а не из тела. Если подпись
    // изменили — автором становится тот, кто изменил (значит, он её и видит).
    // Если подпись не трогали — автора не перезаписываем, иначе одна правка
    // суммы «отбирала» бы у коллеги его собственный список ФИО.
    if (patch.doc_owner_note !== undefined) {
      const nextNote = String(patch.doc_owner_note == null ? '' : patch.doc_owner_note).trim();
      const prevNote = String(cur.rows[0].doc_owner_note == null ? '' : cur.rows[0].doc_owner_note).trim();
      if (nextNote !== prevNote) {
        patch[OWNER_NOTE_AUTHOR_COL] = nextNote ? req.user.id : null;
      }
    }
    // 06.11.2026: сохранение закрывающих (УПД/акт/чек) закрывает этап —
    // раньше PUT только писал closing_json, а ops_status оставался wait_sf.
    // 24.11.2026: то же для draft/wait_pay (ручная загрузка → сразу СФ,
    // как у Попихина #2305: СФ есть, а статус «дозаполнить»/draft).
    if (patch.closing_json !== undefined) {
      const trial = { ...cur.rows[0], ...patch, closing_json: patch.closing_json };
      if (traffic.hasClosingDoc(trial)) {
        const opsNow = String(cur.rows[0].ops_status || '');
        if (['draft', 'wait_pay', 'wait_sf', 'wait_closing'].includes(opsNow)) {
          patch.ops_status = 'done';
        }
        patch.sf_due_at = null;
        if (!cur.rows[0].sf_received_at) patch.sf_received_at = today();
      } else if (String(cur.rows[0].ops_status || '') === 'done' && !cur.rows[0].sf_received_at) {
        patch.ops_status = 'wait_closing';
      }
    }
    const keys = Object.keys(patch);
    if (!keys.length) return decorate(cur.rows[0], req.user.id);
    const vals = keys.map((k) => bindVal(k, patch[k]));
    vals.push(id);
    try {
      const { rows } = await db.query(
        `UPDATE doc_registry SET ${keys.map((k, i) => `${k}=${cast(k, i + 1)}`).join(',')}, updated_at=NOW()
         WHERE id=$${vals.length} AND deleted_at IS NULL RETURNING *`,
        vals
      );
      await audit(db, id, req.user.id, 'update', { keys });
      await linkCounterpartySupplier(db, rows[0], req.user.id);
      maybeScheduleParse(fastify, db, rows[0], req.user.id);

      // D-334 (заказчик 21.10.2026): «если объект подставит пользователь —
      // расход автоматически привяжется? Нужно так: сначала проверить, и если
      // такой счёт не привязан, то привязать автоматически».
      //
      // Было: расход создавался ТОЛЬКО при оплате (autoWorkExpense в
      // payment-invoices). Если объект дозаполняли в карточке позже — расход
      // не появлялся до оплаты, а если счёт уже был оплачен без объекта,
      // расход не создавался ВООБЩЕ.
      // Теперь: как только у строки появляется объект, сразу проверяем, есть ли
      // расход по этому счёту, и если нет — создаём/связываем автоматически.
      // Идемпотентно: повторное сохранение второй расход не сделает.
      if (rows[0].work_id && !rows[0].work_expense_id && rows[0].dir === 'in') {
        try {
          await ensureExpenseForDoc(db, fastify.log, rows[0], req.user.id);
          // Перечитываем — мог появиться work_expense_id.
          const fresh = await db.query('SELECT * FROM doc_registry WHERE id=$1', [id]);
          if (fresh.rows[0]) return decorate(fresh.rows[0], req.user.id);
        } catch (e) {
          fastify.log.warn('[doc-registry] ensureExpenseForDoc: ' + (e && e.message));
        }
      }

      // D-335 (заказчик 21.10.2026): «если офис — эти расходы попадают в реестр
      // офисных расходов? их тоже нельзя терять, директору важна картина по
      // компании в целом». Офисный счёт без объекта раньше не попадал никуда:
      // work_expenses создаётся только с work_id, а office_expenses — только
      // вручную. Теперь офисный счёт сразу заводит запись в реестре офисных
      // расходов и связывается с ней. Идемпотентно, дубль по номеру+сумме.
      if (rows[0].spend_kind === 'office' && !rows[0].office_expense_id && rows[0].dir === 'in') {
        try {
          await ensureOfficeExpenseForDoc(db, fastify.log, rows[0], req.user.id);
          const fresh = await db.query('SELECT * FROM doc_registry WHERE id=$1', [id]);
          if (fresh.rows[0]) return decorate(fresh.rows[0], req.user.id);
        } catch (e) {
          fastify.log.warn('[doc-registry] ensureOfficeExpenseForDoc: ' + (e && e.message));
        }
      }
      return decorate(rows[0], req.user.id);
    } catch (e) {
      if (e.code === '23505') {
        const again = await findDup(db, { ...merged, excludeId: id });
        return reply.code(409).send(await dupBody(db, req, again));
      }
      throw e;
    }
  });

  /**
   * V501: удалить ВСЮ цепочку по счёту — вместе с заявкой на оплату.
   *
   * Заказчик 18.11.2026: «сделай удаление цепочки из строки, чтобы не заходить
   * в согласование и чтобы у директора это пропало после удаления. Но с
   * подтверждением».
   *
   * Подтверждение обязательно и НА СЕРВЕРЕ (`confirm: true`): это действие
   * сносит заявку из очереди директора, случайным нажатием его делать нельзя.
   * В ответе — что именно удалено, чтобы человек видел результат.
   */
  fastify.post('/:id/delete-chain', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });
    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    const body = req.body || {};
    if (body.confirm !== true) {
      return reply.code(400).send({
        error: 'Удаление цепочки требует подтверждения',
        hint: 'Подтвердите действие: будут удалены счёт, заявка на оплату и связанные расходы.',
      });
    }

    // Права — те же, что у обычного удаления: привилегированные роли, либо
    // ответственный за документы, либо автор черновика.
    {
      const who = await db.query(
        'SELECT doc_owner_id, created_by, ops_status FROM doc_registry WHERE id=$1 AND deleted_at IS NULL',
        [id]);
      const row = who.rows[0];
      if (!row) return reply.code(404).send({ error: 'Не найдено' });
      const r = String(req.user.role || '').toUpperCase();
      const priv = ['ADMIN', 'BUH', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV',
        'DIRECTOR', 'OFFICE_MANAGER', 'WAREHOUSE', 'PROC'];
      const isOwner = Number(row.doc_owner_id) === Number(req.user.id);
      const isAuthorDraft = Number(row.created_by) === Number(req.user.id)
        && ['draft', 'new', ''].includes(String(row.ops_status || ''));
      const isAuthor = Number(row.created_by) === Number(req.user.id);
      if (!priv.includes(r) && !isOwner && !isAuthorDraft && !isAuthor) {
        return reply.code(403).send({
          error: 'Удалять можно только свои документы',
          hint: 'Строку может удалить её ответственный, автор, бухгалтерия или админ.',
        });
      }
    }

    const { deleteChain } = require('../services/doc-registry-upsert');
    const res = await deleteChain(db, {
      docId: id, userId: req.user.id, reason: body.reason || null,
    });
    if (!res.ok) {
      return reply.code(res.code || 400).send({ error: res.error, hint: res.hint || null });
    }
    return {
      ok: true,
      id,
      removed: res.removed,
      message: 'Цепочка удалена: счёт в корзине'
        + (res.removed && res.removed.payment_invoice
          ? `, заявка на оплату #${res.removed.payment_invoice} удалена из очереди` : ''),
    };
  });

  fastify.delete('/:id', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });
    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    // D-327 (заказчик 21.10.2026): «удалить можно только те позиции, где ты
    // стоишь ответственным за документы». Раньше удаление было доступно лишь
    // складу/корректировкам, а РП — ответственному за строку — нет.
    // Правило: привилегированные роли (ведут реестр) ИЛИ ответственный за
    // документ (doc_owner_id) ИЛИ автор ещё не проведённой строки.
    {
      const who = await db.query(
        'SELECT doc_owner_id, created_by, ops_status FROM doc_registry WHERE id=$1', [id]);
      const row = who.rows[0];
      const r = String(req.user.role || '').toUpperCase();
      const priv = ['ADMIN', 'BUH', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'DIRECTOR', 'OFFICE_MANAGER', 'WAREHOUSE'];
      const isOwner = row && Number(row.doc_owner_id) === Number(req.user.id);
      const isAuthorDraft = row && Number(row.created_by) === Number(req.user.id)
        && ['draft', 'new', ''].includes(String(row.ops_status || ''));
      if (!priv.includes(r) && !isOwner && !isAuthorDraft) {
        return reply.code(403).send({
          error: 'Удалять можно только свои документы',
          hint: 'Строку может удалить её ответственный за документы, автор черновика, склад, бухгалтерия или админ.'
        });
      }
    }
    const {
      assertSafeBillingDelete,
      hardDeleteBillingForDoc
    } = require('../services/doc-registry-upsert');
    const gate = await assertSafeBillingDelete(db, { docId: id });
    // Подсказку отдаём вместе с ошибкой: без неё человек видит только запрет.
    if (!gate.ok) return reply.code(gate.code || 409).send({ error: gate.error, hint: gate.hint || null });
    const { rows } = await db.query(
      `UPDATE doc_registry SET deleted_at=NOW(), updated_at=NOW(), updated_by=$2
       WHERE id=$1 AND deleted_at IS NULL RETURNING *`,
      [id, req.user.id]
    );
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    // F4 full sync: удаление в хабе → hard-delete связанных счёт/акт
    try {
      await hardDeleteBillingForDoc(db, rows[0]);
    } catch (e) {
      fastify.log.warn('[doc-registry] billing hard-delete: ' + (e && e.message));
    }
    await audit(db, id, req.user.id, 'delete', {
      billing_invoice_id: rows[0].billing_invoice_id,
      billing_act_id: rows[0].billing_act_id
    });
    return { ok: true, id };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // D-291 (заказчик 20.10.2026): «И что за архив? туда попадают удалённые
  // строки? и как удалить строку?» — раньше удалять было НЕЛЬЗЯ из интерфейса
  // вовсе, а восстановления не существовало. DELETE делал soft-delete, но
  // строка исчезала навсегда для пользователя.
  // Теперь: корзина со списком удалённых и восстановление одной кнопкой.
  // ═══════════════════════════════════════════════════════════════════════════
  fastify.get('/trash', auth, async (req) => {
    const p = [];
    const vis = visibilitySql(p, req.user.role, req.user.id, { scope: 'all' });
    const { rows } = await db.query(
      `SELECT d.id, d.dir, d.counterparty_name, d.counterparty_inn, d.invoice_number, d.invoice_date,
              d.amount_gross, d.deleted_at, d.doc_owner_id,
              u.name AS owner_name, du.name AS deleted_by_name
         FROM doc_registry d
         LEFT JOIN users u  ON u.id = d.doc_owner_id
         LEFT JOIN users du ON du.id = d.updated_by
        WHERE d.deleted_at IS NOT NULL${vis}
        ORDER BY d.deleted_at DESC
        LIMIT 300`, p);
    return {
      items: rows.map((r) => ({
        id: r.id,
        dir: r.dir,
        counterparty_name: r.counterparty_name,
        counterparty_inn: r.counterparty_inn,
        invoice_number: r.invoice_number,
        invoice_date: r.invoice_date,
        amount_gross: r.amount_gross,
        deleted_at: r.deleted_at,
        owner_name: r.owner_name || null,
        deleted_by_name: r.deleted_by_name || null
      })),
      total: rows.length
    };
  });

  fastify.post('/:id/restore', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });
    // Строка удалена, поэтому assertDocVisible (он смотрит deleted_at IS NULL)
    // не подходит — проверяем видимость по владельцу/РП вручную.
    const cur = await db.query(
      'SELECT id, doc_owner_id, pm_id, dir, counterparty_name FROM doc_registry WHERE id=$1 AND deleted_at IS NOT NULL',
      [id]);
    if (!cur.rows[0]) return reply.code(404).send({ error: 'В корзине такой строки нет' });
    const fullVis = typeof canUseScopeAll === 'function' && canUseScopeAll(req.user.role);
    const mine = Number(cur.rows[0].doc_owner_id) === Number(req.user.id)
      || Number(cur.rows[0].pm_id) === Number(req.user.id);
    if (!fullVis && !mine) return reply.code(403).send({ error: 'Нет прав на восстановление' });

    const { rows } = await db.query(
      `UPDATE doc_registry SET deleted_at=NULL, updated_by=$2, updated_at=NOW()
        WHERE id=$1 AND deleted_at IS NOT NULL RETURNING id, dir, counterparty_name`,
      [id, req.user.id]);
    if (!rows[0]) return reply.code(404).send({ error: 'В корзине такой строки нет' });
    await audit(db, id, req.user.id, 'restore', {});
    return { ok: true, id, item: rows[0] };
  });

  fastify.post('/:id/upload', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });
    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    const { rows: found } = await db.query('SELECT * FROM doc_registry WHERE id=$1 AND deleted_at IS NULL', [id]);
    const doc = found[0];
    if (!doc) return reply.code(404).send({ error: 'Не найдено' });

    let filePart = null;
    let metaName = null;
    if (typeof req.isMultipart === 'function' && req.isMultipart()) {
      for await (const part of req.parts()) {
        if (part.type === 'file' && !filePart) {
          filePart = { buffer: await part.toBuffer(), filename: part.filename, mimetype: part.mimetype };
        } else if (part.fieldname === 'name') metaName = part.value;
      }
    } else if (req.file) {
      const data = await req.file();
      if (data) filePart = { buffer: await data.toBuffer(), filename: data.filename, mimetype: data.mimetype };
    }
    if (!filePart || !filePart.buffer) return reply.code(400).send({ error: 'Файл не загружен' });

    const dir = path.join(process.env.UPLOAD_DIR || './uploads', 'doc-hub');
    await fsp.mkdir(dir, { recursive: true });
    // S3: расширение берём из MIME/белого списка (класс D-220), а не из имени клиента —
    // иначе `evil.html`/USER.svg исполнялись бы в домене CRM.
    const { safeStoredExt, safeContentType } = require('../lib/upload-ext');
    const ext = safeStoredExt(filePart.mimetype, filePart.filename, { allow: 'doc' });
    if (!ext) return reply.code(400).send({ error: 'Недопустимый тип файла' });
    if (filePart.buffer.length > 20 * 1024 * 1024) {
      return reply.code(413).send({ error: 'Файл больше 20 МБ' });
    }
    const fname = `doc_${id}_${randomUUID()}${ext}`;
    await fsp.writeFile(path.join(dir, fname), filePart.buffer);
    const url = normPath(`uploads/doc-hub/${fname}`);
    const att = {
      url,
      name: String(metaName || filePart.filename || fname).replace(/[<>"'`]/g, '').slice(0, 200),
      mimetype: safeContentType(ext, filePart.mimetype),
      uploaded_at: new Date().toISOString(),
      by: req.user.id
    };

    // V488: если в строку счёта, у которого уже есть письмо ОБС, загружают PDF —
    // это ПОДПИСАННОЕ письмо, а не «ещё один документ поставщика».
    //
    // Дефект (заказчик 11.11.2026): «когда прикрепляешь документы к строке
    // реестра она не понимает что это письмо — как СФ прикрепляет». Причина:
    // вложение создавалось с `kind` по MIME, и ничто не связывало его с
    // письмом. Теперь помечаем явно, чтобы UI показывал его как письмо ОБС и
    // не предлагал сформировать новое.
    let kind = 'document';
    if (ext === '.pdf') {
      const linked = await db.query(
        `SELECT d.obs_letter_doc_id, d.payment_source,
                EXISTS (SELECT 1 FROM doc_registry l
                         WHERE l.id = d.obs_letter_doc_id
                           AND l.deleted_at IS NULL) AS has_letter
           FROM doc_registry d WHERE d.id = $1`, [id]);
      const lr = linked.rows[0] || {};
      // Признак письма: у счёта есть сформированное письмо ИЛИ счёт помечен
      // как «платится через ОБС» (письмо могли подписать и прислать бумагой,
      // не создавая строку в реестре).
      const looksLikeLetter = !!lr.has_letter || String(lr.payment_source) === 'obs';
      if (looksLikeLetter) {
        att.kind = 'obs_letter';
        kind = 'obs_letter';
      }
    }

    const prev = attachmentsOf(doc);
    prev.push(att);
    const { rows } = await db.query(
      `UPDATE doc_registry SET attachments=$2::jsonb,
         original_path_url=COALESCE(original_path_url,$3),
         updated_by=$4, updated_at=NOW() WHERE id=$1 RETURNING *`,
      [id, JSON.stringify(prev), url, req.user.id]
    );
    await audit(db, id, req.user.id, 'upload', { url });
    if (rows[0].dir === 'in') maybeScheduleParse(fastify, db, rows[0], req.user.id);
    return decorate(rows[0], req.user.id);
  });

  fastify.post('/:id/parse-catalog', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });
    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    const { rows: found } = await db.query('SELECT * FROM doc_registry WHERE id=$1 AND deleted_at IS NULL', [id]);
    const doc = found[0];
    if (!doc) return reply.code(404).send({ error: 'Не найдено' });
    if (doc.dir !== 'in') return reply.code(400).send({ error: 'parse-catalog только для dir=in' });

    let items = null;
    let text = null;
    let buffer = null;
    const ct = req.headers['content-type'] || '';
    if (ct.includes('multipart') && typeof req.isMultipart === 'function' && req.isMultipart()) {
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          buffer = await part.toBuffer();
        } else if (part.fieldname === 'text') text = part.value;
        else if (part.fieldname === 'items') {
          try { items = JSON.parse(part.value); } catch (_) { /* ignore */ }
        }
      }
    } else {
      const b = req.body || {};
      items = Array.isArray(b.items) ? b.items : null;
      text = b.text || null;
    }

    if (!items && !text && !buffer) {
      await markCatalogPending(db, id, doc);
      return { lines: [], catalog: null, pending: true, reason: 'catalog_parse_pending' };
    }

    try {
      const result = await runParseCatalog(db, doc, { items, text, buffer, userId: req.user.id });
      await audit(db, id, req.user.id, 'parse_catalog', { lines: result.lines.length });
      if (!result.lines.length) await markCatalogPending(db, id, doc);
      return result;
    } catch (e) {
      await markCatalogPending(db, id, doc);
      return reply.code(502).send({ error: e.message || 'parse failed', pending: true });
    }
  });

  fastify.post('/:id/quick', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    const b = req.body || {};
    if (isNaN(id) || !b.action) return reply.code(400).send({ error: 'id + action' });
    // V394: кладовщик отмечает получение СФ по ВСЕЙ входящей почте, а матрица
    // видимости WAREHOUSE сужает его до «складского» (офисные/клиентские строки
    // он не видит) — иначе экран «Входящие СФ» был бы нерабочим (план §9.1).
    // Поэтому для receive_sf проверяем право экрана, а не общую видимость строки.
    if (b.action === 'receive_sf') {
      if (!WH_ROLES.has(req.user.role)) {
        return reply.code(403).send({ error: 'Отмечать получение СФ может только склад, бухгалтерия или админ' });
      }
      const eligible = await db.query(
        `SELECT 1 FROM doc_registry
          WHERE id=$1 AND deleted_at IS NULL AND dir='in'
            AND (ops_status IN ('wait_sf','wait_closing') OR sf_received_at IS NOT NULL) LIMIT 1`, [id]);
      if (!eligible.rows.length) return reply.code(404).send({ error: 'Не найдено' });
    } else if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    const { rows: found } = await db.query('SELECT * FROM doc_registry WHERE id=$1 AND deleted_at IS NULL', [id]);
    const doc = found[0];
    if (!doc) return reply.code(404).send({ error: 'Не найдено' });

    // ── Корректировка: запросить / снять (BUH/ADMIN/DIRECTOR_*) ──────────────
    if (b.action === 'correction') {
      // План §12: за фичефлагом. Выключен → старое поведение (действие недоступно).
      if (!(await isTrafficLightEnabled(db))) {
        return reply.code(409).send({ error: 'Корректировки выключены (фичефлаг feature_doc_traffic_light)', disabled: true });
      }
      const corrRoles = new Set(['BUH', 'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'DIRECTOR']);
      if (!corrRoles.has(String(req.user.role || '').toUpperCase())) {
        return reply.code(403).send({ error: 'Запрашивать корректировку может только бухгалтерия, директор или админ' });
      }
      const kind = ['sf', 'act', 'both'].includes(b.kind) ? b.kind : null;
      const isClear = b.clear === true || b.clear === 'true' || b.state === 'resolved';
      if (isClear) {
        const { rows } = await db.query(
          `UPDATE doc_registry SET correction_state='resolved', correction_at=NOW(), correction_by=$2,
             updated_by=$2, updated_at=NOW() WHERE id=$1 RETURNING *`, [id, req.user.id]);
        await audit(db, id, req.user.id, 'correction_resolved', {});
        await notifyDocOwner(db, rows[0], `✅ Корректировка снята: ${docLabel(rows[0])}`);
        return { ok: true, state: 'resolved', doc: decorate(rows[0], req.user.id) };
      }
      const comment = sanitizeText(String(b.comment || '').trim(), 2000);
      if (!kind) return reply.code(400).send({ error: 'Укажите тип корректировки: sf | act | both' });
      if (!comment) return reply.code(400).send({ error: 'Комментарий обязателен: опишите, что именно неверно' });
      const { rows } = await db.query(
        `UPDATE doc_registry SET correction_state='requested', correction_kind=$3, correction_comment=$4,
           correction_at=NOW(), correction_by=$2, updated_by=$2, updated_at=NOW()
         WHERE id=$1 RETURNING *`, [id, req.user.id, kind, comment]);
      await audit(db, id, req.user.id, 'correction_requested', { kind });
      const label = kind === 'both' ? 'СФ и АКТ' : kind === 'act' ? 'АКТ' : 'СФ';
      await notifyDocOwner(db, rows[0], `🚩 ${label} НЕ КОРРЕКТЕН: ${docLabel(rows[0])}`, comment);
      return { ok: true, state: 'requested', kind, doc: decorate(rows[0], req.user.id) };
    }

    // Блокировка действий при незакрытой корректировке.
    const CORR_BLOCKED = ['pay', 'sf', 'mark_paid', 'receive_sf'];
    if (CORR_BLOCKED.includes(b.action) && String(doc.correction_state || '') === 'requested') {
      const kind = doc.correction_kind === 'act' ? 'АКТ' : doc.correction_kind === 'both' ? 'СФ и АКТ' : 'СФ';
      return reply.code(409).send({
        error: `Действие заблокировано: ${kind} помечен как НЕ КОРРЕКТЕН`,
        correction_state: 'requested', correction_kind: doc.correction_kind,
        correction_comment: doc.correction_comment, hint: 'Снимите корректировку после исправления контрагентом.'
      });
    }

    if (b.action === 'pay') {
      // E2/E2b: создать payment_invoices из карточки хаба (не только redirect в пустую очередь)
      //
      // D-363 (заказчик 23.10.2026): «счёт попадает в очередь сам, через заявку;
      // нужно, чтобы два раза не отправить». Защита в ТРИ уровня:
      //   1) у строки уже есть ЖИВАЯ заявка (draft/awaiting_dir/pending_payment/paid)
      //      → НЕ создаём вторую, только переходим к ней. Раньше проверялось лишь
      //      «status !== rejected», но не «а если она уже в оплате?» — кнопка
      //      молча открывала её, и человек думал, что отправил заново.
      //   2) ищем заявку по ДОКУМЕНТУ (doc_registry_id), даже если ссылка в строке
      //      потерялась: так ловим рассинхрон после ручных правок.
      //   3) режим БЕЗ СОГЛАСОВАНИЯ запрещён: нельзя создать сразу pending_payment,
      //      минуя директора — деньги уходят без контроля.
      if (doc.payment_invoice_id) {
        const { rows: existingPay } = await db.query(
          `SELECT id, status FROM payment_invoices WHERE id=$1`,
          [doc.payment_invoice_id]
        );
        if (existingPay[0] && existingPay[0].status !== 'rejected') {
          const st = String(existingPay[0].status || '');
          const redirect = `#/approval-payment?id=${existingPay[0].id}`;
          await audit(db, id, req.user.id, 'quick_pay', { redirect, reused: true, status: st });
          // Говорим ЧЕСТНО, на каком этапе счёт: иначе кажется, что отправили снова.
          const label = {
            draft: 'черновик заявки',
            awaiting_dir: 'на согласовании у директора',
            pending_payment: 'согласовано, ждёт оплаты бухгалтерией',
            paid: 'оплачено'
          }[st] || st;
          return {
            redirect,
            payment_invoice_id: existingPay[0].id,
            reused: true,
            already: true,
            status: st,
            message: `Счёт уже в оплате: ${label}. Вторая заявка не создаётся.`
          };
        }
      }
      // 2) По документу: живая заявка могла остаться без ссылки в строке.
      {
        const { rows: byDoc } = await db.query(
          `SELECT id, status FROM payment_invoices
            WHERE doc_registry_id=$1 AND status NOT IN ('rejected')
            ORDER BY (status='paid') DESC, id DESC LIMIT 1`, [id]).catch(() => ({ rows: [] }));
        if (byDoc[0]) {
          await db.query(`UPDATE doc_registry SET payment_invoice_id=$2, updated_at=NOW()
                           WHERE id=$1 AND payment_invoice_id IS NULL`, [id, byDoc[0].id]).catch(() => {});
          return {
            redirect: `#/approval-payment?id=${byDoc[0].id}`,
            payment_invoice_id: byDoc[0].id,
            reused: true,
            already: true,
            status: byDoc[0].status,
            message: 'Счёт уже в оплате — вторая заявка не создаётся.'
          };
        }
      }
      const amount = num(doc.amount_gross);
      if (!(amount > 0)) {
        return reply.code(400).send({ error: 'Укажите сумму документа перед отправкой на оплату' });
      }
      let filePath = doc.original_path_url || null;
      let fileName = null;
      const atts = attachmentsOf(doc);
      if (atts.length) {
        const a = atts[0];
        const url = typeof a === 'string' ? a : (a && (a.url || a.path));
        if (url) {
          filePath = filePath || url;
          fileName = typeof a === 'object' ? (a.name || a.filename || null) : null;
        }
      }
      if (!filePath) {
        return reply.code(400).send({
          error: 'Прикрепите скан счёта (вложение) перед отправкой на оплату'
        });
      }
      // D-333 (заказчик 21.10.2026): «если стоит расход на проект, но не заполнен
      // сам проект — просим дозаполнить, чтобы расходы не пропустились».
      //
      // Отправка счёта в оплату БЕЗ объекта означала бы: деньги уйдут, а расход
      // в проект не создастся (autoWorkExpense молча возвращал null). Поэтому
      // требуем объект — либо явную отметку, что это не проектный расход.
      {
        const skPay = String(doc.spend_kind || '');
        const exemptKind = skPay === 'office' || skPay === 'warehouse' || skPay === 'other';
        const exemptFlag = doc.purpose_asgard === true || doc.purpose_consumables === true;
        if (!doc.work_id && !exemptKind && !exemptFlag) {
          return reply.code(409).send({
            error: 'no_work',
            message: 'Укажите объект (работу) — иначе расход не попадёт в проект',
            hint: 'В карточке документа выберите «Работа / объект». Если расход не проектный — вид «Офис / Склад / Прочее» или отметки «Собственность АСГАРД» / «Расходники».',
            code: 'no_work_for_expense'
          });
        }
        if (skPay === 'other' && !String(doc.comment_text || '').trim()) {
          return reply.code(409).send({
            error: 'no_other_comment',
            message: 'Для вида «Прочее» укажите в комментарии, что это за расход',
            code: 'no_other_comment'
          });
        }
      }
      const basisType = doc.work_id ? 'work' : (doc.purpose_asgard || doc.purpose_consumables ? 'other' : 'other');
      const basisText = [
        doc.invoice_number ? `Счёт ${doc.invoice_number}` : `Документ #${doc.id}`,
        doc.counterparty_name || null,
        doc.comment_text || null
      ].filter(Boolean).join(' · ');
      // N1 (v2, верификатор 16.10): «захват слота» и вставка заявки — в ОДНОЙ
      // транзакции с блокировкой строки. Прежний вариант (UPDATE ... WHERE
      // payment_invoice_id IS NULL, затем отдельный INSERT и второй UPDATE)
      // не атомарен: пока второй UPDATE не прошёл, конкурентные запросы снова
      // видят payment_invoice_id IS NULL → 2-4 параллельных клика = 2-4 заявки.
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        // Блокируем строку реестра до конца транзакции: конкурент ждёт здесь.
        const locked = await client.query(
          `SELECT id, payment_invoice_id FROM doc_registry
            WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
          [id]
        );
        if (!locked.rows[0]) {
          await client.query('ROLLBACK');
          return reply.code(404).send({ error: 'Не найдено' });
        }
        if (locked.rows[0].payment_invoice_id) {
          await client.query('ROLLBACK');
          const pid = locked.rows[0].payment_invoice_id;
          await audit(db, id, req.user.id, 'quick_pay', { redirect: `#/approval-payment?id=${pid}`, reused: true });
          return { redirect: `#/approval-payment?id=${pid}`, payment_invoice_id: pid, reused: true };
        }
        /* 15.12.2026: НДС ехал в карточке реестра, но НЕ переносился в заявку —
           `payment_invoices.vat_amount/vat_rate/amount_net` оставались NULL.
           Из-за этого гейт «сумма позиций = сумме счёта» не мог сверить нетто:
           ИИ разбирает таблицу без НДС, а `net` считался равным gross
           (914... vs 964 600) → позиции не писались вовсе. Копируем все три поля. */
        const { rows: payRows } = await client.query(
          `INSERT INTO payment_invoices(
             status, supplier_name, supplier_id, amount, due_date, file_path, file_name,
             basis_type, basis_text, work_id, procurement_id,
             line_items_json, requires_payment, created_by, pay_timing, doc_registry_id,
             vat_amount, vat_rate, amount_net
           ) VALUES (
             'awaiting_dir', $1, $2, $3, $4::date, $5, $6,
             $7, $8, $9, $10,
             $11::jsonb, true, $12, 'immediate', $13,
             $14::numeric, $15::numeric, $16::numeric
           ) RETURNING *`,
          [
            doc.counterparty_name || null,
            doc.supplier_id || null,
            amount,
            doc.payment_due_at || null,
            filePath,
            fileName,
            basisType,
            basisText,
            doc.work_id || null,
            doc.procurement_id || null,
            JSON.stringify(Array.isArray(doc.parsed_json) ? doc.parsed_json : []),
            req.user.id,
            id,
            doc.vat_amount != null ? Number(doc.vat_amount) : null,
            doc.vat_rate != null ? Number(doc.vat_rate) : null,
            doc.amount_net != null ? Number(doc.amount_net) : null
          ]
        );
        const pay = payRows[0];
        await client.query(
          `UPDATE doc_registry SET payment_invoice_id=$2,
             pay_status=CASE WHEN pay_status='paid' THEN pay_status ELSE 'wait' END,
             updated_by=$3, updated_at=NOW() WHERE id=$1`,
          [id, pay.id, req.user.id]
        );
        await client.query('COMMIT');
        const redirect = `#/approval-payment?id=${pay.id}`;
        await audit(db, id, req.user.id, 'quick_pay', { redirect, payment_invoice_id: pay.id, created: true });
        // 25.11.2026: ручная постановка в оплату НЕ подхватывала «Добро».
        // На проде так потерялись два согласия директора: #348 (Ситилинк,
        // 113 980 ₽) и #329 (Офисмаг, 38 737 ₽) — счёт поставили в очередь
        // из реестра, а «Добро» из того же треда осталось неприменённым и
        // заявка ушла в архив по TTL. Теперь после создания заявки применяем
        // отложенные согласия, как это делает intake.
        try {
          const thr = require('../services/approval-thread');
          const src = await db.query(
            `SELECT e.thread_id, e.id AS email_id
               FROM doc_email_intake i JOIN emails e ON e.id = i.email_id
              WHERE i.doc_id = $1 AND i.email_id IS NOT NULL
              ORDER BY i.id DESC LIMIT 1`, [id]);
          const th = src.rows[0] || {};
          await thr.applyPendingGrants(db, {
            paymentId: pay.id,
            sourceEmailId: th.email_id || null,
            threadKey: th.thread_id || null,
          });
        } catch (e2) {
          fastify.log.warn('[doc-registry] applyPendingGrants после ручной оплаты: ' + (e2 && e2.message));
        }
        /* 15.12.2026: ручная постановка в оплату переносит в заявку `doc.parsed_json`.
           Для PDF-сканов он пуст (maybeScheduleParse разбирает только xlsx/txt/json),
           и директор получал карточку с «позиций 0» → FAIL конвейера «карточки
           неполные». Добираем позиции в фоне: текст → регулярки → ИИ, запись
           только при сходке с итогом (тот же гейт, что у backfill-lines). */
        {
          const seeded = Array.isArray(doc.parsed_json) ? doc.parsed_json : [];
          if (!seeded.length) {
            Promise.resolve()
              .then(async () => {
                const { fillInvoiceLines } = require('../services/invoice-lines-fill');
                const r = await fillInvoiceLines(db, pay.id);
                if (r && r.ok) fastify.log.info(`[doc-registry] quick_pay #${pay.id}: позиций ${r.lines || 0} (${r.source || '—'})`);
              })
              .catch((e3) => fastify.log.warn('[doc-registry] quick_pay lines: ' + (e3 && e3.message)));
          }
        }
        return { redirect, payment_invoice_id: pay.id };
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) { /* уже откатили */ }
        throw e;
      } finally {
        client.release();
      }
    }

    if (b.action === 'sf') {
      let closing = doc.closing_json;
      if (typeof closing === 'string') try { closing = JSON.parse(closing); } catch (_) { closing = []; }
      if (!Array.isArray(closing)) closing = closing ? [closing] : [];
      closing.push({
        kind: b.kind || 'sf', no: b.number || b.no || null, date: b.date || today(),
        sum: b.sum != null ? num(b.sum) : num(doc.amount_gross), by: req.user.id, at: new Date().toISOString()
      });
      const opsNow = String(doc.ops_status || '');
      const ops = ['draft', 'wait_pay', 'wait_sf', 'wait_closing'].includes(opsNow) ? 'done' : doc.ops_status;
      // СФ закрыла этап — снимаем soft-флаг разбора каталога, пересчитываем incomplete.
      const trial = { ...doc, closing_json: closing, ops_status: ops, sf_received_at: doc.sf_received_at || today() };
      const softReasons = (Array.isArray(doc.incomplete_reasons) ? doc.incomplete_reasons : [])
        .filter((x) => x !== 'catalog_parse_pending');
      const inc = calcIncomplete({ ...trial, incomplete_reasons: softReasons });
      const { rows } = await db.query(
        `UPDATE doc_registry SET closing_json=$2::jsonb, ops_status=$3, sf_due_at=NULL,
            sf_received_at=COALESCE(sf_received_at, CURRENT_DATE),
            is_incomplete=$5, incomplete_reasons=$6::text[],
            updated_by=$4, updated_at=NOW()
         WHERE id=$1 RETURNING *`,
        [id, JSON.stringify(closing), ops, req.user.id, inc.is_incomplete, inc.incomplete_reasons]
      );
      await audit(db, id, req.user.id, 'quick_sf', { ops });
      if (b.lines) fireCatalog(fastify, db, { ...rows[0], parsed_json: b.lines }, req.user.id);
      if (rows[0].work_expense_id) {
        try {
          await db.query(
            `UPDATE work_expenses SET invoice_received=true, invoice_needed=COALESCE(invoice_needed,true) WHERE id=$1`,
            [rows[0].work_expense_id]
          );
        } catch (e) {
          fastify.log.warn('[doc-registry] buh sync work_expense: ' + (e && e.message));
        }
      }
      return decorate(rows[0], req.user.id);
    }

    if (b.action === 'unmark_sf') {
      // Снять отметку «СФ получена»: убрать закрывающий из closing_json
      // (последний добавленный), вернуть статус «ждём закрывающие».
      let closing = doc.closing_json;
      if (typeof closing === 'string') try { closing = JSON.parse(closing); } catch (_) { closing = []; }
      if (!Array.isArray(closing)) closing = closing ? [closing] : [];
      if (!closing.length) return reply.code(400).send({ error: 'Нет отмеченных закрывающих' });
      const removed = closing.pop();
      const ops = (doc.ops_status === 'done' && !closing.length) ? 'wait_closing' : doc.ops_status;
      const { rows } = await db.query(
        `UPDATE doc_registry SET closing_json=$2::jsonb, ops_status=$3, updated_by=$4, updated_at=NOW()
         WHERE id=$1 RETURNING *`,
        [id, JSON.stringify(closing), ops, req.user.id]
      );
      await audit(db, id, req.user.id, 'quick_unmark_sf', { ops, removed: removed || null });
      return decorate(rows[0], req.user.id);
    }

    if (b.action === 'mark_paid') {
      // Ручная отметка «оплачено» — без вложения и без очереди согласования
      // (для старых оплат, где цепочка не нужна).
      // 06.11.2026: оплата ≠ закрывающие. Раньше mark_paid сразу ставил ops=done
      // → после импорта/ручной оплаты горело «Закрыто» без акта/УПД/чека.
      const allowed = ['ADMIN', 'BUH', 'TO', 'HEAD_TO', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'DIRECTOR'];
      if (!allowed.includes(req.user.role)) {
        return reply.code(403).send({ error: 'Отметить оплату может бухгалтерия, администратор или директор' });
      }
      const closed = traffic.hasClosingDoc(doc);
      let nextOps = doc.ops_status;
      if (['wait_pay', 'draft'].includes(String(doc.ops_status || ''))) {
        nextOps = closed ? 'done' : 'wait_sf';
      } else if (['wait_sf', 'wait_closing'].includes(String(doc.ops_status || ''))) {
        nextOps = closed ? 'done' : doc.ops_status;
      } else if (String(doc.ops_status || '') === 'done' && !closed) {
        nextOps = 'wait_sf';
      }
      /* D-557 (01.12.2026, заказчик): «если срок для постоплаты прошёл —
         ждём подтверждения бухгалтера, никак иначе».
         Здесь отметка РУЧНАЯ (её ставит бухгалтер/директор), поэтому она
         разрешена — но для постоплатного контрагента требуем явного
         подтверждения: без флага `confirm_postpay` отказываем и объясняем,
         почему. Так «массовая отметка по дате» не зацепит постоплату по
         ошибке, а осознанное действие бухгалтера пройдёт. */
      try {
        const postpay = require('../services/postpay');
        const chk = await postpay.isPostpayContractor(db, { name: doc.counterparty_name, inn: doc.counterparty_inn });
        if (chk.isPostpay && !(req.body && req.body.confirm_postpay === true)) {
          return reply.code(409).send({
            error: 'Постоплата: нужна отметка бухгалтера',
            code: 'postpay_confirm_required',
            closed_by: chk.matched,
            hint: '«' + (chk.matched || doc.counterparty_name) + '» работает по постоплате: срок оплаты ещё не значит, '
              + 'что деньги ушли. Подтвердите оплату отдельно — это защита от массовой отметки по дате.',
          });
        }
      } catch (_) { /* проверка не должна ломать ручную отметку */ }
      const { rows } = await db.query(
        `UPDATE doc_registry SET pay_status='paid', ops_status=$3,
           updated_by=$2, updated_at=NOW() WHERE id=$1 RETURNING *`,
        [id, req.user.id, nextOps]
      );
      await audit(db, id, req.user.id, 'quick_mark_paid', { manual: true, note: 'отмечено вручную, без согласования', ops: nextOps, closed });
      return decorate(rows[0], req.user.id);
    }

    if (b.action === 'due') {
      const sets = []; const vals = [];
      for (const f of ['delivery_due_at', 'payment_due_at', 'sf_due_at']) {
        if (b[f] !== undefined) { vals.push(b[f] || null); sets.push(`${f}=$${vals.length}`); }
      }
      if (!sets.length) return reply.code(400).send({ error: 'Укажите delivery_due_at / payment_due_at / sf_due_at' });
      vals.push(req.user.id, id);
      const { rows } = await db.query(
        `UPDATE doc_registry SET ${sets.join(',')}, updated_by=$${vals.length - 1}, updated_at=NOW()
         WHERE id=$${vals.length} RETURNING *`, vals
      );
      const inc = calcIncomplete(rows[0]);
      await db.query(`UPDATE doc_registry SET is_incomplete=$2, incomplete_reasons=$3::text[] WHERE id=$1`,
        [id, inc.is_incomplete, inc.incomplete_reasons]);
      await audit(db, id, req.user.id, 'quick_due', b);
      return decorate({ ...rows[0], ...inc }, req.user.id);
    }

    // V394: кладовщик отметил «СФ получена» (первый шаг двухшагового флоу).
    // Отметку получает владелец/бухгалтерия и подтверждает (второй шаг, action=sf).
    if (b.action === 'receive_sf') {
      if (!WH_ROLES.has(req.user.role)) return reply.code(403).send({ error: 'Только склад / бух / admin' });
      const { rows } = await db.query(
        `UPDATE doc_registry SET sf_received_at = COALESCE(sf_received_at, CURRENT_DATE),
           wh_status = CASE WHEN wh_status IN ('none','await') THEN 'received' ELSE wh_status END,
           updated_by=$2, updated_at=NOW()
         WHERE id=$1 RETURNING *`,
        [id, req.user.id]
      );
      await audit(db, id, req.user.id, 'wh_receive_sf', {});
      await notifyDocOwner(db, rows[0], `📦 Кладовщик отметил получение СФ: ${docLabel(rows[0])}`,
        'Требуется подтверждение ответственного за документы.');
      return decorate(rows[0], req.user.id);
    }

    if (b.action === 'wh') {
      if (!WH_ROLES.has(req.user.role)) return reply.code(403).send({ error: 'Только склад / бух / admin' });
      const curWh = doc.wh_status || 'none';
      const idx = WH_CHAIN.indexOf(curWh);
      const next = b.wh_status || WH_CHAIN[Math.min(idx + 1, WH_CHAIN.length - 1)];
      if (!WH_CHAIN.includes(next)) return reply.code(400).send({ error: 'Неверный wh_status' });
      if (b.wh_status) {
        const wantIdx = WH_CHAIN.indexOf(b.wh_status);
        if (wantIdx !== idx + 1 && b.wh_status !== curWh) {
          return reply.code(409).send({ error: `Ожидается: ${WH_CHAIN[Math.min(idx + 1, WH_CHAIN.length - 1)]}`, current: curWh });
        }
      } else if (curWh === 'buh_ok') {
        return reply.code(409).send({ error: 'Цепочка уже завершена', current: curWh });
      }
      const { rows } = await db.query(
        `UPDATE doc_registry SET wh_status=$2, updated_by=$3, updated_at=NOW() WHERE id=$1 RETURNING *`,
        [id, next, req.user.id]
      );
      await audit(db, id, req.user.id, 'quick_wh', { from: curWh, to: next });
      return decorate(rows[0], req.user.id);
    }

    return reply.code(400).send({ error: 'action: sf|unmark_sf|due|wh|pay|mark_paid' });
  });

  // ───────────────────────────────────────────────────────────────────────
  // V498: ЗАЯВКИ (перевозка / вывоз / утилизация / услуга).
  //
  // Заказчик 16.11.2026 (Виктор Баринов): «заявка означает, что договорные
  // отношения уже есть, но счёт выставят после услуги. Строка в реестре нужна,
  // но она должна выглядеть иначе: плашка ЗАЯВКА, условия оплаты, без СФ и
  // доставки. Когда придёт счёт — связать, чтобы не создавать новую строку».
  // ───────────────────────────────────────────────────────────────────────

  /**
   * GET /:id/request-options — что можно показать в карточке заявки.
   * Отдаёт открытые заявки того же контрагента и связанный счёт (если есть).
   */
  fastify.get('/:id/request-options', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    const { rows } = await db.query(
      `SELECT id, package_type, invoice_number, invoice_date, amount_gross,
              counterparty_name, counterparty_inn, request_kind, request_route,
              request_terms, request_period, request_linked_doc_id
         FROM doc_registry WHERE id=$1 AND deleted_at IS NULL`, [id]);
    const doc = rows[0];
    if (!doc) return reply.code(404).send({ error: 'Не найдено' });

    // Для заявки: связанный счёт и «похожие» счета того же контрагента без заявки.
    // Для счёта: открытые заявки того же контрагента.
    let linkedInvoice = null;
    let candidates = [];
    if (String(doc.package_type) === 'request') {
      if (doc.request_linked_doc_id) {
        linkedInvoice = (await db.query(
          `SELECT id, invoice_number, invoice_date, amount_gross, ops_status, pay_status
             FROM doc_registry WHERE id=$1 AND deleted_at IS NULL`, [doc.request_linked_doc_id])).rows[0] || null;
      }
      if (!linkedInvoice) {
        candidates = (await db.query(
          `SELECT id, invoice_number, invoice_date, amount_gross, ops_status, pay_status
             FROM doc_registry
            WHERE deleted_at IS NULL AND dir='in' AND package_type='invoice'
              AND payment_invoice_id IS NULL
              AND (($1::text <> '' AND regexp_replace(COALESCE(counterparty_inn,''),'\\D','','g') = $1)
                   OR lower(COALESCE(counterparty_name,'')) = lower(COALESCE($2,'')))
            ORDER BY invoice_date DESC NULLS LAST, id DESC LIMIT 50`,
          [String(doc.counterparty_inn || '').replace(/\D/g, ''), doc.counterparty_name || ''])).rows;
      }
    } else {
      const reqMatch = require('../services/request-match');
      candidates = await reqMatch.listOpenRequests(db, {
        counterparty_inn: doc.counterparty_inn,
        counterparty_name: doc.counterparty_name,
        excludeDocId: doc.id,
      });
    }

    return {
      doc: {
        id: doc.id,
        package_type: doc.package_type,
        is_request: String(doc.package_type) === 'request',
        invoice_number: doc.invoice_number,
        invoice_date: doc.invoice_date,
        amount_gross: Number(doc.amount_gross) || 0,
        counterparty_name: doc.counterparty_name,
        counterparty_inn: doc.counterparty_inn,
        request_kind: doc.request_kind || null,
        request_route: doc.request_route || null,
        request_terms: doc.request_terms || null,
        request_period: doc.request_period || null,
        request_linked_doc_id: doc.request_linked_doc_id || null,
      },
      linked_invoice: linkedInvoice,
      candidates,
    };
  });

  /**
   * POST /:id/link-request — связать счёт с заявкой (или наоборот).
   * Тело: { request_id } — id заявки; счёт берётся из :id.
   *       { invoice_id } — если :id это заявка.
   */
  fastify.post('/:id/link-request', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    const b = req.body || {};
    const { rows } = await db.query(
      `SELECT id, package_type FROM doc_registry WHERE id=$1 AND deleted_at IS NULL`, [id]);
    const doc = rows[0];
    if (!doc) return reply.code(404).send({ error: 'Не найдено' });

    let invoiceId;
    let requestId;
    if (String(doc.package_type) === 'request') {
      requestId = id;
      invoiceId = parseInt(b.invoice_id, 10);
    } else {
      invoiceId = id;
      requestId = parseInt(b.request_id, 10);
    }
    if (!Number.isFinite(invoiceId) || !Number.isFinite(requestId)) {
      return reply.code(400).send({ error: 'Нужны id счёта и заявки' });
    }

    try {
      const reqMatch = require('../services/request-match');
      const res = await reqMatch.linkRequest(db, invoiceId, requestId, {
        reason: 'manual', log: req.log,
      });
      await audit(db, invoiceId, req.user.id, 'link_request', { request_id: requestId });
      return res;
    } catch (e) {
      return reply.code(400).send({ error: e.message || 'Не удалось связать' });
    }
  });

  /**
   * POST /:id/unlink-request — разорвать связку «счёт ↔ заявка».
   */
  fastify.post('/:id/unlink-request', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    const upd = await db.query(
      `UPDATE doc_registry SET request_linked_doc_id = NULL, updated_at = NOW()
        WHERE (request_linked_doc_id = $1 OR id = $1) AND deleted_at IS NULL
        RETURNING id, package_type`, [id]);
    if (!upd.rowCount) return reply.code(404).send({ error: 'Связка не найдена' });
    await audit(db, id, req.user.id, 'unlink_request', {});
    return { ok: true, updated: upd.rowCount };
  });

  /**
   * POST /:id/request-invoice — «Добавить счёт» из строки заявки.
   *
   * Заказчик: «можно добавить в счёт по кнопке в строке, а можно добавить
   * кнопку связать счёт или добавить счёт — открывается модалка, загружаем
   * счёт, он разбирается, и строка переходит из заявки в счёт».
   *
   * Принимает уже загруженный файл (docId существующей строки) и связывает.
   * Если передан `invoice_doc_id` — просто связываем.
   */
  fastify.post('/:id/request-invoice', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    const { rows } = await db.query(
      `SELECT id, package_type FROM doc_registry WHERE id=$1 AND deleted_at IS NULL`, [id]);
    if (!rows[0] || String(rows[0].package_type) !== 'request') {
      return reply.code(400).send({ error: 'Это не заявка' });
    }
    const invoiceId = parseInt((req.body || {}).invoice_doc_id, 10);
    if (!Number.isFinite(invoiceId)) {
      return reply.code(400).send({
        error: 'Нужен invoice_doc_id — строка счёта, загруженная в реестр',
        hint: 'Загрузите счёт через «Внести документ», затем свяжите',
      });
    }
    try {
      const reqMatch = require('../services/request-match');
      const res = await reqMatch.linkRequest(db, invoiceId, id, { reason: 'from_request', log: req.log });
      await audit(db, id, req.user.id, 'request_invoice', { invoice_doc_id: invoiceId });
      return res;
    } catch (e) {
      return reply.code(400).send({ error: e.message || 'Не удалось связать' });
    }
  });

  fastify.post('/:id/link-expense', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });
    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    const { rows: found } = await db.query('SELECT * FROM doc_registry WHERE id=$1 AND deleted_at IS NULL', [id]);
    const doc = found[0];
    if (!doc) return reply.code(404).send({ error: 'Не найдено' });
    if (doc.work_expense_id) {
      const ex = await db.query('SELECT * FROM work_expenses WHERE id=$1', [doc.work_expense_id]);
      return { work_expense_id: doc.work_expense_id, expense: ex.rows[0] || null, existing: true };
    }
    const b = req.body || {};
    if (b.work_expense_id) {
      await db.query(`UPDATE doc_registry SET work_expense_id=$2, updated_by=$3, updated_at=NOW() WHERE id=$1`,
        [id, b.work_expense_id, req.user.id]);
      await audit(db, id, req.user.id, 'link_expense', { work_expense_id: b.work_expense_id });
      return { work_expense_id: b.work_expense_id, existing: false, linked: true };
    }
    if (!doc.work_id) return reply.code(400).send({ error: 'Нужен work_id' });
    const { insertWorkExpense } = require('../services/work-expense-writer');
    // expense-dedup-object (17.10.2026): ключ `invoice:<id>` ловит дубль между
    // ручной привязкой и авто-расходом после оплаты. Но у старых записей ключ
    // другой (`doc_registry:<id>`) — дополнительно проверяем по работе+сумме+номеру,
    // чтобы не задвоить уже существующий расход.
    // ВАЖНО: у work_expenses НЕТ deleted_at — фильтровать по нему нельзя (упало бы и молча съелось).
    const dup = await db.query(
      `SELECT id FROM work_expenses
        WHERE work_id=$1
          AND COALESCE(source_key,'') NOT IN ($2, $5)
          AND ABS(amount - $3::numeric) < 0.01
          AND ($4::varchar IS NULL OR doc_number IS NULL OR doc_number = $4)
        LIMIT 1`,
      [doc.work_id, `invoice:${doc.id}`, num(doc.amount_gross) || num(b.amount) || 0, doc.invoice_number || null,
        `doc_registry:${doc.id}`]
    ).catch(() => ({ rows: [] }));
    if (dup.rows[0]) {
      await db.query(`UPDATE doc_registry SET work_expense_id=$2, updated_by=$3, updated_at=NOW() WHERE id=$1 AND work_expense_id IS NULL`,
        [id, dup.rows[0].id, req.user.id]).catch(() => {});
      await audit(db, id, req.user.id, 'link_expense_found', { work_expense_id: dup.rows[0].id });
      return { work_expense_id: dup.rows[0].id, existing: true, found_by_match: true };
    }
    const expense = await insertWorkExpense(db, {
      work_id: doc.work_id,
      category: b.category || 'materials',
      subcategory: b.subcategory || 'other',
      amount: num(doc.amount_gross) || num(b.amount),
      date: doc.invoice_date || today(),
      description: b.description || `Doc Hub #${doc.id} ${doc.invoice_number || ''}`.trim(),
      supplier: doc.counterparty_name || null,
      doc_number: doc.invoice_number || null,
      vat_rate: doc.has_vat ? num(doc.vat_rate) : 0,
      vat_amount: num(doc.vat_amount),
      amount_ex_vat: num(doc.amount_net),
      payment_method: b.payment_method || 'bank',
      source_table: 'doc_registry',
      source_id: doc.id,
      // ЕДИНЫЙ ключ расхода по счёту (см. expense-dedup-object, 17.10.2026):
      // тот же ключ ставит autoWorkExpense после оплаты. Иначе один счёт давал
      // ДВА расхода по объекту (ручная привязка + авто-после-оплаты).
      source_key: `invoice:${doc.id}`,
      status: 'pending',
      created_by: req.user.id,
      // V439: amount_gross — сумма С НДС (см. computeAmounts). Явно фиксируем базу,
      // иначе форма/отчёт угадывают её по контексту и получают расхождение (#406).
      vat_basis: doc.has_vat ? 'gross' : 'net'
    });
    await db.query(`UPDATE doc_registry SET work_expense_id=$2, updated_by=$3, updated_at=NOW() WHERE id=$1`,
      [id, expense.id, req.user.id]);
    await audit(db, id, req.user.id, 'create_expense', { work_expense_id: expense.id });
    return { work_expense_id: expense.id, expense, existing: false };
  });

  /**
   * GET /:id/file — отдать файл строки реестра (счёт, скан, вложение).
   *
   * D-382 (запрос заказчика 27.10.2026: «чтобы он мог скачать счета и
   * документы»). У реестра не было своего роута файла: `/api/doc-registry/:id/file`
   * возвращал 404, потому что такой маршрут есть только у payment-invoices
   * (файл ЗАЯВКИ, не строки реестра). Дима видел строки, но открыть скан
   * не мог.
   *
   * Источник файла, в порядке приоритета:
   *   1. `attachments[0].url` — вложения строки;
   *   2. `original_path_url` — скан счёта, загруженный при создании.
   *
   * Путь проверяется через safeUploadPath: файл обязан лежать внутри uploads/,
   * иначе это чтение произвольного файла сервера от имени сотрудника.
   */
  fastify.get('/:id/file', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });

    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }

    // D-385: `package_type` нужен ниже, чтобы отличить письмо ОБС от счёта и
    // отдать для письма бланк, а не текст из PDF. В выборке его не было, а
    // условие всё равно проверяло `doc.package_type` — то есть всегда false.
    const { rows } = await db.query(
      `SELECT id, attachments, original_path_url, invoice_number, package_type
         FROM doc_registry WHERE id=$1 AND deleted_at IS NULL`, [id]);
    const doc = rows[0];
    if (!doc) return reply.code(404).send({ error: 'Не найдено' });

    let atts = doc.attachments;
    if (typeof atts === 'string') { try { atts = JSON.parse(atts); } catch (_) { atts = []; } }
    if (!Array.isArray(atts)) atts = [];

    const first = atts.find((a) => a && (a.url || a.path)) || null;
    const url = (first && (first.url || first.path)) || doc.original_path_url;
    if (!url) return reply.code(404).send({ error: 'Файл не приложен' });

    let decoded = String(url);
    try { decoded = decodeURIComponent(url); } catch (_) { /* как есть */ }

    const fsPath = safeUploadPath(decoded, { subdir: 'doc-hub' })
      || safeUploadPath(decoded, { subdir: path.join('doc-hub', 'obs-letters') })
      || safeUploadPath(decoded);
    if (!fsPath) return reply.code(400).send({ error: 'Недопустимый путь к файлу' });
    if (!fs.existsSync(fsPath)) return reply.code(404).send({ error: 'Файл отсутствует на диске' });

    // D-383: выгрузка в Word. Заказчик 27.10.2026: «нужно не только в PDF,
    // но и в Word». PDF нельзя редактировать, а бухгалтерии и юристам часто
    // нужно поправить формулировку или вставить в свой документ, поэтому
    // рядом с PDF отдаём DOCX.
    //
    // Конверсия: PDF → текст (pdftotext) → DOCX (mammoth не умеет собирать,
    // поэтому используем libreoffice: PDF → DOCX напрямую). LibreOffice
    // есть на проде (24.2.7). Файл готовится по запросу и кэшируется рядом
    // с исходником, чтобы не конвертировать один и тот же счёт повторно.
    const wantDocx = String((req.query && req.query.format) || '').toLowerCase() === 'docx';
    if (wantDocx) {
      const basePath = fsPath.replace(/\.[^.]+$/, '');
      const cached = `${basePath}.docx`;
      const docxName = `${path.basename(basePath)}.docx`;

      const sendDocx = (buf) => {
        reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        reply.header('Content-Disposition', `attachment; filename="${encodeURIComponent(docxName)}"`);
        reply.header('X-Asgard-Docx-Note', 'text-only');
        return reply.send(buf);
      };

      // Кэш: повторный запрос того же счёта не конвертируем заново.
      // D-384: письмо для ОБС отдаём с ОФИЦИАЛЬНОГО БЛАНКА (шаблон
      // customer-letter-tpl.docx: логотип, реквизиты, подпись, печать),
      // а не текстом из PDF. Текстовый DOCX остаётся запасным вариантом
      // для счетов поставщиков, у которых нет бланка АСГАРД.
      if (fs.existsSync(cached)) return sendDocx(fs.readFileSync(cached));

      try {
        // Письмо для ОБС: официальный бланк через docxtemplater.
        //
        // D-385: здесь стояло `kind === 'letter'` — переменная `kind` в этой
        // функции не объявлена, поэтому обращение бросало ReferenceError,
        // ловилось в catch и отдавало 500 «Не удалось подготовить Word».
        // Word не собирался НИ РАЗУ для письма ОБС. Тип документа
        // берём из самой строки реестра.
        if (doc.package_type === 'letter') {
          // Для письма нужен РОДИТЕЛЬСКИЙ счёт: у письма package_type='letter',
          // а данные (объект, договор, позиции) — в счёте.
          const parent = (await db.query(
            `SELECT id FROM doc_registry WHERE obs_letter_doc_id = $1 AND deleted_at IS NULL LIMIT 1`,
            [id])).rows[0];
          const srcId = parent ? parent.id : id;
          const { generateObsLetterDocx } = require('../services/obs-letter-docx');
          const buf = await generateObsLetterDocx(db, srcId, {
            number: String(doc.invoice_number || '').replace(/^Исх\.\s*/i, '') || undefined,
          });
          try { fs.writeFileSync(cached, buf); } catch (_) { /* кэш не критичен */ }
          return sendDocx(buf);
        }

        const { pdfToDocxBuffer } = require('../services/pdf-to-docx');
        const buf = pdfToDocxBuffer(fsPath, doc.invoice_number || path.basename(basePath));
        try { fs.writeFileSync(cached, buf); } catch (_) { /* кэш не критичен */ }
        return sendDocx(buf);
      } catch (e) {
        // detail уже уходил клиенту, но в journal не было — 16× 500 без причины в логах.
        // Обработчик объявлен как `(req, reply)`, а обращались к `request`:
        // в catch это давало второй ReferenceError вместо записи в лог и
        // внятного 500 (18.11.2026).
        req.log.error({ err: e, docId: id, package_type: doc && doc.package_type },
          '[doc-registry] file?format=docx failed');
        return reply.code(500).send({
          error: 'Не удалось подготовить Word',
          detail: String(e.message || e).slice(0, 200),
        });
      }
    }

    const ext = path.extname(fsPath).toLowerCase();
    const { safeContentType } = require('../lib/upload-ext');
    const ct = safeContentType(ext, null);
    const name = (first && first.name) || path.basename(fsPath);
    reply.header('Content-Type', ct);
    reply.header('Content-Disposition',
      `${ct === 'application/octet-stream' ? 'attachment' : 'inline'}; filename="${encodeURIComponent(name)}"`);
    return reply.send(fs.createReadStream(fsPath));
  });

  // ─── D-381/D-386: договоры субподряда и лимиты существенности ────────────
  //
  // D-386 (заказчик 28.10.2026): «выбор откуда платим — с ОБС или нет —
  // должна быть у бухгалтерии, может в карточке счёта. Не у инициатора и не
  // у директора а у бухгалтерии. Там же они выбирают с какого договора
  // именно, там же видят индикатор лимита существенности».
  //
  // Поэтому решение по платёжному контуру — ТОЛЬКО бухгалтерия. Раньше здесь
  // были и директора; это расходилось с решением заказчика: директор
  // согласует расход, но каким контуром его провести — вопрос учёта.
  // ADMIN проходит всегда (переопределяется в fastify.requireRoles).
  const OBS_ROLES = ['BUH'];

  // D-386: ADMIN проходит всегда (см. fastify.requireRoles), поэтому здесь
  // он явно, чтобы карточка не прятала блок у админа при отладке.
  const canManageObs = (role) => role === 'ADMIN' || OBS_ROLES.includes(String(role || ''));

  // Директор и бухгалтерия должны видеть остаток лимита по каждому договору
  // и выбрать договор ПЕРЕД созданием письма. Если лимит выработан, ОБС по
  // этому договору запрещён — расход идёт другим путём.
  //
  // Почему не хардкод: у АСГАРД два действующих договора с ГСП Ремонт
  // (КР320п26 на 1,5 млн и КР-433п26 на 3 млн), и список будет меняться.
  fastify.get('/subcontracts', auth, async (req) => {
    const workId = parseInt(req.query && req.query.work_id, 10) || null;

    const params = [];
    let where = 'a.is_active = TRUE';
    if (Number.isFinite(workId)) {
      params.push(workId);
      where += ` AND (a.work_id = $${params.length} OR a.work_id IS NULL)`;
    }

    const { rows } = await db.query(
      `SELECT a.id, a.number, a.agreement_date, a.customer_name, a.work_id,
              a.limit_amount, a.currency, a.note,
              s.spent_amount, s.remaining, s.used_pct, s.exhausted
         FROM subcontract_agreements a, subcontract_limit_state(a.id) s
        WHERE ${where}
        ORDER BY a.agreement_date DESC`, params);

    return {
      items: rows.map((r) => ({
        ...r,
        limit_amount: Number(r.limit_amount) || 0,
        spent_amount: Number(r.spent_amount) || 0,
        remaining: Number(r.remaining) || 0,
        used_pct: Number(r.used_pct) || 0,
        exhausted: !!r.exhausted,
      })),
    };
  });

  /**
   * D-386: НАСТРОЙКА ДОГОВОРОВ ОБС — только админ.
   *
   * Заказчик 28.10.2026: «нужна настройка договоров ОБС счета админу».
   * До этого договоры можно было только ЧИТАТЬ: список приходил из
   * /subcontracts, а завести новый или поправить лимит было нечем — только
   * руками в psql. Теперь у админа есть полный набор операций.
   *
   * Почему только ADMIN, а не BUH: лимит существенности — это условие
   * договора с контрагентом, а не текущая бухгалтерская операция. Ошибка в
   * лимите разрешает или запрещает платежи по всему договору, поэтому
   * правит тот, кто отвечает за договорную базу.
   */
  const SUBCONTRACT_ADMIN_ROLES = ['ADMIN'];
  /**
   * V486: кто может ЗАВЕСТИ ОБС-счёт из модалки письма.
   *
   * Заказчик 11.11.2026: «надо сделать, чтобы можно было в модалке добавить и
   * привязать, и чтобы РП и ТО могли это сделать тоже». Раньше заводил только
   * админ (`SUBCONTRACT_ADMIN_ROLES`), и человек, у которого нет ОБС под его
   * объект, оставался без письма — его отправляли к админу.
   *
   * Договоры субподряда (лимиты) по-прежнему только админ: ошибка в лимите
   * разрешает платежи за пределы договора. А справочник ОБС-счетов — это
   * реквизиты для письма, не денежный лимит, поэтому его могут вести и РП/ТО.
   */
  const OBS_ACCOUNT_ROLES = ['ADMIN', 'BUH', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'OFFICE_MANAGER'];
  const isSubcontractAdmin = (role) => String(role || '').toUpperCase() === 'ADMIN';

  /** Проверка полей договора. Возвращает {ok, error, data}. */
  function validateSubcontract(body) {
    const b = body || {};
    const number = String(b.number || '').trim();
    if (!number) return { ok: false, error: 'Укажите номер договора' };
    if (number.length > 60) return { ok: false, error: 'Номер договора слишком длинный' };

    const dateRaw = String(b.agreement_date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateRaw)) {
      return { ok: false, error: 'Укажите дату договора в формате ГГГГ-ММ-ДД' };
    }
    const d = new Date(dateRaw + 'T00:00:00Z');
    if (isNaN(d.getTime())) return { ok: false, error: 'Дата договора некорректна' };

    const limit = Number(b.limit_amount);
    if (!Number.isFinite(limit) || limit < 0) {
      return { ok: false, error: 'Лимит существенности — неотрицательное число' };
    }
    if (limit > 1e12) return { ok: false, error: 'Лимит слишком большой — проверьте сумму' };

    const workId = b.work_id === null || b.work_id === '' || b.work_id === undefined
      ? null : parseInt(b.work_id, 10);
    if (workId !== null && !Number.isFinite(workId)) {
      return { ok: false, error: 'Объект (work_id) — число или пусто' };
    }

    return {
      ok: true,
      data: {
        number,
        agreement_date: dateRaw,
        customer_name: b.customer_name ? String(b.customer_name).trim().slice(0, 300) : null,
        customer_inn: b.customer_inn ? String(b.customer_inn).replace(/\D/g, '').slice(0, 12) : null,
        work_id: workId,
        limit_amount: limit,
        currency: String(b.currency || 'RUB').toUpperCase().slice(0, 3),
        note: b.note ? String(b.note).trim().slice(0, 1000) : null,
        is_active: b.is_active === undefined ? true : !!b.is_active,
      },
    };
  }

  // GET /subcontracts/admin — список для настройки (с остатком и привязкой)
  fastify.get('/subcontracts/admin', { preHandler: [fastify.requireRoles(SUBCONTRACT_ADMIN_ROLES)] },
    async (req) => {
      const { rows } = await db.query(
        `SELECT a.*, s.spent_amount, s.remaining, s.used_pct, s.exhausted,
                w.work_title, w.object_name,
                (SELECT count(*)::int FROM doc_registry d
                  WHERE d.subcontract_id = a.id AND d.deleted_at IS NULL) AS docs_count
           FROM subcontract_agreements a
           LEFT JOIN works w ON w.id = a.work_id,
                subcontract_limit_state(a.id) s
          ORDER BY a.is_active DESC, a.agreement_date DESC`);
      return {
        items: rows.map((r) => ({
          ...r,
          limit_amount: Number(r.limit_amount) || 0,
          spent_amount: Number(r.spent_amount) || 0,
          remaining: Number(r.remaining) || 0,
          used_pct: Number(r.used_pct) || 0,
          exhausted: !!r.exhausted,
          docs_count: Number(r.docs_count) || 0,
        })),
      };
    });

  // POST /subcontracts — создать договор
  fastify.post('/subcontracts', { preHandler: [fastify.requireRoles(SUBCONTRACT_ADMIN_ROLES)] },
    async (req, reply) => {
      const v = validateSubcontract(req.body);
      if (!v.ok) return reply.code(400).send({ error: v.error });
      const d = v.data;
      try {
        const { rows } = await db.query(
          `INSERT INTO subcontract_agreements
             (number, agreement_date, customer_name, customer_inn, work_id,
              limit_amount, currency, note, is_active)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
          [d.number, d.agreement_date, d.customer_name, d.customer_inn, d.work_id,
            d.limit_amount, d.currency, d.note, d.is_active]);
        return { ok: true, item: rows[0] };
      } catch (e) {
        if (e.code === '23505') {
          return reply.code(409).send({
            error: `Договор ${d.number} от ${d.agreement_date} уже есть в справочнике`,
            hint: 'Откройте существующий и поправьте лимит — дубль создавать нельзя.',
          });
        }
        throw e;
      }
    });

  // PATCH /subcontracts/:sid — изменить договор (номер, дата, лимит, объект)
  fastify.patch('/subcontracts/:sid', { preHandler: [fastify.requireRoles(SUBCONTRACT_ADMIN_ROLES)] },
    async (req, reply) => {
      const sid = parseInt(req.params.sid, 10);
      if (!Number.isFinite(sid)) return reply.code(400).send({ error: 'Неверный ID договора' });

      const cur = await db.query('SELECT * FROM subcontract_agreements WHERE id=$1', [sid]);
      const old = cur.rows[0];
      if (!old) return reply.code(404).send({ error: 'Договор не найден' });

      const v = validateSubcontract(req.body);
      if (!v.ok) return reply.code(400).send({ error: v.error });
      const d = v.data;

      // D-386: смена лимита вниз не должна молча ломать уже привязанные счета.
      // Считаем, сколько расходов уже проведено по договору.
      const used = await db.query(
        'SELECT spent_amount FROM subcontract_limit_state($1)', [sid]);
      const spent = Number(used.rows[0] && used.rows[0].spent_amount) || 0;
      if (d.limit_amount < spent) {
        return reply.code(409).send({
          error: `Лимит не может быть меньше уже израсходованного (${spent.toFixed(2)} руб.)`,
          hint: 'Уменьшить лимит ниже фактических расходов нельзя — это исказит остаток.',
          spent_amount: spent,
        });
      }

      try {
        const { rows } = await db.query(
          `UPDATE subcontract_agreements SET
             number=$2, agreement_date=$3, customer_name=$4, customer_inn=$5,
             work_id=$6, limit_amount=$7, currency=$8, note=$9, is_active=$10,
             updated_at=NOW()
           WHERE id=$1 RETURNING *`,
          [sid, d.number, d.agreement_date, d.customer_name, d.customer_inn,
            d.work_id, d.limit_amount, d.currency, d.note, d.is_active]);
        return { ok: true, item: rows[0], limit_changed: Number(old.limit_amount) !== d.limit_amount };
      } catch (e) {
        if (e.code === '23505') {
          return reply.code(409).send({ error: 'Договор с таким номером и датой уже есть' });
        }
        throw e;
      }
    });

  /**
   * DELETE /subcontracts/:sid — удалить договор из справочника.
   *
   * Удалять можно ТОЛЬКО пустой: если к договору привязаны счета, удаление
   * стёрло бы основание платежей. Тогда предлагаем деактивировать — он
   * перестанет предлагаться в карточке, но история останется.
   */
  fastify.delete('/subcontracts/:sid', { preHandler: [fastify.requireRoles(SUBCONTRACT_ADMIN_ROLES)] },
    async (req, reply) => {
      const sid = parseInt(req.params.sid, 10);
      if (!Number.isFinite(sid)) return reply.code(400).send({ error: 'Неверный ID договора' });

      const linked = await db.query(
        `SELECT count(*)::int AS n FROM doc_registry
          WHERE subcontract_id=$1 AND deleted_at IS NULL`, [sid]);
      const n = Number(linked.rows[0] && linked.rows[0].n) || 0;
      if (n > 0) {
        return reply.code(409).send({
          error: `К договору привязано счетов: ${n}. Удалить нельзя`,
          hint: 'Деактивируйте договор — он перестанет предлагаться, история сохранится.',
          docs_count: n,
        });
      }
      const del = await db.query('DELETE FROM subcontract_agreements WHERE id=$1 RETURNING id', [sid]);
      if (!del.rowCount) return reply.code(404).send({ error: 'Договор не найден' });
      return { ok: true, deleted: sid };
    });

  /**
   * GET /subcontracts/unlinked — ОБС-счета БЕЗ привязки к договору.
   *
   * D-386, найдено 28.10.2026: 16 из 17 ОБС-счетов (1,02 млн ₽) шли без
   * subcontract_id, из-за чего лимит существенности по ним НЕ расходовался.
   * Остаток выглядел больше, чем есть, и бухгалтерия могла провести платёж
   * за пределы лимита, не заметив этого.
   *
   * Отдаём счётчик и сумму — справочник показывает предупреждение.
   */
  fastify.get('/subcontracts/unlinked', { preHandler: [fastify.requireRoles(SUBCONTRACT_ADMIN_ROLES)] },
    async () => {
      const { rows } = await db.query(
        `SELECT count(*)::int AS count, COALESCE(SUM(amount_gross), 0)::numeric AS amount
           FROM doc_registry
          WHERE payment_source = 'obs' AND subcontract_id IS NULL AND deleted_at IS NULL`);
      const r = rows[0] || {};
      return { count: Number(r.count) || 0, amount: Number(r.amount) || 0 };
    });

  /**
   * GET /subcontracts/unlinked/list — сами счета, чтобы бухгалтерия их нашла.
   */
  fastify.get('/subcontracts/unlinked/list', { preHandler: [fastify.requireRoles(SUBCONTRACT_ADMIN_ROLES)] },
    async () => {
      const { rows } = await db.query(
        `SELECT id, invoice_number, invoice_date, counterparty_name, amount_gross,
                contract_label, payment_source
           FROM doc_registry
          WHERE payment_source = 'obs' AND subcontract_id IS NULL AND deleted_at IS NULL
          ORDER BY amount_gross DESC NULLS LAST, id DESC
          LIMIT 200`);
      return {
        items: rows.map((r) => ({ ...r, amount_gross: Number(r.amount_gross) || 0 })),
      };
    });

  /**
   * PATCH /:id/subcontract — выбрать договор для строки реестра.
   * body: { subcontract_id: number | null }
   *
   * Выбор делает директор (или бухгалтерия) ДО формирования письма: в письме
   * должно стоять основание конкретного договора, а лимит считается по нему.
   */
  fastify.patch('/:id/subcontract', { preHandler: [fastify.requireRoles(OBS_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });

    const raw = req.body && req.body.subcontract_id;
    const subId = raw === null || raw === undefined || raw === '' ? null : parseInt(raw, 10);
    if (subId !== null && isNaN(subId)) {
      return reply.code(400).send({ error: 'subcontract_id: число или null' });
    }

    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }

    if (subId !== null) {
      const sc = await db.query(
        `SELECT a.id, a.number, a.limit_amount,
                s.spent_amount, s.remaining, s.exhausted
           FROM subcontract_agreements a, subcontract_limit_state(a.id) s
          WHERE a.id = $1 AND a.is_active = TRUE`, [subId]);
      const a = sc.rows[0];
      if (!a) return reply.code(404).send({ error: 'Договор не найден или неактивен' });

      // Лимит выработан — ОБС по этому договору запрещён.
      if (a.exhausted) {
        return reply.code(409).send({
          error: `Лимит существенности по договору ${a.number} выработан`,
          detail: `Лимит ${a.limit_amount}, использовано ${a.spent_amount}. ОБС по этому договору недоступен.`,
          subcontract_id: a.id,
          exhausted: true,
        });
      }
    }

    const { rows } = await db.query(
      `UPDATE doc_registry SET subcontract_id=$2, updated_by=$3, updated_at=NOW()
        WHERE id=$1 RETURNING id, subcontract_id`,
      [id, subId, req.user.id]);

    await audit(db, id, req.user.id, 'subcontract_set', { subcontract_id: subId });
    return { ok: true, ...rows[0] };
  });

  // РП, офис, инициатор счёта — не могут: это выбор платёжного контура,
  // а не свойство заявки. Каждая смена пишется в аудит, чтобы на вопрос
  // «кто переключил на ОБС» был ответ с именем и временем.
  // (OBS_ROLES объявлен выше, в блоке D-381 — он нужен и там.)

  /**
   * V473: право создавать письмо для ОБС.
   *
   * Решение заказчика 07.11.2026: кнопка нужна не только бухгалтерии, но и
   * тому, кто ведёт счёт (инициатор/ответственный/РП), и Д. Путкову — у него
   * персональный полный обзор реестра (`users.doc_full_view`), поэтому он
   * видит любой счёт и может написать по нему письмо.
   *
   * Правило считается по ФАКТУ видимости строки, а не по роли в localStorage:
   * если человек эту строку видит и она его (или у него полный обзор), письмо
   * он создать может. Врать клиенту нечем — проверка только на сервере.
   */
  const OBS_LETTER_ROLES = ['ADMIN', 'BUH', 'OFFICE_MANAGER', 'TO', 'HEAD_TO', 'PROC'];
  async function canCreateObsLetter(user, doc) {
    if (!user || !doc) return false;
    const role = String(user.role || '').toUpperCase();
    if (OBS_LETTER_ROLES.includes(role)) return true;
    const uid = Number(user.id) || 0;
    if (!uid) return false;
    if (Number(doc.created_by) === uid) return true;
    if (Number(doc.doc_owner_id) === uid) return true;
    if (Number(doc.pm_id) === uid) return true;
    // Персональный полный обзор (D-382): флаг читаем из БД.
    try {
      const r = await db.query('SELECT doc_full_view FROM users WHERE id=$1', [uid]);
      if (r.rows[0] && r.rows[0].doc_full_view) return true;
    } catch (_) { /* нет колонки/БД — считаем, что нет */ }
    return false;
  }

  /**
   * GET /obs-accounts — справочник ОБС-счетов для модалки.
   * PATCH/POST/DELETE — только ADMIN: это реквизиты, а не операция.
   */
  fastify.get('/obs-accounts', auth, async () => {
    const { rows } = await db.query(
      `SELECT a.*, w.object_name
         FROM obs_accounts a
         LEFT JOIN works w ON w.id = a.work_id
        WHERE a.is_active
        ORDER BY a.name`);
    return { items: rows };
  });

  fastify.post('/obs-accounts', {
    preHandler: [fastify.requireRoles(OBS_ACCOUNT_ROLES)],
  }, async (req, reply) => {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) return reply.code(400).send({ error: 'Название ОБС обязательно' });
    // V486: объект (work_id) — чтобы список ОБС в модалке показывал счета
    // «своего» объекта первыми. РП и ТО заводят счёт под свой объект.
    let workId = null;
    if (b.work_id !== undefined && b.work_id !== null && b.work_id !== '') {
      workId = parseInt(b.work_id, 10);
      if (!Number.isInteger(workId)) return reply.code(400).send({ error: 'work_id: число или пусто' });
    }
    try {
      const { rows } = await db.query(
        `INSERT INTO obs_accounts
           (name, customer_name, inn, kpp, bank_name, bank_account, bank_corr_account, bank_bik, work_id, note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [name, b.customer_name || null, b.inn || null, b.kpp || null,
          b.bank_name || null, b.bank_account || null, b.bank_corr_account || null,
          b.bank_bik || null, workId, b.note || null]);
      // V486: кто завёл счёт — в журнал. Справочник общий, и при споре нужно
      // понимать, откуда взялись реквизиты.
      await audit(db, null, req.user.id, 'obs_account_created', {
        obs_account_id: rows[0].id, name, work_id: workId,
      }).catch(() => {});
      return { ok: true, item: rows[0] };
    } catch (e) {
      if (String(e.message).includes('uq_obs_accounts_name')) {
        return reply.code(409).send({ error: 'ОБС с таким названием уже есть' });
      }
      throw e;
    }
  });

  fastify.patch('/obs-accounts/:aid', {
    preHandler: [fastify.requireRoles(SUBCONTRACT_ADMIN_ROLES)],
  }, async (req, reply) => {
    const aid = parseInt(req.params.aid, 10);
    if (!Number.isInteger(aid)) return reply.code(400).send({ error: 'Неверный ID' });
    const b = req.body || {};
    const fields = ['name', 'customer_name', 'inn', 'kpp', 'bank_name',
      'bank_account', 'bank_corr_account', 'bank_bik', 'work_id', 'note', 'is_active'];
    const sets = [];
    const vals = [aid];
    for (const f of fields) {
      if (b[f] !== undefined) {
        vals.push(b[f]);
        sets.push(`${f}=$${vals.length}`);
      }
    }
    if (!sets.length) return reply.code(400).send({ error: 'Нет полей для изменения' });
    const { rows } = await db.query(
      `UPDATE obs_accounts SET ${sets.join(', ')}, updated_at=NOW()
        WHERE id=$1 RETURNING *`, vals);
    if (!rows[0]) return reply.code(404).send({ error: 'ОБС не найден' });
    return { ok: true, item: rows[0] };
  });

  fastify.delete('/obs-accounts/:aid', {
    preHandler: [fastify.requireRoles(SUBCONTRACT_ADMIN_ROLES)],
  }, async (req, reply) => {
    const aid = parseInt(req.params.aid, 10);
    if (!Number.isInteger(aid)) return reply.code(400).send({ error: 'Неверный ID' });
    // Мягкое отключение: на исторические письма ссылка должна остаться.
    const { rows } = await db.query(
      `UPDATE obs_accounts SET is_active=false, updated_at=NOW()
        WHERE id=$1 RETURNING id`, [aid]);
    if (!rows[0]) return reply.code(404).send({ error: 'ОБС не найден' });
    return { ok: true };
  });

  /**
   * POST /:id/obs-letter/preview — предпросмотр письма БЕЗ записи в БД.
   *
   * Главное правило: предпросмотр не тратит исходящий номер и не создаёт
   * строк. Иначе каждое «посмотреть, как выйдет» съедало бы номер, а письмо
   * могло так и не понадобиться.
   *
   * `?format=pdf|docx` — формат отдачи (по умолчанию PDF).
   */
  fastify.post('/:id/obs-letter/preview', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });

    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    const row = await db.query(
      `SELECT id, created_by, doc_owner_id, pm_id FROM doc_registry
        WHERE id=$1 AND deleted_at IS NULL`, [id]);
    if (!row.rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    if (!(await canCreateObsLetter(req.user, row.rows[0]))) {
      return reply.code(403).send({ error: 'Нет права создавать письмо по этому счёту' });
    }

    const payload = req.body || {};

    // V486: номер исходящего в предпросмотре.
    //
    // Заказчик 11.11.2026: «почему номер исх не ставится?». Причина: номер
    // выдаётся только при СОХРАНЕНИИ (allocateOutgoingNumber внутри транзакции),
    // а предпросмотр и обе кнопки «Скачать» идут через этот эндпоинт и печатали
    // «Исх. № б/н».
    //
    // Здесь берём СЛЕДУЮЩИЙ номер без инкремента (`getNextOutgoingNumberPreview`),
    // чтобы человек видел реальный номер до сохранения. Счётчик не двигается:
    // если письмо не сохранят, номер достанется следующему — это правильно,
    // «съедать» номера на предпросмотры нельзя.
    //
    // Если у счёта уже есть живое письмо — показываем ЕГО номер (письмо
    // пересоздаётся, номер не меняется).
    if (!payload.preview_number) {
      try {
        // 22.12.2026: при ПЕРЕСОЗДАНИИ письма номер будет НОВЫЙ (recreate
        // выделяет следующий исходящий). Показываем тот номер, который
        // реально уйдёт в документ, а не номер старой редакции. И берём
        // только живую редакцию: после «Удалить письмо» старая переписка
        // остаётся в истории, но номер для превью должен быть следующий.
        const existing = payload.recreate ? { rows: [] } : await db.query(
          `SELECT c.number FROM doc_registry d
             JOIN correspondence c ON c.obs_invoice_doc_id = d.id AND c.deleted_at IS NULL
            WHERE d.id = $1 AND d.obs_letter_doc_id IS NOT NULL AND c.is_current = true
            ORDER BY c.id DESC LIMIT 1`, [id]).catch(() => ({ rows: [] }));
        if (existing.rows[0] && existing.rows[0].number) {
          payload.preview_number = existing.rows[0].number;
        } else {
          const corr = require('../services/correspondence');
          if (typeof corr.getNextOutgoingNumberPreview === 'function') {
            const pv = await corr.getNextOutgoingNumberPreview(db, { date: new Date() });
            if (pv && pv.number) payload.preview_number = pv.number;
          }
        }
      } catch (e) {
        req.log.warn({ err: e, docId: id }, '[obs-letter] preview number');
      }
    }

    const format = String(req.query.format || 'pdf').toLowerCase();
    try {
      if (format === 'docx') {
        const buf = await require('../services/obs-letter').renderObsLetterDocx(db, id, payload);
        reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        reply.header('Content-Disposition', 'inline; filename="obs-letter-preview.docx"');
        return reply.send(buf);
      }
      const res = await require('../services/obs-letter').renderObsLetterPdf(db, id, payload);
      reply.header('Content-Type', 'application/pdf');
      reply.header('Content-Disposition', 'inline; filename="obs-letter-preview.pdf"');
      return reply.send(res.buffer);
    } catch (e) {
      req.log.error({ err: e, docId: id }, '[obs-letter] preview failed');
      return reply.code(500).send({
        error: 'Не удалось собрать предпросмотр',
        detail: String(e.message || e).slice(0, 300),
      });
    }
  });

  /**
   * V473: POST /:id/obs-letter/recreate — новая редакция письма.
   * Старое письмо мягко удаляется из реестра, но остаётся в переписке
   * неактуальной редакцией (is_current=false) — история не теряется.
   */
  fastify.post('/:id/obs-letter/recreate', {
    // D-397 (FAIL верификатора 07.11.2026): право на пересоздание должно
    // совпадать с правом на создание, иначе PM с полным обзором создаёт
    // письмо, но не может его исправить. Проверка — canCreateObsLetter ниже.
    preHandler: [fastify.requireRoles(ALLOWED)],
    schema: { body: { type: 'object', additionalProperties: true, nullable: true } },
  }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    const own = await db.query(
      `SELECT id, created_by, doc_owner_id, pm_id FROM doc_registry
        WHERE id=$1 AND deleted_at IS NULL`, [id]);
    if (!own.rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    if (!(await canCreateObsLetter(req.user, own.rows[0]))) {
      return reply.code(403).send({ error: 'Нет права пересоздавать письмо по этому счёту' });
    }
    try {
      const canSetContour = req.user.role === 'ADMIN' || OBS_ROLES.includes(req.user.role);
      const res = await require('../services/obs-letter-registry')
        .recreateObsLetter(db, id, req.body || {}, { userId: req.user.id, canSetContour });
      return { ok: true, ...res };
    } catch (e) {
      if (e.statusCode) return reply.code(e.statusCode).send({ error: e.message, ...e });
      req.log.error({ err: e, docId: id }, '[obs-letter] recreate failed');
      return reply.code(500).send({ error: 'Не удалось пересобрать письмо' });
    }
  });

  /**
   * V488: DELETE /:id/obs-letter — убрать созданное письмо.
   *
   * Дефект (заказчик 11.11.2026): «нельзя удалить созданое письмо обс».
   * Причина была структурная — письмо живёт отдельной строкой реестра с
   * `package_type='letter'`, а реестр такие строки СКРЫВАЕТ
   * (`doc-registry.js:715: WHERE d.package_type <> 'letter'`). То есть удалять
   * было нечего: строки письма человек не видит, и на счёте-родителе кнопки
   * тоже не было.
   *
   * Что делаем:
   *  - мягко удаляем строку письма (`deleted_at`), файл оставляем на диске —
   *    история переписки не должна теряться;
   *  - снимаем ссылку у счёта (`obs_letter_doc_id = NULL`);
   *  - возвращаем платёжный контур в `regular`, счёт снова платится напрямую;
   *  - сбрасываем `obs_letter_status` в `none`.
   *
   * Право — то же, что на создание (`canCreateObsLetter`): кто завёл письмо,
   * тот может его и убрать. Админ — всегда.
   */
  fastify.delete('/:id/obs-letter', {
    preHandler: [fastify.requireRoles(ALLOWED)],
  }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });
    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }

    const parent = await db.query(
      `SELECT id, created_by, doc_owner_id, pm_id, package_type,
              obs_letter_doc_id, payment_source
         FROM doc_registry
        WHERE id=$1 AND deleted_at IS NULL`, [id]);
    if (!parent.rows[0]) return reply.code(404).send({ error: 'Не найдено' });

    const row = parent.rows[0];
    // Разрешаем вызвать и на самом письме, и на счёте-родителе — фронт может
    // прислать любой из двух id.
    const isLetter = String(row.package_type || '') === 'letter';
    const letterId = isLetter ? Number(row.id) : Number(row.obs_letter_doc_id || 0);
    if (!letterId) {
      return reply.code(409).send({ error: 'У этого счёта нет письма ОБС' });
    }
    const invoiceId = isLetter
      ? (await db.query(
        `SELECT id FROM doc_registry
          WHERE obs_letter_doc_id = $1 AND deleted_at IS NULL LIMIT 1`, [letterId]
      )).rows[0]?.id || null
      : Number(row.id);

    if (!(await canCreateObsLetter(req.user, row))) {
      return reply.code(403).send({ error: 'Нет права удалять письмо по этому счёту' });
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      // Мягкое удаление письма. Файл не трогаем — ссылка на него остаётся
      // в attachments, чтобы при разборе истории было видно, что отправляли.
      await client.query(
        `UPDATE doc_registry
            SET deleted_at = NOW()
          WHERE id = $1 AND deleted_at IS NULL`, [letterId]);

      if (invoiceId) {
        // На счёте-родителе восстанавливаем «как было»: снимаем ссылку на
        // письмо и возвращаем прямой платёж. Колонок obs_letter_number /
        // obs_letter_at в схеме НЕТ (номер письма — это invoice_number строки
        // письма, он читается JOIN'ом как ol.invoice_number); писать в них
        // нельзя — запрос упал бы на «column does not exist».
        await client.query(
          `UPDATE doc_registry
              SET obs_letter_doc_id = NULL,
                  payment_source = CASE WHEN payment_source = 'obs' THEN 'regular' ELSE payment_source END,
                  obs_letter_status = 'none',
                  obs_letter_error = NULL
            WHERE id = $1 AND deleted_at IS NULL`, [invoiceId]);
        // 22.12.2026: удалённое письмо не должно оставаться «текущей»
        // редакцией в переписке — иначе предпросмотр нового письма брал бы
        // его номер, а в истории оно выглядело действующим. Сама запись и
        // файл сохраняются (история не теряется).
        await client.query(
          `UPDATE correspondence
              SET is_current = false, updated_at = NOW()
            WHERE obs_invoice_doc_id = $1 AND deleted_at IS NULL`, [invoiceId]);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      req.log.error({ err: e, docId: id, letterId }, '[obs-letter] delete failed');
      return reply.code(500).send({ error: 'Не удалось удалить письмо' });
    } finally {
      client.release();
    }

    return { ok: true, letter_id: letterId, invoice_id: invoiceId, payment_source: 'regular' };
  });

  /**
   * GET /:id/letter-file — отдать PDF письма для ОБС.
   *
   * D-378 (дефект от верификатора 25.10.2026): фронт открывал
   * `/api/doc-registry/:id/file`, но такого роута не было — 404. Плюс
   * `window.open` не передаёт Bearer-токен, поэтому нужен не прямой URL,
   * а blob через fetch с заголовком.
   *
   * Отдаём файл ACL-роутом: проверяем видимость документа и что запрошенный
   * документ — действительно письмо (package_type='letter'), а не любая
   * строка реестра. Путь берём из attachments[0].url и валидируем, что он
   * лежит внутри uploads/ (защита от path traversal).
   */
  fastify.get('/:id/letter-file', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });

    // D-378 (дефект от верификатора 25.10.2026): проверка видимости по САМОМУ
    // письму не пускала бухгалтерию — письмо создаётся от имени инициатора
    // (PM), у него doc_owner_id пустой, и BUH получал 404 на собственном
    // документе. Правильно: если человек видит СЧЁТ, он видит и его письмо.
    // Поэтому видимость проверяем по счёту-родителю; прямое письмо без
    // родителя — по обычной матрице.
    const parent = await db.query(
      `SELECT id FROM doc_registry
        WHERE obs_letter_doc_id = $1 AND deleted_at IS NULL LIMIT 1`, [id]);
    const parentId = parent.rows[0] && parent.rows[0].id;

    const ctx = { role: req.user.role, userId: req.user.id };
    const visible = parentId
      ? await assertDocVisible(db, ctx, parentId)
      : await assertDocVisible(db, ctx, id);
    if (!visible) return reply.code(404).send({ error: 'Не найдено' });

    const { rows } = await db.query(
      `SELECT id, package_type, attachments, original_path_url, invoice_number
         FROM doc_registry WHERE id=$1 AND deleted_at IS NULL`, [id]);
    const doc = rows[0];
    if (!doc) return reply.code(404).send({ error: 'Не найдено' });
    if (doc.package_type !== 'letter') {
      return reply.code(400).send({ error: 'Это не письмо для ОБС' });
    }

    let atts = doc.attachments;
    if (typeof atts === 'string') { try { atts = JSON.parse(atts); } catch (_) { atts = []; } }
    if (!Array.isArray(atts)) atts = [];
    const first = atts[0] || null;
    let url = (first && (first.url || first.path)) || doc.original_path_url;

    // V486: вложения, созданные ДО правки, содержат прямой путь
    // `/uploads/doc-hub/obs-letters/...`. Новые содержат ACL-ссылку
    // `/api/doc-registry/<id>/letter-file` — она НЕ файловый путь, и
    // `safeUploadPath` её не найдёт. Для таких определяем файл по номеру
    // письма: имя письма = `ОБС_<номер счёта>_<номер исходящего>.pdf`.
    if (url && /^\/api\//i.test(String(url))) {
      url = null;
    }
    if (!url) {
      // Ищем файл по номеру исходящего: это надёжнее, чем угадывать имя.
      const letterNo = String(doc.invoice_number || '').replace(/^Исх\.\s*/i, '').trim();
      try {
        const obsLib = require('../services/obs-letter');
        if (letterNo && fs.existsSync(obsLib.STORAGE_DIR)) {
          const files = fs.readdirSync(obsLib.STORAGE_DIR);
          // ДЕФЕКТ 18.11.2026 (Дмитрий Путков, счёт УТ-2633): имя файла
          // собиралось через `[^\w.-]`, а `\w` в JS не включает кириллицу.
          // «АС-2026-11-161» превращалось в «_-2026-11-161», файл получал имя
          // `ОБС_УТ-2633__-2026-11-161.pdf`, а поиск искал «АС-2026-11-161» и
          // не находил — 404 на каждое скачивание.
          //
          // Генератор имён исправлен, но уже созданные письма остались с
          // кривым именем. Поэтому ищем в три шага:
          //   1) точное вхождение номера (новые письма);
          //   2) номер без кириллического префикса — по хвосту «2026-11-161»;
          //   3) номер, где кириллица заменена подчёркиваниями (старые).
          const byExact = files.find((f) => f.endsWith('.pdf') && f.includes(letterNo));
          let hit = byExact || null;

          if (!hit) {
            // «АС-2026-11-161» → «2026-11-161»
            const tail = letterNo.replace(/^[^\d]*/, '').trim();
            if (tail && tail.length > 4) {
              hit = files.find((f) => f.endsWith('.pdf') && f.includes(tail)) || null;
            }
          }
          if (!hit) {
            // «АС-2026-11-161» → «__-2026-11-161» (как это делал старый код)
            const mangled = letterNo.replace(/[^\w.-]+/g, '_');
            if (mangled && mangled !== letterNo) {
              hit = files.find((f) => f.endsWith('.pdf') && f.includes(mangled)) || null;
            }
          }
          // 23.12.2026: имя файла сохраняется в attachments[0].name — по нему
          // точнее всего находим файл (в т.ч. если номер в имени другой).
          if (!hit && first && first.name) {
            const nm = String(first.name);
            hit = files.find((f) => f === nm) || files.find((f) => f === nm.replace(/\.pdf$/i, '.docx'))
              || files.find((f) => f.startsWith(nm.replace(/\.pdf$/i, ''))) || null;
            if (hit && /\.docx$/i.test(hit)) hit = null;
          }
          if (hit) url = `/uploads/doc-hub/obs-letters/${encodeURIComponent(hit)}`;
        }
      } catch (_) { /* ниже отдадим 404 с понятным текстом */ }
    }
    // Если файла на диске нет и путь не определился — это НЕ повод отдавать
    // 404 сразу: Word и PDF ниже собираются заново из шаблона по данным
    // документа. Раньше здесь стоял безусловный `return 404`, и Дмитрий
    // Путков не мог скачать ни PDF, ни Word (18.11.2026, УТ-2633).
    // Дальше по коду источник (fsPath) нужен только для фолбэка «отдать как
    // есть», поэтому проверяем его существование перед чтением, а не здесь.
    if (!url) {
      req.log.info({ docId: id }, '[doc-registry] letter-file: исходник не найден, соберём документ заново');
    }

    // D-378: url в attachments хранится как публичный адрес и содержит
    // кириллицу в percent-encoding (`%D0%9E%D0%91%D0%A1_...`). Файловая
    // система работает с настоящими именами, поэтому декодируем — иначе
    // safeUploadPath ищет файл с литеральным «%D0%9E» и не находит его.
    let decoded = url ? String(url) : '';
    try { decoded = decoded ? decodeURIComponent(decoded) : ''; } catch (_) { /* оставляем как есть */ }

    // Файл обязан лежать внутри uploads/ — иначе это попытка прочитать
    // произвольный файл сервера от имени сотрудника.
    //
    // ВАЖНО (18.11.2026): safeUploadPath только ПРОВЕРЯЕТ путь, но не то, что
    // файл существует. Word и PDF ниже собираются заново из шаблона и в
    // исходном PDF не нуждаются — поэтому пропавший файл не должен валить
    // скачивание в Word. Раньше он валил: путь не найден → 400/404, хотя
    // документ можно было собрать. Теперь отсутствие исходника — не блокер.
    const fsPath = decoded
      ? (safeUploadPath(decoded, { subdir: path.join('doc-hub', 'obs-letters') })
        || safeUploadPath(decoded, { subdir: 'doc-hub' })
        || safeUploadPath(decoded, { subdir: '' }))
      : null;
    // Запоминаем, но не падаем: ниже решим, нужен ли файл вообще.
    const srcFileExists = !!(fsPath && fs.existsSync(fsPath));
    if (decoded && !fsPath) return reply.code(400).send({ error: 'Недопустимый путь к файлу' });

    // D-384: Word для письма ОБС — с ОФИЦИАЛЬНОГО БЛАНКА, а не текст из PDF.
    // Заказчик 27.10.2026: «нужен нормальный ворд, как шаблон Димы 1в1 на оф
    // бланке с логотипом». Шаблон — templates/customer-letter-tpl.docx,
    // тот же, что у всей исходящей переписки: логотип, реквизиты, подпись.
    const wantDocx = String((req.query && req.query.format) || '').toLowerCase() === 'docx';
    if (wantDocx) {
      const srcId = parentId || id;
      // Сначала отдаём СОХРАНЁННЫЙ Word из той же транзакции, что и PDF:
      // иначе скачивание пересобирало текст заново из БД и не совпадало с
      // предпросмотром/PDF, к тому же теряло правки текста из модалки.
      const savedDocx = (() => {
        if (!decoded) return null;
        const p = decoded.replace(/\.pdf$/i, '.docx');
        if (p === decoded) return null;
        const cand = safeUploadPath(p, { subdir: path.join('doc-hub', 'obs-letters') })
          || safeUploadPath(p, { subdir: 'doc-hub' });
        return cand && fs.existsSync(cand) ? cand : null;
      })();
      if (savedDocx) {
        const docxName = path.basename(savedDocx);
        reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        reply.header('Content-Disposition', `attachment; filename="${encodeURIComponent(docxName)}"`);
        return reply.send(fs.createReadStream(savedDocx));
      }
      try {
        const { generateObsLetterDocx } = require('../services/obs-letter-docx');
        const buf = await generateObsLetterDocx(db, srcId, {
          number: String(doc.invoice_number || '').replace(/^Исх\.\s*/i, '') || undefined,
        });
        const base = String((first && first.name) || (fsPath ? path.basename(fsPath) : 'Письмо'))
          .replace(/\.[^.]+$/, '');
        const docxName = /\.docx$/i.test(base) ? base : `${base}.docx`;
        reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        reply.header('Content-Disposition', `attachment; filename="${encodeURIComponent(docxName)}"`);
        return reply.send(buf);
      } catch (e) {
        // Обработчик объявлен как `(req, reply)` — см. комментарий выше
        // про `request` в этом файле (18.11.2026).
        req.log.error({ err: e, docId: id, parentId: parentId || null },
          '[doc-registry] obs-letter?format=docx failed');
        return reply.code(500).send({
          error: 'Не удалось подготовить Word',
          detail: String(e.message || e).slice(0, 200),
        });
      }
    }

    // PDF: если сохранён файл из транзакции сохранения — отдаём ЕГО (это
    // ровно тот документ, что видели в предпросмотре и сохранили). Иначе
    // пересобираем с бланка: старые письма могли быть собраны Chromium+лого CRM.
    try {
      if (srcFileExists && /\.pdf$/i.test(fsPath)) {
        const name = (first && first.name) || path.basename(fsPath);
        reply.header('Content-Type', 'application/pdf');
        reply.header('Content-Disposition', `inline; filename="${encodeURIComponent(name)}"`);
        reply.header('X-Obs-Letter-Source', 'saved-file');
        return reply.send(fs.createReadStream(fsPath));
      }
    } catch (_) { /* ниже пересоберём */ }
    try {
      const srcId = parentId || id;
      const letterNo = String(doc.invoice_number || '').replace(/^Исх\.\s*/i, '') || undefined;
      const obs = require('../services/obs-letter');
      const res = await obs.renderObsLetterPdf(db, srcId, {
        preview_number: letterNo || 'б/н',
      }, {});
      if (res && res.buffer && res.buffer.length > 1000) {
        const name = (first && first.name) || (fsPath ? path.basename(fsPath) : 'Письмо.pdf');
        const pdfName = /\.pdf$/i.test(name) ? name : `${String(name).replace(/\.[^.]+$/, '')}.pdf`;
        reply.header('Content-Type', 'application/pdf');
        reply.header('Content-Disposition', `inline; filename="${encodeURIComponent(pdfName)}"`);
        if (res.source) reply.header('X-Obs-Letter-Source', res.source);
        return reply.send(res.buffer);
      }
    } catch (e) {
      req.log.warn({ err: e, docId: id }, '[doc-registry] letter-file regenerate PDF failed, fallback file');
    }

    if (!fsPath || !fs.existsSync(fsPath)) {
      return reply.code(404).send({
        error: 'Файл письма отсутствует на диске',
        hint: 'Документ можно пересобрать: откройте карточку счёта и нажмите «Предпросмотр» заново.',
      });
    }

    const { safeContentType } = require('../lib/upload-ext');
    const ct = safeContentType('.pdf', null);
    const name = (first && first.name) || path.basename(fsPath);
    reply.header('Content-Type', ct);
    reply.header('Content-Disposition', `inline; filename="${encodeURIComponent(name)}"`);
    return reply.send(fs.createReadStream(fsPath));
  });

  // D-386: способ оплаты и договор определяет ТОЛЬКО бухгалтерия
  // (ADMIN проходит всегда). Решение заказчика 28.10.2026: директор
  // согласует расход, но каким контуром его провести — вопрос учёта.

  /**
   * PATCH /:id/payment-source — сменить способ оплаты.
   * body: { payment_source: 'regular' | 'obs' }
   *
   * При 'regular' письмо не требуется: статус письма сбрасывается в 'none',
   * ссылка на письмо НЕ стирается — если письмо уже сформировано, оно остаётся
   * в карточке как документ, просто перестаёт быть обязательным.
   */
  fastify.patch('/:id/payment-source', { preHandler: [fastify.requireRoles(OBS_ROLES)] }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });

    const src = String((req.body && req.body.payment_source) || '').toLowerCase();
    if (src !== 'regular' && src !== 'obs') {
      return reply.code(400).send({ error: "payment_source: 'regular' | 'obs'" });
    }

    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }

    const found = await db.query(
      'SELECT id, payment_source, obs_letter_status, obs_letter_doc_id FROM doc_registry WHERE id=$1 AND deleted_at IS NULL', [id]);
    const doc = found.rows[0];
    if (!doc) return reply.code(404).send({ error: 'Не найдено' });

    const prev = doc.payment_source || 'regular';
    if (prev === src) {
      return { ok: true, payment_source: src, changed: false, obs_letter_status: doc.obs_letter_status };
    }

    // D-378 (дефект от верификатора 25.10.2026): при уходе на 'regular' статус
    // становился 'none', и при возврате на 'obs' восстановить 'ready' было
    // нельзя — плашка показывала «Письма нет» при живом письме в реестре и
    // предлагала сделать дубль.
    //
    // Теперь состояние письма НЕ зависит от текущего способа оплаты: если
    // письмо реально существует (obs_letter_doc_id указывает на живую строку),
    // статус остаётся 'ready' независимо от того, что выбрано сейчас.
    let hasLiveLetter = false;
    if (doc.obs_letter_doc_id) {
      const l = await db.query(
        'SELECT id FROM doc_registry WHERE id=$1 AND deleted_at IS NULL AND package_type=$2',
        [doc.obs_letter_doc_id, 'letter']);
      hasLiveLetter = !!l.rows[0];
    }

    const nextLetterStatus = hasLiveLetter
      ? 'ready'
      : (doc.obs_letter_status === 'generating' ? 'generating' : 'none');

    const { rows } = await db.query(
      `UPDATE doc_registry
          SET payment_source=$2, obs_letter_status=$3, updated_by=$4, updated_at=NOW()
        WHERE id=$1 RETURNING id, payment_source, obs_letter_status, obs_letter_doc_id`,
      [id, src, nextLetterStatus, req.user.id]);

    await audit(db, id, req.user.id, 'payment_source', { from: prev, to: src });

    return { ok: true, changed: true, ...rows[0] };
  });

  /**
   * D-386: данные для блока «Откуда платим» в карточке счёта.
   *
   * Заказчик 28.10.2026: «там же они выбирают с какого договора именно, и
   * там же они видят индикатор лимита существенности сколько денег осталось
   * и сколько % использовано по этой фирме».
   *
   * Один запрос отдаёт всё, что нужно блоку: текущий способ оплаты, статус
   * письма, список договоров с остатком лимита и — отдельно — остаток по
   * КАЖДОМУ договору с учётом ИМЕННО этого счёта. Считать на клиенте нельзя:
   * процент считается по ОБС-расходам в базе, и второй реализации той же
   * формулы быть не должно.
   *
   * `can_manage` — решает сервер: показывать ли переключатели. Фронт не
   * должен угадывать права по роли в localStorage.
   */
  fastify.get('/:id/obs-options', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });

    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }

    const found = await db.query(
      `SELECT id, work_id, amount_gross, amount_net, vat_amount, vat_rate,
              payment_source, payment_kind, payment_schedule,
              subcontract_id, obs_account_id,
              obs_letter_status, obs_letter_doc_id, obs_letter_error,
              invoice_number, invoice_date, counterparty_name, counterparty_inn, comment_text,
              parsed_json, created_by, doc_owner_id, pm_id
         FROM doc_registry WHERE id=$1 AND deleted_at IS NULL`, [id]);
    const doc = found.rows[0];
    if (!doc) return reply.code(404).send({ error: 'Не найдено' });

    // V493: договоры берём из ЕДИНОГО реестра `contracts` с пометкой ОБС.
    //
    // Раньше источником была только `subcontract_agreements` — две строки
    // (КР320п26 и КР-433п26). Из-за этого в модалке было «два договора и
    // больше ничего», а договоры с ГНШ и другими заказчиками не показывались
    // вовсе. Теперь реестр — `contracts`, лимит — по связи `obs_agreement_id`.
    //
    // Сортировка: сначала договоры контрагента этого счёта (он и есть заказчик
    // субподряда), затем договоры объекта счёта, затем остальные.
    const cpInn = String(doc.counterparty_inn || '').replace(/\D/g, '');
    const subs = await db.query(
      `SELECT ct.id, ct.number, ct.start_date, ct.counterparty_name, ct.customer_name,
              ct.customer_inn, ct.work_id, ct.is_obs, ct.obs_limit, ct.obs_agreement_id,
              a.limit_amount, a.is_active AS agreement_active, w.object_name,
              s.spent_amount, s.remaining, s.used_pct, s.exhausted,
              (ct.work_id IS NOT DISTINCT FROM $1) AS same_work,
              (regexp_replace(COALESCE(ct.customer_inn,''), '\\D', '', 'g') = $3) AS same_party
         FROM contracts ct
         LEFT JOIN subcontract_agreements a ON a.id = ct.obs_agreement_id
         LEFT JOIN works w ON w.id = ct.work_id
         LEFT JOIN LATERAL subcontract_limit_state(ct.obs_agreement_id, $2) s ON TRUE
        WHERE ct.is_obs = TRUE
          AND COALESCE(ct.is_active, TRUE) = TRUE
        ORDER BY (regexp_replace(COALESCE(ct.customer_inn,''), '\\D', '', 'g') = $3) DESC,
                 (ct.work_id IS NOT DISTINCT FROM $1) DESC,
                 ct.start_date DESC NULLS LAST`,
      [doc.work_id || null, id, cpInn || '']);

    const amount = Number(doc.amount_gross) || 0;
    const items = subs.rows.map((r) => {
      // Лимит: из субподрядной строки, иначе из obs_limit договора.
      const limit = Number(r.limit_amount != null ? r.limit_amount : r.obs_limit) || 0;
      const remaining = r.remaining != null ? Number(r.remaining) : limit;
      const usedPct = Number(r.used_pct) || 0;
      // «Хватит ли лимита на этот счёт» — главный вопрос бухгалтера при
      // выборе договора. Считаем на сервере, чтобы карточка и письмо
      // опирались на одно и то же число.
      return {
        id: r.obs_agreement_id || r.id,
        contract_id: r.id,
        number: r.number,
        agreement_date: r.start_date,
        customer_name: r.counterparty_name || r.customer_name,
        customer_inn: r.customer_inn || null,
        same_party: !!r.same_party,
        work_id: r.work_id,
        // V486: чтобы в селекте было понятно, к какому объекту договор и
        // относится ли он к объекту этого счёта. Раньше список приходил
        // пустым, и человек не знал, есть ли вообще договоры.
        object_name: r.object_name || null,
        same_work: !!r.same_work,
        limit_amount: limit,
        spent_amount: Number(r.spent_amount) || 0,
        remaining,
        used_pct: usedPct,
        exhausted: !!r.exhausted,
        is_obs: true,
        covers_invoice: remaining >= amount,
        short_by: remaining >= amount ? 0 : Number((amount - remaining).toFixed(2)),
      };
    });

    // ОБС-счета из справочника: какие доступны для выбора в письме.
    // Отдаём все активные — привязка к объекту подсказкой, а не запретом:
    // бухгалтерия иногда платит по объекту с чужого ОБС.
    let obsAccounts = [];
    try {
      const oa = await db.query(
        `SELECT a.id, a.name, a.customer_name, a.bank_name, a.bank_account,
                a.bank_bik, a.work_id, w.object_name
           FROM obs_accounts a
           LEFT JOIN works w ON w.id = a.work_id
          WHERE a.is_active
          ORDER BY (a.work_id = $1) DESC NULLS LAST, a.name`, [doc.work_id || null]);
      obsAccounts = oa.rows;
    } catch (_) { obsAccounts = []; }

    const letterRules = require('../services/obs-letter-rules');
    // 22.12.2026: договор по умолчанию — ПОСЛЕДНИЙ использованный в СРМ,
    // а не жёстко КР320п26. Заказчик: «когда директор выбирает оплата через
    // ОБС, СРМ создаёт письмо без договора ОБС, а должна брать последний».
    const defaultSubId = doc.subcontract_id
      || (await (async () => {
        try {
          const { pickLastUsedSubcontractId } = require('../services/obs-contract-default');
          return await pickLastUsedSubcontractId(db, { amount });
        } catch (_) { return null; }
      })())
      || letterRules.pickDefaultSubcontractId(items)
      || null;
    const payTerms = letterRules.suggestPaymentTerms(doc);
    const specialRule = letterRules.matchSpecialRule(doc.counterparty_name, {
      invoiceDate: doc.invoice_date,
    });
    if (specialRule && specialRule.id === 'gazprom_pitanie') {
      payTerms.payment_pct = 50;
    }

    let defaultItems = [];
    let letterData = null;
    try {
      // no_ai: подсказки для модалки (позиции, предупреждения) не должны
      // ждать модель. В логах 12.11.2026 — серии «модель вернула не-JSON —
      // фолбэк»: каждый вызов 2–6 секунд, списки и предпросмотр открывались
      // «через паузу». Быстрый фолбэк детерминированный.
      letterData = await require('../services/obs-letter')
        .buildLetterDataFromPayload(db, id, { no_ai: true });
      defaultItems = letterData.items || [];
    } catch (_) { defaultItems = []; }

    const preflight_warnings = letterRules.buildPreflightWarnings(doc, defaultItems, letterData);

    return {
      doc_id: id,
      invoice_number: doc.invoice_number,
      amount_gross: amount,
      payment_source: doc.payment_source || 'regular',
      payment_kind: doc.payment_kind || null,
      subcontract_id: doc.subcontract_id || null,
      default_subcontract_id: defaultSubId,
      obs_account_id: doc.obs_account_id || null,
      obs_letter_status: doc.obs_letter_status || 'none',
      obs_letter_doc_id: doc.obs_letter_doc_id || null,
      obs_letter_error: doc.obs_letter_error || null,
      // Права: переключать контур и договор может только бухгалтерия
      // (ADMIN проходит всегда). Инициатор и директор видят блок, но
      // не меняют. Отдельно — право создать письмо (шире, см. V473).
      can_manage: canManageObs(req.user.role),
      can_create_letter: await canCreateObsLetter(req.user, doc),
      can_manage_obs_accounts: req.user.role === 'ADMIN',
      subcontracts: items,
      obs_accounts: obsAccounts,
      counterparty_inn: cpInn || '',
      special_rule: specialRule,
      preflight_warnings,
      suggested: payTerms,
      defaults: {
        invoice_number: doc.invoice_number || '',
        invoice_date: doc.invoice_date ? String(doc.invoice_date).slice(0, 10) : '',
        amount_gross: amount,
        amount_net: Number(doc.amount_net) || 0,
        vat_amount: Number(doc.vat_amount) || 0,
        vat_rate: Number(doc.vat_rate) || 0,
        counterparty_name: doc.counterparty_name || '',
        comment_text: doc.comment_text || '',
        items: defaultItems,
        letter_date: new Date().toISOString().slice(0, 10),
        work_context: letterRules.DEFAULT_WORK_CONTEXT,
        subcontract_party: letterRules.DEFAULT_SUBCONTRACT_PARTY,
        payment_pct: payTerms.payment_pct,
        payment_period: payTerms.payment_period || '',
        special_context: specialRule ? specialRule.context : '',
      },
    };
  });

  fastify.post('/:id/obs-letter/compose', auth, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'Неверный ID' });

    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }
    const row = await db.query(
      `SELECT id, created_by, doc_owner_id, pm_id FROM doc_registry
        WHERE id=$1 AND deleted_at IS NULL`, [id]);
    if (!row.rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    if (!(await canCreateObsLetter(req.user, row.rows[0]))) {
      return reply.code(403).send({ error: 'Нет права создавать письмо по этому счёту' });
    }

    const payload = req.body || {};
    try {
      const obs = require('../services/obs-letter');
      const data = await obs.buildLetterDataFromPayload(db, id, payload);
      const paragraphs = obs.buildLetterParagraphs(data);
      const meta = {
        payment_pct: data.payment_pct,
        payment_period: data.payment_period || '',
        scaffold: data.aiBody && data.aiBody.scaffold,
        source: data.aiBody && data.aiBody.source,
        overridden: !!(data.paragraphs_override && data.paragraphs_override.length),
      };
      return { paragraphs, meta };
    } catch (e) {
      req.log.error({ err: e, docId: id }, '[obs-letter] compose failed');
      return reply.code(500).send({
        error: 'Не удалось собрать текст письма',
        detail: String(e.message || e).slice(0, 300),
      });
    }
  });

  /**
   * POST /:id/obs-letter — сформировать (или пересобрать) письмо для ОБС.
   *
   * Отвечает СРАЗУ: генерация PDF занимает секунды, и держать запрос всё это
   * время нельзя — UI показывает серую плашку «Формируется…» и опрашивает
   * GET /:id. Так же ведёт себя согласование директора.
   *
   * Идемпотентность: повторный вызов при статусе 'generating' не запускает
   * вторую генерацию (иначе два Chrome-процесса на один и тот же документ).
   */
  // D-378: POST без тела. Fastify на уровне проекта отвечает 400
  // FST_ERR_CTP_EMPTY_JSON_BODY, если пришёл content-type: application/json
  // с пустым телом — схема роута это не переопределяет. Поэтому фронт
  // обязан слать хотя бы «{}» (см. doc-hub.js: api(..., { method:'POST' })
  // без body → шлём {}). Здесь оставляем схему-«разрешение» на случай,
  // если клиент придёт без тела вовсе.
  // V473: одноэтапное сохранение письма.
  //
  // Раньше здесь был «фоновый» захват статуса `generating` и генерация в
  // setImmediate: UI должен был опрашивать строку, пока письмо не появится.
  // Теперь рендер быстрый и предсказуемый (PDF + DOCX внутри транзакции),
  // поэтому отвечаем синхронно результатом — фронт сразу показывает номер и
  // ссылки. Если рендер упал, транзакция откатывается целиком: ни письма, ни
  // съеденного номера, ни ссылки в счёте.
  //
  // Права: не только бухгалтерия (см. canCreateObsLetter) — инициатор,
  // ответственный и Путков с полным обзором реестра тоже создают письмо.
  fastify.post('/:id/obs-letter', {
    preHandler: [fastify.requireRoles(ALLOWED)],
    schema: { body: { type: 'object', additionalProperties: true, nullable: true } },
  }, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return reply.code(400).send({ error: 'Неверный ID' });

    if (!(await assertDocVisible(db, { role: req.user.role, userId: req.user.id }, id))) {
      return reply.code(404).send({ error: 'Не найдено' });
    }

    const found = await db.query(
      `SELECT id, invoice_number, payment_source, obs_letter_status,
              obs_letter_doc_id, subcontract_id, obs_account_id,
              created_by, doc_owner_id, pm_id
         FROM doc_registry WHERE id=$1 AND deleted_at IS NULL`, [id]);
    const doc = found.rows[0];
    if (!doc) return reply.code(404).send({ error: 'Не найдено' });

    if (!(await canCreateObsLetter(req.user, doc))) {
      return reply.code(403).send({ error: 'Нет права создавать письмо по этому счёту' });
    }

    const payload = req.body || {};

    // Контур оплаты.
    //
    // 30.11.2026 (жалоба Вики Тумаевой): предпросмотр собирается, «Скачать»
    // даёт файл, а «Сохранить» падает с 409 «письмо ОБС не требуется». Счёт
    // был на расчётном счёте, а окно письма открывалось — человек прошёл всю
    // форму, увидел готовый бланк и на последнем шаге получил отказ.
    //
    // Теперь: если человек ЯВНО создаёт письмо ОБС (а он для этого открыл окно
    // и нажал «Сохранить»), письмо создаётся, а контур переводится на ОБС
    // атомарно с письмом. Молчаливого перевода нет — это осознанное действие:
    // письмо в банк и означает «платим через ОБС».
    //
    // Прямой отказ оставлен только для случая, когда контур закреплён за
    // бухгалтерией и у человека нет прав его менять — тогда честно говорим,
    // кто должен переключить.
    const wantsObs = payload.obs_account_id
      || (payload.payment_source && String(payload.payment_source).toLowerCase() === 'obs');
    const isObsNow = String(doc.payment_source || '') === 'obs';
    const canSetContourNow = req.user.role === 'ADMIN' || OBS_ROLES.includes(req.user.role);
    if (!isObsNow && !wantsObs && !canSetContourNow) {
      return reply.code(409).send({
        error: 'Счёт оплачивается с расчётного счёта',
        hint: 'Письмо для ОБС создаёт бухгалтерия или администратор: контур оплаты меняет бухгалтерия. '
            + 'Выберите ОБС-счёт в письме либо попросите бухгалтерию переключить способ оплаты.',
      });
    }

    try {
      // D-397 (FAIL верификатора 07.11.2026): контур (`payment_source`) и
      // договор меняет ТОЛЬКО бухгалтерия/админ. Письмо при этом может писать
      // и инициатор, и ответственный, и Путков с полным обзором — но их
      // сохранение НЕ должно молча переводить счёт на ОБС в обход
      // PATCH /payment-source. Поэтому право на контур считаем здесь и
      // передаём флагом: сервис не знает роли и не должен её угадывать.
      const canSetContour = req.user.role === 'ADMIN' || OBS_ROLES.includes(req.user.role);

      // D-397b (замечание верификатора 07.11.2026): нельзя оставлять письмо
      // ОБС на счёте с контуром «расчётный». Иначе получается противоречивое
      // состояние: `obs_letter_status='ready'` и `obs_account_id` есть, а
      // `payment_source='regular'` — и лимит существенности такой расход НЕ
      // учитывает (функция считает только ОБС-счета), то есть договор
      // «недобирает» использованную сумму.
      //
      // Правило простое: письмо ОБС существует ⇒ счёт оплачивается через ОБС.
      // Если прав на контур нет, контур выставит сама генерация (сервис
      // сделает это атомарно с письмом) — но только для этого перехода,
      // ручное переключение остаётся у бухгалтерии.
      const forceObsContour = wantsObs && doc.payment_source !== 'obs';

      const res = await require('../services/obs-letter-registry').saveObsLetter(
        db, id, payload, {
          userId: req.user.id,
          onAudit: audit,
          canSetContour,
          // Письмо по ОБС-счёту обязано перевести контур: без этого документ
          // и учёт расходятся.
          forceObsContour,
        });
      return { ok: true, status: 'ready', ...res };
    } catch (e) {
      if (e.statusCode) {
        return reply.code(e.statusCode).send({
          error: e.message,
          field: e.field || null,
          limit: e.limit || null,
        });
      }
      req.log.error({ err: e, docId: id }, '[obs-letter] save failed');
      try {
        await db.query(
          `UPDATE doc_registry SET obs_letter_status='failed', obs_letter_error=$2, updated_at=NOW()
            WHERE id=$1`, [id, String(e && e.message || e).slice(0, 500)]);
      } catch (_) { /* статус не критичен */ }
      return reply.code(500).send({
        error: 'Не удалось сформировать письмо',
        detail: String(e && e.message || e).slice(0, 300),
      });
    }
  });
};

// V544: скрипт backfill пересчитывает метки неполноты ТЕМ ЖЕ кодом, что роут,
// иначе после переноса скана карточка оставалась синей без причины.
module.exports.calcIncomplete = calcIncomplete;
