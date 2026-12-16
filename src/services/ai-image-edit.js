'use strict';

/**
 * ASGARD CRM — редактирование изображений через облачный ИИ.
 * ═══════════════════════════════════════════════════════════════════════════
 * Задача: из фотографии сотрудника (селфи с телефона, скан паспорта) получить
 * портрет «как на документ» — ровный белый фон, чистое лицо, нормальный кадр.
 *
 * ── ПОЧЕМУ ОБЛАКО, А НЕ ЛОКАЛЬНО ───────────────────────────────────────────
 * Пробовали локально: GrabCut оставлял в кадре спинку стула и щит на стене,
 * rembg вырезал маску, но лицо оставалось мутным, а birefnet-portrait работал
 * 87 секунд и всё равно цеплял лишнее. Всё это — маски и фильтры, а не
 * «сделать фото качественным».
 *
 * У RouterAI (уже настроен в settings.ai_config) есть image-to-image модели:
 * gemini-3.1-flash-image, seedream-5-5, qwen-image-3-pro и ещё десятки.
 * Модель не накладывает фильтр — она ПЕРЕРИСОВЫВАЕТ кадр, понимая, что на нём
 * человек, где фон и что нужно улучшить. Результат: чистый белый фон, резкие
 * глаза и волосы, кадр по голове и плечам. Замер: ~0.2 с, ~550 КБ.
 *
 * ── ЧТО ЗАПРЕЩЕНО МОДЕЛИ ───────────────────────────────────────────────────
 * Портрет идёт в кадровую карточку. Модель обязана СОХРАНИТЬ черты лица:
 * не омолаживать, не «улучшать» внешность, не менять причёску и растительность.
 * Иначе на документе будет другой человек. Это прописано в промпте явно.
 */

/**
 * Промпт. Держим константой, чтобы его можно было проверить и изменить в одном
 * месте — от формулировки здесь зависит, останется ли человек узнаваемым.
 */
const EDIT_PROMPT = [
  'Отредактируй это фото как портрет для кадрового документа.',
  '1) Полностью убери фон: оставь только человека — голова, шея, плечи.',
  '2) Фон сделай ЧИСТО БЕЛЫМ (#FFFFFF), ровным, без теней и предметов.',
  '3) Повысь качество: резкость лица, глаз, волос и бороды; убери шум и смаз.',
  '4) СОХРАНИ ЧЕРТЫ ЛИЦА ТОЧНО КАК НА ИСХОДНИКЕ. Это документ: лицо должно',
  '   остаться узнаваемым. Не омолаживай, не приукрашивай, не меняй причёску',
  '   и растительность на лице.',
  '5) Кадр — голова и плечи, лицо по центру, вертикальный.',
  'Верни только готовое изображение.',
].join('\n');

/** Модель по умолчанию. Переопределяется через AVATAR_AI_MODEL. */
const DEFAULT_MODEL = process.env.AVATAR_AI_MODEL || 'google/gemini-3.1-flash-image';

let _cache = { at: 0, cfg: null };

/**
 * Конфигурация облачного ИИ из settings.ai_config.
 *
 * Кэшируем на минуту: настройки меняются редко, а дергать БД на каждое фото
 * незачем. При ошибке возвращаем null — вызывающий код уйдёт в локальный путь.
 *
 * `db` подключаем ЛЕНИВО: модуль должен импортироваться без настроек БД,
 * иначе чистый unit-тест на разбор ответа падает на старте с
 * «DB_PASSWORD is required», хотя база ему не нужна.
 */
async function loadConfig(force = false) {
  const now = Date.now();
  if (!force && _cache.cfg && now - _cache.at < 60_000) return _cache.cfg;
  let db;
  try {
    db = require('./db');
  } catch (_) {
    return null;
  }
  try {
    const { rows } = await db.query(
      `SELECT value_json FROM settings WHERE key = 'ai_config' LIMIT 1`
    );
    if (!rows.length) return null;
    let v = rows[0].value_json;
    if (typeof v === 'string') {
      try { v = JSON.parse(v); } catch (_) { return null; }
    }
    if (!v || !v.openai_api_key) return null;
    const base = String(v.openai_url || 'https://routerai.ru/api/v1/chat/completions')
      .replace(/\/chat\/completions.*$/, '');
    const cfg = { base, key: v.openai_api_key };
    _cache = { at: now, cfg };
    return cfg;
  } catch (_) {
    return null;
  }
}

/** Сбросить кэш конфигурации (для тестов и после смены настроек). */
function resetCache() { _cache = { at: 0, cfg: null }; }

/**
 * Достать картинку из ответа модели.
 *
 * Формат ответа у провайдеров разный: где-то `message.images[]`, где-то блок
 * `image_url` внутри `message.content`, где-то просто data-URL строкой.
 * Перебираем все варианты — иначе на смене модели всё молча ломается.
 *
 * @param {object} json тело ответа
 * @returns {string|null} data-URL или http-URL изображения
 */
