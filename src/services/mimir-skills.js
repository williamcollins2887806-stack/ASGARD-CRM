'use strict';
/**
 * mimir-skills.js — ленивая загрузка скилов и правил для Мимира.
 *
 * Скилы лежат в templates/mimir-skills/*.md (перенос из Cursor skills).
 * Правило L1/L2/L3 — templates/mimir-rules/verify-gate.md.
 * Модель вызывает load_skill(name) только когда тема совпала — не тащим
 * все скилы в каждый system prompt.
 */

const fs = require('fs');
const path = require('path');

const SKILLS_DIR = path.join(__dirname, '..', '..', 'templates', 'mimir-skills');
const RULES_DIR = path.join(__dirname, '..', '..', 'templates', 'mimir-rules');
const MAX_SKILL_CHARS = 14000;

const KNOWN = [
  {
    name: 'tender-cost-calc',
    when: 'себестоимость тендера, калькуляция затрат ASGARD, НМЦ, командировочные, амортизация',
  },
  {
    name: 'smeta-421-method',
    when: 'методика 421/пр, НР/СП, коэффициенты, форма ЛСР',
  },
  {
    name: 'smeta-customer-requirements',
    when: 'требования заказчика к смете, ФРСН, форматы сдачи',
  },
  {
    name: 'smeta-fer-basis-index',
    when: 'базисно-индексный метод, ФЕР-2020, индексы Минстроя',
  },
  {
    name: 'smeta-price-monitoring',
    when: 'мониторинг цен, Приложение Б, ФССЦ/ФСЭМ, конъюнктура',
  },
  {
    name: 'smeta-resource-template',
    when: 'ресурсный метод, приложение № 4, ведомость ресурсов',
  },
  {
    name: 'verify-gate',
    when: 'гейт качества L1/L2/L3, самопроверка перед ответом',
    rule: true,
  },
];

const _cache = new Map();

function safeName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '')
    .slice(0, 80);
}

function listSkills() {
  return KNOWN.map((k) => ({
    name: k.name,
    when: k.when,
    rule: !!k.rule,
  }));
}

function skillsPromptHint() {
  const lines = [
    'Доступные скилы (load_skill по имени, когда тема совпала):',
  ];
  for (const k of KNOWN) {
    lines.push('- ' + k.name + ' — ' + k.when);
  }
  return lines.join('\n');
}

/**
 * Загрузить скил или правило.
 * @param {string} name
 * @returns {{ok:boolean, name?:string, text?:string, error?:string}}
 */
function loadSkill(name) {
  const n = safeName(name);
  if (!n) return { ok: false, error: 'не указано имя скила' };
  if (_cache.has(n)) {
    return { ok: true, name: n, text: _cache.get(n), cached: true };
  }

  const known = KNOWN.find((k) => k.name === n);
  if (!known) {
    return {
      ok: false,
      error: 'скила «' + n + '» нет. Доступны: ' + KNOWN.map((k) => k.name).join(', '),
    };
  }

  const file = known.rule
    ? path.join(RULES_DIR, n + '.md')
    : path.join(SKILLS_DIR, n + '.md');

  if (!fs.existsSync(file)) {
    return { ok: false, error: 'файл скила не найден: ' + path.basename(file) };
  }

  let text = fs.readFileSync(file, 'utf8');
  // Убрать YAML frontmatter Cursor, если есть
  if (text.startsWith('---')) {
    const end = text.indexOf('\n---', 3);
    if (end > 0) text = text.slice(end + 4).replace(/^\s+/, '');
  }
  if (text.length > MAX_SKILL_CHARS) {
    text = text.slice(0, MAX_SKILL_CHARS)
      + '\n\n…[скил усечён: показано ' + MAX_SKILL_CHARS + ' символов]';
  }
  _cache.set(n, text);
  return { ok: true, name: n, text };
}

/** Короткий блок verify-gate для system prompt (без полной загрузки). */
function verifyGateBrief() {
  return [
    '## ГЕЙТ КАЧЕСТВА (из verify-gate)',
    // D-585 (21.12.2026): уровень — ВНУТРЕННЯЯ оценка. Раньше модель писала
    // «Уровень: L1 — приветствие…» первой строкой ответа: РП видел служебную
    // метку вместо ответа. Больше НЕ печатай уровень/лица/гейт в ответе.
    'Уровень L1/L2/L3 — внутренняя оценка, НЕ пиши его в ответе РП.',
    'Нельзя писать «готово / проверено», пока нет фактов из инструментов.',
    'L1 — лица 1–2. L2 — лица 1–5. L3 — полный разбор + самопроверка:',
    'цифры только из tool-ответов; незакрытый пункт чек-листа — явно сказать.',
    'На L3 перед ответом вызови research_status. Подробности — load_skill("verify-gate").',
  ].join('\n');
}

function clearCache() { _cache.clear(); }

module.exports = {
  listSkills,
  loadSkill,
  skillsPromptHint,
  verifyGateBrief,
  clearCache,
  SKILLS_DIR,
  RULES_DIR,
  KNOWN,
};
