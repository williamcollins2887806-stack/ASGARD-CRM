'use strict';
/**
 * image-gen.js — генерация картинок через дешёвую модель RouterAI.
 *
 * ── Что переиспользуется, а не пишется заново ───────────────────────────────
 * В проекте уже была рабочая генерация для карточек маркетплейса
 * (`market-card-photo.js`): модель `google/gemini-2.5-flash-image`, около 4 ₽
 * за картинку, два эндпоинта с фолбэком, разбор и `b64_json`, и `url`, и
 * отдельный код `NO_CREDIT`. Всё это проверено живым запросом 01.12.2026:
 * HTTP 200, 1 000 004 байта, сигнатура PNG.
 *
 * Здесь тот же вызов, но как общий сервис: им пользуются и Мимир, и каталог.
 * Дублировать нельзя — `callRouterAi` содержит неочевидные вещи (какой
 * эндпоинт отвечает, чем отличается b64 от url), на которых легко обжечься.
 */
const fs = require('fs');
const path = require('path');

const MODEL = 'google/gemini-2.5-flash-image';
const ENDPOINTS = [
  'https://routerai.ru/api/v1/images/generations',
  'https://routerai.ru/api/v1/images',
];
const COST_ESTIMATE_RUB = 4;

/**
 * Стилевые предписания.
 *
 * Негативные требования (без текста, логотипов, людей) зашиты намеренно:
 * модель с радостью дорисует водяной знак или подпись, а в рабочем документе
 * это брак. Наружу их не выводим — иначе каждый вызов станет лотереей.
 */
const STYLES = {
  photo: 'Photorealistic photograph, natural lighting, sharp focus, high detail, '
    + 'professional commercial quality. Clean uncluttered composition.',
  illustration: 'Clean vector-style illustration, flat colors, simple shapes, '
    + 'clear composition, no gradients, professional infographic style.',
  logo: 'Minimalist flat logo mark, simple geometric forms, single focal element, '
    + 'centered composition, plain light background, scalable design.',
  diagram: 'Technical schematic diagram, clear labeled shapes, simple lines, '
    + 'white background, engineering documentation style.',
};

const NEGATIVE = 'HARD FORBIDDEN: any text, letters, numbers, watermarks, signatures, '
  + 'barcodes, UI elements, hands, people, cluttered background, distorted geometry.';

/** Размеры: только те, что реально поддерживает модель. */
const SIZES = {
  '1024x1024': { w: 1024, h: 1024, ratio: '1:1' },
  '1344x768': { w: 1344, h: 768, ratio: '16:9' },
  '768x1344': { w: 768, h: 1344, ratio: '9:16' },
};

/** Ключ: env → .env → settings.ai_config.openai_api_key. */
async function resolveApiKey(db) {
  if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY;
  try {
    const envPath = path.join(__dirname, '..', '..', '.env');
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.trim().startsWith('#')) continue;
      const i = line.indexOf('=');
      if (i < 0) continue;
      const k = line.slice(0, i).trim();
      const v = line.slice(i + 1).trim().replace(/^["']|["']$/g, '');
      if (k === 'OPENAI_API_KEY' && v) return v;
    }
  } catch (_) { /* нет .env — идём в настройки */ }
  if (!db || !db.query) return '';
  try {
    const { rows } = await db.query("SELECT value_json FROM settings WHERE key='ai_config' LIMIT 1");
    if (!rows[0] || !rows[0].value_json) return '';
    let p = rows[0].value_json;
    if (typeof p === 'string') { try { p = JSON.parse(p); } catch (_) { return ''; } }
    return (p && p.openai_api_key) || '';
  } catch (_) { return ''; }
}

function buildPrompt(prompt, style) {
  const base = String(prompt || '').trim();
  const s = STYLES[style] || STYLES.photo;
  return base + '\n\n' + s + '\n' + NEGATIVE;
}

function isNoCredit(status, json) {
  if (status === 402 || status === 429 && /credit|balance|quota/i.test(JSON.stringify(json || {}))) return true;
  const msg = String((json && json.error && (json.error.message || json.error)) || '');
  return /no.?credit|insufficient|баланс|пополнит|insufficient_quota/i.test(msg);
}

/**
 * Сгенерировать ОДНУ картинку.
 *
 * @param {{prompt:string, style?:string, size?:string, apiKey?:string}} o
 * @returns {Promise<{ok:boolean, buffer?:Buffer, mime?:string, ext?:string,
 *                    cost?:number, error?:string, code?:string}>}
 */
