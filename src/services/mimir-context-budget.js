'use strict';
/**
 * mimir-context-budget.js — три уровня сжатия контекста агента Мимира.
 * ═══════════════════════════════════════════════════════════════════════════
 * Замеры с прода: окно 1M токенов, 11 ₽ за 1M входных токенов. Кэш промпта
 * работает сам — `cache_control` НЕ добавляем, он ломает кэширование.
 *
 * ── Почему сжатие в три шага ─────────────────────────────────────────────
 * Первые два шага бесплатные (локальная обработка строк), третий стоит
 * вызова модели. Поэтому порядок жёсткий: маскировка старых tool-выходов →
 * обрезка длинных результатов → и только если всё ещё выше порога, резюме.
 *
 * ── Про маскировку ошибок ────────────────────────────────────────────────
 * Провальные вызовы НЕ маскируются. По исследованию Manus модель, видя
 * «не найдено / ошибка», не повторяет тупиковый вызов. Если свернуть такой
 * результат в огрызок, ошибка превратится в «данные» и модель пойдёт по
 * кругу второй раз.
 *
 * ── Формат сообщений ─────────────────────────────────────────────────────
 * Поддержаны оба стиля: OpenAI (`{role:'tool', content:'...'}`) и
 * Anthropic (`{content:[{type:'tool_result', content:'...'}]}`). Функции не
 * мутируют вход, возвращают новые массивы.
 * ═══════════════════════════════════════════════════════════════════════════
 */

/** Системный промпт + карта контекста (имена документов, структура). */
const SYSTEM_TOKENS = 12000;
/** Резюме прошлого диалога — сжатая история. */
const SUMMARY_TOKENS = 3000;
/** Последние сообщения дословно. */
// Поднято с 20 000: при окне 1M экономить на памяти диалога бессмысленно,
// а именно из-за этого РП видел «контекст сжат» на каждом сообщении.
const RECENT_TOKENS = parseInt(process.env.MIMIR_RECENT_TOKENS || '250000', 10);
/** 10 последних tool-результатов целиком. */
const TOOL_TOKENS = parseInt(process.env.MIMIR_TOOL_TOKENS || '250000', 10);
/** Рабочий бюджет одной сборки контекста. */
// ── Почему 700 000, а не 53 000 (15.12.2026) ─────────────────────────────
// Замер: `deepseek/deepseek-v4.1-flash-1017` держит 1 000 000 токенов, а
// бюджет стоял 53 000 — 5,3 % окна. Из них системный промпт 5 828, документы
// объекта ~22 500, плюс до 24 реплик истории. Порог 34 450 переваливался
// почти каждый ход, поэтому срабатывали бесплатные шаги сжатия и РП каждый
// раз видел «контекст сжат» (при `compact_count = 0` у всех 77 бесед —
// резюме не собиралось ни разу).
//
// Заказчик: «бюджет и деньги не важны, важно качество и не обрезать».
// 700 000 оставляет 30 % окна под ответ и reasoning. Стоимость полного хода
// на 500 тыс. символов ≈ 143 тыс. токенов ≈ 1,6 ₽ по тарифу этой модели.
const WORK_BUDGET = parseInt(process.env.MIMIR_CONTEXT_BUDGET_TOKENS || '700000', 10);
/** Доля бюджета, после которой включается сжатие (0.85 → 595 000 токенов). */
const COMPACT_THRESHOLD = 0.85;
/** Минимум новых сообщений между двумя сжатиями (иначе платим за резюме зря). */
const COMPACT_COOLDOWN_MSGS = 4;
/** Сколько последних сообщений оставить дословно после резюме. */
const KEEP_VERBATIM_MSGS = 8;
/** Сколько последних tool-результатов не маскировать. */
const KEEP_TOOL_RESULTS = 10;

/** Маркер блока резюме в собранном контексте. */
const SUMMARY_MARKER = '--- РЕЗЮМЕ ДИАЛОГА ---';