function extractImageUrl(json) {
  const msg = json && json.choices && json.choices[0] && json.choices[0].message;
  if (!msg) return null;

  if (Array.isArray(msg.images) && msg.images.length) {
    const first = msg.images[0];
    if (first && first.image_url) {
      const u = first.image_url;
      return typeof u === 'string' ? u : (u.url || null);
    }
    if (first && first.url) return first.url;
  }

  if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (!part) continue;
      if (part.type === 'image_url' && part.image_url) {
        return typeof part.image_url === 'string' ? part.image_url : (part.image_url.url || null);
      }
      if (typeof part.image_url === 'string') return part.image_url;
      if (part.type === 'output_image' && part.data) return part.data;
    }
  }

  if (typeof msg.content === 'string' && msg.content.startsWith('data:image')) {
    return msg.content;
  }
  return null;
}

/**
 * Привести изображение к Buffer из data-URL или base64.
 * @param {string} url
 * @returns {Buffer|null}
 */
function bufferFromDataUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const m = url.match(/^data:image\/[\w.+-]+;base64,(.+)$/s);
  if (m) {
    try { return Buffer.from(m[1], 'base64'); } catch (_) { return null; }
  }
  // Иногда возвращают «голый» base64 без префикса.
  if (/^[A-Za-z0-9+/=\s]+$/.test(url) && url.length > 500) {
    try { return Buffer.from(url, 'base64'); } catch (_) { return null; }
  }
  return null;
}

/**
 * Отредактировать портрет через ИИ.
 *
 * @param {Buffer} imageBuffer исходное изображение
 * @param {{model?:string, prompt?:string, timeoutMs?:number}} [opts]
 * @returns {Promise<{ok:boolean, buffer?:Buffer, model?:string, ms?:number, reason?:string}>}
 */
async function editPortrait(imageBuffer, opts = {}) {
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length < 128) {
    return { ok: false, reason: 'empty_image' };
  }

  const cfg = await loadConfig();
  if (!cfg) return { ok: false, reason: 'ai_not_configured' };

  let aiProvider = null;
  try { aiProvider = require('./ai-provider'); } catch (_) { /* optional */ }
  if (aiProvider && aiProvider._loadKeysFromDB) {
    try { await aiProvider._loadKeysFromDB(); } catch (_) { /* ignore */ }
  }
  const ep = aiProvider && aiProvider.resolveLlmEndpoint
    ? aiProvider.resolveLlmEndpoint()
    : { gateway: 'primary', baseUrl: cfg.base, apiKey: cfg.key, mapModel: (m) => m, supportsImages: true };
  // Редактирование портрета — image modality; на PlusVibe image-моделей нет.
  if (ep.gateway === 'backup' || ep.supportsImages === false) {
    return {
      ok: false,
      reason: 'backup_no_images',
      detail: 'основная казна пуста; резерв PlusVibe не умеет правку картинок',
    };
  }

  const model = opts.model || DEFAULT_MODEL;
  const prompt = opts.prompt || EDIT_PROMPT;
  const timeoutMs = opts.timeoutMs || 90_000;

  const body = {
    model: ep.mapModel ? ep.mapModel(model) : model,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        {
          type: 'image_url',
          image_url: { url: 'data:image/jpeg;base64,' + imageBuffer.toString('base64') },
        },
      ],
    }],
    modalities: ['image', 'text'],
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();
  const base = ep.baseUrl || cfg.base;
  const key = ep.apiKey || cfg.key;

  try {
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await res.text();
    if (!res.ok) {
      if (res.status === 402 && aiProvider && aiProvider.activateBackup && aiProvider.hasBackupKey
        && aiProvider.hasBackupKey()) {
        try { await aiProvider.activateBackup('image_edit_primary_402'); } catch (_) { /* ignore */ }
        return {
          ok: false,
          reason: 'backup_no_images',
          detail: 'основная казна пуста; резерв PlusVibe не умеет правку картинок',
        };
      }
      return { ok: false, reason: 'ai_http_' + res.status, detail: text.slice(0, 300) };
    }

    let json;
    try { json = JSON.parse(text); } catch (_) {
      return { ok: false, reason: 'ai_bad_json', detail: text.slice(0, 200) };
    }

    const url = extractImageUrl(json);
    if (!url) {
      return { ok: false, reason: 'ai_no_image', detail: JSON.stringify(json).slice(0, 300) };
    }

    const buf = bufferFromDataUrl(url);
    if (!buf || buf.length < 2048) {
      return { ok: false, reason: 'ai_empty_image' };
    }

    return { ok: true, buffer: buf, model, ms: Date.now() - t0 };
  } catch (e) {
    const aborted = e && e.name === 'AbortError';
    return { ok: false, reason: aborted ? 'ai_timeout' : 'ai_failed', detail: (e && e.message) || null };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  editPortrait,
  extractImageUrl,
  bufferFromDataUrl,
  loadConfig,
  resetCache,
  EDIT_PROMPT,
  DEFAULT_MODEL,
};
