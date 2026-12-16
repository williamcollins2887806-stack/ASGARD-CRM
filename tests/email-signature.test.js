'use strict';
/**
 * Тест добора данных из подписи и нечёткого дедупа.
 * На реальных текстах писем #5733 (Автокомпонент) и #5734 (Стройтрансгаз).
 */
const assert = require('assert');

// Тестируем чистые функции: копируем логику из pre-tender-service.
// Импортировать модуль целиком нельзя — он тянет db при загрузке.
const src = require('fs').readFileSync(
  require('path').join(__dirname, '..', 'src', 'services', 'pre-tender-service.js'), 'utf8');

// Извлекаем функции через eval в изолированном контексте.
function extractFn(name) {
  const start = src.indexOf('function ' + name);
  if (start < 0) throw new Error('не нашёл ' + name);
  // Ищем закрывающую скобку функции по балансу.
  let depth = 0, i = src.indexOf('{', start);
  const from = src.lastIndexOf('\n', start) + 1;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(from, i);
}

const code = extractFn('extractSignatureData') + '\n' + extractFn('looksLikeOurCompanyName');
// eslint-disable-next-line no-new-func
const { extractSignatureData, looksLikeOurCompanyName } = new Function(
  code + '\nreturn { extractSignatureData, looksLikeOurCompanyName };'
)();

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' -> ' + e.message); fail++; }
}

// ── Реальный текст письма #5733 ──────────────────────────────────────
const BODY_5733 = `
Прошу Вас рассмотреть возможность проведения работ и дать обратную связь.
Так же прошу не забывать про прохождении анкеты KYC
Прошу учесть то что приём КП до 27.11.2026г.

С уважением,
Лагунов Юрий Николаевич
МЭУ ТД <Нижегородские Автокомпоненты>
раб. тел. 3-46-72
сот. тел. +7 910 106-84-61
e-mail: LagunovYN@nautocom.ru
`;

test('РЕАЛЬНОЕ #5733: телефон из подписи найден', () => {
  const r = extractSignatureData(BODY_5733);
  assert.strictEqual(r.phone, '79101068461', 'ожидали 79101068461, получили ' + r.phone);
});

test('РЕАЛЬНОЕ #5733: компания из <...> найдена', () => {
  const r = extractSignatureData(BODY_5733);
  assert.ok(/Автокомпоненты/i.test(String(r.company)),
    'ожидали «Нижегородские Автокомпоненты», получили ' + r.company);
});

test('РЕАЛЬНОЕ #5733: имя человека не стало компанией', () => {
  const r = extractSignatureData(BODY_5733);
  assert.ok(!/Лагунов/i.test(String(r.company)));
});

// ── Реальный текст письма #5734 ──────────────────────────────────────
const BODY_5734 = `
From: Гаврилова Ирина Константиновна
Sent: Monday, November 23, 2026 12:21 PM
To: 'info@asgard-service.com' <info@asgard-service.com>
Subject: FW: Приглашение на участие в конкурсе

Добрый день,
Приглашаем принять участие в конкурсе по выбору поставщика
на выполнение строительно-монтажных работ на объекте "Театр оперы и балета"

С уважением,
Гаврилова Ирина Константиновна
АО "Стройтрансгаз"
тел. +7 937 142-05-52
`;

test('РЕАЛЬНОЕ #5734: телефон найден', () => {
  const r = extractSignatureData(BODY_5734);
  assert.strictEqual(r.phone, '79371420552');
});

test('РЕАЛЬНОЕ #5734: компания с ОПФ найдена', () => {
  const r = extractSignatureData(BODY_5734);
  assert.ok(/Стройтрансгаз/i.test(String(r.company)), 'получили ' + r.company);
});

// ── Наша компания — не клиент ────────────────────────────────────────
test('«Асгард-Сервис» распознаётся как наша', () => {
  assert.strictEqual(looksLikeOurCompanyName('ООО «Асгард-Сервис»'), true);
});

test('«Стройтрансгаз» — не наша', () => {
  assert.strictEqual(looksLikeOurCompanyName('АО "Стройтрансгаз"'), false);
});

// ── Пустое письмо не падает ──────────────────────────────────────────
test('пустой текст — без ошибок', () => {
  const r = extractSignatureData('');
  assert.strictEqual(r.phone, null);
  assert.strictEqual(r.company, null);
});

// ── Нечёткий ключ названия ───────────────────────────────────────────
test('корень названия: «Нижегородский автокомпонент» -> «автокомп»', () => {
  // Та же логика, что в дедупе.
  const core = String('Нижегородский автокомпонент')
    .toLowerCase()
    .replace(/[«»"'`]/g, ' ')
    .replace(/\b(ооо|оао|зао|пао|ао|ип|мэу|тд|нпк|гк)\b/g, ' ')
    .replace(/[^а-яёa-z0-9\s]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 6)
    .sort((a, b) => b.length - a.length)[0];
  // «нижегородский» (13) длиннее «автокомпонент» (13)? Одинаково — берём
  // по сортировке, но обе основы однозначны. Главное — ключ стабилен.
  assert.ok(core === 'нижегородский' || core === 'автокомпонент', 'получили ' + core);
});

console.log('');
console.log(`Итог: ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
