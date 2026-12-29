'use strict';

/**
 * ASGARD CRM — единый реестр моделей RouterAI.
 * Все AI-вызовы идут через https://routerai.ru/api/v1 (OpenAI-compatible).
 *
 * Тиры (октябрь 2026):
 *   DEFAULT — deepseek/deepseek-v4.1-flash-1017 (1M, дешёвый JSON, reasoning-модель)
 *   FAST    — google/gemini-3.5-flash      (1M, vision/light chat)
 *   LONG    — x-ai/grok-4.20               (2M, длинные письма/лекции)
 *
 * ВАЖНО: deepseek-v4-pro больше НЕ используется (решение заказчика 15.10.2026).
 * v4.1-flash — «думающая» модель: reasoning съедает max_tokens раньше content,
 * поэтому для коротких сводок её обязательно звать с `reasoning: { enabled: false }`
 * (см. ai-provider._callOpenAIOnce → body.reasoning). Иначе финал обрывается на
 * finish_reason=length с пустым content (класс дефекта: сырой JSON в чате Мимира).
 *
 * D-286 (заказчик 19.10.2026): перешли на deepseek-v4.1-flash-1017 — новее и
 * чище предшественницы. Замер на проде: обе отвечают за ~1.1 с, но v4.1-flash
 * вставила в JSON служебный токен `<|OPENAI|>` (`{"ok":<|OPENAI|>true}`),
 * из-за чего парсер падал. У -1017 такого нет — ответ чистый.
 */

const ROUTERAI_BASE_URL = 'https://routerai.ru/api/v1';
const ROUTERAI_CHAT_URL = `${ROUTERAI_BASE_URL}/chat/completions`;

// D-588 (25.12.2026): 1017 заменена на декабрьскую 1214 (дешевле ~2× и
// быстрее на многошаговых задачах). 1017 оставлена как legacy-алиас.
const MODEL_DEFAULT = 'deepseek/deepseek-v4.1-flash-1214';
/** Прежняя модель: оставлена только для распознавания legacy-записей. */
const MODEL_DEFAULT_LEGACY = 'deepseek/deepseek-v4.1-flash';
/** Предыдущая 1017 — старые записи настроек/чатов сводятся к 1214. */
const MODEL_DEFAULT_1017 = 'deepseek/deepseek-v4.1-flash-1017';
const MODEL_FAST = 'google/gemini-3.5-flash';
const MODEL_LONG = 'x-ai/grok-4.20';
/** Отключённая модель — оставлена только для распознавания legacy-записей в БД. */
const MODEL_DISABLED_PRO = 'deepseek/deepseek-v4-pro';
const MODEL_EMBED_PRIMARY = 'openai/text-embedding-3-large';
const MODEL_EMBED_FALLBACK = 'openai/text-embedding-3-small';

const FALLBACK_CHAIN = [MODEL_DEFAULT, MODEL_FAST, MODEL_LONG];

/**
 * Предел выходных токенов по модели.
 *
 * Зачем: разбор ведомости на 675 позиций — это ~34k токенов только массива
 * плюс обвязка JSON. При лимите 32k ответ обрывается в finish_reason=length,
 * и позиции теряются на стыках добора (тендер 2138: 675 → 318).
 *
 * Значение — ВЕРХНЯЯ граница модели, а не дефолт запроса: расчётный лимит
 * берётся как min(этот предел, потребность по числу позиций).
 */
const MODEL_MAX_OUTPUT_TOKENS = {
  // ИЗМЕРЕНО 12.11.2026 пробой tools/probe_output_limit.js на routerai:
  //   max_tokens=32000 → stopReason=length (оборвано)
  //   max_tokens=48000 → stopReason=stop, outputTokens=45978
  //   max_tokens=64000 → stopReason=stop, outputTokens=19590
  // То есть фактический предел ответа ~46k, а не 128k из паспорта модели.
  // Пока здесь стояло 128k, бюджет считал ведомость на 673 позиции
  // «влезающей одним вызовом», нарезка не включалась, и разбор молча
  // обрывался на 115 позициях. Значение — это РЕАЛЬНЫЙ предел провайдера,
  // а не обещание модели: писать сюда больше, чем отдаёт провайдер, нельзя.
  [MODEL_DEFAULT]: 46_000,
  [MODEL_DEFAULT_1017]: 46_000,
  [MODEL_DEFAULT_LEGACY]: 46_000,
  [MODEL_FAST]: 46_000,
  [MODEL_LONG]: 128_000,
};

