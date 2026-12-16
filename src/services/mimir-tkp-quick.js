'use strict';

/**
 * ASGARD CRM — Мимир: быстрое ТКП (Quick TKP)
 *
 * Принимает ТЗ + историю заказчика → возвращает черновик ТКП:
 *   { chat_response_md, estimate: { subject, items[], subtotal, vat_pct, vat_sum, total_with_vat, ... } }
 *
 * Используется в POST /api/tkp-quick/sessions/:uid/calculate
 * и POST /api/tkp-quick/sessions/:uid/chat
 *
 * AP-MERGE (2026-06-19): Quick переведён на ТОТ ЖЕ промпт и пайплайн что и
 * Auto-Estimate (mimir-auto-estimate). Тот же системный prompt
 * (`buildAutoEstimatePrompt`), та же модель/провайдер (через `aiProvider.complete`),
 * та же валидация мат-расчёта (`validateAndRecomputeMath`) и тот же
 * матчинг оборудования (`resolveEquipmentFromWarehouse`). На вход в Quick
 * приходит pre_tender (а не work_id) → синтезируем минимальный `work`-объект
 * из ТЗ-текста + заказчик, документы превращаем в `ctx.documents` из OCR-вложений.
 * На выход — маппим калькуляцию (personnel/current_costs/travel/...) в
 * legacy-формат `items[]` который ждёт UI Quick.
 */

const crypto = require('crypto');
const aiProvider = require('./ai-provider');
const db = require('./db');
const mimirAutoEstimate = require('./mimir-auto-estimate');
const docGen = require('./document-generator');

// ─── Sliding-window для длинного диалога (Quick chat + Conductor) ──────────
// Юзер хочет вести переписку «очень долго» и не упираться в контекст 1M
// (1.1M токенов). Если history раздувается > MAX_HISTORY_TOKENS — обрезаем с
// начала (FIFO), оставляя последние MAX_HISTORY_TOKENS токенов. Это сохраняет
// свежий контекст (последние реплики важнее старых).
//
// Оценка: JSON.stringify(history).length / 3.5 ≈ токены (грубо, RU-текст тяжелее
// англ., но для отсечки безопасно). 500K токенов = ~1.75M chars JSON.
const MAX_HISTORY_TOKENS = parseInt(process.env.MIMIR_HISTORY_MAX_TOKENS || '500000', 10);

/**
 * Грубая оценка числа токенов в массиве сообщений диалога.
 * Используем JSON.stringify(history).length / 3.5 как нижнюю-консервативную оценку
 * (на RU тексте этот коэффициент чуть переоценивает токены — что и нужно для отсечки).
 */
function _estimateHistoryTokens(history) {
  if (!Array.isArray(history) || !history.length) return 0;
  try {
    return Math.ceil(JSON.stringify(history).length / 3.5);
  } catch (_) {
    return 0;
  }
}

/**
 * Sliding-window: если history превышает MAX_HISTORY_TOKENS — обрезаем
 * самые ранние сообщения (FIFO), оставляя последние MAX_HISTORY_TOKENS.
 * Возвращает новый массив (не мутирует входной).
 * Логирует сколько сообщений и токенов было отсечено (для аналитики).
 */
function _applySlidingWindow(history, label = 'tkp_quick') {
  if (!Array.isArray(history) || !history.length) return history || [];
  const totalTokens = _estimateHistoryTokens(history);
  if (totalTokens <= MAX_HISTORY_TOKENS) return history;

  // Откусываем с начала, пока не упрёмся в лимит. Идём с конца — берём последние
  // N сообщений, считая cumulative-tokens.
  const kept = [];
  let cum = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    let msgTokens;
    try {
      msgTokens = Math.ceil(JSON.stringify(history[i]).length / 3.5);
    } catch (_) {
      msgTokens = 0;
    }
    if (cum + msgTokens > MAX_HISTORY_TOKENS) break;
    cum += msgTokens;
    kept.unshift(history[i]);
  }

  const dropped = history.length - kept.length;
  const droppedTokens = totalTokens - cum;
  console.warn(
    `[${label}] sliding-window: total=${totalTokens} tokens (${history.length} msgs) > limit=${MAX_HISTORY_TOKENS}; ` +
    `kept last ${kept.length} msgs (~${cum} tokens), dropped ${dropped} msgs (~${droppedTokens} tokens)`
  );
  return kept;
}

/**
 * Загрузить настройки НДС из БД.
 * Совместимо со старым _loadSettings — используется в `src/routes/tkp_quick.js`.
 */
async function _loadSettings(db_) {
  const settings = { vat_pct: 20 };
  const dbi = db_ || db;
  if (!dbi) return settings;
  try {
    const r = await dbi.query("SELECT value_json FROM settings WHERE key = 'vat_default_pct'");
    if (r.rows[0]) settings.vat_pct = parseFloat(r.rows[0].value_json) || 20;
  } catch (_) {}
  return settings;
}

/**
 * Синтетический work-объект для Quick (нет реального work_id / pre_tender_id).
 * buildAutoEstimatePrompt() читает work.id / work.work_title / work.customer_name /
 * work.object_name / work.city / work.address / work.start_plan / work.end_plan
 * / work.contract_value / work.crew_size. Quick не знает большую часть этого —
 * оставляем null, prompt сам подставит '—' / 'не задан'.
 */
function _synthesizeWork({ session_uid, tz_text, customer_name }) {
  const titleSrc = String(tz_text || '').replace(/\s+/g, ' ').trim();
  const title = titleSrc ? (titleSrc.slice(0, 160) + (titleSrc.length > 160 ? '…' : '')) : 'Быстрый просчёт ТКП';
  return {
    id: 'quick-' + String(session_uid || crypto.randomBytes(4).toString('hex')).slice(0, 12),
    work_title: title,
    customer_name: customer_name || null,
    object_name: null,
    city: null,
    address: null,
    object_address: null,
    start_plan: null,
    end_plan: null,
    start_in_work_date: null,
    end_fact: null,
    contract_value: null,
    crew_size: null,
    tender_id: null
  };
}

/**
 * Превратить OCR-вложения в массив ctx.documents в формате который ждёт
 * buildAutoEstimatePrompt (см. documentsToPrompt — нужны original_name, size_kb,
 * content, content_chars).
 *
 * @param {string|Array} attachments — либо склеенный attachments_text, либо массив {filename, ocr_text}.
 */
function _attachmentsToDocs(attachments) {
  if (!attachments) return [];
  // Если передали массив — обработаем штатно
  if (Array.isArray(attachments)) {
    return attachments
      .filter(a => a && (a.ocr_text || a.content))
      .map(a => {
        const content = a.ocr_text || a.content || '';
        return {
          id: a.id || null,
          original_name: a.filename || a.original_name || 'attachment',
          mime_type: a.mime_type || null,
          size_kb: Math.max(1, Math.round((a.size || content.length) / 1024)),
          content,
          content_chars: content.length
        };
      });
  }
  // Если строка — разбираем формат "[filename]\nOCR\n\n---\n\n[filename2]\n..."
  const text = String(attachments || '').trim();
  if (!text) return [];
  const blocks = text.split(/\n\n---\n\n/);
  return blocks.map((blk, i) => {
    const m = blk.match(/^\[([^\]]+)\]\n([\s\S]*)$/);
    const filename = m ? m[1] : `attachment_${i + 1}`;
    const content = m ? m[2] : blk;
    return {
      id: null,
      original_name: filename,
      mime_type: null,
      size_kb: Math.max(1, Math.round(content.length / 1024)),
      content,
      content_chars: content.length
    };
  });
}

/**
 * Подгружает «настройки расчёта» из БД через тот же helper что Auto-Estimate
 * (НДС, ФОТ-налог, накладные, расходники, непредвиденные). Если в Quick
 * прислали свой settings.vat_pct — он перебивает значение из БД.
 */
async function _mergeCalcSettings(baseSettings) {
  let s = { ...mimirAutoEstimate.DEFAULT_SETTINGS };
  try {
    s = await mimirAutoEstimate.getCalcSettings(db);
  } catch (_) { /* fallback */ }
  if (baseSettings && typeof baseSettings === 'object') {
    if (baseSettings.vat_pct != null) s.vat_pct = Number(baseSettings.vat_pct) || s.vat_pct;
  }
  return s;
}

/**
 * Собрать ctx в формате Auto-Estimate.
 * Если передан tender_id — подгружаем тендер (иначе ложный флаг «без тендера»).
 */
