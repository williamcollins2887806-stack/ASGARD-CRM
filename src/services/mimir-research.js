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
  /сделай\s+анализ/i,
  /сделать\s+анализ/i,
  /(?:^|[^а-яёa-z])выбери(?![а-яёa-z])/iu,
  /(?:^|[^а-яёa-z])выбрать(?![а-яёa-z])/iu,
  /(?:^|[^а-яёa-z])подбери(?![а-яёa-z])/iu,
  /(?:^|[^а-яёa-z])подобрать(?![а-яёa-z])/iu,
  /(?:^|[^а-яёa-z])оцени(?![а-яёa-z])/iu,
  /(?:^|[^а-яёa-z])оценить(?![а-яёa-z])/iu,
  /что\s+лучше/i,
  /что\s+хуже/i,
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
 * @param {{forceLevel?: string}} [opts] — forceLevel только внутренний
 * @returns {'L1'|'L2'|'L3'}
 */
function classifyLevel(text, opts) {
  const o = opts || {};
  if (o.forceLevel === 'L1' || o.forceLevel === 'L2' || o.forceLevel === 'L3') {
    return o.forceLevel;
  }

  const src = String(text || '').trim();
  if (!src) return 'L1';

  // ── D-580 (WP2-2.1): правила ТИПА ВОПРОСА — ДО маркеров L3 ─────────────
  // Дефект: «проанализируй кратко: что такое тендерный разбор» получало L3
  // (маркер «проанализируй»), гоняло 25 шагов и поднимало старые заметки
  // 2272. Правило: «кратко/коротко/в двух словах/одной строкой/что такое/
  // как работает/чем отличается» БЕЗ явного объекта (тендер #N, заявка #N,
  // номер id) → L1 (определение/справка). С явным объектом — L2 (короткий
  // ответ по факту, но всё же сверка).
  // ВАЖНО: в JS `\b` с кириллицей не работает (кириллица — не \w), поэтому
  // все границы слов — через Unicode-знаки/Digital lookaround, не `\b`.
  const BRIEF_RE = /(?:^|[^а-яёa-z])(?:кратко|коротко|в\s+двух\s+словах|одной\s+строкой|одним\s+словом|определение|что\s+такое|что\s+значит|как\s+работает|чем\s+отличается)(?![а-яёa-z])/iu;
  // Явный объект: тендер/заявка/работа/просчёт + номер, или просто номер #123.
  const OBJECT_RE = /(?:№|#)\s*\d+|(?:тендер|заявк|заяв[аеу]|работ[аеуы])\s*(?:№|#|\d+)|(?:tender_id|pre_tender_id|work_id|session_uid)\s*[:=]?\s*[^\s]+/iu;
  const brief = BRIEF_RE.test(src);
  if (brief) {
    // При явном объекте — L2, иначе L1. «Кратко» в тексте важнее маркеров L3.
    return OBJECT_RE.test(src) ? 'L2' : 'L1';
  }

  for (const re of L3_MARKERS) {
    if (re.test(src)) return 'L3';
  }
  // Несколько сущностей / периодов — тоже L3 (границы — Unicode-safe)
  const entityHits = (src.match(/(?:^|[^а-яёa-z])(?:тендер|работ[аыуе]|просч[её]т|заказчик|контрагент|смета)(?![а-яёa-z])/giu) || []).length;
  if (entityHits >= 3) return 'L3';
  if (/(?:^|[^а-яёa-z])(?:за\s+\d+\s*(?:год|лет|месяц|месяцев)|за\s+полгода|истори[яи]|все\s+тендеры)(?![а-яёa-z])/iu.test(src)) {
    return 'L3';
  }

  for (const re of L2_MARKERS) {
    if (re.test(src)) return 'L2';
  }

  return 'L1';
}

/**
 * Задача-выгрузка: РП просит собрать файл/таблицу/список по данным CRM.
 *
 * Почему отдельно от L1/L2/L3 (25.12.2026, беседа 1293):
 * «Выгрузи всех сотрудников… в excel» классифицировалось как L1 с лимитом
 * 14 вызовов инструментов. Модель тратила их на разведку схемы, получала
 * «бюджет хода исчерпан» и отвечала «Excel не собрал». Это не глубокий
 * разбор (L3-чек-лист тендера здесь не нужен), но и не короткий факт:
 * нужен широкий бюджет на схему → SQL → файл.
 */
const EXPORT_TASK_RE = /(?:^|[^а-яёa-z])(?:выгруз[а-яёa-z]*|экспорт[а-яёa-z]*|экспортир[а-яёa-z]*|сделай\s+(?:таблиц[а-яёa-z]*|excel|эксель|xlsx|файл)|собери\s+(?:таблиц[а-яёa-z]*|excel|эксель|xlsx|файл|список)|сохрани\s+.*?(?:excel|xlsx|эксель|файл)|скинь\s+.*?(?:excel|xlsx|эксель|файл)|пришли\s+.*?(?:excel|xlsx|эксель|файл)|в\s+(?:excel|эксель|xlsx)|excel-?файл|файл\s+(?:excel|xlsx|эксель))(?![а-яёa-z])/iu;

function isExportTask(text) {
  const src = String(text || '').trim();
  if (!src) return false;
  // «что такое excel» — справка, а не выгрузка.
  if (/(?:^|[^а-яёa-z])(?:что\s+такое|что\s+значит|определение|как\s+работает)(?![а-яёa-z])/iu.test(src)
    && !/(?:выгруз|выгрузи|экспорт|сделай|собери|сохрани|скинь|пришли)/iu.test(src)) return false;
  return EXPORT_TASK_RE.test(src);
}

/** Вид задачи: export — нужен файл/выгрузка; normal — обычный вопрос. */
function classifyTaskKind(text) {
  return isExportTask(text) ? 'export' : 'normal';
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
  // ── D-585 (21.12.2026): плейбук L3 зависит от ДОМЕНА ───────────────────
  // Дефект: в личном чате на «сделай анализ роботов-пылесосов до 40–50 тыс.»
  // Мимир уходил в тендерный плейбук (сага заказчика, просчёты, КАМАЗ/илосос)
  // и мог снова подтянуть 2272. Тендерный плейбук — только когда объект есть
  // (тендер/заявка/работа в контексте) ИЛИ вопрос явно про тендер/смету.
  const isTenderDomain = s.tenderDomain === true;
  if (level === 'L3' || level === 'L2') {
    lines.push('');
    if (isTenderDomain) {
      lines.push('Плейбук L3 (тендер/заявка/работа):');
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
    } else {
      lines.push('Плейбук L3 (общая задача — НЕ тендер; не подтягивай тендеры и старые разборы, если о них не просили):');
      lines.push('1) пойми предмет и критерии выбора из вопроса (бюджет, назначение, ограничения);');
      lines.push('2) свои данные: CRM/склад (search_market, compare_prices, query_data),');
      lines.push('   общая папка (list_shared_drive(query) → read_file source=shared_drive);');
      lines.push('3) внешние данные: web_search / web_search_multi / web_fetch — реально прочитай');
      lines.push('   2–4 источника (цены, характеристики, отзывы), сверь между собой;');
      lines.push('4) посчитай и сравни в одинаковых единицах (calc_check), выдели 2–3 варианта;');
      lines.push('5) вердикт: что выбрать и почему, что не проверено.');
      lines.push('Сотрудники — search_employees/get_employee; документы вне тендера — read_file по имени.');
      lines.push('Тендерный разбор подключай ТОЛЬКО если РП спросил про конкретный тендер/заявку.');
    }
    lines.push('');
    if (!isTenderDomain) {
      lines.push('Техника и парк (только если вопрос про работы/выезды/технику нашей компании):');
    } else {
      lines.push('Техника, оборудование и парк (обязательно, если работа требует машин):');
    }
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
    if (isTenderDomain) {
      lines.push('  документы и объёмы, сага, просчёты, риски, что не проверено, вердикт.');
    } else {
      lines.push('  суть задачи и критерии, собранные факты с источниками, расчёт/сравнение,');
      lines.push('  рекомендация (2–3 варианта), что не проверено.');
    }
  }
  // ── D-585 (21.12.2026): старый план L3 не всплывает в новом вопросе ──
  // Инцидент: в личном чате после разбора тендера 2272 на вопрос «Привет»
  // и «Кто такой Хосе» Мимир подмешивал «Цель исследования: Оценить тендер
  // 2272…», чек-лист 7/7 и заметки 2272 — потому что buildResearchPromptBlock
  // печатал их для ЛЮБОГО уровня, даже L1. Теперь цель/чек-лист/заметки —
  // только для L3 и только своего объекта.
  if (level === 'L3') {
    if (s.goal) {
      lines.push('');
      lines.push('Цель исследования (ТОЛЬКО для текущего вопроса; если новый вопрос про другое — не используй эти пункты): '
        + String(s.goal).slice(0, 500));
    }
    const checklist = Array.isArray(s.checklist) ? s.checklist : [];
    if (checklist.length) {
      lines.push('');
      lines.push('Чек-лист текущего разбора:');
      checklist.forEach((item, i) => {
        const mark = item.done ? '[x]' : (item.skipped ? '[-]' : '[ ]');
        lines.push((i + 1) + '. ' + mark + ' ' + (item.title || item.id || '?')
          + '  [id: ' + (item.id || ('step_' + (i + 1))) + ']');
      });
    }
    const notes = Array.isArray(s.notes) ? s.notes : [];
    if (notes.length) {
      lines.push('');
      lines.push('Заметки текущего разбора (последние ' + Math.min(12, notes.length) + '):');
      notes.slice(-12).forEach((n) => {
        lines.push('- ' + String(n.text || '').slice(0, 600)
          + (n.source ? ' ← ' + String(n.source).slice(0, 80) : ''));
      });
    }
  }
  return lines.join('\n');
}

/**
 * D-580 (WP2-2.1): ключ объекта для заметок исследования.
 *
 * Раньше `mimir_research_state` был привязан только к `conversation_id`, и
 * заметки 2272 пересказывались в другой вопрос (2280/определение). Теперь
 * состояние фильтруется по `object_key` = корень цепочки (`tender-2272`,
 * `pre_tender-900`, `work-55`) или `'general'` для личного чата. Старые строки
 * без колонки (до миграции V579) читаются как `'general'` — поведение не
 * ломается, но новые записи изолированы по объекту.
 */
function objectKeyOf(opts) {
  const o = opts || {};
  const k = String(o.objectKey || o.object_key || '').trim();
  return k ? k.slice(0, 120) : 'general';
}

async function loadState(db, conversationId, opts) {
  const id = Number(conversationId) || 0;
  if (!id || !db) return null;
  const ok = objectKeyOf(opts);
  try {
    // Сначала с object_key (после V579), затем без — на непрокаченном контуре.
    try {
      const r = await db.query(
        `SELECT conversation_id, object_key, level, goal, checklist, notes, findings, status, updated_at
           FROM mimir_research_state WHERE conversation_id = $1 AND object_key = $2`,
        [id, ok]
      );
      if (r.rows && r.rows.length) return r.rows[0];
      // Нет записи для этого объекта — не отдаём чужие заметки: пусть модель
      // начнёт план заново (и не перескажет 2272 в другом объекте).
      if (ok !== 'general') return null;
    } catch (e1) {
      if (String(e1.code || '') !== '42703' && String(e1.code || '') !== '42P01') throw e1;
    }
    const r2 = await db.query(
      `SELECT conversation_id, level, goal, checklist, notes, findings, status, updated_at
         FROM mimir_research_state WHERE conversation_id = $1`,
      [id]
    );
    const row = r2.rows[0] || null;
    if (!row) return null;
    // Старая строка без object_key: отдаём только в 'general' (личный чат),
    // чтобы не тащить чужие заметки в объектный вопрос.
    if (ok !== 'general') return null;
    return row;
  } catch (e) {
    if (String(e.code || '') === '42P01') return null;
    throw e;
  }
}

async function saveState(db, conversationId, patch, opts) {
  const id = Number(conversationId) || 0;
  if (!id || !db) return null;
  const p = patch || {};
  const ok = objectKeyOf(Object.assign({}, opts, p.object_key ? { objectKey: p.object_key } : {}));
  const level = p.level || 'L1';
  const goal = p.goal != null ? String(p.goal).slice(0, 2000) : null;
  const checklist = JSON.stringify(Array.isArray(p.checklist) ? p.checklist : defaultChecklist(level));
  const notes = JSON.stringify(Array.isArray(p.notes) ? p.notes : []);
  const findings = JSON.stringify(p.findings && typeof p.findings === 'object' ? p.findings : {});
  const status = String(p.status || 'running').slice(0, 32);
  try {
    // После V579: ключ (conversation_id, object_key). ON CONFLICT — по новому
    // уникальному индексу (миграция меняет PK на составной).
    try {
      const r = await db.query(
        `INSERT INTO mimir_research_state
           (conversation_id, object_key, level, goal, checklist, notes, findings, status, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8,NOW())
         ON CONFLICT (conversation_id, object_key) DO UPDATE SET
           level = EXCLUDED.level,
           goal = COALESCE(EXCLUDED.goal, mimir_research_state.goal),
           checklist = EXCLUDED.checklist,
           notes = EXCLUDED.notes,
           findings = EXCLUDED.findings,
           status = EXCLUDED.status,
           updated_at = NOW()
         RETURNING conversation_id, object_key, level, goal, checklist, notes, findings, status`,
        [id, ok, level, goal, checklist, notes, findings, status]
      );
      return r.rows[0] || null;
    } catch (e1) {
      if (String(e1.code || '') !== '42703' && String(e1.code || '') !== '42P01' && String(e1.code || '') !== '42P10') throw e1;
    }
    // До V579: старый PK conversation_id, без object_key.
    const r2 = await db.query(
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
    return r2.rows[0] || null;
  } catch (e) {
    if (String(e.code || '') === '42P01') return null;
    throw e;
  }
}

async function ensurePlan(db, conversationId, { level, goal, checklist, objectKey, fresh } = {}, opts) {
  const o = Object.assign({}, opts, objectKey ? { objectKey } : {});
  const existing = await loadState(db, conversationId, o);
  const lvl = level || (existing && existing.level) || 'L3';
  // D-585: fresh=true — новый L3-разбор по другой теме: старые чек-лист,
  // заметки и выводы НЕ наследуются (иначе новый вопрос продолжает 2272).
  if (fresh) {
    return saveState(db, conversationId, {
      level: lvl,
      goal: goal || '',
      checklist: Array.isArray(checklist) && checklist.length ? checklist : defaultChecklist(lvl),
      notes: [],
      findings: {},
      status: 'planning',
    }, o);
  }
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
  }, o);
}

