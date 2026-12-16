/**
 * Проверка КЛЮЧЕВЫХ строк интерфейса ASGARD OIL по словарю.
 *
 * Почему не эвристикой. Двойная кодировка необратима однозначно: строка
 * «Р‘Р°Рє» может одинаково законно означать и «Бак», и «Мак», а обычные
 * русские слова тоже иногда «раскладываются» во что-то осмысленное.
 * Любая эвристика по форме даёт либо пропуски, либо сотни ложных срабатываний.
 *
 * Поэтому здесь проверяется то, что реально видит игрок: ключевые подписи
 * должны присутствовать в файле ДОСЛОВНО. Если подпись побита, её в файле нет —
 * это точная и однозначная проверка, без гаданий.
 *
 *   node tools/oil_labels_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ECON = path.join(ROOT, 'public', 'game', 'oil-asgard', 'js', 'core', 'econ.js');
const LOCATIONS = path.join(ROOT, 'public', 'game', 'oil-asgard', 'js', 'core', 'locations.js');
const UI = path.join(ROOT, 'public', 'game', 'oil-asgard', 'js', 'ui.js');
const ROUTES = path.join(ROOT, 'src', 'routes', 'oil-game.js');
const MIGRATION = path.join(ROOT, 'migrations', 'V532__oil_game.sql');

let fail = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
};

function read(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

/** Все подписи, которые игрок обязан увидеть дословно. */
const TIER_NAMES = [
  'Деревянная вышка', 'Станина с редуктором', 'Двуглавая',
  'Факел и трубы', 'Золотые руны', 'Сияние Асгарда',
];
const MODULES = ['Мотор', 'Бур', 'Резервуар'];
const MODULE_DESCS = ['Пассив +18% за уровень', 'Тап +22% за уровень', 'Бак +35% за уровень'];
const LOCATION_NAMES = ['Двор ярла', 'Фьорд Локи', 'Сопки Одина', 'Топи Хель', 'Кузня Тора'];
const UI_LABELS = [
  'ИГРАТЬ: МОЁ ПОЛЕ', 'Карта', 'Рейтинг', 'Руны', 'Бусты',
  'Настройки', 'Правила', 'Скрыть из рейтинга',
  'СБРОСИТЬ ПРОГРЕСС', 'Внести в игру', 'Вывести из игры',
  'Как играть', 'Поле:', 'Резервуар ур.',
];
const PUSH_TEXT = ['Воин, твои хранилища полны', 'Нефть переливается через край'];
const MIGRATION_COMMENTS = ['ASGARD OIL', 'прогресс игрока', 'резервуар'];

const econ = read(ECON);
const locs = read(LOCATIONS);
const ui = read(UI);
const routes = read(ROUTES);
const push = read(path.join(ROOT, 'src', 'services', 'oil-push-cron.js'));
const migr = read(MIGRATION);

for (const name of TIER_NAMES) {
  check(`ступень: «${name}»`, econ.includes(name));
}
for (const name of MODULES) {
  check(`модуль: «${name}»`, econ.includes(`name: '${name}'`));
}
for (const desc of MODULE_DESCS) {
  check(`описание модуля: «${desc}»`, econ.includes(desc));
}
for (const name of LOCATION_NAMES) {
  check(`локация: «${name}»`, locs.includes(name));
}
for (const label of UI_LABELS) {
  check(`подпись UI: «${label}»`, ui.includes(label));
}
for (const text of PUSH_TEXT) {
  check(`пуш: «${text}»`, push.includes(text));
}
for (const text of MIGRATION_COMMENTS) {
  check(`миграция: «${text}»`, migr.includes(text));
}

// сообщения об ошибках, которые игрок видит тостом
const game = read(path.join(ROOT, 'public', 'game', 'oil-asgard', 'js', 'game.js'));
const ERRORS = [
  'Резервуар пуст', 'Нужно', 'Резервуар на максимуме', 'На этом поле',
];
for (const e of ERRORS) {
  check(`сообщение: «${e}»`, ui.includes(e) || routes.includes(e) || game.includes(e));
}

// ── обратная проверка: битая подпись НЕ должна проходить ───────────────────
function broken(text) {
  return new TextDecoder('windows-1251').decode(Buffer.from(text, 'utf8'));
}
const brokenTier = broken('Деревянная вышка');
check('побитая подпись не совпадает с искомой', !econ.includes(brokenTier) && brokenTier !== 'Деревянная вышка',
  `битая версия: ${brokenTier.slice(0, 16)}…`);

console.log(fail === 0 ? '\nLABELS OK' : `\nLABELS FAIL: ${fail}`);
process.exit(fail === 0 ? 0 : 1);
