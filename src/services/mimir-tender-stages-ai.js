'use strict';
/**
 * mimir-tender-stages-ai.js — генерация ДВ и плана просчёта через модель.
 *
 * Отдельный слой от `mimir-tkp-quick.generateEstimate`: там одна простыня
 * «сделай смету», здесь — два узких шага с жёсткой схемой ответа:
 *   generateDv()        → позиции с объёмом, методом, технологией и источником;
 *   generateCalcPlan()  → люди, сроки, оборудование по аппаратам + источник цифры.
 *
 * Принципы:
 *   • промпт из файла (`templates/prompts/PROMPT-dv-v1.md`, `PROMPT-calc-plan-v1.md`);
 *   • ответ валидируется нормализаторами из `mimir-tender-stages`;
 *   • если модель вернула мусор — не падаем: возвращаем `{ok:false, error}`,
 *     и UI показывает человеческое сообщение с кнопкой «Повторить»;
 *   • никакой скрытой подстановки объёмов: чего нет — того нет.
 */

const promptLoader = require('./prompt-loader');
const stages = require('./mimir-tender-stages');
const docRole = require('./doc-role');
const excelStructure = require('./excel-structure');

// Что ушло в промпт на последнем вызове — для журнала анализа.
// module-level: вызовы последовательные, гонки нет.
let lastSelection = null;

/**
 * complete() или stream()+parseStream() — если есть onProgress и stream API.
 * Эмитит model_stream каждые ~1.5 с (символы, черновик позиций, хвост).
 */
async function completeOrStream(aiProvider, opts, emit, streamMeta) {
  const o = opts || {};
  const meta = streamMeta || {};
  const canStream = typeof emit === 'function'
    && typeof aiProvider.stream === 'function'
    && typeof aiProvider.parseStream === 'function';
  if (!canStream) {
    return aiProvider.complete(o);
  }
  const response = await aiProvider.stream({
    system: o.system,
    messages: o.messages,
    maxTokens: o.maxTokens,
    temperature: o.temperature != null ? o.temperature : 0,
    responseFormat: o.responseFormat || (o.expectJson ? { type: 'json_object' } : undefined),
    // Reasoning-контроль ОБЯЗАН доходить и до потока, не только до complete().
    // Без него deepseek-v4.1-flash тратит max_tokens на «размышления», уходит
    // в finish_reason=length с НЕЗАКРЫТЫМ JSON, и порча ответа превращается в
    // потерю позиций: на проде 12.11.2026 порция из 164 строк давала 36–54
    // (в прямом замере с тем же промптом и reasoning:false — 164 из 164).
    // См. ai-provider.js: reasoning:{enabled:false} отдаёт весь бюджет под content.
    reasoning: o.reasoning,
    model: o.model
  });
  const provider = (aiProvider.getProvider && aiProvider.getProvider())
    || (aiProvider.getConfig && aiProvider.getConfig().provider)
    || 'openai';
  let fullText = '';
  let usage = { inputTokens: 0, outputTokens: 0 };
  let stopReason = 'end_turn';
  let lastEmitAt = 0;
  for await (const chunk of aiProvider.parseStream(
    response,
    provider === 'anthropic' ? 'anthropic' : 'openai'
  )) {
    if (chunk.type === 'text' && chunk.content) {
      fullText += chunk.content;
      const now = Date.now();
      if (now - lastEmitAt >= 1500) {
        lastEmitAt = now;
        const nameHits = (fullText.match(/"name"\s*:/g) || []).length;
        emit({
          step: 'model_stream',
          message: `Модель пишет ответ: ${fullText.length} симв.`
            + (nameHits ? `, ~${nameHits} поз. в черновике` : '')
            + (meta.label ? ` (${meta.label})` : ''),
          pct: meta.pct != null ? meta.pct : 15,
          chars: fullText.length,
          positions_draft: nameHits,
          snippet: fullText.slice(-120)
        });
      }
    } else if (chunk.type === 'done') {
      usage = chunk.usage || usage;
      if (chunk.stopReason) stopReason = chunk.stopReason;
    }
  }
  return {
    text: fullText,
    usage,
    stopReason,
    model: (aiProvider.getConfig && aiProvider.getConfig().model) || o.model || null,
    provider
  };
}

/** Каталог категорий и методов в компактном виде для промпта. */
function catalogForPrompt(catalog) {
  const cats = (catalog && Array.isArray(catalog.categories)) ? catalog.categories : [];
  const rates = (catalog && Array.isArray(catalog.rates)) ? catalog.rates : [];

  /**
   * Одна норма в строке промпта: код, единица, доверие, происхождение
   * и область применимости. Без этого модель не может решить, доверять ли
   * цифре, и применяет её не по адресу (запрос заказчика 06.11).
   */
  function rateLine(r) {
    const conf = r.confidence != null ? Number(r.confidence) : null;
    const confTxt = conf == null ? '' : ` | доверие ${conf.toFixed(2)}`;
    const basisTxt = r.basis ? ` | basis: ${r.basis}` : '';
    let app = '';
    const a = r.applicability && typeof r.applicability === 'object' ? r.applicability : null;
    if (a && Object.keys(a).length) {
      const bits = [];
      if (a.min_value != null && a.max_value != null) bits.push(`${a.min_value}–${a.max_value}`);
      else if (a.min_value != null) bits.push(`от ${a.min_value}`);
      else if (a.max_value != null) bits.push(`до ${a.max_value}`);
      if (Array.isArray(a.fouling) && a.fouling.length) bits.push(`отложения ${a.fouling.join('/')}`);
      if (a.method_note) bits.push(a.method_note);
      if (bits.length) app = ` | применимо: ${bits.join(', ')}`;
    }
    const warn = (conf != null && conf < 0.4)
      ? ' | ОЦЕНКА, не норма — объясни в explain'
      : '';
    return `${r.code}: «${r.unit}», считать как ${r.calc_kind}${basisTxt}${confTxt}${app}${warn}`;
  }

  return cats.map((c) => {
    const ms = Array.isArray(c.methods_json) ? c.methods_json : [];
    const lines = ms.map((m) => {
      // Показываем ВСЕ нормы метода, а не только primary: у химии по контуру
      // есть hours_per_cycle, и без него модель решает, что нужны трубки.
      const methodRates = rates.filter((r) => r.category_code === c.code && r.method_code === m.code);
      const primary = methodRates.find((r) => r.code === m.primary_rate_code) || methodRates[0] || null;
      const others = methodRates.filter((r) => r !== primary).slice(0, 3);
      const list = [primary, ...others].filter(Boolean).map(rateLine).join(' | ');
      return `  - ${m.code} (${m.label || m.code}): ${list || 'единица ' + (m.volume_unit || '—')}`;
    });
    return `${c.code} — ${c.title || c.code}\n${lines.join('\n')}`;
  }).join('\n\n');
}

function safeJson(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  // Модель может обернуть ответ в ```json ... ```
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : s;
  try { return JSON.parse(body); } catch (_) {}
  // Последняя попытка: первый { ... последний }
  const i = body.indexOf('{');
  const j = body.lastIndexOf('}');
  if (i >= 0 && j > i) {
    try { return JSON.parse(body.slice(i, j + 1)); } catch (_) {}
  }
  // Частичный ответ: модель упёрлась в лимит токенов и не закрыла JSON.
  // Спасаем все целые объекты из массива positions — лучше 6 позиций,
  // чем ноль и «попробуйте ещё раз» (прод 06.11, тендер 2131: 30 КБ, stop=length).
  return salvagePartialDv(body);
}

/**
 * Достаёт из обрезанного JSON всё, что успело сформироваться:
 * целые объекты массива positions и decision_recommend.
 */
function salvagePartialDv(body) {
  const text = String(body || '');
  const decMatch = text.match(/"decision_recommend"\s*:\s*"(go|no_go|need_info)"/);
  const dec = decMatch ? decMatch[1] : 'need_info';

  const start = text.indexOf('"positions"');
  if (start < 0) return null;
  const arrStart = text.indexOf('[', start);
  if (arrStart < 0) return null;

  const positions = [];
  let depth = 0;
  let objStart = -1;
  let inStr = false;
  let esc = false;

  for (let i = arrStart + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') {
      if (depth === 0) objStart = i;
      depth += 1;
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0 && objStart >= 0) {
        const chunk = text.slice(objStart, i + 1);
        try {
          const obj = JSON.parse(chunk);
          if (obj && obj.name) positions.push(obj);
        } catch (_) { /* повреждённый объект пропускаем */ }
        objStart = -1;
      }
      if (depth < 0) break;
    }
  }

  if (!positions.length) return null;

  /**
   * Строковое поле из обрезанного JSON.
   * Модель пишет summary, volume_summary и risks ДО массива positions,
   * поэтому при упоре в лимит токенов они уже есть в тексте, но терялись:
   * карточка показывала пустую «Суть для ТО» при живых позициях.
   */
  function strField(name) {
    const re = new RegExp('"' + name + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"');
    const m = re.exec(text);
    if (!m) return null;
    try { return JSON.parse('"' + m[1] + '"'); } catch (_) { return m[1]; }
  }

  return {
    decision_recommend: dec,
    summary: strField('summary'),
    volume_summary: strField('volume_summary'),
    // 01.12.2026: разбор по инженерным вопросам. При обрезанном ответе эти
    // блоки тоже надо спасать — иначе ДВ остаётся без «чем делать» и
    // «какая квалификация», хотя модель их написала.
    work_summary: strField('work_summary'),
    place: strField('place'),
    timeline: strField('timeline'),
    technology: strField('technology'),
    equipment: strField('equipment'),
    qualification: strField('qualification'),
    customer: strField('customer'),
    basis_estimates: strField('basis_estimates'),
    commercial_terms: strField('commercial_terms'),
    documents_read: strField('documents_read'),
    data_gaps: strField('data_gaps'),
    feasibility: strField('feasibility'),
    feasibility_note: strField('feasibility_note'),
    competition: strField('competition'),
    risks: strField('risks'),
    positions,
    questions_for_customer: [],
    _salvaged: true,
    _note: 'Ответ модели обрезан по лимиту — сохранены полностью сформированные позиции'
  };
}

/**
 * Склеивает текст документов для промпта.
 *
 * Дефект 06.11: при 553 тыс. символов в 22 документах (тендер 2133) промпт
 * обрезался до 60 тыс., и обрезанным оказывался именно ВОР с объёмами —
 * модель честно отвечала «перечень оборудования обрезан, объёмы не выводимы»
 * и возвращала 0 позиций.
 *
 * Проверено на провайдере: вход до 300 тыс. символов проходит без ошибки,
 * поэтому лимит поднят до 400 тыс. Порядок и доли сохранены: документы
 * с объёмами (ВОР, ведомость) идут первыми и получают больше места.
 */
/**
 * Отпечаток позиции для дедупликации при доборе.
 *
 * Дефект 07.11 (тендер 2138): при доборе модель начинала ведомость заново,
 * и одна строка повторялась до 39 раз — 224 лишние позиции из 364.
 * Ключ включает название, объём и единицу: разные аппараты с одинаковым
 * объёмом различаются названием, а настоящий повтор совпадает целиком.
 */
/**
 * Ключ дедупликации позиции.
 *
 * ВАЖНО: реализация ОДНА — в mimir-tender-stages.js. Здесь только проброс,
 * чтобы не было двух разных ключей: расхождение уже приводило к тому, что
 * дедупликация в цикле добора и в нормализации считала по-разному.
 *
 * Ключ учитывает название, объём, единицу и ТЕГ аппарата: одна и та же
 * работа по Т-1 и Т-2 — разные позиции.
 */
function dupKey(p) {
  return stages.dupKey(p);
}

/**
 * Сколько позиций пригодны для расчёта.
 *
 * Порог полноты нельзя закрывать «мусором»: модель может вернуть 250 позиций
 * без объёма, и формально недобора нет, хотя считать нечего. Считаем только
 * позиции с положительным объёмом и единицей измерения.
 *
 * @param {Array} positions
 * @returns {number}
 */
function countValidPositions(positions) {
  const list = Array.isArray(positions) ? positions : [];
  let n = 0;
  for (const p of list) {
    if (!p) continue;
    const vol = Number(p.volume);
    const unit = String(p.unit || '').trim();
    if (vol > 0 && unit) n += 1;
  }
  return n;
}

/**
 * Нижняя оценка ожидаемого числа позиций — по документам, которые модель
 * реально увидит в промпте.
 *
 * Считать по сырому списку нельзя по двум причинам:
 *   1. docRole.selectForPrompt отсеивает копии и лишние документы;
 *   2. docsToText обрезает текст под бюджет промпта, и модель видит меньше
 *      строк, чем в исходном документе.
 * Если оценивать по полному тексту, порог окажется недостижимым: замер на
 * ведомости 1,35 млн символов дал ожидание 15000 при реально дошедших 9220.
 *
 * Поэтому повторяем ту же выборку, что делает docsToText: отбор по ролям и
 * обрезка по бюджету — и только потом считаем строки.
 *
 * @param {Array} documents — сырой список документов
 * @returns {number} ожидаемое число позиций или 0, если оценивать нечего
 */
function estimateExpectedForSelection(documents) {
  const list = Array.isArray(documents) ? documents : [];
  // Сколько строк реально в документе — считаем ДВУМЯ путями и берём больший.
  //
  // Путь 1 (структурный): `parsed.stats.positions` из excel-structure — точный
  // счёт по СЕТКЕ ЯЧЕЕК. В БД таблица лежит CSV-склейкой, поэтому структуру
  // приходится разбирать заново (structureOf), но это единственный источник,
  // который знает про 675 строк формы 2138: `documents.table_positions`
  // в этой базе = 0, потому что .xls читался через LibreOffice без сетки.
  let structuredRows = 0;
  try {
    structuredRows = buildStructuredInput(list).rows;
  } catch (_) { structuredRows = 0; }

  try {
    let docRole = null;
    try { docRole = require('./doc-role'); } catch (_) { docRole = null; }

    // Несколько документов могут содержать ОДИН перечень (ВОР + акт с тем же
    // списком) либо РАЗНЫЕ перечни (ВОР на 300 и ведомость на 50).
    //
    // Гадать по числам нельзя — раньше здесь стояло `best + extra/2`: на
    // четырёх копиях ВОР это давало 750 и ложный «недобор» при полном
    // разборе, а на двух разных перечнях 325 вместо 350. Обе ошибки — из
    // одного корня: количество не говорит, копия это или другой перечень.
    //
    // Решаем по СОДЕРЖИМОМУ: подпись из первых названий. Копии схлопываются,
    // разные перечни суммируются. Тот же приём, что для листов книги.
    const docs = [];
    for (const d of list) {
      if (!d) continue;
      const name = String(d.original_name || d.name || '');
      const text = String(d.text || d.ocr_text || '');
      if (!text) continue;
      let role = String(d.doc_role || d.role || '');
      if (!role && docRole && docRole.detectRole) {
        try { role = String(docRole.detectRole({ name, text }).role || ''); } catch (_) { role = ''; }
      }
      const isSource = isPositionSourceRole(role) || isPositionSourceName(name);
      const structured = Number(d.table_positions) || 0;
      // Источник перечня — по роли/имени ИЛИ по тому, что структурный
      // счётчик уже нашёл позиции. Второе важно для обезличенных имён
      // («Приложение 2.xlsx», «extracted_7336e2.xlsx»): раньше готовый
      // table_positions=300 отбрасывался, и детектор молча выключался
      // (найдено верификатором).
      //
      // Исключение — ТЗ: там таблица требований, а не ведомость.
      const isTzDoc = /техническ|тех\.?\s*зада|(^|[^а-яё])тз([^а-яё]|$)|задани/i.test(name)
        || /techn|тз|техническ|задани/.test(String(role || '').toLowerCase());
      const usable = (isSource || structured > 0) && !isTzDoc;
      if (!usable) continue;
      // Дефект 675 → 318: документ с таблицей объёмов отбрасывался, если
      // структурный счётчик не сработал (нестандартная вёрстка, .xls без
      // table_positions). Теперь при structured = 0 пробуем текстовый счёт
      // по строкам — он грубее, но видит то, что сетка пропустила.
      let rows = structured;
      if (rows <= 0) {
        try { rows = docRole.countVolumeRows(text); } catch (_) { rows = 0; }
      }
      if (rows <= 0) continue;
      // Структура документа (если разбор возможен) — чтобы схлопнуть ОДИН
      // перечень, пришедший в двух вёрстках. Без этого «Форма» (675) и
      // «Дефектная ведомость» (673) суммировались в 1348 при реальных 675
      // (тендер 2138, 12.11.2026).
      let struct = null;
      try { struct = structureOf(d); } catch (_) { struct = null; }
      docs.push({
        name,
        structured: rows,
        signature: textSignature(text),
        positions: struct && Array.isArray(struct.positions) ? struct.positions : null
      });
    }

    // ── Согласование двух источников ──────────────────────────────────────
    // Структурный счёт (сетка ячеек) точен, но может ЗАНИЖАТЬ: пропущенная
    // шапка, заголовок раздела, двоение, нестандартная вёрстка. Текстовый
    // счёт (по строкам) грубее, но перечитывает весь текст и часто видит
    // строки, которые структурный пропустил.
    //
    // Раньше резерв включался только при structured = 0. Это давало
    // молчаливый недобор: структурный счёт 42 при 300 реальных включал
    // «полный разбор», и 258 пропущенных строк оставались невидимыми
    // (найдено верификатором). Для детектора недобора это худший исход:
    // ноль хотя бы честно выключает детектор, а занижение его обманывает.
    //
    // Поэтому теперь считаем ОБА источника и берём БОЛЬШИЙ: занизить оценку
    // они могут только одновременно, а такое совпадение маловероятно.
    let estimate = 0;
    if (docs.length) {
      // Копии одного перечня считаем один раз, разные перечни складываем.
      // Подписи по тексту мало: «Форма тендерного предложения» и «Дефектная
      // ведомость» — один перечень, но тексты у них разные, поэтому раньше
      // 675 + 673 = 1348. Если есть структура — сравниваем ПОЗИЦИИ.
      const kept = [];
      for (const doc of docs) {
        if (doc.signature && kept.some((k) => k.signature === doc.signature)) continue;
        let dup = false;
        if (Array.isArray(doc.positions) && doc.positions.length >= 5) {
          for (const k of kept) {
            if (!Array.isArray(k.positions) || !k.positions.length) continue;
            try {
              if (excelStructure.compareLists(k.positions, doc.positions).sameList) { dup = true; break; }
            } catch (_) { /* сравнение — вспомогательное */ }
          }
        }
        if (dup) continue;
        kept.push(doc);
        estimate += doc.structured;
      }
    }

    // Текстовый резерв — по документам-ПЕРЕЧНЯМ, а не по всем подряд.
    //
    // КОРЕНЬ (найдено верификатором): резерв включался для любого документа
    // с ролью из isPositionSourceRole, а туда попадает техническое задание.
    // ТЗ на 1500 нумерованных пунктов («проход шириной не менее 1,5 м»)
    // давало textEstimate = 1500 при полном разборе ВОРа на 300, и детектор
    // писал «разбор неполный» на верном результате плюс гонял лишний раунд
    // на 64k токенов. Ложная тревога — то же зло, что и молчание.
    //
    // Поэтому текст считаем только по документам, где перечень работ И ЕСТЬ
    // содержимое: ВОР, ведомость, дефектная ведомость, акт, спецификация.
    // ТЗ и «объёмы» в названии — исключены: там объёмы упоминаются в тексте
    // требований, а не списком позиций.
    let textEstimate = 0;
    const positionDocs = [];
    for (const d of list) {
      if (!d) continue;
      const name = String(d.original_name || d.name || '');
      const text = String(d.text || d.ocr_text || '');
      if (!text) continue;
      let role = String(d.doc_role || d.role || '');
      if (!role && docRole && docRole.detectRole) {
        try { role = String(docRole.detectRole({ name, text }).role || ''); } catch (_) { role = ''; }
      }
      if (isVolumeListDoc(role, name)) positionDocs.push(text);
    }
    if (positionDocs.length) {
      // Перечни могут быть РАЗРЕЗАНЫ на несколько файлов (части одной
      // ведомости) — тогда нужна СУММА. Копии одного перечня считаем
      // один раз по подписи.
      const seenTextSignatures = new Set();
      for (const text of positionDocs) {
        const sig = textSignature(text);
        if (sig && seenTextSignatures.has(sig)) continue;
        if (sig) seenTextSignatures.add(sig);
        const one = stages.estimateExpectedPositions([{ original_name: 'ВОР', text }]) || 0;
        textEstimate += one;
      }
    }

    // ── Согласование источников ────────────────────────────────────────────
    // Было `Math.max(...)`: один завышенный источник портил результат всегда
    // (подстроки «в т.ч.» давали 672 при 336 реальных).
    //
    // Простой «берём структурный» тоже неверен: структурный счёт умеет
    // ЗАНИЖАТЬ (пропущенная шапка, нестандартная вёрстка) — это тест
    // «занижённый структурный счёт не маскирует недобор».
    //
    // Работающее правило — МЕДИАНА по доступным источникам. Она устойчива к
    // одному выбросу в любую сторону: при 42 / 300 / 300 даёт 300, при
    // 336 / 672 / 336 — 336. Максимум брал выброс, структурный брал
    // занижение; медиана не берёт ни то, ни другое.
    const structuredEst = estimate;   // сумма структурных по документам
    const candidates = [structuredEst, textEstimate, structuredRows].filter((x) => x > 0);
    let finalEstimate = 0;
    let estimateConflict = null;
    if (candidates.length) {
      const sorted = candidates.slice().sort((a, b) => a - b);
      finalEstimate = sorted[Math.floor(sorted.length / 2)];
      // ── Сетка Excel главнее медианы (дефект 15.11.2026, тендер 2164) ─────
      // Медиана хороша против выбросов, но она занижает, когда текстовый
      // счёт провалился. На #2164 источники дали [9, 62, 103]: текстовый
      // счёт не увидел таблицу (9), структурный «по эвристике» дал 62,
      // а РЕАЛЬНАЯ сетка Excel — 103 строки.
      //
      // Медиана выбрала 62, и система решила «влезает одним вызовом».
      // Модель получила 103 строки, вернула 368 позиций (разбила на под-
      // позиции) и оборвалась на лимите токенов: 40 позиций вместо 368.
      //
      // Правило: если структурный счёт по СЕТКЕ заметно больше медианы —
      // верим сетке. Это не эвристика по тексту, а прямое чтение ячеек.
      //
      // ── Ограничение «не больше чем вдвое» снято (дефект 15.11.2026) ────
      // Оно оберегало от раздутого листа, но на тендере 2159 сработало
      // против правды: сетка насчитала 262 строки в «Приложении №1 —
      // Перечень работ (Прайс)», текстовый счёт увидел 8 (цены без единиц
      // измерения), медиана дала 61. Условие 262 <= 61 × 2.5 = 152.5 не
      // выполнилось → в бюджет ушло 61 → система решила «влезает одним
      // вызовом» (36 100 токенов при пределе 46 000) → нарезки не было →
      // модель отдала 12 позиций и оборвалась на лимите.
      //
      // Сетка Excel — это ПРЯМОЕ чтение ячеек, единственный источник,
      // который не «оценивает», а считает. Занижать её нельзя: цена ошибки —
      // потерянная ведомость. Верхняя граница остаётся только от абсурда
      // (лист-простыня на десятки тысяч строк): 20000 позиций.
      if (structuredRows > finalEstimate && structuredRows <= 20000) {
        const gridBefore = finalEstimate;
        finalEstimate = structuredRows;
        estimateConflict = estimateConflict || {
          structured: structuredEst,
          text: textEstimate,
          structured_rows: structuredRows,
          applied: finalEstimate,
          reason: 'сетка Excel (' + structuredRows + ') больше медианы ('
            + gridBefore + ') — взята сетка: она читает ячейки, а не эвристику'
        };
      }
      const maxV = sorted[sorted.length - 1];
      const minV = sorted[0];
      if (minV > 0 && maxV / minV > 1.5 && !estimateConflict) {
        estimateConflict = {
          structured: structuredEst,
          text: textEstimate,
          structured_rows: structuredRows,
          applied: finalEstimate,
          reason: 'источники расходятся более чем в 1.5 раза — взята медиана'
        };
      }
    }
    return {
      rows: finalEstimate,
      estimate: finalEstimate,
      structured: structuredRows,
      estimate_conflict: estimateConflict
    };
  } catch (_) {
    // Оценка — вспомогательная: если упала, работаем без порога.
    return { rows: 0, estimate: 0 };
  }
}