async function _buildQuickCtx(opts, onProgress) {
  const {
    tz_text, customer_name, attachments_text, attachments,
    session_uid, settings: rawSettings, tender_id,
    purpose, phase, analysisOnly
  } = opts;

  const safe = (step, msg) => {
    try { onProgress && onProgress({ type: 'progress', step, message: msg }); } catch (_) {}
  };

  const work = _synthesizeWork({ session_uid, tz_text, customer_name });
  const documents = _attachmentsToDocs(attachments || attachments_text);
  const workType = mimirAutoEstimate.inferWorkType(
    String(tz_text || '') + ' ' + (documents.map(d => d.original_name).join(' '))
  );

  safe('quick_ctx_start', '📦 Подгружаю склад, рабочих, тарифы…');

  let tender = null;
  if (tender_id) {
    try {
      const { rows } = await db.query(
        `SELECT id, tender_title, customer_name, tender_region, estimated_sum,
                status AS tender_status, group_tag, docs_deadline AS deadline,
                tender_comment_to, comment_to, tender_description,
                work_start_plan, work_end_plan
         FROM tenders WHERE id = $1`,
        [Number(tender_id)]
      );
      tender = rows[0] || null;
      if (tender) {
        work.customer_name = work.customer_name || tender.customer_name;
        work.tender_id = tender.id;
      }
    } catch (e) {
      console.warn('[mimir-tkp-quick] load tender:', e.message);
    }
  }

  const [warehouse, workers, tariffs, settingsFromDb, workNormsCatalog] = await Promise.all([
    mimirAutoEstimate.getWarehouseStock(db, onProgress).catch(() => []),
    mimirAutoEstimate.getAvailableWorkers(db, null, null, onProgress).catch(() => ({
      itr_available: [], field_available: [], itr_busy_count: 0, field_busy_count: 0,
      buckets: { total: 0, universals: 0, welders: 0, foremen: 0, insulators: 0,
                 tinsmiths: 0, assemblers: 0, masters: 0, drivers: 0, chemists: 0, other: 0 }
    })),
    mimirAutoEstimate.getTariffGrid(db, onProgress).catch(() => ({ rows: [], grouped: {} })),
    _mergeCalcSettings(rawSettings),
    (async () => {
      try {
        const workNorms = require('./work-norms');
        const cat = await workNorms.loadCatalog(db);
        return workNorms.toPromptMarkdown(cat, workType);
      } catch (_) {
        return '(справочник норм CRM ещё не развёрнут — V309)';
      }
    })()
  ]);

  const fieldEmpIds = (workers.field_available || []).map(e => e.id).filter(x => x);
  const permits = await mimirAutoEstimate.getEmployeePermitsSummary(db, fieldEmpIds, onProgress)
    .catch(() => ({ by_type: {}, by_employee: {}, total_active: 0, employees_with_permits: 0, expiring_soon: [] }));

  let norm_preview = null;
  let norm_preview_meta = null;
  let norm_inputs_used = null;
  try {
    const workNorms = require('./work-norms');
    const normBundle = await workNorms.tryNormPreviewForEstimate(db, {
      work,
      tender,
      documents,
      workType,
      norm_inputs: opts.norm_inputs
    });
    norm_preview = normBundle.preview;
    norm_preview_meta = normBundle.meta;
    norm_inputs_used = normBundle.inputs;
  } catch (e) {
    norm_preview_meta = { error: e.message };
  }

  // Superbrain A3/M1: история заказчика/победителей в анализ и просчёт Quick
  let history_block = '';
  let customer_history = [];
  try {
    if (tender && tender.id) {
      const { buildHistoryBlock } = require('./tender-history-brain');
      history_block = await buildHistoryBlock(db, tender) || '';
      if (history_block) customer_history = [{ source: 'tender-history-brain', text: history_block }];
    } else if (work && (work.customer_inn || work.customer_name)) {
      const { buildHistoryBlock } = require('./tender-history-brain');
      history_block = await buildHistoryBlock(db, {
        id: null,
        customer_inn: work.customer_inn || null,
        customer_name: work.customer_name || null,
        tender_title: work.work_title || work.title || null
      }) || '';
      if (history_block) customer_history = [{ source: 'tender-history-brain', text: history_block }];
    }
  } catch (e) {
    history_block = '⚠️ мало истории, вывод вероятностный (ошибка сборки: ' + e.message + ')';
  }
  if (!String(history_block || '').trim()) {
    history_block = '⚠️ мало истории, вывод вероятностный';
  }

  return {
    work,
    tender,
    documents,
    linkedEstimate: null,
    workType,
    analogs: [],
    customer_history,
    history_block,
    warehouse,
    workers,
    permits,
    tariffs,
    settings: settingsFromDb,
    work_norms_catalog: workNormsCatalog,
    norm_preview,
    norm_preview_meta,
    norm_inputs_used,
    purpose: purpose || null,
    phase: phase || null,
    analysisOnly: !!analysisOnly
  };
}

/**
 * Сборка extraUserMessage. У Auto-Estimate ctx сам содержит весь объект работы
 * (название, заказчик, документы — всё уже в системном промпте). У Quick много
 * этого нет — поэтому докидываем в user-сообщение полный текст ТЗ +
 * формат "истории клиента" (как было в старом TKP_QUICK).
 */
function _buildQuickUserMessage(opts) {
  const { tz_text, customer_name, customer_inn, customer_data, attachments_text, tender_id } = opts;

  // ── Разделяем «ТЗ из письма» и «описание от РП» ─────────────────────────
  // РП может дописать своё описание в мастере Quick (поле «Дополнительное
  // описание работы») — эндпоинт /text дописывает его в tz_text с маркером.
  // Раньше этот текст лежал в хвосте ТЗ, после сотен тысяч символов OCR, и
  // модель фактически его не учитывала. По требованию РП (10.11.2026) его
  // описание и его файлы идут ПЕРВЫМИ и с явным приоритетом.
  const MANUAL_MARK = '— Дополнение от РП —';
  let requestTz = String(tz_text || '').trim();
  let manualDesc = '';
  const mi = requestTz.indexOf(MANUAL_MARK);
  if (mi >= 0) {
    manualDesc = requestTz.slice(mi + MANUAL_MARK.length).trim();
    requestTz = requestTz.slice(0, mi).trim();
  }

  const parts = [];

  // 1. Описание от РП — самое первое и с приоритетом.
  if (manualDesc) {
    parts.push('═══ ОПИСАНИЕ РАБОТЫ ОТ РП (ПРИОРИТЕТ №1) ═══');
    parts.push('Это описание составил инженер, который ведёт тендер. Оно уточняет и '
      + 'дополняет документы. Если оно расходится с ТЗ/ВОР — следуй ему, а расхождение '
      + 'отметь в risks. Объёмы и состав работ бери отсюда в первую очередь.');
    parts.push(String(manualDesc).slice(0, 100000));
    parts.push('');
  }

  if (tender_id) {
    parts.push(`Это запрос быстрого ТКП (Quick) по тендеру #${tender_id}. Используй данные тендера и вложения; не считай «работу без тендера».`);
  } else {
    parts.push('Это запрос быстрого ТКП (Quick). Реальной работы и тендера ещё нет, рассчитай по ТЗ из письма клиента.');
  }
  parts.push('');

  if (customer_name || customer_inn) {
    parts.push(`Заказчик: ${customer_name || ''}${customer_inn ? ' (ИНН ' + customer_inn + ')' : ''}`);
  }

  if (customer_data) {
    const t = customer_data.tenders || {};
    const k = customer_data.tkp || {};
    const f = customer_data.finance || {};
    const tl = customer_data.traffic_light || {};
    const fmt = n => Number(n || 0).toLocaleString('ru-RU');
    parts.push('');
    parts.push('═══ ИСТОРИЯ КОНТРАГЕНТА ═══');
    parts.push(`Статус: ${tl.label || '—'} (${tl.color || 'gray'}) — ${tl.reason || ''}`);
    parts.push(`Тендеры: всего ${t.total || 0}, выиграно ${t.won || 0} (${t.conversion_pct != null ? t.conversion_pct + '%' : '—'}), в работе ${t.in_work || 0}`);
    parts.push(`Сумма выигранных: ${fmt(t.won_sum)} ₽ | В работе: ${fmt(t.in_work_sum)} ₽`);
    parts.push(`ТКП: всего ${k.total || 0}, принято ${k.accepted || 0}, отказ ${k.rejected || 0}, ожидает ${k.awaiting || 0}`);
    parts.push(`Финансы: оплачено актов ${fmt(f.acts_paid_sum)} ₽, неоплачено ${fmt(f.acts_unpaid_sum)} ₽, просроченных счетов ${f.overdue_invoices_cnt || 0}`);
  }

  if (attachments_text && String(attachments_text).trim()) {
    parts.push('');
    parts.push('═══ OCR ВЛОЖЕНИЙ (ТЗ, спецификации) ═══');
    const maxAttach = Math.max(
      80000,
      parseInt(process.env.MIMIR_QUICK_ATTACH_CHARS || '400000', 10) || 400000
    );
    parts.push(String(attachments_text).slice(0, maxAttach));
  }

  parts.push('');
  parts.push('═══ ТЕХНИЧЕСКОЕ ЗАДАНИЕ (из тела письма) ═══');
  // requestTz уже очищено от блока описания РП — иначе текст инженера
  // попадал бы в промпт дважды (как приоритет и как «ТЗ из письма»),
  // и модель путалась, что считать документом заказчика.
  parts.push(requestTz || '(текст ТЗ не передан — опирайся только на вложения)');

  parts.push('');
  parts.push('Сформируй просчёт по правилам из системного промпта. Верни СТРОГО JSON.');

  return parts.join('\n');
}