/** Предел выхода для модели; неизвестная модель → консервативные 32k. */
function maxOutputTokensFor(modelId) {
  const id = String(modelId || '').trim();
  if (MODEL_MAX_OUTPUT_TOKENS[id]) return MODEL_MAX_OUTPUT_TOKENS[id];
  // Legacy-имена и алиасы нормализуем.
  const norm = typeof normalizeModelId === 'function' ? normalizeModelId(id) : id;
  return MODEL_MAX_OUTPUT_TOKENS[norm] || 32_000;
}

/** Цены RouterAI, ₽ за 1M токенов (каталог routerai.ru, декабрь 2026). */
const ROUTERAI_PRICES = {
  // 1214: по каталогу RouterAI ~2.2× дешевле 1017 (prompt 2.99e-6 vs 6.72e-6 USD/токен).
  [MODEL_DEFAULT]: { input: 5, output: 9 },
  [MODEL_DEFAULT_1017]: { input: 11, output: 22 },
  // Прежняя модель — та же цена; нужна, пока в БД есть legacy-записи.
  [MODEL_DEFAULT_LEGACY]: { input: 11, output: 22 },
  [MODEL_FAST]: { input: 150, output: 903 },
  [MODEL_LONG]: { input: 118, output: 237 },
  'google/gemini-3.1-flash-lite': { input: 25, output: 152 },
  'google/gemini-3.5-flash-lite': { input: 30, output: 253 },
  'google/gemini-3.5-flash': { input: 154, output: 928 },
  'openai/gpt-5.5': { input: 508, output: 3052 },
  [MODEL_EMBED_PRIMARY]: { input: 13, output: 0 },
  [MODEL_EMBED_FALLBACK]: { input: 13, output: 0 },
};

/** Legacy bare IDs → RouterAI (переходный период для старых UI/DB записей). */
const LEGACY_MODEL_MAP = {
  'gpt-5.5': MODEL_DEFAULT,
  'gpt-5.4': MODEL_FAST,
  'grok-4.20-fast': MODEL_LONG,
  'grok-4.20': MODEL_LONG,
  'gemini-2.5-flash': MODEL_FAST,
  'gemini-3.5-flash': MODEL_FAST,
  'deepseek-v4-pro': MODEL_DEFAULT,
  // Отключённую v4-pro тоже сводим к дефолту: старые записи в БД/настройках
  // не должны «оживлять» списанную модель.
  [MODEL_DISABLED_PRO]: MODEL_DEFAULT,
  // D-286: предшественница v4.1-flash → новая -1017. Записи в settings,
  // mimir-сессиях и историях переписки автоматически переезжают на новую.
  [MODEL_DEFAULT_LEGACY]: MODEL_DEFAULT,
  // D-588: 1017 → 1214 (старые записи настроек/фронта v2 сводятся к 1214).
  [MODEL_DEFAULT_1017]: MODEL_DEFAULT,
  'deepseek-v4.1-flash-1017': MODEL_DEFAULT,
};

/** Токен-бюджеты для letter-context-builder (оставляем запас под output/reasoning). */
const LETTER_CONTEXT_BUDGETS = {
  [MODEL_DEFAULT]: 480_000,
  [MODEL_FAST]: 480_000,
  [MODEL_LONG]: 900_000,
};