/** Порог обрезки одного tool-результата, символов. */
// 20 000 → 60 000: документ на проде в среднем 25 515 символов, и порог
// 20 000 резал его на «голову» без возможности дочитать.
const MAX_TOOL_RESULT_CHARS = parseInt(process.env.MIMIR_TOOL_RESULT_TRIM || '60000', 10);
/** Сколько символов оставить в начале обрезанного результата. */
const TRIM_HEAD_CHARS = parseInt(process.env.MIMIR_TRIM_HEAD || '48000', 10);
/** Сколько символов оставить в конце обрезанного результата. */
const TRIM_TAIL_CHARS = parseInt(process.env.MIMIR_TRIM_TAIL || '8000', 10);
/** Сколько символов начала сохраняем при маскировке. */
const MASK_HEAD_CHARS = 200;
/** Сколько токенов ответа просим у модели под резюме по умолчанию. */
const SUMMARY_MAX_TOKENS = 800;
/** Символов на токен для русского текста (замер). */
const CYR_CHARS_PER_TOKEN = 3.5;
/** Символов на токен для латиницы, цифр и разметки. */
const LAT_CHARS_PER_TOKEN = 4;

/** Признаки провального tool-вызова: такие результаты не маскируются. */
const FAILURE_RE = /не\s+найдено|не\s+удалось|ошибка|error|failed|failure|exception|timeout|недоступ/i;
/** Метка уже свёрнутого результата — повторно не маскируем. */
const ALREADY_MASKED_RE = /→\s*свёрнуто\]/;

/**
 * Оценка числа токенов в тексте.
 *
 * Русские буквы считаются отдельно от латиницы: кириллица в токенизаторах
 * дороже, 1 токен ≈ 3.5 символа против ≈ 4 для латиницы, цифр и разметки.
 *
 * @param {*} text — строка; любой не-строковый вход даёт 0
 * @returns {number} целое число токенов (вверх)
 */
function countTokens(text) {
  if (typeof text !== 'string' || !text.length) return 0;
  const cyr = (text.match(/[\u0400-\u04FF]/g) || []).length;
  const rest = text.length - cyr;
  return Math.ceil(cyr / CYR_CHARS_PER_TOKEN + rest / LAT_CHARS_PER_TOKEN);
}

/**
 * Достать текстовое содержимое сообщения (строка или блоки контента).
 *
 * @param {Object} msg — сообщение в стиле OpenAI или Anthropic
 * @returns {string} плоский текст
 */
function _messageText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const src = msg.content !== undefined && msg.content !== null ? msg.content : msg.result;
  if (typeof src === 'string') return src;
  if (typeof src === 'number') return String(src);
  if (!Array.isArray(src)) return '';
  const parts = [];
  for (const b of src) {
    if (typeof b === 'string') { parts.push(b); continue; }
    if (!b || typeof b !== 'object') continue;
    if (typeof b.text === 'string') parts.push(b.text);
    if (typeof b.content === 'string') parts.push(b.content);
    else if (Array.isArray(b.content)) {
      for (const x of b.content) if (x && typeof x.text === 'string') parts.push(x.text);
    }
  }
  return parts.join('\n');
}

/**
 * Применить преобразование текста к сообщению, не ломая структуру блоков.
 *
 * @param {Object} msg — исходное сообщение
 * @param {function(string): string} fn — преобразователь текста
 * @returns {Object} новое сообщение
 */
function _transformContent(msg, fn) {
  if (!msg || typeof msg !== 'object') return msg;
  const src = msg.content;
  if (typeof src === 'string') return Object.assign({}, msg, { content: fn(src) });
  if (Array.isArray(src)) {
    const blocks = src.map((b) => {
      if (!b || typeof b !== 'object') return b;
      if (typeof b.text === 'string') return Object.assign({}, b, { text: fn(b.text) });
      if (typeof b.content === 'string') return Object.assign({}, b, { content: fn(b.content) });
      // tool_result с вложенным массивом текстовых блоков (стиль Anthropic).
      if (Array.isArray(b.content)) {
        const inner = b.content.map((x) => {
          if (x && typeof x === 'object' && typeof x.text === 'string') {
            return Object.assign({}, x, { text: fn(x.text) });
          }
          return x;
        });
        return Object.assign({}, b, { content: inner });
      }
      return b;
    });
    return Object.assign({}, msg, { content: blocks });
  }
  if (typeof msg.result === 'string') return Object.assign({}, msg, { result: fn(msg.result) });
  return msg;
}