/**
 * Из recomputed.calculation (формат Auto-Estimate) собрать legacy `items[]`
 * который ждёт фронт Quick: { name, unit, qty, price, total }.
 *
 * Раскладываем personnel/current_costs/travel/transport/chemistry в плоский
 * список. Себестоимость = sum(items.qty*items.price) = totals.subtotal без
 * непредвиденных. Чтобы UI _calcTotals считал то же что серверный
 * totalCost — добавляем виртуальные строки «ФОТ-налог», «Накладные»,
 * «Расходные», «Непредвиденные» (qty=1, price=сумма).
 */
function _flattenCalcToItems(recomputed) {
  const items = [];
  const calc = (recomputed && recomputed.calculation) || {};
  const totals = (recomputed && recomputed.totals) || {};

  const pushPersonnel = (rows) => {
    (rows || []).forEach(r => {
      const name = r.role || r.item || r.description || 'Персонал';
      const count = Number(r.count) || 0;
      const days = Number(r.days) || 0;
      const rate = Number(r.rate_per_day) || 0;
      const qty = count * days || count || 1;
      const price = qty > 0 ? (Number(r.total) || rate * count * days) / qty : 0;
      items.push({
        name: `${name}${days ? ` (${days} см.)` : ''}`,
        unit: 'чел·смен',
        qty: qty,
        price: Math.round(price),
        total: Math.round(Number(r.total) || 0)
      });
    });
  };

  const pushFlat = (rows, defaultUnit) => {
    (rows || []).forEach(r => {
      const name = r.description || r.name || r.item || 'Позиция';
      const nameL = String(name).trim().toLowerCase();
      if (!nameL || nameL === '<нет>' || nameL === 'нет' || nameL === '-') return;
      const qty = Number(r.count) || Number(r.qty) || Number(r.volume_liters) || 1;
      const price = Number(r.price) || Number(r.unit_price) || Number(r.price_per_liter) || 0;
      const total = Number(r.total) || Number(r.amount) || qty * price;
      if (!(total > 0) && !(price > 0)) return;
      items.push({
        name,
        unit: r.unit || defaultUnit || 'шт',
        qty: qty,
        price: Math.round(price || (qty > 0 ? total / qty : 0)),
        total: Math.round(total)
      });
    });
  };

  pushPersonnel(calc.personnel);
  pushFlat(calc.current_costs, 'компл');
  pushFlat(calc.travel, 'чел');
  pushFlat(calc.transport, 'рейс');
  pushFlat(calc.chemistry, 'л');

  // Внутренние статьи (ФОТ-налог, накладные, расходные, непредвиденные) раньше
  // добавлялись прямо в items — и попадали в ТКП заказчику. Это наша
  // себестоимость (D-304). Оставляем их только в служебном расчёте:
  //   __internal_items  — полный состав с себестоимостью (для аналитики/маржи)
  //   items             — только работы/материалы (без налогов и накладных)
  const internalItems = [];
  if (totals.fot_tax > 0) {
    internalItems.push({ name: `ФОТ-налог (${recomputed.settings?.fot_tax_pct || 55}%)`, unit: 'усл.', qty: 1, price: Math.round(totals.fot_tax), total: Math.round(totals.fot_tax) });
  }
  if (totals.overhead > 0) {
    internalItems.push({ name: `Накладные (${recomputed.settings?.overhead_pct || 15}%)`, unit: 'усл.', qty: 1, price: Math.round(totals.overhead), total: Math.round(totals.overhead) });
  }
  if (totals.consumables > 0) {
    internalItems.push({ name: `Расходные (${recomputed.settings?.consumables_pct || 3}%)`, unit: 'усл.', qty: 1, price: Math.round(totals.consumables), total: Math.round(totals.consumables) });
  }
  if (totals.contingency_amount > 0) {
    internalItems.push({ name: `Непредвиденные (${totals.contingency_pct || 12}%)`, unit: 'усл.', qty: 1, price: Math.round(totals.contingency_amount), total: Math.round(totals.contingency_amount) });
  }

  items.__internal = internalItems;
  return items;
}

/**
 * D-304: позиции ТКП ДЛЯ ЗАКАЗЧИКА — с наценкой, без внутренних статей.
 *
 * Раньше в ТКП уходил `draft.items` как есть: ФОТ-налог 55%, накладные,
 * пайковые, билеты, «Подготовка на складе». Заказчик видел нашу себестоимость,
 * а сумма строк не совпадала с итогом (итог = себестоимость × наценка).
 *
 * Теперь:
 *   1. Видимые позиции (люди, оборудование, химия) — с наценкой.
 *   2. Все внутренние статьи (ФОТ-налог, накладные, логистика, проживание,
 *      пайковые) сворачиваются в ОДНУ нейтральную строку
 *      «Материально-техническое обеспечение» без расшифровки.
 *   3. Сумма строк ВСЕГДА равна цене КП без НДС — иначе таблица не сходится
 *      с итогом, и это выглядит как ошибка.
 *
 * @param {object} draft  estimate_draft из сессии
 * @returns {Array} позиции для tkp.items.items
 */
function buildClientItems(draft) {
  const items = Array.isArray(draft && draft.items) ? draft.items : [];
  const totals = (draft && draft.totals) || {};

  // Цена КП без НДС — эталон, к которому обязана сойтись таблица.
  const targetNoVat = Number(totals.price_no_vat) || 0;

  // Наценка нужна только если price_no_vat неизвестен (старые черновики).
  const markup =
    Number(draft && draft.totals && draft.totals.markup_multiplier) ||
    Number(draft && draft.params && draft.params.markup) ||
    2.2;

  // Служебные строки, которые нельзя показывать клиенту построчно.
  // Помимо налогов и накладных сюда входят и РОЛИ ПЕРСОНАЛА: «ИТР (РП) 15 000 ₽
  // за смену», «Мастер 12 000», «Рабочий 9 750» — это наша себестоимость труда,
  // а не работы для заказчика.
  //
  // ВАЖНО: здесь НЕЛЬЗЯ использовать \b. В JavaScript \b строится на \w, то есть
  // [A-Za-z0-9_], поэтому границы вокруг кириллических слов не срабатывают:
  // /\bИТР\b/ не находит «ИТР», и роли утекали в ТКП (верификатор 10.11.2026).
  // Вместо \b — явные границы через (^|[^а-яё]) и ($|[^а-яё]).
  const RU_WORD = (word) => `(^|[^а-яёa-z])${word}($|[^а-яёa-z])`;
  const INTERNAL_RE = new RegExp(
    '(' + [
      'ФОТ[-\\s]?налог',
      'накладн',
      'непредвиден',
      'расходн(ые|ых)\\s*[\\(%]',
      'пайков',
      'проживан',
      'билет',
      'такси',
      'подготовка на складе',
      'дни дороги',
      'доставка оборудования',
      'командировоч',
      'суточн',
      'амортизац',
      'Оборудование к закупке',
      'Аренда техники',
      'Материально-техническое обеспечение',
      'Специалист\\s+ОТ',
      'Наблюдающ'
    ].join('|')
    + '|' + [
      RU_WORD('ИТР'),
      RU_WORD('Мастер'),
      RU_WORD('Рабочий'),
      RU_WORD('Слесарь'),
      RU_WORD('Монтажник'),
      RU_WORD('Сварщик'),
      RU_WORD('Изолировщик'),
      RU_WORD('Химик'),
      RU_WORD('ПТО'),
      RU_WORD('СИЗ'),
      RU_WORD('Водитель'),
      RU_WORD('Машинист'),
      RU_WORD('Стропальщик')
    ].join('|')
    + ')',
    'i'
  );

  // ── Фильтр по СМЫСЛУ строки, а не по названию ────────────────────────────
  // Ручной список названий неполон по определению: добавят новую роль в
  // CREW_ROLES — она снова утечёт («Водитель» 192 500 ₽ уходил отдельной
  // строкой заказчику, верификатор 10.11.2026). Поэтому решаем по данным:
  //   • секция A — персонал (это наша себестоимость труда);
  //   • crewRole/role_code — признак роли бригады.
  // Название оставляем вторым фильтром для старых черновиков без секций.
  const ROLE_CODES = new Set([
    'itr', 'master', 'worker', 'safety', 'observer', 'chemist', 'pto',
    'welder', 'insulator', 'assembler', 'driver'
  ]);
  const isInternalRow = (i) => {
    if (!i) return false;
    const sec = String(i.section || '').toUpperCase();
    if (sec === 'A') return true;
    // ── Материалы и техника — НЕ работы (дефект 15.11.2026, ТКП 3096) ────
    // МТР из просчёта (АВД, шланги, молотки, ветошь, автокран) попадали в
    // таблицу «Состав работ и стоимость» рядом с очисткой ПГХ и печатались
    // с ценой 0,00 ₽: 28 строк вида «Молоток слесарный 600 г — 0,00».
    // Заказчик видел инструмент вместо работ, а итог казался несходящимся.
    //
    // МТР показываются отдельным блоком (см. `tech.mtr` в PDF) БЕЗ цен —
    // это наше обеспечение, а не предмет продажи.
    if (sec === 'MTR' || sec === 'M' || sec === 'MAT') return true;
    if (i.is_equipment === true || i.is_material === true) return true;
    const src = String(i.source || '').toLowerCase();
    if (src === 'purchase' || src === 'rent' || src === 'warehouse') return true;
    if (String(i.basis || '').toLowerCase() === 'method') return true;
    const role = String(i.crewRole || i.role_code || i.role || '').toLowerCase();
    if (role && (ROLE_CODES.has(role) || /чел[·\-\s]?смен/.test(String(i.unit || '')))) return true;
    return INTERNAL_RE.test(String(i.name || ''));
  };

  const visible = items.filter((i) => i && i.name && !isInternalRow(i));
  const hiddenCost = items
    .filter((i) => i && i.name && isInternalRow(i))
    .reduce((s, i) => s + (Number(i.total) || 0), 0);

  // 1. Видимые позиции с наценкой.
  const result = visible.map((i) => {
    const qty = Number(i.qty) || 0;
    const unitCost = Number(i.price) || 0;
    const clientPrice = Math.round(unitCost * markup);
    return {
      id: i.id,
      code: i.code || '',
      name: i.name,
      unit: i.unit || '',
      qty,
      price: clientPrice,
      total: Math.round(clientPrice * qty),
      section: i.section || '',
    };
  });

  // Если цены КП нет — возвращаем как есть (наценка по умолчанию).
  if (!(targetNoVat > 0)) return result;

  // 2. Подгоняем сумму строк ровно под цену КП.
  const visibleSum = result.reduce((s, i) => s + (Number(i.total) || 0), 0);
  const rest = Math.round(targetNoVat - visibleSum);

  if (Math.abs(rest) >= 1) {
    // Остаток = внутренние статьи + разница наценки материалов.
    // Показываем ОДНОЙ нейтральной строкой (без расшифровки затрат).
    const already = result.find((i) => i.name === 'Материально-техническое обеспечение');
    if (already) {
      already.total = Math.round(already.total + rest);
      already.price = already.total;
    } else {
      result.push({
        id: 'mto',
        code: '',
        name: 'Материально-техническое обеспечение',
        unit: 'компл.',
        qty: 1,
        price: rest,
        total: rest,
        section: '',
      });
    }
  }

  // Служебная ссылка для диагностики (в PDF не выводится).
  void hiddenCost;
  return result;
}

