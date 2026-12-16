'use strict';
/**
 * ИИ-режиссёр «Вахта»: наряд дня + реплики Мимира.
 * Числа не считает. Таймаут 4 с → шаблонный фолбэк.
 */

// Реплики только из канона docs/vahta/08-mimir.md — без «саг» и бредовых дворов
const FALLBACK_INTROS = [
  'Объект КС-7. Стык на третьей нитке. До обеда.',
  'Пришёл — значит, работа есть.',
  'Наряд твой. Разбирайся.',
  'Смена началась. Часы сверил?',
];

const FALLBACK_VERDICTS = {
  3: [
    'Хм. Вот это работа.',
    'Так варят не каждый день. Запомнил.',
  ],
  2: [
    'Стык чистый. Зачёт.',
    'Нормально сделал.',
  ],
  1: [
    'Вчера было лучше. Что случилось?',
    'Это не стык. Это шов на скорую руку. Переделай.',
  ],
  0: [
    'Я не сержусь. Я смотрю на цифры.',
    'Сомневаешься — стой. Работа подождёт.',
  ],
};

const FALLBACK_LIVE = {
  hot: ['Стоп. Жар.', 'Металл кипит. Медленнее.', 'Дуга высокая.'],
  cold: ['Мало жара.', 'Прогрей стык.', 'Холодный валик.'],
  good: ['Ровно.', 'Держи.', 'Так.'],
  drift: ['Верни к стыку.', 'Не гуляй.', 'Кромка слева.'],
};

const BLACKLIST = [
  /зарплат/i, /оклад/i, /руны?\b/i, /кошел/i, /уволь/i,
  /убий/i, /смерт/i, /политик/i, /путин/i, /украин/i,
];

function pick(arr, seed = Date.now()) {
  const i = Math.abs(Number(seed)) % arr.length;
  return arr[i];
}

function sanitizeLine(text) {
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length > 160) t = t.slice(0, 157) + '…';
  for (const re of BLACKLIST) {
    if (re.test(t)) return null;
  }
  return t || null;
}

function weatherForDate(dayDate) {
  const s = String(dayDate);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  const table = ['clear', 'clear', 'wind', 'frost', 'clear', 'storm', 'wind'];
  return table[h % table.length];
}

function buildDayBrief(dayDate) {
  const weather = weatherForDate(dayDate);
  const intro = pick(FALLBACK_INTROS, dayDate.replace(/\D/g, '') || 1);
  return {
    day_date: dayDate,
    site_key: 'weld_yard',
    weather,
    modifier: weather === 'wind' || weather === 'storm'
      ? { windDrift: true }
      : weather === 'frost'
        ? { greenNarrow: true }
        : {},
    jobs: [
      { job_key: 'weld', status: 'active', name: 'Заварка шва' },
      { job_key: 'pump', status: 'soon', name: 'Качалка нефти', teaser: '/game/art/teasers/pumpjack.svg' },
      { job_key: 'clean', status: 'soon', name: 'Мойка ёмкости', teaser: '/game/art/teasers/wash-tank.svg' },
    ],
    mimir_intro: intro,
    fallback: true,
  };
}

function verdictFallback(stars, seed = 0) {
  const list = FALLBACK_VERDICTS[stars] || FALLBACK_VERDICTS[0];
  return pick(list, seed + stars * 17);
}

function liveLine(kind, seed = 0) {
  const list = FALLBACK_LIVE[kind] || FALLBACK_LIVE.good;
  return pick(list, seed);
}

/**
 * Попытка живой реплики через ai-provider. При любой ошибке — фолбэк.
 */