/** Имя файла, по которому видно, что внутри перечень работ. */
function isPositionSourceName(name) {
  const n = String(name || '');
  return /(^|[^а-яё])(вор|тз)([^а-яё]|$)|ведомост|дефектн|объ[её]м|перечень|спецификац|техническ/i.test(n);
}

/**
 * Документ, содержимое которого — СПИСОК ПОЗИЦИЙ (а не описание требований).
 *
 * Отличие принципиальное для текстового счёта:
 *   • ВОР, ведомость объёмов, дефектная ведомость, акт, спецификация —
 *     это перечни, каждая строка = позиция;
 *   • ТЗ, техническое задание — это требования, где объёмы упоминаются
 *     в тексте («проход не менее 1,5 м»). Считать его строки позициями
 *     нельзя: ТЗ на 1500 пунктов раздувает ожидание впятеро.
 *
 * @param {string} role — роль из doc-role
 * @param {string} name — имя файла
 * @returns {boolean}
 */
function isVolumeListDoc(role, name) {
  const r = String(role || '').toLowerCase();
  // Явные перечни по роли.
  if (/vor|act|spec|ведомость|дефектн|спецификац/.test(r)) return true;
  // Роль ТЗ или «прочее» — по названию, и только если это не ТЗ.
  if (/techn|тз|техническ|задани/.test(r)) return false;
  const n = String(name || '');
  if (/техническ|тех\.?\s*зада|(^|[^а-яё])тз([^а-яё]|$)|задани/i.test(n)) return false;
  return /(^|[^а-яё])вор([^а-яё]|$)|ведомост|дефектн|перечень|спецификац/i.test(n);
}

/**
 * Подпись содержимого документа — для схлопывания копий.
 *
 * Берём названия строк таблицы (те, где есть буквы и они не служебные),
 * нормализуем и хешируем. Копия одного перечня даёт ту же подпись независимо
 * от имени файла и от того, сколько таких копий загрузили.
 *
 * ВАЖНО: только названия, без объёмов — при копировании ведомости объёмы
 * иногда правят, а перечень остаётся тем же.
 *
 * @param {string} text
 * @returns {string} подпись или '' если подписывать нечего
 */
function textSignature(text) {
  const names = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length < 6) continue;
    if (!/[а-яёa-z]{3}/i.test(line)) continue;
    if (/^(№|наименование|ед\.?\s*изм|кол-?во|количество|объ[её]м|цена|сумма|итог|всего)/i.test(line)) continue;

    // ВАЖНО: берём ТОЛЬКО текст названия, без чисел и единиц.
    //
    // Раньше сюда попадала вся строка вместе с объёмом, хотя комментарий
    // обещал обратное. Из-за этого копия ведомости с поправленными объёмами
    // (обычное дело: одну и ту же ведомость правят и присылают заново)
    // давала другую подпись, не схлопывалась, и ожидание раздувалось —
    // на четырёх копиях до 1200 при 300 реальных позициях.
    // Найдено верификатором.
    const nameOnly = line
      .split(/[|,;\t]/)
      .map((cell) => cell.trim())
      .filter((cell) => cell && /[а-яёa-z]{3}/i.test(cell))
      // Ячейка с названием — самая длинная из текстовых, без цифр.
      .filter((cell) => !/^\d+([.,]\d+)?$/.test(cell))
      .sort((a, b) => b.length - a.length)[0];
    if (!nameOnly) continue;

    const norm = nameOnly.toLowerCase().replace(/\s+/g, ' ').trim();
    if (norm.length < 6) continue;
    names.push(norm.slice(0, 80));
    if (names.length >= 12) break;
  }
  if (names.length < 3) return '';
  // Названия сортируем: копия с другим порядком строк даёт ту же подпись.
  names.sort();
  let h = 5381;
  const joined = names.join('\u0001');
  for (let i = 0; i < joined.length; i += 1) {
    h = ((h * 33) ^ joined.charCodeAt(i)) >>> 0;
  }
  return 'sig' + h.toString(36);
}

/**
 * Разбирает текст промпта обратно на блоки документов.
 *
 * docsToText склеивает документы заголовками `=== <имя> [<роль>] ===`.
 * Возвращаем [{name, role, text}], чтобы можно было отличить ВОР от ТЗ.
 */
function splitPromptBlocks(text) {
  const src = String(text || '');
  const re = /^=== (.+?)(?: \[([^\]]+)\])? ===$/gm;
  const marks = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    marks.push({ at: m.index, end: m.index + m[0].length, name: m[1], role: m[2] || null });
  }
  if (!marks.length) return [{ name: 'промпт', role: null, text: src }];

  const blocks = [];
  for (let i = 0; i < marks.length; i += 1) {
    const to = i + 1 < marks.length ? marks[i + 1].at : src.length;
    blocks.push({ name: marks[i].name, role: marks[i].role, text: src.slice(marks[i].end, to) });
  }
  return blocks;
}

/** Документ, в котором бывает перечень работ (ВОР, ведомость, акт, спецификация). */
function isPositionSourceRole(role) {
  const r = String(role || '').toLowerCase();
  // Роли из doc-role.js — ЛАТИНИЦА: vor, act, spec, estimate, vedomost, defect.
  // В регулярке были кириллические «акт»/«вор», поэтому роль `act` (акты
  // выполненных работ — их присылают чаще всего) не проходила и детектор
  // выключался.
  return /vor|act|spec|estimate|ведомость|акт|дефектн|спецификац|смет/.test(r);
}

/**
 * Подсказка по графику заездов для промпта.
 *
 * Модель читает документы сама — но если график лежит отдельным файлом или
 * таблицей, детерминированный разбор помогает не пропустить месяцы. Формат
 * человеческий: месяцы, даты, цитаты. Если ничего не нашли — так и пишем,
 * чтобы модель не считала, что подсказка есть.
 */
function formatVisitHints(hints) {
  const h = hints || {};
  const visits = Array.isArray(h.visits) ? h.visits : [];
  const months = Array.isArray(h.months) ? h.months : [];
  const lines = [];
  if (h.mode && h.mode !== 'unknown') {
    lines.push(`режим по тексту: ${h.mode === 'continuous' ? 'один непрерывный заезд' : 'несколько выездов'}`);
  }
  if (h.explicit_trip_count) lines.push(`явно указано выездов: ${h.explicit_trip_count}`);
  if (months.length) {
    const names = require('./schedule-extract');
    lines.push('месяцы в тексте: ' + months.map((m) => names.monthName(m)).join(', '));
  }
  for (const v of visits.slice(0, 12)) {
    lines.push(`- ${v.label || ''}`.trim()
      + (v.start || v.end ? ` (${[v.start, v.end].filter(Boolean).join('…')})` : '')
      + (v.quote ? ` · «${String(v.quote).slice(0, 120)}»` : ''));
  }
  if (h.continuous_signal) lines.push('признак непрерывных работ: есть (остановка / без перерыва)');
  if (!lines.length) return '(графика в тексте не найдено — определяй по документам сам)';
  return lines.join('\n');
}

function docsToText(documents, limit = 2500000) {  const list = Array.isArray(documents) ? documents : [];
  // ── Отсев мусора и копий (замечание РП 06.11.2026) ─────────────────────────
  // Раньше в промпт шли договоры, наши ТКП, шаблоны и по 5 копий одного ТЗ
  // из разных архивов: 1,3 млн символов, из них 60–70 % без объёмов.
  // Теперь назначение определяется по имени (doc-role.js), копии схлопываются
  // по отпечатку содержимого, а в промпт остаются только источники объёмов.
  const picked = docRole.selectForPrompt(list);
  lastSelection = picked;
  const items = picked.selected
    .map((d) => ({
      name: d.original_name || d.filename || d.name || 'документ',
      text: String(d.text || '').trim(),
      pr: d.doc_weight,
      role: d.doc_role,
      roleTitle: d.doc_role_title
    }))
    .filter((d) => d.text)
    .sort((a, b) => b.pr - a.pr || b.text.length - a.text.length);

  if (!items.length) return '';

  // Приоритет — не только порядок, но и ДОЛЯ лимита: документ с объёмами
  // (ВОР, ведомость) должен получить больше места, чем договор на 200 страниц.
  // Дефект 06.11: ВОР на 19 тыс. символов резался вместе со всеми, и модель
  // честно отвечала «перечень оборудования обрезан, объёмы не выводимы».
  // Веса теперь приходят из doc-role.js (5 — ВОР, 4 — ТЗ, 0 — мусор).
  const totalWeight = items.reduce((s, it) => s + (it.pr || 1), 0);
  const minPer = 1500;
  const budget = Math.max(limit, items.length * minPer);

  // ПРОХОД 1: раздаём квоты по весам.
  // ПРОХОД 2: остаток бюджета отдаём тем, кто не влез.
  // Дефект 06.11 (тендер 2138): дефектная ведомость на 100 тыс. символов
  // обрезалась до 50 тыс., хотя в бюджете лежало ещё 225 тыс. неиспользованных:
  // квоты делились поровну, и место коротких документов просто пропадало.
  // Модель недосчитывала объёмы из-за обрезки середины таблицы.
  const alloc = items.map((it) => ({ it, quota: (budget * (it.pr || 1)) / totalWeight }));
  let free = budget - alloc.reduce((s, a) => s + Math.min(a.it.text.length, a.quota), 0);

  // Нуждающиеся — от самого важного и самого длинного.
  const needy = alloc
    .filter((a) => a.it.text.length > a.quota)
    .sort((a, b) => (b.it.pr - a.it.pr) || (b.it.text.length - a.it.text.length));

  for (const a of needy) {
    if (free <= 0) break;
    const room = a.it.text.length - a.quota;
    const add = Math.min(room, Math.floor(free * 0.6));   // 60 %, чтобы хватило всем
    a.quota += add;
    free -= add;
  }
  // Второй добор: если после первого круга остались и место, и нужда.
  for (const a of needy) {
    if (free <= 0) break;
    const room = a.it.text.length - a.quota;
    if (room <= 0) continue;
    const add = Math.min(room, free);
    a.quota += add;
    free -= add;
  }

  const parts = [];
  for (const a of alloc) {
    const it = a.it;
    const head = `=== ${it.name}${it.roleTitle ? ` [${it.roleTitle}]` : ''} ===\n`;
    const room = Math.max(800, Math.floor(a.quota) - head.length);

    if (it.text.length <= room) {
      parts.push(head + it.text);
    } else {
      // Берём начало и конец: в ВОР таблица идёт с первых строк,
      // а итоги и примечания — в конце.
      const headPart = Math.floor(room * 0.75);
      const tailPart = room - headPart - 70;
      parts.push(
        head + it.text.slice(0, headPart) +
        `\n… (середина опущена, всего ${it.text.length} симв.) …\n` +
        (tailPart > 200 ? it.text.slice(-tailPart) : '')
      );
    }
  }

  return parts.join('\n\n');
}

// ── Структурный вход: таблица вместо CSV-сырья ──────────────────────────────
/**
 * ПОЧЕМУ ЭТО ОТДЕЛЬНЫЙ ПОТОК (тендер 2138, 11.11.2026)
 *
 * Ведомость «7. Форма тендерного предложения» — 675 позиций в 7 приложениях,
 * 49 периодов. В БД её текст лежит CSV-склейкой листов: 787 строк вида
 * `1,1,,теплообменник оборотной воды 2104L,1-Б,иловые отложения,...,апрель,,,,`.
 *
 * Раньше в промпт уходили ДВА представления одних и тех же данных: эта CSV-
 * простыня и блок `excel-structure.toPromptText()`. CSV доминировал по объёму
 * и выглядел «сырьём для анализа», поэтому модель вела себя как аналитик:
 * вернула 6–7 агрегатов по листам («Гидродинамическая чистка… — 1 143 958 п.м»)
 * вместо 675 строк, суммы не совпали с файлом, а периоды потерялись полностью
 * (`period: null` у всех).
 *
 * Теперь у Excel один источник — структура: колонки определены по заголовкам,
 * строка таблицы = позиция. CSV в промпт не попадает вообще.
 */
const SPREADSHEET_EXT = /\.(xlsx|xlsm|xls|csv)$/i;

/** Разобранная структура документа: WeakMap по объекту, чтобы не парсить дважды. */
const _structureCache = new WeakMap();

/** Это табличный файл (по имени или по уже готовой структуре от парсера)? */
function isSpreadsheetDoc(d) {
  if (!d || typeof d !== 'object') return false;
  if (d.structure && Array.isArray(d.structure.positions)) return true;
  const name = String(d.original_name || d.filename || d.name || '');
  return SPREADSHEET_EXT.test(name);
}

/**
 * Текст похож на выгрузку таблицы (CSV или `=== Лист ===` + CSV)?
 *
 * Нужен как дешёвый фильтр: не гонять XLSX.read по каждой .docx и по
 * псевдотаблицам вида `| 1 | Очистка | м3 | 10 |` (они идут текстовым путём).
 */
function looksLikeSpreadsheetText(text) {
  const s = String(text || '');
  if (!s) return false;
  if (/^=== .+ ===$/m.test(s)) return true;
  const lines = s.split(/\r?\n/).slice(0, 80);
  if (!lines.length) return false;
  // ── Разделитель «|» (дефект 15.11.2026, тендер 2159) ──────────────────
  // Прайс-лист из .xlsx выгружается строками «1 | Динамика | РВ-13773826 |
  // ООО Механик | ТР | Насос карбамата ВД Р-301С | июнь 2027». Запятых там
  // нет, поэтому прежняя проверка (≥2 запятых в строке) давала false, и
  // структурный разбор не запускался вовсе: `structureOf` возвращал null,
  // а модель читала 262 строки как свободный текст и путала колонки —
  // в ДВ уходило «Работы по ведомости дефектов (июнь 2027...)» вместо
  // названия оборудования.
  let pipes = 0;
  for (const ln of lines) if ((ln.match(/\|/g) || []).length >= 2) pipes += 1;
  if (pipes >= 5 && pipes / lines.length >= 0.4) return true;
  let csvish = 0;
  for (const ln of lines) if ((ln.match(/,/g) || []).length >= 2) csvish += 1;
  return csvish >= 5 && csvish / lines.length >= 0.5;
}

/** Строка структуры в формате `toPromptText` — одна табличная строка = одна позиция. */
function structureLine(it) {
  const o = it || {};
  // Номер в промпте — БЕЗ префикса листа: `structureLine` подаёт позиции
  // одной порцией, и лист там уже один. Модель копирует ровно то, что видит,
  // поэтому короткий номер (`22`) возвращается как `22` — а `applySourceGeometry`
  // находит его через хвост ключа. Префикс в промпте сбивал модель: она либо
  // дублировала его, либо обрезала, и точного совпадения не было вовсе
  // (120 позиций #2164 остались без часов заказчика).
  const noRaw = o.source_row_no != null ? String(o.source_row_no) : null;
  // ── Коллизия номеров между листами (дефект 15.11.2026, тендер 2164) ───────
  // Книга имеет три листа: «Реестр» (3 итога по котлам), «Смета для ТЗ»
  // (99 строк) и «МТР Подрядчика». Парсер квалифицирует номера листом
  // (`Смета для ТЗ#22`), чтобы они не конфликтовали. Но в промпт уходил
  // только ХВОСТ (#22), и модель, видя на стыке порций «#1…#12» из
  // «Реестра», приписывала их строкам «Сметы»: 29 позиций получили чужие
  // номера, геометрия не восстановилась, а Σ mh разошлась с документом.
  //
  // Компромисс: оставляем короткий номер (модель его не искажает), но если
  // в порции есть РАЗНЫЕ листы с одинаковым хвостом — показываем префикс.
  // Проверка в `structureLine` дешёвая: префикс есть — показываем его.
  const hasSheetPrefix = noRaw && noRaw.includes('#') && noRaw.indexOf('#') > 0;
  const noShort = noRaw
    ? (hasSheetPrefix ? noRaw.slice(noRaw.lastIndexOf('#') + 1) : noRaw)
    : null;
  return [
    // Номер строки — ПЕРВЫМ: по нему дедуп различает две одинаковые работы
    // (на 2138 «поз.101-JC» встречается дважды с объёмом 45 000 м²).
    // Без него модель вернёт две строки без признака различия.
    noShort != null ? '#' + noShort : '—',    o.name || '—',
    // Метод из ведомости: он определяет норму.
    // «ГД_трубки» и «ГМ_трубки» — разные методы одного аппарата.
    o.method_code || o.method_name || '—',
    o.volume != null ? String(o.volume) : '—',
    o.unit || '—',
    o.zone || '—',
    o.fouling || '—',
    o.period || '—',
    o.clean_count != null ? String(o.clean_count) : '—',
    // ── Геометрия аппарата ────────────────────────────────────────────────
    // Без этих трёх полей модель физически не может их вернуть: в порции она
    // видит только текст этой строки. А норма tubes.gdo/gmo/chem считает
    // ИМЕННО трубки и длину — на #2138 без них 452 позиции из 658 остались
    // без срока с ответом «Укажите число трубок» (дефект 12.11.2026).
    o.tubes != null ? String(o.tubes) : '—',
    o.length_m != null ? String(o.length_m) : '—',
    o.dn_mm != null ? String(o.dn_mm) : '—',
    o.mh != null ? String(o.mh) : '—'
  ].join(' | ');
}

/**
 * Вернуть геометрию аппарата из ИСХОДНОЙ строки ведомости.
 *
 * ── Зачем (дефект 14.11.2026, тендер 2138) ────────────────────────────────
 * Парсер Excel читает длину трубки правильно (`length_m = 6.09` из колонки
 * «Длина_трубки_мм = 6090»). Но в промпт строка уходит плоским списком, и
 * модель, видя `объём 5474.91 п.м` и `899 трубок`, «досчитывает» длину сама:
 * 5474.91 / 899 = 6.09 — арифметика верная, но она записывает в `length_m`
 * СУММАРНУЮ длину, и `normalizeLengthM` делит её на 1000 как миллиметры.
 * Итог: `length_m = 5.475` вместо `6.09`.
 *
 * Цена ошибки не косметическая: норма ГДО считает по длине трубки, поэтому
 * 314 позиций из 709 уходили в «Укажите длину трубки, м» и оставались без
 * срока, а у остальных срок был посчитан по чужой геометрии.
 *
 * Правило общее, не под тендер: любое поле, которое парсер прочитал из
 * документа, важнее того, что модель пересчитала из других полей.
 *
 * @param {object} pos — позиция от модели
 * @param {object|null} src — исходная строка парсера (chunkRowsSource[i].row)
 * @returns {object} позиция с восстановленной геометрией
 */