/**
 * Собрать chat_response_md из AI-структуры (analysis + comment + totals).
 */
function _buildChatMd(ai, recomputed) {
  const lines = [];
  const est = (ai && ai.estimate) || {};
  const totals = (recomputed && recomputed.totals) || {};
  const analysis = (ai && ai.analysis) || {};

  const fmt = n => Math.round(Number(n) || 0).toLocaleString('ru-RU');

  lines.push(`### ${est.title || 'Просчёт ТКП'}`);
  if (est.comment) lines.push('\n' + est.comment);

  lines.push('');
  lines.push('**Параметры расчёта:**');
  if (est.crew_count) lines.push(`- Бригада: ${est.crew_count} чел`);
  if (est.work_days) lines.push(`- Рабочих смен: ${est.work_days} (+ дорога ${est.road_days || 0} дн×2)`);
  if (est.object_city) lines.push(`- Город объекта: ${est.object_city}${est.object_distance_km ? ` (~${est.object_distance_km} км)` : ''}`);
  if (est.markup_multiplier) lines.push(`- Наценка: ×${est.markup_multiplier}`);

  lines.push('');
  lines.push('**Финансы:**');
  lines.push(`- Себестоимость: ${fmt(totals.total_cost)} ₽`);
  lines.push(`- Цена без НДС (маржа ${totals.margin_pct || 0}%): ${fmt(totals.total_with_margin)} ₽`);
  lines.push(`- С НДС ${totals.vat_pct || 20}%: ${fmt(totals.total_with_vat)} ₽`);

  if (analysis.markup_reasoning) {
    lines.push('');
    lines.push(`**Обоснование наценки:** ${analysis.markup_reasoning}`);
  }

  if (Array.isArray(analysis.warnings) && analysis.warnings.length) {
    lines.push('');
    lines.push('**Предупреждения:**');
    analysis.warnings.slice(0, 6).forEach(w => {
      const icon = w.level === 'critical' ? '🔴' : (w.level === 'warning' ? '🟡' : 'ℹ️');
      lines.push(`- ${icon} ${w.title ? '**' + w.title + '**: ' : ''}${w.text || ''}`);
    });
  }

  const notes = ai && ai.mimir_notes;
  if (notes && Array.isArray(notes.client_questions) && notes.client_questions.length) {
    lines.push('');
    lines.push('**Вопросы клиенту:**');
    notes.client_questions.slice(0, 5).forEach(q => lines.push(`- ${q}`));
  }

  return lines.join('\n');
}

function _buildAnalysisChatMd(ai) {
  const rep = mimirAutoEstimate.normalizeAnalysisReport(ai);
  const decLabel = {
    go: 'Рекомендация: подаём',
    no_go: 'Рекомендация: не подаём',
    need_info: 'Рекомендация: нужны данные'
  }[rep.decision_recommend] || rep.decision_recommend;
  const lines = [
    '### Анализ тендера (без сметы)',
    '',
    '**' + decLabel + '**',
    ''
  ];
  if (rep.summary) lines.push(rep.summary, '');
  if (rep.volume_summary) lines.push('**Объём:** ' + rep.volume_summary, '');
  // 01.12.2026: разбор отвечает на инженерные вопросы. Показываем те блоки,
  // которые модель реально заполнила; пустые не печатаем — иначе в чате
  // появляются заголовки без фактов.
  const blocks = [
    ['Где', rep.place],
    ['Когда', rep.timeline],
    ['Технология', rep.technology],
    ['Оборудование', rep.equipment],
    ['Квалификация и допуски', rep.qualification],
    ['Базисные сметы (НЕ цена КП)', rep.basis_estimates],
    ['Коммерческие условия', rep.commercial_terms],
    ['Документы', rep.documents_read],
    ['Чего нет в документах', rep.data_gaps],
  ];
  for (const [title, val] of blocks) {
    if (val) lines.push('**' + title + ':** ' + val, '');
  }
  if (rep.risks) lines.push('**Риски:** ' + rep.risks, '');
  if (rep.history_block) lines.push('**История заказчика:** ' + rep.history_block, '');
  if (rep.norm_hint && rep.norm_hint.days != null) {
    lines.push('**Ориентир по срокам (нормы):** ~' + rep.norm_hint.days + ' дн.', '');
  }
  if (rep.questions_for_customer && rep.questions_for_customer.length) {
    lines.push('**Вопросы заказчику:**');
    rep.questions_for_customer.slice(0, 8).forEach((q) => lines.push('- ' + q));
  }
  lines.push('', '_Смета и цена — на следующем шаге «Просчёт»._');
  return lines.join('\n');
}

function _composeAnalysisEstimate(ai, aiCallMeta) {
  const rep = mimirAutoEstimate.normalizeAnalysisReport(ai);
  return {
    ...rep,
    ai_meta: {
      analysis_only: true,
      raw: ai,
      model: aiCallMeta && aiCallMeta.model,
      provider: aiCallMeta && aiCallMeta.provider
    }
  };
}

/**
 * Собрать estimate для UI Quick: asgard_v1 + legacy items.
 */
function _composeLegacyEstimate(ai, recomputed) {
  const asgardSmeta = require('./asgard-smeta');
  const composed = asgardSmeta.composeFromRecomputed(ai, recomputed);
  const est = (ai && ai.estimate) || {};

  return {
    ...composed,
    subject: composed.meta?.title || est.title || 'Просчёт ТКП',
    work_description: est.comment || '',
    deadline: composed.meta?.work_schedule
      || ((est.work_days && est.road_days != null)
        ? `${est.work_days} рабочих смен + ${est.road_days * 2} дн дороги`
        : 'По согласованию'),
    payment_terms: est.payment_terms || 'Аванс 50%, остаток по подписании акта',
    notes: '',
    validity_days: 30,
    ai_meta: {
      estimate: est,
      calculation: recomputed && recomputed.calculation,
      totals: recomputed && recomputed.totals,
      settings: recomputed && recomputed.settings,
      equipment_status: ai && ai.equipment_status,
      permits_status: ai && ai.permits_status,
      route_plan: ai && ai.route_plan,
      mimir_notes: ai && ai.mimir_notes,
      analysis: ai && ai.analysis,
      norm_trace: (ai && ai.norm_trace) || null,
      norm_preview_meta: (ai && ai._meta && ai._meta.norm_preview_note)
        ? { note: ai._meta.norm_preview_note }
        : null
    }
  };
}