const CHAT_MODELS = [
  {
    id: MODEL_DEFAULT,
    label: 'DeepSeek V4.1 Flash 1214',
    short_hint: '🧠 Думающая, с данными CRM',
    description: 'Дешёвая модель с 1M контекстом. Видит БД, помнит диалог, JSON-ответы.',
    capabilities: {
      knows_crm_data: true,
      uses_chat_history: true,
      pros: ['Самая дешёвая 1M', 'Хороший JSON', 'Conductor + email + hints'],
      cons: ['Без vision', 'Медленнее Grok на длинных текстах'],
    },
    system_mode: 'full',
    default: true,
  },
  {
    id: MODEL_FAST,
    label: 'Gemini 3.5 Flash',
    short_hint: '⚡ Быстрая, vision/OCR',
    description: '1M контекст, multimodal. Light-чат, OCR, быстрые вопросы.',
    capabilities: {
      knows_crm_data: false,
      uses_chat_history: false,
      pros: ['Vision/OCR', 'Быстрый ответ', 'structured_outputs'],
      cons: ['Light mode — без полного CRM-контекста', 'Дороже DeepSeek на output'],
    },
    system_mode: 'light',
  },
  {
    id: MODEL_LONG,
    label: 'Grok 4.20',
    short_hint: '🚀 2M контекст, письма',
    description: '2M контекст для длинных писем, переписки и академии.',
    capabilities: {
      knows_crm_data: true,
      uses_chat_history: true,
      pros: ['2M контекст', 'Длинные документы', 'Быстрый стрим'],
      cons: ['Дороже DeepSeek', 'Может уступать в SQL/русском'],
    },
    system_mode: 'full',
  },
];

/** UI-модели для composer писем (те же 3 тира). */
const LETTER_AI_MODELS = [
  { id: MODEL_DEFAULT, label: 'DeepSeek V4.1 Flash 1214', hint: '1M · дешёвая JSON · ×1.0', default: true },
  { id: MODEL_FAST, label: 'Gemini 3.5 Flash', hint: '1M · vision/light · быстрая', default: false },
  { id: MODEL_LONG, label: 'Grok 4.20', hint: '2M · длинные письма', default: false },
];

function normalizeModelId(id) {
  if (!id || typeof id !== 'string') return MODEL_DEFAULT;
  const trimmed = id.trim();
  if (LEGACY_MODEL_MAP[trimmed]) return LEGACY_MODEL_MAP[trimmed];
  return trimmed;
}

function getRouterAiPrice(apiId) {
  return ROUTERAI_PRICES[apiId] || ROUTERAI_PRICES[MODEL_DEFAULT];
}

function calculateRouterAiCostRub(apiId, usage = {}) {
  const prices = getRouterAiPrice(apiId);
  const inTok = Number(usage.inputTokens ?? usage.input_tokens) || 0;
  const outTok = Number(usage.outputTokens ?? usage.output_tokens) || 0;
  if (inTok === 0 && outTok === 0) return 0;
  const rub =
    (inTok / 1_000_000) * prices.input +
    (outTok / 1_000_000) * prices.output;
  return Math.round(rub * 10000) / 10000;
}

function getLetterContextBudget(modelId) {
  const norm = normalizeModelId(modelId);
  return LETTER_CONTEXT_BUDGETS[norm] || LETTER_CONTEXT_BUDGETS[MODEL_DEFAULT];
}

function getChatModelsForUi() {
  return CHAT_MODELS.map((m) => ({
    id: m.id,
    label: m.label,
    short_hint: m.short_hint || '',
    description: m.description,
    capabilities: m.capabilities || {},
    system_mode: m.system_mode,
    default: !!m.default,
    requires_usd_balance: false,
  }));
}

function getChatModel(id) {
  const norm = normalizeModelId(id);
  return CHAT_MODELS.find((m) => m.id === norm) || null;
}

function getDefaultChatModel() {
  return CHAT_MODELS.find((m) => m.default) || CHAT_MODELS[0];
}

// ── PlusVibe backup gateway (sticky failover при пустой казне RouterAI) ───────
/** Кандидаты base URL (без хвоста /chat/completions). gw первым — plusvibeapi.ru часто мёртв по 443. */
const PLUSVIBE_BASE_URLS = [
  'https://gw.plusvibeapi.ru/v1',
  'https://plusvibeapi.ru/v1',
];
const PLUSVIBE_CHAT_URL = `${PLUSVIBE_BASE_URLS[0]}/chat/completions`;

/**
 * RouterAI api_id → PlusVibe model id.
 * D-588: :mint снят провайдером (HTTP 503), 1214 — рабочий канал PlusVibe.
 */
