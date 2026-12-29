'use strict';
/**
 * mimir-subagent-types.js — реестр типов субагентов чата Мимира
 * (D-580, WP8). С нуля; Conductor не используется.
 *
 * Типы доменные — любые задачи чата, не только тендеры: работы, заявки,
 * склад, финансы, документы, общая папка, переписка, рынок, расчёты.
 * У каждого — назначение, белый список ТОЛЬКО read-инструментов, промпт,
 * maxTurns, модель, таймаут. Расширяемый.
 */

/** Базовый белый список read-инструментов (только чтение; write-инструментов нет). */
const READ_BASE = [
  'query_data', 'describe_schema', 'card_fields', 'get_analysis', 'get_smeta',
  'get_work', 'get_works', 'get_history', 'get_customer', 'get_correspondence',
  'get_call_summary', 'get_invoices', 'get_acts', 'get_fot', 'get_timesheet',
  'list_documents', 'read_file', 'search_files', 'find_in_document', 'list_shared_drive',
  'search_products', 'get_product', 'get_stock', 'get_price_history', 'search_market',
  'compare_prices', 'web_search', 'search_employees', 'get_employee', 'calc_check',
  'get_permits', 'check_crew_ready', 'get_checklist', 'read_contract', 'list_files',
];

const TYPES = {
  researcher: {
    id: 'researcher',
    label: 'Исследователь',
    description: 'Поиск фактов в CRM: query_data/describe_schema, профильные get_*/search_* '
      + '(работы, заявки, тендеры, заказчики, склад, финансы, сотрудники, переписка, звонки).',
    when: 'Когда нужен поиск фактов в базе по любому домену.',
    allowed_tools: READ_BASE,
    maxTurns: 8,
    timeoutMs: 120000,
    prompt: 'Ты — агент-исследователь Мимира по CRM ASGARD. Только чтение данных. '
      + 'Верни JSON {summary, facts[], sources[], gaps[]}. Каждый факт — с источником (таблица/id). Не выдумывай.',
  },
  reader: {
    id: 'reader',
    label: 'Читатель документов',
    description: 'Чтение и разбор документов/общей папки: list_documents, read_file (text/pages/OCR), '
      + 'search_files, find_in_document, list_shared_drive.',
    when: 'Когда нужно прочитать большой файл/ТЗ/ДВ/общую папку и вернуть выжимку.',
    allowed_tools: ['list_documents', 'read_file', 'search_files', 'find_in_document', 'list_shared_drive',
      'get_checklist', 'read_contract', 'list_files', 'web_search'],
    maxTurns: 8,
    timeoutMs: 120000,
    prompt: 'Ты — агент-читатель документов. Найди нужный файл, прочитай его (read_file; сканы — mode=pages/OCR), '
      + 'верни выжимку по конкретному разделу, а не весь текст. JSON {summary, facts[], sources[], gaps[]}.',
  },
  'cross-checker': {
    id: 'cross-checker',
    label: 'Проверяющий',
    description: 'Независимая проверка цифр/выводов Мимира: тезис + факты → ищет подтверждение/опровержение в БД/файлах.',
    when: 'Когда нужно перепроверить ключевые суммы/выводы вторым независимым проходом.',
    allowed_tools: READ_BASE.concat(['calc_check']),
    maxTurns: 6,
    timeoutMs: 120000,
    prompt: 'Ты — независимый проверяющий. Тебе дан тезис и факты. Найди подтверждение или опровержение в БД/файлах. '
      + 'Ответь JSON {summary, verdict:"согласен"|"не согласен"|"частично", facts[], sources[], gaps[]}. Только чтение.',
  },
  pricer: {
    id: 'pricer',
    label: 'Ценовик',
    description: 'Рынок/цены/склад: search_market, compare_prices, get_price_history, search_products, web_search.',
    when: 'Когда нужен диапазон цен/сравнение с рынком/складом.',
    allowed_tools: ['search_market', 'compare_prices', 'get_price_history', 'search_products', 'get_stock',
      'web_search', 'list_shared_drive', 'read_file', 'query_data', 'describe_schema', 'calc_check'],
    maxTurns: 7,
    timeoutMs: 120000,
    prompt: 'Ты — агент по ценам/рынку. Собери диапазон цен с источником и датой. JSON {summary, facts[], sources[], gaps[]}.',
  },
  analyst: {
    id: 'analyst',
    label: 'Аналитик',
    description: 'Свободный расчёт/сводка по данным: query_data, card_fields, get_analysis/get_smeta (read), calc_check.',
    when: 'Когда нужен расчёт/сводка/таблица по данным (деньги — через calc_check).',
    allowed_tools: ['query_data', 'describe_schema', 'card_fields', 'get_analysis', 'get_smeta',
      'get_work', 'get_invoices', 'get_acts', 'get_fot', 'get_timesheet', 'calc_check',
      'search_products', 'get_price_history', 'list_shared_drive', 'read_file', 'search_files'],
    maxTurns: 8,
    timeoutMs: 120000,
    prompt: 'Ты — агент-аналитик. Считай данные; денежные/нормативные расчёты — через calc_check, не «на глаз». '
      + 'Верни JSON {summary, facts[], sources[], gaps[]} и при необходимости таблицу в summary.',
  },
  saga: {
    id: 'saga',
    label: 'История заказчика',
    description: 'История заказчика/объекта: get_customer, get_history, get_correspondence, get_call_summary, query_data.',
    when: 'Когда нужна сводка по заказчику: выигрыш/проигрыш/суммы/контакты.',
    // 26.12.2026: расширено, чтобы субагент реально собирал аналоги тендера
    // (история + прошлые сметы/расчёты + общая папка + рыночные цены).
    allowed_tools: ['get_customer', 'get_history', 'get_correspondence', 'get_call_summary',
      'query_data', 'describe_schema', 'list_documents',
      'get_analysis', 'get_smeta', 'get_work', 'compare_prices', 'list_shared_drive',
      'read_file', 'search_files', 'find_in_document', 'get_permits', 'get_invoices',
      'get_acts', 'search_employees'],
    maxTurns: 8,
    timeoutMs: 120000,
    prompt: 'Ты — агент по истории заказчика. Верни сводку (выигрыш/проигрыш/суммы/контакты) с источниками. '
      + 'JSON {summary, facts[], sources[], gaps[]}.',
  },
  // WP10: ресёрч-субагенты (реальный веб-ресёрч: web_search_multi + web_fetch).
  'web-scout': {
    id: 'web-scout',
    label: 'Веб-разведчик',
    description: 'Поиск и чтение открытых источников: web_search_multi + web_fetch (страницы, PDF), поставщики, цены, контакты.',
    when: 'Когда нужен глубокий поиск по интернету (по кнопке «Глубокий ресёрч»).',
    allowed_tools: ['web_search_multi', 'web_fetch', 'web_search', 'calc_check'],
    maxTurns: 10,
    timeoutMs: 180000,
    prompt: 'Ты — веб-разведчик. Используй web_search_multi (список URL) и web_fetch (реально прочитай страницу/PDF). '
      + 'Верни JSON {summary, facts:[{text,url,date}], sources:[{url,title}], gaps[]}. НЕ выдумывай URL и цены — только прочитанное.',
  },
  registries: {
    id: 'registries',
    label: 'Реестры',
    description: 'Проверка компаний/контактов в открытых реестрах (ЕГРЮЛ/ФНС/карточки организаций) через web_search_multi/web_fetch.',
    when: 'Когда нужно проверить ИНН/ОГРН/адрес/контакты компании.',
    allowed_tools: ['web_search_multi', 'web_fetch', 'web_search'],
    maxTurns: 8,
    timeoutMs: 150000,
    prompt: 'Ты — агент по реестрам. Найди ИНН/ОГРН/адрес/контакты компании, прочитай страницу через web_fetch. '
      + 'JSON {summary, facts:[{text,url}], sources:[{url,title}], gaps[]}.',
  },
};