/**
 * Это результат выполнения инструмента?
 *
 * @param {Object} msg — сообщение
 * @returns {boolean} true для role='tool' и блоков tool_result
 */
function _isToolResult(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.role === 'tool') return true;
  if (msg.type === 'tool_result') return true;
  if (Array.isArray(msg.content)) {
    return msg.content.some((b) => b && typeof b === 'object' && b.type === 'tool_result');
  }
  return false;
}

/**
 * Имя инструмента из сообщения.
 *
 * @param {Object} msg — сообщение с результатом
 * @returns {string} имя или 'tool'
 */
function _toolName(msg) {
  if (!msg || typeof msg !== 'object') return 'tool';
  const name = msg.tool_name || msg.name || (msg.tool && msg.tool.name);
  return name ? String(name) : 'tool';
}

/**
 * Текст одного блока контента (tool_result / text).
 *
 * @param {Object} block — блок
 * @returns {string} текст
 */
function _blockText(block) {
  if (!block || typeof block !== 'object') return '';
  if (typeof block.content === 'string') return block.content;
  if (typeof block.text === 'string') return block.text;
  if (Array.isArray(block.content)) {
    const parts = [];
    for (const x of block.content) if (x && typeof x.text === 'string') parts.push(x.text);
    return parts.join('\n');
  }
  return '';
}

/**
 * Карта «id вызова инструмента → имя» из assistant-сообщений.
 *
 * В стиле Anthropic у блока `tool_result` есть только `tool_use_id`, а имя
 * лежит в парном блоке `tool_use`. Без этой карты метка маскировки была бы
 * безымянной и модель теряла бы, ЧТО именно свернули.
 *
 * @param {Array} messages — весь диалог
 * @returns {Map<string, string>} id → имя
 */
function _toolUseNames(messages) {
  const map = new Map();
  const list = Array.isArray(messages) ? messages : [];
  for (const m of list) {
    const blocks = m && Array.isArray(m.content) ? m.content : [];
    for (const b of blocks) {
      if (b && b.type === 'tool_use' && b.id && b.name) map.set(String(b.id), String(b.name));
    }
    // OpenAI-стиль: вызовы лежат в tool_calls
    const calls = m && Array.isArray(m.tool_calls) ? m.tool_calls : [];
    for (const c of calls) {
      if (c && c.id && c.function && c.function.name) map.set(String(c.id), String(c.function.name));
    }
  }
  return map;
}

/**
 * Заменить текст маской «свёрнуто»: шапка с именем и токенами + первые 200 символов.
 *
 * @param {string} text — исходный текст результата
 * @param {string} name — имя инструмента
 * @returns {string} маска
 */
function _maskText(text, name) {
  const tokens = countTokens(text);
  const head = text.replace(/\s+/g, ' ').trim().slice(0, MASK_HEAD_CHARS);
  return '[' + name + ' · ' + tokens + ' токенов → свёрнуто]\n' + head;
}

/**
 * Суммарные токены массива сообщений.
 *
 * @param {Array} messages — сообщения
 * @returns {number} токены
 */
function _messagesTokens(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let total = 0;
  for (const m of list) total += countTokens(_messageText(m));
  return total;
}

/**
 * Токены полного контекста: system + резюме + сообщения.
 *
 * @param {string} system — системный промпт
 * @param {string} summary — резюме
 * @param {Array} messages — свежие сообщения
 * @returns {number} токены
 */
function _contextTokens(system, summary, messages) {
  let total = countTokens(typeof system === 'string' ? system : '');
  if (typeof summary === 'string' && summary.trim()) {
    total += countTokens(SUMMARY_MARKER + '\n' + summary);
  }
  return total + _messagesTokens(messages);
}

/**
 * Пора ли сжимать контекст.
 *
 * Два условия сразу: перебрали 65 % бюджета И накопилось достаточно новых
 * сообщений с прошлого сжатия. Одного размера мало — иначе резюме
 * пересчитывалось бы на каждом сообщении и стоило дороже самого диалога.
 *
 * @param {{tokens?: number, compactedAt?: number|string, msgsSinceCompact?: number}} usage — состояние контекста
 * @returns {boolean} true — можно сжимать
 */
