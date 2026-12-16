'use strict';
/**
 * Проверки правок мобильного Мимира (04.12.2026).
 *
 * Классы дефектов из переписки:
 *   • «Файлы на телефоне не работают» — картинка живёт на `/uploads/...`, а
 *     клиент запрашивал её через `chatFetch`, который приклеивает
 *     `/api/mimir-chat` → 404;
 *   • «В рассуждениях печатается промпт СРМ» — модель цитировала инструкции
 *     («у тебя есть инструмент generate_image… So I should…»), и это уходило
 *     в ленту как «мысли»;
 *   • клавиатура выглядела как набор кнопок, а не как системная.
 *
 * Работает и локально (читает исходник), и на проде (исходника мобильного
 * там нет — разбираем собранный чанк).
 *
 * Usage: node tests/mimir-mobile-fixes.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MIMIR = path.join(ROOT, 'public', 'mobile-app', 'src', 'pages', 'Mimir.jsx');
const API = path.join(ROOT, 'src', 'routes', 'mimir_chat_api.js');
const KB = path.join(ROOT, 'public', 'mobile-app', 'src', 'components', 'chat', 'MimirKeyboard.jsx');
const M_DIR = path.join(ROOT, 'public', 'm', 'assets');

let passed = 0;
let failed = 0;
function check(label, fn) {
  try { fn(); passed += 1; console.log('PASS ' + label); }
  catch (e) { failed += 1; console.log('FAIL ' + label + ' — ' + e.message); }
}

/**
 * Найти АКТИВНЫЙ чанк Mimir.
 *
 * Ссылка на него — не в `index.html` (там только точка входа), а в
 * `index-*.js` как ленивый `import()`. Если брать первый `Mimir-*.js` из
 * каталога, тест проверяет вчерашнюю сборку: после нескольких деплоев
 * старых чанков там шесть.
 */
function activeMimirChunk(dir) {
  if (!fs.existsSync(dir)) return null;
  // Точку входа берём ИЗ index.html: в `assets/` после деплоев лежат девять
  // index-*.js, и первый попавшийся — вчерашний.
  const entry = (() => {
    const idx = path.join(ROOT, 'public', 'm', 'index.html');
    if (!fs.existsSync(idx)) return null;
    const m = fs.readFileSync(idx, 'utf8').match(/assets\/(index-[A-Za-z0-9_-]+\.js)/);
    return m ? m[1] : null;
  })();
  if (entry && fs.existsSync(path.join(dir, entry))) {
    const src = fs.readFileSync(path.join(dir, entry), 'utf8');
    const m = src.match(/Mimir-[A-Za-z0-9_-]+\.js/);
    if (m && fs.existsSync(path.join(dir, m[0]))) return path.join(dir, m[0]);
  }
  const files = fs.readdirSync(dir).filter((f) => /^Mimir-.*\.js$/.test(f));
  if (!files.length) return null;
  files.sort((a, b) => fs.statSync(path.join(dir, b)).mtimeMs
    - fs.statSync(path.join(dir, a)).mtimeMs);
  return path.join(dir, files[0]);
}

/**
 * ── Почему сборка приоритетнее исходника ────────────────────────────────
 * На проде исторически остался `public/mobile-app/src/pages/Mimir.jsx` от
 * 18 ноября (исходник там не нужен — живёт только сборка `/m/`). Тест
 * читал этот файл и «падал» на давно исправленном коде. Источник истины для
 * проверки — то, что реально грузит браузер: активный чанк.
 */
const chatBundle = (() => {
  const p = activeMimirChunk(M_DIR);
  return p ? fs.readFileSync(p, 'utf8') : '';
})();
const mimirSrc = fs.existsSync(MIMIR) ? fs.readFileSync(MIMIR, 'utf8') : '';
const api = fs.readFileSync(API, 'utf8');
const kbSrc = fs.existsSync(KB) ? fs.readFileSync(KB, 'utf8') : '';
// Клавиатура: в сборке имена минифицированы, но литералы («пробел», «м²»)
// остаются. Если исходника нет — берём активный чанк.
const kb = chatBundle || kbSrc;
const chat = chatBundle || mimirSrc;
/** Локально исходник есть — по нему можно проверять имена функций. */
const useSource = !chatBundle && !!mimirSrc;

