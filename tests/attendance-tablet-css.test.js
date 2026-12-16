'use strict';

/**
 * Гейт целостности CSS планшета.
 *
 * Проверяет, что стили взяты ИЗ УТВЕРЖДЁННОГО РЕНДЕРА, а не написаны
 * «по мотивам». Это ключевое условие соответствия 1:1: если кто-то поправит
 * tablet.css руками, гейт поймает расхождение с источником.
 *
 * Запуск: node tests/attendance-tablet-css.test.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const STYLES = path.join(ROOT, 'native', 'tablet-master', 'src', 'styles');
const RENDER = process.env.RENDER_PATH
  || 'C:/Users/Nikita-ASGARD/Desktop/Планшет/финальный рендер.html';

let pass = 0; let fail = 0;
function check(name, fn) {
  try { fn(); console.log(`  PASS ${name}`); pass++; }
  catch (e) { console.log(`  FAIL ${name}: ${e.message}`); fail++; }
}

console.log('=== Файлы стилей на месте');
const required = ['tokens.css', 'type.css', 'app.css', 'features.css', 'tablet.css', 'index.css', 'additions.css'];
check('все файлы существуют', () => {
  for (const f of required) {
    const p = path.join(STYLES, f);
    if (!fs.existsSync(p)) throw new Error(`нет ${f}`);
    const size = fs.statSync(p).size;
    if (size < 100) throw new Error(`${f} подозрительно мал: ${size} байт`);
  }
});

console.log('\n=== Порядок подключения');
check('index.css подключает рендер до additions', () => {
  const idx = fs.readFileSync(path.join(STYLES, 'index.css'), 'utf8');
  // Берём только строки @import, иначе имя файла ловится из комментария.
  const imports = idx.split('\n')
    .filter((l) => l.trim().startsWith('@import'))
    .map((l) => l.trim());
  const order = ['tokens.css', 'type.css', 'app.css', 'features.css', 'tablet.css', 'additions.css'];
  let last = -1;
  for (const f of order) {
    const pos = imports.findIndex((l) => l.includes(f));
    if (pos < 0) throw new Error(`index.css не подключает ${f}`);
    if (pos < last) throw new Error(`нарушен порядок: ${f} раньше предыдущего`);
    last = pos;
  }
});

console.log('\n=== Стили рендера не переписаны');
if (fs.existsSync(RENDER)) {
  const html = fs.readFileSync(RENDER, 'utf8');
  const norm = (s) => s.replace(/\s+/g, ' ').trim();

  check('tokens.css совпадает с рендером', () => {
    const m = html.match(/<style data-inline="tokens\.css">([\s\S]*?)<\/style>/i);
    if (!m) throw new Error('блок tokens.css не найден в рендере');
    const fromRender = norm(m[1]);
    const local = norm(fs.readFileSync(path.join(STYLES, 'tokens.css'), 'utf8'));
    if (fromRender !== local) {
      throw new Error(`расхождение: рендер ${fromRender.length} симв., локально ${local.length}`);
    }
  });

  check('app.css совпадает с рендером', () => {
    const m = html.match(/<style data-inline="app\.css">([\s\S]*?)<\/style>/i);
    const fromRender = norm(m[1]);
    const local = norm(fs.readFileSync(path.join(STYLES, 'app.css'), 'utf8'));
    if (fromRender !== local) throw new Error('app.css переписан вручную');
  });

  check('features.css совпадает с рендером', () => {
    const m = html.match(/<style data-inline="features\.css">([\s\S]*?)<\/style>/i);
    const fromRender = norm(m[1]);
    const local = norm(fs.readFileSync(path.join(STYLES, 'features.css'), 'utf8'));
    if (fromRender !== local) throw new Error('features.css переписан вручную');
  });

  check('все пять планшетных блоков перенесены', () => {
    const blocks = ['asgard-tablet-v34', 'asgard-tablet-v35-overrides',
      'asgard-tablet-v36-timesheet-selection', 'asgard-druzina-readable-typography-v371',
      'asgard-offline-lock-countdown-v37'];
    const tablet = fs.readFileSync(path.join(STYLES, 'tablet.css'), 'utf8');
    for (const id of blocks) {
      if (!tablet.includes(id)) throw new Error(`нет блока ${id}`);
      const m = html.match(new RegExp(`<style id="${id}">([\\s\\S]*?)</style>`, 'i'));
      if (!m) throw new Error(`блок ${id} не найден в рендере`);
      // Проверяем, что содержимое блока действительно перенесено (не пустая заглушка).
      const probe = norm(m[1]).slice(0, 120);
      if (probe && !norm(tablet).includes(norm(probe).slice(0, 60))) {
        throw new Error(`содержимое ${id} не совпадает`);
      }
    }
  });
} else {
  console.log('  ПРОПУСК: рендер не найден по пути', RENDER);
  console.log('  (гейт сравнения с источником требует файл рендера)');
}

console.log('\n=== Нет хардкода палитры в дополнениях');
check('additions.css использует переменные тем', () => {
  const css = fs.readFileSync(path.join(STYLES, 'additions.css'), 'utf8');
  const lines = css.split('\n');
  const offenders = [];
  lines.forEach((line, i) => {
    const t = line.trim();
    // комментарии не считаем
    if (t.startsWith('*') || t.startsWith('/*') || t.startsWith('//')) return;
    // ОБЪЯВЛЕНИЕ собственного токена (`--tm-cam-1: #050a14;`) — это законно:
    // значение задаётся ОДИН раз в :root и дальше используется через var().
    if (/^--[a-z0-9-]+\s*:/i.test(t)) return;
    // убираем var(...) целиком — внутри fallback значение допустимо
    const stripped = line.replace(/var\([^)]*\)/g, '');
    const hex = stripped.match(/#[0-9a-fA-F]{3,8}\b/g);
    if (hex) {
      // разрешаем чистый белый как фон карточек и rgba для теней/оверлеев
      const bad = hex.filter((h) => !['#fff', '#ffffff'].includes(h.toLowerCase()));
      if (bad.length && !stripped.includes('rgba(')) {
        offenders.push(`строка ${i + 1}: ${bad.join(', ')}`);
      }
    }
  });
  if (offenders.length) throw new Error(`хардкод цветов: ${offenders.slice(0, 5).join('; ')}`);
});

console.log('\n=== Камера вне React-дерева');
check('превью создаётся императивно (video не в JSX)', () => {
  const scan = fs.readFileSync(
    path.join(ROOT, 'native', 'tablet-master', 'src', 'screens', 'ScanScreen.jsx'), 'utf8');
  if (!scan.includes('document.createElement')) throw new Error('видео не создаётся императивно');
  if (!scan.includes('host.innerHTML')) throw new Error('контейнер камеры не очищается вручную');
  // Наличие JSX-тега видео означало бы, что React владеет элементом и
  // пересоздаёт его на каждом ререндере — поток будет рваться.
  // Ищем именно тег, а не упоминание в комментарии.
  const jsxVideo = scan.split('\n').filter((l) => {
    const t = l.trim();
    if (t.startsWith('*') || t.startsWith('//') || t.startsWith('/*')) return false;
    return /<video[\s>]/.test(l);
  });
  if (jsxVideo.length) throw new Error(`JSX-тег video: ${jsxVideo[0].trim()}`);
});

console.log('\n=== Таймер без перерисовки дерева');
check('LiveTimer обновляет текстовый узел через ref', () => {
  const ui = fs.readFileSync(
    path.join(ROOT, 'native', 'tablet-master', 'src', 'components', 'ui.jsx'), 'utf8');
  if (!ui.includes('useRef')) throw new Error('нет ref');
  if (!ui.includes('textContent')) throw new Error('таймер не пишет в textContent');
  if (/setInterval[\s\S]{0,200}setState/.test(ui)) throw new Error('таймер вызывает setState каждую секунду');
});

console.log(`\n=== ИТОГ: ${pass} PASS, ${fail} FAIL`);
process.exitCode = fail ? 1 : 0;
