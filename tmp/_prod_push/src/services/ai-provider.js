/**
 * ASGARD CRM - AI Provider Service
 *
 * Абстракция над AI-провайдерами (Anthropic Claude, OpenAI)
 * Поддерживает обычные запросы и стриминг
 * Автоматический fallback при недоступности основного провайдера
 */

'use strict';

const db = require('./db');
const {
  ROUTERAI_CHAT_URL,
  PLUSVIBE_BASE_URLS,
  PLUSVIBE_CHAT_URL,
  MODEL_DEFAULT,
  MODEL_FAST,
  MODEL_EMBED_PRIMARY,
  MODEL_EMBED_FALLBACK,
  normalizeModelId,
  toPlusVibeModelId,
  chatUrlToEmbeddingsUrl,
  chatUrlToBase,
} = require('./ai-models');

/** Текст для РП, когда на роутере ИИ кончились деньги (не технический 402). */
const TREASURY_EMPTY_MSG =
  'Один закрыл врата — манеты в казне кончились. Ждём пополнения, и снова в путь.';

/** Оба ключа пусты — основная и резервная казна. */
const TREASURY_BOTH_EMPTY_MSG =
  'Казна совсем пуста — нет манет ни на основном, ни на резервном ключе.';

const GATEWAY_SETTINGS_KEY = 'llm_gateway_active';

/**
 * Структурированная ошибка AI-провайдера.
 * Позволяет вызывающему коду понять что именно произошло
 * и показать пользователю человеческое сообщение.
 *
 * code: 'insufficient_funds' | 'rate_limit' | 'auth' | 'bad_request'
 *     | 'provider_error' | 'upstream_error' | 'timeout' | 'network'
 *     | 'empty_response' | 'unknown'
 */
class AIProviderError extends Error {
  constructor({ code, status, providerMessage, body, cause, requestSummary, bothEmpty }) {
    const msg = providerMessage || `AI provider error (${code}${status ? ' ' + status : ''})`;
    super(msg);
    this.name = 'AIProviderError';
    this.code = code;
    this.status = status || null;
    this.providerMessage = providerMessage || null;
    this.body = body || null;
    this.cause = cause || null;
    this.requestSummary = requestSummary || null;
    this.bothEmpty = !!bothEmpty;
  }

  /** Человекочитаемое сообщение для UI (рус.) */
  userMessage() {
    switch (this.code) {
      case 'insufficient_funds':
        // Мимир не падает «техничкой» — говорит прямо, в духе зала.
        return this.bothEmpty ? TREASURY_BOTH_EMPTY_MSG : TREASURY_EMPTY_MSG;
      case 'rate_limit':
        return 'AI-провайдер временно ограничил запросы (rate limit). Подождите 30–60 секунд и попробуйте снова.';
      case 'auth':
        return 'Ошибка авторизации в AI-провайдере. Проверьте API-ключ в настройках.';
      case 'bad_request':
        return `AI-провайдер отклонил запрос${this.providerMessage ? ': ' + this.providerMessage : ' (некорректный формат)'}.`;
      case 'provider_error':
      case 'upstream_error':
        return 'Сбой на стороне AI-провайдера. Попробуйте через минуту.';
      case 'timeout':
        return 'AI не ответил за отведённое время. Попробуйте ещё раз, при повторе — уменьшите объём документов.';
      case 'network':
        return 'Не удалось связаться с AI-провайдером (сетевая ошибка). Проверьте интернет/прокси.';
      case 'empty_response':
        return 'AI вернул пустой ответ. Возможные причины: сработал контентный фильтр, упёрлись в лимит токенов или провайдер вернул мусор. См. логи сервера.';
      default:
        return this.providerMessage || 'Неизвестная ошибка AI-провайдера. См. логи сервера.';
    }
  }
}

/**
 * Распознать «кончились деньги» по ошибке любого вида (AIProviderError,
 * сырой Error, строка HTTP 402 / Insufficient balance).
 * @param {unknown} err
 * @returns {boolean}
 */
function isInsufficientFundsError(err) {
  if (!err) return false;
  if (err instanceof AIProviderError && err.code === 'insufficient_funds') return true;
  if (err && err.code === 'insufficient_funds') return true;
  const msg = String(
    (err && err.providerMessage) || (err && err.message) || err || ''
  );
  if (/Insufficient balance|balance_rub|недостаточно средств|insufficient.*(funds|balance|credit)|пополните сч[её]т/i.test(msg)) {
    return true;
  }
  if (/\b402\b/.test(msg) && /fund|balance|credit|средств|манет|казн/i.test(msg)) return true;
  if (Number(err && err.status) === 402) return true;
  return false;
}

/**
 * Сообщение для чата/UI: казна → викинг-текст, иначе userMessage / текст ошибки.
 * Никогда не отдаёт сырой stack — только короткую фразу для РП.
 * @param {unknown} err
 * @returns {{ code: string, message: string }}
 */
function friendlyChatError(err) {
  if (isInsufficientFundsError(err)) {
    const both = err && (err.bothEmpty === true || err.providerMessage === TREASURY_BOTH_EMPTY_MSG
      || String(err.message || '').includes('совсем пуста'));
    return {
      code: 'insufficient_funds',
      message: both ? TREASURY_BOTH_EMPTY_MSG : TREASURY_EMPTY_MSG,
    };
  }
  if (err instanceof AIProviderError) {
    return { code: String(err.code || 'provider_error'), message: err.userMessage() };
  }
  const msg = String((err && err.message) || err || 'провайдер не ответил').slice(0, 400);
  return { code: 'provider_error', message: msg || 'провайдер не ответил' };
}

/**
 * Классифицировать HTTP-ответ routerai/OpenAI-compatible в код ошибки.
 * Анализирует и статус, и тело (там часто текстом написано "Недостаточно средств").
 */
function _classifyHttpError(status, bodyText) {
  const t = (bodyText || '').toLowerCase();
  if (status === 402 || /недостаточно средств|insufficient.*(funds|balance|credit)|пополните счет|пополните счёт/i.test(bodyText || '')) {
    return 'insufficient_funds';
  }
  if (status === 401 || status === 403) return 'auth';
  if (status === 429 || /rate.?limit|too many requests/i.test(t)) return 'rate_limit';
  if (status === 400 || status === 422) return 'bad_request';
  if (status >= 500 && status < 600) return 'upstream_error';
  return 'provider_error';
}

/**
 * Попытаться вытащить читаемое сообщение из тела ошибки routerai/OpenAI.
 * Форматы: {"error":"..."} / {"error":{"message":"..."}} / plain text
 */
function _extractProviderMessage(bodyText) {
  if (!bodyText) return null;
  try {
    const j = JSON.parse(bodyText);
    if (typeof j.error === 'string') return j.error;
    if (j.error?.message) return j.error.message;
    if (j.message) return j.message;
  } catch (_) { /* not json */ }
  // обрезаем для UI
  return bodyText.length > 300 ? bodyText.substring(0, 300) + '…' : bodyText;
}

// Конфигурация из переменных окружения (начальные значения)
let AI_PROVIDER = process.env.AI_PROVIDER || 'openai';
let ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
let ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6-20250514';
let OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
// RouterAI: дефолт deepseek/deepseek-v4.1-flash (1M, дешёвый JSON; reasoning-модель —
// для коротких сводок звать с reasoning:{enabled:false}, см. ai-models.js).
let OPENAI_MODEL = process.env.OPENAI_MODEL || MODEL_DEFAULT;
// Потолок ответа по умолчанию. Было 8000 — этого не хватало на разбор
// больших тендеров: ответ обрывался на середине массива позиций
// (тендер 2133, 553 тыс. символов документов). Провайдер принимает
// и больше; явный maxTokens в вызове всё равно главнее.
const AI_MAX_TOKENS = parseInt(process.env.AI_MAX_TOKENS || '64000', 10);
const AI_TEMPERATURE = parseFloat(process.env.AI_TEMPERATURE || '0.6');
const AI_TIMEOUT_MS = parseInt(process.env.AI_TIMEOUT_MS || '600000', 10); // 600 sec = 10 мин. Sonnet 4.6 с 1M контекстом и большим thinking может думать долго на сложных просчётах.

// API endpoints (default: routerai.ru — OpenAI-compatible proxy to Claude)
const ANTHROPIC_URL = process.env.ANTHROPIC_URL || 'https://api.anthropic.com/v1/messages';
let OPENAI_URL = process.env.OPENAI_URL || ROUTERAI_CHAT_URL;

/** Резервный шлюз PlusVibe (sticky failover при 402 на primary). */
let BACKUP_OPENAI_API_KEY = process.env.AI_BACKUP_API_KEY || process.env.PLUSVIBE_CHAT_API_KEY || '';
let BACKUP_OPENAI_URL = process.env.AI_BACKUP_URL || PLUSVIBE_CHAT_URL;

/** Активный шлюз: 'primary' | 'backup'. Persisted in settings.llm_gateway_active. */
let _activeGateway = 'primary';
let _gatewayStateLoaded = false;
let _gatewayStatePromise = null;
/** Запомненный живой chat URL резерва (как preferredUrl у mimir-live). */
let _backupPreferredChatUrl = null;

// ─────────────────────────────────────────────────────────────────────────────
// STUB-режим для локальной разработки без расхода баланса.
// Если ключ начинается с 'stub-' — новые Conductor-методы (searchWeb, embed,
// completeWithStream) возвращают замоканные результаты правильной формы и НЕ
// делают сетевых вызовов. Это позволяет прогонять оркестратор/UI/структурные
// smoke-тесты без денег. Реальные AI-вызовы — только когда ключ настоящий.
// (Существующие complete()/stream()/runAgentLoop() сохраняют прежнее поведение,
//  включая встроенный demo-режим при полностью пустых ключах.)
// ─────────────────────────────────────────────────────────────────────────────
function _isStubKey(k) {
  return typeof k === 'string' && k.startsWith('stub-');
}
/** Включён ли stub-режим для OpenAI/routerai-пути (основной для Conductor). */
function isStubMode() {
  return _isStubKey(OPENAI_API_KEY) || (!OPENAI_API_KEY && _isStubKey(ANTHROPIC_API_KEY));
}

// DB settings cache
let _dbKeysLoaded = false;
/** In-flight загрузка ключей: параллельные complete() ждут один и тот же Promise. */
let _dbKeysPromise = null;

/**
 * Загрузить AI ключи из БД settings (key = 'ai_config')
 * Вызывается один раз при первом запросе.
 *
 * ВАЖНО (OCR-zero, 05.11.2026): раньше `_dbKeysLoaded = true` ставился ДО await
 * db.query. Параллельные vision-батчи OCR (concurrency 8–16) видели флаг true,
 * возвращались с пустыми ключами и попадали в demo-stub (~87 символов /
 * «AI-провайдер не настроен»). Эти заглушки писались в documents.ocr_text как
 * done — Мимир читал мусор, повторный OCR не запускался.
 */