function restoreGeometry(pos, src) {
  if (!pos || typeof pos !== 'object' || !src || typeof src !== 'object') return pos;
  const out = Object.assign({}, pos);
  const num = (v) => (Number(v) > 0 ? Number(v) : null);

  // Длина трубки: источник — документ. Модель могла не поставить её вовсе,
  // поставить суммарную длину или пересчитать из объёма.
  const srcLen = num(src.length_m);
  if (srcLen) {
    const modelLen = num(out.length_m);
    // Суммарную длину модель отдаёт как объём/трубки делённый на 1000 —
    // признак: она не совпадает с длиной из документа.
    if (!modelLen || Math.abs(modelLen - srcLen) > 0.05) {
      out.length_m = srcLen;
      if (out.conversion_params && typeof out.conversion_params === 'object') {
        out.conversion_params.length_m = srcLen;
      }
    }
  }
  // Диаметр и число трубок — та же логика: это геометрия из паспорта/ВОР.
  const srcDn = num(src.dn_mm);
  if (srcDn && (!num(out.dn_mm) || Math.abs(num(out.dn_mm) - srcDn) > 0.5)) {
    out.dn_mm = srcDn;
    if (out.conversion_params && typeof out.conversion_params === 'object') {
      out.conversion_params.dn_mm = srcDn;
    }
  }
  const srcTubes = num(src.tubes);
  if (srcTubes && (!num(out.tubes) || Math.round(num(out.tubes)) !== Math.round(srcTubes))) {
    out.tubes = Math.round(srcTubes);
  }
  // ── Трудоёмкость заказчика (дефект 15.11.2026, тендер 2164) ────────────
  // В смете заказчика есть колонка «Трудоемкость чел.*часы». Парсер её
  // читает (`mh`), но модель НЕ переносит в ответ, хотя промпт требует:
  // на 2164 у 58 позиций часы есть в файле, а в сессии mh был undefined.
  //
  // Часы заказчика — не геометрия, но принцип тот же: величина из документа
  // важнее того, что модель решила не переносить. Это ЗАКОНЧЕННАЯ норма
  // заказчика, и калькулятор должен взять её, а не подбирать свою.
  const srcMh = num(src.mh);
  if (srcMh && !num(out.mh)) {
    out.mh = srcMh;
  }
  // Часы заказчика — ГОТОВАЯ трудоёмкость. Отдаём её сразу в
  // `labor_hours_input`/`labor_hours_source`, чтобы позиция не уходила в
  // «требуют ввода» даже если `normalizeDv` получит объект минуя парсер.
  //
  // Это важно для модели, которая не переносит `mh`: в ответе его нет, и
  // без прямой подстановки 58 позиций из 103 шли искать норму в справочнике
  // при готовых 84 260 чел·ч в документе.
  const srcMhTotal = num(src.mh);
  if (srcMhTotal) {
    if (!num(out.labor_hours_input)) out.labor_hours_input = srcMhTotal;
    if (!out.labor_hours_source) {
      out.labor_hours_source = src.mh_is_total === false ? 'document_unit' : 'document';
    }
  }
  // ── Число аппаратов из документа (18.11.2026, тендер 2170) ────────────
  // В ведомости дефектов объём записан парой «20\n1342,25»: 20 аппаратов
  // по 1342,25 м². Парсер теперь берёт объём вторым числом, а число
  // аппаратов кладёт в `apparatus_count`. Модель этого поля не видит,
  // поэтому переносим из исходной строки: без него в смете
  // `apparatus_count = 0`, и переходы, наряды и обвязка бесплатны.
  const srcApp = num(src.apparatus_count) || num(src.apparatus_qty);
  if (srcApp && !num(out.apparatus_count)) {
    out.apparatus_count = Math.round(srcApp);
  }
  return out;
}

/**
 * Наложить геометрию исходных строк ведомости на ответ модели.
 *
 * Сопоставление по `source_row_no` — номеру строки в ведомости, который
 * парсер кладёт в каждую позицию и который модель обязана перенести (он
 * идёт ПЕРВЫМ полем строки промпта). Если номера нет, позиции сопоставляются
 * по порядку — модель отдаёт их в том же порядке, что видит.
 *
 * @param {object} parsed — ответ модели
 * @param {Array<{row:object}>} sourceRows — исходные строки парсера
 * @returns {object} тот же parsed, но с восстановленной геометрией
 */
function applySourceGeometry(parsed, sourceRows) {
  if (!parsed || !Array.isArray(parsed.positions) || !parsed.positions.length) return parsed;
  const src = Array.isArray(sourceRows) ? sourceRows : [];
  if (!src.length) return parsed;

  const byNo = new Map();
  // Страховка от потери номера моделью: индекс по нормализованному имени.
  // На #2164 лист «Смета для ТЗ» даёт 99 строк, и модель иногда не переносит
  // `source_row_no` — тогда геометрия и часы заказчика терялись молча.
  const byName = new Map();
  const normName = (s) => String(s || '').toLowerCase()
    .replace(/[^а-яёa-z0-9]/g, '').slice(0, 90);
  // ── Номер без префикса листа (дефект 15.11.2026, тендер 2164) ────────────
  // Парсер квалифицирует номер листом (`Смета для ТЗ#22`), чтобы листы не
  // конфликтовали. Но модель копирует номер как «#22» или «22» — префикс
  // теряется, и точный матч не срабатывал: 120 позиций остались без mh.
  //
  // Поэтому индексируем ОБА вида: полный и хвост после последнего «#».
  // Хвост — запасной ключ: если в книге два листа с номером 22, полный
  // ключ разрешит коллизию, а хвост сработает только как fallback.
  const byNoTail = new Map();
  src.forEach((x, i) => {
    const row = x && x.row ? x.row : x;
    if (!row) return;
    const no = row.source_row_no != null ? String(row.source_row_no) : null;
    if (no) {
      byNo.set(no, row);
      const tail = no.includes('#') ? no.slice(no.lastIndexOf('#') + 1) : no;
      if (tail && !byNoTail.has(tail)) byNoTail.set(tail, row);
    }
    byNo.set('#order:' + i, row);
    const nm = normName(row.name);
    if (nm && !byName.has(nm)) byName.set(nm, row);
  });

  let fixed = 0;
  parsed.positions = parsed.positions.map((p, i) => {
    if (!p || typeof p !== 'object') return p;
    const no = p.source_row_no != null
      ? String(p.source_row_no)
      : (p.row_no != null ? String(p.row_no) : null);
    // Приоритет: полный номер → хвост номера → точное имя → порядок.
    // Хвост нужен, когда модель отбросила префикс листа; имя — когда номера
    // нет вовсе; порядок — последняя страховка.
    const noTail = no && no.includes('#') ? no.slice(no.lastIndexOf('#') + 1) : no;
    const match = (no && byNo.get(no))
      || (noTail && byNoTail.get(noTail))
      || byName.get(normName(p.name))
      || byNo.get('#order:' + i)
      || null;
    if (!match) return p;
    const next = restoreGeometry(p, match);
    if (next !== p) fixed += 1;
    return next;
  });
  if (fixed > 0) {
    parsed._geometry_restored = fixed;
  }
  return parsed;
}

/**
 * Компактный блок структуры для промпта.
 *
 * `excel-structure.toPromptText` режет список на 900 позициях и дописывает
 * служебную строку «… ещё N позиций (обрезано)». На больших ведомостях эта
 * строка оставалась в СЕРЕДИНЕ данных и прямо говорила модели, что дальше
 * ничего нет — ровно та потеря, из-за которой разбор был неполным.
 *
 * Здесь служебная пометка снимается, а остаток дописывается строками того же
 * формата: каждая строка самодостаточна, шапка ей не нужна.
 */
function structurePromptText(parsed) {
  const p = parsed || {};
  const list = Array.isArray(p.positions) ? p.positions : [];
  let text = excelStructure.toPromptText(p);
  // Снимаем пометку обрезки: она врёт, потому что ниже идёт полный хвост.
  text = text.replace(/\n?… ещё \d+ позиций \(обрезано\)/g, '');
  if (list.length > 900) {
    const tail = list.slice(900).map(structureLine).join('\n');
    text += '\n' + tail;
  }
  return text;
}

/**
 * Разбирает CSV-выгрузку листов в структуру через `excel-structure`.
 *
 * Вход — текст, который уже лежит в БД (`ocr_text`): `=== <лист> ===` плюс
 * `sheet_to_csv` этого листа. Здесь он снова превращается в сетку ячеек,
 * потому что без сетки колонки не сопоставить по заголовкам.
 */
function parseSpreadsheetText(text) {
  const src = String(text || '');
  const XLSX = require('xlsx');
  const bodies = [];
  const parts = src.split(/^=== (.+?) ===[ \t]*$/m);
  if (parts.length >= 3) {
    for (let i = 1; i < parts.length; i += 2) {
      bodies.push({ name: String(parts[i]).trim() || ('Лист' + ((i + 1) / 2)), text: parts[i + 1] || '' });
    }
  } else {
    bodies.push({ name: 'Лист1', text: src });
  }

  const wb = { SheetNames: [], Sheets: {} };
  for (const b of bodies) {
    let aoa = [];
    try {
      // ── Разделитель колонок (дефект 15.11.2026, тендер 2164) ──────────
      // `XLSX.read(type:'string')` парсит CSV и знает только `,`/`;`/`\t`.
      // Но OCR-выгрузка листов пишется через ` | ` (см. `=== Реестр ===`
      // в OCR Прил. 1,2): `sheet_to_csv` заменён на pipe при подготовке
      // текста. На запятой вся строка становилась ОДНОЙ ячейкой — заголовок
      // не находился, `parseSpreadsheetText` возвращал null, и весь разбор
      // шёл только через модель. Именно поэтому `mh` из «Трудоемкость
      // чел.*часы» не доходил до ДВ, хотя в документе был.
      //
      // Определяем разделитель по первым строкам: считаем `|`, `;`, `\t`
      // и `,` вне кавычек. Побеждает тот, что даёт стабильное число колонок
      // в большинстве строк.
      const probe = b.text.split(/\r?\n/).filter((x) => x.trim()).slice(0, 25);
      const countSep = (ch, line) => line.split(ch).length - 1;
      const scoreSep = (ch) => {
        const counts = probe.map((ln) => countSep(ch, ln)).filter((n) => n > 0);
        if (!counts.length) return 0;
        const avg = counts.reduce((s, n) => s + n, 0) / counts.length;
        const mode = counts.sort((x, y) => y - x)[0];
        // Стабильность важнее величины: `|` в тексте ТЗ встречается редко,
        // но если он есть в каждой строке таблицы — это разделитель.
        const stable = counts.filter((n) => n === mode).length / probe.length;
        return avg >= 1 ? avg * stable : 0;
      };
      const cand = [
        { ch: '|', score: scoreSep('|') },
        { ch: '\t', score: scoreSep('\t') },
        { ch: ';', score: scoreSep(';') },
        { ch: ',', score: scoreSep(',') }
      ].sort((a, b2) => b2.score - a.score);
      const sep = cand[0] && cand[0].score >= 1 ? cand[0].ch : ',';

      if (sep === '|' || sep === '\t' || sep === ';') {
        // Свой разбор: `XLSX.read` на этих разделителях ненадёжен, а
        // quoted-CSV здесь не бывает (это наш же вывод, не чужой файл).
        aoa = b.text.split(/\r?\n/)
          .map((ln) => ln.split(sep).map((c) => String(c).trim()))
          .filter((cells) => cells.some((c) => c));
      } else {
        const one = XLSX.read(b.text, { type: 'string', raw: false, cellText: true });
        const ws = one.Sheets[one.SheetNames[0]];
        aoa = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, defval: '', raw: false });
      }
    } catch (_) {
      continue;
    }
    if (!Array.isArray(aoa) || !aoa.length) continue;
    // Имя листа может повторяться в выгрузке — второй такой же не затираем.
    let name = b.name;
    let n = 2;
    while (wb.Sheets[name]) { name = `${b.name} (${n})`; n += 1; }
    wb.SheetNames.push(name);
    wb.Sheets[name] = { _aoa: aoa };
  }
  if (!wb.SheetNames.length) return null;

  // parseWorkbook ждёт объект XLSX с utils.sheet_to_json — отдаём сетку как есть.
  const shim = { utils: { sheet_to_json: (sheet) => sheet._aoa } };
  const parsed = excelStructure.parseWorkbook(shim, wb);
  return parsed && parsed.stats && parsed.stats.positions > 0 ? parsed : null;
}

/** Структура документа (или null). Кэш на объекте документа. */
function structureOf(d) {
  if (!d || typeof d !== 'object') return null;
  if (_structureCache.has(d)) return _structureCache.get(d);
  let parsed = null;
  if (d.structure && Array.isArray(d.structure.positions)) {
    parsed = d.structure;
  } else if (isSpreadsheetDoc(d)) {
    const text = String(d.text || d.ocr_text || '');
    if (looksLikeSpreadsheetText(text)) {
      try { parsed = parseSpreadsheetText(text); } catch (_) { parsed = null; }
    }
  }
  _structureCache.set(d, parsed);
  return parsed;
}

/**
 * Лист — итоговая сводка, а не перечень работ?
 *
 * ── Зачем общий хелпер (18.11.2026, тендер 2170) ──────────────────────────
 * Правило «нет объёма, но есть часы — значит сводка» стояло в ДВУХ местах
 * (`buildStructuredInput` и очередь строк `chunkRowsSource`), и оба раза
 * одинаково ошибочно: ОДНА строка с часами в шапке формы ведомости дефектов
 * («Исполнитель: Подрядчик 1 чел/час») объявляла весь лист сводкой.
 * Ведомость с реальными работами выбрасывалась из разбора.
 *
 * Сводка — это лист, где часов МНОГО (несколько строк «Итого»), а работ нет
 * вовсе. Признаки ведомости (дефектов/объёмов) отменяют вердикт: такой лист
 * всегда источник данных, даже если объём не распознан.
 *
 * @param {object} parsed — результат excel-structure
 * @returns {boolean}
 */
function isAggregateSheet(parsed) {
  const list = (parsed && Array.isArray(parsed.positions)) ? parsed.positions : [];
  if (!list.length) return false;
  const workRows = list.filter((p) => Number(p.volume) > 0 && p.unit);
  if (workRows.length > 0) return false;          // работы есть — не сводка
  const mhRows = list.filter((p) => Number(p.mh) > 0);
  // «Итого» по котлам — это несколько строк с часами и без работ.
  if (mhRows.length < 3) return false;
  // Признаки ведомости отменяют вердикт: заголовки листа и имена строк.
  const hay = list.map((p) => String(p.name || '')).join(' ').slice(0, 4000);
  if (/ведомост\w*\s+дефект|перечень\s+работ|степень\s+очистк|S\s*=\s*\d+[,.]\d+\s*м/i.test(hay)) {
    return false;
  }
  return true;
}

/**
 * Теги аппаратов, упомянутые в тексте документа: «303А», «303 Б», «поз. 1201».
 *
 * ── Зачем (дефект 18.11.2026, тендер 2170) ────────────────────────────────
 * В архиве две ведомости дефектов — на аппараты 303А и 303Б. Работа в них
 * описана ОДНИМ текстом («Песко/дробеструйная очистка… S 2½»), объём один
 * и тот же (1342,25 м²), поэтому `compareLists` видел полное совпадение
 * названий и объёмов и схлопывал документы как копии. В разборе оставалась
 * ОДНА позиция вместо двух, то есть второй аппарат терялся целиком.
 *
 * Отличие документов — в теге аппарата, а не в тексте работы. Здесь
 * собираем теги из текста и сравниваем: если у двух документов наборы
 * тегов не пересекаются, это разные аппараты, а не копии.
 *
 * @param {string} text
 * @returns {Set<string>} нормализованные теги («303А»)
 */
function apparatusTags(text) {
  const src = String(text || '').slice(0, 200000);
  const counts = new Map();
  const bump = (k) => counts.set(k, (counts.get(k) || 0) + 1);
  // «303А», «303 А», «303-А», «1201Б» — буквенный суффикс после числа.
  //
  // ── Почему буквы ограничены, а после — ЗАПРЕТ цифры ────────────────────
  // Марки стали выглядят так же: «12Х18Н10Т», «09Г2С», «20х2». Без запрета
  // цифры справа «12Х» и «10Т» становились «тегами» и ОБЩИМИ у обоих
  // документов — наборы пересекались, и 303А с 303Б снова считались копией.
  // Позиционные буквы аппаратов — А, Б, В, Г, Д, Е, Ж; Х/Н/Т/С/К в марках.
  const re = /(?:^|[^\dА-ЯЁ])(\d{2,4})\s?[-–]?\s?([АБВГДЕЖ])(?![\dА-ЯЁ])/g;
  let m;
  let guard = 0;
  while ((m = re.exec(src)) !== null && guard < 500) {
    guard += 1;
    bump(m[1] + m[2]);
  }
  // «поз. 303», «позиция 303» — теги без буквы (однотипные аппараты).
  const rePos = /(?:поз\.|позици[яи]|аппарат[ае]?)\s*№?\s*(\d{2,4})(?!\d)/gi;
  guard = 0;
  while ((m = rePos.exec(src)) !== null && guard < 500) {
    guard += 1;
    bump(m[1]);
  }
  // ── Только ПОВТОРЯЮЩИЕСЯ теги — это опознавательный знак аппарата ──────
  // В ведомости дефектов 303А тег «303А» встречается в шапке, в поле заявки
  // и в тексте, а «1000А» (кран БК-1000А) — один раз и в обоих документах
  // одинаково. Если брать все теги, общий «1000А» делал наборы
  // пересекающимися, и 303А с 303Б снова схлопывались как копии.
  const out = new Set();
  for (const [k, n] of counts) if (n >= 2) out.add(k);
  // Ни одного повтора — отдаём всё, что нашли: лучше сравнить грубее,
  // чем не сравнить вовсе.
  if (!out.size) for (const k of counts.keys()) out.add(k);
  return out;
}

/**
 * Собирает структурный вход по всем табличным документам.
 *
 * Копии одного перечня (несколько загрузок одного файла, «Форма» и «Дефектная
 * ведомость» с теми же объёмами) считаем ОДИН раз — иначе 675 строк превратятся
 * в 4050 и модель получит противоречивые данные.
 *
 * @returns {{entries:Array, text:string, rows:number, periods:number}}
 */
function buildStructuredInput(documents) {
  const list = Array.isArray(documents) ? documents : [];
  const entries = [];
  // Копии одного файла (на 2138 их по 6 штук) парсить шесть раз незачем:
  // у них то же имя и та же длина текста. Отсекаем ДО XLSX.read — иначе
  // структурный разбор становился самой долгой частью подготовки промпта.
  const seenCopies = new Set();
  for (const d of list) {
    if (!d || typeof d !== 'object') continue;
    const copyKey = String(d.original_name || d.filename || d.name || '')
      + '|' + String(d.text || d.ocr_text || '').length;
    const parsed = structureOf(d);
    if (!parsed) continue;
    // Список колонок нужен порциям: по нему модель понимает назначение
    // столбцов. Берём из первой таблицы листа.
    if (!Array.isArray(parsed.columns)) {
      const firstSheet = (parsed.sheets || []).find((s) => Array.isArray(s.columns) && s.columns.length);
      parsed.columns = firstSheet ? firstSheet.columns : [];
    }
    if (seenCopies.has(copyKey)) continue;
    seenCopies.add(copyKey);
    const name = String(d.original_name || d.filename || d.name || 'документ');
    // ── Разные аппараты — не копии (18.11.2026, тендер 2170) ─────────────
    // Ведомости на 303А и 303Б описывают одну работу одним текстом и одним
    // объёмом (1342,25 м²), поэтому все отпечатки совпадают и документы
    // схлопывались как копии. В разборе оставалась ОДНА позиция вместо двух,
    // второй аппарат терялся целиком.
    //
    // Отличие документов — тег аппарата в шапке. Считаем один раз: если у
    // двух документов наборы ПОВТОРЯЮЩИХСЯ тегов не пересекаются, это разные
    // аппараты при любом совпадении названий и объёмов.
    const tagsOf = (doc) => apparatusTags(String(doc && (doc.text || doc.ocr_text) || ''));
    const newTags = tagsOf(d);
    const dup = entries.find((e) => {
      const oldTags = e._tags || tagsOf({ text: e._text });
      if (newTags.size && oldTags.size) {
        let shared = false;
        for (const t of newTags) { if (oldTags.has(t)) { shared = true; break; } }
        if (!shared) return false;   // разные аппараты — не копия
      }
      const a = (e.parsed.positions || []).length;
      const b = (parsed.positions || []).length;
      const smaller = Math.min(a, b);
      const bigger = Math.max(a, b);
      if (!bigger) return false;
      let cmp = null;
      try { cmp = excelStructure.compareLists(e.parsed.positions, parsed.positions); } catch (_) { cmp = null; }
      // Подпись по НАЗВАНИЯМ сильнее объёмной: в «Форме» объём трубчатых
      // аппаратов посчитан из геометрии, в дефектной ведомости дан колонкой,
      // поэтому объёмы расходятся, а позиции — те же (599 общих из 601).
      // Такой перечень — копия при ЛЮБОЙ разнице размеров: ошибиться и
      // потерять настоящий перечень здесь нельзя, названия уникальны.
      if (cmp && cmp.ratio_name >= 0.9 && smaller >= 5) return true;
      // Копия одного файла — это такой же перечень: размеры отличаются на
      // единицы процентов. Сравниваем только сопоставимые по размеру.
      if (smaller / bigger >= 0.85) {
        try { return !!(cmp && cmp.sameList); } catch (_) { return false; }
      }
      // Вложенный перечень (дефектная ведомость = Прил_1) — тоже копия, но
      // ТОЛЬКО когда он большой: у маленького приложения (4–5 позиций)
      // подпись «объём+период+единица» случайно совпадает с чужими строками,
      // и потерять его молча дороже, чем продублировать несколько строк.
      if (smaller < 20) return false;
      try {
        return !!(cmp && cmp.ratio >= 0.99);
      } catch (_) { return false; }
    });
    if (dup) continue;
    // ── Агрегатная сводка — не перечень работ (дефект 15.11.2026, #2164) ──
    // Лист, где нет ни объёма, ни единицы, но есть часы/деньги — это «Итого»
    // (в книге Юнипро «Реестр» = 3 строки по котлам, 84 260 чел·ч). Модель,
    // получив такую сводку вместе с детальной сметой, либо суммирует всё
    // дважды, либо путает номера строк.
    //
    // Оставляем её в `stats` для сверки, но в промпт позиций не отдаём.
    // Само правило — общий хелпер `isAggregateSheet` (18.11.2026): раньше
    // здесь стояла своя копия, и на тендере 2170 обе копии одинаково
    // выбрасывали ведомость дефектов из-за одной строки часов в шапке.
    if (isAggregateSheet(parsed)) continue;
    entries.push({ name, parsed, _text: String(d.text || d.ocr_text || ''), _tags: newTags });
  }

  const blocks = entries.map((e) => {
    const n = Number(e.parsed.stats && e.parsed.stats.positions) || 0;
    return `=== ${e.name} — ТАБЛИЦА, разобрана по клеткам (строк ${n}) ===\n`
      + structurePromptText(e.parsed);
  });

  return {
    entries,
    text: blocks.join('\n\n'),
    rows: entries.reduce((s, e) => s + (Number(e.parsed.stats && e.parsed.stats.positions) || 0), 0),
    periods: entries.reduce((s, e) => s + (Number(e.parsed.stats && e.parsed.stats.periods) || 0), 0)
  };
}