async function generateMimirVerdict({ stars, score, burned, weather, callsign }) {
  const fb = verdictFallback(stars, Math.floor(score * 10));
  try {
    const ai = require('./ai-provider');
    const prompt = [
      'Ты Мимир — мудрый наставник дружины Асгард-Сервис на нефтяной вахте.',
      'Ответь ОДНОЙ короткой репликой (1–2 предложения, ≤140 символов) по результату сварки.',
      'Тон: тёплый, прямой, без канцелярита, без политики, без зарплаты/рун/CRM.',
      `Позывной: ${callsign || 'безымянный'}. Звёзды: ${stars}. Балл: ${score}.`,
      `Погода: ${weather || 'clear'}. Прожог: ${burned ? 'да' : 'нет'}.`,
      'Только текст реплики, без кавычек и JSON.',
    ].join('\n');

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    let text = null;
    try {
      if (typeof ai.chatComplete === 'function') {
        text = await ai.chatComplete({
          messages: [{ role: 'user', content: prompt }],
          model: 'deepseek/deepseek-v4.1-flash',
          temperature: 0.7,
          max_tokens: 80,
          signal: ctrl.signal,
        });
      } else if (typeof ai.callOpenAI === 'function') {
        const r = await ai.callOpenAI({
          messages: [{ role: 'user', content: prompt }],
          model: 'deepseek/deepseek-v4.1-flash',
          temperature: 0.7,
          max_tokens: 80,
        });
        text = r?.content || r?.text || r;
      }
    } finally {
      clearTimeout(timer);
    }
    const clean = sanitizeLine(typeof text === 'string' ? text : text?.content);
    if (clean) return { text: clean, fallback: false };
  } catch (_) {
    /* фолбэк */
  }
  return { text: fb, fallback: true };
}

async function generateDayIntro(dayDate, weather) {
  const brief = buildDayBrief(dayDate);
  brief.weather = weather || brief.weather;
  try {
    const ai = require('./ai-provider');
    const prompt = [
      'Ты Мимир. Одна короткая фраза-наряд на день вахты (≤120 символов).',
      `Погода: ${brief.weather}. Работа: заварка шва.`,
      'Без политики, зарплаты, рун. Только текст.',
    ].join('\n');
    if (typeof ai.callOpenAI === 'function') {
      const r = await Promise.race([
        ai.callOpenAI({
          messages: [{ role: 'user', content: prompt }],
          model: 'deepseek/deepseek-v4.1-flash',
          temperature: 0.6,
          max_tokens: 60,
        }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
      ]);
      const clean = sanitizeLine(r?.content || r?.text || r);
      if (clean) {
        brief.mimir_intro = clean;
        brief.fallback = false;
      }
    }
  } catch (_) {
    brief.fallback = true;
  }
  return brief;
}

const CALLSIGN_POOL = [
  'Северный', 'Искра', 'Драккар', 'Шторм', 'Клещ', 'Факел', 'Ручей',
  'Якорь', 'Буран', 'Сталь', 'Ворон', 'Топор', 'Лёд', 'Смола',
];

function suggestCallsigns(n = 5) {
  const copy = CALLSIGN_POOL.slice();
  const out = [];
  while (out.length < n && copy.length) {
    const i = Math.floor(Math.random() * copy.length);
    out.push(copy.splice(i, 1)[0]);
  }
  return out;
}

function validateCallsign(raw) {
  const s = String(raw || '').trim();
  if (s.length < 3 || s.length > 12) return { ok: false, message: 'От 3 до 12 символов' };
  if (!/^[\p{L}\p{N}_\-]+$/u.test(s)) return { ok: false, message: 'Только буквы, цифры, _ и -' };
  const bad = [/хуй/i, /пизд/i, /ебл/i, /сука/i, /бля/i, /fuck/i, /shit/i, /nazi/i];
  if (bad.some((re) => re.test(s))) return { ok: false, message: 'Такой позывной не берём' };
  return { ok: true, callsign: s };
}

module.exports = {
  buildDayBrief,
  generateDayIntro,
  generateMimirVerdict,
  verdictFallback,
  liveLine,
  weatherForDate,
  suggestCallsigns,
  validateCallsign,
  sanitizeLine,
};
