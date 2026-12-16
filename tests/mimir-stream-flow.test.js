'use strict';
/**
 * Стрим Мимира: лента реплик (этап 30, 01.12.2026).
 *
 * ── Что проверяем ─────────────────────────────────────────────────────────
 * Заказчик показал, как это должно выглядеть: не пузырь мыслей с вложенными
 * шагами, а обычная лента чата — фраза-реплика, строка действия, снова
 * фраза. Всё по-русски: не `Edited` и `ran 1 command`, а «Поправил» и
 * «выполнил 1 команду».
 *
 * Тестируем словарь названий и разбиение мыслей на реплики — то, что можно
 * проверить без браузера и без модели.
 *
 * Запуск: node tests/mimir-stream-flow.test.js
 */
const assert = require('assert');
// Реестр инструментов требует конфиг БД, хотя база тесту не нужна.
if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'test-not-used';
if (!process.env.DB_USER) process.env.DB_USER = 'asgard';
const names = require('../public/assets/js/mimir_stream_names.js');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

// ── Названия на русском ─────────────────────────────────────────────────
check('инструменты названы по-русски, без технических имён', () => {
  const probes = ['make_report_any', 'make_excel', 'search_products', 'read_file',
    'get_dv', 'patch_position', 'send_letter', 'generate_image'];
  for (const t of probes) {
    const a = names.actionOf(t);
    assert.ok(!/[a-z_]{4,}/i.test(a), t + ' → содержит латиницу: ' + a);
    assert.ok(/[а-яё]/i.test(a), t + ' → нет русских букв: ' + a);
  }
});

check('неизвестный инструмент не показывает латиницу в ленте', () => {
  const a = names.actionOf('zzz_unknown_tool');
  assert.ok(!/zzz|unknown/i.test(a), 'в ленте проступило техническое имя: ' + a);
});

check('действие в настоящем времени (процесс)', () => {
  // Настоящее время в русском: «Собираю», «Читаю», «Ищу», «Смотрю» —
  // окончания разные, поэтому проверяем не шаблон ю/у, а отсутствие
  // прошедшего времени (это уже проверяется отдельным тестом).
  for (const t of ['make_report_any', 'read_file', 'search_products']) {
    const a = names.actionOf(t);
    assert.ok(!/л\b|ла\b|ли\b/.test(a.split(/\s+/)[0]), t + ' → похоже на прошедшее: ' + a);
  }
});

check('завершённое действие — в прошедшем времени', () => {
  const probes = [
    ['make_report_any', 'Собрал'],
    ['read_file', 'Прочитал'],
    ['get_dv', 'Посмотрел'],
    ['send_letter', 'Отправил'],
    ['patch_position', 'Поправил'],
    ['generate_image', 'Нарисовал']
  ];
  for (const [t, start] of probes) {
    const d = names.doneLine(t, {});
    assert.ok(d.startsWith(start), t + ' → ожидалось «' + start + '…», получено «' + d + '»');
  }
});

check('в строке действия есть объект, а не только глагол', () => {
  for (const t of ['make_report_any', 'read_file', 'get_stock', 'get_employee']) {
    const a = names.actionOf(t);
    assert.ok(a.split(/\s+/).length >= 2, t + ' → слишком коротко: ' + a);
  }
});

// ── Дополнения в строке ─────────────────────────────────────────────────
check('страницы файла показываются', () => {
  const l = names.doneLine('read_file', { pages: 3 });
  assert.ok(/3\s*стр/.test(l), 'нет числа страниц: ' + l);
});

check('объём данных показывается в тысячах символов', () => {
  const l = names.doneLine('get_dv', { chars: 12000 });
  assert.ok(/12\s*тыс/.test(l), 'нет объёма: ' + l);
});

check('маленький объём — в символах, а не «0 тыс.»', () => {
  const l = names.doneLine('get_dv', { chars: 400 });
  assert.ok(/400\s*симв/.test(l), 'неверная единица: ' + l);
});

check('без данных строка не обрастает мусором', () => {
  const l = names.doneLine('get_registry', {});
  assert.ok(!/undefined|null|NaN|тыс/.test(l), 'в строке мусор: ' + l);
});

// ── Все инструменты покрыты ─────────────────────────────────────────────
check('все инструменты Мимира имеют русское название', () => {
  // Список берём из реестра, чтобы новый инструмент не остался «Работаю».
  const tools = require('../src/services/mimir-agent-tools');
  const unknown = tools.TOOL_NAMES.filter((t) => names.actionOf(t) === 'Работаю');
  assert.strictEqual(unknown.length, 0,
    'без русского названия: ' + unknown.join(', '));
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
