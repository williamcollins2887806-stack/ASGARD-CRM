'use strict';
/**
 * mimir-research.js — уровень задачи L1/L2/L3 и конспект глубокого анализа.
 *
 * L1 — короткий факт (1–2 вызова).
 * L2 — сверка двух источников.
 * L3 — разбор: документы → сага → просчёты → работы → общая папка → рынок.
 *
 * Состояние живёт в mimir_research_state (V574) и переживает рестарт.
 */

const L3_MARKERS = [
  /проанализируй/i,
  /проанализировать/i,
  /изучи/i,
  /изучить/i,
  /разбери/i,
  /разобрать/i,
  /сравни/i,
  /сравнить/i,
  /стоит\s+ли/i,
  /глубокий\s+анализ/i,
  /проведи\s+анализ/i,
  /провести\s+анализ/i,
  /докапай/i,
  /разбирательств/i,
  /исследуй/i,
  /исследование/i,
  /конкурентоспособ/i,
  /проходим\s+ли/i,
  /не\s+пройдем/i,
  /не\s+пройдём/i,
];

const L2_MARKERS = [
  /свер[яиь]/i,
  /проверь\s+(по|в)\s/i,
  /сопостав/i,
  /два\s+источник/i,
  /двум\s+источник/i,
  /перепроверь/i,
  /убедись/i,
];

const DEFAULT_L3_CHECKLIST = [
  { id: 'docs', title: 'Документы и условия объекта', done: false },
  { id: 'saga', title: 'Сага заказчика: тендеры (выиграли/проиграли/отмена)', done: false },
  { id: 'calcs', title: 'Просчёты и анализы (get_analysis / get_smeta)', done: false },
  { id: 'works', title: 'Работы и факт расходов (счета/акты/ФОТ)', done: false },
  { id: 'drive', title: 'Общая папка: расчёты, уточнения, похожие файлы', done: false },
  { id: 'market', title: 'Рынок / похожие цены / сопоставимость объёмов', done: false },
  { id: 'verdict', title: 'Вердикт: проходим / не проходим / нужна маржа', done: false },
];

/**
 * Классифицировать уровень задачи.
 * @param {string} text — вопрос пользователя
 * @param {{deepAnalysis?: boolean, verbose?: boolean, forceLevel?: string}} [opts]
 * @returns {'L1'|'L2'|'L3'}
 */
function classifyLevel(text, opts) {
  const o = opts || {};
  if (o.forceLevel === 'L1' || o.forceLevel === 'L2' || o.forceLevel === 'L3') {
    return o.forceLevel;
  }
  if (o.deepAnalysis === true) return 'L3';

  const src = String(text || '').trim();
  if (!src) return 'L1';

  for (const re of L3_MARKERS) {
    if (re.test(src)) return 'L3';
  }
  // Несколько сущностей / периодов — тоже L3
  const entityHits = (src.match(/\b(тендер|работ[аыуе]|просч[её]т|заказчик|контрагент|смета)\b/gi) || []).length;
  if (entityHits >= 3) return 'L3';
  if (/\b(за\s+\d+\s*(год|лет|месяц)|за\s+полгода|истори[яи]|все\s+тендеры)\b/i.test(src)) {
    return 'L3';
  }

  for (const re of L2_MARKERS) {
    if (re.test(src)) return 'L2';
  }
  // Пилюля «Подробно» без маркеров L3 — минимум L2
  if (o.verbose === true) return 'L2';

  return 'L1';
}

function defaultChecklist(level) {
  if (level === 'L3') {
    return DEFAULT_L3_CHECKLIST.map((x) => ({ ...x }));
  }
  if (level === 'L2') {
    return [
      { id: 'src_a', title: 'Первый источник', done: false },
      { id: 'src_b', title: 'Второй источник', done: false },
      { id: 'compare', title: 'Сверка и вывод', done: false },
    ];
  }
  return [{ id: 'answer', title: 'Ответ по факту', done: false }];
}

/**
 * Собрать блок для system prompt.
 * @param {{level: string, goal?: string, checklist?: Array, notes?: Array, status?: string}} state
 * @returns {string}
 */