/**
 * Сгенерировать 3 артефакта (смета.xlsx + отчёт.docx + опц. письмо.docx) и
 * сохранить их в pre_tender_requests.manual_documents / tenders.manual_documents.
 *
 * @param {object} ctx
 *   .recomputed     — результат validateAndRecomputeMath (calculation/totals/settings).
 *   .ai             — оригинальный AI-объект (analysis/estimate).
 *   .pre_tender_id  — id записи pre_tender_requests (опц).
 *   .tender_id      — id записи tenders (опц, если pre_tender_id не задан).
 *   .customer_name, .customer_inn
 * @returns {Promise<Array<{kind,filename,file_path}>>}
 */
async function _generateAndSaveQuickDocs({ recomputed, ai, pre_tender_id, tender_id, customer_name, customer_inn, author_id, work_type }) {
  if (!pre_tender_id && !tender_id) {
    console.warn('[mimir-tkp-quick] _generateAndSaveQuickDocs: ни pre_tender_id, ни tender_id не переданы — пропускаю генерацию документов');
    return [];
  }

  // 1. Соберём project + customer из БД (если есть pre_tender).
  let project = {
    subject: (ai && ai.estimate && ai.estimate.title) || 'Просчёт ТКП',
    object: null,
    deadline: null
  };
  let customer = {
    name: customer_name || null,
    inn: customer_inn || null,
    address: null,
    contact_person: null
  };

  // 1a. PM-автор (для блока «Контакты для уточнений» в смете + подпись отчёта).
  let pmUser = null;
  try {
    if (author_id) {
      const u = await db.query(
        `SELECT id, name, phone, email, role FROM users WHERE id = $1`,
        [author_id]
      );
      pmUser = u.rows[0] || null;
    } else if (pre_tender_id) {
      // fallback: РП заявки (assigned_to) или, если не назначен, создатель (created_by).
      // Колонки pt.author_id НЕТ — это бага из старого кода; реальные — assigned_to + created_by.
      const u = await db.query(
        `SELECT u.id, u.name, u.phone, u.email, u.role
           FROM pre_tender_requests pt
           JOIN users u ON u.id = COALESCE(pt.assigned_to, pt.created_by)
          WHERE pt.id = $1`,
        [pre_tender_id]
      );
      pmUser = u.rows[0] || null;
    } else if (tender_id) {
      // fallback: автор tender (если просчёт без pre_tender)
      const u = await db.query(
        `SELECT u.id, u.name, u.phone, u.email, u.role
           FROM tenders t
           JOIN users u ON u.id = COALESCE(t.assigned_to, t.created_by)
          WHERE t.id = $1`,
        [tender_id]
      );
      pmUser = u.rows[0] || null;
    }
  } catch (e) {
    console.warn('[mimir-tkp-quick] не удалось подгрузить pmUser:', e.message);
  }

  try {
    if (pre_tender_id) {
      const r = await db.query(
        `SELECT customer_name, customer_inn, contact_person, work_description, work_location, work_deadline
           FROM pre_tender_requests WHERE id = $1`,
        [pre_tender_id]
      );
      if (r.rows[0]) {
        const pt = r.rows[0];
        customer.name = customer.name || pt.customer_name;
        customer.inn = customer.inn || pt.customer_inn;
        customer.address = pt.work_location || null;
        customer.contact_person = pt.contact_person || null;
        project.subject = pt.work_description || project.subject;
        project.object = pt.work_location || null;
        project.deadline = pt.work_deadline ? new Date(pt.work_deadline).toLocaleDateString('ru-RU') : null;
      }
    } else if (tender_id) {
      const r = await db.query(
        `SELECT customer_name, customer_inn, tender_contact, tender_title
           FROM tenders WHERE id = $1`,
        [tender_id]
      );
      if (r.rows[0]) {
        const t = r.rows[0];
        customer.name = customer.name || t.customer_name;
        customer.inn = customer.inn || t.customer_inn;
        customer.contact_person = t.tender_contact || null;
        project.subject = t.tender_title || project.subject;
      }
    }
  } catch (e) {
    console.warn('[mimir-tkp-quick] _generateAndSaveQuickDocs: не удалось подгрузить данные сущности:', e.message);
  }

  // 2. Параллельно генерируем артефакты.
  const generatedAt = new Date();
  const stamp = `${generatedAt.getFullYear()}${String(generatedAt.getMonth() + 1).padStart(2, '0')}${String(generatedAt.getDate()).padStart(2, '0')}_${String(generatedAt.getHours()).padStart(2, '0')}${String(generatedAt.getMinutes()).padStart(2, '0')}`;

  // 1b. Категория работ + assumptions/warnings для opts.
  //     site_category — если AI его явно вернул (recomputed.estimate.site_category);
  //     иначе inferWorkType по ТЗ-тексту/work_type, иначе 'ground' (нейтральный дефолт).
  const aiSiteCat = recomputed?.estimate?.site_category;
  const aiAnalysis = (recomputed && recomputed.analysis)
    || (ai && ai.analysis)
    || {};
  const workCategory = aiSiteCat || work_type || 'ground';
  const assumptions = Array.isArray(aiAnalysis.assumptions) ? aiAnalysis.assumptions.filter(Boolean) : [];
  const warnings = Array.isArray(aiAnalysis.warnings) ? aiAnalysis.warnings : [];

  // ВАЖНО: warnings/assumptions НЕ дублируем в opts — они уже в analysis,
  // который передаётся 4-м аргументом в generateDirectorReportDocx и подхватывается
  // через estimate.analysis в generateSmetaXlsx. Дубль раньше давал 8 пунктов
  // вместо 4 в разделе «Риски и допущения». Опус-фикс 19.06.2026.
  const opts = {
    author: pmUser ? {
      name: pmUser.name || '—',
      phone: pmUser.phone || '',
      email: pmUser.email || ''
    } : undefined,
    workCategory
  };

  let xlsxBuf, docxBuf;
  try {
    const asgardSmeta = require('./asgard-smeta');
    const asgardXlsx = require('./asgard-smeta-xlsx');
    const composed = asgardSmeta.composeFromRecomputed(
      { ...(ai || {}), customer_name },
      recomputed
    );
    if (customer?.name) composed.meta.customer = customer.name;
    if (project?.subject) composed.meta.title = project.subject;
    [xlsxBuf, docxBuf] = await Promise.all([
      asgardXlsx.buildAsgardSmetaXlsx(composed),
      docGen.generateDirectorReportDocx(recomputed, project, customer, ai && ai.analysis, opts)
    ]);
  } catch (e) {
    console.error('[mimir-tkp-quick] генерация документов сломалась:', e.message);
    return [];
  }

  const docs = [
    { filename: `smeta_${stamp}.xlsx`, buffer: xlsxBuf, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'mimir_smeta' },
    { filename: `director_report_${stamp}.docx`, buffer: docxBuf, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'mimir_director_report' }
  ];

  const entityKind = pre_tender_id ? 'pre_tender' : 'tender';
  const entityId = pre_tender_id || tender_id;
  try {
    const { saved } = await docGen.saveDocumentsForEntity(entityKind, entityId, docs);
    return saved.map(d => ({ kind: d.kind, filename: d.filename, file_path: d.file_path, size: d.size }));
  } catch (e) {
    console.error(`[mimir-tkp-quick] saveDocumentsForEntity(${entityKind}#${entityId}) failed:`, e.message);
    return [];
  }
}

/**
 * Основной вызов: генерация черновика ТКП через AI.
 *
 * @param {object} opts
 * @param {string} opts.tz_text
 * @param {string} [opts.customer_inn]
 * @param {string} [opts.customer_name]
 * @param {object} [opts.customer_data]
 * @param {string} [opts.attachments_text]
 * @param {Array}  [opts.attachments]
 * @param {string} [opts.session_uid]
 * @param {Array}  [opts.history]
 * @param {object} [opts.settings]
 * @param {Function} [opts.onProgress]
 * @returns {Promise<{chat_response_md, estimate, diagnostics}>}
 */