/**
 * Разрешить тип или ad hoc агента.
 * @param {string} type
 * @param {string[]} [allowedTools] — для ad hoc; фильтруется по белому списку read.
 * @returns {object}
 */
function resolveType(type, allowedTools, goal) {
  const key = String(type || '').trim().toLowerCase();
  if (TYPES[key]) return TYPES[key];
  // ad hoc: только инструменты из белого списка READ_BASE.
  const base = TYPES.researcher;
  const allowed = Array.isArray(allowedTools) && allowedTools.length
    ? allowedTools.filter((t) => READ_BASE.includes(t) || ['web_search_multi', 'web_fetch'].includes(t))
    : base.allowed_tools;
  return {
    id: key || 'researcher',
    label: 'Агент',
    description: 'Разовый агент под задачу: ' + String(goal || '').slice(0, 120),
    when: 'Разовый помощник под конкретную задачу.',
    allowed_tools: allowed,
    maxTurns: 7,
    timeoutMs: 120000,
    prompt: base.prompt,
  };
}

/** Краткий список типов для промпта Мимира. */
function typesPromptHint() {
  return Object.values(TYPES).map((t) => '- ' + t.id + ' (' + t.label + '): ' + t.description + ' Когда: ' + t.when).join('\n');
}

function listTypes() {
  return Object.values(TYPES).map((t) => ({
    id: t.id, label: t.label, description: t.description, when: t.when,
    maxTurns: t.maxTurns, timeoutMs: t.timeoutMs,
  }));
}

module.exports = { READ_BASE, TYPES, resolveType, typesPromptHint, listTypes };