function buildResearchPromptBlock(state) {
  const s = state || {};
  const level = s.level || 'L1';
  const lines = [
    '## УРОВЕНЬ ЗАДАЧИ (L1 / L2 / L3)',
    'Сейчас: ' + level
      + (s.status && s.status !== 'idle' ? ' · статус: ' + s.status : ''),
    '',
    'L1 — простой факт: 1–2 вызова, короткий ответ, без research_*.',
    'L2 — сверка двух источников: оба посмотри, сравни, скажи расхождение.',
    'L3 — глубокий разбор. Сначала research_plan, по ходу research_note,',
    'перед ответом research_status, в конце research_finish.',
    'На L3 нельзя отвечать по первому попавшемуся источнику.',
  ];
  if (level === 'L3' || level === 'L2') {
    lines.push('');
    lines.push('Плейбук L3 (все домены, не только тендеры):');
    lines.push('1) документы (list_documents / read_file) — не только список имён,');
    lines.push('   а ЧТЕНИЕ содержимого: сначала search_files по ключевой фразе,');
    lines.push('   затем read_file нужного файла (offset до «документ прочитан полностью»).');
    lines.push('   Скан без текста (ocr_text пуст) — read_file mode=pages (картинки).');
    lines.push('   Архив .zip/.7z читается через read_file mode=text — достаёт документы внутри.');
    lines.push('2) сага заказчика (get_history, query_data по tenders со статусами');
    lines.push('   выиграли/проиграли/отмена/подались);');
    lines.push('3) просчёты (get_analysis, get_smeta);');
    lines.push('4) факт работ (get_work, get_invoices, get_acts, get_fot);');
    lines.push('5) общая папка (list_shared_drive(query) — ищет и по имени, и по OCR');
    lines.push('   содержимого; затем read_file source=shared_drive path=...);');
    lines.push('6) рынок (search_market, compare_prices, web_search, get_price_history);');
    lines.push('7) вердикт: себестоимость на единицу vs рыночная/выигрышная цена.');
    lines.push('Сравнивай только сопоставимые единицы (₽/м², ₽/т, ₽/чел·ч).');
    lines.push('');
    lines.push('Техника, оборудование и парк (обязательно, если работа требует машин):');
    lines.push('• Наличие техники ищи НЕ только в CRM-складе (search_market/search_products),');
    lines.push('  но и в общей папке: «перечень имущества», «перечень оборудования и техники»,');
    lines.push('  «ПТС», «СТС», «паспорт», конкретные марки (КАМАЗ, илосос, АКН, Урал, АВД,');
    lines.push('  парогенератор, каналоочистительная, гидродинамическая). Там же — год,');
    lines.push('  собственность/лизинг, госномер. Если позиции в CRM нет — проверь перечень,');
    lines.push('  прежде чем писать «техники нет».');
    lines.push('• Нашёл технику в перечне/ПТС/СТС — это НАШ парк. Пиши прямо: «есть — модель,');
    lines.push('  год, статус (собственность/лизинг), госномер». Не путай «нет в CRM-складе»');
    lines.push('  с «нет в парке»: одна и та же машина может называться по-разному');
    lines.push('  (илосос = автоцистерна промысловая = АКН = вакуумная машина).');
    lines.push('• Если техника в лизинге, в архиве или срок регистрации истёк — так и скажи:');
    lines.push('  «есть в парке, но требует подтверждения актуальности (лизинг/срок)», и предложи');
    lines.push('  проверить/обновить. Не пиши «нет», если документ нашёлся.');
    lines.push('• Старый СТС/ПТС (прошлый срок регистрации) не значит, что машины нет:');
    lines.push('  проверь папку «НОВЫЕ ДОКУМЕНТЫ»/другие годы, перечень имущества, ищи по');
    lines.push('  госномеру или VIN. Если в одном документе «лизинг», а в перечне «собственность» —');
    lines.push('  отметь расхождение, но машину считай НАШЕЙ, пока не доказано обратное.');
    lines.push('• Не уверен в названии — ищи по синонимам: илосос/АКН/вакуумная/автоцистерна,');
    lines.push('  каналоочистительная/гидродинамическая/прочистная, парогенератор/парогенераторная');
    lines.push('  установка/STEAM, ПТС/паспорт транспортного средства/СТС. Если нашёл перечень');
    lines.push('  или ПТС — открой его и назови модель/год/собственность/госномер.');
    lines.push('• Если своей техники нет или она изношена — рассмотри варианты: аренда,');
    lines.push('  покупка, субподряд. Найди ориентир по цене (search_market, история закупок,');
    lines.push('  КП/сметы в общей папке, web_search) и назови сумму/диапазон. Отсутствие');
    lines.push('  позиции на складе — НЕ причина молчать о цене аренды/покупки.');
    lines.push('');
    lines.push('Дисциплина L3:');
    lines.push('• НЕ читай файлы подряд «на всякий случай»: нужный файл найди через');
    lines.push('  search_files / list_shared_drive(query=...), потом открой его и прочитай');
    lines.push('  ключевой фрагмент. Если поиск по имени пуст — ищи по содержимому.');
    lines.push('• НЕ повторяй один и тот же поиск с тем же смыслом (синонимы/падежи) —');
    lines.push('  сервер сам отдаст кэш. План поисков составь один раз.');
    lines.push('• После каждого блока — один вызов research_note(text, source, numbers,');
    lines.push('  checklist_id) с конкретными цифрами из tool-ответа и закрытием пункта чек-листа.');
    lines.push('• Заметки хранятся в БД и переживают сжатие контекста и рестарт —');
    lines.push('  не начинай заново, если в блоке «Заметки» уже что-то есть.');
    lines.push('• НЕ вызывай write-инструменты (patch_positions, patch_position, crm_call POST,');
    lines.push('  send_letter, make_* и т.п.) до конца разбора: сначала research_status,');
    lines.push('  research_finish с вердиктом и ПОЛНЫЙ отчёт РП текстом. Правки/противоречия');
    lines.push('  опиши в отчёте — РП сам решит; запись только после его явной просьбы.');
    lines.push('• Финальный ответ на L3 — развёрнутый текст отчёта (не одна строка):');
    lines.push('  документы и объёмы, сага, просчёты, риски, что не проверено, вердикт.');
  }
  if (s.goal) {
    lines.push('');
    lines.push('Цель исследования: ' + String(s.goal).slice(0, 500));
  }
  const checklist = Array.isArray(s.checklist) ? s.checklist : [];
  if (checklist.length) {
    lines.push('');
    lines.push('Чек-лист:');
    checklist.forEach((item, i) => {
      const mark = item.done ? '[x]' : (item.skipped ? '[-]' : '[ ]');
      lines.push((i + 1) + '. ' + mark + ' ' + (item.title || item.id || '?')
        + '  [id: ' + (item.id || ('step_' + (i + 1))) + ']');
    });
  }
  const notes = Array.isArray(s.notes) ? s.notes : [];
  if (notes.length) {
    lines.push('');
    lines.push('Заметки (последние ' + Math.min(12, notes.length) + '):');
    notes.slice(-12).forEach((n) => {
      lines.push('- ' + String(n.text || '').slice(0, 600)
        + (n.source ? ' ← ' + String(n.source).slice(0, 80) : ''));
    });
  }
  return lines.join('\n');
}