/**
 * Текст документов БЕЗ табличных: ТЗ, письма, договоры — контекст, а не данные.
 *
 * CSV таблиц сюда не попадает: он уже превращён в структуру. Если структуру
 * разобрать не удалось (незнакомый формат), сырой текст остаётся — лучше
 * показать его с пометкой, чем потерять объёмы совсем.
 */
function freeDocsToText(documents, limit) {
  const list = (Array.isArray(documents) ? documents : []).filter((d) => {
    if (!d) return false;
    if (!isSpreadsheetDoc(d)) return true;
    const parsed = structureOf(d);
    if (!parsed) return true;   // структуру не собрали — текст нужен целиком
    // ── Пустая структура — не повод выбрасывать документ (18.11.2026) ────
    // Раньше исключение работало по факту `structureOf(d) != null`, то есть
    // достаточно было ЛЮБОЙ разобранной таблицы. На тендере 2170 структура
    // ведомости дефектов дала 3 позиции без объёма, а сама ведомость была
    // отброшена как «сводка» — и документ исчез из промпта целиком: ни в
    // структуре, ни в свободном тексте. Модель разбирала пустоту.
    //
    // Правило: исключаем из свободного текста только если структура реально
    // даёт объёмы. Иначе — оставляем текст: лучше дубль данных, чем потеря.
    const positions = Array.isArray(parsed.positions) ? parsed.positions : [];
    const withVolume = positions.filter((p) => Number(p.volume) > 0 && p.unit);
    return withVolume.length === 0;
  });
  return docsToText(list, limit);
}

/**
 * Нарезка структурного блока ПО СТРОКАМ ТАБЛИЦЫ.
 *
 * Нужна только когда расчётный ответ не влезает в предел модели (тысячи
 * позиций). Резать структуру по строкам можно точно: каждая строка
 * самодостаточна, шапка таблицы модели уже не нужна — колонки подписаны
 * в самой строке.
 */
function chunkStructureRows(structured, maxRows) {
  const out = [];
  const limit = Math.max(20, Number(maxRows) || 250);
  const entries = (structured && Array.isArray(structured.entries)) ? structured.entries : [];
  for (const e of entries) {
    const list = (e.parsed && Array.isArray(e.parsed.positions)) ? e.parsed.positions : [];
    for (let from = 0; from < list.length; from += limit) {
      const slice = list.slice(from, from + limit);
      // ── Шапка колонок в каждой порции (дефект 15.11.2026, тендер 2159) ──
      // В книге 18 листов с ОДИНАКОВЫМИ названиями колонок, но разным числом
      // столбцов. Модель, получив только строки данных, во второй порции
      // сбивалась: брала «Исполнителя» (ООО Механик) за наименование работы.
      // Первая порция работала, дальше шли «ООО Механик».
      //
      // Добавляем заголовок прямо в текст порции: он самодостаточен, и
      // модель видит назначение колонок без догадок.
      const cols = (e.parsed && Array.isArray(e.parsed.columns) && e.parsed.columns.length)
        ? e.parsed.columns
        : ['name', 'volume', 'unit', 'zone', 'fouling', 'period', 'clean_count', 'geometry'];
      const headLine = 'КОЛОНКИ: ' + cols.join(' | ');
      out.push({
        index: out.length,
        fromLine: from + 1,
        toLine: from + slice.length,
        title: `${e.name}, строки ${from + 1}–${from + slice.length}`,
        text: headLine + '\n' + slice.map(structureLine).join('\n'),
        // Строки храним отдельно: при обрыве ответа порция режется пополам
        // и повторяется (рантайм-детект предела провайдера).
        _rows: slice.map(structureLine),
        _offset: from,
        _header: headLine
      });
    }
  }
  return out;
}

/**
 * Запас по числу позиций при расчёте лимита выхода.
 *
 * `ai-call-budget` считает 50 токенов на позицию — это оценка для короткой
 * строки. У ведомости 2138 позиция длиннее (наименование, цех, отложения,
 * период), и ответ обрывался на `finish_reason=length`. 15 % запаса дают
 * 675 позициям ~43 тыс. токенов вместо 37,7 тыс.
 */
const BUDGET_POSITION_MARGIN = 1.15;

/**
 * Сколько строк давать в первой порции.
 *
 * Это СТАРТОВАЯ догадка, а не измеренная истина: размер дальше подбирается
 * по факту ответа (см. очередь строк в generateDv). Поэтому здесь достаточно
 * консервативной оценки, что одна строка занимает не больше
 * TOKENS_PER_POSITION_PORTION токенов. Если провайдер отдаёт меньше —
 * первая порция не пройдёт, и детект уменьшит её сам.
 *
 * @param {number} modelCap — предел ответа модели в токенах
 * @returns {number} стартовое число строк
 */
function budgetPortionRows(modelCap) {
  const budget = require('./ai-call-budget');
  const perRow = Number(budget.TOKENS_PER_POSITION_PORTION) || 300;
  const safe = Math.floor((Number(modelCap) || 32000) * 0.6);
  return Math.max(16, Math.floor(safe / perRow));
}
function budgetPositions(expectedRows, modelSaid) {
  const n = Math.max(Number(expectedRows) || 0, Number(modelSaid) || 0);
  if (!(n > 0)) return 0;
  return Math.ceil(n * BUDGET_POSITION_MARGIN);
}

/** Текст запроса пользователя — один и тот же во всех раундах первого вызова. */
const DV_USER_PROMPT = 'Перенеси строки таблицы в JSON ПОСТРОЧНО: одна строка = одна позиция. '
  + 'Не суммируй и не объединяй. Верни ТОЛЬКО JSON по схеме.';

/**
 * Собирает вход промпта ДВ: структура (главные данные) + свободный текст (контекст).
 *
 * Вынесено из `generateDv` отдельной функцией, чтобы тест проверял РЕАЛЬНУЮ
 * сборку промпта, а не её копию в тесте.
 *
 * @param {object} p
 * @param {Array} p.documents
 * @param {string} [p.tz_text]
 * @param {object} [p.catalog]
 * @param {string} [p.history_block]
 * @param {object} [p.visit_hints]
 * @param {string} [p.warehouse_text]
 * @param {boolean} [p.omitStructure] — не вставлять полную таблицу (режим порций:
 *   строки придут в сообщении пользователя, иначе модель видит их дважды)
 * @returns {{system:string, user:string, structureText:string, freeText:string,
 *            structured:object, tzText:string}}
 */
function buildDvPrompt(p) {
  const o = p || {};
  const catalog = o.catalog || { categories: [], rates: [] };
  const tzText = String(o.tz_text || '(ТЗ текстом не задано)').slice(0, 300000);
  const structured = buildStructuredInput(o.documents);
  const structureText = o.omitStructure
    ? '(таблица объёмов передана фрагментом в сообщении — разбирай ТОЛЬКО его)'
    : (structured.text || '(таблиц с объёмами не найдено — работай по тексту ниже)');
  const freeText = freeDocsToText(o.documents) || '(документов с текстом нет)';

  const system = promptLoader.buildPrompt('PROMPT-dv-v1.md', {
    catalog: catalogForPrompt(catalog),
    // Порядок в шаблоне: СНАЧАЛА структура (это данные для переноса),
    // потом свободный текст (контекст: ТЗ, письма, условия).
    structure_text: structureText,
    documents_text: freeText,
    tz_text: tzText,
    history_block: o.history_block || '(истории нет)',
    visit_hints: formatVisitHints(o.visit_hints),
    warehouse_text: String(o.warehouse_text || '(данных по складу нет)')
  });

  return {
    system,
    user: DV_USER_PROMPT,
    structureText,
    freeText,
    structured,
    tzText
  };
}

/**
 * Генерирует ведомость объёмов (ДВ).
 *
 * @param {object} p
 * @param {object} p.db
 * @param {object} p.aiProvider — модуль ai-provider (complete/runAgentLoop)
 * @param {string} p.tz_text
 * @param {Array}  p.documents
 * @param {string} p.history_block
 * @param {object} p.catalog — loadCatalog()
 * @returns {Promise<{ok:boolean, dv?:object, error?:string, model?:string, raw?:string}>}
 */