async function _loadKeysFromDB() {
  if (_dbKeysLoaded) return;
  if (!_dbKeysPromise) {
    _dbKeysPromise = (async () => {
      try {
        const result = await db.query("SELECT value_json FROM settings WHERE key = 'ai_config'");
        if (result.rows[0]?.value_json) {
          let parsed = JSON.parse(result.rows[0].value_json);
          // IndexedDB sync может хранить вложенно
          const cfg = parsed.value_json ? JSON.parse(parsed.value_json) : parsed;

          if (cfg.anthropic_api_key && !ANTHROPIC_API_KEY) {
            ANTHROPIC_API_KEY = cfg.anthropic_api_key;
            console.log('[AI Provider] Anthropic API key loaded from DB settings');
          }
          if (cfg.openai_api_key && !OPENAI_API_KEY) {
            OPENAI_API_KEY = cfg.openai_api_key;
            console.log('[AI Provider] OpenAI API key loaded from DB settings');
          }
          if (cfg.backup_openai_api_key && !BACKUP_OPENAI_API_KEY) {
            BACKUP_OPENAI_API_KEY = cfg.backup_openai_api_key;
            console.log('[AI Provider] Backup (PlusVibe) API key loaded from DB settings');
          }
          if (cfg.backup_openai_url && !process.env.AI_BACKUP_URL) {
            BACKUP_OPENAI_URL = String(cfg.backup_openai_url).trim() || BACKUP_OPENAI_URL;
            console.log('[AI Provider] Backup OpenAI URL:', BACKUP_OPENAI_URL);
          }
          if (cfg.provider && !process.env.AI_PROVIDER) AI_PROVIDER = cfg.provider;
          if (cfg.anthropic_model && !process.env.ANTHROPIC_MODEL) ANTHROPIC_MODEL = cfg.anthropic_model;
          // Env wins over DB for model/url so clone can pin DeepSeek Flash + local proxy without fighting settings.
          if (cfg.openai_model && !process.env.OPENAI_MODEL) OPENAI_MODEL = normalizeModelId(cfg.openai_model);
          if (cfg.openai_url && !process.env.OPENAI_URL) {
            OPENAI_URL = cfg.openai_url;
            console.log('[AI Provider] Custom OpenAI URL:', OPENAI_URL);
          } else if (process.env.OPENAI_URL) {
            console.log('[AI Provider] OPENAI_URL from env:', OPENAI_URL);
          }
          if (process.env.OPENAI_MODEL) {
            OPENAI_MODEL = normalizeModelId(process.env.OPENAI_MODEL);
          }
        }
      } catch (e) {
        // settings table may not have ai_config key yet — that's fine
      } finally {
        _dbKeysLoaded = true;
      }
      // Sticky gateway — после ключей, чтобы hasBackupKey() был актуален.
      try { await _loadGatewayState(); } catch (_) { /* ignore */ }
    })();
  }
  await _dbKeysPromise;
}

function hasBackupKey() {
  return !!(BACKUP_OPENAI_API_KEY && String(BACKUP_OPENAI_API_KEY).trim()
    && !_isStubKey(BACKUP_OPENAI_API_KEY));
}

async function _loadGatewayState() {
  if (_gatewayStateLoaded) return;
  if (!_gatewayStatePromise) {
    _gatewayStatePromise = (async () => {
      try {
        const r = await db.query(
          'SELECT value_json FROM settings WHERE key = $1',
          [GATEWAY_SETTINGS_KEY]
        );
        if (r.rows[0]?.value_json) {
          let st = r.rows[0].value_json;
          if (typeof st === 'string') {
            try { st = JSON.parse(st); } catch (_) { st = {}; }
          }
          if (st && st.gateway === 'backup' && hasBackupKey()) {
            _activeGateway = 'backup';
            if (st.preferred_chat_url) _backupPreferredChatUrl = st.preferred_chat_url;
            console.log('[AI Provider] Sticky gateway restored: backup');
          }
        }
      } catch (_) { /* settings may miss key */ }
      finally { _gatewayStateLoaded = true; }
    })();
  }
  await _gatewayStatePromise;
}

async function _persistGatewayState(extra = {}) {
  const payload = {
    gateway: _activeGateway,
    switched_at: extra.switched_at || new Date().toISOString(),
    reason: extra.reason || null,
    preferred_chat_url: _backupPreferredChatUrl || null,
  };
  try {
    await db.query(`
      INSERT INTO settings (key, value_json, updated_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()
    `, [GATEWAY_SETTINGS_KEY, JSON.stringify(payload)]);
  } catch (e) {
    console.warn('[AI Provider] gateway state save failed:', e.message);
  }
}

/**
 * Включить sticky backup (все последующие chat/embed → PlusVibe).
 * @param {string} [reason]
 */
async function activateBackup(reason) {
  if (!hasBackupKey()) return false;
  if (_activeGateway === 'backup') return true;
  _activeGateway = 'backup';
  console.warn('[AI Provider] STICKY → backup (PlusVibe):', reason || 'insufficient_funds');
  await _persistGatewayState({ reason: reason || 'insufficient_funds' });
  return true;
}

/** Вернуть primary после успешного probe казны RouterAI. */
async function restorePrimary(reason) {
  if (_activeGateway === 'primary') return false;
  _activeGateway = 'primary';
  console.warn('[AI Provider] STICKY → primary (RouterAI):', reason || 'primary_ok');
  await _persistGatewayState({ reason: reason || 'primary_ok' });
  return true;
}

function getActiveGateway() {
  return _activeGateway;
}

/** Кандидаты chat URL для резерва (preferred первым). */
function _backupChatUrlCandidates() {
  const list = [];
  if (_backupPreferredChatUrl) list.push(_backupPreferredChatUrl);
  const configured = String(BACKUP_OPENAI_URL || '').trim();
  if (configured && !list.includes(configured)) list.push(configured);
  for (const base of PLUSVIBE_BASE_URLS) {
    const u = base.replace(/\/$/, '') + '/chat/completions';
    if (!list.includes(u)) list.push(u);
  }
  return list;
}

/**
 * Активный endpoint: url + key + gateway + mapModel.
 * @returns {{gateway:'primary'|'backup', chatUrl:string, apiKey:string, embeddingsUrl:string, baseUrl:string, mapModel:Function, supportsImages:boolean, supportsStt:boolean}}
 */
function resolveLlmEndpoint() {
  const mapPrimary = (id) => normalizeModelId(id || OPENAI_MODEL);
  if (_activeGateway === 'backup' && hasBackupKey()) {
    const chatUrl = _backupPreferredChatUrl
      || String(BACKUP_OPENAI_URL || PLUSVIBE_CHAT_URL).trim()
      || PLUSVIBE_CHAT_URL;
    return {
      gateway: 'backup',
      chatUrl,
      apiKey: BACKUP_OPENAI_API_KEY,
      embeddingsUrl: chatUrlToEmbeddingsUrl(chatUrl),
      baseUrl: chatUrlToBase(chatUrl),
      mapModel: (id) => toPlusVibeModelId(id || OPENAI_MODEL),
      supportsImages: false,
      supportsStt: false,
    };
  }
  return {
    gateway: 'primary',
    chatUrl: OPENAI_URL,
    apiKey: OPENAI_API_KEY,
    embeddingsUrl: chatUrlToEmbeddingsUrl(OPENAI_URL),
    baseUrl: chatUrlToBase(OPENAI_URL),
    mapModel: mapPrimary,
    supportsImages: true,
    supportsStt: true,
  };
}

function mapModelForGateway(modelId, gateway) {
  if (gateway === 'backup') return toPlusVibeModelId(modelId);
  return normalizeModelId(modelId);
}

function _bothEmptyError(inner) {
  return new AIProviderError({
    code: 'insufficient_funds',
    status: 402,
    providerMessage: TREASURY_BOTH_EMPTY_MSG,
    body: inner && inner.body,
    cause: inner,
    bothEmpty: true,
    requestSummary: inner && inner.requestSummary,
  });
}

/**
 * Convert multimodal content blocks to OpenAI format.
 * - 'text' blocks → kept as-is
 * - 'image' blocks → converted to OpenAI image_url format
 * - 'document' blocks (PDF) → skipped (OpenAI doesn't support PDF documents)
 */
