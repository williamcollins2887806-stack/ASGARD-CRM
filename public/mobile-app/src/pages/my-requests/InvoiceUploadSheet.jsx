import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  Upload, Camera, X, FileText, Loader2, Check, AlertTriangle,
  ChevronLeft, ChevronRight, RotateCcw, PenLine, Search, CheckCircle2,
  Plus, Building2
} from 'lucide-react';
import { toast } from 'sonner';
import { BottomSheet } from '@/components/shared/BottomSheet';
import { DocumentPreviewSheet } from '@/components/shared/DocumentPreviewSheet';
import { useHaptic } from '@/hooks/useHaptic';
import { api } from '@/api/client';
import { formatMoney } from '@/lib/utils';

/**
 * D-369 (23.10.2026): мастер загрузки ПАЧКИ счетов на мобильном.
 * ═══════════════════════════════════════════════════════════════════════════
 * Прямой аналог десктопной модалки `AsgardPaymentBatch`
 * (public/assets/js/procurement-batch.js). Заказчик: «функционал 1в1 как на
 * десктопе, только сделанный на мобильно».
 *
 * ЦЕПОЧКА (точно как на десктопе, чтобы данные не разошлись):
 *   1) файл(ы) → POST /api/payment-invoices/upload  → file_path
 *   2)             POST /api/payment-invoices       → ЧЕРНОВИК (status=draft)
 *   3)             POST /api/payment-invoices/:id/recognize → поля из OCR/ИИ
 *   4) правка полей → PATCH /api/payment-invoices/:id
 *   5) «Отправить» → POST /api/payment-invoices/submit { ids }
 *
 * ВАЖНЫЕ ПРАВИЛА, ВЗЯТЫЕ ИЗ ДЕСКТОПА (не упрощать):
 *   • загрузка НЕ отправляет письмо директору — только черновик (D-316);
 *   • смена вида расхода СБРАСЫВАЕТ объект: иначе офисный счёт унаследует
 *     чужую привязку и расход упадёт не в тот проект;
 *   • объект выбирается ТОЛЬКО из базы (work-search), не свободным текстом;
 *   • отправка блокируется, если нет поставщика (или стоит «Распознаётся…»),
 *     нет суммы > 0 или нет файла;
 *   • при пустом распознавании — блок деградации «Повторить / Вписать вручную»,
 *     счёт не теряется.
 *
 * Props:
 *   onClose — закрыть мастер
 *   onDone  — счета отправлены/сохранены (родитель перечитывает список)
 */

/** Ставки НДС, допустимые НК РФ — как на десктопе. */
const VAT_RATES = [null, 0, 5, 7, 10, 20, 22];

const STEP_LABEL = { upload: 'Загрузка', ocr: 'Распознавание', ready: 'Готов', error: 'Ошибка', saved: 'Черновик' };

const TABS = [
  { id: 'main', label: 'Счёт' },
  { id: 'terms', label: 'Условия' },
  { id: 'review', label: 'Проверка' }
];

/**
 * Отделы для офисного расхода (30.11.2026, V534).
 *
 * Раньше здесь стояло обращение к `DEPTS`, которого в файле не было: экран
 * падал на сборке (prebuild-скан ловит неопределённые идентификаторы), а на
 * проде выбор отдела в мобильном мастере не работал вовсе.
 * Список совпадает с десктопом (public/assets/js/doc-hub.js) и с CHECK-ом
 * chk_doc_registry_dept_code — менять только вместе с ними.
 */
const DEPTS = [
  ['office', 'Офис / АХО'],
  ['chancery', 'Отдел делопроизводства'],
  ['tender', 'Тендерный отдел'],
  ['pdo', 'ПДО'],
  ['pto', 'ПТО'],
  ['directorate', 'Дирекция'],
  ['it', 'IT / связь / ЭДО'],
  ['hr', 'HR / персонал'],
  ['buh', 'Бухгалтерия'],
  ['other', 'Другой отдел']
];

/* V544 (03.12.2026): словари полей реестра, которых в мобильном мастере не было.
   Ключи — как в doc_registry, чтобы перенос был один-к-одному. */
const PAY_KINDS = [
  ['prepay', 'Предоплата (до услуги)'],
  ['postpay', 'Постоплата (после услуги)'],
  ['partial', 'Частичная — график']
];
const RECEIVE_CHANNELS = [
  ['edo', 'ЭДО'],
  ['scan', 'Скан'],
  ['original', 'Оригинал']
];

/**
 * 04.12.2026 (заказчик): «Ворд и эксель нельзя согласовать — модалка их не
 * видит ни в телефоне, ни на компе».
 *
 * Здесь стоял `accept=".pdf,.png,.jpg,.jpeg,.webp,image/*"` и фильтр
 * `/pdf|image\//`, поэтому Word/Excel отсекались ещё в диалоге файлов.
 * Список теперь единый с десктопом (`procurement-batch.js: FILE_ACCEPT`):
 * счёт приходит и PDF, и фото, и выгрузкой ЭДО в Word/Excel, и архивом.
 */
const FILE_ACCEPT = [
  '.pdf', '.doc', '.docx', '.rtf', '.odt', '.txt',
  '.xls', '.xlsx', '.csv', '.ods',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff',
  '.zip', '.rar', '.7z'
].join(',');
const FILE_EXT_RE = /\.(pdf|docx?|rtf|odt|txt|xlsx?|csv|ods|png|jpe?g|webp|gif|bmp|tiff?|zip|rar|7z)$/i;
const FILE_HINT = 'PDF, фото, Word, Excel. Можно несколько сразу — это черновик, директору ничего не уйдёт до вашего подтверждения.';

/**
 * V544: чего не хватает, чтобы карточка реестра создалась ПОЛНОЙ.
 * Те же правила, что в десктопе (procurement-batch.js registryGaps) и в
 * серверном гейте /submit — иначе фронты разъедутся.
 */
function registryGaps(f) {
  const gaps = [];
  const sk = String(f.spend_kind || 'work');
  if (sk === 'work' && !f.work_id) gaps.push('объект работ');
  if (sk === 'office' && !f.dept_code) gaps.push('отдел');
  if (sk === 'other' && !String(f.comment_text || '').trim()) gaps.push('комментарий');
  return gaps;
}

/** Черновик пустого элемента пачки. */
function newItem(file) {
  return {
    localId: 'l' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
    file,
    invoiceId: null,
    status: 'upload',
    progress: 0,
    fields: {},
    error: null,
    engine: null,
    savedAt: null
  };
}