async function generateEstimate(opts) {
  const {
    tz_text, customer_inn, customer_name,
    customer_data, attachments_text, attachments,
    session_uid, history: rawHistory = [], settings, onProgress = () => {},
    pre_tender_id, tender_id, author_id,
    purpose, phase, analysisOnly
  } = opts;

  // Sliding-window: если переписка раздулась > MAX_HISTORY_TOKENS — обрезаем
  // самые старые реплики (FIFO), оставляя последние MAX_HISTORY_TOKENS токенов.
  const history = _applySlidingWindow(rawHistory, `tkp_quick:${session_uid || 'no-uid'}`);

  onProgress({ type: 'progress', step: 'ctx', message: 'Собираю данные компании (склад, кадры, тарифы)…' });

  // 1. Собрать ctx в формате Auto-Estimate (склад/рабочие/тарифы/допуска/настройки).
  const ctx = await _buildQuickCtx({
    tz_text, customer_name, attachments_text, attachments,
    session_uid, settings, tender_id, purpose, phase, analysisOnly
  }, onProgress);

  // 2. Кэш — детерминированный по системному промпту + user-сообщению.
  //    Если тот же ТЗ → возвращаем сохранённый estimate.
  const userMessage = _buildQuickUserMessage({
    tz_text, customer_name, customer_inn, customer_data, attachments_text, tender_id
  });
  const systemPrompt = mimirAutoEstimate.buildAutoEstimatePrompt(ctx);

  // history в Quick встраивается в extraUserMessage — мы не пишем agent-loop с web,
  // у Auto-Estimate его тоже нет (только aiProvider.complete). Если history передан
  // в continueChat — склеиваем диалог в один user-message.
  //
  // 21.06.2026: КРИТИЧНАЯ ПРАВКА. Раньше AI после простой правки маржи переписывал
  // смету ПОЛНОСТЬЮ с нуля (cost падал в 150 раз). Теперь явно передаём текущую
  // смету (baseline) + инструкцию «изменяй только то что просит пользователь, остальное
  // оставь как есть». Извлекаем последний estimate из history (latest assistant).
  let baselineEstimate = null;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'assistant') {
      const m = String(history[i].content || '').match(/```json\s*([\s\S]*?)\s*```/);
      if (m) { try { baselineEstimate = JSON.parse(m[1]); break; } catch (_) {} }
    }
  }
  const dialogMessage = history.length
    ? [
        '═══ ЗАПРОС ПОЛЬЗОВАТЕЛЯ ═══',
        userMessage,
        '',
        ...(baselineEstimate ? [
          '═══ ТЕКУЩАЯ СМЕТА (BASELINE — правки применять относительно этой версии) ═══',
          '```json',
          JSON.stringify(baselineEstimate, null, 2).slice(0, 12000),
          '```',
          '',
          '⚠️ ВАЖНО (инструкция для Мимира):',
          '  • Измени ТОЛЬКО то, что просит пользователь (маржу, наценку, конкретные позиции и т.п.).',
          '  • Все остальные позиции, объёмы, цены, бригаду, режим работы, теплоноситель — СОХРАНИ В ТОЧНОСТИ как в BASELINE.',
          '  • НЕ пересчитывай смету с нуля. НЕ меняй total_cost, ФОТ, материалы, командировочные если пользователь об этом не просил.',
          '  • Если просят «маржу 30%» — поставь margin_pct=30 и пересчитай total_with_margin/total_with_vat от текущего total_cost.',
          '  • Если просят «наценку ×2.5» — поставь markup_multiplier=2.5 (margin_pct=150) и пересчитай.',
          '  • Если просят правку в позиции (например «добавь рейс») — добавь строку, остальное не трогай.',
          ''
        ] : []),
        '═══ ИСТОРИЯ ДИАЛОГА (последние реплики PM ↔ Мимир) ═══',
        ...history.map(m => `[${m.role}]: ${String(m.content || '').slice(0, 6000)}`)
      ].join('\n')
    : userMessage;

  const cacheKey = crypto.createHash('sha256').update(
    systemPrompt + '\n#MSG#\n' + dialogMessage
  ).digest('hex');

  try {
    const cached = await db.query(
      "SELECT output_text FROM mimir_ai_cache WHERE input_hash=$1 AND agent_name='tkp_quick' LIMIT 1",
      [cacheKey]
    );
    if (cached.rows[0]) {
      onProgress({ type: 'progress', step: 'cache', message: 'Расчёт из кэша' });
      await db.query(
        "UPDATE mimir_ai_cache SET hit_count=hit_count+1, last_used_at=NOW() WHERE input_hash=$1",
        [cacheKey]
      ).catch(() => {});
      try { return JSON.parse(cached.rows[0].output_text); } catch (_) { /* кэш битый — игнор */ }
    }
  } catch (_) { /* нет таблицы — игнор */ }

  // 3. Вызов AI — длинный (часто 2–5 мин на большой пакет). Heartbeat в UI,
  // иначе залипает последняя строка про кадры и прокси рвёт SSE (network error).
  const aiStarted = Date.now();
  const tickAi = () => {
    const sec = Math.round((Date.now() - aiStarted) / 1000);
    onProgress({
      type: 'progress',
      step: 'ai',
      message: `Модель считает смету… уже ${sec} сек (обычно 2–5 мин на большой пакет)`
    });
  };
  tickAi();
  const aiHb = setInterval(tickAi, 8000);
  let aiCall;
  const analysisMode = mimirAutoEstimate.isAnalysisContext(ctx);
  try {
    // D-303: пробрасываем onReasoning, чтобы в UI шли РЕАЛЬНЫЕ рассуждения модели.
    aiCall = await mimirAutoEstimate.callMimirForEstimate(aiProvider, ctx, dialogMessage, {
      stream: true,
      onReasoning: typeof opts.onReasoning === 'function' ? opts.onReasoning : null
    });
  } finally {
    clearInterval(aiHb);
  }
  onProgress({
    type: 'progress',
    step: 'ai_done',
    message: analysisMode
      ? `Модель ответила за ${Math.round((Date.now() - aiStarted) / 1000)} сек — собираю отчёт анализа…`
      : `Модель ответила за ${Math.round((Date.now() - aiStarted) / 1000)} сек — собираю смету…`
  });

  // 4. Маппинг: анализ — без сметы; просчёт — legacy asgard_v1.
  const estimate = analysisMode
    ? _composeAnalysisEstimate(aiCall.ai, { model: aiCall.model, provider: aiCall.provider })
    : _composeLegacyEstimate(aiCall.ai, aiCall.recomputed);
  if (!analysisMode && (aiCall.norm_trace || aiCall.ai?.norm_trace)) {
    estimate.meta = estimate.meta || {};
    estimate.meta.norm_trace = aiCall.norm_trace || aiCall.ai.norm_trace;
  }
  const chatMd = analysisMode
    ? _buildAnalysisChatMd(aiCall.ai)
    : _buildChatMd(aiCall.ai, aiCall.recomputed);

  // 4a. 21.06.2026 ИЗМЕНЕНИЕ: больше НЕ сохраняем xlsx/docx в pre_tender_requests
  // на КАЖДОЙ chat-правке. Сохранение только при finalize endpoint (кнопка
  // «✓ Сохранить в карточку» в UI). Промежуточные правки → только estimate_draft
  // в сессии. Документы предпросматриваются на лету через
  // GET /sessions/:uid/preview-doc/:kind (генерация в память).
  const generatedDocs = [];

  const payload = {
    chat_response_md: chatMd,
    estimate,
    docs: generatedDocs,
    diagnostics: {
      model: aiCall.model,
      provider: aiCall.provider,
      tokens: aiCall.tokens,
      duration_ms: aiCall.duration_ms
    }
  };

  // 5. Кэш.
  try {
    await db.query(
      `INSERT INTO mimir_ai_cache (input_hash, model, agent_name, output_text, output_usage)
       VALUES ($1, $2, 'tkp_quick', $3, $4)
       ON CONFLICT (input_hash) DO NOTHING`,
      [cacheKey, aiCall.model || 'unknown', JSON.stringify(payload), aiCall.tokens || null]
    );
  } catch (_) { /* игнор */ }

  return payload;
}

/**
 * Продолжение диалога (для /chat endpoint).
 * Полностью аналогично generateEstimate, history передаётся как часть user-message
 * (callMimirForEstimate принимает один extraUserMessage, поэтому склеиваем).
 */