async function generateDv(p) {
  const o = p || {};
  const catalog = o.catalog || { categories: [], rates: [] };
  // Прогресс для SSE/UI: шаги с числами, без «думаю…».
  // Caller (stage/analyze) передаёт onProgress({step,message,pct,...}).
  const t0 = Date.now();
  const emit = (ev) => {
    if (typeof o.onProgress !== 'function') return;
    try {
      o.onProgress(Object.assign({
        type: 'progress',
        elapsed_sec: Math.round((Date.now() - t0) / 1000)
      }, ev || {}));
    } catch (_) { /* UI не должен валить разбор */ }
  };

  const docCount = Array.isArray(o.documents) ? o.documents.filter((d) => d && String(d.text || d.ocr_text || '').trim()).length : 0;

  // ── Два потока входа: структура (данные) и свободный текст (контекст) ────
  // См. комментарий у buildStructuredInput: CSV таблиц в промпт НЕ идёт.
  const prompt = buildDvPrompt({
    documents: o.documents,
    tz_text: o.tz_text,
    catalog,
    history_block: o.history_block,
    visit_hints: o.visit_hints,
    warehouse_text: o.warehouse_text
  });
  const tzText = prompt.tzText;
  const system = prompt.system;
  const structured = prompt.structured;
  const structureText = prompt.structureText;

  // ── Подписи, которые не врут (дефект 18.11.2026, тендер 2170) ─────────────
  // Было «документов с текстом — 6, ТЗ — 52 симв.». РП читал это как
  // «ТЗ прочитано на 52 символа, остальное не прочитано» и делал верный
  // вывод, что документы не разобраны. На деле 52 символа — это ПОЛЕ
  // «Описание работ» из карточки, а документы (41 171 симв.) идут отдельно.
  //
  // Теперь в одной строке видно оба числа и их природу: сколько текста
  // в документах и сколько в описании работ. Это разные вещи, и путать
  // их нельзя — цена вопроса «прочитал / не прочитал тендер».
  const docsChars = Array.isArray(o.documents)
    ? o.documents.reduce((s, d) => s + String((d && (d.text || d.ocr_text)) || '').length, 0)
    : 0;
  const tzChars = tzText.length;
  const tzIsPlaceholder = tzChars < 200;
  emit({
    step: 'prepare',
    message: `Готовлю разбор: документов — ${docCount}`
      + (docsChars > 0 ? ` (${docsChars.toLocaleString('ru-RU')} симв. текста)` : ' (текста нет)')
      + (structured.rows > 0
        ? `, таблица объёмов — ${structured.rows} строк (${structured.periods} периодов)`
        : '')
      + `, описание работ — ${tzChars.toLocaleString('ru-RU')} симв.`
      + (tzIsPlaceholder ? ' (это поле карточки, не ТЗ)' : ''),
    pct: 3,
    docs: docCount,
    docs_chars: docsChars,
    structure_rows: structured.rows,
    structure_periods: structured.periods,
    prompt_chars: system.length,
    tz_chars: tzChars
  });

  let user = prompt.user;

  // ── Сколько позиций ожидаем ────────────────────────────────────────────────
  // Детектор недобора: отличить «модель закончила» от «модель сдалась».
  // Без него один и тот же тендер давал то 1, то 353 позиции (тендер 2138).
  //
  // ── ПОЧЕМУ МОДЕЛЬ ГЛАВНЕЕ СЧЁТЧИКА ────────────────────────────────────────
  // Заказчики присылают объёмы по-разному: Excel с ведомостью, Word с
  // таблицей, иногда просто текст ТЗ без всякой таблицы. Признака «это
  // ведомость» в общем виде не существует: у одного есть колонка «Ед. изм.»,
  // у другого единица внутри имени колонки, у третьего только текст.
  //
  // Счётчик по сетке ячеек работает лишь на тех форматах, которые знает.
  // Поэтому источник истины — САМА МОДЕЛЬ: она читает документы любого вида
  // и в поле source_positions_count сообщает, сколько строк-позиций увидела.
  //
  // Счётчик остаётся как СТРАХОВКА: если модель назвала меньше, чем видит
  // сетка, берём большее — так модель не сможет «не заметить» половину
  // таблицы. Если модель назвала число, берём его: она видит документ целиком.
  const expected = estimateExpectedForSelection(o.documents);
  const expectedMin = expected.estimate;
  const expectedRows = expected.rows;
  emit({
    step: 'expect',
    message: expectedRows > 0
      ? `Ориентир по документам: ~${expectedRows} строк перечня (оценка сетки).`
      : 'Сетка не нашла таблицу объёмов — ориентир даст модель по тексту.',
    pct: 8,
    expected_rows: expectedRows,
    expected_min: expectedMin
  });
  // Заполняется из первого ответа модели (source_positions_count).
  let modelSaidPositions = 0;
  // Повторы при пустом ответе провайдера в доборе (дефект 15.11.2026,
  // тендер 2159: раунд 2 вернул 1 символ, разбор встал на 12 из 262).
  let retryEmpty = 0;

  const MAX_ROUNDS = 8;
  // Счётчики рантайм-детекта предела провайдера: сколько раз пришлось
  // дробить порцию и сколько строк в итоге не разобралось. Объявлены здесь,
  // а не внутри ветки порций: уходят в отчёт, чтобы неполнота была видна.
  let shrinks = 0;
  let heldRows = 0;
  // Минимальный прирост новых позиций за раунд, при котором добор продолжается.
  // ВАЖНО: абсолютная константа, а не доля от ожидания. Порог, зависящий от
  // размера ведомости, нарушает монотонность: крупная ведомость обрывала бы
  // добор раньше мелкой при том же ответе модели.
  const MIN_GROWTH_PER_ROUND = 10;
  const allPositions = [];
  let firstDv = null;
  let lastRaw = '';
  let totalUsage = { inputTokens: 0, outputTokens: 0 };
  let salvaged = false;
  let usedModel = null;
  let usedProvider = null;
  let rounds = 0;
  // Прирост последнего раунда — нужен снаружи цикла, чтобы отличить
  // «модель закончила» от «мы остановились по лимиту раундов».
  let lastAdded = 0;
  let truncatedByLength = false;
  // Обрезка в ПОСЛЕДНЕМ раунде — именно она означает, что разбор оборван.
  let lastTruncated = false;

  // ── Нарезка: по СТРОКАМ СТРУКТУРЫ, а не по символам CSV ─────────────────
  // Режем всегда, когда расчётный ответ не влезает в ФАКТИЧЕСКИЙ предел
  // провайдера. Раньше здесь предполагалось 128k «по паспорту модели»,
  // поэтому 673 позиции считались влезающими одним вызовом, нарезка не
  // включалась, и модель обрывалась на 115 позициях (прод, 12.11.2026).
  //
  // CSV (`countableText`) больше не участвует: он в промпт не идёт, и
  // нарезка по нему давала порции, которых в промпте нет.
  const chunker = require('./dv-chunker');
  const budget = require('./ai-call-budget');
  const callPlan = budget.planCall({
    expectedPositions: budgetPositions(expectedRows, modelSaidPositions),
    // Считаем ОБЪЁМ ПРОМПТА, а не CSV: именно он уходит в контекст.
    chars: system.length + user.length,
    model: o.model
  });
  // ── Порция: размер НЕ угадывается, а подбирается по ответу ────────────────  // Раньше здесь стояла константа «330 токенов на позицию», снятая с ОДНОГО
  // тендера (#2138). Это плохо: смена модели, провайдера или формата позиции
  // делала её ложью, и разбор снова начинал терять данные — тихо.
  //
  // Теперь размер подбирается на ходу:
  //   • старт — консервативный (мелкая порция почти всегда проходит);
  //   • ответ прошёл — размер РАСТЁТ (до двух раз), чтобы не гонять сотни
  //     вызовов на большой ведомости;
  //   • ответ оборван (stop=length) или JSON битый — размер делится вдвое;
  //   • итоговый размер закрепляется и попадает в отчёт.
  // Так предел провайдера выясняется по факту, а не берётся из паспорта.
  // ── Стартовая порция: консервативно (дефект 15.11.2026) ──────────────────
  // Было до 120 строк (при пределе 46 000 токенов получалось 92). На #2164
  // такая порция вернула 55 позиций из 92 — 60%. Мелкая порция почти всегда
  // проходит целиком, а лишние вызовы дешевле потерь данных.
  const startRowsPerChunk = Math.max(20, Math.min(60,
    Math.floor(budgetPortionRows(callPlan.output.modelCap))));
  // ── Чанки считаем ДИНАМИЧЕСКИ, а не один раз вперёд ──────────────────────
  // Размер порции подбирается по ответу модели (см. цикл ниже), поэтому
  // список кусков строится не заранее, а по мере надобности: берём очередные
  // `rowsPerChunk` строк из ещё не разобранного остатка.
  const chunkRowsSource = (() => {
    const entries = (structured && Array.isArray(structured.entries)) ? structured.entries : [];

    // ── Агрегатный лист не даёт позиций (дефект 15.11.2026, тендер 2164) ──
    // В книге три листа: «Реестр» (3 ИТОГА по котлам: 28 354 / 28 079 /
    // 27 826 чел·ч), «Смета для ТЗ» (99 подробных строк) и «МТР Подрядчика».
    //
    // «Реестр» — сводка, а не работы. Если отдавать его модели, она либо
    // разбирает его как позиции (утраивая объём), либо приписывает его
    // номера 1–3 строкам «Сметы» — и геометрия не восстанавливается.
    // На #2164 модель сослалась на номера 1..12 из сводки: 29 позиций
    // получили чужие номера, а Σ mh разошлась с документом.
    //
    // Само правило — общий хелпер (18.11.2026): здесь стояла его копия,
    // и на 2170 обе одинаково выбрасывали ведомость дефектов.
    const all = [];
    for (const e of entries) {
      if (isAggregateSheet(e.parsed)) continue;
      const list = (e.parsed && Array.isArray(e.parsed.positions)) ? e.parsed.positions : [];
      for (const p of list) all.push({ row: p, entry: e });
    }
    return all;
  })();
  let rowsPerChunk = startRowsPerChunk;
  // ── Ограничение времени на один вызов добора ─────────────────────────────
  // Провайдер (routerai) периодически «висит» на длинных ответах: стрим
  // открыт, токены не идут, и без своего таймаута ждём до 30 минут
  // (600 с × 3 для стрима в ai-provider). За ночь это съедало весь прогон.
  //
  // Добор — вспомогательная операция: если он не ответил за 4 минуты,
  // идём дальше. Потерянные строки попадут в `heldRows`, а не подвесят
  // ведомость. Увеличивается переменной окружения при необходимости.
  const GHOST_CALL_MS = Math.max(60000,
    Number(process.env.MIMIR_CHUNK_CALL_MS) || 240000);
  const withGhostTimeout = (promise, ms, label) => Promise.race([
    promise,
    new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error(
        `${label}: провайдер не ответил за ${Math.round(ms / 1000)} с — пропускаю`
      )), ms);
      if (t && typeof t.unref === 'function') t.unref();
    })
  ]);
  // Порции нужны, когда ответ не влезает И строк в ведомости больше, чем
  // помещается в одну порцию. Оба условия обязательны: иначе одна порция
  // равна всей ведомости, и режим порций не нужен.
  const useChunks = callPlan.chunk && chunkRowsSource.length > rowsPerChunk;
  if (!callPlan.chunk) {
    emit({
      step: 'single_call',
      message: `Ведомость влезает одним вызовом: ~${callPlan.output.needed} токенов ответа `
        + `при пределе ${callPlan.output.modelCap}.`
        + (callPlan.output.modelCap >= callPlan.output.needed
          ? ' Без нарезки — значит без потерь на стыках.'
          : ''),
      pct: 12,
      single_call: true,
      needed_tokens: callPlan.output.needed,
      model_cap: callPlan.output.modelCap
    });
  } else if (callPlan.chunk) {
    emit({
      step: 'chunk_plan',
      message: `Нужна нарезка: ${callPlan.reason}.`,
      pct: 12,
      chunk_reason: callPlan.reason
    });
  }

  if (useChunks) {
    // Полная таблица в системном промпте + строки порции в сообщении = модель
    // видит одни и те же данные дважды и путается, из какой части брать.
    // Поэтому для режима порций системный промпт собирается БЕЗ полной таблицы.
    const chunkPrompt = buildDvPrompt({
      documents: o.documents,
      tz_text: o.tz_text,
      catalog,
      history_block: o.history_block,
      visit_hints: o.visit_hints,
      warehouse_text: o.warehouse_text,
      omitStructure: true
    });
    const chunkSystem = chunkPrompt.system;
    emit({
      step: 'chunks',
      message: `Большая ведомость: разбираю порциями по строкам таблицы. `
        + `Размер порции подбираю по ответу модели (старт ${rowsPerChunk} строк).`,
      pct: 12,
      structure_rows: structured.rows,
      rows_per_chunk: rowsPerChunk
    });

    // ── Очередь строк: размер порции подбирается по ответу ────────────────
    // Не режем заранее: строки берутся из остатка текущим `rowsPerChunk`.
    //   • ответ прошёл — размер растёт (до двух раз), чтобы не гонять
    //     сотни вызовов на большой ведомости;
    //   • оборван (stop=length) или JSON битый — пополам и повтор;
    //   • мельче MIN_PORTION строк не дробим: честно пишем в потери.
    const MIN_PORTION = 8;
    const perChunk = [];
    let cursor = 0;
    let chunkNo = 0;
    let guardTotal = 0;
    let growUps = 0;
    // Бюджет доборов: 12 переспросов на ведомость. Каждый стоит один вызов,
    // поэтому ограничиваем — иначе на «жадной» модели пойдём в бесконечность.
    let retriesLeft = 12;

    while (cursor < chunkRowsSource.length && guardTotal < 200) {
      guardTotal += 1;
      chunkNo += 1;
      const slice = chunkRowsSource.slice(cursor, cursor + rowsPerChunk);
      const fromLine = cursor + 1;
      const toLine = cursor + slice.length;
      const rows = slice.map((x) => structureLine(x.row));
      const chunkPct = 12 + Math.round((cursor / Math.max(chunkRowsSource.length, 1)) * 55);

      emit({
        step: 'chunk_wait',
        message: `Порция ${chunkNo}: строки ${fromLine}–${toLine} (${rows.length}) — жду модель…`,
        pct: chunkPct,
        chunk: chunkNo,
        rows: rows.length,
        rows_per_chunk: rowsPerChunk,
        positions: allPositions.length
      });

      const text = rows.join('\n');
      const outLimit = Math.min(64000, Math.max(16000,
        budget.outputLimit({
          expectedPositions: Math.ceil(rows.length * BUDGET_POSITION_MARGIN),
          model: o.model
        }).limit));

      let res = null;
      try {
        res = await completeOrStream(o.aiProvider, {
          system: chunkSystem,
          messages: [{
            role: 'user',
            content: `Перенеси ВСЕ строки этой порции таблицы в JSON — по одной позиции на строку. `
              + `Ничего не суммируй, ничего не пропускай. Порция: строки ${fromLine}–${toLine}.\n\n`
              + text
          }],
          maxTokens: outLimit,
          temperature: 0,
          expectJson: true,
          reasoning: { enabled: false },
          model: o.model
        }, typeof o.onProgress === 'function' ? emit : null, {
          pct: chunkPct,
          label: `порция ${chunkNo}`
        });
      } catch (e) {
        emit({
          step: 'chunk_fail',
          message: `Порция ${chunkNo} не ответила: ${String(e.message || '').slice(0, 80)}`,
          chunk: chunkNo
        });
        res = null;
      }

      const stopReason = String((res && res.stopReason) || '').toLowerCase();
      const truncated = stopReason === 'length' || stopReason === 'max_tokens';
      const parsed = res ? safeJson(res.text) : null;

      if (truncated || !parsed) {
        if (rows.length > MIN_PORTION) {
          // Делим пополам и пробуем тот же участок снова — курсор НЕ двигаем.
          rowsPerChunk = Math.max(MIN_PORTION, Math.floor(rows.length / 2));
          shrinks += 1;
          emit({
            step: 'chunk_shrink',
            message: `Порция ${chunkNo}: ответ оборван (${truncated ? 'stop=length' : 'JSON не собрался'}) — `
              + `уменьшаю до ${rowsPerChunk} строк и повторяю.`,
            pct: chunkPct,
            chunk: chunkNo,
            rows: rows.length,
            rows_per_chunk: rowsPerChunk,
            shrinks
          });
          continue;
        }
        // Мельче некуда — строки честно считаем потерянными и идём дальше.
        heldRows += rows.length;
        cursor += rows.length;
        emit({
          step: 'chunk_lost_rows',
          message: `Порция ${chunkNo}: ${rows.length} строк не разобралось даже по ${rows.length} — `
            + `попадут в предупреждения.`,
          chunk: chunkNo,
          rows: rows.length
        });
        continue;
      }

      // Успех: позиции в котёл, курсор двигаем, размер порции растёт.
      // Геометрия (длина трубки, Ø, число трубок) восстанавливается из
      // исходной строки ведомости: модель пересчитывает длину из объёма и
      // попадает в суммарную, из-за чего норма ГДО не срабатывает.
      const dvPart = stages.normalizeDv(applySourceGeometry(parsed, slice), catalog);
      if (!firstDv) firstDv = dvPart;
      perChunk.push(dvPart.positions || []);
      const got = (dvPart.positions || []).length;
      heldRows += Math.max(0, rows.length - got);
      const said = Number(parsed.source_positions_count);
      if (Number.isFinite(said) && said > 0) modelSaidPositions += Math.round(said);
      cursor += rows.length;

      const interim = chunker.mergeChunkPositions(perChunk);
      emit({
        step: 'chunk_done',
        message: `Порция ${chunkNo}: +${got} поз. Собрано ${interim.length}.`,
        pct: 12 + Math.round((cursor / Math.max(chunkRowsSource.length, 1)) * 55),
        chunk: chunkNo,
        rows: rows.length,
        rows_per_chunk: rowsPerChunk,
        positions: interim.length,
        chunk_positions: got
      });

      // Рост порции: ТОЛЬКО пока ответ полный.
      //
      // ── Почему это важно (2138, 14.11.2026) ────────────────────────────
      // Раньше размер рос вдвое-втрое (92 → 184 → 250) после каждого
      // успешного ответа. Замер: при порции 92 строк модель отдавала ~80%
      // строк, при 250 — уже ~55%. Условие «ответ прошёл» проверяло только
      // синтаксис JSON, а не полноту, поэтому порция росла вплоть до
      // момента, когда модель начинала терять половину строк. Итог: 710
      // строк передано, 472 позиции получено.
      //
      // Теперь растить можно, только пока каждая порция возвращает почти
      // ── Размер порции: растим только на полном ответе, режем на недоборе ──
      //
      // ── Почему режем (дефект 15.11.2026, тендер 2164) ────────────────────
      // Раньше при недоборе порция просто ЗАМОРАЖИВАЛАСЬ: «недобор больше
      // 10% — размер не растёт». Но не уменьшался тоже. На #2164 старт 92
      // строки дал 55 позиций (60%), и все следующие порции шли по 92 —
      // итого 66 из 103 позиций, треть ведомости потеряна.
      //
      // Правильно: недобор — признак, что порция ВЕЛИКА для этой модели и
      // этого формата. Уменьшаем её, чтобы следующая порция вернулась
      // полнее. Рост — только при почти полном ответе.
      const rowFill = rows.length > 0 ? got / rows.length : 1;
      const left = chunkRowsSource.length - cursor;

      // ── Добор непокрытых строк (дефект 15.11.2026, тендер 2164) ─────────
      // Модель на порции 39 строк вернула 17 (44%), порция считалась
      // «успешной», курсор уходил на 39 — и 22 строки исчезали навсегда.
      // Итог: 61 позиция из 103, хотя все данные были в файле.
      //
      // Раньше уменьшение порции помогало только СЛЕДУЮЩИМ порциям: уже
      // пропущенный остаток никто не добирал. Теперь при существенном
      // недоборе переспрашиваем именно непокрытые строки — с явным списком
      // номеров, чтобы модель их не «оптимизировала».
      if (rowFill < 0.9 && got > 0 && retriesLeft > 0) {
        const gotNos = new Set(
          (dvPart.positions || []).map((p) => String(p.source_row_no || '')).filter(Boolean)
        );
        let missing = slice.filter((x) => {
          const no = x && x.row && x.row.source_row_no != null
            ? String(x.row.source_row_no) : null;
          return no && !gotNos.has(no);
        });
        // Модель могла не переносить номера — тогда не угадываем, какие
        // строки пропущены: берём хвост порции после `got` позиций.
        if (!missing.length && got < slice.length) {
          missing = slice.slice(got);
        }
        if (missing.length) {
          retriesLeft -= 1;
          emit({
            step: 'chunk_retry_missing',
            message: `Порция ${chunkNo}: не хватает ${missing.length} строк `
              + `(вернулось ${got} из ${rows.length}) — переспрашиваю остаток.`,
            pct: chunkPct,
            chunk: chunkNo,
            missing: missing.length,
            retries_left: retriesLeft
          });
          const missingText = missing.map((x) => structureLine(x.row)).join('\n');
          try {
            const res2 = await withGhostTimeout(completeOrStream(o.aiProvider, {
              system: chunkSystem,
              messages: [{
                role: 'user',
                content: `Эти строки ведомости НЕ попали в предыдущий ответ. `
                  + `Перенеси их ВСЕ, по одной позиции на строку, ничего не пропуская.\n\n`
                  + missingText
              }],
              maxTokens: outLimit,
              temperature: 0,
              expectJson: true,
              reasoning: { enabled: false },
              model: o.model
            }, typeof o.onProgress === 'function' ? emit : null, {
              pct: chunkPct, label: `порция ${chunkNo} (добор)`
            }), GHOST_CALL_MS, `порция ${chunkNo} добор`);
            const parsed2 = res2 ? safeJson(res2.text) : null;
            if (parsed2 && Array.isArray(parsed2.positions) && parsed2.positions.length) {
              const dvPart2 = stages.normalizeDv(applySourceGeometry(parsed2, missing), catalog);
              const got2 = (dvPart2.positions || []).length;
              perChunk.push(dvPart2.positions || []);
              heldRows = Math.max(0, heldRows - got2);
              emit({
                step: 'chunk_retry_done',
                message: `Порция ${chunkNo}: добор дал +${got2} поз.`,
                pct: chunkPct, chunk: chunkNo, chunk_positions: got2
              });
            }
          } catch (retryErr) {
            emit({
              step: 'chunk_retry_fail',
              message: `Порция ${chunkNo}: добор не ответил (${String(retryErr.message || '').slice(0, 60)}).`,
              chunk: chunkNo
            });
          }
        }
      }

      if (rowFill >= 0.9) {
        // Ответ почти полный — можно расти, чтобы не гонять сотни вызовов.
        if (left > rowsPerChunk && growUps < 3 && rowsPerChunk < 250) {
          rowsPerChunk = Math.min(250, Math.floor(rowsPerChunk * 2));
          growUps += 1;
          emit({
            step: 'chunk_grow',
            message: `Ответ прошёл — увеличиваю порцию до ${rowsPerChunk} строк.`,
            pct: chunkPct,
            rows_per_chunk: rowsPerChunk
          });
        }
      } else if (rowFill < 0.85 && rowsPerChunk > MIN_PORTION && shrinks < 6) {
        // Недобор: порция велика. Уменьшаем — иначе теряем строки в каждой
        // порции до конца ведомости.
        const smaller = Math.max(MIN_PORTION, Math.floor(rowsPerChunk * 0.65));
        if (smaller < rowsPerChunk) {
          rowsPerChunk = smaller;
          shrinks += 1;
          emit({
            step: 'chunk_shrink',
            message: `Порция ${chunkNo}: вернулось ${got} из ${rows.length} `
              + `(${Math.round(rowFill * 100)}%) — уменьшаю до ${rowsPerChunk} строк, `
              + `чтобы докрутить остаток ведомости полнее.`,
            pct: chunkPct,
            chunk: chunkNo,
            rows: rows.length,
            rows_per_chunk: rowsPerChunk,
            shrinks
          });
        }
      }
    }
    rounds += chunkNo;

    // ── Финальный добор непокрытых строк (дефект 15.11.2026, тендер 2164) ──
    // Внутри порции добор срабатывает ОДИН раз. Если модель вернула 2 из 4
    // и остаток снова не покрыт, эти строки терялись: склейка показывала
    // 79 из 103, и ничто больше их не добирало.
    //
    // Здесь сверяем ВСЕ номера ведомости с полученными и добираем то, чего
    // нет. Это последний рубеж: пока позиций меньше, позиция не потеряна.
    try {
      const gotNos = new Set(
        perChunk.flat().map((p) => String(p.source_row_no || '')).filter(Boolean)
      );
      let uncovered = chunkRowsSource.filter((x) => {
        const no = x && x.row && x.row.source_row_no != null
          ? String(x.row.source_row_no) : null;
        return no && !gotNos.has(no);
      });
      let sweep = 0;
      while (uncovered.length && sweep < 6 && retriesLeft > 0) {
        sweep += 1;
        retriesLeft -= 1;
        emit({
          step: 'sweep_missing',
          message: `Добор остатка: не хватает ${uncovered.length} строк `
            + `(проход ${sweep}/6) — переспрашиваю.`,
          pct: 62,
          missing: uncovered.length
        });
        const missingText = uncovered.map((x) => structureLine(x.row)).join('\n');
        const outLim = Math.min(64000, Math.max(16000,
          budget.outputLimit({ expectedPositions: uncovered.length + 4, model: o.model }).limit));
        let parsed3 = null;
        try {
          const res3 = await withGhostTimeout(completeOrStream(o.aiProvider, {
            system: chunkSystem,
            messages: [{
              role: 'user',
              content: `Перенеси ВСЕ строки этого списка в JSON — по одной позиции на строку. `
                + `Ничего не пропускай и не суммируй.\n\n` + missingText
            }],
            maxTokens: outLim, temperature: 0,
            expectJson: true, reasoning: { enabled: false }, model: o.model
          }, typeof o.onProgress === 'function' ? emit : null, {
            pct: 62, label: `добор остатка ${sweep}`
          }), GHOST_CALL_MS, `добор остатка ${sweep}`);
          parsed3 = res3 ? safeJson(res3.text) : null;
        } catch (_) { parsed3 = null; }
        if (!parsed3 || !Array.isArray(parsed3.positions) || !parsed3.positions.length) break;
        const dv3 = stages.normalizeDv(applySourceGeometry(parsed3, uncovered), catalog);
        const got3 = (dv3.positions || []).length;
        perChunk.push(dv3.positions || []);
        emit({
          step: 'sweep_done',
          message: `Добор остатка: +${got3} поз.`,
          pct: 63, chunk_positions: got3
        });
        // Пересчитываем непокрытые: если модель снова вернула не всё,
        // следующий проход возьмёт остаток. Без прогресса — выходим.
        const nowNos = new Set(perChunk.flat()
          .map((p) => String(p.source_row_no || '')).filter(Boolean));
        const before = uncovered.length;
        uncovered = uncovered.filter((x) => {
          const no = x && x.row && x.row.source_row_no != null
            ? String(x.row.source_row_no) : null;
          return no && !nowNos.has(no);
        });
        if (uncovered.length >= before) break;   // модель не продвинулась
      }      if (uncovered.length) {
        emit({
          step: 'sweep_left',
          message: `Осталось ${uncovered.length} строк без позиции — они уйдут в предупреждения.`,
          pct: 63, missing: uncovered.length
        });
        heldRows += uncovered.length;
      }
    } catch (sweepErr) {
      emit({ step: 'sweep_fail', message: `Добор остатка не удался: ${String(sweepErr.message || '').slice(0, 60)}` });
    }

    // Склейка с удалением повторов на стыках порций.
    allPositions.push(...chunker.mergeChunkPositions(perChunk));
    lastAdded = allPositions.length;
    emit({
      step: 'chunks_merged',
      message: `Склеил порции: ${allPositions.length} уникальных позиций.`,
      pct: 70,
      positions: allPositions.length
    });
  }

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    // ── Когда обычный цикл не нужен ────────────────────────────────────────
    // Раньше стояло `if (useChunks && allPositions.length) break;` — то есть
    // ЛЮБОЕ непустое число позиций после порций считалось полным ответом.
    // На 2138 порции дали 470 из 673, и 203 строки просто не добирались:
    // каждая порция возвращает меньше строк, чем видит (модель экономит),
    // а добрать их было нечем.
    //
    // Теперь выходим только если набрали ориентир (или модель назвала своё
    // число, и мы его достигли). Иначе идём в добор как обычно.
    if (useChunks && allPositions.length) {
      const target = Math.max(modelSaidPositions || 0, expectedRows || 0);
      const enough = target > 0 && allPositions.length >= target * 0.95;
      if (enough) break;
      // Не хватает — продолжаем добор. Ниже цикл попросит модель продолжить.
    }
    emit({
      step: 'round_wait',
      message: round === 0
        ? 'Отправил ведомость в модель — жду полный JSON (это может занять несколько минут)…'
        : `Добор раунд ${round + 1}/${MAX_ROUNDS}: уже ${allPositions.length} поз., прошу продолжить…`,
      pct: 15 + Math.min(50, round * 8),
      round: round + 1,
      rounds_max: MAX_ROUNDS,
      positions: allPositions.length
    });
    let res;
    const outLimit = budget.outputLimit({
      // Запас 15 %: у ведомости позиция длиннее, чем 50 токенов из оценки
      // ai-call-budget, и без запаса ответ обрывался по length.
      expectedPositions: budgetPositions(expectedRows, modelSaidPositions),
      model: o.model
    }).limit;
    try {
      // Стрим токенов, когда есть onProgress: UI видит прирост JSON, а не
      // минуты тишины на «15% жду». Без onProgress — прежний complete().
      res = await completeOrStream(o.aiProvider, {
        system,
        messages: [{ role: 'user', content: user }],
        maxTokens: outLimit,
        temperature: 0,
        responseFormat: { type: 'json_object' },
        reasoning: { enabled: false },
        model: o.model
      }, typeof o.onProgress === 'function' ? emit : null, {
        pct: 15 + Math.min(50, round * 8),
        label: `раунд ${round + 1}`
      });
    } catch (e) {
      emit({ step: 'error', message: 'Модель недоступна: ' + e.message, pct: null });
      return { ok: false, error: 'Модель недоступна: ' + e.message };
    }
    rounds += 1;
    if (res && res.model) usedModel = res.model;
    if (res && res.provider) usedProvider = res.provider;

    if (res && res.usage) {
      totalUsage.inputTokens += Number(res.usage.inputTokens) || 0;
      totalUsage.outputTokens += Number(res.usage.outputTokens) || 0;
    }
    lastRaw = String((res && res.text) || '');

    // Обрезка по лимиту токенов определяется по finish_reason, а не догадкой
    // по падению JSON.parse: при коротком ответе парсинг проходит, и обрезка
    // оставалась незамеченной.
    // OpenAI отдаёт 'length', Anthropic — 'max_tokens'. Учитываем оба.
    const reason = String((res && res.stopReason) || '').toLowerCase();
    const finishedByLength = reason === 'length' || reason === 'max_tokens';
    if (finishedByLength) truncatedByLength = true;

    const parsed = safeJson(lastRaw);
    if (!parsed) {
      // ── Пустой ответ в ДОБОРЕ — провайдер завис, повторяем (15.11.2026) ──
      // На тендере 2159 (63 документа, 262 строки ведомости) добор вернул
      // 1 символ вместо JSON, и разбор остановился на 12 позициях из 262.
      // Один пустой ответ не значит «продолжать нечего»: это сбой потока.
      // Просим ещё раз (до 2 попыток), и только потом выходим.
      if (firstDv && retryEmpty < 2) {
        retryEmpty += 1;
        emit({
          step: 'round_retry',
          message: `Пустой ответ провайдера — повтор (${retryEmpty}/2)`,
          round: round + 1
        });
        continue;
      }
      // Первый круг без разбора JSON — это провал. Дальше — обрываем добор.
      if (!firstDv) {
        return {
          ok: false,
          error: 'Модель вернула ответ не по схеме — попробуйте ещё раз',
          raw: lastRaw.slice(0, 500)
        };
      }
      break;
    }

    const dvRound = stages.normalizeDv(applySourceGeometry(parsed, chunkRowsSource), catalog);
    if (!firstDv) firstDv = dvRound;

    // Сколько позиций модель САМА увидела в документах. Берём из первого
    // ответа: дальше она отдаёт только продолжение и счётчика не повторяет.
    if (!modelSaidPositions) {
      const said = Number(parsed.source_positions_count);
      if (Number.isFinite(said) && said > 0) modelSaidPositions = Math.round(said);
    }

    // ── Дедупликация ────────────────────────────────────────────────────────
    // Дефект 07.11: при доборе модель начинала ведомость заново, и одна и та
    // же строка повторялась до 39 раз (тендер 2138: 224 лишние позиции из 364).
    // Сравниваем по отпечатку «название + объём + единица»: разные аппараты
    // с одинаковым объёмом различаются названием, а настоящий повтор — нет.
    const seen = new Set(allPositions.map(dupKey));
    // ── Уникальные id и в доборе ────────────────────────────────────────────
    // Модель нумерует с `p1` в каждом раунде. Без перенумерации позиции
    // добора совпадают по id с позициями раунда 1, и всё, что связывает
    // данные по id (план → заезды → смета), склеивает разные работы.
    const usedIds = new Set(allPositions.map((x) => String(x && x.id)).filter(Boolean));
    const assignId = (base) => {
      const stem = String(base || 'p');
      if (!usedIds.has(stem)) { usedIds.add(stem); return stem; }
      let n = 1;
      let cand = stem + '_' + n;
      while (usedIds.has(cand)) { n += 1; cand = stem + '_' + n; }
      usedIds.add(cand);
      return cand;
    };
    let added = 0;
    for (const p of (dvRound.positions || [])) {
      const k = dupKey(p);
      if (seen.has(k)) continue;
      seen.add(k);
      allPositions.push(Object.assign({}, p, { id: assignId(p.id) }));
      added += 1;
    }
    const got = added;
    lastAdded = added;
    {
      const orient = Math.max(modelSaidPositions || 0, expectedRows || 0);
      emit({
        step: 'round_done',
        message: `Раунд ${round + 1}: +${added} новых (всего ${allPositions.length}`
          + (orient ? `, ориентир ${orient}` : '')
          + ')'
          + (finishedByLength ? ' — ответ обрезан, буду добирать' : ''),
        pct: 20 + Math.min(55, Math.round((allPositions.length / Math.max(orient || allPositions.length || 1, 1)) * 55)),
        round: round + 1,
        positions: allPositions.length,
        added,
        truncated: !!finishedByLength,
        model_said: modelSaidPositions || null,
        expected_rows: expectedRows || null
      });
    }

    // ── Условие выхода: полнота, а не «ответ валиден» ────────────────────
    // Дефект 07.11: раньше выход был по `!parsed._salvaged`, то есть валидный
    // JSON с одной позицией принимался как полный ответ. Теперь сравниваем
    // с ожидаемым числом позиций, посчитанным по документам, которые модель
    // реально видела.
    //
    // ВАЖНО: если ожидание неизвестно (expectedMin = 0 — в тендере только ТЗ
    // без перечня работ), порог не применяется вообще. Иначе добор шёл бы
    // всегда: продолжать нечего, а модель возвращала бы хвост первого ответа
    // и плодила фантомные позиции без объёма.
    const wasTruncated = parsed._salvaged || finishedByLength;
    if (wasTruncated) salvaged = true;
    // Обрезка отслеживается по ПОСЛЕДНЕМУ раунду: если модель в итоге закрыла
    // массив (stop), разбор полный, даже если середина была обрезана.
    lastTruncated = wasTruncated;

    const validCount = countValidPositions(allPositions);

    // ── Решение о продолжении ───────────────────────────────────────────
    // ВАЖНО (найдено верификатором): выход был заперт внутри `if (!wasTruncated)`,
    // поэтому при обрезке цикл шёл до 8 раундов даже когда:
    //   • ожидание неизвестно (expectedMin = 0, в тендере только ТЗ) —
    //     продолжать нечего, модель возвращала хвост первого ответа;
    //   • позиций уже достаточно — лишние раунды стоили по 64k токенов.
    //
    // Правильный порядок: сначала решаем, НУЖЕН ли ещё добор, и только потом
    // смотрим, есть ли что добавлять.

    // Ожидание неизвестно — сравнивать не с чем, выходим после первого разбора.
    if (expectedMin === 0) break;

    // Позиций достаточно — выходим.
    // НО: если ответ обрезан и модель в прошлом раунде ещё добавляла позиции,
    // обрывать рано нельзя — теряются реальные данные. Проверяем оба условия.
    const enough = validCount >= expectedMin * 0.8;
    if (enough && !wasTruncated) break;

    // ── Обрезка: единственный критерий — прирост, не количество ────────────
    // КОРЕНЬ (найдено верификатором, трижды): expectedMin — НИЖНЯЯ оценка
    // (строки / 2), примерно половина реального объёма. Любое правило вида
    // «собрали >= expectedMin → выходим» описывает не полноту, а совпадение
    // с заниженной оценкой, и потому работает немонотонно:
    //   673 строки → 353 позиции → 1 вызов (потеря 320)
    //   720 строк  → 353 позиции → 2 вызова (добор сработал)
    //
    // При обрезке выходим ТОЛЬКО по приросту новых позиций:
    //   • первый раунд — всегда добираем, модель не успела;
    //   • дальше — пока раунд даёт заметный прирост.
    // Никаких проверок по количеству здесь быть не должно.
    if (wasTruncated) {
      if (round > 0) {
        // Порог прироста — АБСОЛЮТНЫЙ, не зависит от размера ведомости.
        // Верификатор доказал: порог вида `expectedMin * 0.05` растёт вместе
        // с ведомостью, поэтому крупная ведомость обрывала добор раньше
        // мелкой — 673 строки давали 670 позиций, а 720 строк всего 370.
        // Монотонности при зависимом пороге быть не может по построению.
        const grownInRound = added || 0;
        if (grownInRound < MIN_GROWTH_PER_ROUND) break;
      }
    }

    // Недобор. Обрезанный ответ — добираем (модель не успела).
    // Необрезанный — тоже добираем, если позиций МЕНЬШЕ ожидаемого.
    //
    // Дефект, найденный на проде 12.11: модель на втором раунде вернула
    // ЗАКРЫТЫЙ JSON (stop), но всего 289 позиций. Флаг обрезки стал false,
    // и добор прекратился на 612 из 1348 — хотя половина ведомости не
    // разобрана. Полнота определяется КОЛИЧЕСТВОМ против ожидания, а не
    // тем, закрыл ли модель массив.
    if (!wasTruncated) {
      // Один «необрезанный» недобор прощаем: модель могла ответить на
      // другом языке/формате. Но если и он не добрал 20 % ожидаемого —
      // дальше просить бессмысленно.
      if (round > 0 && validCount < expectedMin * 0.8) {
        // продолжаем: недобор существенный
      } else if (round > 0) {
        break;
      }
    }

    if (!got) break;

    // Защита от фантомов: если два раунда подряд дают новые позиции, но ни
    // одной годной (без объёма и единицы), добирать бессмысленно — это уже
    // не разбор, а генерация заголовков. Выходим.
    if (validCount === 0 && round >= 1) break;

    // Просим продолжить с последней полученной позиции и явно перечисляем,
    // что уже собрано: иначе модель генерирует ведомость заново.
    const last = allPositions[allPositions.length - 1] || {};
    const already = allPositions.slice(-40).map((p) => String(p.name || '').slice(0, 70)).join('\n- ');
    user = `Продолжи ведомость с позиции «${String(last.name || '').slice(0, 80)}» (она уже учтена, не повторяй).

УЖЕ СОБРАНО ${allPositions.length} позиций. Последние из них:
- ${already}

Верни ТОЛЬКО JSON с массивом positions — позиции, которых в списке выше НЕТ.
Не повторяй уже собранное. Не начинай сначала.`;
  }

  if (!firstDv) {
    return { ok: false, error: 'Модель не вернула разбор — попробуйте ещё раз', raw: lastRaw.slice(0, 500) };
  }

  // ── Добивка из парсера: числа не должны зависеть от модели ──────────────
  // ── Зачем (провал 15.11.2026, тендер 2164) ────────────────────────────
  // Модель теряла строки: 66 из 103, потом 98 из 103, потом снова 66.
  // Каждая потеря — это позиция без объёма и часов, хотя в документе они
  // есть. Добор через модель не гарантирует полноту: провайдер зависает,
  // ответы обрываются, порции не сходятся.
  //
  // Парсер Excel при этом даёт ВСЕ строки и точную Σ чел·ч (на #2164 —
  // 73 позиции, 58 с часами, Σ 84 260 = ровно итог листа «Реестр»).
  //
  // Правило: числа (объём, единица, часы, геометрия) берём из документа;
  // модель отвечает только за то, чего в документе нет — категорию работ,
  // метод и назначение техники. Строку с номером, которого модель не
  // вернула, добавляем из парсера как есть, помечая `source: 'document'`.
  // Она попадёт в «требуют ввода» по категории — но объём и часы не
  // потеряются, и Σ по смете не разойдётся с документом.
  const parserRows = (() => {
    const entries = (structured && Array.isArray(structured.entries)) ? structured.entries : [];
    const out = [];
    for (const e of entries) {
      const list = (e.parsed && Array.isArray(e.parsed.positions)) ? e.parsed.positions : [];
      // Агрегатную сводку пропускаем так же, как в chunkRowsSource.
      const work = list.filter((p) => Number(p.volume) > 0 && p.unit);
      const mh = list.filter((p) => Number(p.mh) > 0);
      if (work.length === 0 && mh.length > 0) continue;
      for (const p of list) out.push(p);
    }
    return out;
  })();
  let parsedAdded = 0;
  if (parserRows.length) {
    const seenNos = new Set();
    for (const p of allPositions) {
      if (p && p.source_row_no != null) seenNos.add(String(p.source_row_no));
    }
    // Сопоставление по полному номеру и по хвосту (модель теряет префикс).
    const seenTails = new Set([...seenNos].map((n) => (n.includes('#') ? n.slice(n.lastIndexOf('#') + 1) : n)));
    for (const pr of parserRows) {
      const no = pr.source_row_no != null ? String(pr.source_row_no) : null;
      if (!no) continue;
      const tail = no.includes('#') ? no.slice(no.lastIndexOf('#') + 1) : no;
      if (seenNos.has(no) || seenTails.has(tail)) continue;
      // Строка без объёма и без часов — не работа, не добиваем.
      const hasVol = Number(pr.volume) > 0 && pr.unit;
      const hasMh = Number(pr.mh) > 0;
      if (!hasVol && !hasMh) continue;
      allPositions.push({
        source_row_no: no,
        name: String(pr.name || '').slice(0, 200),
        volume: Number(pr.volume) > 0 ? Number(pr.volume) : null,
        unit: pr.unit || null,
        mh: hasMh ? Number(pr.mh) : null,
        labor_hours_input: hasMh ? Number(pr.mh) : null,
        labor_hours_source: hasMh ? 'document' : null,
        tubes: Number(pr.tubes) > 0 ? Number(pr.tubes) : null,
        length_m: Number(pr.length_m) > 0 ? Number(pr.length_m) : null,
        dn_mm: Number(pr.dn_mm) > 0 ? Number(pr.dn_mm) : null,
        clean_count: Number(pr.clean_count) > 0 ? Number(pr.clean_count) : null,
        source: 'document',
        needs_classification: true,
        explain: 'строка из документа: модель её не вернула, объём и часы взяты из файла'
      });
      seenNos.add(no);
      seenTails.add(tail);
      parsedAdded += 1;
    }
    if (parsedAdded) {
      emit({
        step: 'parser_fill',
        message: `Из документа добрано ${parsedAdded} строк, которые модель не вернула: `
          + 'объём и часы взяты из файла.',
        pct: 84,
        added: parsedAdded
      });
    }
  }

  // Собираем итоговую ДВ: поля-описания из первого круга, позиции — все.
  //
  // ── Дедуп по номеру строки ведомости (дефект 15.11.2026, тендер 2164) ───
  // Добор остатка возвращал строки, которые уже пришли в порции: модель,
  // получив список «недостающих», иногда повторяла соседние. На #2164 это
  // дало 98 позиций с часами при 58 уникальных строках, и Σ mh удвоилась
  // (140 694 против 84 260 в документе).
  //
  // Ключ — `source_row_no` (он уникален после квалификации листом). Строку
  // без номера оставляем: её нельзя доказательно сопоставить, а терять
  // данные хуже, чем показать лишнюю.
  const dedupedPositions = (() => {
    // ── ДЕТЕРМИНИРОВАННАЯ СБОРКА ДВ (решение 15.11.2026, тендер 2164) ────
    // ── Почему так, а не «доверяй модели» ─────────────────────────────────
    // Восемь прогонов #2164 показали разброс: 45, 63, 66, 74, 89, 98, 101
    // позиции при 67 строках в документе. Σ чел·ч прыгала 65 883 … 141 546
    // при эталоне 84 260. Причины каждый раз разные: провайдер завис, ответ
    // обрезан, порция вернула половину, модель придумала строку с часами,
    // модель повторила работу под другим номером.
    //
    // Вывод: ЧИСЛА не могут зависеть от модели. В документе есть номер,
    // объём, единица и часы — они заверены заказчиком. Модель нужна для
    // того, чего в документе нет: категория работ, метод, назначение техники.
    //
    // Поэтому скелет ДВ — строки документа. Модель только ОБОГАЩАЕТ их
    // категорией. Позиции модели, не нашедшие строку в документе, тоже
    // сохраняются (они могут быть из ТЗ текстом), но БЕЗ часов: проверить
    // их нечем.
    //
    // Итог: Σ mh всегда равна документу, ни одна строка не теряется,
    // галлюцинации не влияют на смету.
    const normNm = (s) => String(s || '').toLowerCase()
      .replace(/[^а-яёa-z0-9]/g, '').slice(0, 80);
    const tailOf = (n) => {
      const s = n == null ? '' : String(n);
      return s.includes('#') ? s.slice(s.lastIndexOf('#') + 1) : s;
    };

    // 1. Индекс ответов модели: по хвосту номера и по «имя + объём».
    const modelByTail = new Map();
    const modelByNameVol = new Map();
    const modelLeft = [];
    for (const p of allPositions) {
      if (!p) continue;
      const no = p.source_row_no != null ? tailOf(p.source_row_no) : '';
      const ink = no ? 'n:' + no : '';
      const nmk = 'm:' + normNm(p.name) + '|' + (Number(p.volume) || 0);
      if (ink && !modelByTail.has(ink)) modelByTail.set(ink, p);
      if (!modelByNameVol.has(nmk)) modelByNameVol.set(nmk, p);
      modelLeft.push(p);
    }
    const takeModel = (row) => {
      const ink = 'n:' + tailOf(row.source_row_no);
      let m = modelByTail.get(ink) || null;
      if (!m) m = modelByNameVol.get('m:' + normNm(row.name) + '|' + (Number(row.volume) || 0)) || null;
      if (!m) return null;
      const i = modelLeft.indexOf(m);
      if (i >= 0) modelLeft.splice(i, 1);
      return m;
    };

    // 2. Скелет: каждая строка документа — позиция ДВ.
    const out = [];
    for (const row of parserRows) {
      const hasVol = Number(row.volume) > 0 && row.unit;
      const hasMh = Number(row.mh) > 0;
      if (!hasVol && !hasMh) continue;
      const m = takeModel(row);
      const p = {
        source_row_no: row.source_row_no,
        name: String(row.name || '').slice(0, 200),
        volume: Number(row.volume) > 0 ? Number(row.volume) : null,
        unit: row.unit || null,
        // Часы, объём и единица — ТОЛЬКО из документа.
        mh: hasMh ? Number(row.mh) : null,
        labor_hours_input: hasMh ? Number(row.mh) : null,
        labor_hours_source: hasMh ? 'document' : null,
        tubes: Number(row.tubes) > 0 ? Number(row.tubes) : null,
        length_m: Number(row.length_m) > 0 ? Number(row.length_m) : null,
        dn_mm: Number(row.dn_mm) > 0 ? Number(row.dn_mm) : null,
        clean_count: Number(row.clean_count) > 0 ? Number(row.clean_count) : null,
        mh_is_total: row.mh_is_total === undefined ? null : row.mh_is_total,
        source: 'document'
      };
      // 3. Обогащение от модели: только качественные поля.
      if (m) {
        p.category_code = m.category_code || null;
        p.category_name = m.category_name || null;
        p.method_code = m.method_code || null;
        p.method_name = m.method_name || null;
        p.fouling = m.fouling || null;
        p.period = m.period || null;
        p.zone = m.zone || null;
        p.tech_equip = m.tech_equip || null;
        p.conversion_params = m.conversion_params || null;
        // ── id: НЕ null (дефект 07.12.2026, карточка Дениса) ──────────────
        // Здесь стояло `p.id = m.id || null`. Если модель не назвала id
        // (а она часто не называет), позиция уходила в состояние с `id: null`.
        // Последствия на живой карточке тендера 2230:
        //   • 23 позиции из 44 без id → интерфейс не может их привязать к
        //     строке, карточка выглядит ПУСТОЙ при полной базе;
        //   • `patch_positions` ищет по id через `resolvePositionRef` и такие
        //     позиции не находит → «изменено 8, не удалось 1»;
        //   • связь «позиция → план → смета» рвётся (класс дефекта из
        //     комментария к `uniquePositionId`).
        //
        // id обязан быть всегда: если модель не дала — выдаём свой.
        // Уникальность обеспечивает вызывающий (`normalizeDv` нумерует
        // через `uniquePositionId`); здесь только гарантия непустоты.
        p.id = (m.id != null && String(m.id).trim())
          ? String(m.id).trim()
          : null;                  // заполнится ниже, если пусто
        p.source = 'document+model';
      }
      // ── Гарантия id для КАЖДОЙ позиции (в том числе без модели) ────────
      // Без этого условия позиция документа без совпадения с моделью
      // (`m` = null) вообще не получала поле id.
      if (p.id == null || !String(p.id).trim()) {
        const rowNo = String(p.source_row_no || '').trim();
        p.id = rowNo ? 'row-' + rowNo.replace(/[^\w-]+/g, '_') : ('doc-' + (out.length + 1));
      }
      // ── Категория и метод для позиций ИЗ ДОКУМЕНТА (дефект 07.12.2026) ──
      // Здесь их не ставили вовсе: категорию давала только модель (`m`).
      // Если модель не назвала категорию (а она часто не называет), позиция
      // уходила в состояние с `category_code: null` и `needs_classification`.
      // Дальше `analyze-runner` считает норму только при наличии категории —
      // значит 23 позиции тендера 2230 остались БЕЗ нормы и БЕЗ часов, хотя
      // справочник для труб живой (8 норм: gdo, gmo, chem).
      //
      // Определяем детерминированно по названию и единице — та же функция,
      // что у `normalizeDv`. Это не догадка «на глаз»: правило узкое, и при
      // отсутствии признаков категория честно остаётся null.
      if (!p.category_code) {
        try {
          const guess = stages.guessCategory(p);
          if (guess && guess.category_code) {
            p.category_code = guess.category_code;
            p.category_guessed = true;      // РП увидит, что подобрано
            if (!p.method_code && guess.method_code) {
              p.method_code = guess.method_code;
              p.method_guessed = true;
            }
          }
        } catch (_) { /* правило не сработало — оставляем как есть */ }
      }
      // Метод внутри уже известной категории (трубы: gdo/chem/gmo).
      if (p.category_code && !p.method_code) {
        try {
          const gm = stages.guessMethodForCategory(p, p.category_code);
          if (gm && gm.method_code) {
            p.method_code = gm.method_code;
            p.method_guessed = true;
          }
        } catch (_) { /* нет признаков — честно без метода */ }
      }
      // ── Метод, которого нет в справочнике, — не метод (07.12.2026) ────
      // Модель называла `hydro` для категории `tubes`, а в справочнике
      // методы gdo/gmo/chem. С несуществующим методом `previewCalc` не
      // находит норму и отвечает «объём в п.м, а нормы в другой единице» —
      // сообщение верное, но причина в другом, и РП её не видит.
      //
      // Сверяем с каталогом: если метода нет, подбираем по названию, а
      // если и это не дало — оставляем пусто (норма сама попросит выбор).
      if (p.category_code && p.method_code) {
        try {
          const catRow = Array.isArray(catalog && catalog.categories)
            ? catalog.categories.find((c) => c && c.code === p.category_code) : null;
          let methods = (catRow && catRow.methods_json) || [];
          if (typeof methods === 'string') {
            try { methods = JSON.parse(methods) || []; } catch (_) { methods = []; }
          }
          const valid = Array.isArray(methods)
            ? methods.map((x) => String((x && x.code) || '')).filter(Boolean) : [];
          if (valid.length && valid.indexOf(String(p.method_code)) < 0) {
            const bad = String(p.method_code);
            const gm = stages.guessMethodForCategory(p, p.category_code);
            p.method_code = (gm && gm.method_code) || null;
            p.method_replaced_from = bad;      // для карточки: что было
            p.method_guessed = !!p.method_code;
          }
        } catch (_) { /* каталог недоступен — оставляем как есть */ }
      }
      if (!p.category_code) p.needs_classification = true;
      out.push(p);
    }

    // 4. Позиции модели, которых нет в документе (работы из текста ТЗ).
    //    Часы не переносим: проверить их нечем. Позиция пойдёт по норме.
    for (const m of modelLeft) {
      if (!m || !m.name) continue;
      const copy = Object.assign({}, m);
      if (Number(copy.mh) > 0 || Number(copy.labor_hours_input) > 0) {
        copy.mh_document_unverified = Number(copy.mh) || Number(copy.labor_hours_input) || null;
        copy.mh = null;
        copy.labor_hours_input = null;
        copy.labor_hours_source = null;
        copy.needs_norm = true;
      }
      copy.source = copy.source || 'model';
      copy.from_model_only = true;
      out.push(copy);
    }

    // 5. ── Отсев повторов без часов (дефект 15.11.2026, тендер 2164) ─────
    // Модель отдала одну и ту же работу дважды: с часами из документа и без.
    // 107 позиций при 90 уникальных именах: «Расшлаковка» встречается 69 раз,
    // а часов заказчика хватает только на 43.
    //
    // Беда в том, что строка БЕЗ часов идёт в норму и суммируется с часами
    // заказчика по той же работе. Итог: Σ 407 643 там, где документ даёт
    // 84 260 — завышение в 5 раз.
    //
    // Правило: если такая же работа (имя + объём) уже есть С часами
    // заказчика, вторую не считаем — выбрасываем. Работу, которой в
    // документе нет вовсе, не трогаем: это может быть реальная работа из ТЗ.
    {
      /* D-560r (13.12.2026, найдено линтом `no-undef`): здесь стояло
         `const normNm2 = ...` — функция объявлялась ВНУТРИ этого блока, а
         используется ниже, в блоке 6 (строки 2788 и 2803), то есть ВНЕ его
         области видимости. Это не косметика: блок 6 — отсев дублей «ведомость
         заказчика + догадка модели». На первом же тендере, где у позиции
         документа есть часы, разбор падал `ReferenceError: normNm2 is not
         defined`, и ДВ не собиралась ЦЕЛИКОМ (ближайший try закрыт выше, на
         2206–2221). Используем `normNm` из области IIFE — тела функций
         совпадают посимвольно. */
      const mhKeys = new Set();
      for (const p of out) {
        if (!p || !(Number(p.mh) > 0)) continue;
        mhKeys.add(normNm(p.name) + '|' + (Number(p.volume) || 0));
      }
      if (mhKeys.size) {
        const kept = [];
        let dropped = 0;
        for (const p of out) {
          if (p && !(Number(p.mh) > 0)) {
            const k = normNm(p.name) + '|' + (Number(p.volume) || 0);
            if (mhKeys.has(k)) { dropped += 1; continue; }
          }
          kept.push(p);
        }
        if (dropped) {
          emit({
            step: 'dedupe_norm_dup',
            message: `Убрано ${dropped} повторов без часов: та же работа уже `
              + 'посчитана заказчиком, второй раз нормировать нельзя.',
            pct: 85,
            dropped
          });
          out.length = 0;
          out.push(...kept);
        }
      }
    }

    // ── 6. Дубли БЕЗ часов: ведомость заказчика + догадка модели ───────
    // Дефект 07.12.2026 (карточка Дениса, тендер 2230): 23 позиции из
    // ведомости и 21 позиция, добавленная моделью, — это ОДНА И ТА ЖЕ
    // работа, записанная дважды. Например «СО 2203» из документа и
    // «Гидродинамическая чистка внутренних поверхностей трубок
    // теплообменника СО 2203» от модели.
    //
    // Прежний отсев (блок 5) ловил только случай «одна с часами, другая
    // без». Здесь часов нет у ОБЕИХ, поэтому дубли проходили насквозь:
    // РП видел удвоенный перечень, а объёмы считались дважды.
    //
    // Правило: строки из документа — главные. Позицию модели выбрасываем,
    // если её тег/имя уже присутствует в документе. Сравниваем по
    // «смысловым» словам: тег аппарата (СО 2203, EV 2301) и нормализованное
    // имя, а не по полному совпадению — модель описывает ту же работу
    // длинной фразой.
    {
      const STOP = new Set(['гидродинамическая', 'гидроструйная', 'чистка',
        'очистка', 'внутренней', 'поверхности', 'трубок', 'трубки',
        'теплообменника', 'теплообменник', 'аппарата', 'работы', 'работа',
        'промывка', 'промывки', 'химическая', 'механическая', 'от', 'для']);
      const words = (s) => String(s || '').toLowerCase()
        .replace(/[^а-яёa-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 2 && !STOP.has(w));

      // Теги аппаратов из документа: «СО 2203» → ключ «со2203».
      const docTags = new Set();
      const docNames = new Set();
      const docNoVol = [];
      for (const p of out) {
        if (!p || p.source === 'model' || p.from_model_only) continue;
        const nm = normNm(p.name);
        if (nm) docNames.add(nm);
        // Тег — первое осмысленное «слово-код» в названии.
        const m = String(p.name || '').match(/([A-Za-zА-Яа-я]{2,4})[\s-]*(\d{2,4})/);
        if (m) docTags.add((m[1] + m[2]).toLowerCase());
        docNoVol.push(p);
      }

      if (docTags.size || docNames.size) {
        const kept = [];
        let dropped = 0;
        for (const p of out) {
          const isModelOnly = p && (p.source === 'model' || p.from_model_only === true);
          if (!isModelOnly) { kept.push(p); continue; }

          /* D-560r: `normNm2` больше не существует — используем `normNm`
             из области IIFE (см. комментарий в блоке 5). */
          const nm = normNm(p.name);
          // 1) Полное совпадение нормализованного имени.
          if (nm && docNames.has(nm)) { dropped += 1; continue; }

          // 2) Тег аппарата уже есть в документе.
          const tm = String(p.name || '').match(/([A-Za-zА-Яа-я]{2,4})[\s-]*(\d{2,4})/);
          if (tm && docTags.has((tm[1] + tm[2]).toLowerCase())) {
            dropped += 1;
            continue;
          }

          // 3) Совпадение по значимым словам: если ≥80% слов модели есть
          //    в каком-то названии документа — это та же работа.
          const pw = words(p.name);
          if (pw.length >= 2) {
            const sameAsDoc = docNoVol.some((d) => {
              const dw = new Set(words(d.name));
              if (!dw.size) return false;
              const hit = pw.filter((w) => dw.has(w)).length;
              return hit / pw.length >= 0.8;
            });
            if (sameAsDoc) { dropped += 1; continue; }
          }

          kept.push(p);
        }
        if (dropped) {
          emit({
            step: 'dedupe_model_dup',
            message: `Убрано ${dropped} позиций модели: та же работа уже есть `
              + 'в ведомости заказчика. Объём берём из документа, а не из догадки.',
            pct: 86,
            dropped
          });
          out.length = 0;
          out.push(...kept);
        }
      }
    }

    return out;
  })();
  const dedupDropped = allPositions.length - dedupedPositions.length;
  const dv = Object.assign({}, firstDv, { positions: dedupedPositions });

  // ── Классификация работ правилами (15.11.2026) ──────────────────────────
  // Модель проставляет категорию попутно и делает это неполно: на #2164 из
  // 107 позиций категорию получили 10, остальные уходили в «требуют ввода»
  // при очевидных работах («Расшлаковка поверхностей нагрева», «Очистка
  // бака»). Классификация — задача на правилах: категорий 12, у каждой
  // устойчивый набор ключевых слов.
  //
  // Правила НЕ трогают объём, часы, единицу и геометрию — только категорию
  // и метод. Что не распознано, остаётся `needs_classification`: это
  // честный пробел, а не тихо угаданная категория.
  try {
    const dvClassify = require('./dv-classify');
    const cls = dvClassify.classifyPositions(dv.positions || []);
    dv.positions = cls.positions;
    dv.classify_filled = cls.filled;
    dv.classify_unmatched = cls.unmatched.length;
    dv.classify_by_category = cls.by_category;
    if (cls.filled || cls.unmatched.length) {
      emit({
        step: 'classify',
        message: `Категории: правила определили ${cls.filled}`
          + (cls.unmatched.length ? `, без категории ${cls.unmatched.length}` : '')
          + '.',
        pct: 86,
        filled: cls.filled,
        unmatched: cls.unmatched.length,
        by_category: cls.by_category
      });
    }
  } catch (e) {
    emit({ step: 'classify_fail', message: `Классификация не выполнена: ${String(e.message || '').slice(0, 60)}` });
  }

  // Schedule-pass после порций/раундов: firstDv часто без visits[] (хвост
  // JSON съеден или первая порция без графика). Дособираем детерминированно.
  try {
    const visitSvc = require('./visit-plan');
    const schedulePass = visitSvc.buildVisitPlan({
      positions: allPositions,
      text: (Array.isArray(o.documents) ? o.documents : [])
        .map((d) => String(d && d.text || '')).join('\n'),
      modelPlan: {
        schedule_mode: dv.schedule_mode || null,
        visits: Array.isArray(dv.visits) ? dv.visits : [],
        trip_count: dv.trip_count || null
      }
    });
    if (schedulePass) {
      const modelVisitsEmpty = !Array.isArray(dv.visits) || !dv.visits.length;
      const tzContinuous = schedulePass.mode === 'continuous'
        && (schedulePass.source === 'docs_tz'
          || (Array.isArray(schedulePass.conflicts)
            && schedulePass.conflicts.some((c) => c.resolved_as === 'continuous')));
      // Доверяем досбору, если модель молчала / visits пусты / ТЗ continuous.
      if (!dv.schedule_mode || dv.schedule_mode === 'unknown'
        || modelVisitsEmpty || tzContinuous) {
        dv.schedule_mode = schedulePass.mode || dv.schedule_mode;
      }
      if (!(Number(dv.trip_count) > 0) || modelVisitsEmpty || tzContinuous) {
        if (schedulePass.trip_count) dv.trip_count = schedulePass.trip_count;
      }
      if ((modelVisitsEmpty || tzContinuous)
        && Array.isArray(schedulePass.visits) && schedulePass.visits.length) {
        dv.visits = schedulePass.visits.map((v) => ({
          id: v.id,
          label: v.label,
          period_start: v.period_start || null,
          period_end: v.period_end || null,
          position_ids: v.position_ids || []
        }));
      }
      dv.visit_plan_pass = {
        mode: schedulePass.mode,
        trip_count: schedulePass.trip_count,
        visits: (schedulePass.visits || []).length,
        source: schedulePass.source,
        unconfirmed: !!schedulePass.unconfirmed
      };
      emit({
        step: 'schedule_pass',
        message: schedulePass.mode === 'visits'
          ? `График (досбор): ${schedulePass.trip_count} заезд(ов).`
          : schedulePass.mode === 'continuous'
            ? 'График (досбор): один непрерывный заезд.'
            : 'График (досбор): режим не подтверждён.',
        pct: 84,
        visit_mode: schedulePass.mode,
        trip_count: schedulePass.trip_count
      });
    }
  } catch (_) { /* досбор графика не блокирует разбор */ }
  // Считаем валидные позиции ДО сверки полноты: `checkCompleteness` получает
  // это число параметром. Раньше строка `const validFound = ...` стояла ниже
  // вызова и модуль падал с «Cannot access 'validFound' before initialization»
  // — весь разбор ДВ обрывался (найдено 10.11.2026).
  //
  // Считаем по ДЕДУПЛИЦИРОВАННОМУ списку: иначе полнота выглядела выше
  // реальной (дубли засчитывались как новые позиции).
  const validFound = countValidPositions(dedupedPositions);

  // ── Роль «объёмы» из dv-agents: проверка полноты ──────────────────────────
  // Модуль ролей (dv-agents) держит три раздельных промпта и функцию сверки
  // «сколько строк перечня увидели — сколько позиций выписали». Здесь
  // используется именно сверка: она ловит случай «модель прочитала таблицу
  // и молча выписала треть», не требуя угадывать формат документа.
  const agents = require('./dv-agents');
  const agentsCompleteness = agents.checkCompleteness(
    Math.max(expectedRows || 0, modelSaidPositions || 0),
    validFound
  );

  // ── Диагностика полноты ──────────────────────────────────────────────────
  // Без этих полей РП не отличает полный разбор от частичного: в ответе API
  // было только generation_rounds, и «353 позиции» выглядели одинаково
  // независимо от того, 353 их в ведомости или 673.
  //
  // ── Признак полноты ──────────────────────────────────────────────────────
  // Тринадцать проходов верификатора доказали одно: ЛЮБАЯ оценка числа
  // позиций по тексту ошибочна. Считали строки с единицами — ломались «м»,
  // «компл», Гкал, шапки, docx, csv. Считали нумерацию — ломались разделы с
  // перезапуском, пропущенный номер (300 → 150), колонка «Кол-во» (300 → 400).
  // Перечисление форматов бесконечно, а знаменатель каждый раз врёт.
  //
  // Поэтому знаменатель больше не угадывается. Флаг ставится по НАБЛЮДАЕМОМУ
  // факту, который не зависит от формата документа:
  //
  //   1) модель сама сообщила обрезку (finish_reason = length/max_tokens) —
  //      значит ответ оборван на полуслове, часть позиций не дошла;
  //   2) И при этом добор уже не может продолжаться (цикл вышел по приросту
  //      или по !got) — то есть продолжить мы больше не можем.
  //
  // Это честно: сигнал означает «ответ был обрезан, и мы остановились», а не
  // «мы посчитали, сколько должно быть». Ложных срабатываний нет по
  // построению: если обрезки не было, флаг не встанет никогда.
  //
  // Оценка числа позиций (expectedRows) остаётся в ответе как СПРАВОЧНАЯ —
  // РП видит, сколько строк нашлось в документах, но она не управляет флагом.
  // Флаг ставится по фактам, не зависящим от точности оценки:
  //   1) последний ответ оборван по лимиту длины;
  //   2) исчерпан лимит раундов, а последний раунд давал новые позиции;
  //   3) собрано меньше ПОЛОВИНЫ найденных строк с объёмом — грубый недобор.
  //
  // Порог 50% выбран намеренно консервативным. Тринадцать проходов показали,
  // что счётчик строк может ошибаться в обе стороны (подстроки завышают,
  // рваная нумерация занижает). При ошибке вдвое в любую сторону 50% остаётся
  // внутри допуска: недобор в 10 раз (1 позиция из 400) ловится всегда, а
  // ложного срабатывания на полном разборе не будет.
  //
  // Точную сверку даёт review_hint с конкретными числами: РП видит
  // «найдено 400 строк, в разборе 353» и решает сам.
  const exhaustedRounds = rounds >= MAX_ROUNDS && lastAdded > 0;

  // Ожидание: что сказала модель, а что видит сетка — берём БОЛЬШЕЕ.
  //
  // Модель читает документ любого формата и видит перечень целиком, поэтому
  // её слово главнее. Но если она «не заметила» половину таблицы, сетка её
  // поправит — так мы не потеряем недобор. Обратное тоже верно: сетка может
  // ошибиться на незнакомом формате, и тогда модель её вытянет.
  const expectedFinal = Math.max(expectedRows || 0, modelSaidPositions || 0);
  const grossShortfall = expectedFinal > 0 && validFound < expectedFinal * 0.5;
  const incomplete = lastTruncated || exhaustedRounds || grossShortfall;

  // Флаг полноты обязан попасть В САМУ ДВ, а не только в ответ функции:
  // карточка сохраняет `dv`, и без этих полей UI видит incomplete = undefined,
  // то есть «всё хорошо», хотя разбор неполный. На проде это дало 612
  // позиций из 1348 с молчаливым «полно».
  dv.incomplete = !!incomplete;
  dv.expected_rows = expectedFinal || null;
  dv.found_positions = validFound;
  dv.rounds = rounds;
  dv.incomplete_reason = incomplete
    ? (lastTruncated
      ? `модель не успела выдать весь разбор: ${validFound} из ~${expectedFinal || '?'}`
      : (exhaustedRounds
        ? `исчерпаны раунды добора: ${validFound} из ~${expectedFinal || '?'}`
        : `собрано меньше половины ожидаемого: ${validFound} из ~${expectedFinal}`))
    : null;

  emit({
    step: 'dv_ready',
    message: incomplete
      ? `Разбор неполный: ${validFound} позиций` + (expectedFinal ? ` из ~${expectedFinal}` : '') + '. Проверьте ведомость.'
      : `Разбор готов: ${validFound} позиций с объёмом` + (dedupedPositions.length !== validFound ? ` (всего строк ${dedupedPositions.length})` : '') + '.',
    pct: 85,
    positions: dedupedPositions.length,
    valid_positions: validFound,
    expected_rows: expectedFinal,
    incomplete: !!incomplete
  });

  return {
    ok: true,
    dv,
    salvaged,
    truncated_by_length: truncatedByLength,
    rounds,
    expected_min: expectedMin,
    expected_rows: expectedFinal,
    expected_rows_grid: expectedRows,
    model_said_positions: modelSaidPositions,
    found_positions: dedupedPositions.length,
    valid_positions: validFound,
    incomplete,
    incomplete_note: incomplete
      ? (lastTruncated
        ? `Модель не успела выдать весь разбор: получено ${validFound} позиций, `
          + 'ответ оборван по лимиту длины. Нажмите «Продолжить разбор» или '
          + 'разбейте ведомость на части.'
        : exhaustedRounds
          ? `Разбор остановлен по лимиту раундов: получено ${validFound} позиций. `
            + 'Проверьте, не остались ли строки ведомости неразобранными.'
          : `Разбор неполный: получено ${validFound} позиций, а в документах `
            + `позиций: ${expectedFinal}. Проверьте ведомость `
            + 'или повторите разбор.')
      : null,
    // Сводка для сверки: сколько позиций в документах.
    // Две величины намеренно: модель читает любой формат, сетка знает только
    // свои. Если они расходятся — РП видит обе и решает сам.
    review_hint: expectedFinal > 0 && validFound < expectedFinal * 0.9
      ? `В документах позиций: ${expectedFinal}`
        + (modelSaidPositions && expectedRows && modelSaidPositions !== expectedRows
          ? ` (модель: ${modelSaidPositions}, сетка: ${expectedRows})` : '')
        + `, в разборе: ${validFound}. Сверьте с ведомостью.`
      : null,
    // Заключение роли объёмов: отдельное поле, чтобы модалка показала его
    // даже когда общая оценка выглядит нормально, а строки разошлись.
    agents_completeness: agentsCompleteness,
    // Рантайм-детект предела провайдера: сколько раз пришлось дробить порцию
    // и сколько строк не разобралось даже после дробления. Без этих чисел
    // неполнота разбора снова стала бы невидимой.
    portion_shrinks: typeof shrinks === 'number' ? shrinks : 0,
    portion_lost_rows: typeof heldRows === 'number' ? heldRows : 0,
    model: usedModel,
    provider: usedProvider,
    tokens: totalUsage
  };
}