async function addNote(db, conversationId, note, opts) {
  const o = opts || {};
  const existing = await loadState(db, conversationId, o);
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
  }, o);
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

async function markChecklist(db, conversationId, itemId, { done, skipped, note, auto, evidence } = {}, opts) {
  const o = opts || {};
  const existing = await loadState(db, conversationId, o);
  const list = Array.isArray(existing && existing.checklist)
    ? existing.checklist.map((x) => ({ ...x }))
    : defaultChecklist((existing && existing.level) || 'L3');
  const target = resolveChecklistItem(list, itemId);
  // ── D-580 (WP2-2.2): доказательство закрытия пункта ──────────────────
  // Раньше «7/7» означало лишь «вызван инструмент». Теперь авто-закрытие
  // пишет evidence {tool, at, auto:true} и note «проверено вызовом <tool>»,
  // а пользовательски значимые пункты (verdict/market/calcs) считаются
  // закрытыми по ВЫВОДУ только через research_note/research_finish.
  const ev = evidence && typeof evidence === 'object' ? {
    tool: evidence.tool ? String(evidence.tool).slice(0, 80) : '',
    at: evidence.at || new Date().toISOString(),
    auto: evidence.auto != null ? !!evidence.auto : !!auto,
  } : (auto ? { tool: '', at: new Date().toISOString(), auto: true } : null);
  if (target) {
    if (done != null) target.done = !!done;
    if (skipped != null) target.skipped = !!skipped;
    if (note) target.note = String(note).slice(0, 400);
    if (ev) target.evidence = ev;
    // Ручная заметка (research_note) заменяет авто-доказательство на ручное.
    if (!auto && !ev && note) target.evidence = target.evidence && target.evidence.tool
      ? Object.assign({}, target.evidence, { auto: false })
      : null;
  } else {
    // Незнакомый id: пункт добавляем только если это осмысленное слово,
    // а не номер (номер без совпадения — ошибка модели, чек-лист не портим).
    const id = String(itemId || '').trim();
    if (id && !/^\d+$/.test(id)) {
      list.push({
        id, title: id, done: !!done, skipped: !!skipped, note: note || '',
        ...(ev ? { evidence: ev } : {}),
      });
    }
  }
  return saveState(db, conversationId, {
    level: (existing && existing.level) || 'L3',
    goal: existing && existing.goal,
    checklist: list,
    notes: (existing && existing.notes) || [],
    findings: (existing && existing.findings) || {},
    status: existing && existing.status === 'done' ? 'done' : 'running',
  }, o);
}

