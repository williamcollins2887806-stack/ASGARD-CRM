'use strict';
/**
 * mimir-title.js — название чата по переписке, как в Cursor и DeepSeek.
 *
 * ── Зачем ────────────────────────────────────────────────────────────────
 * Личный чат (не тендер, не заявка, не работа) создавался с жёстким
 * заголовком «Новый чат» и таким и оставался: в списке РП видел десяток
 * одинаковых строк и не мог найти нужный разговор. Cursor и DeepSeek
 * называют беседу по первой реплике.
 *
 * ── Почему это отдельный модуль, а не вызов модели из роута ───────────────
 * Название нужно в двух местах (`mimir.js` для legacy-чата и
 * `mimir_chat_api.js` для основного). Дублировать промпт нельзя: правила
 * чистки и лимиты должны быть одни. Плюс это тестируется без БД и сети.
 */

/** Сколько символов первой реплики отдаём модели. */
const INPUT_CHARS = 600;
/** Длина названия: Cursor держит ~40, дальше строка обрезается в списке. */
const MAX_TITLE = 52;
/** Короче — уже не название («Привет», «Ок»). */
const MIN_TITLE = 8;

const SYSTEM = [
  'Ты называешь чат по первой реплике пользователя — так, как это делают',
  'Cursor и DeepSeek: короткая суть разговора, а не пересказ.',
  '',
  'Правила:',
  '- 2–5 слов, до 50 символов, на русском (если реплика на другом языке —',
  '  на том же языке).',
  '- Существительное-тема, без обращения к пользователю.',
  '- Без кавычек, точки в конце, эмодзи и слова «чат».',
  '- НЕ копируй реплику целиком и не пересказывай её дословно.',
  '- Если реплика — приветствие или «проверка», назови по сути задачи,',
  '  если она есть; иначе «Приветствие».',
  '',
  'Примеры:',
  '«привет, посчитай сколько нужно труб на 12 метров» → Расчёт труб на 12 м',
  '«что по тендеру 2218 в части сроков?» → Сроки тендера 2218',
  '«нужно письмо заказчику о переносе сроков» → Письмо о переносе сроков',
  '«какие допуска нужны для высотных работ» → Допуска для высотных работ',
  '',
  'Отвечай ТОЛЬКО названием.'
].join('\n');

/**
 * Вычистить ответ модели до названия.
 * Модель любит добавить «Название: …», кавычки, точку и хвост-пояснение.
 * @param {string} raw
 * @returns {string} название или '' (если нечего показать)
 */
function cleanTitle(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  // Служебные префиксы.
  s = s.replace(/^(название|заголовок|title)\s*[:—-]\s*/i, '');
  // Только первая строка: остальное — пояснения модели.
  s = s.split(/\r?\n/)[0].trim();
  // Модель иногда пишет «Чат: …» — слово «чат» в названии не нужно.
  s = s.replace(/^чат\s*[:—-]\s*/i, '').trim();
  // ── Порядок важен (найдено тестом T2) ──────────────────────────────────
  // Сначала хвостовая пунктуация, и только потом кавычки: при обратном
  // порядке «…сроков». → снимается точка, а «» остаётся и уезжает в
  // название. Повторяем, пока есть что снимать: «»…»» бывает.
  let prev = null;
  while (prev !== s) {
    prev = s;
    s = s.replace(/[.!?;:,]+\s*$/, '').trim();
    s = s.replace(/^["'«»„“”\s*]+/, '').replace(/["'«»„“”\s*]+$/, '').trim();
  }
  if (!s) return '';
  if (s.length > MAX_TITLE) {
    // Обрезаем по границе слова, а не посреди слова.
    const cut = s.slice(0, MAX_TITLE);
    const sp = cut.lastIndexOf(' ');
    s = (sp > MIN_TITLE ? cut.slice(0, sp) : cut).trim();
  }
  return s;
}

/** Не «название», а заглушка — значит генерировать заново. */
function isPlaceholder(title) {
  const t = String(title || '').trim().toLowerCase();
  if (!t) return true;
  return [
    'новый чат', 'новый диалог', 'личный чат', 'без названия',
    'новый разговор', 'new chat', 'untitled'
  ].indexOf(t) !== -1;
}

/** Заглушка, с которой чат создаётся до первого ответа. */
const PLACEHOLDER = 'Новый чат';

/**
 * Название по локальной эвристике — если модель недоступна (казна пуста,
 * таймаут, 401). Лучше осмысленная строка, чем десять «Новый чат».
 */
function fallbackTitle(text) {
  const src = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!src) return PLACEHOLDER;
  // Убираем вежливости, которые не несут темы.
  const cleaned = src
    .replace(/^(привет|здравствуй(те)?|добрый (день|вечер)|доброе утро|хай|ой|слушай)[,!.\s—-]*/i, '')
    .replace(/\?+$/, '')
    .trim();
  const base = cleaned || src;
  let out = base.slice(0, MAX_TITLE);
  if (base.length > MAX_TITLE) {
    const sp = out.lastIndexOf(' ');
    out = (sp > MIN_TITLE ? out.slice(0, sp) : out).trim();
  }
  out = out.charAt(0).toUpperCase() + out.slice(1);
  return out || PLACEHOLDER;
}

/**
 * Сгенерировать название.
 *
 * @param {object} p
 * @param {string} p.text — первая реплика пользователя
 * @param {Function} [p.complete] — aiProvider.complete (инъекция для тестов)
 * @param {object} [p.log] — логгер с warn
 * @returns {Promise<string>} название (никогда не пустое)
 */
async function generateChatTitle(p) {
  const opts = p || {};
  const text = String(opts.text == null ? '' : opts.text).trim();
  if (!text) return PLACEHOLDER;
  const fallback = fallbackTitle(text);

  if (typeof opts.complete !== 'function') return fallback;
  try {
    const result = await opts.complete({
      system: SYSTEM,
      messages: [{ role: 'user', content: text.slice(0, INPUT_CHARS) }],
      maxTokens: 40,
      temperature: 0.2
    });
    const raw = (result && (result.text != null ? result.text : result.content)) || '';
    const title = cleanTitle(raw);
    if (!title || title.length < 2 || isPlaceholder(title)) return fallback;
    return title;
  } catch (e) {
    if (opts.log && opts.log.warn) {
      opts.log.warn('[mimir-title] генерация не удалась, беру эвристику: '
        + String((e && e.message) || e).slice(0, 120));
    }
    return fallback;
  }
}

module.exports = {
  generateChatTitle,
  cleanTitle,
  fallbackTitle,
  isPlaceholder,
  PLACEHOLDER,
  MAX_TITLE,
  SYSTEM
};