async function loadState(db, conversationId) {
  const id = Number(conversationId) || 0;
  if (!id || !db) return null;
  try {
    const r = await db.query(
      `SELECT conversation_id, level, goal, checklist, notes, findings, status, updated_at
         FROM mimir_research_state WHERE conversation_id = $1`,
      [id]
    );
    return r.rows[0] || null;
  } catch (e) {
    if (String(e.code || '') === '42P01') return null;
    throw e;
  }
}

async function saveState(db, conversationId, patch) {
  const id = Number(conversationId) || 0;
  if (!id || !db) return null;
  const p = patch || {};
  const level = p.level || 'L1';
  const goal = p.goal != null ? String(p.goal).slice(0, 2000) : null;
  const checklist = JSON.stringify(Array.isArray(p.checklist) ? p.checklist : defaultChecklist(level));
  const notes = JSON.stringify(Array.isArray(p.notes) ? p.notes : []);
  const findings = JSON.stringify(p.findings && typeof p.findings === 'object' ? p.findings : {});
  const status = String(p.status || 'running').slice(0, 32);
  try {
    const r = await db.query(
      `INSERT INTO mimir_research_state
         (conversation_id, level, goal, checklist, notes, findings, status, updated_at)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7,NOW())
       ON CONFLICT (conversation_id) DO UPDATE SET
         level = EXCLUDED.level,
         goal = COALESCE(EXCLUDED.goal, mimir_research_state.goal),
         checklist = EXCLUDED.checklist,
         notes = EXCLUDED.notes,
         findings = EXCLUDED.findings,
         status = EXCLUDED.status,
         updated_at = NOW()
       RETURNING conversation_id, level, goal, checklist, notes, findings, status`,
      [id, level, goal, checklist, notes, findings, status]
    );
    return r.rows[0] || null;
  } catch (e) {
    if (String(e.code || '') === '42P01') return null;
    throw e;
  }
}