export function InvoiceUploadSheet({ onClose, onDone, draftId = null, substituteId = null }) {
  const haptic = useHaptic();
  const isSubstitute = !!substituteId;
  const [items, setItems] = useState([]);
  const [activeIdx, setActiveIdx] = useState(0);
  const [tab, setTab] = useState('main');
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [subWarn, setSubWarn] = useState(null); // needs_confirm payload for new_chain
  // D-564: комментарий инициатора директору — общий на пачку отправляемых счетов.
  const [initNote, setInitNote] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [loadingDraft, setLoadingDraft] = useState(!!draftId);
  const [oldInvoice, setOldInvoice] = useState(null);

  useEffect(() => {
    if (!substituteId) return;
    let alive = true;
    (async () => {
      try {
        const d = await api.get(`/payment-invoices/${substituteId}`);
        if (alive) setOldInvoice(d);
      } catch { /* карточка подсказки не критична */ }
    })();
    return () => { alive = false; };
  }, [substituteId]);

  const fileInputRef = useRef(null);
  const cameraInputRef = useRef(null);

  /* 06.12.2026 (заказчик): «модалка должна показывать, какие договоры есть у
     контрагента, и если в счёте указано основание по договору — подсвечивать».

     Объявлено здесь, ДО обработчиков, которые это вызывают: ниже по файлу
     `processItem` и загрузка черновика обращаются к функции, а `const`
     в temporal dead zone дал бы ReferenceError при первом же вызове. */
  const [cpContracts, setCpContracts] = useState([]);
  const [cpMatch, setCpMatch] = useState(null);

  const loadCpContracts = useCallback(async (inn, name, basis) => {
    const digits = String(inn || '').replace(/\D/g, '');
    const nm = String(name || '').trim();
    if (!digits && nm.length < 2) { setCpContracts([]); setCpMatch(null); return; }
    try {
      const qs = new URLSearchParams();
      if (digits) qs.set('inn', digits);
      if (nm) qs.set('name', nm);
      if (basis) qs.set('basis', basis);
      qs.set('limit', '20');
      const res = await api.get(`/payment-invoices/counterparty-contracts?${qs.toString()}`);
      setCpContracts(res?.items || []);
      setCpMatch(res?.matched || null);
    } catch {
      setCpContracts([]);
      setCpMatch(null);
    }
  }, []);

  // D-369: продолжить существующий черновик — подтягиваем его поля с сервера,
  // иначе «сохранил, вышел, вернулся» не работает и черновики копятся сиротами.
  useEffect(() => {
    if (!draftId) return;
    let alive = true;
    (async () => {
      try {
        const d = await api.get(`/payment-invoices/${draftId}`);
        if (!alive) return;
        setItems([{
          localId: 'd' + draftId,
          file: { name: d.file_name || 'Скан счёта' },
          invoiceId: draftId,
          status: 'ready',
          progress: 100,
          engine: null,
          error: null,
          savedAt: null,
          fields: {
            supplier_name: d.supplier_name && d.supplier_name !== 'Распознаётся…' ? d.supplier_name : null,
            supplier_inn: (d.supplier && d.supplier.inn) || d.counterparty_inn || null,
            supplier_id: d.supplier_id || null,
            invoice_number: d.invoice_number || null,
            invoice_date: d.invoice_date ? String(d.invoice_date).slice(0, 10) : null,
            amount: d.amount != null ? Number(d.amount) : null,
            amount_net: d.amount_net != null ? Number(d.amount_net) : null,
            vat_amount: d.vat_amount != null ? Number(d.vat_amount) : null,
            vat_rate: d.vat_rate != null ? Number(d.vat_rate) : null,
            payment_due_at: d.due_date ? String(d.due_date).slice(0, 10) : null,
            // D-576: дедлайн согласования и метка «Срочный».
            approval_deadline: d.approval_deadline ? String(d.approval_deadline).slice(0, 10) : null,
            is_urgent: d.is_urgent === true || d.initiator_intent === 'urgent',
            contract_number: d.contract_basis_number || null,
            contract_id: d.contract_id || null,
            work_id: d.work_id || null,
            work_hint: d.work_hint || null,
            spend_kind: d.spend_kind || null,
            sf_due_at: d.sf_due_at ? String(d.sf_due_at).slice(0, 10) : null,
            service_done_at: d.service_done_at ? String(d.service_done_at).slice(0, 10) : null,
            sf_basis: d.sf_basis || 'invoice',
            pay_timing: d.pay_timing || 'immediate',
            // V544: поля реестра — без них пересохранение обнуляло отдел,
            // условия оплаты и назначение расхода (класс D-369).
            dept_code: d.dept_code || null,
            payment_kind: d.payment_kind || null,
            receive_channel: d.receive_channel || null,
            contract_date: d.contract_date ? String(d.contract_date).slice(0, 10) : null,
            purpose_customer: d.purpose_customer === true,
            purpose_asgard: d.purpose_asgard === true,
            purpose_consumables: d.purpose_consumables === true,
            counterparty_email: d.counterparty_email || null,
            counterparty_phone: d.counterparty_phone || null,
            initiator_obs_wanted: d.initiator_obs_wanted === true,
            payment_schedule: Array.isArray(d.payment_schedule) ? d.payment_schedule : [],
            comment_text: d.comment_text || null,
            // D-369 (найдено верификатором): API отдаёт `line_items_json`, а не
            // `line_items` — на вкладке «Проверка» при продолжении черновика
            // всегда было «Распознано позиций: 0».
            _lines: Array.isArray(d.line_items_json) ? d.line_items_json.length
              : (Array.isArray(d.line_items) ? d.line_items.length : 0)
          }
        }]);
        // 06.12.2026: договоры контрагента при открытии черновика.
        loadCpContracts(d.counterparty_inn, d.supplier_name, d.contract_basis_number).catch(() => {});
      } catch (e) {
        toast.error(e?.message || 'Не удалось открыть черновик');
        onClose?.();
      } finally {
        if (alive) setLoadingDraft(false);
      }
    })();
    return () => { alive = false; };
  }, [draftId, onClose]);

  const active = items[activeIdx] || null;
  const readyItems = useMemo(() => items.filter((x) => x.status === 'ready' || x.status === 'saved'), [items]);

  /** Подтверждённая валидность: поставщик + сумма + файл + полнота реестра. */
  const isComplete = useCallback((it) => {
    const f = it?.fields || {};
    const hasSupplier = !!(f.supplier_name && f.supplier_name !== 'Распознаётся…');
    const hasAmount = Number(f.amount) > 0;
    const hasFile = !!(it?.invoiceId);
    // V573: для подмены достаточно контрагента, суммы и файла — реестр
    // обновится по старому счёту, требовать отдел/объект заново не нужно.
    if (isSubstitute) return hasSupplier && hasAmount && hasFile;
    const isReq = !!(it?.is_request || f.is_request || f.package_type === 'request');
    // V544: без объекта/отдела/комментария карточка реестра создастся неполной.
    // Заявка (V498): объект/договор не обязательны — достаточно исполнителя и суммы.
    const registryOk = isReq ? true : registryGaps(f).length === 0;
    return hasSupplier && hasAmount && hasFile && registryOk;
  }, [isSubstitute]);

  /* ─── Загрузка и распознавание ─────────────────────────────────────── */

  /** Прогнать один файл: upload → draft → recognize. */
  const processItem = useCallback(async (it) => {
    const patch = (p) => setItems((cur) => cur.map((x) => (x.localId === it.localId ? { ...x, ...p } : x)));
    try {
      patch({ status: 'upload', progress: 8, error: null });

      const fd = new FormData();
      fd.append('file', it.file);
      const up = await api.postForm('/payment-invoices/upload', fd);
      if (!up || !up.file_path) throw new Error('Не удалось загрузить файл');
      patch({ progress: 34, file_path: up.file_path, file_name: up.file_name || it.file?.name });

      let invoiceId = it.invoiceId;
      if (!invoiceId) {
        // Черновик: поставщик-заглушка, сумма 0 — сервер запустит распознавание
        // в фоне. Ровно как на десктопе (procurement-batch.js:215).
        const created = await api.post('/payment-invoices', {
          amount: 0,
          supplier_name: 'Распознаётся…',
          file_path: up.file_path,
          file_name: up.file_name || it.file.name,
          basis_type: 'other'
        });
        invoiceId = created.id;
        patch({ invoiceId, progress: 46 });
      }

      patch({ status: 'ocr', progress: 58 });
      const rec = await api.post(`/payment-invoices/${invoiceId}/recognize`, {});
      const f = rec?.fields || {};
      const isRequest = !!(rec?.is_request || rec?.kind === 'request' || f.is_request);
      // 06.12.2026: подтягиваем договоры контрагента — основание из счёта
      // подсветится сразу, без похода в реестр.
      if (!isRequest && (f.supplier_name || f.inn)) {
        loadCpContracts(f.inn, f.supplier_name, f.contract_number).catch(() => {});
      }
      // V573: подмена счёта — поля нового файла поверх контекста старого счёта.
      // Распознанное из нового важнее; пустое берём из старого (контрагент, сумма,
      // реквизиты, основание), иначе in_place мог бы затереть сумму/контрагента.
      const oldF = isSubstitute && oldInvoice ? {
        supplier_name: oldInvoice.supplier_name || null,
        supplier_inn: oldInvoice.counterparty_inn || null,
        supplier_id: oldInvoice.supplier_id || null,
        invoice_number: oldInvoice.invoice_number || null,
        invoice_date: oldInvoice.invoice_date ? String(oldInvoice.invoice_date).slice(0, 10) : null,
        amount: oldInvoice.amount != null ? Number(oldInvoice.amount) : null,
        amount_net: oldInvoice.amount_net != null ? Number(oldInvoice.amount_net) : null,
        vat_amount: oldInvoice.vat_amount != null ? Number(oldInvoice.vat_amount) : null,
        vat_rate: oldInvoice.vat_rate != null ? Number(oldInvoice.vat_rate) : null,
        payment_due_at: oldInvoice.due_date ? String(oldInvoice.due_date).slice(0, 10) : null,
        approval_deadline: oldInvoice.approval_deadline ? String(oldInvoice.approval_deadline).slice(0, 10) : null,
        is_urgent: oldInvoice.is_urgent === true || oldInvoice.initiator_intent === 'urgent',
        contract_number: oldInvoice.contract_basis_number || null,
        contract_id: oldInvoice.contract_id || null,
        work_id: oldInvoice.work_id || null,
        work_hint: oldInvoice.work_hint || null,
        work_label: oldInvoice.work_title || oldInvoice.work_hint || null,
        spend_kind: oldInvoice.spend_kind || null,
        dept_code: oldInvoice.dept_code || null,
        payment_kind: oldInvoice.payment_kind || null,
        receive_channel: oldInvoice.receive_channel || null,
        comment_text: oldInvoice.comment_text || null,
        initiator_note: oldInvoice.initiator_note || null,
        counterparty_email: oldInvoice.counterparty_email || null,
        counterparty_phone: oldInvoice.counterparty_phone || null,
        initiator_obs_wanted: oldInvoice.initiator_obs_wanted === true,
        purpose_customer: oldInvoice.purpose_customer === true,
        purpose_asgard: oldInvoice.purpose_asgard === true,
        purpose_consumables: oldInvoice.purpose_consumables === true,
        delivery_payer: oldInvoice.delivery_payer || null,
        delivery_payer_note: oldInvoice.delivery_payer_note || null,
        payment_schedule: Array.isArray(oldInvoice.payment_schedule) ? oldInvoice.payment_schedule : []
      } : null;
      const keep = (v, alt) => (v != null && v !== '' ? v : (alt != null && alt !== '' ? alt : v));

      patch({
        progress: 100,
        status: 'ready',
        engine: rec?.engine || null,
        is_request: isRequest,
        doc_registry_id: rec?.doc_registry_id || null,
        // 04.12.2026: сервер отвечает `ok:false` с причиной, когда текст из
        // файла не достался (скан без распознавания, редкий формат). Файл и
        // карточка на месте — счёт не теряется, поля заполняются руками.
        readError: rec && rec.ok === false
          ? (rec.error || 'Автоматически прочитать файл не удалось — заполните поля вручную.')
          : null,
        fields: {
          supplier_name: keep(f.supplier_name, oldF?.supplier_name),
          supplier_inn: keep(f.inn, oldF?.supplier_inn),
          /* V576 (верификатор 18.12.2026): распознанный поставщик нового файла
             важнее старого supplier_id — иначе другой контрагент всегда получал
             старый id и вердикт подмены ложно становился in_place. */
          supplier_id: keep(f.supplier_id, oldF?.supplier_id),
          invoice_number: keep(f.invoice_number, oldF?.invoice_number),
          invoice_date: keep(f.invoice_date, oldF?.invoice_date),
          amount: keep(f.amount, oldF?.amount),
          amount_net: isRequest ? keep(f.amount || f.amount_net, oldF?.amount_net) : keep(f.amount_net, oldF?.amount_net),
          vat_amount: isRequest ? 0 : keep(f.vat_amount, oldF?.vat_amount),
          vat_rate: isRequest ? 0 : keep(f.vat_rate != null ? f.vat_rate : null, oldF?.vat_rate),
          payment_due_at: keep(f.payment_due_at, oldF?.payment_due_at),
          approval_deadline: keep(f.approval_deadline, oldF?.approval_deadline),
          is_urgent: f.is_urgent === true || oldF?.is_urgent === true,
          contract_number: keep(f.contract_number, oldF?.contract_number),
          contract_id: oldF?.contract_id || null,
          work_id: oldF?.work_id || null,
          work_hint: keep(f.work_hint, oldF?.work_hint),
          work_label: oldF?.work_label || null,
          spend_kind: keep(f.spend_kind, oldF?.spend_kind) || (isRequest ? 'other' : null),
          dept_code: oldF?.dept_code || null,
          payment_kind: oldF?.payment_kind || null,
          receive_channel: oldF?.receive_channel || null,
          comment_text: keep(f.comment_text, oldF?.comment_text),
          initiator_note: oldF?.initiator_note || null,
          counterparty_email: oldF?.counterparty_email || null,
          counterparty_phone: oldF?.counterparty_phone || null,
          initiator_obs_wanted: oldF?.initiator_obs_wanted === true,
          purpose_customer: oldF?.purpose_customer === true,
          purpose_asgard: oldF?.purpose_asgard === true,
          purpose_consumables: oldF?.purpose_consumables === true,
          delivery_payer: keep(f.delivery_payer, oldF?.delivery_payer),
          delivery_payer_note: keep(f.delivery_payer_note, oldF?.delivery_payer_note),
          payment_schedule: oldF?.payment_schedule || [],
          is_request: isRequest,
          package_type: isRequest ? 'request' : 'invoice',
          request_kind: f.request_kind || (isRequest ? 'service' : null),
          request_route: f.request_route || null,
          request_terms: f.request_terms || (isRequest ? 'on_completion' : null),
          request_period: f.request_period || null,
          sf_due_at: null,
          service_done_at: null,
          sf_basis: 'invoice',
          pay_timing: oldInvoice?.pay_timing || 'immediate',
          /* V576 (верификатор 18.12.2026): позиции нового файла — в f.lines;
             сохраняем их для вкладки «Позиции» и для подмены, чтобы in_place
             не затирал line_items_json старого счёта пустым массивом. */
          lines: Array.isArray(f.lines) ? f.lines : [],
          line_items_json: Array.isArray(f.lines) && f.lines.length
            ? f.lines
            : (Array.isArray(oldInvoice?.line_items_json) ? oldInvoice.line_items_json : []),
          _lines: Array.isArray(f.lines) ? f.lines.length
            : (Array.isArray(oldInvoice?.line_items_json) ? oldInvoice.line_items_json.length : 0)
        }
      });
    } catch (e) {
      patch({ status: 'error', progress: 0, error: e?.message || 'Ошибка распознавания' });
    }
  }, [isSubstitute, oldInvoice]);

  /** Добавить файлы (пачкой) и обработать последовательно. */
  const addFiles = useCallback(async (fileList) => {
    let files = Array.from(fileList || []).filter(
      (f) => FILE_EXT_RE.test(f.name || '') || /pdf|image\//i.test(f.type || '')
    );
    if (!files.length) {
      toast.error('Приложите счёт: PDF, фото, Word или Excel');
      return;
    }
    /* V573: подмена — один файл, без пачки. */
    if (isSubstitute) {
      files = files.slice(0, 1);
      setItems([]);
    }
    const created = files.map(newItem);
    setItems((cur) => (isSubstitute ? created : [...cur, ...created]));
    setActiveIdx(0);
    // Последовательно, а не параллельно: иначе пачка OCR душит сервер и
    // ответы приходят с таймаутом (то же решение, что на десктопе).
    for (const it of created) {
      await processItem(it);
    }
  }, [items.length, processItem, isSubstitute]);

  const retryItem = async () => {
    if (!active) return;
    haptic.light();
    setItems((cur) => cur.map((x) => (x.localId === active.localId ? { ...x, status: 'upload', error: null } : x)));
    await processItem({ ...active, status: 'upload' });
  };

  /* ─── Правка полей ─────────────────────────────────────────────────── */

  const setField = (k, v) => {
    if (!active) return;
    setItems((cur) => cur.map((x) => {
      if (x.localId !== active.localId) return x;
      const fields = { ...x.fields, [k]: v };
      // Смена вида расхода сбрасывает объект: для офиса/склада/прочего он не
      // нужен, а унаследованное значение дало бы ложную привязку в реестре.
      if (k === 'spend_kind' && v !== 'work') {
        fields.work_id = null;
        fields.work_label = null;
      }
      return { ...x, fields };
    }));
  };

  /** Пересчёт НДС: сумма НДС включена в сумму с НДС (как на десктопе). */
  const recalcVat = (gross, rate) => {
    const g = Number(gross) || 0;
    if (rate == null || rate === 0) return { vat: 0, net: g };
    const vat = Math.round((g * rate) / (100 + rate) * 100) / 100;
    return { vat, net: Math.round((g - vat) * 100) / 100 };
  };

  /* ─── Сохранение и отправка ────────────────────────────────────────── */

  /** Payload для PATCH — ровно те поля, что принимает сервер. */
  const draftPayload = (it) => {
    const f = it.fields || {};
    const num = (v) => (v != null && v !== '' ? Number(v) : null);
    return {
      amount: Number(f.amount) || 0,
      supplier_name: (f.supplier_name && f.supplier_name !== 'Распознаётся…') ? f.supplier_name : null,
      supplier_id: num(f.supplier_id),
      invoice_number: f.invoice_number || null,
      invoice_date: f.invoice_date || null,
      due_date: f.payment_due_at || null,
      vat_amount: num(f.vat_amount),
      vat_rate: num(f.vat_rate),
      amount_net: num(f.amount_net),
      basis_type: f.spend_kind === 'work' ? 'work' : 'other',
      contract_basis_number: f.contract_number || null,
      contract_id: num(f.contract_id),
      work_id: num(f.work_id),
      work_hint: f.work_id ? (f.work_label || null) : (f.work_hint || null),
      pay_timing: f.pay_timing || 'immediate',
      // D-368: эти поля раньше терялись на десктопе. Теперь бэкенд их принимает.
      spend_kind: ['work', 'warehouse', 'office', 'other'].includes(String(f.spend_kind || ''))
        ? f.spend_kind : null,
      sf_due_at: f.sf_due_at || null,
      service_done_at: f.service_done_at || null,
      sf_basis: ['invoice', 'service'].includes(String(f.sf_basis || '')) ? f.sf_basis : null,
      // D-369: ИНН и комментарий — раньше сервер их отбрасывал, и введённое
      // в мастере терялось молча.
      counterparty_inn: f.supplier_inn || null,
      comment_text: f.comment_text || null,
      // ═══ V544 (03.12.2026): поля реестра. Мобилка их не отправляла вовсе —
      // приходилось дозаполнять в «Реестре документов» сразу после отправки.
      dept_code: DEPTS.some(([v]) => v === String(f.dept_code || '')) ? f.dept_code : null,
      payment_kind: PAY_KINDS.some(([v]) => v === String(f.payment_kind || '')) ? f.payment_kind : null,
      receive_channel: RECEIVE_CHANNELS.some(([v]) => v === String(f.receive_channel || ''))
        ? f.receive_channel : null,
      contract_label: f.contract_number || null,
      contract_date: f.contract_date || null,
      purpose_customer: f.purpose_customer === true,
      purpose_asgard: f.purpose_asgard === true,
      purpose_consumables: f.purpose_consumables === true,
      counterparty_email: f.counterparty_email || null,
      counterparty_phone: f.counterparty_phone || null,
      initiator_obs_wanted: f.initiator_obs_wanted === true,
      // D-576: дата «согласовать до» (отдельно от срока оплаты) и метка
      // «Срочный счёт».
      approval_deadline: f.approval_deadline || null,
      is_urgent: f.is_urgent === true,
      payment_schedule: Array.isArray(f.payment_schedule) ? f.payment_schedule : []
    };
  };

  const saveDrafts = async () => {
    if (!readyItems.length) return;
    setBusy(true);
    let ok = 0;
    for (const it of readyItems) {
      try {
        await api.patch(`/payment-invoices/${it.invoiceId}`, draftPayload(it));
        ok++;
        setItems((cur) => cur.map((x) => (x.localId === it.localId ? { ...x, status: 'saved', savedAt: new Date() } : x)));
      } catch (e) {
        toast.error(`Не сохранено: ${e?.message || 'ошибка'}`);
      }
    }
    setBusy(false);
    if (ok) {
      haptic.success();
      toast.success(`Сохранено черновиков: ${ok}`);
      onDone?.();
    }
  };

  /** V576 (верификатор 18.12.2026): вердикт по подмене для мастера.
   *  Тот же контрагент + сумма ≤ +15% → in_place, иначе new_chain. */
  const subVerdict = useMemo(() => {
    if (!isSubstitute || !oldInvoice) return null;
    const f = active?.fields || readyItems[0]?.fields || {};
    const num = (v) => {
      const n = Number(String(v == null ? '' : v).replace(/\s/g, '').replace(',', '.'));
      return Number.isFinite(n) ? n : 0;
    };
    const digits = (v) => String(v || '').replace(/\D/g, '');
    const norm = (v) => String(v || '').toLowerCase()
      .replace(/['"`«»]/g, '')
      .replace(/(^|[\s,.(])(ооо|оао|ао|зао|пао|ип|общество с ограниченной ответственностью)(?=$|[\s,.)])/gi, ' ')
      .replace(/[^a-zа-яё0-9]/gi, '').trim();
    const oldSid = oldInvoice.supplier_id != null ? Number(oldInvoice.supplier_id) : null;
    const newSid = f.supplier_id != null && f.supplier_id !== '' ? Number(f.supplier_id) : null;
    const oldInn = digits(oldInvoice.counterparty_inn);
    const newInn = digits(f.supplier_inn || f.counterparty_inn);
    let sameCp;
    // V576 (верификатор 18.12.2026): ИНН приоритетнее supplier_id; конфликт
    // ИНН = другой контрагент, даже если id совпал.
    if (oldInn.length >= 10 && newInn.length >= 10) {
      sameCp = oldInn === newInn;
    } else if (oldSid && newSid) {
      sameCp = oldSid === newSid
        && !(norm(oldInvoice.supplier_name) && norm(f.supplier_name)
          && norm(oldInvoice.supplier_name) !== norm(f.supplier_name));
    } else {
      sameCp = norm(oldInvoice.supplier_name) === norm(f.supplier_name);
    }
    const oldA = Number(oldInvoice.amount) || 0;
    const newA = num(f.amount);
    const within = oldA > 0 && newA > 0 && newA <= oldA * 1.15 + 0.01;
    const mode = (sameCp && within) ? 'in_place' : 'new_chain';
    if (mode === 'in_place') {
      return {
        mode,
        text: 'Тот же контрагент, сумма в пределах +15 % — счёт будет обновлён без повторного согласования.',
      };
    }
    return {
      mode,
      reason: !sameCp ? 'different_counterparty' : 'amount_over_15',
      text: sameCp
        ? 'Сумма больше прежней более чем на 15 % — новый счёт уйдёт на согласование директору, старый будет помечен «Заменён».'
        : 'Другой контрагент — новый счёт уйдёт на согласование директору, старый будет помечен «Заменён».',
    };
  }, [isSubstitute, oldInvoice, active?.fields, readyItems]);

  /** V573: подмена счёта у бухгалтерии. */
  const submitSubstitute = async (confirmNewChain = false) => {
    const it = readyItems[0];
    if (!it || !substituteId) return;
    const f = it.fields || {};
    setBusy(true);
    try {
      // Нужен file_path нового файла. Берём с карточки временного черновика.
      let filePath = it.file_path || null;
      let fileName = it.file?.name || null;
      if (it.invoiceId) {
        const draft = await api.get(`/payment-invoices/${it.invoiceId}`);
        filePath = draft.file_path || filePath;
        fileName = draft.file_name || fileName;
      }
      if (!filePath) throw new Error('Файл не загружен');
      const res = await api.post(`/payment-invoices/${substituteId}/substitute`, {
        file_path: filePath,
        file_name: fileName,
        confirm_new_chain: confirmNewChain === true,
        fields: {
          supplier_name: f.supplier_name,
          supplier_id: f.supplier_id,
          counterparty_inn: f.supplier_inn,
          invoice_number: f.invoice_number,
          invoice_date: f.invoice_date,
          due_date: f.payment_due_at,
          amount: f.amount,
          amount_net: f.amount_net,
          vat_amount: f.vat_amount,
          vat_rate: f.vat_rate,
          contract_basis_number: f.contract_number,
          work_id: f.work_id,
          work_hint: f.work_hint,
          spend_kind: f.spend_kind,
          dept_code: f.dept_code,
          payment_kind: f.payment_kind,
          receive_channel: f.receive_channel,
          comment_text: f.comment_text,
          approval_deadline: f.approval_deadline,
          is_urgent: f.is_urgent === true,
          /* V576 (верификатор 18.12.2026): recognize отдаёт позиции в
             fields.lines, раньше здесь было f.line_items || f._lines_arr —
             всегда undefined, и in_place затирал line_items_json пустым
             массивом. Передаём и lines, и line_items_json (правки вкладки). */
          line_items: Array.isArray(f.line_items_json) && f.line_items_json.length
            ? f.line_items_json
            : (Array.isArray(f.lines) && f.lines.length ? f.lines : undefined),
        },
      });
      if (res?.needs_confirm) {
        setSubWarn(res);
        setConfirmOpen(true);
        return;
      }
      // Удаляем временный черновик OCR, если он не совпадает с целевым счётом.
      if (it.invoiceId && Number(it.invoiceId) !== Number(substituteId)) {
        await api.delete(`/payment-invoices/${it.invoiceId}`).catch(() => {});
      }
      haptic.success();
      if (res?.mode === 'new_chain') {
        toast.success('Новый счёт ушёл на согласование, старый помечен «Заменён»');
      } else {
        toast.success('Счёт обновлён без повторного согласования');
      }
      setConfirmOpen(false);
      setSubWarn(null);
      onDone?.();
    } catch (e) {
      toast.error(e?.message || 'Не удалось подменить счёт');
    } finally {
      setBusy(false);
    }
  };

  const submitAll = async () => {
    if (isSubstitute) {
      await submitSubstitute(false);
      return;
    }
    const target = readyItems.filter(isComplete);
    if (!target.length) {
      toast.error('Нет готовых счетов: заполните поставщика и сумму');
      return;
    }
    setBusy(true);
    try {
      // Сначала сохраняем правки, иначе директор увидит распознанное, а не ваше.
      // D-564: комментарий директору уходит вместе с черновиком — иначе он
      // не доедет до карточки, которую открывает директор.
      const note = String(initNote || '').trim().slice(0, 2000);
      for (const it of target) {
        const payload = draftPayload(it);
        if (note) payload.initiator_note = note;
        await api.patch(`/payment-invoices/${it.invoiceId}`, payload);
      }
      const res = await api.post('/payment-invoices/submit', { ids: target.map((x) => x.invoiceId) });
      const sent = (res?.submitted || []).length;
      const skippedList = res?.skipped || [];
      const skipped = skippedList.length;
      /* D-575 (14.12.2026, заказчик): «нажал вернуть на согласование, вылезла
         ошибка» — причина не доходила до человека. Здесь печатались только
         счётчики, поэтому «уже отправлен» выглядело как «ничего не ушло,
         проверьте поля». Сервер отдаёт готовый текст в `message` — показываем
         его, а если его нет, собираем из `skipped[].message`. */
      const reason = String(res?.message || '').trim()
        || skippedList.map((s) => String(s?.message || '').trim()).filter(Boolean).join(' ');
      haptic.success();
      if (sent) {
        toast.success(`Отправлено директору: ${sent}${skipped ? `, пропущено: ${skipped}` : ''}`);
      } else if (reason) {
        toast.error(reason);
      } else {
        toast.error('Директору ничего не ушло — проверьте поля');
      }
      setConfirmOpen(false);
      onDone?.();
    } catch (e) {
      haptic.error();
      toast.error(e?.message || 'Не удалось отправить');
    } finally {
      setBusy(false);
    }
  };

  /* ─── Рендер ───────────────────────────────────────────────────────── */

  const incomplete = readyItems.filter((it) => !isComplete(it));

  if (loadingDraft) {
    return (
      <BottomSheet open onClose={onClose} title="Счета на согласование" maxHeight="94vh">
        <div className="flex flex-col items-center gap-2 py-8">
          <Loader2 size={22} className="animate-spin" style={{ color: 'var(--gold)' }} />
          <p className="text-[12.5px] c-tertiary">Открываем черновик…</p>
        </div>
      </BottomSheet>
    );
  }

  const sheetTabs = isSubstitute
    ? TABS.filter((t) => t.id !== 'review')
    : TABS;

  return (
    <>
      <BottomSheet
        open
        onClose={onClose}
        title={isSubstitute ? 'Подменить счёт' : 'Счета на согласование'}
        maxHeight="94vh"
        footer={
          items.length > 0 ? (
            <div className="flex gap-2">
              {!isSubstitute && (
                <button
                  type="button"
                  onClick={saveDrafts}
                  disabled={busy || !readyItems.length}
                  className="btn-action spring-tap"
                  style={{ background: 'var(--bg-elevated)', border: '0.5px solid var(--border-light)' }}
                >
                  {busy ? <Loader2 size={15} className="animate-spin" /> : 'Черновик'}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  haptic.medium();
                  if (isSubstitute) submitSubstitute(false);
                  else setConfirmOpen(true);
                }}
                disabled={busy || !readyItems.length}
                className="btn-action btn-primary spring-tap"
                style={{ flex: 2, opacity: readyItems.length ? 1 : 0.5 }}
              >
                {isSubstitute ? 'Заменить счёт' : 'Отправить директору'}
              </button>
            </div>
          ) : null
        }
      >
        <div className="flex flex-col gap-3 pb-2">
          {isSubstitute && oldInvoice && (
            <div
              className="rounded-xl px-3.5 py-2.5 text-[12px]"
              style={{
                background: 'color-mix(in srgb, var(--blue) 10%, transparent)',
                border: '0.5px solid color-mix(in srgb, var(--blue) 30%, transparent)',
                lineHeight: 1.4,
              }}
            >
              Подмена счёта #{oldInvoice.id}: {oldInvoice.supplier_name || '—'} ·{' '}
              {oldInvoice.amount != null ? formatMoney(oldInvoice.amount) : '—'}
              {subVerdict ? (
                <span
                  className="block mt-1 font-semibold"
                  style={{
                    color: subVerdict.mode === 'new_chain' ? 'var(--red)' : 'var(--green)',
                  }}
                >
                  {subVerdict.text}
                </span>
              ) : (
                <span className="c-tertiary block mt-1">
                  Тот же контрагент и сумма ≤ +15% — без новой цепочки. Иначе старый
                  будет помечен «Заменён», новый уйдёт директору.
                </span>
              )}
            </div>
          )}
          {/* Шаг 1: выбор файлов */}
          <input
            ref={fileInputRef}
            type="file"
            multiple={!isSubstitute}
            accept={FILE_ACCEPT}
            style={{ display: 'none' }}
            onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }}
          />
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            style={{ display: 'none' }}
            onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }}
          />

          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => { haptic.light(); fileInputRef.current?.click(); }}
              className="spring-tap"
              style={{
                flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                padding: '13px 10px', borderRadius: 14,
                background: 'color-mix(in srgb, var(--gold) 9%, var(--bg-surface))',
                border: '1px dashed color-mix(in srgb, var(--gold) 40%, var(--border-norse))'
              }}
            >
              <Upload size={17} style={{ color: 'var(--gold)' }} />
              <span className="text-[12.5px] font-semibold c-primary">Выбрать файлы</span>
            </button>
            <button
              type="button"
              onClick={() => { haptic.light(); cameraInputRef.current?.click(); }}
              className="spring-tap"
              style={{
                flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                padding: '13px 10px', borderRadius: 14,
                background: 'var(--bg-surface)',
                border: '0.5px solid var(--border-norse)'
              }}
            >
              <Camera size={17} style={{ color: 'var(--blue)' }} />
              <span className="text-[12.5px] font-semibold c-primary">Снять фото</span>
            </button>
          </div>

          {items.length === 0 && (
            <p className="text-[11.5px] c-tertiary text-center px-3" style={{ lineHeight: 1.5 }}>
              {FILE_HINT}
            </p>
          )}

          {/* Список счетов в работе */}
          {items.length > 0 && (
            <>
              <div className="flex gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
                {items.map((it, i) => {
                  const st = it.status;
                  const tone = st === 'error' ? 'var(--red)'
                    : st === 'ready' || st === 'saved' ? 'var(--green)'
                      : 'var(--gold)';
                  const sel = i === activeIdx;
                  return (
                    <button
                      key={it.localId}
                      type="button"
                      onClick={() => { haptic.light(); setActiveIdx(i); setTab('main'); }}
                      className="spring-tap flex-shrink-0"
                      style={{
                        minWidth: 96, padding: '8px 10px', borderRadius: 12, textAlign: 'left',
                        background: sel ? 'color-mix(in srgb, var(--gold) 12%, var(--bg-surface))' : 'var(--bg-surface)',
                        border: `0.5px solid ${sel ? 'color-mix(in srgb, var(--gold) 45%, var(--border-norse))' : 'var(--border-norse)'}`
                      }}
                    >
                      <div className="flex items-center gap-1.5">
                        <span style={{ width: 6, height: 6, borderRadius: 99, background: tone, flexShrink: 0 }} />
                        <span className="text-[10.5px] font-semibold" style={{ color: tone }}>
                          {STEP_LABEL[st] || st}
                        </span>
                      </div>
                      <p className="text-[11px] c-primary mt-1 truncate" style={{ maxWidth: 92 }}>
                        {it.fields?.amount ? formatMoney(it.fields.amount, { short: true }) : it.file?.name?.slice(0, 14)}
                      </p>
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => { haptic.light(); fileInputRef.current?.click(); }}
                  className="spring-tap flex-shrink-0 flex items-center justify-center"
                  style={{
                    minWidth: 52, borderRadius: 12, background: 'var(--bg-surface)',
                    border: '0.5px dashed var(--border-light)'
                  }}
                  aria-label="Добавить ещё файл"
                >
                  <Plus size={18} className="c-tertiary" />
                </button>
              </div>

              {/* Прогресс / ошибка активного */}
              {active && (active.status === 'upload' || active.status === 'ocr') && (
                <div className="card-glass px-4 py-4">
                  <div className="flex items-center gap-2 mb-2">
                    <Loader2 size={16} className="animate-spin" style={{ color: 'var(--gold)' }} />
                    <span className="text-[13px] font-medium c-primary">
                      {active.status === 'upload' ? 'Загружаем файл' : 'Распознаём счёт'}
                    </span>
                  </div>
                  <div style={{ height: 5, borderRadius: 99, background: 'var(--bg-elevated)', overflow: 'hidden' }}>
                    <div style={{
                      width: `${active.progress}%`, height: '100%', borderRadius: 99,
                      background: 'var(--gold-gradient)', transition: 'width var(--motion-fast) linear'
                    }} />
                  </div>
                  <p className="text-[11px] c-tertiary mt-2">
                    {active.progress}% · это черновик, директору ничего не ушло
                  </p>
                </div>
              )}

              {active && active.status === 'error' && (
                <div
                  className="rounded-2xl px-4 py-4"
                  style={{ background: 'color-mix(in srgb, var(--red) 8%, var(--bg-surface))', border: '0.5px solid color-mix(in srgb, var(--red) 25%, var(--border-norse))' }}
                >
                  <div className="flex items-center gap-2 mb-1.5">
                    <AlertTriangle size={16} style={{ color: 'var(--red)' }} />
                    <span className="text-[13px] font-semibold c-primary">Не удалось распознать</span>
                  </div>
                  <p className="text-[11.5px] c-secondary mb-3">
                    Счёт не потерян. Повторите распознавание или впишите данные вручную.
                  </p>
                  <div className="flex gap-2">
                    <button type="button" onClick={retryItem} className="btn-action spring-tap"
                      style={{ background: 'var(--bg-elevated)', border: '0.5px solid var(--border-light)' }}>
                      <RotateCcw size={14} style={{ marginRight: 5 }} />Повторить
                    </button>
                    <button type="button"
                      onClick={() => setItems((cur) => cur.map((x) => (x.localId === active.localId ? { ...x, status: 'ready', error: null } : x)))}
                      className="btn-action spring-tap"
                      style={{ background: 'var(--bg-elevated)', border: '0.5px solid var(--border-light)' }}>
                      <PenLine size={14} style={{ marginRight: 5 }} />Вручную
                    </button>
                  </div>
                </div>
              )}

              {active && (active.status === 'ready' || active.status === 'saved') && active.readError && (
                // 04.12.2026: файл приложен и карточка создана, но текст из него
                // не достался (скан без распознавания, редкий формат). Говорим
                // прямо, что делать — иначе человек ищет, «почему пусто».
                <div
                  className="rounded-2xl px-4 py-3"
                  style={{ background: 'color-mix(in srgb, var(--gold) 10%, var(--bg-surface))', border: '0.5px solid color-mix(in srgb, var(--gold) 30%, var(--border-norse))' }}
                >
                  <div className="flex items-center gap-2 mb-1">
                    <AlertTriangle size={15} style={{ color: 'var(--gold)' }} />
                    <span className="text-[12.5px] font-semibold c-primary">Файл приложен, но прочитан не полностью</span>
                  </div>
                  <p className="text-[11.5px] c-secondary">{active.readError}</p>
                </div>
              )}

              {/* Подвкладки: Счёт / Условия / Проверка */}
              {active && (active.status === 'ready' || active.status === 'saved') && (
                <>
                  {(active.is_request || active.fields?.is_request) && (
                    <div
                      className="rounded-2xl px-4 py-3"
                      style={{ background: 'color-mix(in srgb, #7c3aed 10%, var(--bg-surface))', border: '0.5px solid color-mix(in srgb, #7c3aed 35%, var(--border-norse))' }}
                    >
                      <div className="text-[12.5px] font-semibold c-primary">Это заявка, не счёт</div>
                      <p className="text-[11.5px] c-secondary mt-0.5">
                        Директор согласует сумму. В оплату уйдёт после того, как приложите счёт исполнителя.
                      </p>
                    </div>
                  )}
                  <div className="flex gap-1.5">
                    {sheetTabs.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => { haptic.light(); setTab(t.id); }}
                        className="filter-pill spring-tap flex-1"
                        data-active={tab === t.id ? 'true' : undefined}
                      >
                        {(active.is_request || active.fields?.is_request) && t.id === 'main' ? 'Заявка' : t.label}
                      </button>
                    ))}
                  </div>

                  {tab === 'main' && (
                    <MainTab
                      fields={active.fields}
                      setField={setField}
                      onPreview={() => setPreviewOpen(true)}
                      hasFile={!!active.invoiceId}
                      fileName={active.file?.name}
                      recalcVat={recalcVat}
                      isRequest={!!(active.is_request || active.fields?.is_request)}
                    />
                  )}
                  {tab === 'terms' && !(active.is_request || active.fields?.is_request) && (
                    <TermsTab
                      fields={active.fields}
                      setField={setField}
                      cpContracts={cpContracts}
                      cpMatch={cpMatch}
                    />
                  )}
                  {tab === 'terms' && (active.is_request || active.fields?.is_request) && (
                    <RequestTermsTab fields={active.fields} setField={setField} />
                  )}
                  {tab === 'review' && (
                    <ReviewTab
                      fields={active.fields}
                      complete={isComplete(active)}
                      lines={active.fields?._lines || 0}
                      engine={active.engine}
                      savedAt={active.savedAt}
                    />
                  )}
                </>
              )}
            </>
          )}
        </div>
      </BottomSheet>

      {/* Подтверждение отправки / подмены new_chain */}
      {confirmOpen && (
        <BottomSheet
          open
          onClose={() => { setConfirmOpen(false); setSubWarn(null); }}
          title={subWarn ? 'Нужна новая цепочка согласования' : 'Отправить директору?'}
          maxHeight="80vh"
          footer={
            <button
              type="button"
              onClick={() => (subWarn ? submitSubstitute(true) : submitAll())}
              disabled={busy}
              className="btn-primary spring-tap"
              style={{ width: '100%' }}
            >
              {busy
                ? 'Сохраняем…'
                : (subWarn ? 'Подтвердить замену' : `Отправить ${readyItems.filter(isComplete).length}`)}
            </button>
          }
        >
          <div className="flex flex-col gap-3 pb-2">
            {subWarn ? (
              <div
                className="rounded-xl px-3.5 py-2.5 text-[12.5px]"
                style={{
                  background: 'color-mix(in srgb, var(--gold) 14%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--gold) 40%, transparent)',
                  lineHeight: 1.4,
                }}
              >
                {subWarn.message || 'Новый счёт уйдёт на согласование директору, старый будет помечен «Заменён».'}
                <div className="mt-2 c-tertiary text-[11.5px]">
                  Было: {subWarn.old_supplier || '—'} · {subWarn.old_amount != null ? formatMoney(subWarn.old_amount) : '—'}
                  <br />
                  Станет: {subWarn.new_supplier || '—'} · {subWarn.new_amount != null ? formatMoney(subWarn.new_amount) : '—'}
                </div>
              </div>
            ) : (
              <p className="text-[12.5px] c-secondary">
                Директор получит уведомление. Проверьте суммы и контрагентов.
              </p>
            )}
            {!subWarn && (
              <>
                {readyItems.map((it) => {
                  const ok = isComplete(it);
                  return (
                    <div key={it.localId} className="card-glass px-3.5 py-2.5 flex items-center gap-2">
                      {ok
                        ? <CheckCircle2 size={16} style={{ color: 'var(--green)', flexShrink: 0 }} />
                        : <AlertTriangle size={16} style={{ color: 'var(--gold)', flexShrink: 0 }} />}
                      <div className="flex-1 min-w-0">
                        <p className="text-[13px] font-semibold c-primary truncate">
                          {it.fields?.supplier_name || 'Контрагент не заполнен'}
                        </p>
                        <p className="text-[11px] c-tertiary">
                          {it.fields?.amount ? formatMoney(it.fields.amount) : 'сумма не заполнена'}
                          {it.fields?.invoice_number ? ` · № ${it.fields.invoice_number}` : ''}
                        </p>
                      </div>
                    </div>
                  );
                })}
                {incomplete.length > 0 && (
                  <div
                    className="rounded-xl px-3 py-2.5"
                    style={{ background: 'color-mix(in srgb, var(--gold) 10%, transparent)', border: '0.5px solid color-mix(in srgb, var(--gold) 30%, transparent)' }}
                  >
                    <p className="text-[11.5px]" style={{ color: 'var(--gold)' }}>
                      В {incomplete.length} {plural(incomplete.length, 'счёте', 'счетах', 'счетах')} не хватает данных
                      для реестра: поставщик, сумма, объект (для работ), отдел (для офиса) или комментарий
                      (для «прочего») — они не уйдут директору.
                    </p>
                  </div>
                )}
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="inv-init-note" className="text-[12.5px] font-semibold c-primary">
                    Комментарий директору <span className="c-tertiary font-normal">— необязательно</span>
                  </label>
                  <textarea
                    id="inv-init-note"
                    rows={3}
                    maxLength={2000}
                    value={initNote}
                    onChange={(e) => setInitNote(e.target.value)}
                    placeholder="Зачем оплачивать: что за работы, для какого объекта, почему срочно…"
                    className="w-full rounded-xl px-3 py-2 text-[13px] c-primary"
                    style={{
                      background: 'var(--bg-primary)',
                      border: '0.5px solid var(--border-norse)',
                      resize: 'vertical',
                      minHeight: 72,
                      lineHeight: 1.45,
                      outline: 'none',
                    }}
                  />
                  <p className="text-[10.5px] c-tertiary">
                    Директор увидит это в карточке счёта — и на компьютере, и в телефоне.
                  </p>
                </div>
              </>
            )}
          </div>
        </BottomSheet>
      )}

      <DocumentPreviewSheet
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        title="Скан счёта"
        fileName={active?.file?.name || 'счёт'}
        fileUrl={active?.invoiceId ? `/api/payment-invoices/${active.invoiceId}/file` : undefined}
        previewUrl={active?.invoiceId ? `/api/payment-invoices/preview/${active.invoiceId}` : undefined}
      />
    </>
  );
}