async function continueChat(opts) {
  // 21.06.2026: Quick AI на «маржу X%» / «наценку ×Y» пересчитывает смету с нуля
  // (cost → 0). Перехватываем простые числовые правки regex'ом и применяем direct
  // к baseline (последнему estimate из history). AI вызывается только для сложных
  // запросов (правка текста, добавление позиции, изменение состава работ).
  //
  // 31.07.2026 FIX: UI часто шлёт «Ниже моя текущая смета… НДС 22% … Мой комментарий: <отчёт>».
  // Regex ловил «НДС 22%» из дампа сметы и отвечал «Применил прямую правку: vat=22%»
  // за секунду — отчёт пользователя игнорировался. Считаем intent ТОЛЬКО из
  // комментария пользователя и только если он короткий.
  const rawMessage = String(opts.tz_text || '').trim();
  const history = Array.isArray(opts.history) ? opts.history : [];

  let intentText = rawMessage;
  const commentSplit = rawMessage.split(/\nМой комментарий:\s*\n/i);
  if (commentSplit.length >= 2) {
    intentText = commentSplit.slice(1).join('\n').trim();
  } else if (/^Ниже моя текущая смета/i.test(rawMessage)) {
    // нет маркера — не рискуем: это почти наверняка длинный контекст со сметой
    intentText = rawMessage;
  }

  const SIMPLE_EDIT_MAX = 280;
  // \b не работает с кириллицей — ищем подстроки без word-boundary
  const complexHint = /(отч[её]т|смет[аеуы]|бригад|график|режим\s+работ|срок|труб|секци|пересчит|учти|исправ|добав|объем|объём|фоулинг| fouling)/i;
  const looksLikeSimpleEdit = intentText.length > 0 && intentText.length <= SIMPLE_EDIT_MAX
    && !complexHint.test(intentText);

  // Извлечь baseline estimate из истории (последний assistant с ```json```).
  let baseline = null;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'assistant') {
      const m = String(history[i].content || '').match(/```json\s*([\s\S]*?)\s*```/);
      if (m) { try { baseline = JSON.parse(m[1]); break; } catch (_) {} }
    }
  }

  if (looksLikeSimpleEdit && baseline && baseline.ai_meta && baseline.ai_meta.totals) {
    const message = intentText;
    const totals = JSON.parse(JSON.stringify(baseline.ai_meta.totals));
    let applied = [];

    // «маржу 30%» / «маржу сделай 30 процентов» / «маржа = 30»
    const mMargin = message.match(/маржу?\s*(?:сделай|поставь|измени|=)?\s*(?:на\s+)?(\d+(?:[.,]\d+)?)\s*(?:%|процент)/i);
    if (mMargin) {
      const pct = Number(mMargin[1].replace(',', '.'));
      totals.margin_pct = pct;
      totals.markup_multiplier = +(1 + pct / 100).toFixed(3);
      applied.push(`margin_pct=${pct}%`);
    }
    // «наценку ×2.5» / «наценка 2.2»
    const mMarkup = message.match(/наценк[ауи]?\s*(?:сделай|поставь|измени|=)?\s*(?:на\s+)?[×x]?\s*(\d+(?:[.,]\d+)?)/i);
    if (mMarkup && !mMargin) {
      const k = Number(mMarkup[1].replace(',', '.'));
      if (k > 0.5 && k < 10) {
        totals.markup_multiplier = k;
        totals.margin_pct = +((k - 1) * 100).toFixed(1);
        applied.push(`markup=${k}`);
      }
    }
    // НДС — только с явным глаголом/«=», чтобы «НДС 22%» из таблицы не срабатывало
    const mVat = message.match(/НДС\s*(?:сделай|поставь|измени|=|на)\s*(\d+(?:[.,]\d+)?)\s*(?:%|процент)?/i)
      || message.match(/^(?:поставь|сделай|измени)\s+НДС\s*(?:на\s+)?(\d+(?:[.,]\d+)?)\s*(?:%|процент)?$/i);
    if (mVat) {
      totals.vat_pct = Number(mVat[1].replace(',', '.'));
      applied.push(`vat=${totals.vat_pct}%`);
    }

    if (applied.length) {
      const cost = Number(totals.total_cost) || 0;
      const vat = Number(totals.vat_pct) || 22;
      totals.total_with_margin = +(cost * (totals.markup_multiplier || 2.2)).toFixed(2);
      totals.total_with_vat = +(totals.total_with_margin * (1 + vat / 100)).toFixed(2);

      let newEstimate = JSON.parse(JSON.stringify(baseline));
      newEstimate.ai_meta.totals = totals;
      // КРИТИЧНО: дублируем markup в ai_meta.estimate (generator берёт его первым).
      if (newEstimate.ai_meta.estimate) {
        newEstimate.ai_meta.estimate.markup_multiplier = totals.markup_multiplier;
        if (typeof totals.material_markup !== 'undefined') {
          newEstimate.ai_meta.estimate.material_markup = totals.material_markup;
        }
        if (typeof totals.vat_pct !== 'undefined') {
          newEstimate.ai_meta.estimate.vat_pct = totals.vat_pct;
        }
      }
      // asgard_v1: синхронизируем params + пересчитываем дерево A–E
      if (newEstimate.template === 'asgard_v1' || Array.isArray(newEstimate.rows)) {
        const asgardSmeta = require('./asgard-smeta');
        newEstimate.params = newEstimate.params || {};
        if (totals.markup_multiplier) newEstimate.params.markup = totals.markup_multiplier;
        if (totals.vat_pct != null) newEstimate.params.vat = Number(totals.vat_pct) / 100;
        if (totals.material_markup != null) newEstimate.params.material_markup = totals.material_markup;
        newEstimate = asgardSmeta.recalcAsgardSmeta(newEstimate);
        newEstimate.ai_meta = newEstimate.ai_meta || {};
        newEstimate.ai_meta.totals = {
          ...(newEstimate.ai_meta.totals || {}),
          ...totals,
          total_cost: newEstimate.totals.cost,
          total_with_margin: newEstimate.totals.price_no_vat,
          total_with_vat: newEstimate.totals.price_with_vat,
          markup_multiplier: newEstimate.params.markup,
          vat_pct: newEstimate.totals.vat_pct
        };
      }
      // Сбрасываем кэш summary/section2 — будут пересозданы Generator'ом.
      if (newEstimate.ai_meta.analysis) {
        newEstimate.ai_meta.analysis.summary = null;
        newEstimate.ai_meta.analysis.section_2_text = null;
      }

      const costOut = (newEstimate.totals && newEstimate.totals.cost) || cost;
      const priceOut = (newEstimate.totals && newEstimate.totals.price_with_vat) || totals.total_with_vat;
      const mk = (newEstimate.params && newEstimate.params.markup) || totals.markup_multiplier;
      const responseMd = `✓ Применил прямую правку: ${applied.join(', ')}.\n\n` +
        `Себестоимость осталась ${(costOut / 1e6).toFixed(2)} млн ₽ без НДС.\n` +
        `Новая цена с НДС: ${(priceOut / 1e6).toFixed(2)} млн ₽ (наценка ×${mk}).`;

      return {
        chat_response_md: responseMd,
        estimate: newEstimate,
        docs: [],
        diagnostics: { mode: 'direct-edit', applied }
      };
    }
  }

  // Для сложных правок / длинных отчётов — обычный AI flow.
  return generateEstimate(opts);
}

