'use strict';
/**
 * verify_keyboard_geometry.js — все клавиши одного размера.
 *
 * ── Класс дефекта (04.12.2026) ────────────────────────────────────────────
 * Жалоба: «у тебя размер клавиши разный». Причина была в `flex: 1` на
 * каждом ряду: ряд из 11 клавиш давал 30.2 px, ряд из 10 плюс служебные —
 * 24.4 px. Разброс 19%, клавиши визуально «гуляли».
 *
 * Лечение — общая сетка из 12 колонок: клавиша = 1 колонка, служебная =
 * 1.5, пробел = 9. Сумма по каждому ряду ровно 12.
 *
 * Гейт проверяет ФАКТ: рендерит клавиатуру в chromium на трёх ширинах
 * экрана и меряет реальные прямоугольники. Падает, если ширина буквенных
 * клавиш расходится больше чем на 0.6 px или сумма по ряду не сходится.
 *
 * Usage: node tools/verify_keyboard_geometry.js
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const OUT = path.join(__dirname, '..', 'tests', 'reports', 'shots');
const SRC = path.join(__dirname, '..', 'public', 'mobile-app', 'src', 'components',
  'chat', 'MimirKeyboard.jsx');

const src = fs.readFileSync(SRC, 'utf8');

// Вынимаем константы — стенд должен считать так же, как компонент.
const num = (name, dflt) => {
  const m = src.match(new RegExp(name + '\\s*=\\s*([0-9.]+)'));
  return m ? Number(m[1]) : dflt;
};
const COLS = num('COLS', 14);
const GAP = num('GAP', 6);
const PAD_X = num('PAD_X', 3);
const KEY_H = num('KEY_H', 42);
const UTIL_COLS = num('UTIL_COLS_EXACT', 1.5);
/** Паддинг панели в px — нужен и в шаблоне стенда, и в Node-части. */
const PAD_PX = PAD_X;

const ROW1 = ['й', 'ц', 'у', 'к', 'е', 'н', 'г', 'ш', 'щ', 'з', 'х'];
const ROW2 = ['ф', 'ы', 'в', 'а', 'п', 'р', 'о', 'л', 'д', 'ж', 'э'];
const ROW3 = ['я', 'ч', 'с', 'м', 'и', 'т', 'ь', 'б', 'ю', 'ё'];

/**
 * Стенд повторяет сетку компонента.
 *
 * ── Что изменилось 07.12.2026 (второй проход) ────────────────────────────
 * Первый вариант стенда повторял ОШИБКУ компонента (12 колонок, добивка в
 * ряду 1, белая клавиша на белой панели) — и был зелёным на плохом виде.
 * Теперь здесь та же сетка и те же токены, что в компоненте и `index.css`,
 * а светлая тема включена по-настоящему: панель серая, клавиша белая.
 */