async function generateOne(o = {}) {
  const apiKey = String(o.apiKey || '').trim();
  if (!apiKey) return { ok: false, code: 'NO_KEY', error: 'ключ RouterAI не настроен' };

  // Sticky backup без image-моделей — сразу понятная ошибка, без сетевого 404.
  try {
    const ai = require('./ai-provider');
    if (ai._loadKeysFromDB) await ai._loadKeysFromDB().catch(() => {});
    const ep = ai.resolveLlmEndpoint && ai.resolveLlmEndpoint();
    if (ep && (ep.gateway === 'backup' || ep.supportsImages === false)) {
      return {
        ok: false,
        code: 'NO_CREDIT',
        error: 'на счёте RouterAI закончились средства; резерв PlusVibe картинки не генерирует',
      };
    }
  } catch (_) { /* ai-provider optional at import time */ }

  const style = STYLES[o.style] ? o.style : 'photo';
  const size = SIZES[o.size] ? o.size : '1024x1024';
  const prompt = buildPrompt(o.prompt, style);
  if (!prompt || prompt.length < 5) return { ok: false, error: 'пустой запрос' };

  const body = {
    model: MODEL,
    prompt,
    n: 1,
    size,
    aspect_ratio: SIZES[size].ratio,
    // Модель возвращает PNG независимо от просьбы (проверено 01.12.2026:
    // просили jpeg — пришла сигнатура 89504e47 = PNG). Поэтому расширение
    // определяем по сигнатуре, а не по ответу сервера.
    output_format: 'jpeg',
    response_format: 'b64_json',
  };

  let lastErr = null;
  for (const url of ENDPOINTS) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout ? AbortSignal.timeout(90000) : undefined,
      });
    } catch (e) {
      lastErr = e;
      continue;
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { json = { raw: text.slice(0, 300) }; }

    if (isNoCredit(res.status, json)) {
      try {
        const ai = require('./ai-provider');
        if (ai.hasBackupKey && ai.hasBackupKey() && ai.activateBackup) {
          await ai.activateBackup('image_gen_primary_402');
        }
      } catch (_) { /* ignore */ }
      // PlusVibe в каталоге не отдаёт image-модели — резерв картинки не рисует.
      return {
        ok: false,
        code: 'NO_CREDIT',
        error: 'на счёте RouterAI закончились средства; резерв PlusVibe картинки не генерирует',
      };
    }
    if (!res.ok || (json && json.error)) {
      const msg = (json && json.error && (json.error.message || json.error)) || ('HTTP ' + res.status);
      lastErr = new Error(String(msg).slice(0, 200));
      continue;
    }

    const slot = json && json.data && json.data[0];
    if (!slot) { lastErr = new Error('в ответе нет картинки'); continue; }

    let buf = null;
    if (slot.b64_json) buf = Buffer.from(slot.b64_json, 'base64');
    else if (slot.url) {
      try {
        const img = await fetch(slot.url);
        if (img.ok) buf = Buffer.from(await img.arrayBuffer());
      } catch (e) { lastErr = e; }
    }
    if (!buf || !buf.length) { lastErr = new Error('картинка пустая'); continue; }

    // Расширение по СИГНАТУРЕ, а не по тому, что попросили.
    const sig = buf.slice(0, 4).toString('hex');
    let ext = 'png', mime = 'image/png';
    if (sig.startsWith('ffd8')) { ext = 'jpg'; mime = 'image/jpeg'; }
    else if (sig.startsWith('89504e47')) { ext = 'png'; mime = 'image/png'; }
    else if (sig.startsWith('52494646')) { ext = 'webp'; mime = 'image/webp'; }

    const cost = (json.usage && (json.usage.cost != null ? json.usage.cost : json.usage.total_cost))
      || COST_ESTIMATE_RUB;
    return { ok: true, buffer: buf, mime, ext, cost: Number(cost) || COST_ESTIMATE_RUB };
  }

  return {
    ok: false,
    error: lastErr ? String(lastErr.message).slice(0, 200) : 'генератор не ответил',
  };
}

/** Сколько картинок можно сделать за раз. */
const MAX_COUNT = 4;

module.exports = {
  generateOne,
  buildPrompt,
  resolveApiKey,
  MODEL,
  STYLES,
  SIZES,
  MAX_COUNT,
  COST_ESTIMATE_RUB,
};