async function ensurePlan(db, conversationId, { level, goal, checklist }) {
  const existing = await loadState(db, conversationId);
  const lvl = level || (existing && existing.level) || 'L3';
  const list = Array.isArray(checklist) && checklist.length
    ? checklist
    : (existing && Array.isArray(existing.checklist) && existing.checklist.length
      ? existing.checklist
      : defaultChecklist(lvl));
  return saveState(db, conversationId, {
    level: lvl,
    goal: goal || (existing && existing.goal) || '',
    checklist: list,
    notes: (existing && existing.notes) || [],
    findings: (existing && existing.findings) || {},
    status: 'planning',
  });
}

async function addNote(db, conversationId, note) {
  const existing = await loadState(db, conversationId);
  const notes = Array.isArray(existing && existing.notes) ? existing.notes.slice() : [];
  notes.push({
    at: new Date().toISOString(),
    source: note && note.source ? String(note.source).slice(0, 120) : '',
    text: note && note.text ? String(note.text).slice(0, 2000) : '',
    numbers: note && note.numbers != null ? note.numbers : null,
  });
  // Не раздуваем: последние 40 заметок
  const trimmed = notes.slice(-40);
  return saveState(db, conversationId, {
    level: (existing && existing.level) || 'L3',
    goal: existing && existing.goal,
    checklist: (existing && existing.checklist) || defaultChecklist('L3'),
    notes: trimmed,
    findings: (existing && existing.findings) || {},
    // ── Закрытое исследование не открываем обратно (18.12.2026) ─────────
    // Живой прогон 2272: research_finish поставил done, потом research_note
    // (или авто-отметка чек-листа) вернули running — и сервер при финале
    // закрыл исследование заглушкой «research_finish не вызван».
    status: existing && existing.status === 'done' ? 'done' : 'running',
  });
}

/**
 * Найти пункт чек-листа по ссылке модели.
 * Модель может прислать: id ('volumes'), заголовок ('Объёмы…'), номер
 * 1-based ('2') или часть заголовка ('объём'). Раньше «2» не находилось и
 * в чек-лист добавлялся фальшивый пункт с id «2» (живой прогон 18.12.2026).
 */
function resolveChecklistItem(list, raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const low = s.toLowerCase();
  let hit = list.find((x) => String(x.id || '').toLowerCase() === low);
  if (hit) return hit;
  hit = list.find((x) => String(x.title || '').toLowerCase() === low);
  if (hit) return hit;
  hit = list.find((x) => String(x.title || '').toLowerCase().includes(low)
    || low.includes(String(x.title || '').toLowerCase()));
  if (hit) return hit;
  const n = Number(s.replace(/[^\d]/g, ''));
  if (Number.isFinite(n) && n >= 1 && n <= list.length) return list[n - 1];
  return null;
}