/**
 * Генерирует план просчёта (люди, сроки, оборудование).
 *
 * @param {object} p
 * @param {object} p.aiProvider
 * @param {Array}  p.positions — согласованные позиции ДВ
 * @param {string} p.normPreviewMd — блок NORM PREVIEW
 * @param {string} p.workersMd — бригада и допуска
 * @param {number} p.dateWindow — календарных дней (может быть null)
 * @param {number} p.maxParallelPosts
 */
async function generateCalcPlan(p) {
  const o = p || {};
  const positions = Array.isArray(o.positions) ? o.positions : [];
  if (!positions.length) {
    return { ok: false, error: 'Нет позиций для плана — сначала заполните ДВ' };
  }

  const system = promptLoader.buildPrompt('PROMPT-calc-plan-v1.md', {
    positions: positions.map((x, i) =>
      `${i + 1}. [${x.id || ('p' + (i + 1))}] ${x.name} — ${x.volume} ${x.unit}`
      + ` · ${x.category_code}.${x.method_code || '—'}`
      // ── Часы из ДВ — в промпт (дефект 16.11.2026, 2127) ─────────────
      // Раньше `mh` не передавалось: модель плана не видела готовые
      // человеко-часы и считала их заново по объёму. На 2127 ДВ давала
      // 17 485 чел·ч, а план — 26 989: разница 9 504, потому что модель
      // оценивала часы «на глаз» вместо того, чтобы взять посчитанные.
      // Срок и деньги считались от этой оценки.
      + (Number(x.mh) > 0 ? ` · ${Math.round(Number(x.mh))} чел·ч (готово, не пересчитывать)` : '')
      + (x.period || x.period_start
        ? `\n   срок/заезд: ${x.period || ''}`
          + (x.period_start ? ` (${x.period_start}` + (x.period_end ? `…${x.period_end}` : '') + ')' : '')
          + (x.visit_id ? ` · visit=${x.visit_id}` : '')
        : '')
      + (x.tech_equip ? `\n   технология: ${x.tech_equip}` : '')
      + (Array.isArray(x.objects) && x.objects.length
        ? `\n   аппараты: ${x.objects.map((ob) => ob.tag || ob.type).filter(Boolean).join(', ')}` : '')
    ).join('\n'),
    tech_equip: positions.map((x) => x.tech_equip).filter(Boolean).join('; ') || '(не задана)',
    norm_preview: o.normPreviewMd || '(нормативов нет)',
    workers: o.workersMd || '(данные по бригаде не переданы)',
    date_window: o.dateWindow != null ? String(o.dateWindow) : '(не задано)',
    max_parallel_posts: String(o.maxParallelPosts || 2),
    // ── Документы в план (дефект 17.11.2026, тендер 2172) ────────────────
    // План строился только по позициям ДВ (имя + объём + часы). Модель не
    // знала ни аппарата, ни предписанной ТЗ технологии, поэтому оснастку
    // подставляла по названию метода: «гидромеханическая очистка» → одна
    // установка АВД. В ТЗ 2172 (6 289 символов) прямо перечислены УВД
    // «КАМАТ», гидравлический пистолет, удлинители и насадки — без текста
    // модель их не видела.
    documents_text: docsToText(o.documents) || '(документов с текстом нет)'
  });

  const user = 'Разложи работы по аппаратам и ЗАЕЗДАМ: люди, сроки, оборудование, trip_count/visits и источник каждой цифры. Только JSON.';

  let res;
  try {
    res = await o.aiProvider.complete({
      system,
      messages: [{ role: 'user', content: user }],
      maxTokens: 12000,
      temperature: 0.15,
      responseFormat: { type: 'json_object' },
      reasoning: { enabled: false }
    });
  } catch (e) {
    return { ok: false, error: 'Модель недоступна: ' + e.message };
  }

  const parsed = safeJson(res && res.text);
  if (!parsed) {
    return {
      ok: false,
      error: 'Модель вернула план не по схеме — попробуйте ещё раз',
      raw: (res && res.text || '').slice(0, 500)
    };
  }

  // Фронты из ДВ: иначе calc-модель на 600+ позициях не отдаёт objects
  // и resolveFronts ставит 1 → срок раздувается.
  const dvObjectsTotal = positions.reduce((s, p) => {
    const objs = Array.isArray(p.objects) ? p.objects : [];
    const q = objs.reduce((acc, ob) => acc + (Number(ob && ob.qty) || 0), 0);
    if (q > 0) return s + q;
    if (objs.length) return s + objs.length;
    if (Number(p.objects_count) > 0) return s + Number(p.objects_count);
    return s;
  }, 0);
  // Прокидываем objects/mh/source с ДВ в позиции плана, если модель их сжала.
  if (Array.isArray(parsed.positions)) {
    parsed.positions = parsed.positions.map((pp, i) => {
      const src = positions.find((x) => String(x.id) === String(pp.id))
        || positions[i]
        || null;
      if (!src) return pp;
      return Object.assign({}, pp, {
        objects: Array.isArray(pp.objects) && pp.objects.length
          ? pp.objects
          : (Array.isArray(src.objects) ? src.objects : pp.objects),
        objects_count: pp.objects_count != null
          ? pp.objects_count
          : (src.objects_count != null ? src.objects_count : null),
        mh: Number(pp.mh) > 0 ? pp.mh : (Number(src.mh) > 0 ? src.mh : null),
        days: Number(pp.days) > 0 ? pp.days : (Number(src.days) > 0 ? src.days : null),
        people: Number(pp.people) > 0 ? pp.people : (Number(src.people) > 0 ? src.people : null),
        source: pp.source || src.source || null,
        norm_basis: pp.norm_basis || src.norm_basis || (src.norm && src.norm.norm_basis) || null,
        period: pp.period || src.period || null
      });
    });
  }
  const plan = stages.normalizeCalcPlan(parsed, {
    max_parallel_posts: o.maxParallelPosts,
    // Окно дат нужно, чтобы подобрать число бригад под график заказчика.
    window_days: o.dateWindow,
    // ── Режим смен и производительные часы (дефект 15.11.2026, #2164) ────
    // Здесь этих полей не было, и `normalizeCalcPlan` брал дефолт:
    // shifts_per_day = 1, h_net = 9.25. Из-за одной смены планировщик
    // делил объём на ОДНУ смену и получал срок вдвое больше нужного:
    // 538 дней вместо 249 при 84 260 чел·ч.
    //
    // Теперь режим приходит из настроек компании (globals), а модель его
    // только уточняет. Если у заказчика работа идёт в две смены — это
    // факт из ТЗ, его нельзя терять по пути.
    shifts_per_day: Number(o.shiftsPerDay) > 0 ? Number(o.shiftsPerDay) : undefined,
    shift_hours: Number(o.shiftHours) > 0 ? Number(o.shiftHours) : undefined,
    h_net: Number(o.hNet) > 0 ? Number(o.hNet) : undefined,
    // Периоды ДВ → число заездов (сентябрь ≠ декабрь), если модель не дала trip_count.
    dv_positions: positions,
    // Режим заездов: при нескольких выездах бригада едет последовательно,
    // и число бригад нельзя размножать по объёму (иначе 6 заездов за 16 дней).
    visit_mode: o.visitMode || null,
    trip_count: o.tripCount || null,
    fronts: Number(o.fronts) > 0 ? Number(o.fronts) : (dvObjectsTotal > 0 ? dvObjectsTotal : null),
    // Базис нормы: gross-норма уже содержит внутрисменные потери, вычитать их
    // повторно нельзя. Определяем по коду нормы из каталога — иначе защита
    // от двойного счёта остаётся мёртвой (нашёл верификатор).
    norm_basis: resolvePlanNormBasis(parsed, o.catalog, o.normBasis)
  });
  return {
    ok: true,
    plan,
    model: res.model || null,
    provider: res.provider || null,
    tokens: res.usage || null
  };
}