function shouldCompact(usage) {
  if (!usage || typeof usage !== 'object') return false;
  const tokens = Number(usage.tokens);
  const since = Number(usage.msgsSinceCompact);
  const overBudget = Number.isFinite(tokens) && tokens > WORK_BUDGET * COMPACT_THRESHOLD;
  const cooldownPassed = Number.isFinite(since) && since >= COMPACT_COOLDOWN_MSGS;
  return overBudget && cooldownPassed;
}

/**
 * ШАГ 1 (бесплатный): свернуть старые tool-результаты.
 *
 * Последние `keepLast` результатов остаются целиком. Провальные вызовы
 * (там есть «не найдено», «ошибка», error, failed, «не удалось») не трогаем:
 * модель должна видеть тупик, чтобы не повторять его.
 *
 * Считаются именно РЕЗУЛЬТАТЫ, а не сообщения: в стиле Anthropic в одном
 * сообщении может лежать несколько блоков `tool_result`, и каждый решается
 * отдельно — иначе одна ошибка в пачке защитила бы всю пачку.
 *
 * @param {Array} messages — сообщения диалога
 * @param {number} [keepLast=KEEP_TOOL_RESULTS] — сколько последних не маскировать
 * @returns {Array} новые сообщения, вход не мутируется
 */
function maskOldToolResults(messages, keepLast) {
  const list = Array.isArray(messages) ? messages : [];
  const keep = Number.isFinite(Number(keepLast))
    ? Math.max(0, Math.floor(Number(keepLast)))
    : KEEP_TOOL_RESULTS;

  // Плоский список результатов: адрес блока внутри сообщения или null.
  const slots = [];
  list.forEach((m, i) => {
    if (!m || typeof m !== 'object') return;
    if (Array.isArray(m.content)) {
      m.content.forEach((b, j) => {
        if (b && typeof b === 'object' && b.type === 'tool_result') slots.push({ msg: i, block: j });
      });
      return;
    }
    if (_isToolResult(m)) slots.push({ msg: i, block: null });
  });

  const cut = Math.max(0, slots.length - keep);
  if (!cut) return list.slice();

  const targets = slots.slice(0, cut);
  const names = _toolUseNames(list);
  const out = list.slice();

  for (const t of targets) {
    const original = out[t.msg];
    if (!original || typeof original !== 'object') continue;

    if (t.block === null) {
      const text = _messageText(original);
      if (!text) continue;
      if (FAILURE_RE.test(text)) continue;      // тупик — оставить
      if (ALREADY_MASKED_RE.test(text)) continue; // уже свёрнуто
      out[t.msg] = _transformContent(original, () => _maskText(text, _toolName(original)));
      continue;
    }

    // Блочный результат: решаем по своему блоку и трогаем только его.
    const blocks = original.content.slice();
    const block = blocks[t.block];
    const text = _blockText(block);
    if (!text) continue;
    if (FAILURE_RE.test(text)) continue;
    if (ALREADY_MASKED_RE.test(text)) continue;

    const name = (block.tool_use_id && names.get(String(block.tool_use_id)))
      || _toolName(original);
    const masked = _maskText(text, name);
    const next = Object.assign({}, block);
    if (typeof block.content === 'string') next.content = masked;
    else next.content = [{ type: 'text', text: masked }];
    blocks[t.block] = next;
    out[t.msg] = Object.assign({}, original, { content: blocks });
  }

  return out;
}

/**
 * ШАГ 2 (бесплатный): обрезать слишком длинные результаты ИНСТРУМЕНТОВ.
 *
 * Голова + маркер с полным размером и адресом продолжения + хвост.
 * Хвост важен: в конце таблиц и логов обычно итоги и коды ошибок.
 *
 * ── Почему обрезаем ТОЛЬКО role='tool' (15.12.2026) ─────────────────────
 * Функция резала ЛЮБОЕ сообщение длиннее 20 000 символов — включая вопрос
 * РП. Таблица объёмов на 25 тыс. символов превращалась в «голова 2000 +
 * хвост 500», и модель теряла данные, не зная об этом.
 *
 * Требование заказчика: «нельзя допустить, чтобы Мимир не получал часть».
 * Поэтому:
 *   • `role === 'user'` и `role === 'assistant'` не трогаем НИКОГДА;
 *   • результат инструмента режем крупно (60 000) и с адресом продолжения:
 *     модель может дочитать через read_file(source, id, offset) или
 *     повторить вызов с offset — но не остаётся с молчаливым обрывком.
 *
 * @param {Array} messages — сообщения диалога
 * @param {number} [maxChars=MAX_TOOL_RESULT_CHARS] — порог в символах
 * @returns {Array} новые сообщения, вход не мутируется
 */