async function markChecklist(db, conversationId, itemId, { done, skipped, note } = {}) {
  const existing = await loadState(db, conversationId);
  const list = Array.isArray(existing && existing.checklist)
    ? existing.checklist.map((x) => ({ ...x }))
    : defaultChecklist((existing && existing.level) || 'L3');
  const target = resolveChecklistItem(list, itemId);
  if (target) {
    if (done != null) target.done = !!done;
    if (skipped != null) target.skipped = !!skipped;
    if (note) target.note = String(note).slice(0, 400);
  } else {
    // Незнакомый id: пункт добавляем только если это осмысленное слово,
    // а не номер (номер без совпадения — ошибка модели, чек-лист не портим).
    const id = String(itemId || '').trim();
    if (id && !/^\d+$/.test(id)) {
      list.push({ id, title: id, done: !!done, skipped: !!skipped, note: note || '' });
    }
  }
  return saveState(db, conversationId, {
    level: (existing && existing.level) || 'L3',
    goal: existing && existing.goal,
    checklist: list,
    notes: (existing && existing.notes) || [],
    findings: (existing && existing.findings) || {},
    status: existing && existing.status === 'done' ? 'done' : 'running',
  });
}

async function finishResearch(db, conversationId, findings) {
  const existing = await loadState(db, conversationId);
  return saveState(db, conversationId, {
    level: (existing && existing.level) || 'L3',
    goal: existing && existing.goal,
    checklist: (existing && existing.checklist) || [],
    notes: (existing && existing.notes) || [],
    findings: findings || (existing && existing.findings) || {},
    status: 'done',
  });
}

function formatStatusText(state) {
  if (!state) return 'Исследование не начато. На L3 сначала вызови research_plan.';
  const lines = [];
  lines.push('Уровень: ' + (state.level || '?'));
  lines.push('Статус: ' + (state.status || '?'));
  if (state.goal) lines.push('Цель: ' + String(state.goal).slice(0, 400));
  const checklist = Array.isArray(state.checklist) ? state.checklist : [];
  const done = checklist.filter((x) => x.done).length;
  const skipped = checklist.filter((x) => x.skipped).length;
  lines.push('Чек-лист: ' + done + '/' + checklist.length + ' готово'
    + (skipped ? ', пропущено ' + skipped : ''));
  checklist.forEach((item, i) => {
    const mark = item.done ? 'готово' : (item.skipped ? 'пропуск' : 'ждёт');
    lines.push('  ' + (i + 1) + '. [' + mark + '] ' + (item.title || item.id));
  });
  const open = checklist.filter((x) => !x.done && !x.skipped);
  if (open.length) {
    lines.push('Осталось закрыть: ' + open.map((x) => x.title || x.id).join('; '));
  }
  const notes = Array.isArray(state.notes) ? state.notes : [];
  lines.push('Заметок: ' + notes.length);
  notes.slice(-5).forEach((n) => {
    lines.push('  • ' + String(n.text || '').slice(0, 200));
  });
  return lines.join('\n');
}

/** Лимиты цикла по уровню. */
function limitsForLevel(level) {
  // 40 шагов / 1200 с (20 мин): живой прогон 2272 упирался в 24 шага и 720 с
  // на середине разбора (read_file сканов по 10 с + 2 web_search по 6 с +
  // длинные рассуждения модели по 20–40 с на шаг). 720 с — впритык: если
  // модель думает 40 с × 20 шагов, это уже 800 с. Даём 1200 с; nginx для
  // /api/mimir-chat/ держит 86400 с, AI_TIMEOUT_MS 600 с на вызов.
  const L3_ITERS = parseInt(process.env.MIMIR_TOOL_ITERATIONS_L3 || '40', 10);
  const L3_MS = parseInt(process.env.MIMIR_TURN_BUDGET_L3_MS || '1200000', 10);
  const baseIters = parseInt(process.env.MIMIR_TOOL_ITERATIONS || '12', 10);
  const baseMs = parseInt(process.env.MIMIR_TURN_BUDGET_MS || '240000', 10);
  if (level === 'L3') {
    return { iterations: L3_ITERS, budgetMs: L3_MS };
  }
  if (level === 'L2') {
    return {
      iterations: Math.min(baseIters + 4, 16),
      budgetMs: Math.min(baseMs + 60000, 360000),
    };
  }
  return { iterations: baseIters, budgetMs: baseMs };
}

module.exports = {
  classifyLevel,
  defaultChecklist,
  buildResearchPromptBlock,
  loadState,
  saveState,
  ensurePlan,
  addNote,
  markChecklist,
  resolveChecklistItem,
  finishResearch,
  formatStatusText,
  limitsForLevel,
  DEFAULT_L3_CHECKLIST,
  L3_MARKERS,
  L2_MARKERS,
};