/**
 * Базис нормы для плана расчёта.
 *
 * Модель возвращает позиции с кодом нормы, но без флага базиса. Сам флаг
 * живёт в каталоге (`params_json.norm_basis`, а если пусто — по `calc_kind`).
 * Собираем по всем позициям: если базисы одинаковые — он один, если
 * разные — `null` (план возьмёт net_productive и добавит потери, что
 * безопаснее занижения).
 *
 * @param {object} parsed — ответ модели (positions с rate_code/method_code)
 * @param {object} catalog — loadCatalog()
 * @param {string} [explicit] — если вызывающий знает базис точно
 * @returns {string|null}
 */
function resolvePlanNormBasis(parsed, catalog, explicit) {
  if (explicit === 'gross_12h' || explicit === 'gross_calendar' || explicit === 'net_productive') {
    return explicit;
  }
  const rates = (catalog && Array.isArray(catalog.rates)) ? catalog.rates : [];
  if (!rates.length) return null;
  const byCode = new Map();
  for (const r of rates) {
    if (r && r.code) byCode.set(String(r.code), r);
  }
  const list = (parsed && Array.isArray(parsed.positions)) ? parsed.positions : [];
  const seen = new Set();
  for (const p of list) {
    const code = String((p && (p.rate_code || p.norm_code || p.code)) || '');
    if (!code) continue;
    const r = byCode.get(code);
    if (r && r.norm_basis) seen.add(r.norm_basis);
  }
  if (seen.size === 1) return [...seen][0];
  // Разные базисы в одной смете: берём осторожный (потери добавим).
  return null;
}

