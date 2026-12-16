/**
 * Извлечение CSS и разметки планшета из утверждённого рендера.
 *
 * Зачем скрипт, а не копипаст руками: рендер — источник истины, и любая
 * ручная правка стилей «по мотивам» немедленно ломает 1:1. Скрипт берёт
 * блоки дословно и пишет их в src/styles.
 *
 * Запуск: node tools/extract_tablet_css.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RENDER = process.env.RENDER_PATH
  || 'C:/Users/Nikita-ASGARD/Desktop/Планшет/финальный рендер.html';
const OUT = path.join(ROOT, 'native/tablet-master/src/styles');

if (!fs.existsSync(RENDER)) {
  console.error('Рендер не найден:', RENDER);
  process.exit(1);
}

const html = fs.readFileSync(RENDER, 'utf8');

function grabStyle(id) {
  const re = new RegExp(`<style id="${id}">([\\s\\S]*?)</style>`, 'i');
  const m = html.match(re);
  if (!m) {
    console.warn('  блок не найден:', id);
    return null;
  }
  return m[1];
}

function grabInline(name) {
  const re = new RegExp(`<style data-inline="${name}">([\\s\\S]*?)</style>`, 'i');
  const m = html.match(re);
  if (!m) {
    console.warn('  инлайн-блок не найден:', name);
    return null;
  }
  return m[1];
}

fs.mkdirSync(OUT, { recursive: true });

// Базовые токены дизайн-системы — их переносим как есть.
const base = {
  'tokens.css': grabInline('tokens.css'),
  'type.css': grabInline('type.css'),
  'app.css': grabInline('app.css'),
  'features.css': grabInline('features.css'),
};

let bytes = 0;
for (const [file, css] of Object.entries(base)) {
  if (!css) continue;
  fs.writeFileSync(path.join(OUT, file), css, 'utf8');
  bytes += css.length;
  console.log(`  ${file}: ${(css.length / 1024).toFixed(1)} КБ`);
}

// Пять планшетных надстроек: именно они делают kiosk-экран таким, каким его утвердили.
const tabletBlocks = [
  'asgard-tablet-v34',
  'asgard-tablet-v35-overrides',
  'asgard-tablet-v36-timesheet-selection',
  'asgard-druzina-readable-typography-v371',
  'asgard-offline-lock-countdown-v37',
];

const parts = [];
for (const id of tabletBlocks) {
  const css = grabStyle(id);
  if (css) {
    parts.push(`/* ── ${id} ───────────────────────────────────────── */\n${css}`);
    bytes += css.length;
    console.log(`  ${id}: ${(css.length / 1024).toFixed(1)} КБ`);
  }
}

fs.writeFileSync(
  path.join(OUT, 'tablet.css'),
  `/* Сгенерировано tools/extract_tablet_css.mjs. НЕ ПРАВИТЬ РУКАМИ.\n`
  + `   Источник: утверждённый рендер. Правка только через согласование и\n`
  + `   перегенерацию, иначе ломается соответствие 1:1.\n*/\n\n`
  + parts.join('\n\n'),
  'utf8',
);

// Единый вход для приложения.
fs.writeFileSync(
  path.join(OUT, 'index.css'),
  `/* Порядок важен: токены → типографика → база → фичи → планшетные надстройки. */
@import './tokens.css';
@import './type.css';
@import './app.css';
@import './features.css';
@import './tablet.css';
`,
  'utf8',
);

console.log(`\nвсего CSS: ${(bytes / 1024).toFixed(1)} КБ → ${path.relative(ROOT, OUT)}`);