// Helper: _ruQuote → ASCII " на русские «»; _isAutoTender → фильтр тестовых названий.
function _ruQuote(s) {
  if (!s) return s;
  let str = String(s); let opening = true;
  str = str.replace(/"/g, () => { opening = !opening; return opening ? '»' : '«'; });
  if (str.includes('«') && !str.includes('»')) str = str.replace(/«([^«»]+)$/, '«$1»');
  return str;
}
function _isAutoTender(s) { return /^auto[-\s]?tender\b|\bpt-\d+\b/i.test(String(s || '')); }

// Распределение crew_count → itr/foremen/workers/observers (типовое для Асгарда).
function _splitCrew(crew, shifts) {
  const total = Number(crew) || 0;
  if (total <= 0) return { itr: 1, foremen: 0, workers: 0, observers: 0 };
  // Базовая схема: 1 ИТР + мастера + рабочие.
  // shift=1 → 1 мастер; shift>=2 → 2 мастера. Наблюдающие = 0 если не задано.
  const itr = 1;
  const foremen = shifts >= 2 ? Math.min(2, total - itr) : 1;
  const remaining = Math.max(0, total - itr - foremen);
  const workers = remaining;
  return { itr, foremen, workers, observers: 0 };
}

// Подготовка recomputed + project + customer перед docgen. Применяется и в preview, и в save.
async function _prepareForGenerator({ estimate_draft, pre_tender_id, tender_id, customer_name, customer_inn, author_id, work_type }) {
  const recomputed = (estimate_draft.ai_meta && {
    ...estimate_draft.ai_meta,
    estimate: { ...(estimate_draft.ai_meta.estimate || {}) },
    calculation: { ...(estimate_draft.ai_meta.calculation || {}) },
    totals: { ...(estimate_draft.ai_meta.totals || {}) },
    analysis: { ...(estimate_draft.ai_meta.analysis || {}) }
  }) || estimate_draft;

  // Enrichment бригады: ai_meta.estimate имеет crew_count, но НЕ имеет foremen/workers/observers
  // — generator пишет «0 мастеров, 0 рабочих». Распределяем сами.
  const est = recomputed.estimate;
  if (!est.foremen_count && !est.workers_count && est.crew_count) {
    const split = _splitCrew(est.crew_count, est.shifts_per_day || (est.shift_mode === '24/7' ? 2 : 1));
    est.itr_count = est.itr_count || split.itr;
    est.foremen_count = split.foremen;
    est.workers_count = split.workers;
    est.observers_count = split.observers;
  }

  // Подгружаем customer/project из pre_tender_requests или tenders
  const customer = { name: customer_name || '', inn: customer_inn || '' };
  let project = { subject: 'Просчёт через Мимира' };
  try {
    if (pre_tender_id) {
      const r = await db.query(
        `SELECT customer_name, customer_inn, contact_person, work_description, work_location, work_deadline
           FROM pre_tender_requests WHERE id = $1`,
        [pre_tender_id]
      );
      if (r.rows[0]) {
        const pt = r.rows[0];
        customer.name = customer.name || pt.customer_name;
        customer.inn = customer.inn || pt.customer_inn;
        customer.address = pt.work_location || null;
        customer.contact_person = pt.contact_person || null;
        project.subject = pt.work_description || project.subject;
        project.object = pt.work_location || null;
        project.deadline = pt.work_deadline ? new Date(pt.work_deadline).toLocaleDateString('ru-RU') : null;
      }
    } else if (tender_id) {
      const r = await db.query(
        `SELECT customer_name, customer_inn, tender_contact, tender_title
           FROM tenders WHERE id = $1`, [tender_id]);
      if (r.rows[0]) {
        const t = r.rows[0];
        customer.name = customer.name || t.customer_name;
        customer.inn = customer.inn || t.customer_inn;
        customer.contact_person = t.tender_contact || null;
        // Tender_title часто «Auto-tender для pt-N» — фильтруем.
        if (t.tender_title && !_isAutoTender(t.tender_title)) project.subject = t.tender_title;
      }
    }
  } catch (e) {
    console.warn('[mimir-tkp-quick] _prepareForGenerator load entity failed:', e.message);
  }

  // Из ai_meta.estimate.title если есть — приоритет (это AI-генерируемое name).
  if (est.title && !_isAutoTender(est.title)) project.subject = est.title;

  // Применяем _ruQuote к customer и project
  customer.name = _ruQuote(customer.name);
  project.subject = _ruQuote(project.subject);
  project.title = _ruQuote(project.title || project.subject);

  // Чистим analysis от stale-фраз
  const _staleRe = /(\b0\s*₽|:\s*0\b|=\s*0\b|равен\s+0|не\s+(выпускать|подавать)|эвристически|standby_reserve|ФОТ\s+не\s+(посчитан|рассчитан|дал)|нулев(ая|ой|ыми|ую)|обнулен|(до|перед|после)\s+пересч\w*|агрегаци.*ССР|консолидаци.*ССР|логистика\s+заблокирована|расходники\s+заблокирован|не\s+попал.*ССР|восстановить\s+(расч[её]т|ФОТ)|заполнить\s+(нормы|стоимост|цен)|ресурсная\s+ведомость\s+пуста|не\s+распарсилось|Request\s+error|не\s+предоставлен)/i;
  const _flat = (w) => (typeof w === 'string' ? w : String((w && (w.text || w.message || w.title)) || ''));
  const _filter = (arr) => Array.isArray(arr) ? arr.filter(w => { const t = _flat(w); return t && !_staleRe.test(t); }) : [];
  if (recomputed.analysis) {
    recomputed.analysis.warnings = _filter(recomputed.analysis.warnings);
    recomputed.analysis.recommendations = _filter(recomputed.analysis.recommendations);
    // Если summary содержит «×2,2» а реальный markup другой — сбросить, AI пересоздаст.
    if (recomputed.analysis.summary && /×\s*2[.,]2/.test(recomputed.analysis.summary)
        && Math.abs((recomputed.totals.markup_multiplier || 2.2) - 2.2) > 0.05) {
      recomputed.analysis.summary = null;
    }
  }

  let pmUser = null;
  if (author_id) {
    try {
      const r = await db.query('SELECT id, name, phone, email FROM users WHERE id = $1', [author_id]);
      pmUser = r.rows[0] || null;
    } catch (_) {}
  }

  return { recomputed, project, customer, pmUser };
}

async function _xlsxFromEstimateDraft(estimate_draft, recomputed, project, customer) {
  const asgardSmeta = require('./asgard-smeta');
  const asgardXlsx = require('./asgard-smeta-xlsx');
  let composed;
  if (estimate_draft && estimate_draft.template === 'asgard_v1' && Array.isArray(estimate_draft.rows)) {
    composed = asgardSmeta.recalcAsgardSmeta(estimate_draft);
  } else {
    composed = asgardSmeta.composeFromRecomputed(
      {
        estimate: estimate_draft?.ai_meta?.estimate || estimate_draft,
        customer_name: customer?.name
      },
      recomputed
    );
  }
  if (customer?.name) composed.meta = { ...(composed.meta || {}), customer: customer.name };
  if (project?.subject) composed.meta = { ...(composed.meta || {}), title: project.subject };
  return asgardXlsx.buildAsgardSmetaXlsx(composed);
}

// Buffer-only генерация документов (для preview): возвращает {xlsxBuf, docxBuf, recomputed}
// БЕЗ сохранения в pre_tender_requests. Используется в /sessions/:uid/preview-doc.
async function generatePreviewBuffers({ estimate_draft, pre_tender_id, tender_id, customer_name, customer_inn, author_id, work_type }) {
  if (!estimate_draft) throw new Error('Нет estimate_draft для генерации превью');
  if (estimate_draft.template === 'mimir_analysis_v1' || estimate_draft.analysis_only) {
    throw new Error('analysis_only_no_smeta_docs');
  }
  const docGen = require('./document-generator');
  const { recomputed, project, customer, pmUser } = await _prepareForGenerator({
    estimate_draft, pre_tender_id, tender_id, customer_name, customer_inn, author_id, work_type
  });

  const opts = {
    author: pmUser ? { name: pmUser.name || '—', phone: pmUser.phone || '', email: pmUser.email || '' } : undefined,
    workCategory: work_type || (estimate_draft.ai_meta && estimate_draft.ai_meta.estimate && estimate_draft.ai_meta.estimate.site_category) || 'ground'
  };

  const [xlsxBuf, docxBuf] = await Promise.all([
    _xlsxFromEstimateDraft(estimate_draft, recomputed, project, customer),
    docGen.generateDirectorReportDocx(recomputed, project, customer, recomputed.analysis, opts)
  ]);
  return { xlsxBuf, docxBuf, recomputed, project, customer };
}

// Сохранение docs в pre_tender_requests.manual_documents — вызывается при finalize
// и /save-to-card. Использует тот же _prepareForGenerator что и preview-doc, поэтому
// числа, бригада, кавычки и фильтр stale-warnings одинаковые в превью и в сохранённом.
async function saveDocsToCard({ estimate_draft, pre_tender_id, tender_id, customer_name, customer_inn, author_id, work_type }) {
  if (!pre_tender_id && !tender_id) return [];
  const docGen = require('./document-generator');
  const { recomputed, project, customer, pmUser } = await _prepareForGenerator({
    estimate_draft, pre_tender_id, tender_id, customer_name, customer_inn, author_id, work_type
  });
  const opts = {
    author: pmUser ? { name: pmUser.name || '—', phone: pmUser.phone || '', email: pmUser.email || '' } : undefined,
    workCategory: work_type || (estimate_draft.ai_meta && estimate_draft.ai_meta.estimate && estimate_draft.ai_meta.estimate.site_category) || 'ground'
  };
  let xlsxBuf, docxBuf;
  try {
    [xlsxBuf, docxBuf] = await Promise.all([
      _xlsxFromEstimateDraft(estimate_draft, recomputed, project, customer),
      docGen.generateDirectorReportDocx(recomputed, project, customer, recomputed.analysis, opts)
    ]);
  } catch (e) {
    console.error('[mimir-tkp-quick] saveDocsToCard: генерация сорвалась:', e.message);
    return [];
  }
  const generatedAt = new Date();
  const stamp = `${generatedAt.getFullYear()}${String(generatedAt.getMonth() + 1).padStart(2, '0')}${String(generatedAt.getDate()).padStart(2, '0')}_${String(generatedAt.getHours()).padStart(2, '0')}${String(generatedAt.getMinutes()).padStart(2, '0')}`;
  const docs = [
    { filename: `smeta_${stamp}.xlsx`, buffer: xlsxBuf, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'mimir_smeta' },
    { filename: `director_report_${stamp}.docx`, buffer: docxBuf, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'mimir_director_report' }
  ];
  const entityKind = pre_tender_id ? 'pre_tender' : 'tender';
  const entityId = pre_tender_id || tender_id;
  try {
    const { saved } = await docGen.saveDocumentsForEntity(entityKind, entityId, docs);
    return saved.map(d => ({ kind: d.kind, filename: d.filename, file_path: d.file_path, size: d.size }));
  } catch (e) {
    console.error(`[mimir-tkp-quick] saveDocumentsForEntity(${entityKind}#${entityId}) failed:`, e.message);
    return [];
  }
}

module.exports = {
  generateEstimate,
  continueChat,
  _loadSettings,
  _buildQuickCtx,
  _composeLegacyEstimate,
  _buildChatMd,
  _buildAnalysisChatMd,
  // Sliding-window helpers (reusable Conductor / другие чат-сервисы)
  _applySlidingWindow,
  _estimateHistoryTokens,
  MAX_HISTORY_TOKENS,
  // 21.06.2026: preview + save
  generatePreviewBuffers,
  saveDocsToCard,
  _xlsxFromEstimateDraft,
  // D-304: позиции ТКП для заказчика (с наценкой, без внутренних статей).
  buildClientItems,
  // Сборка user-сообщения для модели (порядок контекста: описание РП первым).
  _buildQuickUserMessage
};