/* ─── Подвкладка «Счёт» ────────────────────────────────────────────────── */

function MainTab({ fields, setField, onPreview, hasFile, fileName, recalcVat, isRequest = false }) {
  const [supplierHits, setSupplierHits] = useState([]);
  const [showSuppliers, setShowSuppliers] = useState(false);
  // D-370: карточка контрагента со счётчиками. Заказчик: «показывается, что у
  // этого контрагента уже есть счета и договора в СРМ». На десктопе это есть
  // (procurement-batch.js:421-431), на мобилке не было вообще.
  const [card, setCard] = useState(null);
  const [cardLoading, setCardLoading] = useState(false);
  const searchTimer = useRef(null);

  /** Тянет карточку контрагента из справочника: счета, договора, контакты. */
  const loadCard = async (query, inn) => {
    const q = String(query || '').trim();
    // Короткий запрос — не ищем, но и НЕ оставляем старую карточку: иначе после
    // ручной правки имени на «ООО Новый» пользователь продолжал видеть счётчики
    // предыдущего контрагента (нашёл на проверке ветки «новый поставщик»).
    if (q.length < 3) { setCard(null); return; }
    setCardLoading(true);
    try {
      const res = await api.get(`/customers/registry-suggest?q=${encodeURIComponent(q)}&limit=1`);
      const hit = (res?.suppliers || [])[0] || null;
      // Дополнительная сверка: сервер ищет по подстроке, поэтому «ООО Новый»
      // мог совпасть с чужим именем. Показываем карточку только если это тот
      // контрагент, которого ввёл человек (по ИНН или по нормализованному имени).
      const norm = (s) => String(s || '').toLowerCase().replace(/[«»"'`]/g, '').replace(/\s+/g, ' ').trim();
      const qNorm = norm(q.replace(/\d{10,12}/g, ''));
      const matches = hit && (
        (inn && hit.inn === inn)
        || (qNorm.length >= 4 && (norm(hit.name).includes(qNorm) || qNorm.includes(norm(hit.name))))
      );
      setCard(matches ? {
        id: hit.id, name: hit.name, inn: hit.inn,
        docs_count: Number(hit.docs_count) || 0,
        contracts_count: Number(hit.contracts_count) || 0,
        phone: hit.phone || '', email: hit.email || ''
      } : null);
    } catch { setCard(null); }
    finally { setCardLoading(false); }
  };

  // При открытии мастера и при появлении распознанного контрагента —
  // подтягиваем карточку, чтобы человек сразу видел историю по контрагенту.
  //
  // ВАЖНО: эффект не должен спорить с ручным вводом. Пока идёт набор имени
  // (searching) или пользователь очистил supplier_id, карточку не трогаем —
  // иначе она возвращается и «новый контрагент» выглядит как известный
  // (нашёл на проверке ветки «нет в базе»).
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    if (searching) return;
    if (fields.supplier_id || (fields.supplier_name && fields.supplier_name !== 'Распознаётся…')) {
      loadCard(fields.supplier_inn || fields.supplier_name, fields.supplier_inn);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fields.supplier_id, fields.supplier_inn, fields.supplier_name, searching]);

  const searchSupplier = (q) => {
    setField('supplier_name', q);
    // Ввод имени вручную сбрасывает привязку к справочнику: иначе новый
    // контрагент унаследует supplier_id и счётчики предыдущего.
    setField('supplier_id', null);
    setField('supplier_inn', null);
    setCard(null);
    setSearching(true);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    if (!q || q.length < 2) { setSupplierHits([]); setSearching(false); return; }
    searchTimer.current = setTimeout(async () => {
      try {
        // Эндпоинт возвращает { suppliers: [...] } (src/routes/customers.js:172).
        // Раньше читали res.items || res.suggestions — всегда пусто.
        const res = await api.get(`/customers/registry-suggest?q=${encodeURIComponent(q)}&limit=6`);
        setSupplierHits(res?.suppliers || res?.items || []);
        setShowSuppliers(true);
      } catch { /* подсказки не критичны */ }
      // Набор завершён — снова разрешаем эффекту подтягивать карточку.
      setSearching(false);
    }, 350);
  };

  const vat = recalcVat(fields.amount, fields.vat_rate);

  return (
    <div className="flex flex-col gap-3">
      {/* Файл */}
      <div className="card-glass px-4 py-3 flex items-center gap-2.5">
        <FileText size={18} style={{ color: 'var(--gold)', flexShrink: 0 }} />
        <div className="flex-1 min-w-0">
          <p className="text-[12.5px] c-primary truncate">{fileName || 'Скан счёта'}</p>
          <p className="text-[10.5px] c-tertiary">Черновик · директору не отправлен</p>
        </div>
        {hasFile && (
          <button type="button" onClick={onPreview} className="btn-icon spring-tap" aria-label="Открыть скан">
            <Search size={16} />
          </button>
        )}
      </div>

      {/* Поставщик */}
      <div>
        <label className="input-label">Контрагент *</label>
        <input
          type="text"
          className="input-field"
          value={fields.supplier_name || ''}
          onChange={(e) => searchSupplier(e.target.value)}
          onBlur={() => setTimeout(() => setShowSuppliers(false), 180)}
          placeholder="ООО «Ромашка»"
          autoComplete="off"
        />
        {showSuppliers && supplierHits.length > 0 && (
          <div className="mt-1 rounded-xl overflow-hidden" style={{ border: '0.5px solid var(--border-norse)' }}>
            {supplierHits.map((s, i) => (
              <button
                key={s.id || i}
                type="button"
                onMouseDown={(e) => {
                  // D-569: blur инпута прятал список до click — выбор «не срабатывал».
                  e.preventDefault();
                  setField('supplier_name', s.name || s.supplier_name);
                  setField('supplier_inn', s.inn || null);
                  setField('supplier_id', s.id || null);
                  setCard({
                    id: s.id, name: s.name, inn: s.inn,
                    docs_count: Number(s.docs_count) || 0,
                    contracts_count: Number(s.contracts_count) || 0,
                    phone: s.phone || '', email: s.email || ''
                  });
                  setShowSuppliers(false);
                  setSearching(false);
                }}
                className="w-full text-left px-3 py-2 spring-tap"
                style={{ background: 'var(--bg-surface)', borderBottom: i < supplierHits.length - 1 ? '0.5px solid var(--border-norse)' : 'none' }}
              >
                <p className="text-[12.5px] c-primary truncate">{s.name || s.supplier_name}</p>
                <p className="text-[10.5px] c-tertiary">
                  ИНН {s.inn || '—'}
                  {Number(s.docs_count) > 0 ? ` · ${s.docs_count} в реестре` : ''}
                  {Number(s.contracts_count) > 0 ? ` · ${s.contracts_count} дог.` : ''}
                </p>
              </button>
            ))}
          </div>
        )}

        {/* D-370: история по контрагенту. Заказчик просил видеть, что у этого
            контрагента УЖЕ есть счета и договора в СРМ, — на десктопе это
            карточка с счётчиками (procurement-batch.js:421-431). */}
        {cardLoading && !card && (
          <p className="text-[10.5px] c-tertiary mt-1.5">Проверяем контрагента в СРМ…</p>
        )}
        {card && (
          <div
            className="rounded-xl px-3 py-2.5 mt-1.5"
            style={{
              background: 'color-mix(in srgb, var(--bg-surface) 92%, transparent)',
              border: '0.5px solid var(--border-norse)'
            }}
          >
            <p className="text-[12px] font-semibold c-primary truncate">{card.name}</p>
            <div className="flex items-center gap-2 flex-wrap mt-1.5">
              {/* Счета в реестре */}
              <span
                className="text-[10px] px-1.5 py-0.5 rounded-full"
                style={{
                  background: card.docs_count > 0
                    ? 'color-mix(in srgb, var(--green) 14%, transparent)'
                    : 'var(--bg-elevated)',
                  color: card.docs_count > 0 ? 'var(--green)' : 'var(--text-tertiary)'
                }}
              >
                {card.docs_count > 0 ? `${card.docs_count} ${plural(card.docs_count, 'счёт', 'счёта', 'счетов')} в реестре` : 'счетов не было'}
              </span>
              {/* Договора */}
              <span
                className="text-[10px] px-1.5 py-0.5 rounded-full"
                style={{
                  background: card.contracts_count > 0
                    ? 'color-mix(in srgb, var(--green) 14%, transparent)'
                    : 'color-mix(in srgb, var(--gold) 14%, transparent)',
                  color: card.contracts_count > 0 ? 'var(--green)' : 'var(--gold)'
                }}
              >
                {card.contracts_count > 0
                  ? `${card.contracts_count} ${plural(card.contracts_count, 'договор', 'договора', 'договоров')}`
                  : 'договора в базе нет'}
              </span>
            </div>
            {card.contracts_count > 0 ? (
              <p className="text-[10px] mt-1.5" style={{ color: 'var(--green)' }}>Работаем по договору</p>
            ) : (
              <p className="text-[10px] mt-1.5" style={{ color: 'var(--gold)' }}>
                Договора нет — счёт уйдёт с пометкой «нет договора». Проверьте номер ниже
                или заведите договор в карточке контрагента.
              </p>
            )}
            {(card.phone || card.email) && (
              <p className="text-[10px] c-tertiary mt-1 truncate">
                {[card.phone, card.email].filter(Boolean).join(' · ')}
              </p>
            )}
          </div>
        )}

        {/* Контрагента нет в базе — предлагаем создать карточку. Бэкенд сделает
            это сам при отправке (ensureSupplier), честно говорим об этом. */}
        {!cardLoading && !card && fields.supplier_name
          && fields.supplier_name !== 'Распознаётся…' && fields.supplier_name.trim().length > 2 && !fields.supplier_id && (
          <div
            className="rounded-xl px-3 py-2.5 mt-1.5"
            style={{
              background: 'color-mix(in srgb, var(--blue) 8%, transparent)',
              border: '0.5px solid color-mix(in srgb, var(--blue) 26%, transparent)'
            }}
          >
            <p className="text-[11.5px]" style={{ color: 'var(--blue)' }}>
              Контрагента нет в базе СРМ — карточка создастся автоматически при отправке
              (с реквизитами из счёта).
            </p>
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="input-label">ИНН</label>
          <input
            type="text" inputMode="numeric" className="input-field"
            value={fields.supplier_inn || ''}
            onChange={(e) => setField('supplier_inn', e.target.value.replace(/\D/g, '').slice(0, 12))}
            placeholder="10 или 12 цифр"
          />
        </div>
        <div>
          <label className="input-label">{isRequest ? 'Номер заявки' : 'Номер счёта'}</label>
          <input
            type="text" className="input-field"
            value={fields.invoice_number || ''}
            onChange={(e) => setField('invoice_number', e.target.value)}
            placeholder="№"
          />
        </div>
      </div>

      <div>
        <label className="input-label">{isRequest ? 'Дата заявки' : 'Дата счёта'}</label>
        <input
          type="date" className="input-field"
          value={fields.invoice_date || ''}
          onChange={(e) => setField('invoice_date', e.target.value || null)}
        />
      </div>

      {/* Суммы */}
      <div>
        <label className="input-label">{isRequest ? 'Сумма по заявке *' : 'Сумма с НДС *'}</label>
        <input
          type="text" inputMode="decimal" className="input-field"
          value={fields.amount != null ? moneyDisplay(fields.amount) : ''}
          onChange={(e) => {
            const v = moneyParse(e.target.value);
            setField('amount', v);
            if (isRequest) {
              setField('vat_amount', 0);
              setField('amount_net', v);
              return;
            }
            // D-369 (раунд 14): при правке суммы пересчитываем нетто/НДС, если
            // ставка уже выбрана. Иначе сценарий «ввёл 1000 → нажал 22 % →
            // исправил на 500» оставлял net/vat от 1000, и карточка получала
            // нетто 819,67 при сумме 500 (нетто больше брутто).
            if (fields.vat_rate != null && v > 0) {
              const nv = recalcVat(v, fields.vat_rate);
              setField('vat_amount', nv.vat);
              setField('amount_net', nv.net);
            }
          }}
          placeholder="0,00 ₽"
        />
        <p className="text-[10.5px] c-tertiary mt-1">Можно ввести «130 000,00» — разберём</p>
      </div>

      {!isRequest && (
      <div>
        <label className="input-label">Ставка НДС</label>
        <div className="flex gap-1.5 flex-wrap">
          {VAT_RATES.map((r) => (
            <button
              key={String(r)}
              type="button"
              onClick={() => {
                setField('vat_rate', r);
                if (r === 0 || r == null) { setField('vat_amount', 0); setField('amount_net', Number(fields.amount) || 0); }
                else {
                  const v = recalcVat(fields.amount, r);
                  setField('vat_amount', v.vat);
                  setField('amount_net', v.net);
                }
              }}
              className="filter-pill spring-tap"
              data-active={String(fields.vat_rate) === String(r) ? 'true' : undefined}
            >
              {r == null ? 'Без НДС' : `${r}%`}
            </button>
          ))}
        </div>
        {Number(fields.amount) > 0 && (
          <p className="text-[11px] c-secondary mt-1.5">
            НДС {formatMoney(fields.vat_amount || 0)} · без НДС {formatMoney(fields.amount_net || 0)}
          </p>
        )}
      </div>
      )}
    </div>
  );
}

function RequestTermsTab({ fields, setField }) {
  return (
    <div className="flex flex-col gap-3">
      <div>
        <label className="input-label">Вид заявки</label>
        <div className="flex gap-1.5 flex-wrap">
          {[['transport', 'Перевозка'], ['waste', 'Вывоз / утилизация'], ['service', 'Услуга']]
            .map(([v, l]) => (
              <button
                key={v}
                type="button"
                onClick={() => setField('request_kind', v)}
                className="filter-pill spring-tap"
                data-active={String(fields.request_kind || 'service') === v ? 'true' : undefined}
              >
                {l}
              </button>
            ))}
        </div>
      </div>
      <div>
        <label className="input-label">Маршрут / объект</label>
        <input
          type="text" className="input-field"
          value={fields.request_route || ''}
          onChange={(e) => setField('request_route', e.target.value)}
          placeholder="адрес или маршрут"
        />
      </div>
      <div>
        <label className="input-label">Условия оплаты</label>
        <div className="flex gap-1.5 flex-wrap">
          {[['prepaid', 'Предоплата'], ['postpaid', 'Отсрочка'], ['on_completion', 'По факту']]
            .map(([v, l]) => (
              <button
                key={v}
                type="button"
                onClick={() => setField('request_terms', v)}
                className="filter-pill spring-tap"
                data-active={String(fields.request_terms || 'on_completion') === v ? 'true' : undefined}
              >
                {l}
              </button>
            ))}
        </div>
      </div>
      <div>
        <label className="input-label">Срок оплаты</label>
        <input
          type="text" className="input-field"
          value={fields.request_period || ''}
          onChange={(e) => setField('request_period', e.target.value)}
          placeholder="например в течение 10 дней"
        />
      </div>
    </div>
  );
}

/* ─── Подвкладка «Условия» ─────────────────────────────────────────────── */

/* 06.12.2026: договоры контрагента приходят из родителя (там они загружаются
   при OCR и при открытии черновика). TermsTab — отдельный компонент, поэтому
   список передаём пропсами: без этого превентивный сканер ловит
   «неопределённые cpContracts/cpMatch» и сборка падает. */
function TermsTab({ fields, setField, cpContracts = [], cpMatch = null }) {
  const haptic = useHaptic();
  const [workHits, setWorkHits] = useState([]);
  const [workQuery, setWorkQuery] = useState('');
  const [contractHits, setContractHits] = useState([]);
  const [contractState, setContractState] = useState(''); // '' | checking | found | none | error
  const workTimer = useRef(null);

  const searchWork = (q) => {
    setWorkQuery(q);
    if (workTimer.current) clearTimeout(workTimer.current);
    if (!q || q.length < 2) { setWorkHits([]); return; }
    workTimer.current = setTimeout(async () => {
      try {
        const res = await api.get(`/payment-invoices/work-search?q=${encodeURIComponent(q)}&limit=8`);
        setWorkHits(res?.items || []);
      } catch { /* не критично */ }
    }, 320);
  };

  const pickContractDate = (c) => {
    const raw = c?.contract_date || c?.signed_date || c?.start_date || '';
    const s = String(raw).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
  };

  const checkContract = async (num) => {
    setField('contract_number', num);
    if (!num || num.length < 2) { setContractHits([]); setContractState(''); return; }
    setContractState('checking');
    try {
      // Раньше здесь был `/contracts?search=...` — такого роута нет (404), и
      // ошибка проглатывалась: подпись «Проверяем по реестру договоров»
      // висела вечно, договор не привязывался. Теперь выделенный эндпоинт
      // в payment-invoices.js.
      const res = await api.get(`/payment-invoices/contract-search?q=${encodeURIComponent(num)}&limit=5`);
      const items = res?.items || [];
      setContractHits(items);
      if (items.length === 1) {
        const hit = items[0];
        setField('contract_id', hit.id);
        const d = pickContractDate(hit);
        if (d) setField('contract_date', d);
      }
      setContractState(items.length ? 'found' : 'none');
    } catch {
      setContractHits([]);
      setContractState('error');
    }
  };

  /**
   * 06.12.2026 (заказчик): «модалка должна показывать, какие договоры есть у
   * контрагента, и если в счёте указано основание по договору — подсвечивать».
   *
   * Договоры конкретного поставщика (по ИНН, иначе по имени) + совпало ли
   * распознанное основание. Тихо: ошибка сети не блокирует заполнение.
   */
  const sk = fields.spend_kind || '';

  return (
    <div className="flex flex-col gap-3">
      {/* Вид расхода */}
      <div>
        <label className="input-label">Вид расхода *</label>
        <div className="flex gap-1.5 flex-wrap">
          {[['work', 'Работы / объект'], ['warehouse', 'Склад'], ['office', 'Офис / АХО'], ['other', 'Прочее']]
            .map(([v, l]) => (
              <button
                key={v}
                type="button"
                onClick={() => setField('spend_kind', v)}
                className="filter-pill spring-tap"
                data-active={sk === v ? 'true' : undefined}
              >
                {l}
              </button>
            ))}
        </div>
        <p className="text-[10.5px] c-tertiary mt-1.5">
          {sk === 'work'
            ? 'Для работ объект обязателен — расход попадёт в смету объекта.'
            : sk === 'office'
              ? 'Офисный расход привязывается к отделу, а не к объекту.'
              : 'Склад / прочее — объект не нужен, расход идёт в общий реестр.'}
        </p>
      </div>

      {/* Отдел — только для офиса (30.11.2026, случай Хосе: лицензия Крипто-Про
          для ЭДО, объекта нет — расход относится к отделу). */}
      {sk === 'office' && (
        <div>
          <label className="input-label">Отдел *</label>
          <select
            className="input-field"
            value={fields.dept_code || ''}
            onChange={(e) => setField('dept_code', e.target.value || null)}
          >
            <option value="">— выберите отдел —</option>
            {DEPTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <p className="text-[10.5px] c-tertiary mt-1.5">
            {fields.dept_code
              ? 'Расход попадёт в отчётность отдела.'
              : 'Без отдела расход не попадёт в отчётность подразделения. Карточку не заблокирует — отдел можно указать позже.'}
          </p>
        </div>
      )}

      {/* Объект — только для работ */}
      {sk === 'work' && (
        <div>
          <label className="input-label">Объект *</label>
          {fields.work_id ? (
            <div className="card-glass px-3.5 py-2.5 flex items-center gap-2">
              <Building2 size={16} style={{ color: 'var(--blue)', flexShrink: 0 }} />
              <div className="flex-1 min-w-0">
                <p className="text-[12.5px] c-primary truncate">{fields.work_label || `Объект #${fields.work_id}`}</p>
              </div>
              <button type="button" onClick={() => { setField('work_id', null); setField('work_label', null); }}
                className="btn-icon spring-tap" aria-label="Сбросить объект">
                <X size={15} />
              </button>
            </div>
          ) : (
            <>
              <input
                type="text" className="input-field"
                value={workQuery} onChange={(e) => searchWork(e.target.value)}
                placeholder="Начните вводить название объекта"
                autoComplete="off"
              />
              {workHits.length > 0 && (
                <div className="mt-1 rounded-xl overflow-hidden" style={{ border: '0.5px solid var(--border-norse)' }}>
                  {workHits.map((w, i) => (
                    <button
                      key={w.id}
                      type="button"
                      onClick={() => {
                        setField('work_id', w.id);
                        setField('work_label', w.label || w.work_title || w.object_name);
                        setWorkHits([]); setWorkQuery('');
                      }}
                      className="w-full text-left px-3 py-2 spring-tap"
                      style={{ background: 'var(--bg-surface)', borderBottom: i < workHits.length - 1 ? '0.5px solid var(--border-norse)' : 'none' }}
                    >
                      <p className="text-[12.5px] c-primary truncate">{w.label || w.work_title || w.object_name}</p>
                      {w.object_name && w.work_title && w.object_name !== w.work_title && (
                        <p className="text-[10.5px] c-tertiary truncate">{w.object_name}</p>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Договор */}
      <div>
        <label className="input-label">Договор-основание</label>
        {/* 06.12.2026: договоры контрагента прямо в форме. Заказчик: модалка должна
            помогать и подсвечивать, если в счёте указано основание по договору. */}
        {cpContracts.length > 0 && (
          <div
            className="rounded-xl px-2.5 py-2 mb-1.5"
            style={{
              background: 'color-mix(in srgb, var(--gold) 7%, transparent)',
              border: '0.5px solid color-mix(in srgb, var(--gold) 26%, var(--border-norse))',
            }}
          >
            <p className="text-[10.5px] font-semibold c-secondary mb-1">
              У контрагента {cpContracts.length}{' '}
              {cpContracts.length === 1 ? 'договор' : (cpContracts.length < 5 ? 'договора' : 'договоров')}
              {cpMatch ? ' · основание из счёта совпало' : ''}
            </p>
            <div className="flex flex-col gap-0.5">
              {cpContracts.slice(0, 5).map((c) => {
                const norm = (s) => String(s || '').toLowerCase().replace(/[^a-zа-яё0-9/-]/g, '');
                const hit = !!fields.contract_number && norm(c.number) === norm(fields.contract_number);
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => {
                      const d = pickContractDate(c);
                      setField('contract_id', c.id);
                      setField('contract_number', c.number);
                      if (d) setField('contract_date', d);
                      setContractState('found');
                    }}
                    className="text-left spring-tap rounded-lg px-1.5 py-1"
                    style={hit ? { background: 'color-mix(in srgb, var(--green) 12%, transparent)' } : undefined}
                  >
                    <span className="text-[11px] font-semibold" style={{ color: hit ? 'var(--green)' : 'var(--text-primary)' }}>
                      № {c.number}{hit ? ' ✓' : ''}
                    </span>
                    <span className="text-[10px] c-tertiary block truncate">
                      {[c.subject, pickContractDate(c) || 'без даты'].filter(Boolean).join(' · ') || '—'}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
        <input
          type="text" className="input-field"
          value={fields.contract_number || ''}
          onChange={(e) => checkContract(e.target.value)}
          placeholder="Номер договора, если указан в счёте"
        />
        {contractHits.length > 0 && (
          <div className="mt-1">
            {contractHits.slice(0, 3).map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => {
                  const d = pickContractDate(c);
                  setField('contract_id', c.id);
                  setField('contract_number', c.number);
                  if (d) setField('contract_date', d);
                  setContractHits([]);
                  setContractState('found');
                }}
                className="text-[11px] c-blue block py-0.5 spring-tap"
              >
                ✓ {c.number} — {c.counterparty_name || 'найден в CRM'}
                {pickContractDate(c) ? ` · ${pickContractDate(c)}` : ' · без даты'}
              </button>
            ))}
          </div>
        )}
        <div className="mt-1.5">
          <label className="input-label">Дата договора</label>
          <input
            type="date" className="input-field"
            value={fields.contract_date || ''}
            onChange={(e) => setField('contract_date', e.target.value || null)}
          />
          {fields.contract_id && !fields.contract_date && (
            <p className="text-[10.5px] mt-1" style={{ color: 'var(--gold)' }}>
              В карточке договора даты нет — заполните вручную
            </p>
          )}
        </div>
        {fields.contract_id
          ? <p className="text-[10.5px]" style={{ color: 'var(--green)' }}>Договор найден в CRM</p>
          : contractState === 'checking'
            ? <p className="text-[10.5px] c-tertiary">Проверяем по реестру договоров…</p>
            : contractState === 'none'
              ? <p className="text-[10.5px]" style={{ color: 'var(--gold)' }}>В реестре не найден — счёт уйдёт с пометкой «нет договора»</p>
              : contractState === 'error'
                ? <p className="text-[10.5px]" style={{ color: 'var(--red)' }}>Реестр договоров недоступен</p>
                : null}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="input-label">Срок оплаты</label>
          <input
            type="date" className="input-field"
            value={fields.payment_due_at || ''}
            onChange={(e) => setField('payment_due_at', e.target.value || null)}
          />
        </div>
        <div>
          <label className="input-label">Срок СФ</label>
          <input
            type="date" className="input-field"
            value={fields.sf_due_at || ''}
            onChange={(e) => setField('sf_due_at', e.target.value || null)}
          />
        </div>
      </div>

      {/* D-576 (16.12.2026, Витя Баринов): «счёт с отсрочкой 100 дней, но
          согласовать его нужно сегодня или до определённой даты». Это НЕ срок
          оплаты — отдельная дата, к которой директор должен согласовать. */}
      <div>
        <label className="input-label">Согласовать до</label>
        <input
          type="date" className="input-field"
          value={fields.approval_deadline || ''}
          onChange={(e) => setField('approval_deadline', e.target.value || null)}
        />
        <p className="text-[10.5px] c-tertiary mt-1">
          Директор увидит эту дату первой — даже если платить нужно через месяцы.
        </p>
      </div>

      {/* D-576: кнопка «Срочный счёт» на видном месте — у суммы/дат,
          чтобы инициатор мог пометить срочное одним касанием. */}
      <button
        type="button"
        onClick={() => {
          haptic.light();
          setField('is_urgent', !fields.is_urgent);
        }}
        className="w-full rounded-xl px-3 py-2.5 flex items-center justify-center gap-2 spring-tap"
        style={{
          background: fields.is_urgent
            ? 'color-mix(in srgb, var(--red) 16%, transparent)'
            : 'var(--bg-surface-alt)',
          border: `1px solid ${fields.is_urgent
            ? 'color-mix(in srgb, var(--red) 55%, transparent)'
            : 'var(--border-norse)'}`,
          color: fields.is_urgent ? 'var(--red)' : 'var(--text-secondary)',
          fontWeight: 700,
          fontSize: 13,
        }}
        aria-pressed={fields.is_urgent === true}
      >
        <span>⚡</span>
        {fields.is_urgent ? 'СРОЧНЫЙ СЧЁТ · снять пометку' : 'Пометить срочным'}
      </button>
      {fields.is_urgent && (
        <p className="text-[10.5px]" style={{ color: 'var(--red)' }}>
          Счёт встанет первым у директора и бухгалтерии с баннером «СРОЧНО».
        </p>
      )}

      {/* D-369: «Услуга оказана» есть на десктопе (procurement-batch.js:552).
          Без неё бухгалтерия не знает, когда ждать закрывающие, а поле в
          мобильном payload всегда уходило null — данные терялись молча. */}
      <div>
        <label className="input-label">Услуга оказана</label>
        <input
          type="date" className="input-field"
          value={fields.service_done_at || ''}
          onChange={(e) => setField('service_done_at', e.target.value || null)}
        />
      </div>

      <div>
        <label className="input-label">Комментарий</label>
        <textarea
          className="input-field"
          rows={2}
          value={fields.comment_text || ''}
          onChange={(e) => setField('comment_text', e.target.value)}
          placeholder="Например: оплатить до конца недели, объект закрываем"
          style={{ resize: 'vertical', minHeight: 56 }}
        />
      </div>

      <div>
        <label className="input-label">Основание СФ</label>
        <div className="flex gap-1.5">
          {[['invoice', 'По счёту'], ['service', 'По услуге']].map(([v, l]) => (
            <button
              key={v} type="button"
              onClick={() => setField('sf_basis', v)}
              className="filter-pill spring-tap flex-1"
              data-active={(fields.sf_basis || 'invoice') === v ? 'true' : undefined}
            >
              {l}
            </button>
          ))}
        </div>
      </div>

      <div>
        <label className="input-label">Тип оплаты</label>
        <div className="flex gap-1.5">
          {[['immediate', 'Сразу'], ['deferred', 'Отложенная']].map(([v, l]) => (
            <button
              key={v} type="button"
              onClick={() => setField('pay_timing', v)}
              className="filter-pill spring-tap flex-1"
              data-active={(fields.pay_timing || 'immediate') === v ? 'true' : undefined}
            >
              {l}
            </button>
          ))}
        </div>
      </div>

      {/* ═══ V544: поля, которые раньше заполняли уже в реестре ═══ */}
      <div>
        <label className="input-label">Вид оплаты</label>
        <div className="flex gap-1.5 flex-wrap">
          {PAY_KINDS.map(([v, l]) => (
            <button
              key={v} type="button"
              onClick={() => setField('payment_kind', fields.payment_kind === v ? null : v)}
              className="filter-pill spring-tap"
              data-active={fields.payment_kind === v ? 'true' : undefined}
            >
              {l}
            </button>
          ))}
        </div>
        <p className="text-[10.5px] c-tertiary mt-1.5">
          Условия оплаты видны бухгалтерии в реестре — без них она уточняет вручную.
        </p>
      </div>

      <div>
        <label className="input-label">Как придут закрывающие</label>
        <div className="flex gap-1.5">
          {RECEIVE_CHANNELS.map(([v, l]) => (
            <button
              key={v} type="button"
              onClick={() => setField('receive_channel', fields.receive_channel === v ? null : v)}
              className="filter-pill spring-tap flex-1"
              data-active={fields.receive_channel === v ? 'true' : undefined}
            >
              {l}
            </button>
          ))}
        </div>
      </div>

      <div>
        <label className="input-label">Назначение расхода</label>
        <div className="flex flex-col gap-2 mt-1">
          {[
            ['purpose_customer', 'На объект заказчика'],
            ['purpose_asgard', 'Собственность АСГАРД'],
            ['purpose_consumables', 'Расходники']
          ].map(([k, l]) => (
            <label key={k} className="flex items-center gap-2.5 text-[13px] c-primary">
              <input
                type="checkbox"
                checked={fields[k] === true}
                onChange={(e) => setField(k, e.target.checked)}
                style={{ width: 16, height: 16, accentColor: 'var(--blue)' }}
              />
              {l}
            </label>
          ))}
        </div>
        <p className="text-[10.5px] c-tertiary mt-1.5">
          «Собственность АСГАРД» и «Расходники» снимают требование объекта.
        </p>
      </div>

      <div>
        <label className="input-label">Способ оплаты</label>
        <label className="flex items-center gap-2.5 text-[13px] c-primary mt-1">
          <input
            type="checkbox"
            checked={fields.initiator_obs_wanted === true}
            onChange={(e) => setField('initiator_obs_wanted', e.target.checked)}
            style={{ width: 16, height: 16, accentColor: 'var(--blue)' }}
          />
          Оплатить через ОБС
        </label>
        <p className="text-[10.5px] c-tertiary mt-1.5">
          Директор увидит просьбу и подтвердит или снимет.
        </p>
      </div>

      <div className="flex gap-2">
        <div className="flex-1">
          <label className="input-label">E-mail контрагента</label>
          <input
            type="email" className="input-field"
            value={fields.counterparty_email || ''}
            onChange={(e) => setField('counterparty_email', e.target.value || null)}
            placeholder="для писем"
          />
        </div>
        <div className="flex-1">
          <label className="input-label">Телефон</label>
          <input
            type="text" className="input-field"
            value={fields.counterparty_phone || ''}
            onChange={(e) => setField('counterparty_phone', e.target.value || null)}
            placeholder="+7 …"
          />
        </div>
      </div>
    </div>
  );
}

/* ─── Подвкладка «Проверка» ────────────────────────────────────────────── */

function ReviewTab({ fields, complete, lines, engine, savedAt }) {
  const gaps = registryGaps(fields);
  const checks = [
    { label: 'Поставщик заполнен', ok: !!(fields.supplier_name && fields.supplier_name !== 'Распознаётся…') },
    { label: 'Сумма указана', ok: Number(fields.amount) > 0 },
    { label: 'ИНН распознан', ok: !!(fields.supplier_inn && String(fields.supplier_inn).length >= 10) },
    {
      label: 'Объект выбран (для работ)',
      ok: fields.spend_kind !== 'work' || !!fields.work_id,
      optional: fields.spend_kind !== 'work'
    },
    // V544: отдел нужен офисному расходу, комментарий — «прочему».
    {
      label: 'Отдел выбран (для офиса)',
      ok: fields.spend_kind !== 'office' || !!fields.dept_code,
      optional: fields.spend_kind !== 'office'
    },
    {
      label: 'Комментарий заполнен (для «Прочего»)',
      ok: fields.spend_kind !== 'other' || !!String(fields.comment_text || '').trim(),
      optional: fields.spend_kind !== 'other'
    },
    { label: 'Номер и дата счёта', ok: !!(fields.invoice_number && fields.invoice_date) }
  ];
  return (
    <div className="flex flex-col gap-3">
      <div className="card-hero">
        <p className="input-label">Что увидит директор</p>
        <p className="text-[22px] font-bold c-primary leading-tight">
          {fields.amount ? formatMoney(fields.amount) : '—'}
        </p>
        <p className="text-[12.5px] c-secondary mt-0.5">{fields.supplier_name || 'Контрагент не заполнен'}</p>
        <div className="flex flex-wrap gap-1.5 mt-2">
          {fields.invoice_number && <Tag>№ {fields.invoice_number}</Tag>}
          {fields.invoice_date && <Tag>{fmtDate(fields.invoice_date)}</Tag>}
          {fields.spend_kind && <Tag>{spendLabel(fields.spend_kind)}</Tag>}
          {fields.work_label && <Tag>{fields.work_label}</Tag>}
          {fields.contract_number && <Tag>{fields.contract_number}</Tag>}
        </div>
      </div>

      <div className="card-glass px-4 py-3">
        <p className="input-label mb-2">Проверка</p>
        <div className="flex flex-col gap-1.5">
          {checks.map((c) => (
            <div key={c.label} className="flex items-center gap-2">
              {c.ok
                ? <Check size={14} style={{ color: 'var(--green)', flexShrink: 0 }} />
                : <AlertTriangle size={14} style={{ color: c.optional ? 'var(--text-tertiary)' : 'var(--gold)', flexShrink: 0 }} />}
              <span className="text-[12px]" style={{ color: c.ok ? 'var(--text-secondary)' : 'var(--text-primary)' }}>
                {c.label}
              </span>
            </div>
          ))}
        </div>
      </div>

      {lines > 0 && (
        <p className="text-[11.5px] c-tertiary text-center">
          Распознано позиций: {lines}
          {engine ? ` · движок: ${engine === 'ai' ? 'ИИ' : 'регулярки'}` : ''}
        </p>
      )}
      {savedAt && (
        <p className="text-[11.5px] text-center" style={{ color: 'var(--green)' }}>
          Черновик сохранён {new Date(savedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}
        </p>
      )}
      {!complete && (
        <p className="text-[11.5px] text-center" style={{ color: 'var(--gold)' }}>
          {gaps.length
            ? `Дозаполните, иначе карточка реестра создастся неполной: ${gaps.join(', ')}.`
            : 'Заполните поставщика и сумму — иначе счёт не уйдёт директору.'}
        </p>
      )}
    </div>
  );
}

function Tag({ children }) {
  return (
    <span
      className="px-2 py-0.5 rounded-full text-[10px]"
      style={{ background: 'color-mix(in srgb, var(--gold) 12%, transparent)', color: 'var(--text-primary)' }}
    >
      {children}
    </span>
  );
}

/* ─── Хелперы ──────────────────────────────────────────────────────────── */

function moneyParse(s) {
  const t = String(s || '').replace(/[^\d,.\-]/g, '').replace(/\s/g, '').replace(',', '.');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function moneyDisplay(n) {
  const x = Number(n);
  if (!Number.isFinite(x) || x === 0) return '';
  return x.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ₽';
}

function spendLabel(k) {
  return { work: 'Работы', warehouse: 'Склад', office: 'Офис', other: 'Прочее' }[k] || k;
}

function fmtDate(d) {
  if (!d) return '';
  const s = String(d).slice(0, 10);
  const [y, m, day] = s.split('-');
  return y && m && day ? `${day}.${m}.${y}` : s;
}

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

export default InvoiceUploadSheet;