const PLUSVIBE_DEFAULT_MODEL = 'deepseek-v4.1-flash-1214';
const PLUSVIBE_MODEL_MAP = {
  [MODEL_DEFAULT]: PLUSVIBE_DEFAULT_MODEL,
  [MODEL_DEFAULT_1017]: PLUSVIBE_DEFAULT_MODEL,
  [MODEL_DEFAULT_LEGACY]: PLUSVIBE_DEFAULT_MODEL,
  [MODEL_DISABLED_PRO]: PLUSVIBE_DEFAULT_MODEL,
  'deepseek/deepseek-v4.1-flash-1214': PLUSVIBE_DEFAULT_MODEL,
  'deepseek-v4.1-flash-1214': PLUSVIBE_DEFAULT_MODEL,
  'deepseek-v4.1-flash-1017': PLUSVIBE_DEFAULT_MODEL,
  [MODEL_FAST]: 'google/gemini-3.8-flash',
  'google/gemini-3.5-flash': 'google/gemini-3.8-flash',
  'google/gemini-2.5-flash': 'google/gemini-3.8-flash',
  'google/gemini-2.5-flash-lite': 'google/gemini-3.1-flash-lite',
  'google/gemini-3.1-flash-lite': 'google/gemini-3.1-flash-lite',
  'google/gemini-3.5-flash-lite': 'google/gemini-3.1-flash-lite',
  [MODEL_LONG]: 'grok-4.7',
  'x-ai/grok-4.20': 'grok-4.7',
  'grok-4.20': 'grok-4.7',
  [MODEL_EMBED_PRIMARY]: 'text-embedding-3-small',
  [MODEL_EMBED_FALLBACK]: 'text-embedding-3-small',
  'openai/text-embedding-3-large': 'text-embedding-3-small',
  'openai/text-embedding-3-small': 'text-embedding-3-small',
};

/**
 * Перевести RouterAI model id в PlusVibe.
 * Неизвестная: для deepseek-*-1017/1214 → живой 1214; иначе strip vendor/ если есть.
 */
function toPlusVibeModelId(routerAiId) {
  const raw = String(routerAiId || '').trim();
  if (!raw) return PLUSVIBE_MODEL_MAP[MODEL_DEFAULT];
  const norm = normalizeModelId(raw);
  if (PLUSVIBE_MODEL_MAP[raw]) return PLUSVIBE_MODEL_MAP[raw];
  if (PLUSVIBE_MODEL_MAP[norm]) return PLUSVIBE_MODEL_MAP[norm];
  if (/deepseek-v4\.1-flash-(?:1017|1214)/i.test(raw)) {
    return PLUSVIBE_DEFAULT_MODEL;
  }
  // bare id without vendor prefix if PlusVibe uses bare names
  const bare = raw.includes('/') ? raw.split('/').pop() : raw;
  if (PLUSVIBE_MODEL_MAP[bare]) return PLUSVIBE_MODEL_MAP[bare];
  return raw;
}

function chatUrlToEmbeddingsUrl(chatUrl) {
  return String(chatUrl || '').replace(/\/chat\/completions\/?$/, '/embeddings');
}

function chatUrlToBase(chatUrl) {
  return String(chatUrl || '').replace(/\/chat\/completions\/?$/, '');
}

module.exports = {
  ROUTERAI_BASE_URL,
  ROUTERAI_CHAT_URL,
  PLUSVIBE_BASE_URLS,
  PLUSVIBE_CHAT_URL,
  PLUSVIBE_MODEL_MAP,
  toPlusVibeModelId,
  chatUrlToEmbeddingsUrl,
  chatUrlToBase,
  MODEL_DEFAULT,
  MODEL_DEFAULT_1017,
  MODEL_DEFAULT_LEGACY,
  MODEL_FAST,
  MODEL_LONG,
  MODEL_DISABLED_PRO,
  MODEL_EMBED_PRIMARY,
  MODEL_EMBED_FALLBACK,
  FALLBACK_CHAIN,
  MODEL_MAX_OUTPUT_TOKENS,
  maxOutputTokensFor,
  ROUTERAI_PRICES,
  LEGACY_MODEL_MAP,
  LETTER_CONTEXT_BUDGETS,
  CHAT_MODELS,
  LETTER_AI_MODELS,
  normalizeModelId,
  getRouterAiPrice,
  calculateRouterAiCostRub,
  getLetterContextBudget,
  getChatModelsForUi,
  getChatModel,
  getDefaultChatModel,
};