function trimLongResults(messages, maxChars) {
  const list = Array.isArray(messages) ? messages : [];
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.floor(Number(maxChars))
    : MAX_TOOL_RESULT_CHARS;

  return list.map((msg) => {
    if (!msg || typeof msg !== 'object') return msg;
    // Сообщение РП и ответ Мимира — не результат инструмента, резать нельзя.
    if (!_isToolResult(msg)) return msg;
    const text = _messageText(msg);
    if (!text || text.length <= limit) return msg;
    // Порог меньше головы+хвоста — резать некуда, отдаём как есть.
    if (limit <= TRIM_HEAD_CHARS + TRIM_TAIL_CHARS) return msg;

    return _transformContent(msg, (src) => {
      if (src.length <= limit) return src;
      const trimmed = src.slice(0, TRIM_HEAD_CHARS)
        + '\n...[обрезано: показано ' + TRIM_HEAD_CHARS + ' из ' + src.length
        + '. Продолжение — тот же инструмент с offset=' + TRIM_HEAD_CHARS
        + ' либо read_file(source, id, offset)]\n'
        + src.slice(-TRIM_TAIL_CHARS);
      // Обрезка не должна делать текст длиннее исходного.
      return trimmed.length < src.length ? trimmed : src;
    });
  });
}

/**
 * Сериализовать историю для модели-архивариуса.
 *
 * Каждое сообщение урезается до 1500 символов: резюме нужно как карта, а не
 * как копия диалога, платить за полную пересылку незачем.
 *
 * @param {Array} messages — сообщения
 * @returns {string} текст истории
 */
function _serializeForSummary(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const lines = [];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    let role = String(m.role || m.type || 'unknown');
    if (_isToolResult(m)) role = 'tool:' + _toolName(m);
    let text = _messageText(m).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (text.length > 1500) text = text.slice(0, 1500) + ' …[обрезано при сжатии]';
    lines.push('[' + role + '] ' + text);
  }
  return lines.join('\n');
}

/**
 * Системный промпт для сжатия истории.
 *
 * @returns {string} промпт
 */
function _summarySystemPrompt() {
  return [
    'Ты — архивариус рабочего диалога. Твоя задача — сжать историю так, чтобы',
    'другой агент продолжил работу с того же места без единой потери факта.',
    '',
    'ПРАВИЛА:',
    '1. Числа, ID, суммы, даты, номера позиций, артикулы, адреса копируй',
    '   ДОСЛОВНО, как в диалоге: 2172, 3 247 891 ₽, 303А. Не округляй,',
    '   не пересчитывай, не «приводи к удобному виду».',
    '2. Сохрани задачу и ограничения: что просили, что запрещено, дедлайны,',
    '   формат ответа, кому и что обещано.',
    '3. Сохрани принятые решения и ПРИЧИНУ каждого: без причины решение',
    '   будет пересмотрено заново.',
    '4. Сохрани, что пробовали и почему не вышло. Повторять тупик нельзя.',
    '5. Сохрани открытые вопросы и то, что ещё не проверено.',
    '6. Выброси: сырые tool-выходы, цепочки рассуждений, промежуточные версии',
    '   планов, повторы, вежливые вступления.',
    '7. Пиши по-русски, телеграфно, без воды и без канцелярита.',
    '',
    'ФОРМАТ — строго эти секции, в этом порядке:',
    '## Задача',
    '## Решения',
    '## Пробовали и не вышло',
    '## Точные данные',
    '## Обещано',
    '## Открытые вопросы',
    '',
    'Пустая секция — прочерк «—». Ничего не выдумывай: нет факта в истории —',
    'нет строки в резюме.',
  ].join('\n');
}