/** Предпросмотр калибровки справочника: что изменится после сохранения. */
function buildCalibrationPreview(positions, plan) {
  const calc = (plan && plan.positions) || [];
  const rows = [];
  for (const c of calc) {
    // Для калибровки нужен код нормы и связь с позицией ДВ. У экспертных оценок
    // нормы нет — они в обучение не идут (это фиксируется в отчёте, не молча).
    if (!c.source_ref) continue;
    if (c.source !== 'norm' && c.source !== 'history' && c.source !== 'analog') continue;
    const pos = (positions || []).find((x) => x.id === c.position_id)
      || (positions || []).find((x) => x.name === c.name)
      || null;
    if (!pos || !(Number(pos.volume) > 0) || !(Number(c.days) > 0)) continue;
    rows.push({
      code: c.source_ref,
      position: pos.name,
      source: c.source,
      train: c.source === 'norm',
      work_days: Number(c.days),
      people: Number(c.people) || null,
      inputs: { [volumeKeyFor(pos)]: Number(pos.volume) }
    });
  }
  return rows;
}

function volumeKeyFor(pos) {
  const u = String(pos && pos.unit || '').toLowerCase();
  if (u.includes('м³') || u.includes('м3')) return 'circuit_m3';
  if (u.includes('м²') || u.includes('м2')) return 'surface_m2';
  if (u.includes('труб')) return 'tubes';
  if (u.includes('стык')) return 'joints';
  if (u.includes('м')) return 'length_m';
  if (u.includes('цикл')) return 'cycles';
  return 'qty';
}

/* ─────────────────────────── Агент МТР ─────────────────────────────────── */

/** Сколько строк МТР ждать на одну позицию. Установок мало, расходников больше. */
const MTR_TOKENS_PER_POSITION = 60;
const MTR_MIN_OUTPUT_TOKENS = 8000;

/**
 * Компактная строка позиции для промпта МТР.
 *
 * Полный объект ДВ тут не нужен: агенту важны объём, единица и число
 * аппаратов — из них он выводит количество установок. `tech_equip` даёт метод.
 */
function mtrPositionLine(p, i) {
  const parts = [
    `${i + 1}. [${p.id || ('p' + (i + 1))}] ${p.name || '—'}`,
    `${p.volume != null ? p.volume : '?'} ${p.unit || ''}`.trim()
  ];
  if (Array.isArray(p.objects) && p.objects.length) {
    const n = p.objects.reduce((s, o) => s + (Number(o && o.qty) || 0), 0);
    if (n > 0) parts.push(`аппаратов: ${n}`);
  }
  if (p.tech_equip) parts.push(`технология: ${p.tech_equip}`);
  if (p.method_name) parts.push(`метод: ${p.method_name}`);
  if (p.category_name) parts.push(`категория: ${p.category_name}`);
  return parts.join(' | ');
}

/** Нормализует строку ответа модели к единому виду. */
/**
 * Нормализует строку МТР.
 *
 * ── `kind` и честное количество (дефект 18.11.2026, тендер 1350/2170) ─────
 * Раньше: `qty = Number(raw.qty) > 0 ? Math.min(...) : 1`. Модель не дала
 * числа — подставлялась ЕДИНИЦА. В базе это выглядело как расчёт: «1 кг
 * кислоты» при реальных 142 кг (кислота считается от объёма промывки).
 * РП видел цифру и не знал, что она фиктивная.
 *
 * Теперь: `qty: null` + `qty_known: false` + пометка в `purpose`. Ноль
 * лучше единицы: ноль виден как пробел, единица — как факт.
 *
 * @param {object} raw
 * @param {'equipment'|'consumable'|'ppe'} [defaultKind]
 */
function normalizeMtrRow(raw, defaultKind) {
  if (!raw) return null;
  const name = String(raw.name || raw.item || '').trim().slice(0, 200);
  if (!name) return null;
  const src = String(raw.source || '').toLowerCase();
  const source = ['warehouse', 'purchase', 'rent'].includes(src) ? src : 'purchase';
  const basisRaw = String(raw.basis || '').toLowerCase();
  const basis = ['doc', 'method', 'typical'].includes(basisRaw) ? basisRaw : 'method';
  // Количество: НЕ подставляем 1 молча.
  const qtyNum = Number(raw.qty);
  const qtyKnown = Number.isFinite(qtyNum) && qtyNum > 0;
  const qty = qtyKnown ? Math.min(qtyNum, 500) : null;
  // Тип ресурса: модель могла указать сама, иначе — из массива, в котором
  // строка пришла. Оборудование и материалы в смете идут в разные разделы.
  const kindRaw = String(raw.kind || '').toLowerCase();
  const kind = ['equipment', 'consumable', 'ppe'].includes(kindRaw)
    ? kindRaw : (defaultKind || 'equipment');
  return {
    name,
    unit: String(raw.unit || 'шт').trim().slice(0, 20) || 'шт',
    qty,
    qty_known: qtyKnown,
    source,
    kind,
    purpose: String(raw.purpose || raw.note || '').trim().slice(0, 240),
    basis,
    // Цена: если модель её дала — сохраняем. Обычно её ставит справочник ниже.
    price: Number(raw.price) > 0 ? Number(raw.price) : null,
    price_confirmed: raw.price_confirmed === true,
    for_positions: Array.isArray(raw.for_positions)
      ? raw.for_positions.map((x) => String(x)).slice(0, 30) : []
  };
}

/**
 * Отдельный агент МТР: чем выполнять работы.
 *
 * ── Зачем отдельный вызов ─────────────────────────────────────────────────
 * В `PROMPT-dv-v1` МТР перечислен как «химия, расходники, инструмент, СИЗ»,
 * поэтому модель на анализа возвращала ветошь и сальники, но ни одной
 * установки. Спрашивать технику внутри разбора объёмов бессмысленно: там
 * модель занята переносом строк и экономит на хвосте ответа.
 *
 * Здесь узкая задача и отдельный бюджет токенов: позиции уже разобраны,
 * нужно только назвать ресурсы. Отказ агента не ломает конвейер — вызывающий
 * код остаётся на детерминированном `mtr-pipeline.deriveEquipment`.
 *
 * @param {object} p
 * @param {object} p.aiProvider
 * @param {Array}  p.positions — позиции ДВ (name, volume, unit, objects, tech_equip)
 * @param {string} [p.tz_text]
 * @param {string} [p.warehouse_text]
 * @param {number} [p.trips=1]
 * @param {number} [p.crew=0]
 * @param {function} [p.onProgress]
 * @returns {Promise<{ok:boolean, units:Array, consumables:Array, rows:Array, error?:string}>}
 */
async function generateMtr(p) {
  const o = p || {};
  const positions = Array.isArray(o.positions) ? o.positions : [];
  const tzRaw = String(o.tz_text || '').trim();
  // Позиций может не быть (объёмы не заполнены в ведомости), но работы
  // описаны в ТЗ — техника определяется по методу, количество расчётное.
  if (!positions.length && !tzRaw) {
    return { ok: false, error: 'Нет ни позиций, ни описания работ — МТР не из чего выводить', units: [], consumables: [], rows: [] };
  }

  const mtrPipeline = require('./mtr-pipeline');
  const emit = (ev) => {
    if (typeof o.onProgress !== 'function') return;
    try { o.onProgress(Object.assign({ step: 'mtr' }, ev || {})); } catch (_) { /* UI не блокер */ }
  };

  // Сколько единиц в промпт: позиции компактные, но 600 строк — это много.
  // Берём все, потому что строка весит ~80 символов (не 483, как в ДВ).
  const positionsText = positions.length
    ? positions.map((x, i) => mtrPositionLine(x, i)).join('\n')
    // Объёмов нет — говорим модели прямо: определяй технику по описанию
    // работ из ТЗ. Это не «нет данных», это другой режим.
    : '(ведомость без объёмов — технику определи по описанию работ в ТЗ ниже, '
      + 'количество поставь расчётное: 1 комплект на метод, если число фронтов неизвестно)';
  // ── Документы в МТР (дефект 17.11.2026, тендер 2172) ─────────────────────
  // Раньше в промпт шёл только `tz_text` (описание работ из карточки, у 2172
  // это одна строка). Полные тексты документов — а в них перечислено, ЧЕМ
  // работают («установка УВД КАМАТ», гидравлический пистолет, удлинители,
  // насадки струеобразующие) — не передавались вовсе. Модель угадывала
  // оснастку по названию метода и выдавала одну установку АВД на всё.
  //
  // `docsToText` — тот же путь, что работает в `generateDv`: веса по роли
  // документа, голова+хвост длинных, отсев мусора и копий.
  const docsText = docsToText(o.documents) || '';
  const tzText = String(o.tz_text || '').slice(0, 40000) || '(ТЗ текстом не задано)';
  const warehouseText = String(o.warehouse_text || '(данных по складу нет)');

  const system = promptLoader.buildPrompt('PROMPT-mtr-v1.md', {
    positions_text: positionsText,
    tz_text: tzText,
    documents_text: docsText || '(документов с текстом нет)',
    warehouse_text: warehouseText,
    method_equipment: mtrPipeline.equipmentHintText()
  });

  const expected = Math.max(6, Math.ceil(positions.length * 0.5));
  const maxTokens = Math.max(
    MTR_MIN_OUTPUT_TOKENS,
    Math.round(expected * MTR_TOKENS_PER_POSITION) + 2000
  );

  emit({ message: `Подбираю технику и материалы: позиций ${positions.length}`, pct: 60 });

  let res;
  try {
    res = await completeOrStream(o.aiProvider, {
      system,
      messages: [{ role: 'user', content: 'Определи технику и расходники по этим работам.' }],
      maxTokens,
      temperature: 0,
      expectJson: true,
      // Reasoning выключен: на длинном JSON он съедает весь бюджет вывода.
      reasoning: { enabled: false }
    }, null, { label: 'МТР', pct: 60 });
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'Модель недоступна', units: [], consumables: [], rows: [] };
  }

  const parsed = safeJson(res && res.text);
  if (!parsed) {
    return {
      ok: false,
      error: 'Модель вернула не-JSON',
      stop: res && res.stopReason,
      units: [], consumables: [], rows: []
    };
  }

  // ── Три раздела, а не два (дефект 18.11.2026, тендер 2170) ──────────────
  // Промпт просит `equipment` / `consumables` / `ppe`. Старые имена
  // (`units`) понимаем тоже: модель может ответить по привычке, и терять
  // её ответ из-за переименования поля нельзя.
  //
  // ПОЧЕМУ РАЗДЕЛЯЕМ: РП прямо сказал — «МТР это оборудование, а вода и
  // ветошь это не МТР». В смете оборудование идёт в закупку/аренду,
  // материалы — в расходы, СИЗ — отдельной строкой. Плоский список
  // заставлял РП разбирать его вручную.
  const asEquipment = (Array.isArray(parsed.equipment) ? parsed.equipment
    : (Array.isArray(parsed.units) ? parsed.units : []))
    .map((x) => normalizeMtrRow(x, 'equipment')).filter(Boolean);
  const asConsumables = (Array.isArray(parsed.consumables) ? parsed.consumables : [])
    .map((x) => normalizeMtrRow(x, 'consumable')).filter(Boolean);
  const asPpe = (Array.isArray(parsed.ppe) ? parsed.ppe : [])
    .map((x) => normalizeMtrRow(x, 'ppe')).filter(Boolean);

  // Совместимость с прежним кодом: `units` = техника, `consumables` = материалы.
  const units = asEquipment;
  const consumables = asConsumables.concat(asPpe);

  // Дедуп внутри разделов: одна установка не должна попасть дважды.
  // Между разделами НЕ дедупим: «компрессор» в оборудовании и «масло для
  // компрессора» в материалах — разные строки, и схлопывать их нельзя.
  const dedupe = (list) => {
    const out = [];
    const seen = new Set();
    list.forEach((r) => {
      const key = mtrPipeline.normalizeName(r.name);
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push(r);
    });
    return out;
  };
  const equipmentRows = dedupe(asEquipment);
  const consumableRows = dedupe(asConsumables);
  const ppeRows = dedupe(asPpe);

  // Плоский список остаётся для сметы: she помечает каждую строку `kind`.
  const rows = [...equipmentRows, ...consumableRows, ...ppeRows];

  emit({
    message: `МТР: оборудования ${equipmentRows.length}, материалов ${consumableRows.length}, СИЗ ${ppeRows.length}`,
    pct: 68,
    units: equipmentRows.length,
    consumables: consumableRows.length,
    ppe: ppeRows.length
  });

  // ── Цены из справочника (дефект 17.11.2026, тендер 2172) ────────────────
  // Модель отдаёт название, количество и источник, но НЕ цену: в её схеме
  // поля `price` нет вовсе. На 2172 пришло 24 позиции с `source: 'purchase'`
  // и пустой ценой — таблица МТР выглядела как «цена ₽» в каждой строке.
  //
  // Ставим ориентир из `METHOD_EQUIPMENT` (`price_hint` — верхняя граница
  // по справочнику) и честно помечаем `price_confirmed: false`: это НЕ
  // рыночная цена, её уточняет снабжение. Позиции склада цены не требуют.
  try {
    const hintIndex = new Map();
    // Справочник — группы `{ items: [{ name, price_hint }] }`, а не плоский
    // список. Разворачиваем, иначе `equipmentHints()` не существует и цены
    // остались бы пустыми (проверено по структуре EQUIPMENT_HINTS).
    for (const group of (mtrPipeline.EQUIPMENT_HINTS || [])) {
      for (const it of (group.items || [])) {
        const k = mtrPipeline.normalizeName(it.name || '');
        if (k && Number(it.price_hint) > 0) hintIndex.set(k, Number(it.price_hint));
      }
    }
    rows.forEach((r) => {
      if (r.source === 'warehouse') { r.price = 0; r.price_confirmed = true; return; }
      if (Number(r.price) > 0) return;
      const k = mtrPipeline.normalizeName(r.name || '');
      let hint = hintIndex.get(k) || 0;
      if (!hint) {
        for (const [hk, hv] of hintIndex) {
          if (hk && k && (k.includes(hk) || hk.includes(k))) { hint = hv; break; }
        }
      }
      if (hint > 0) {
        r.price = hint;
        r.price_confirmed = false;
        r.price_source = 'hint';
        r.price_note = 'цена типовая (справочник) — уточните у снабжения';
      } else {
        r.price = null;
        r.price_confirmed = false;
        r.price_source = null;
        r.price_note = 'цена не найдена — укажите вручную';
      }
    });
  } catch (_) { /* справочник необязателен */ }

  return {
    ok: rows.length > 0,
    units,
    consumables,
    // Новые разделы — основной контракт (18.11.2026). `rows` остаётся
    // плоским списком для сметы, каждая строка знает свой `kind`.
    equipment: equipmentRows,
    materials: consumableRows,
    ppe: ppeRows,
    rows,
    model: res && res.model,
    tokens: res && res.usage,
    stop: res && res.stopReason,
    error: rows.length ? null : 'Модель не назвала ни одного ресурса'
  };
}

module.exports = {
  dupKey,
  generateDv,
  generateCalcPlan,
  generateMtr,
  buildCalibrationPreview,
  catalogForPrompt,
  docsToText,
  // Сборка входа ДВ: структура + свободный текст. Экспортируется, чтобы тест
  // проверял реальную сборку промпта, а не её копию.
  buildDvPrompt,
  buildStructuredInput,
  parseSpreadsheetText,
  structurePromptText,
  chunkStructureRows,
  // Восстановление геометрии из исходной строки ведомости. Экспортируется,
  // чтобы тест проверял именно боевую логику, а не её копию.
  restoreGeometry,
  applySourceGeometry,
  estimateExpectedForSelection,
  lastSelection: () => lastSelection,
  safeJson,
  volumeKeyFor
};