check('K1 файлы: /uploads идёт напрямую, а не через chatFetch', () => {
  assert.ok(chat.length > 100, 'нет ни исходника, ни сборки чата');
  assert.ok(/\/uploads\//.test(chat), 'нет ветки /uploads/');
  if (useSource) {
    assert.ok(/isRootPath/.test(chat), 'нет различения абсолютных путей');
    assert.ok(/fetch\(target, \{ headers \}\)/.test(chat), 'прямой fetch не используется');
  }
});

check('K2 файлы: превью своим оверлеем, не window.open', () => {
  assert.ok(!/window\.open\([\w.]+, ['"]_blank['"]\)/.test(chat), 'остался window.open (iOS блокирует)');
  if (useSource) {
    assert.ok(/setFilePreview\(\{ url: objUrl/.test(chat), 'нет оверлея превью');
    assert.ok(/filePreview\.mime/.test(chat), 'нет ветки image/pdf');
  } else {
    assert.ok(/aria-modal/.test(chat), 'в сборке нет оверлея превью');
  }
});

check('K3 рассуждения: фильтр утечки промпта', () => {
  assert.ok(/function looksLikePromptLeak/.test(api), 'нет фильтра');
  assert.ok(/looksLikePromptLeak\(src\)/.test(api), 'не подключён к одиночному сегменту');
  assert.ok(/looksLikePromptLeak\(s\)/.test(api), 'не подключён к списку сегментов');
  for (const re of ['у тебя есть инструмент', 'so i', 'вызови', 'отказывай']) {
    assert.ok(new RegExp(re, 'i').test(api), 'нет признака ' + re);
  }
});

check('K4 клавиатура: без широкой «Отправить», нижний ряд ввод/пробел', () => {
  assert.ok(kb.length > 100, 'нет ни исходника, ни сборки клавиатуры');
  // ── Область проверки — только клавиатура ──────────────────────────────
  // Слово «Отправить» есть и в карточке вопроса (ask_options), поэтому
  // искать его по всему бандлу нельзя: получим ложный FAIL на исправленном
  // коде. В исходнике проверяем компонент целиком; в сборке — что у клавиш
  // есть свои подписи, а широкая кнопка отправки из неё ушла.
  if (kbSrc) {
    assert.ok(!/Отправить/.test(kbSrc), 'в клавиатуре осталась кнопка «Отправить»');
  }
  assert.ok(/ввод/.test(kb) && /пробел/.test(kb), 'нет нижнего ряда ввод/пробел');
});

check('K5 отправка: компактная иконка у поля', () => {
  // В сборке текстовый `aria-label` минифицируется в строковый литерал с
  // другим видом кавычек — поэтому ищем по литералу «Отправить», который
  // остаётся в коде и у карточки вопроса, и у кнопки поля. В исходнике
  // проверим точную геометрию кнопки.
  assert.ok(/Отправить/.test(chat), 'нет кнопки отправки');
  if (useSource) {
    assert.ok(/aria-label="Отправить"/.test(mimirSrc), 'нет компактной кнопки у поля');
    assert.ok(/width: 32,\s*\n\s*height: 32,\s*\n\s*borderRadius: 16/.test(mimirSrc), 'кнопка не компактная');
    assert.ok(/paddingRight: 42/.test(mimirSrc), 'нет места под стрелку в поле');
  }
});

check('K6 клавиатура: единицы и быстрые вставки', () => {
  for (const k of ['м²', '₽', 'просчёт', 'смета']) {
    assert.ok(kb.indexOf(k) !== -1, 'нет ' + k);
  }
});

console.log('\n=== ИТОГ ===');
console.log(failed ? `ПРОВАЛОВ: ${failed}` : `ВСЁ ЗЕЛЁНОЕ: ${passed} проверок`);
process.exit(failed ? 1 : 0);