async function finishResearch(db, conversationId, findings, opts) {
  const o = opts || {};
  const existing = await loadState(db, conversationId, o);
  return saveState(db, conversationId, {
    level: (existing && existing.level) || 'L3',
    goal: existing && existing.goal,
    checklist: (existing && existing.checklist) || [],
    notes: (existing && existing.notes) || [],
    findings: findings || (existing && existing.findings) || {},
    status: 'done',
  }, o);
}

function formatStatusText(state) {
  if (!state) return 'Исследование не начато. На L3 сначала вызови research_plan.';
  const lines = [];
  lines.push('Уровень: ' + (state.level || '?'));
  lines.push('Статус: ' + (state.status || '?'));
  if (state.goal) lines.push('Цель: ' + String(state.goal).slice(0, 400));
  const checklist = Array.isArray(state.checklist) ? state.checklist : [];
  // D-580 (WP2-2.2): «готово» по выводу vs «вызвано, вывод не записан».
  // Авто-закрытие (evidence.auto=true) не считается закрытым по существу —
  // модель должна записать вывод через research_note (тогда auto=false).
  // Старые пункты без evidence трактуем как ручные.
  const substantive = (x) => x && x.done && !(x.evidence && x.evidence.auto === true);
  const done = checklist.filter(substantive).length;
  const calledOnly = checklist.filter((x) => x && x.done && x.evidence && x.evidence.auto === true).length;
  const skipped = checklist.filter((x) => x.skipped).length;
  lines.push('Чек-лист: ' + done + '/' + checklist.length + ' готово'
    + (calledOnly ? ' (ещё ' + calledOnly + ' — только вызов инструмента, вывод не записан)' : '')
    + (skipped ? ', пропущено ' + skipped : ''));
  checklist.forEach((item, i) => {
    let mark = item.done ? 'готово' : (item.skipped ? 'пропуск' : 'ждёт');
    if (item.done && item.evidence && item.evidence.auto === true) {
      mark = 'вызвано' + (item.evidence.tool ? ' (' + item.evidence.tool + ')' : '') + ', вывод не записан';
    }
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

/**
 * Лимиты хода с учётом вида задачи.
 * Для выгрузки и продолжения — широкий бюджет (как L3), но без L3-чек-листа.
 * ordinary — обычный L1-вопрос: 14 вызовов, 12 витков; если не уложился,
 * api сам поднимает до L2 (l1BudgetEscalated) — «короткий факт» не тратит
 * 14 вызовов на разведку.
 */
function limitsForTask(level, taskKind) {
  if (taskKind === 'export' || taskKind === 'continue' || taskKind === 'ordinary') {
    return {
      iterations: parseInt(process.env.MIMIR_TOOL_ITERATIONS_L3 || '40', 10),
      budgetMs: parseInt(process.env.MIMIR_TURN_BUDGET_L3_MS || '1200000', 10),
      toolCallsCap: parseInt(process.env.MIMIR_TOTAL_TOOL_CALLS || '70', 10),
      resultCharsCap: parseInt(process.env.MIMIR_TOTAL_RESULT_CHARS || '1800000', 10),
      width: 'wide',
    };
  }
  const lim = limitsForLevel(level);
  return {
    iterations: lim.iterations,
    budgetMs: lim.budgetMs,
    toolCallsCap: parseInt(process.env.MIMIR_TOTAL_TOOL_CALLS
      || (level === 'L3' ? '70' : (level === 'L2' ? '28' : '14')), 10),
    resultCharsCap: parseInt(process.env.MIMIR_TOTAL_RESULT_CHARS
      || (level === 'L3' ? '1800000' : '600000'), 10),
    width: 'narrow',
  };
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
  limitsForTask,
  isExportTask,
  classifyTaskKind,
  objectKeyOf,
  DEFAULT_L3_CHECKLIST,
  L3_MARKERS,
  L2_MARKERS,
};