/**
 * ШАГ 3 (платный): собрать структурированное резюме истории.
 *
 * Вызывает модель. Промпт требует сохранить точные ID и суммы дословно и
 * перечисляет, что выбрасывать.
 *
 * @param {Array} messages — сообщения, которые надо сжать
 * @param {{provider?: string, maxTokens?: number, model?: string, previousSummary?: string, system?: string}} [opts] — параметры вызова
 * @returns {Promise<string>} маркдаун-резюме
 * @throws {Error} если провайдер недоступен или вернул пустой текст
 */
async function summarizeHistory(messages, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const list = Array.isArray(messages) ? messages : [];
  const limit = Number(o.maxTokens) > 0 ? Math.floor(Number(o.maxTokens)) : SUMMARY_MAX_TOKENS;

  const prev = typeof o.previousSummary === 'string' ? o.previousSummary.trim() : '';
  const dialog = _serializeForSummary(list);
  const chunks = [];
  if (typeof o.system === 'string' && o.system.trim()) {
    chunks.push('СИСТЕМНЫЙ ПРОМПТ АГЕНТА (для понимания рамок):\n' + o.system.trim().slice(0, 4000));
  }
  if (prev) chunks.push('ПРЕДЫДУЩЕЕ РЕЗЮМЕ (объедини с новым, не теряй факты):\n' + prev);
  chunks.push('ИСТОРИЯ ДИАЛОГА:\n' + (dialog || '(пусто)'));

  // Ленивый require: при импорте модуля (тесты, CLI) AI-конфиг не нужен.
  const aiProvider = require('./ai-provider');
  if (!aiProvider || typeof aiProvider.complete !== 'function') {
    throw new Error('summarizeHistory: ai-provider.complete недоступен');
  }

  const res = await aiProvider.complete({
    system: _summarySystemPrompt(),
    messages: [{ role: 'user', content: chunks.join('\n\n') }],
    maxTokens: limit,
    temperature: 0,
    provider: o.provider,
    model: o.model,
  });

  const text = String((res && res.text) || '').trim();
  if (!text) throw new Error('summarizeHistory: модель вернула пустое резюме');

  // Демо-заглушка провайдера («[Demo] Получено сообщение…») — не резюме.
  // Принять её за резюме значит выбросить историю ради мусора.
  if (String(res.provider || '') === 'demo' || /^\[Demo\]/i.test(text)) {
    throw new Error('summarizeHistory: провайдер в демо-режиме, резюме не собрано');
  }

  // Резюме обязано быть структурированным: без секций это пересказ, а не
  // карта фактов — такой ответ брать нельзя.
  if (!/^##\s+/m.test(text)) {
    throw new Error('summarizeHistory: ответ без секций маркдауна, резюме отклонено');
  }

  return text;
}

/**
 * Разобрать параметр бюджета в число токенов.
 *
 * @param {number|Object} budget — число или { work | tokens | total }
 * @returns {number} бюджет в токенах
 */