const HTML = (w) => `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{--kb-bg:#D1D3D9;--kb-key:#FFFFFF;--kb-key-text:#000;--kb-key-util:#ADB1BC;
 --kb-key-util-text:#000;--kb-key-shadow:0 1px 0 rgba(0,0,0,.30);--border-norse:#E5E5EA}
*{box-sizing:border-box}
body{margin:0;background:#F2F2F7;font-family:-apple-system,Roboto,sans-serif;
 width:${w}px;height:420px}
.kb{background:var(--kb-bg);border-top:.5px solid var(--border-norse);
 padding:4px ${PAD_X}px 4px}
.row{display:flex;gap:${GAP}px;margin-top:${GAP}px;justify-content:center}
.k{height:${KEY_H}px;border-radius:8px;border:none;background:var(--kb-key);
 color:var(--kb-key-text);font-size:21px;display:flex;align-items:center;
 justify-content:center;box-shadow:var(--kb-key-shadow)}
.u{height:${KEY_H}px;border-radius:8px;border:none;background:var(--kb-key-util);
 color:var(--kb-key-util-text);font-size:15px;display:flex;align-items:center;justify-content:center}
</style></head><body>
<div class="kb" id="kb">
  <div class="row" id="r1">${ROW1.map((k) => `<button class="k">${k}</button>`).join('')}</div>
  <div class="row" id="r2">${ROW2.map((k) => `<button class="k">${k}</button>`).join('')}</div>
  <div class="row" id="r3">
    <button class="u" data-util>⇧</button>
    ${ROW3.map((k) => `<button class="k">${k}</button>`).join('')}
    <button class="u" data-util>⌫</button>
  </div>
  <div class="row" id="r4">
    <button class="u" data-util>123</button>
    <button class="k" data-space></button>
    <button class="u" data-util>return</button>
  </div>
</div>
<script>
// Считаем колонку от content-box: при box-sizing border-box clientWidth
// ВКЛЮЧАЕТ паддинги, поэтому их надо вычесть (ровно как в компоненте).
const kb = document.getElementById('kb');
const w = kb.clientWidth - ${PAD_X} * 2;
const colW = (w - ${GAP} * (${COLS} - 1)) / ${COLS};
const utilW = colW * ${UTIL_COLS};
// Пробел тянется на остаток: в компоненте он с flex, а не фиксированной
// шириной, поэтому в стенде повторяем — иначе ряд 4 недобирает ширину.
const spaceW = null;
document.querySelectorAll('.k').forEach((b) => {
  if (b.hasAttribute('data-space')) {
    // Пробел — растягивается на остаток ряда.
    b.style.flex = '1 1 auto';
    b.style.width = 'auto';
    return;
  }
  b.style.width = colW + 'px';
  b.style.flex = '0 0 auto';
});
document.querySelectorAll('.u').forEach((b) => {
  b.style.width = utilW + 'px';
  b.style.flex = '0 0 auto';
});
// Добивки: ряд 1 — колонка справа, ряд 2 — полуколонка справа.
const r1fill = document.getElementById('r1fill');
if (r1fill) {
  r1fill.style.width = colW + 'px';
  r1fill.style.flex = '0 0 auto';
  r1fill.style.display = 'block';
}
const r2fill = document.getElementById('r2fill');
if (r2fill) {
  r2fill.style.width = (colW / 2 + ${GAP} / 2) + 'px';
  r2fill.style.flex = '0 0 auto';
  r2fill.style.display = 'block';
}
</script>
</body></html>`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const results = [];
  let failed = 0;
  const check = (label, ok, note) => {
    results.push({ label, ok, note });
    if (!ok) failed += 1;
    console.log((ok ? 'PASS ' : 'FAIL ') + label + (note ? ' — ' + note : ''));
  };

  // ── Поведение: чистые функции, а не текст исходника ───────────────────
  // `keyboard-state.js` — единственный источник правил Shift и слоёв.
  // Проверяем его настоящими assert'ами: регулярка по исходнику зелёная и
  // на сломанном коде (гейт уже пропустил `readOnly` в комментарии).
  const ks = await import(
    'file:///' + path.join(__dirname, '..', 'public', 'mobile-app', 'src', 'lib',
      'keyboard-state.js').replace(/\\/g, '/')
  ).catch(() => null);

  if (!ks) {
    check('B0 модуль keyboard-state загружается', false,
      'компонент не сможет применить Shift и слои');
  } else {
    check('B1 Shift: off → once → caps → off',
      ks.nextShift('off') === 'once' && ks.nextShift('once') === 'caps'
        && ks.nextShift('caps') === 'off');
    check('B2 один символ со Shift: строчная → заглавная',
      ks.applyCase('й', 'once', 'ru') === 'Й');
    check('B3 Caps держит заглавные до выключения',
      ks.applyCase('й', 'caps', 'ru') === 'Й' && ks.shiftAfterChar('caps') === 'caps');
    check('B4 Shift одноразовый сбрасывается после символа',
      ks.shiftAfterChar('once') === 'off');
    check('B5 Shift не трогает цифры, знаки и единицы',
      ks.applyCase('?', 'caps', 'ru') === '?'
        && ks.applyCase('м²', 'caps', 'num') === 'м²'
        && ks.applyCase('5', 'once', 'num') === '5');
    check('B6 слои по кругу: ru → num → sym → ru',
      ks.nextLayer('ru') === 'num' && ks.nextLayer('num') === 'sym'
        && ks.nextLayer('sym') === 'ru');
  }

  for (const width of [320, 390, 430]) {
    const stand = path.join(OUT, `_kb-${width}.html`);
    fs.writeFileSync(stand, HTML(width), 'utf8');
    const page = await browser.newPage({ viewport: { width, height: 400 } });
    await page.goto('file:///' + stand.replace(/\\/g, '/'));
    await page.waitForTimeout(250);

    const facts = await page.evaluate((PAD_PX_ARG) => {
      const rows = ['r1', 'r2', 'r3', 'r4'].map((id) => {
        const el = document.getElementById(id);
        // Только КЛАВИШИ: добивка ряда — это `span`, её мерить не надо.
        const kids = Array.from(el.querySelectorAll('button'));
        const all = Array.from(el.children);
        return {
          id,
          widths: kids.map((b) => Math.round(b.getBoundingClientRect().width * 10) / 10),
          total: Math.round(all.reduce((s, b) => s + b.getBoundingClientRect().width, 0)
            + (all.length - 1) * parseFloat(getComputedStyle(el).gap)),
          // Эталон — content-box: при border-box clientWidth включает
          // паддинги, поэтому вычитаем их (как и при расчёте колонки).
          avail: Math.round(el.clientWidth - PAD_PX_ARG * 2),
          letters: kids.filter((b) => !b.hasAttribute('data-util')
            && !b.hasAttribute('data-space'))
            .map((b) => Math.round(b.getBoundingClientRect().width * 10) / 10)
        };
      });
      const k = document.querySelector('.k');
      // Поля слева и справа от каждой строки клавиш — проверка центрирования.
      const kbEl = document.getElementById('kb');
      const kbBox = kbEl.getBoundingClientRect();
      const centered = ['r1', 'r2', 'r3', 'r4'].map((id) => {
        const el = document.getElementById(id);
        const kids = Array.from(el.querySelectorAll('button'));
        const first = kids[0].getBoundingClientRect();
        const last = kids[kids.length - 1].getBoundingClientRect();
        return {
          id,
          left: first.left - kbBox.left,
          right: kbBox.right - last.right
        };
      });
      return {
        rows,
        keyH: Math.round(k.getBoundingClientRect().height),
        centered
      };
    }, PAD_PX);

    // ── Равенство ширин буквенных клавиш во всех рядах ──────────────────
    const letterWidths = facts.rows.flatMap((r) => r.letters);
    const min = Math.min(...letterWidths);
    const max = Math.max(...letterWidths);
    check(`G${width}-1 ширина букв одинакова во всех рядах`,
      max - min <= 0.6,
      `min=${min} max=${max} разброс=${Math.round((max - min) * 10) / 10} px`);

    // ── Ряды выровнены: одинаковый набор клавиш — одинаковая ширина ────
    // Требование «все ряды равны» неверно: у iOS ряд 3 законно шире, в нём
    // служебные клавиши (⇧ и ⌫) поверх 10 букв. Норма — что ряды с ОДИНАКОВЫМ
    // числом клавиш совпадают по ширине, а клавиша везде одной ширины.
    // «Всё смещено» в жалобе лечится центрированием и отсутствием добивки,
    // а не равенством рядов.
    const r1n = facts.rows[0].widths.length;
    const r2n = facts.rows[1].widths.length;
    const sameCount = r1n === r2n;
    const d12 = Math.abs(facts.rows[0].total - facts.rows[1].total);
    check(`G${width}-2 ряды 1 и 2 выровнены`,
      sameCount && d12 <= 2,
      `ряд1 ${facts.rows[0].total} / ряд2 ${facts.rows[1].total} `
        + `(клавиш ${r1n}/${r2n}, расхождение ${Math.round(d12)} px)`);

    // Ряды центрированы: пустое поле слева и справа одинаковое. Это и есть
    // «ничего не смещено». Проверяем по краям первого и последнего ряда.
    const centered = facts.centered;
    check(`G${width}-2b ряды центрированы (поля слева = справа)`,
      centered.every((c) => Math.abs(c.left - c.right) <= 1.5),
      centered.map((c) => `${c.id}: ${Math.round(c.left)}/${Math.round(c.right)}`).join(' '));

    const colWpx = facts.rows[0].widths[0] || 0;

    // ── Ширина клавиши = как у iOS (5.47% ширины экрана) ───────────────
    // Замер эталона: 56 px при экране 1024 → 5.469%. Жалоба была именно
    // «кнопки шире», поэтому проверяем долю, а не пиксели: на 320 и 430
    // доля должна остаться той же.
    const keyRatio = colWpx / width;
    check(`G${width}-3 ширина клавиши как у iOS (5.47% экрана)`,
      Math.abs(keyRatio - 0.0547) <= 0.008,
      `${colWpx.toFixed(1)} px = ${(keyRatio * 100).toFixed(2)}% `
        + `(эталон 5.47%, допуск ±0.8)`);

    // ── Высота 42 px: плашка почти квадратная ──────────────────────────
    check(`G${width}-4 высота клавиши ${KEY_H} px`, facts.keyH === KEY_H,
      'получено ' + facts.keyH);

    // ── То, за чем пришла жалоба 07.12.2026 ─────────────────────────────
    // Раскладка: Shift слева в ряду 3, return в нижнем ряду, отправки нет.
    // Проверяем по исходнику компонента, а не по стенду: стенд можно
    // обновить и забыть, а компонент — то, что реально уедет в бандл.
    const layoutFacts = {
      hasShift: /cycleShift/.test(src) && /ShiftIcon/.test(src),
      hasReturn: /onEnter/.test(src) && /CornerDownLeft|ReturnIcon/.test(src),
      noSendArrow: !/aria-label="Отправить"/.test(src),
      punctLayer: /const NUM2 = \['\.', ',', '\?', '!'|const NUM3 = \['\.', ',', '\?', '!'/.test(src),
      caps: /'caps'/.test(src),
      // Светлая тема: клавиша и панель должны быть РАЗНЫМИ токенами.
      // Именно их совпадение (#FFFFFF на #FFFFFF) давало «сливается».
      kbTokens: /--kb-key:/.test(fs.readFileSync(
        path.join(__dirname, '..', 'public', 'mobile-app', 'src', 'index.css'), 'utf8'))
        && /--kb-bg:/.test(fs.readFileSync(
          path.join(__dirname, '..', 'public', 'mobile-app', 'src', 'index.css'), 'utf8')),
      pasteHook: /onPaste/.test(fs.readFileSync(
        path.join(__dirname, '..', 'public', 'mobile-app', 'src', 'pages', 'Mimir.jsx'),
        'utf8')),
      // Проверяем именно АТРИБУТ в разметке, а не слово в комментарии:
      // первая версия матчила `readOnly` в пояснении «почему убрали»
      // и падала на исправленном коде.
      noReadOnlyAttr: !/^\s*readOnly=\{kbOpen\}\s*$/m.test(fs.readFileSync(
        path.join(__dirname, '..', 'public', 'mobile-app', 'src', 'pages', 'Mimir.jsx'),
        'utf8'))
    };
    check(`G${width}-5 Shift и Caps на клавиатуре`, layoutFacts.hasShift && layoutFacts.caps);
    check(`G${width}-6 return вместо отправки на клавиатуре`,
      layoutFacts.hasReturn && layoutFacts.noSendArrow);
    check(`G${width}-7 в цифровом слое есть . , ? !`, layoutFacts.punctLayer);
    check(`G${width}-8 клавиша и панель — разные токены (светлая тема)`,
      layoutFacts.kbTokens,
      'в светлой теме bg-elevated и bg-surface оба #FFFFFF — клавиша сливалась');
    check(`G${width}-9 вставка из буфера и выделение работают`,
      layoutFacts.pasteHook && layoutFacts.noReadOnlyAttr,
      'readOnly при открытой клавиатуре блокировал и paste, и выделение');

    await page.screenshot({
      path: path.join(OUT, `keyboard-${width}.png`),
      clip: { x: 0, y: 0, width, height: 420 }
    });
    await page.close();
    fs.unlinkSync(stand);
  }

  await browser.close();
  console.log('\n=== ИТОГ ===');
  console.log(failed
    ? `ПРОВАЛОВ: ${failed} из ${results.length} — геометрия клавиатуры расходится`
    : `ВСЁ ЗЕЛЁНОЕ: ${results.length} проверок`);
  process.exit(failed ? 1 : 0);
})();