function _convertContentForOpenAI(contentArray) {
  if (!Array.isArray(contentArray)) return contentArray;

  const result = [];
  for (const block of contentArray) {
    if (block.type === 'text') {
      result.push(block);
    } else if (block.type === 'image' && block.source?.type === 'base64') {
      result.push({
        type: 'image_url',
        image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` }
      });
    } else if (block.type === 'image_url') {
      // Already in OpenAI native format — pass through as-is (used by pdf-ocr.js)
      result.push(block);
    } else if (block.type === 'document') {
      // OpenAI doesn't support PDF documents — skip with warning
      console.warn('[AI Provider] Skipping document block — OpenAI does not support PDF document input');
    }
  }

  // If only text blocks remain, simplify to string
  if (result.length === 1 && result[0].type === 'text') {
    return result[0].text;
  }
  return result.length > 0 ? result : '';
}

/**
 * Получить текущую конфигурацию AI
 * Note: DB keys are loaded lazily in complete() — values here may be stale before first AI call
 */
function getConfig() {
  const ep = resolveLlmEndpoint();
  return {
    provider: AI_PROVIDER,
    model: AI_PROVIDER === 'anthropic' ? ANTHROPIC_MODEL : OPENAI_MODEL,
    maxTokens: AI_MAX_TOKENS,
    temperature: AI_TEMPERATURE,
    hasAnthropicKey: !!ANTHROPIC_API_KEY,
    hasOpenAIKey: !!OPENAI_API_KEY,
    hasBackupKey: hasBackupKey(),
    activeGateway: _activeGateway,
    // AP5: для agent tool-calling (прямой доступ к URL и ключу) — активный шлюз
    openaiUrl: ep.chatUrl,
    openaiKey: ep.apiKey,
    primaryOpenaiUrl: OPENAI_URL,
    primaryOpenaiKey: OPENAI_API_KEY,
    backupOpenaiUrl: BACKUP_OPENAI_URL,
    backupOpenaiKeyMask: BACKUP_OPENAI_API_KEY
      ? (BACKUP_OPENAI_API_KEY.slice(0, 4) + '****' + BACKUP_OPENAI_API_KEY.slice(-4))
      : '',
  };
}

/**
 * Получить текущего провайдера
 */
function getProvider() {
  return AI_PROVIDER;
}

/**
 * Вызов Anthropic Claude API
 */
async function callAnthropic({ system, messages, maxTokens, temperature, stream = false }) {
  if (!ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY not configured');
  }

  const body = {
    model: ANTHROPIC_MODEL,
    max_tokens: maxTokens || AI_MAX_TOKENS,
    temperature: temperature ?? AI_TEMPERATURE,
    system: system || '',
    messages: messages.map(m => ({
      role: m.role,
      content: m.content
    })),
    stream: stream
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), stream ? AI_TIMEOUT_MS * 3 : AI_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2024-10-22',
        'anthropic-beta': 'pdfs-2024-09-25'
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError') throw new Error(`Anthropic API timeout after ${AI_TIMEOUT_MS}ms`);
    throw err;
  }

  if (!response.ok) {
    clearTimeout(timeoutId);
    const errorText = await response.text();
    throw new Error(`Anthropic API error ${response.status}: ${errorText}`);
  }

  if (stream) {
    // Для стриминга: не очищаем timeout здесь — ответственность вызывающего
    clearTimeout(timeoutId);
    return response;
  }

  clearTimeout(timeoutId);

  const data = await response.json();

  // Извлекаем текст из ответа Claude
  let text = '';
  if (data.content && Array.isArray(data.content)) {
    text = data.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('');
  }

  return {
    text: text,
    usage: {
      inputTokens: data.usage?.input_tokens || 0,
      outputTokens: data.usage?.output_tokens || 0
    },
    model: data.model,
    stopReason: data.stop_reason
  };
}

/**
 * Резолв символического ключа модели (например 'opus-4-7', 'sonnet-4-6',
 * 'yandex-pro') в реальный api_id для запроса к провайдеру.
 * Conductor-агенты передают символические ключи (mimir-conductor/models-config.js),
 * а провайдеру нужен конкретный имя модели. Если переданное имя — не ключ
 * из models-config (например уже 'deepseek/deepseek-v4-pro'), нормализуем legacy IDs.
 *
 * Возвращает:
 *   - api_id если ключ найден и НЕ disabled
 *   - null если ключ найден и помечен disabled (вызывающий должен сам решить)
 *   - оригинальную строку если ключ не найден в models-config
 */
function _resolveModelKey(model) {
  if (!model || typeof model !== 'string') return model;
  try {
    const mc = require('./mimir-conductor/models-config');
    const m = mc.getModel(model);
    if (!m) return normalizeModelId(model);       // не наш ключ — legacy/normalize
    if (m.disabled || m.api_id == null) return null; // явно отключён (например embeddings)
    return normalizeModelId(m.api_id);
  } catch (_) { return model; }
}

/**
 * Вызов OpenAI API с fallback-цепочкой моделей.
 * Если первая попытка падает с 5xx/timeout/network/model_not_found —
 * пробуем следующую модель из getFallbackChain(symbolic_key).
 */
async function callOpenAI(opts) {
  // Резолв ключа + получение fallback-цепочки
  const originalModel = opts.model;  let chain = null;
  if (originalModel) {
    const resolved = _resolveModelKey(originalModel);
    if (resolved === null) {
      throw new AIProviderError({
        code: 'model_disabled', status: 0,
        providerMessage: `Модель «${originalModel}» помечена disabled в models-config (провайдер offline)`
      });
    }
    // Получаем цепочку через models-config (символический ключ → fallback цепочка)
    try {
      const mc = require('./mimir-conductor/models-config');
      chain = mc.getFallbackChain(originalModel);
      // Если первая из цепочки = resolved api_id — оставим как есть.
      // Если resolved отличается от api_id (например, через settings override) — поставим в начало.
      if (chain[0] !== resolved) chain = [resolved, ...chain.filter((x) => x !== resolved)];
    } catch (_) { chain = [resolved]; }
  } else {
    try {
      const mc = require('./mimir-conductor/models-config');
      chain = mc.getFallbackChain('sonnet-4-6');
      if (!chain || !chain.length) chain = [OPENAI_MODEL];
    } catch (_) { chain = [OPENAI_MODEL]; }
  }

  // Внутренний помощник: вызов одной модели с retry на rate_limit (общий лимит ключа).
  // 3 попытки с backoff 5→10→20с. Между попытками НЕ меняем модель — ждём слот.
  // ВЕСЬ вызов проходит через AI_SEMAPHORE (max 3 concurrent — лимит RouterAI).
  let _AI_SEM = null;
  try { _AI_SEM = require('./mimir-conductor/semaphore').AI_SEMAPHORE; } catch (_) {}
  async function callWithRateLimitRetry(apiId) {
    const RATE_LIMIT_RETRIES = 3;
    let attempt = 0;
    const doCall = async () => {
      while (true) {
        try {
          return await _callOpenAIOnce({ ...opts, model: apiId });
        } catch (err) {
          if (!_isRateLimitError(err) || attempt >= RATE_LIMIT_RETRIES) throw err;
          const delaySec = 5 * Math.pow(2, attempt); // 5, 10, 20
          console.warn(`[AI Provider] rate-limit на «${apiId}» (попытка ${attempt + 1}/${RATE_LIMIT_RETRIES + 1}): ${err.providerMessage || err.message}. Жду ${delaySec}с…`);
          await _sleep(delaySec * 1000);
          attempt++;
        }
      }
    };
    // Приоритет слота (15.12.2026): чат/модалки РП — interactive, всё
    // остальное (OCR-батчи, массовые прогоны) — background. Один слот из
    // трёх зарезервирован под интерактив, иначе OCR держал все три и РП
    // ждал ответ 6–12 минут.
    const prio = opts && opts.priority === 'interactive' ? 'interactive' : 'background';
    return _AI_SEM ? await _AI_SEM.run(doCall, prio) : await doCall();
  }

  let lastErr = null;
  let triedGatewayFailover = false;
  for (let i = 0; i < chain.length; i++) {
    const apiId = chain[i];
    try {
      const result = await callWithRateLimitRetry(apiId);
      if (i > 0) {
        console.warn(`[AI Provider] FALLBACK успешен: ${chain.slice(0, i).join('→')} → ${apiId} (опт 1-${i} не сработали)`);
        result.fallback_chain_used = chain.slice(0, i + 1);
      }
      // Запоминаем какая модель реально ответила — для корректного учёта стоимости
      result._actual_api_id = apiId;
      result._gateway = getActiveGateway();
      return result;
    } catch (err) {
      lastErr = err;
      // 402 на primary → sticky backup и один повтор той же модели (не крутим цепочку на пустом ключе).
      if (
        !triedGatewayFailover
        && isInsufficientFundsError(err)
        && getActiveGateway() === 'primary'
        && hasBackupKey()
      ) {
        triedGatewayFailover = true;
        await activateBackup('insufficient_funds_on_primary');
        console.warn(`[AI Provider] primary 402 → retry на backup, модель «${apiId}»`);
        try {
          const result = await callWithRateLimitRetry(apiId);
          result._actual_api_id = apiId;
          result._gateway = 'backup';
          result.gateway_failover = true;
          return result;
        } catch (err2) {
          lastErr = err2;
          if (isInsufficientFundsError(err2)) {
            throw _bothEmptyError(err2);
          }
          throw err2;
        }
      }
      if (isInsufficientFundsError(err) && getActiveGateway() === 'backup') {
        throw _bothEmptyError(err);
      }
      const isRetriable = _isRetriableError(err);
      const hasNext = i < chain.length - 1;
      if (isRetriable && hasNext) {
        console.warn(`[AI Provider] Модель «${apiId}» упала (${err.code || err.status || 'err'}: ${err.providerMessage || err.message}), пробую «${chain[i+1]}»`);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/** Признаки ошибки, для которых стоит пробовать fallback: 5xx, timeout, network, model_disabled, model_not_found. */
function _isRetriableError(err) {
  if (!err) return false;
  const code = err.code;
  const status = Number(err.status) || 0;
  if (code === 'timeout' || code === 'network' || code === 'model_disabled') return true;
  if (status >= 500 && status < 600) return true;
  // 403/404 от провайдера на конкретную модель (model_not_found / not_available) — тоже фолбэк
  if (status === 403 || status === 404) return true;
  const msg = String(err.providerMessage || err.message || '').toLowerCase();
  if (msg.includes('temporarily unavailable') || msg.includes('not available') || msg.includes('not found')) return true;
  // Generic 400 «Request error» при перегрузе провайдера — retriable (fallback chain).
  if (status === 400) {
    const isInvalidReq = /invalid|validation|required|missing|schema|format/i.test(msg);
    if (!isInvalidReq) return true;
  }
  return false;
}

/** Rate-limit / concurrent-streams — НЕ переключаем модель, а ждём и повторяем (общий лимит ключа). */
function _isRateLimitError(err) {
  if (!err) return false;
  if (err.code === 'rate_limit') return true;
  const status = Number(err.status) || 0;
  if (status === 429) return true;
  const msg = String(err.providerMessage || err.message || '').toLowerCase();
  if (msg.includes('rate limit') || msg.includes('too many requests') || msg.includes('concurrent streams')) return true;
  return false;
}

/** sleep helper для backoff. */
function _sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/** Внутренний единичный вызов OpenAI (без fallback-логики). */
async function _callOpenAIOnce({ system, messages, maxTokens, temperature, stream = false, model = null, tools = null, plugins = null, verbosity = null, responseFormat = null, reasoning = null }) {
  await _loadGatewayState();
  const ep = resolveLlmEndpoint();
  if (!ep.apiKey) {
    throw new Error(ep.gateway === 'backup'
      ? 'BACKUP_OPENAI_API_KEY not configured'
      : 'OPENAI_API_KEY not configured');
  }

  // OpenAI использует system message внутри массива messages
  const openaiMessages = [];
  if (system) {
    openaiMessages.push({ role: 'system', content: system });
  }
  openaiMessages.push(...messages.map(m => {
    // AP5: assistant messages с tool_calls и tool results проходят as-is
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content || '' };
    if (m.role === 'assistant' && m.tool_calls) return { role: 'assistant', content: m.content || null, tool_calls: m.tool_calls };
    return {
      role: m.role,
      content: typeof m.content === 'string' ? m.content : _convertContentForOpenAI(m.content)
    };
  }));

  const body = {
    model: ep.mapModel(model || OPENAI_MODEL),
    max_tokens: maxTokens || AI_MAX_TOKENS,
    temperature: temperature ?? AI_TEMPERATURE,
    messages: openaiMessages,
    stream: stream
  };
  // AP5: tool-calling support
  if (tools && tools.length > 0) body.tools = tools;
  // AP6: routerai plugins (web search, file-parser) — на PlusVibe plugins часто нет
  if (plugins && plugins.length > 0 && ep.gateway === 'primary') body.plugins = plugins;
  // AP6: verbosity (для Anthropic моделей через routerai = output_config.effort, "max" = extended thinking)
  if (verbosity) body.verbosity = verbosity;
  // AP6: structured outputs / json_schema
  if (responseFormat) body.response_format = responseFormat;
  // Reasoning-контроль для «думающих» моделей (deepseek-v4.1-flash):
  // reasoning:{enabled:false} отдаёт весь бюджет под content. Без него модель
  // на коротких max_tokens уходит в finish_reason=length с пустым content
  // (класс дефекта: сырой объект-ответ записывался в чат Мимира).
  //
  // ── Автоотключение на малом бюджете (23.11.2026) ────────────────────────
  // Флаг работал, только если вызывающий передал его сам. Забыли — и
  // «думающая» модель тратит ВЕСЬ ответ на chain-of-thought: content пустой,
  // finish_reason=length, сервис молча уходит в фолбэк. На проде так было с
  // письмом ОБС (obs-letter-ai, maxTokens 900): ИИ «писал» письмо, а на деле
  // не писал ни разу — каждый раз фолбэк, и это не видно глазами, письмо-то
  // собирается.
  //
  // Порог 4000: ниже него reasoning-модель физически не успевает и подумать,
  // и ответить. Для больших бюджетов поведение не меняем — там reasoning
  // полезен и места хватает. Явный `reasoning` от вызывающего всегда главнее.
  if (reasoning) body.reasoning = reasoning;
  else if ((Number(body.max_tokens) || AI_MAX_TOKENS) < 4000) body.reasoning = { enabled: false };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), stream ? AI_TIMEOUT_MS * 3 : AI_TIMEOUT_MS);

  const urlCandidates = ep.gateway === 'backup' ? _backupChatUrlCandidates() : [ep.chatUrl];
  let response;
  let usedUrl = urlCandidates[0];
  let lastNetErr = null;
  try {
    for (let ui = 0; ui < urlCandidates.length; ui++) {
      usedUrl = urlCandidates[ui];
      try {
        response = await fetch(usedUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + ep.apiKey
          },
          body: JSON.stringify(body),
          signal: controller.signal
        });
        if (ep.gateway === 'backup' && response) {
          _backupPreferredChatUrl = usedUrl;
        }
        break;
      } catch (err) {
        lastNetErr = err;
        if (err.name === 'AbortError') throw err;
        if (ui < urlCandidates.length - 1) {
          console.warn(`[AI Provider] backup URL fail ${usedUrl}: ${err.message}, пробую следующий`);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    clearTimeout(timeoutId);
    const reqSummary = {
      model: body.model, gateway: ep.gateway, url: usedUrl,
      has_plugins: !!body.plugins, plugins_ids: body.plugins?.map(p=>p.id),
      verbosity: body.verbosity, has_tools: !!body.tools, max_tokens: body.max_tokens,
      messages_count: body.messages?.length
    };
    if (err.name === 'AbortError') {
      console.error('[AI Provider] TIMEOUT after', AI_TIMEOUT_MS, 'ms. Request:', JSON.stringify(reqSummary));
      throw new AIProviderError({
        code: 'timeout', status: null,
        providerMessage: `OpenAI API timeout after ${AI_TIMEOUT_MS}ms`,
        requestSummary: reqSummary, cause: err
      });
    }
    console.error('[AI Provider] NETWORK error:', (err || lastNetErr).message, '| Request:', JSON.stringify(reqSummary));
    throw new AIProviderError({
      code: 'network', status: null,
      providerMessage: (err || lastNetErr).message || 'network error',
      requestSummary: reqSummary, cause: err || lastNetErr
    });
  }

  if (!response.ok) {
    clearTimeout(timeoutId);
    const errorText = await response.text();
    const reqSummary = {
      model: body.model, gateway: ep.gateway, url: usedUrl,
      has_plugins: !!body.plugins, plugins_ids: body.plugins?.map(p=>p.id),
      verbosity: body.verbosity, has_tools: !!body.tools, max_tokens: body.max_tokens,
      messages_count: body.messages?.length,
      first_msg_content_type: typeof body.messages?.[0]?.content,
      first_msg_blocks: Array.isArray(body.messages?.[0]?.content) ? body.messages[0].content.map(b=>b.type) : null
    };
    const code = _classifyHttpError(response.status, errorText);
    const providerMessage = _extractProviderMessage(errorText);
    // Структурированный лог
    console.error(`[AI Provider] HTTP ${response.status} (${code}) from ${ep.gateway}`);
    console.error('  provider_message:', providerMessage);
    console.error('  request_summary:', JSON.stringify(reqSummary));
    console.error('  raw_body (first 2000 chars):', errorText.substring(0, 2000));
    throw new AIProviderError({
      code, status: response.status,
      providerMessage, body: errorText.substring(0, 2000),
      requestSummary: reqSummary
    });
  }

  if (stream) {
    clearTimeout(timeoutId);
    return response;
  }

  clearTimeout(timeoutId);

  const data = await response.json();

  // AP6: детальное логирование если ответ подозрительный (пустой content)
  const choice = data.choices?.[0] || {};
  // DeepSeek Flash/reasoning: иногда финальный текст в content, иногда только reasoning при малом max_tokens.
  // Берём content; если пусто и нет tool_calls — не подставляем reasoning как ответ (это chain-of-thought).
  let content = choice.message?.content;
  if (typeof content !== 'string') content = content == null ? '' : String(content);
  const hasToolCalls = Array.isArray(choice.message?.tool_calls) && choice.message.tool_calls.length > 0;
  const isEmpty = (!content || (typeof content === 'string' && content.trim().length === 0)) && !hasToolCalls;
  if (isEmpty) {
    console.error('[AI Provider] EMPTY response from routerai (no content & no tool_calls)');
    console.error('  finish_reason:', choice.finish_reason);
    console.error('  model:', data.model);
    console.error('  usage:', JSON.stringify(data.usage));
    console.error('  message keys:', Object.keys(choice.message || {}));
    console.error('  raw choice (first 1500 chars):', JSON.stringify(choice).substring(0, 1500));
    if (data.error) console.error('  data.error:', JSON.stringify(data.error));
    // Не бросаем здесь — оставляем решение caller'у (некоторые сценарии умеют переотправить).
    // Но для удобства caller-а возвращаем флаг _empty.
  }

  // Agent-loop: если Claude вернул tool_calls с пустым content — это значит он просит
  // нас выполнить инструмент. Логируем что именно он хочет вызвать, чтобы понять
  // нужен ли agent loop или достаточно отключить нативные tools (плагины routerai
  // должны выполняться на стороне routerai, не должны приходить как tool_calls).
  if (hasToolCalls && (!content || (typeof content === 'string' && content.trim().length === 0))) {
    console.warn('[AI Provider] Claude вернул tool_calls без content (finish_reason=' + choice.finish_reason + ')');
    console.warn('  tool_calls count:', choice.message.tool_calls.length);
    choice.message.tool_calls.slice(0, 5).forEach((tc, i) => {
      console.warn(`  tool_call[${i}]:`, JSON.stringify({
        id: tc.id,
        type: tc.type,
        function_name: tc.function?.name,
        function_args_sample: typeof tc.function?.arguments === 'string'
          ? tc.function.arguments.substring(0, 300)
          : JSON.stringify(tc.function?.arguments || {}).substring(0, 300)
      }));
    });
    console.warn('  usage:', JSON.stringify(data.usage));
    console.warn('  model:', data.model);
  }

  // Усреднённая оценка ~4 символа на токен (для русского/смешанного контента),
  // используется как фолбэк когда провайдер не возвращает usage в ответе (RouterAI
  // с tools иногда даёт пустой usage). Без фолбэка cost_rub останется 0 и РП будет
  // в недоумении почему AI работал но «не потратил токены».
  function _estTokens(s) { return s ? Math.ceil(String(s).length / 4) : 0; }
  let promptToks = Number(data.usage?.prompt_tokens) || 0;
  let completionToks = Number(data.usage?.completion_tokens) || 0;
  if (!promptToks && !completionToks) {
    // Оценка через длину текстового представления
    try {
      const inText = (system || '') + JSON.stringify(body.messages || messages);
      const outText = String(content || '') + (choice.message?.tool_calls ? JSON.stringify(choice.message.tool_calls) : '');
      promptToks = _estTokens(inText);
      completionToks = _estTokens(outText);
      console.warn(`[AI Provider] usage отсутствует — приблизительная оценка: ${promptToks}→${completionToks} tok`);
    } catch (_) { /* noop */ }
  }
  return {
    text: content || '',
    tool_calls: choice.message?.tool_calls || null, // AP5: tool-calling
    annotations: choice.message?.annotations || null, // AP6: url_citation от web search
    usage: {
      inputTokens: promptToks,
      outputTokens: completionToks,
      // флаг для отладки — пометить что это была оценка (UI может показать tilde)
      estimated: !data.usage?.prompt_tokens && !data.usage?.completion_tokens
    },
    model: data.model,
    stopReason: choice.finish_reason,
    _rawMessage: choice.message // AP5: full message for agent loop
  };
}

/**
 * Обычный запрос к AI (возвращает полный ответ)
 *
 * @param {Object} options
 * @param {string} options.system - Системный промпт
 * @param {Array} options.messages - Массив сообщений [{role, content}]
 * @param {number} options.maxTokens - Максимум токенов ответа
 * @param {number} options.temperature - Температура (0-1)
 * @returns {Promise<{text: string, usage: {inputTokens: number, outputTokens: number}, model: string}>}
 */
async function complete({ system, messages, maxTokens, temperature, tools, plugins, verbosity, responseFormat, model, provider: providerOverride, timeoutMs, reasoning, priority }) {
  await _loadKeysFromDB();
  let provider = providerOverride || AI_PROVIDER;
  const startTime = Date.now();

  // Smart provider selection: if messages contain document blocks (scanned PDFs),
  // prefer Anthropic which supports native PDF document input
  const hasDocumentBlocks = messages.some(m =>
    Array.isArray(m.content) && m.content.some(b => b.type === 'document')
  );
  if (hasDocumentBlocks && ANTHROPIC_API_KEY && provider !== 'anthropic') {
    console.log('[AI Provider] Switching to Anthropic for this request — document blocks require Claude PDF support');
    provider = 'anthropic';
  }

  // Demo mode: if no API keys configured, return a mock response.
  // OCR/vision (image_url в content) — НЕ молчать демо: иначе батч OCR
  // принимает ~87-символьный stub за текст страницы (см. _loadKeysFromDB).
  if (!ANTHROPIC_API_KEY && !OPENAI_API_KEY) {
    const lastMsg = messages[messages.length - 1]?.content || '';
    const hasVision = messages.some((m) =>
      Array.isArray(m.content) && m.content.some((b) =>
        b && (b.type === 'image_url' || b.type === 'image' || b.type === 'document')
      )
    );
    if (hasVision) {
      throw new AIProviderError({
        code: 'auth',
        status: null,
        providerMessage: 'AI API key не загружен — vision/OCR в demo-режиме запрещён'
      });
    }
    return {
      text: `[Demo] Получено сообщение (${typeof lastMsg === 'string' ? lastMsg.length : 0} символов). AI-провайдер не настроен — работает демо-режим.`,
      usage: { inputTokens: typeof lastMsg === 'string' ? lastMsg.length : 0, outputTokens: 30 },
      model: 'demo',
      provider: 'demo',
      stopReason: 'end_turn',
      durationMs: Date.now() - startTime
    };
  }

  // Если есть активный usage-tracker контекст (Conductor agent_run) — копим usage
  // от каждого ответа провайдера, чтобы tool-executor мог записать total в БД.
  let _usageTracker = null;
  try { _usageTracker = require('./mimir-conductor/usage-tracker'); } catch (_) {}

  // Без silent fallback: если выбранная модель упала — бросаем ошибку наверх,
  // чтобы caller (UI чата) показал юзеру явное «модель X недоступна, выберите
  // другую». Раньше код пытался autoswap anthropic ↔ openai при 5xx, но это
  // путало пользователя (он выбрал модель — а ответила другая).
  let result;
  const _call = async () => {
    if (provider === 'anthropic') {
      result = await callAnthropic({ system, messages, maxTokens, temperature });
      result.provider = 'anthropic';
    } else if (provider === 'openai') {
      result = await callOpenAI({ system, messages, maxTokens, temperature, tools, plugins, verbosity, responseFormat, model, reasoning, priority });
      result.provider = 'openai';
    } else {
      throw new Error(`Unknown AI provider: ${provider}`);
    }
  };
  // C5: необязательный внешний потолок времени. Внутренний AI_TIMEOUT_MS = 10 мин —
  // для интерактивных вызовов (suggest-ai ≤60с) слишком долго; caller задаёт timeoutMs.
  //
  // Fallback на уменьшенный выход: провайдер может не принять большой max_tokens
  // (разные модели, разные лимиты, каталог устарел). Раньше это падало как
  // bad_request и весь разбор терялся. Теперь пробуем половину, потом четверть.
  const tryCall = async () => {
    if (timeoutMs && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      let _t; try {
        await Promise.race([_call(), new Promise((_, rej) => { _t = setTimeout(() => rej(new Error(`AI timeout after ${timeoutMs}ms`)), timeoutMs); })]);
      } finally { clearTimeout(_t); }
    } else {
      await _call();
    }
  };

  try {
    await tryCall();
  } catch (e) {
    const msg = String((e && e.providerMessage) || (e && e.message) || '').toLowerCase();
    const looksLikeTokenLimit = /max[_\s-]?tokens|maximum.*tokens|max_tokens.*(too|exceed|large)|context.*length|too many tokens/.test(msg);
    const current = Number(maxTokens) || AI_MAX_TOKENS;
    if (!looksLikeTokenLimit || current <= 32000) throw e;
    let reduced = Math.max(32000, Math.floor(current / 2));
    let lastErr = e;
    while (reduced < current) {
      console.warn(`[AI Provider] max_tokens ${current} отклонён провайдером — повтор с ${reduced}`);
      try {
        maxTokens = reduced;
        await tryCall();
        lastErr = null;
        break;
      } catch (e2) {
        lastErr = e2;
        if (reduced <= 32000) break;
        reduced = Math.max(32000, Math.floor(reduced / 2));
      }
    }
    if (lastErr) throw lastErr;
  }
  result.durationMs = Date.now() - startTime;
  if (_usageTracker && result.usage) _usageTracker.addUsage(result.usage, result._actual_api_id || null);
  return result;
}

/**
 * Стриминг запрос к AI (возвращает Response со stream)
 *
 * @param {Object} options
 * @param {string} options.system - Системный промпт
 * @param {Array} options.messages - Массив сообщений [{role, content}]
 * @param {number} options.maxTokens - Максимум токенов ответа
 * @param {number} options.temperature - Температура (0-1)
 * @param {Object} [options.reasoning] - reasoning-контроль: {enabled:false} отдаёт
 *   весь max_tokens под content. Обязателен для «думающих» моделей, когда
 *   нужен длинный JSON: иначе бюджет уходит в размышления и ответ обрывается.
 * @returns {Promise<Response>} - Raw Response с SSE stream
 */
async function stream({ system, messages, maxTokens, temperature, model, tools, responseFormat, toolChoice, reasoning, priority }) {
  await _loadKeysFromDB();
  const provider = AI_PROVIDER;

  // Без silent fallback — см. complete() выше: если выбранная модель упала,
  // юзер должен увидеть «модель X недоступна», а не получить тихий swap.
  if (provider === 'anthropic') {
    // Anthropic tools — другой формат; не выдаём за поддержанное молча.
    // Инструменты пока поддержаны только на openai-совместимом провайдере.
    return await callAnthropic({ system, messages, maxTokens, temperature, stream: true });
  } else if (provider === 'openai') {
    return await callOpenAI({
      system, messages, maxTokens, temperature, stream: true, model,
      // Инструменты дают модели САМОЙ запросить склад и поиск в интернете.
      // Без них разбор МТР не знает, что есть на складе (mtr = 0).
      tools, responseFormat, toolChoice,
      // Reasoning-контроль обязан доходить и до потока: без него «думающая»
      // модель тратит max_tokens на размышления, уходит в length с
      // незакрытым JSON, и длинный разбор теряет позиции.
      reasoning,
      // Приоритет слота семафора: чат — interactive (15.12.2026).
      priority
    });
  } else {
    throw new Error(`Unknown AI provider: ${provider}`);
  }
}

/**
 * Парсер SSE событий от Anthropic Claude
 * Возвращает async generator
 */
async function* parseAnthropicStream(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let inputTokens = 0;
  let outputTokens = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;

        const jsonStr = line.slice(6).trim();
        if (!jsonStr || jsonStr === '[DONE]') continue;

        try {
          const event = JSON.parse(jsonStr);

          if (event.type === 'message_start') {
            inputTokens = event.message?.usage?.input_tokens || 0;
            yield { type: 'start', messageId: event.message?.id };
          } else if (event.type === 'content_block_delta') {
            if (event.delta?.type === 'text_delta') {
              yield { type: 'text', content: event.delta.text };
            }
          } else if (event.type === 'message_delta') {
            outputTokens = event.usage?.output_tokens || 0;
            yield {
              type: 'done',
              stopReason: event.delta?.stop_reason,
              usage: { inputTokens, outputTokens }
            };
          } else if (event.type === 'error') {
            yield { type: 'error', message: event.error?.message || 'Unknown error' };
          }
        } catch (e) {
          // Skip malformed JSON
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Парсер SSE событий от OpenAI
 * Возвращает async generator
 */
async function* parseOpenAIStream(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  // Аккумулятор tool_calls по index: стрим присылает имя и аргументы кусками.
  const toolAcc = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;

        const jsonStr = line.slice(6).trim();
        if (!jsonStr || jsonStr === '[DONE]') {
          if (jsonStr === '[DONE]') {
            yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } };
          }
          continue;
        }

        try {
          const event = JSON.parse(jsonStr);
          const delta = event.choices?.[0]?.delta;

          // Reasoning-модели шлют рассуждения отдельным полем. D-303: routerai
          // использует ключ `reasoning` (проверено 20.10.2026 на deepseek-v4.1:
          // «DELTA KEYS: content, role, reasoning»). Старый код искал только
          // `reasoning_content` — как у нативного OpenAI/DeepSeek — и потому
          // мысли никогда не доходили до UI. Поддерживаем оба варианта.
          const reasoningDelta = delta?.reasoning_content || delta?.reasoning;
          if (reasoningDelta && typeof reasoningDelta === 'string') {
            yield { type: 'reasoning', content: reasoningDelta };
          }
          if (delta?.content) {
            yield { type: 'text', content: delta.content };
          }
          // Tool-calling в стриме приходит ДЕЛЬТАМИ: имя и id один раз,
          // аргументы — кусками JSON. Без сборки модель «просит склад», а
          // вызов теряется, и в промпт уходит пустой ответ (mtr = 0).
          if (Array.isArray(delta?.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = Number.isFinite(tc.index) ? tc.index : 0;
              if (!toolAcc[idx]) {
                toolAcc[idx] = { id: tc.id || null, type: 'function', function: { name: '', arguments: '' } };
              }
              const acc = toolAcc[idx];
              if (tc.id) acc.id = tc.id;
              if (tc.function?.name) acc.function.name += tc.function.name;
              if (tc.function?.arguments) acc.function.arguments += tc.function.arguments;
            }
          }

          if (event.choices?.[0]?.finish_reason) {
            const reason = event.choices[0].finish_reason;
            // Перед done отдаём собранные вызовы — одной пачкой.
            const calls = toolAcc.filter(Boolean);
            if (calls.length) {
              yield { type: 'tool_calls', toolCalls: calls };
            }
            yield {
              type: 'done',
              stopReason: reason,
              usage: { inputTokens: 0, outputTokens: 0 }
            };
          }
        } catch (e) {
          // Skip malformed JSON
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Универсальный парсер стрима в зависимости от провайдера
 */
function parseStream(response, provider) {
  const p = provider || AI_PROVIDER;
  if (p === 'anthropic') {
    return parseAnthropicStream(response);
  } else {
    return parseOpenAIStream(response);
  }
}

/**
 * Выполнить web search через routerai plugin 'web' (отдельный мини-запрос).
 * Возвращает структурированный JSON массив с результатами.
 *
 * Используется в agent loop: когда основная модель просит WebSearch tool_call,
 * мы делаем отдельный лёгкий запрос с plugin web, получаем результаты и
 * возвращаем их обратно как tool result.
 *
 * @param {string} query — поисковый запрос
 * @param {Object} opts — { includeDomains?: string[], maxResults?: number }
 * @returns {Promise<string>} — текстовый результат для возврата Claude (краткая сводка + URL)
 */
// AP6: модель для выполнения web search в agent loop.
// КРИТИЧНО: НЕ использовать anthropic/claude-* — они делегируют поиск обратно
// через tool_call WebSearch, получаем бесконечный цикл с пустыми результатами.
// Подтверждено тестом 25.05.2026: gemini-2.5-flash (1.8с, 601 chars), gpt-4.1-mini,
// qwen3-235b реально выполняют plugin 'web' и возвращают текст.
// Выбран gemini-2.5-flash — самая быстрая и дешёвая.
const WEB_SEARCH_MODEL = process.env.WEB_SEARCH_MODEL || MODEL_FAST;

async function executeWebSearch(query, opts = {}) {
  await _loadKeysFromDB();
  if (!OPENAI_API_KEY) {
    return `[web search недоступен: ключ не настроен] Запрос: ${query}`;
  }

  const includeDomains = opts.includeDomains || [];
  const maxResults = opts.maxResults || 5;

  // Используем lite-промпт: просим вернуть только факты + ссылки, без рассуждений
  const systemPrompt = 'Ты — поисковый ассистент. Выполни web search по запросу пользователя и верни ТОЛЬКО краткую сводку фактов с пометкой источников (URL). Без рассуждений, без воды. Если ничего не нашёл — так и напиши.';

  const t0 = Date.now();

  // D-299: связка `engine: 'native'` + system-промпт у routerai даёт
  // MALFORMED_FUNCTION_CALL / пустой content (проверено 20.10.2026:
  // «столица Франции» → 0 символов). Без `engine` поиск работает стабильно.
  // Поэтому: пробуем без engine, при пустом ответе — повтор без system-промпта.
  const _callSearch = (withSystem, withEngine) => callOpenAI({
    system: withSystem ? systemPrompt : undefined,
    messages: [{ role: 'user', content: query }],
    model: WEB_SEARCH_MODEL,         // gemini, НЕ Claude — Claude делегирует поиск назад
    maxTokens: 1500,
    temperature: 0.1,
    plugins: [{
      id: 'web',
      ...(withEngine ? { engine: 'native' } : {}),
      max_results: maxResults,
      ...(includeDomains.length ? { include_domains: includeDomains } : {})
    }]
  });

  try {
    let result = null;
    const attempts = [
      [true, false],   // system + плагин без engine — рабочий вариант
      [false, false],  // без system — если system мешает
      [false, true],   // legacy-вариант (engine native) — последняя попытка
    ];
    for (const [withSystem, withEngine] of attempts) {
      try {
        const r = await _callSearch(withSystem, withEngine);
        if (r && typeof r.text === 'string' && r.text.trim().length > 20) {
          result = r;
          break;
        }
        console.warn(`[WebSearch] пустой ответ (system=${withSystem}, engine=${withEngine}), пробую иначе`);
      } catch (e) {
        console.warn(`[WebSearch] попытка (system=${withSystem}, engine=${withEngine}) упала: ${e.message}`);
      }
    }
    if (!result) {
      return `[пустой ответ от поиска по "${query}"]`;
    }
    const ms = Date.now() - t0;
    console.log(`[WebSearch] "${query.substring(0, 80)}" → ${result.text?.length || 0} chars, ${ms}ms (model=${WEB_SEARCH_MODEL})`);
    if (result.annotations && result.annotations.length > 0) {
      console.log(`[WebSearch] annotations: ${result.annotations.length} URL citations`);
    }
    return result.text;
  } catch (e) {
    const ms = Date.now() - t0;
    console.warn(`[WebSearch] FAILED "${query.substring(0, 80)}" after ${ms}ms:`, e.message);
    return `[Ошибка поиска: ${e.message}]`;
  }
}

/**
 * Выполнить один tool_call от Claude и вернуть результат для следующей итерации.
 * Сейчас поддерживается только WebSearch — остальные инструменты возвращают
 * сообщение что они не реализованы (Claude обычно после этого даёт ответ без них).
 */
async function _executeToolCall(toolCall, opts = {}) {
  const fnName = toolCall.function?.name || toolCall.name;
  let args = {};
  try {
    args = typeof toolCall.function?.arguments === 'string'
      ? JSON.parse(toolCall.function.arguments)
      : (toolCall.function?.arguments || {});
  } catch (e) {
    return `[Не удалось распарсить аргументы tool_call: ${e.message}]`;
  }

  // WebSearch (Claude native naming) или web_search или web
  if (/^(WebSearch|web_search|web)$/i.test(fnName)) {
    const query = args.query || args.q || args.search_query || JSON.stringify(args);
    return await executeWebSearch(query, {
      includeDomains: opts.includeDomains,
      maxResults: opts.maxResults
    });
  }

  // Неизвестный инструмент
  console.warn(`[AgentLoop] Неподдерживаемый tool_call: ${fnName}, args:`, JSON.stringify(args).substring(0, 200));
  return `[Инструмент "${fnName}" не реализован на сервере. Отвечай тем что есть в исходных данных.]`;
}

/**
 * Agent loop: вызывает complete() в цикле, пока модель не перестанет
 * запрашивать tool_calls (finish_reason !== 'tool_calls').
 *
 * На каждой итерации с tool_calls:
 *   1. Параллельно выполняет все tool_calls (Promise.all)
 *   2. Дописывает в messages: assistant (с tool_calls) + N сообщений role='tool'
 *   3. Повторяет complete()
 *
 * Ограничения: maxIterations (по умолчанию 5), общий бюджет токенов.
 *
 * @param {Object} options — те же что у complete(), плюс:
 *   onProgress?: ({type, iteration, tool_calls?, query?, result_chars?}) => void
 *   maxIterations?: number — по умолчанию 5
 *   webSearchIncludeDomains?: string[] — домены для web search
 * @returns {Promise<Object>} — финальный ответ от complete() (с уже не пустым text)
 */
async function runAgentLoop(options) {
  const {
    onProgress = () => {},
    maxIterations = 5,
    webSearchIncludeDomains = [],
    ...completeOpts
  } = options;

  const messages = [...(completeOpts.messages || [])];
  // Отдельный массив поисковой истории — все query+result.
  // Используется для финального запроса (компактный saparated текст вместо
  // огромного хвоста tool_calls/tool_result сообщений).
  const searchHistory = [];
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let lastResult = null;

  for (let iter = 0; iter < maxIterations; iter++) {
    onProgress({ type: 'iteration_start', iteration: iter });

    const result = await complete({ ...completeOpts, messages });
    lastResult = result;
    totalInputTokens += result.usage?.inputTokens || 0;
    totalOutputTokens += result.usage?.outputTokens || 0;

    const toolCalls = result.tool_calls || result._rawMessage?.tool_calls;
    const hasTools = Array.isArray(toolCalls) && toolCalls.length > 0;
    const isToolCallsStop = result.stopReason === 'tool_calls' || result.stopReason === 'tool_use';

    // Финальный ответ — нет tool_calls или модель сама остановилась
    if (!hasTools || !isToolCallsStop) {
      console.log(`[AgentLoop] Завершено на итерации ${iter}: stopReason=${result.stopReason}, hasTools=${hasTools}`);
      return {
        ...result,
        usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
        agentIterations: iter + 1
      };
    }

    console.log(`[AgentLoop] Итерация ${iter}: модель просит ${toolCalls.length} tool_calls`);
    onProgress({
      type: 'tool_calls',
      iteration: iter,
      tool_calls: toolCalls.map(tc => ({
        name: tc.function?.name,
        query: (() => {
          try {
            return JSON.parse(tc.function?.arguments || '{}').query
              || JSON.parse(tc.function?.arguments || '{}').q
              || null;
          } catch { return null; }
        })()
      }))
    });

    // Добавляем assistant сообщение с tool_calls (как Claude его прислал)
    messages.push({
      role: 'assistant',
      content: result.text || null,
      tool_calls: toolCalls
    });

    // Выполняем все tool_calls параллельно
    const toolResults = await Promise.all(
      toolCalls.map(async (tc) => {
        const content = await _executeToolCall(tc, {
          includeDomains: webSearchIncludeDomains,
          maxResults: 5
        });
        const contentStr = typeof content === 'string' ? content : JSON.stringify(content);
        // Сохраняем для финального summary
        let q = null;
        try {
          const a = JSON.parse(tc.function?.arguments || '{}');
          q = a.query || a.q || null;
        } catch {}
        searchHistory.push({ query: q, result: contentStr, tool_name: tc.function?.name });
        return {
          role: 'tool',
          tool_call_id: tc.id,
          content: contentStr
        };
      })
    );

    onProgress({
      type: 'tool_results',
      iteration: iter,
      results: toolResults.map(r => ({
        tool_call_id: r.tool_call_id,
        result_chars: r.content.length
      }))
    });

    // Дописываем результаты в messages
    messages.push(...toolResults);
  }

  // Превысили лимит итераций — делаем ФИНАЛЬНЫЙ запрос с КОМПАКТНЫМ контекстом:
  // вместо 307K токенов истории tool_calls — один user-message со сводкой
  // всех поисков (query: result). Это режет вход в ~10x и даёт Claude
  // шанс уложиться в timeout и контекстное окно.
  console.warn(`[AgentLoop] Превышен лимит ${maxIterations} итераций → финальный запрос с компактным контекстом (${searchHistory.length} поисков)`);
  onProgress({ type: 'finalization', iteration: maxIterations });

  // Собираем сводку поисков
  const searchSummary = searchHistory.map((s, i) =>
    `[Поиск ${i+1}] Запрос: ${s.query || '(no query)'}\nРезультат:\n${s.result}`
  ).join('\n\n---\n\n');

  // КОМПАКТНЫЕ messages: только исходные сообщения (system + первый user)
  // + один новый user с саммари поисков и инструкцией дать финальный JSON.
  const originalMessages = (completeOpts.messages || []);
  const compactMessages = [
    ...originalMessages,
    {
      role: 'user',
      content: `Ниже — РЕЗУЛЬТАТЫ ВСЕХ ${searchHistory.length} ПОИСКОВ которые ты сделал. Используй эти данные для составления полного итогового просчёта. БОЛЬШЕ НЕ ВЫЗЫВАЙ ИНСТРУМЕНТЫ. Верни ТОЛЬКО валидный JSON по требуемой схеме.\n\n═══ РЕЗУЛЬТАТЫ ПОИСКОВ ═══\n\n${searchSummary}`
    }
  ];

  let finalResult;
  try {
    // КРИТИЧНО: на финале переключаемся на БЫСТРУЮ модель (gpt-4.1-mini)
    // вместо Claude Sonnet 4.6. Sonnet с extended thinking упирался в
    // upstream-таймаут routerai.ru (5+ мин на 50K input). gpt-4.1-mini
    // справляется со складыванием JSON по схеме в 5-10× быстрее.
    // Sonnet остаётся для итераций (он лучше делает анализ и поиски).
    const FINALIZATION_MODEL = process.env.MIMIR_FINAL_MODEL || MODEL_DEFAULT;
    console.log(`[AgentLoop] Финал через ${FINALIZATION_MODEL} (вместо ${completeOpts.model || 'sonnet'})`);
    finalResult = await complete({
      ...completeOpts,
      messages: compactMessages,
      model: FINALIZATION_MODEL,  // быстрая модель для финала
      plugins: undefined,         // отключаем plugins → нет искушения снова искать
      tools: undefined,
      verbosity: undefined        // выключаем extended thinking на финале
    });
    totalInputTokens += finalResult.usage?.inputTokens || 0;
    totalOutputTokens += finalResult.usage?.outputTokens || 0;
    console.log(`[AgentLoop] Финальный ответ: ${finalResult.text?.length || 0} chars, stopReason=${finalResult.stopReason}, input=${finalResult.usage?.inputTokens}`);
  } catch (e) {
    console.error('[AgentLoop] Финальный запрос упал:', e.message);
    // Fallback: возвращаем текстовую сводку из поисков (UI хотя бы покажет данные)
    const fallbackText = `[Финальный запрос Claude не уложился в таймаут. Ниже — собранные данные из ${searchHistory.length} поисков:]\n\n${searchSummary.substring(0, 8000)}`;
    return {
      text: fallbackText,
      tool_calls: null,
      annotations: null,
      usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      model: lastResult?.model || 'unknown',
      stopReason: 'agent_loop_timeout',
      agentIterations: maxIterations,
      agentExceeded: true,
      finalizationError: e.message
    };
  }

  return {
    ...finalResult,
    usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
    agentIterations: maxIterations + 1,
    agentExceeded: true
  };
}

/**
 * Быстрый вызов — алиас на complete() через основной провайдер (Токенатор).
 * Сохранён для обратной совместимости с voice-agent и др.
 */
async function completeFast(options) {
  return complete(options);
}

/**
 * Аналитика — алиас на complete() через основной провайдер (Токенатор).
 * Сохранён для обратной совместимости с estimateChat / call-analyzer /
 * ai-email-analyzer / mimir-schema.
 */
async function completeAnalytics(options) {
  return complete(options);
}

// ═══════════════════════════════════════════════════════════════════════════
// Mimir Conductor — расширения ai-provider (Сессия 1, Шаг 1.3)
// Новые методы НЕ ломают существующие. Все они уважают stub-режим.
// Всё идёт через единый routerai-эндпоинт (OPENAI_URL) — отдельных провайдеров
// для Perplexity/Voyage/DeepSeek НЕТ, модель задаётся параметром `model`.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Веб-поиск с возвратом структурированного результата.
 * Обёртка над executeWebSearch (plugin 'web' через routerai), но возвращает
 * { answer, citations: [{url,title,snippet}] } вместо «сырого» текста.
 *
 * @param {Object} p
 * @param {string} p.query
 * @param {string} [p.model]            — по умолчанию WEB_SEARCH_MODEL
 * @param {number} [p.maxResults=5]
 * @param {string[]} [p.includeDomains]
 * @returns {Promise<{answer:string, citations:Array<{url:string,title:string,snippet:string}>, _stub?:boolean}>}
 */
async function searchWeb({ query, model, maxResults = 5, includeDomains = [] } = {}) {
  await _loadKeysFromDB();
  if (isStubMode()) {
    return {
      answer: `[STUB web search] По запросу «${query}» цены не запрашивались (stub-режим, баланс не тратится).`,
      citations: [
        { url: 'https://example.com/stub-1', title: 'STUB источник 1', snippet: 'Замоканный результат поиска.' }
      ],
      _stub: true
    };
  }
  // Реальный путь: используем существующий executeWebSearch (он уже знает про
  // правильную модель-исполнитель и plugin 'web'). Затем оборачиваем результат.
  const t0 = Date.now();
  const text = await executeWebSearch(query, { includeDomains, maxResults });
  // executeWebSearch возвращает текст; citations берём из annotations при наличии
  // (для этого делаем «тонкий» повторный путь только если нужно — но чтобы не
  //  тратить лишний вызов, citations здесь best-effort парсятся из текста URL'ов).
  const urls = Array.from(new Set((text.match(/https?:\/\/[^\s)\]]+/g) || []))).slice(0, maxResults);
  return {
    answer: text,
    citations: urls.map(u => ({ url: u, title: '', snippet: '' })),
    _durationMs: Date.now() - t0,
    _model: model || WEB_SEARCH_MODEL
  };
}

/**
 * Получить embeddings для массива текстов.
 * Через routerai (openai/text-embedding-3-large, fallback openai/text-embedding-3-small).
 * Используется RAG-агентами (сессия 6).
 *
 * @param {Object} p
 * @param {string[]} p.texts
 * @param {string} [p.model]
 * @returns {Promise<number[][]>} — массив векторов (по одному на текст)
 */
async function embed({ texts, model = MODEL_EMBED_PRIMARY } = {}) {
  await _loadKeysFromDB();
  await _loadGatewayState();
  const list = Array.isArray(texts) ? texts : [texts];
  const DIM = 1024;
  if (isStubMode()) {
    // Детерминированный псевдо-вектор по длине строки — стабилен между прогонами.
    return list.map((t) => {
      const seed = (t || '').length;
      return Array.from({ length: DIM }, (_, i) => ((Math.sin(seed + i) + 1) / 2));
    });
  }

  const tryModel = async (modelId, ep) => {
    const mapped = ep.mapModel(modelId);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
    try {
      const res = await fetch(ep.embeddingsUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + ep.apiKey },
        body: JSON.stringify({ model: mapped, input: list }),
        signal: controller.signal
      });
      if (!res.ok) {
        const errText = await res.text();
        return { ok: false, status: res.status, errText };
      }
      const data = await res.json();
      return { ok: true, vectors: (data.data || []).map(d => d.embedding) };
    } catch (e) {
      if (e && e.name === 'AbortError') {
        return { ok: false, status: 0, errText: 'timeout', abort: true };
      }
      throw e;
    } finally {
      clearTimeout(timeoutId);
    }
  };

  const runOnEndpoint = async (ep) => {
    if (!ep.apiKey) {
      throw new AIProviderError({ code: 'auth', providerMessage: 'OPENAI_API_KEY не настроен для embeddings' });
    }
    const modelsToTry = [model || MODEL_EMBED_PRIMARY];
    if (ep.gateway === 'primary') {
      if (!modelsToTry.includes(MODEL_EMBED_FALLBACK)) modelsToTry.push(MODEL_EMBED_FALLBACK);
      if (!modelsToTry.includes('openai/text-embedding-3-large')) {
        modelsToTry.push('openai/text-embedding-3-large');
      }
    } else {
      // PlusVibe: одна рабочая embedding-модель
      modelsToTry.length = 0;
      modelsToTry.push('text-embedding-3-small');
    }

    let last = null;
    for (const m of modelsToTry) {
      last = await tryModel(m, ep);
      if (last.ok) {
        if (m !== (model || MODEL_EMBED_PRIMARY)) {
          console.warn(`[AI Provider] embed() used model=${m} gateway=${ep.gateway}`);
        }
        return { ok: true, vectors: last.vectors };
      }
      const notFound = last.status === 400 || last.status === 404
        || /not found|does not exist|unknown model/i.test(last.errText || '');
      const unavailable = last.status === 503 || last.status === 502 || last.status === 504 || last.abort;
      const empty = last.status === 402
        || /недостаточно средств|insufficient.*(funds|balance|credit)/i.test(last.errText || '');
      console.warn(`[AI Provider] embed() model=${m} gateway=${ep.gateway} status=${last.status}: ${(last.errText || '').slice(0, 160)}`);
      if (empty) {
        return { ok: false, empty: true, status: last.status, errText: last.errText };
      }
      if (!notFound && !unavailable && last.status !== 0) {
        const code = _classifyHttpError(last.status, last.errText || '');
        throw new AIProviderError({
          code, status: last.status,
          providerMessage: _extractProviderMessage(last.errText || ''),
          body: (last.errText || '').substring(0, 1000)
        });
      }
    }
    return { ok: false, empty: false, status: last && last.status, errText: last && last.errText };
  };

  let ep = resolveLlmEndpoint();
  let result = await runOnEndpoint(ep);
  if (result.ok) return result.vectors;

  if (result.empty && ep.gateway === 'primary' && hasBackupKey()) {
    await activateBackup('insufficient_funds_on_primary_embed');
    ep = resolveLlmEndpoint();
    result = await runOnEndpoint(ep);
    if (result.ok) return result.vectors;
    if (result.empty) throw _bothEmptyError(new AIProviderError({
      code: 'insufficient_funds', status: 402,
      providerMessage: TREASURY_BOTH_EMPTY_MSG, bothEmpty: true,
    }));
  } else if (result.empty && ep.gateway === 'backup') {
    throw _bothEmptyError(new AIProviderError({
      code: 'insufficient_funds', status: 402,
      providerMessage: TREASURY_BOTH_EMPTY_MSG, bothEmpty: true,
    }));
  }

  console.warn('[AI Provider] embed() all models failed — null vectors (RAG lexical fallback)');
  return list.map(() => null);
}

/**
 * Chat fetch с sticky failover для обходных сервисов (не через callOpenAI).
 * @param {{body:object, headers?:object, signal?:AbortSignal}} opts
 * @returns {Promise<Response>}
 */
async function fetchChatWithFailover(opts = {}) {
  await _loadKeysFromDB();
  await _loadGatewayState();
  const body = opts.body || {};
  const doOnce = async (ep) => {
    const payload = { ...body, model: ep.mapModel(body.model || OPENAI_MODEL) };
    if (ep.gateway === 'backup' && payload.plugins) delete payload.plugins;
    const urls = ep.gateway === 'backup' ? _backupChatUrlCandidates() : [ep.chatUrl];
    let lastErr = null;
    for (const url of urls) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + ep.apiKey,
            ...(opts.headers || {}),
          },
          body: JSON.stringify(payload),
          signal: opts.signal,
        });
        if (ep.gateway === 'backup') _backupPreferredChatUrl = url;
        return res;
      } catch (e) {
        lastErr = e;
        if (urls.length > 1) continue;
        throw e;
      }
    }
    throw lastErr || new Error('fetchChatWithFailover: no url');
  };

  let ep = resolveLlmEndpoint();
  if (!ep.apiKey) throw new Error('OPENAI_API_KEY not configured');
  let res = await doOnce(ep);
  if (res.ok) return res;

  const errText = await res.clone().text().catch(() => '');
  const empty = _classifyHttpError(res.status, errText) === 'insufficient_funds';
  if (empty && ep.gateway === 'primary' && hasBackupKey()) {
    await activateBackup('insufficient_funds_bypass');
    ep = resolveLlmEndpoint();
    res = await doOnce(ep);
    if (!res.ok) {
      const t2 = await res.clone().text().catch(() => '');
      if (_classifyHttpError(res.status, t2) === 'insufficient_funds') {
        const err = _bothEmptyError(null);
        err.httpResponse = res;
        throw err;
      }
    }
    return res;
  }
  if (empty && ep.gateway === 'backup') {
    const err = _bothEmptyError(null);
    err.httpResponse = res;
    throw err;
  }
  return res;
}

// ─────────────────────────────────────────────────────────────────────────────
// Native tool-use поддержка для Conductor (Сессия 6b)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Маппинг Anthropic tool-схем → OpenAI function-tools (для routerai).
 * Anthropic: { name, description, input_schema }
 * OpenAI:    { type:'function', function:{ name, description, parameters } }
 */
function _toolsToOpenAI(tools) {
  if (!Array.isArray(tools) || !tools.length) return null;
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.input_schema || { type: 'object', properties: {} }
    }
  }));
}

/**
 * Маппинг tool_choice (Anthropic-стиль) → OpenAI-стиль.
 *   'auto' → 'auto', 'any' → 'required', {type:'tool',name} → {type:'function',function:{name}}
 */
function _toolChoiceToOpenAI(choice) {
  if (!choice || choice === 'auto') return 'auto';
  if (choice === 'any') return 'required';
  if (typeof choice === 'object' && choice.name) {
    return { type: 'function', function: { name: choice.name } };
  }
  return 'auto';
}

/**
 * Преобразовать массив messages из Anthropic-стиля (content-blocks, tool_result)
 * в OpenAI-стиль (assistant.tool_calls + role:'tool' сообщения).
 * Conductor хранит историю в Anthropic-формате; для routerai разворачиваем.
 */
function _messagesToOpenAI(messages) {
  const out = [];
  for (const m of messages || []) {
    // assistant с массивом content-блоков (text/thinking/tool_use)
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      let text = '';
      const toolCalls = [];
      for (const b of m.content) {
        if (b.type === 'text') text += b.text || '';
        else if (b.type === 'tool_use') {
          toolCalls.push({
            id: b.id,
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.input || {}) }
          });
        }
        // thinking-блоки в OpenAI не передаём (нет канала) — опускаем
      }
      const msg = { role: 'assistant', content: text || null };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      out.push(msg);
      continue;
    }
    // user с массивом content-блоков, среди которых tool_result → разворачиваем
    // каждый tool_result в отдельное сообщение role:'tool'.
    if (m.role === 'user' && Array.isArray(m.content)) {
      const textBlocks = [];
      const toolResults = [];
      for (const b of m.content) {
        if (b.type === 'tool_result') toolResults.push(b);
        else if (b.type === 'text') textBlocks.push(b);
        else textBlocks.push(b);
      }
      // Сначала текстовая часть (если есть), потом tool-результаты.
      if (textBlocks.length) {
        out.push({ role: 'user', content: _convertContentForOpenAI(textBlocks) });
      }
      for (const tr of toolResults) {
        const content = typeof tr.content === 'string' ? tr.content : JSON.stringify(tr.content);
        out.push({ role: 'tool', tool_call_id: tr.tool_use_id, content });
      }
      continue;
    }
    // обычные строковые сообщения — as-is
    out.push({ role: m.role, content: typeof m.content === 'string' ? m.content : _convertContentForOpenAI(m.content) });
  }
  return out;
}

/**
 * Извлечь имена уже вызванных агентов из истории messages (Anthropic-формат).
 * Смотрит tool_use блоки в assistant-сообщениях, снимает префикс call_.
 */
function _extractCalledAgentsFromHistory(messages) {
  const called = new Set();
  for (const m of messages || []) {
    if (m.role === 'assistant' && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b.type === 'tool_use' && typeof b.name === 'string') {
          called.add(b.name.startsWith('call_') ? b.name.slice(5) : b.name);
        }
      }
    }
  }
  return called;
}

/**
 * Stub-генератор tool_uses: детерминированный сценарий для бесплатной разработки.
 * Возвращает следующий вызов на основе того, что уже звалось (из истории) и
 * complexity_flags / contract_value из ctx.
 *
 * @param {Array} messages — история (Anthropic-формат)
 * @param {Object} ctx — { complexity_flags, contract_value }
 * @returns {{content_blocks, stop_reason, tool_uses, usage, _stubThoughts}}
 */
function generateStubToolUses(messages, ctx = {}) {
  const called = _extractCalledAgentsFromHistory(messages);
  const flags = ctx.complexity_flags || {};
  const contractValue = Number(ctx.contract_value) || 0;
  const requiredAgents = Array.isArray(ctx.required_agents) ? ctx.required_agents : [];

  // Базовый сценарий — типовой химпромывочный/монтажный пайплайн.
  const scenario = [
    'resource_planner',
    'warehouse_matcher',
    'crew_composer',
    'routing_planner',
    'labor_calculator',
    'permits_planner',
    'indirects_calculator',
    'final_consolidator'
  ];

  // Условные добавления по сложности.
  if (flags.has_OZP || flags.has_hazardous || flags.operating_facility) {
    if (!scenario.includes('site_conditions')) scenario.splice(1, 0, 'site_conditions');
    const pIdx = scenario.indexOf('permits_planner');
    if (!scenario.includes('method_validator')) scenario.splice(pIdx, 0, 'method_validator');
  }
  if (contractValue > 50000000) {
    if (!scenario.includes('financial_modeler')) scenario.splice(scenario.indexOf('final_consolidator'), 0, 'financial_modeler');
    if (!scenario.includes('devils_advocate')) scenario.push('devils_advocate');
  }

  // Гарантируем, что ВСЕ обязательные по hard-rules агенты будут вызваны до финала
  // (иначе canFinalize вернёт is_error и stub зациклится). Вставляем недостающих
  // перед final_consolidator; tz_analyst исключаем — он в прелюдии.
  for (const req of requiredAgents) {
    if (req === 'tz_analyst' || req === 'final_consolidator') continue;
    if (!scenario.includes(req)) {
      const fcIdx = scenario.indexOf('final_consolidator');
      scenario.splice(fcIdx >= 0 ? fcIdx : scenario.length, 0, req);
    }
  }

  const next = scenario.find((a) => !called.has(a));

  if (next) {
    const id = `stub_${next}_${Date.now()}`;
    const thought = `Следующий шаг — запускаю ${next}.`;
    return {
      content_blocks: [
        { type: 'thinking', thinking: thought },
        { type: 'tool_use', id, name: `call_${next}`, input: {} }
      ],
      stop_reason: 'tool_use',
      tool_uses: [{ id, name: `call_${next}`, input: {} }],
      usage: { inputTokens: 80, outputTokens: 40 },
      _stubThoughts: [thought]
    };
  }

  // Все агенты сценария вызваны — финализируем.
  const id = `stub_final_${Date.now()}`;
  const finalInput = {
    executive_summary: 'Stub-режим: все обязательные агенты отработали, смета собрана детерминированно.',
    decision_reasoning: 'Сценарий пройден без расхода баланса (dev-режим).',
    recommendation: 'TAKE',
    key_assumptions: ['stub mode: цифры демонстрационные']
  };
  const thought = 'Все обязательные агенты завершены — финализирую просчёт.';
  return {
    content_blocks: [
      { type: 'thinking', thinking: thought },
      { type: 'tool_use', id, name: 'emit_final_estimate', input: finalInput }
    ],
    stop_reason: 'tool_use',
    tool_uses: [{ id, name: 'emit_final_estimate', input: finalInput }],
    usage: { inputTokens: 80, outputTokens: 40 },
    _stubThoughts: [thought]
  };
}

/**
 * Стриминговый вызов с раздельными колбэками для thinking-блоков и текста,
 * с НАТИВНОЙ поддержкой tool use (Сессия 6b).
 *
 * Поддерживает:
 *   • tools: [{name, description, input_schema}] — Anthropic-стиль tool-схемы
 *   • tool_choice: 'auto' | 'any' | {type:'tool',name} (дефолт 'auto')
 *   • messages с content-блоками tool_use / tool_result (Anthropic-формат)
 *
 * Возвращает (помимо text/thinking/usage):
 *   • tool_uses: [{id, name, input}] — запросы модели на вызов инструментов
 *   • content_blocks: [...] — полный ответ для записи в messages.assistant
 *   • stop_reason: 'tool_use' | 'end_turn' | ...
 *
 * stub-режим: если передан tools — отдаём детерминированный generateStubToolUses;
 * иначе — прежнее текстовое поведение (обратная совместимость с Сессией 2).
 *
 * @param {Object} p — поля complete() + tools/tool_choice/stubCtx + колбэки
 * @returns {Promise<Object>}
 */
async function completeWithStream(p = {}) {
  const {
    system, messages, model, tools = null, tool_choice = 'auto',
    stubCtx = {}, maxTokens, temperature,
    onThought = () => {}, onText = () => {}, onToolCall = () => {}
  } = p;
  await _loadKeysFromDB();

  // usage-tracker: накопление токенов для Conductor agent_run.
  let _usageTracker = null;
  try { _usageTracker = require('./mimir-conductor/usage-tracker'); } catch (_) {}

  const hasTools = Array.isArray(tools) && tools.length > 0;

  if (isStubMode()) {
    // С tools — детерминированный tool-use сценарий.
    if (hasTools) {
      const stub = generateStubToolUses(messages, stubCtx);
      for (const t of stub._stubThoughts || []) onThought(t);
      for (const tu of stub.tool_uses) onToolCall(tu);
      return {
        text: '',
        thinking: (stub._stubThoughts || []).join(' '),
        tool_uses: stub.tool_uses,
        content_blocks: stub.content_blocks,
        stop_reason: stub.stop_reason,
        stopReason: stub.stop_reason,
        usage: stub.usage,
        model: model || 'stub',
        _stub: true
      };
    }
    // Без tools — прежнее текстовое поведение (обратная совместимость).
    const thought = 'Анализирую исходные данные (stub-режим, реальная модель не вызывалась).';
    const answer = '[STUB ответ] Структурный прогон без обращения к LLM.';
    onThought(thought);
    onText(answer);
    return {
      text: answer,
      thinking: thought,
      tool_uses: [],
      content_blocks: [{ type: 'text', text: answer }],
      stop_reason: 'end_turn',
      stopReason: 'end_turn',
      usage: { inputTokens: 0, outputTokens: 0 },
      model: model || 'stub',
      _stub: true
    };
  }

  // ── LIVE: tool-use через routerai (OpenAI-совместимый, НЕ-стриминговый вызов).
  //    Tool-use требует целиком собранный ответ (tool_calls приходят не дельтами),
  //    поэтому используем callOpenAI без stream. thinking-блоки routerai отдельным
  //    каналом не отдаёт — text-часть отправляем в onText.
  if (hasTools) {
    const result = await callOpenAI({
      system,
      messages: _messagesToOpenAI(messages),
      model,
      maxTokens,
      temperature,
      tools: _toolsToOpenAI(tools),
      // tool_choice пробрасываем в body через отдельное поле ниже
    });
    // callOpenAI не принимает tool_choice — но routerai по умолчанию 'auto'.
    // Для 'any'/конкретного инструмента это можно расширить позже (не блокер).
    void _toolChoiceToOpenAI(tool_choice);

    const toolCalls = result.tool_calls || [];
    const toolUses = toolCalls.map((tc) => {
      let input = {};
      try {
        input = typeof tc.function?.arguments === 'string'
          ? JSON.parse(tc.function.arguments || '{}')
          : (tc.function?.arguments || {});
      } catch (_) { input = {}; }
      return { id: tc.id, name: tc.function?.name, input };
    });

    // Собираем content_blocks в Anthropic-формате для истории.
    const contentBlocks = [];
    if (result.text) contentBlocks.push({ type: 'text', text: result.text });
    for (const tu of toolUses) contentBlocks.push({ type: 'tool_use', id: tu.id, name: tu.name, input: tu.input });

    if (result.text) onText(result.text);
    for (const tu of toolUses) onToolCall(tu);

    const stopReason = toolUses.length ? 'tool_use' : (result.stopReason === 'tool_calls' ? 'tool_use' : 'end_turn');
    const finalUsage = result.usage || { inputTokens: 0, outputTokens: 0 };
    if (_usageTracker) _usageTracker.addUsage(finalUsage, result._actual_api_id || model);
    return {
      text: result.text || '',
      thinking: '',
      tool_uses: toolUses,
      content_blocks: contentBlocks,
      stop_reason: stopReason,
      stopReason,
      usage: finalUsage,
      model: result.model || model
    };
  }

  // ── LIVE без tools — прежний текстовый стриминг (обратная совместимость).
  const response = await stream({ system, messages, model, temperature, maxTokens });
  const provider = getProvider();
  let fullText = '';
  let usage = { inputTokens: 0, outputTokens: 0 };
  for await (const chunk of parseStream(response, provider === 'anthropic' ? 'anthropic' : 'openai')) {
    if (chunk.type === 'text') { fullText += chunk.content; onText(chunk.content); }
    else if (chunk.type === 'done') { usage = chunk.usage || usage; }
  }
  // Фолбэк: токенатор в SSE-стриме не всегда возвращает usage. Оцениваем
  // приблизительно через len/4 чтобы РП видел реалистичные цифры.
  if ((!usage.inputTokens && !usage.outputTokens) && fullText) {
    try {
      const inText = (system || '') + JSON.stringify(messages || []);
      usage = {
        inputTokens: Math.ceil(inText.length / 4),
        outputTokens: Math.ceil(fullText.length / 4),
        estimated: true
      };
      console.warn(`[AI Provider] stream usage отсутствует — оценка: ${usage.inputTokens}→${usage.outputTokens} tok`);
    } catch (_) {}
  }
  if (_usageTracker) _usageTracker.addUsage(usage, model);
  return {
    text: fullText, thinking: '',
    tool_uses: [], content_blocks: fullText ? [{ type: 'text', text: fullText }] : [],
    stop_reason: 'end_turn', stopReason: 'end_turn',
    usage, model: model || getConfig().model
  };
}

/**
 * Стоимость вызова в рублях. Тонкая обёртка над models-config.calculateCostRub,
 * чтобы цена считалась единообразно. Принимает ключ модели из models-config.
 * Загружается лениво, чтобы не создавать циклической зависимости при require.
 *
 * @param {string} modelKey — ключ из models-config (например 'sonnet-4-6')
 * @param {{inputTokens:number, outputTokens:number}} usage
 * @param {number} [usdRub] — курс; если не передан, используется DEFAULT_USD_RUB
 * @returns {number}
 */
function calculateCostRub(modelKey, usage, usdRub) {
  // eslint-disable-next-line global-require
  const mc = require('./mimir-conductor/models-config');
  return mc.calculateCostRub(modelKey, usage, usdRub);
}

module.exports = {
  complete,
  completeFast,
  completeAnalytics,
  stream,
  parseStream,
  parseAnthropicStream,
  parseOpenAIStream,
  getConfig,
  // AP5: agent должен убедиться, что ключи загружены. Ключ объявлен один раз —
  // раньше шёл двумя строками подряд (no-dupe-keys), и правка первой не
  // читалась: второй перекрывал её молча.
  _loadKeysFromDB,
  getProvider,
  _resetKeysCache: function () {
    _dbKeysLoaded = false;
    _dbKeysPromise = null;
    // sticky gateway не сбрасываем — только ключи; для тестов есть _resetGatewayState
  },
  _resetGatewayState: function () {
    _activeGateway = 'primary';
    _gatewayStateLoaded = false;
    _gatewayStatePromise = null;
    _backupPreferredChatUrl = null;
  },
  /** Тестовый хук: подставить ключи/URL без БД. */
  _setBackupConfigForTests: function (cfg = {}) {
    if (cfg.key !== undefined) BACKUP_OPENAI_API_KEY = cfg.key || '';
    if (cfg.url !== undefined) BACKUP_OPENAI_URL = cfg.url || PLUSVIBE_CHAT_URL;
    if (cfg.primaryKey !== undefined) OPENAI_API_KEY = cfg.primaryKey || '';
    if (cfg.primaryUrl !== undefined) OPENAI_URL = cfg.primaryUrl || ROUTERAI_CHAT_URL;
    if (cfg.gateway === 'backup' || cfg.gateway === 'primary') _activeGateway = cfg.gateway;
    _dbKeysLoaded = true;
    _gatewayStateLoaded = true;
  },
  AIProviderError, // экспорт класса для классификации ошибок в caller-ах
  isInsufficientFundsError,
  friendlyChatError,
  TREASURY_EMPTY_MSG,
  TREASURY_BOTH_EMPTY_MSG,
  runAgentLoop, // agent-loop с автоматическим выполнением tool_calls (WebSearch)
  executeWebSearch, // прямой вызов web search (можно использовать без agent loop)
  // ── Sticky backup gateway ──
  hasBackupKey,
  getActiveGateway,
  activateBackup,
  restorePrimary,
  resolveLlmEndpoint,
  mapModelForGateway,
  fetchChatWithFailover,
  // ── Mimir Conductor (Сессия 1) ──
  isStubMode,        // true когда ключ stub-* (mock-режим без расхода баланса)
  searchWeb,         // веб-поиск → { answer, citations }
  embed,             // embeddings → number[][]
  completeWithStream,// стриминг с колбэками onThought/onText + нативный tool use (Сессия 6b)
  generateStubToolUses, // детерминированный stub-сценарий tool_uses (для тестов/разработки)
  calculateCostRub   // стоимость вызова в ₽ (через models-config)
};