function _resolveBudget(budget) {
  if (typeof budget === 'number' && Number.isFinite(budget) && budget > 0) return budget;
  if (budget && typeof budget === 'object') {
    const raw = budget.work != null ? budget.work
      : (budget.tokens != null ? budget.tokens : budget.total);
    const val = Number(raw);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return WORK_BUDGET;
}

/**
 * Урезать одно сообщение под остаток бюджета.
 *
 * @param {Object} msg — сообщение
 * @param {number} tokensLeft — сколько токенов осталось
 * @returns {Object} урезанное сообщение
 */
function _shrinkMessage(msg, tokensLeft) {
  const chars = Math.max(200, Math.floor(Math.max(0, tokensLeft) * CYR_CHARS_PER_TOKEN));
  return _transformContent(msg, (text) => (text.length <= chars
    ? text
    : text.slice(0, chars) + '\n...[урезано по бюджету контекста]'));
}

/**
 * Урезать текст до заданного числа токенов (обратная оценка countTokens).
 *
 * @param {string} text — исходный текст
 * @param {number} tokens — потолок в токенах
 * @returns {string} текст в пределах потолка
 */
function _capText(text, tokens) {
  if (typeof text !== 'string' || !text.length) return '';
  if (countTokens(text) <= tokens) return text;
  // Берём с запасом вниз: оценка «символов на токен» приблизительная,
  // и лучше недодать, чем вылезти за объявленный бюджет.
  const chars = Math.max(200, Math.floor(tokens * CYR_CHARS_PER_TOKEN * 0.95));
  return text.slice(0, chars) + '\n...[урезано по бюджету контекста]';
}

/**
 * Собрать финальный массив сообщений под бюджет.
 *
 * Порядок: system → резюме (с маркером) → свежие сообщения. Каждая группа
 * живёт в своём потолке: system — SYSTEM_TOKENS, резюме — SUMMARY_TOKENS,
 * диалог — min(остаток, RECENT_TOKENS + TOOL_TOKENS), tool-результаты внутри
 * диалога — TOOL_TOKENS.
 *
 * При перерасходе выбрасываются САМЫЕ СТАРЫЕ сообщения целиком: хвост диалога
 * остаётся непрерывным. Рвать середину нельзя — tool_result без своего
 * tool_use провайдер отклонит. Если не влезает даже последнее сообщение —
 * оно урезается.
 *
 * @param {{system?: string, summary?: string, messages?: Array, budget?: number|Object}} [arg] — вход
 * @returns {Array} массив сообщений для модели
 */
function buildContext(arg) {
  const o = arg && typeof arg === 'object' ? arg : {};
  const limit = _resolveBudget(o.budget);

  const out = [];
  let used = 0;

  const rawSystem = typeof o.system === 'string' ? o.system : '';
  if (rawSystem.trim()) {
    const system = _capText(rawSystem, SYSTEM_TOKENS);
    out.push({ role: 'system', content: system });
    used += countTokens(system);
  }

  const rawSummary = typeof o.summary === 'string' ? o.summary.trim() : '';
  if (rawSummary) {
    const body = _capText(rawSummary, SUMMARY_TOKENS);
    const content = SUMMARY_MARKER + '\n' + body;
    out.push({ role: 'system', content });
    used += countTokens(content);
  }

  // Системные сообщения уже представлены выше — из истории их убираем.
  const dialog = (Array.isArray(o.messages) ? o.messages : [])
    .filter((m) => m && typeof m === 'object' && m.role !== 'system');

  // Диалогу достаётся остаток общего бюджета, но не больше его группы.
  let dialogLeft = Math.max(0, Math.min(limit - used, RECENT_TOKENS + TOOL_TOKENS));
  let toolLeft = TOOL_TOKENS;

  const selected = [];
  for (let i = dialog.length - 1; i >= 0; i--) {
    const msg = dialog[i];
    const tokens = countTokens(_messageText(msg));
    const isTool = _isToolResult(msg);

    // Tool-результаты не должны съесть больше своей доли.
    const overflow = tokens > dialogLeft || (isTool && tokens > toolLeft);

    if (overflow) {
      if (!selected.length) {
        // Ничего ещё не взяли: режем само последнее сообщение, иначе
        // контекст окажется пустым при пустом ответе.
        selected.push(_shrinkMessage(msg, Math.max(dialogLeft, toolLeft)));
      }
      break;
    }

    selected.push(msg);
    dialogLeft -= tokens;
    if (isTool) toolLeft -= tokens;
  }

  selected.reverse();
  return out.concat(selected);
}

/**
 * Главная функция: сжать контекст настолько, насколько нужно.
 *
 * Порядок шагов жёсткий и от дешёвого к дорогому:
 *   1. maskOldToolResults — бесплатно;
 *   2. trimLongResults — бесплатно;
 *   3. summarizeHistory — вызов модели, только если всё ещё выше порога.
 *
 * @param {{system?: string, summary?: string, messages?: Array, usage?: Object, provider?: string, model?: string}} [arg] — вход
 * @returns {Promise<{messages: Array, summary: string, didCompact: boolean, savedTokens: number}>} результат
 */
async function compactIfNeeded(arg) {
  const o = arg && typeof arg === 'object' ? arg : {};
  const system = typeof o.system === 'string' ? o.system : '';
  const list = Array.isArray(o.messages) ? o.messages : [];

  let summary = typeof o.summary === 'string' ? o.summary : '';
  let messages = list;
  // Точка отсчёта: фактические токены, а не заявленные в usage.
  const before = _contextTokens(system, summary, messages);
  let current = before;
  const threshold = WORK_BUDGET * COMPACT_THRESHOLD;
  // ── Три разных события, а не один флаг (15.12.2026) ─────────────────────
  // `didCompact` стоял в true уже после маскировки старых tool-результатов
  // и обрезки длинных. Это бесплатные шаги, память диалога они не сжимают.
  // А плашку «Контекст сжат» фронт рисовал именно по нему — РП видел её
  // почти на каждом сообщении, хотя `compact_count = 0` у ВСЕХ 77 бесед
  // (проверено на проде: резюме не собиралось ни разу).
  let didMask = false;
  let didTrim = false;
  let didSummarize = false;
  const didCompactMarker = () => didMask || didTrim || didSummarize;

  // ── ШАГ 1: маскировка старых tool-результатов ───────────────────────────
  const masked = maskOldToolResults(messages, KEEP_TOOL_RESULTS);
  if (masked !== messages) {
    messages = masked;
    const next = _contextTokens(system, summary, messages);
    if (next < current) { didMask = true; current = next; }
  }
  if (current > threshold) {
    const trimmed = trimLongResults(messages, MAX_TOOL_RESULT_CHARS);
    if (trimmed !== messages) {
      messages = trimmed;
      const next = _contextTokens(system, summary, messages);
      if (next < current) { didTrim = true; current = next; }
    }
  }

  // ── ШАГ 3: резюме, только если бесплатные шаги не помогли ───────────────
  if (current > threshold) {
    const usage = o.usage && typeof o.usage === 'object' ? o.usage : null;
    const since = usage ? Number(usage.msgsSinceCompact) : NaN;
    // Кулдаун соблюдаем, если вызывающий сообщил счётчик сообщений.
    const cooldownOk = !usage
      || !Number.isFinite(since)
      || since >= COMPACT_COOLDOWN_MSGS;

    if (cooldownOk) {
      try {
        const fresh = await summarizeHistory(messages, {
          provider: o.provider,
          model: o.model,
          maxTokens: SUMMARY_MAX_TOKENS,
          previousSummary: summary,
          system,
        });
        summary = fresh;
        messages = messages.slice(-KEEP_VERBATIM_MSGS);
        const next = _contextTokens(system, summary, messages);
        if (next < current) { didSummarize = true; current = next; }
      } catch (err) {
        // Резюме не вышло — историю НЕ выбрасываем. Лучше дорогой контекст,
        // чем потерянные факты.
        console.warn('[mimir-context-budget] резюме не собралось: '
          + ((err && err.message) || err));
      }
    } else {
      console.warn('[mimir-context-budget] сжатие отложено: с прошлого резюме '
        + (Number.isFinite(since) ? since : 0) + ' сообщ. (нужно '
        + COMPACT_COOLDOWN_MSGS + ')');
    }
  }

  return {
    messages,
    summary,
    // `didCompact` оставлен для совместимости: «контекст изменился».
    // Плашку «Контекст сжат» фронт включает ТОЛЬКО по `didSummarize`:
    // маскировка tool-выходов память диалога не сжимает (15.12.2026).
    didCompact: didMask || didTrim || didSummarize,
    didMask,
    didTrim,
    didSummarize,
    savedTokens: Math.max(0, before - current),
  };
}

module.exports = {
  // константы — чтобы вызывающий код не дублировал числа
  SYSTEM_TOKENS,
  SUMMARY_TOKENS,
  RECENT_TOKENS,
  TOOL_TOKENS,
  WORK_BUDGET,
  COMPACT_THRESHOLD,
  COMPACT_COOLDOWN_MSGS,
  KEEP_VERBATIM_MSGS,
  KEEP_TOOL_RESULTS,
  SUMMARY_MARKER,
  // Пороги обрезки (15.12.2026): вынесены наружу, чтобы тест полноты
  // данных проверял реальное значение, а не копию числа в тесте.
  MAX_TOOL_RESULT_CHARS,
  TRIM_HEAD_CHARS,
  TRIM_TAIL_CHARS,
  // функции
  countTokens,
  shouldCompact,
  maskOldToolResults,
  trimLongResults,
  summarizeHistory,
  buildContext,
  compactIfNeeded,
};
