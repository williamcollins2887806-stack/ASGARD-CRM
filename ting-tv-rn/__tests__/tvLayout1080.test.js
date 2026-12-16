'use strict';

/**
 * D-425: вёрстка зала обязана влезать в экран телевизора.
 *
 * Требование Кости: «нужно ещё немного уменьшить масштаб, от самой верхней
 * точки интерфейса до самой нижней приходится немного скроллить. Весь
 * интерфейс не помещается в разрешение телевизора».
 *
 * Проверяем арифметику расчёта плитки на реальных разрешениях ТВ и всех
 * раскладках из gridFor. Главное условие: сумма высот рядов плюс отступы
 * сцены не превышает высоту экрана.
 */
const assert = require('assert');

/* Значения должны совпадать с Hall.js. Меняешь там — меняй здесь. */
const STAGE_PAD_TOP = 74;
const STAGE_PAD_BOTTOM = 112;
const STAGE_PAD_SIDE = 14;
const TILE_MARGIN = 6;

/** Точная копия расчёта из Hall.js::tileSize. */
function computeTile(box, rows, cols) {
  if (!box.width || !box.height || !rows) return null;
  const maxCols = Math.max(1, ...cols);
  const innerW = box.width - STAGE_PAD_SIDE * 2;
  const innerH = box.height - STAGE_PAD_TOP - STAGE_PAD_BOTTOM;
  if (innerW <= 0 || innerH <= 0) return null;
  const m2 = TILE_MARGIN * 2;
  const wByWidth = innerW / maxCols - m2;
  const hByHeight = innerH / rows - m2;
  if (wByWidth <= 0 || hByHeight <= 0) return null;
  const widthByHeight = hByHeight * (16 / 9);
  const width = Math.max(48, Math.min(wByWidth, widthByHeight));
  return { width, height: (width * 9) / 16 };
}

/* Раскладки из gridFor: wait/spot 1x1, dual 2x1, spot-rail 2, g3 3x3,
   g4 4x3, g5 5x3. Берём состав, который реально встречается. */
const LAYOUTS = [
  { name: '1 участник', rows: 1, cols: [1] },
  { name: '2 участника', rows: 1, cols: [2] },
  { name: '3 участника (лента)', rows: 1, cols: [3] },
  { name: '4 участника', rows: 2, cols: [2, 2] },
  { name: '6 участников', rows: 2, cols: [3, 3] },
  { name: '9 участников', rows: 3, cols: [3, 3, 3] },
  { name: '12 участников', rows: 3, cols: [4, 4, 4] },
  { name: '15 участников', rows: 3, cols: [5, 5, 5] },
];

/* Реальные экраны. Android TV при плотности 2.0 отдаёт dp вдвое меньше px. */
const SCREENS = [
  { name: '1080p (плотность 2.0)', width: 960, height: 540 },
  { name: '1080p (плотность 1.0)', width: 1920, height: 1080 },
  { name: '720p (плотность 1.0)', width: 1280, height: 720 },
  { name: '720p (плотность 2.0)', width: 640, height: 360 },
  { name: '4K (плотность 2.0)', width: 1920, height: 1080 },
];

const checks = [];
function check(name, fn) {
  try {
    fn();
    checks.push({ name, ok: true });
  } catch (e) {
    checks.push({ name, ok: false, error: e.message });
  }
}

SCREENS.forEach((screen) => {
  LAYOUTS.forEach((layout) => {
    check(`${screen.name} / ${layout.name}: влезает`, () => {
      const t = computeTile(screen, layout.rows, layout.cols);
      assert.ok(t, 'размер не посчитан');
      assert.ok(t.width > 48, `плитка схлопнулась: ${Math.round(t.width)}`);

      /* Вертикаль: ряды + отступы сцены. */
      const stageH = layout.rows * (t.height + TILE_MARGIN * 2);
      const totalH = stageH + STAGE_PAD_TOP + STAGE_PAD_BOTTOM;
      assert.ok(
        totalH <= screen.height + 1,
        `по высоте нужно ${Math.round(totalH)}, доступно ${screen.height}`,
      );

      /* Горизонталь. */
      const maxCols = Math.max(...layout.cols);
      const totalW = maxCols * (t.width + TILE_MARGIN * 2) + STAGE_PAD_SIDE * 2;
      assert.ok(
        totalW <= screen.width + 1,
        `по ширине нужно ${Math.round(totalW)}, доступно ${screen.width}`,
      );
    });
  });
});

describe('ТВ: вёрстка влезает в экран (D-425)', () => {
  it('все раскладки на всех разрешениях', () => {
    const failed = checks.filter((c) => !c.ok);
    if (failed.length) {
      console.log(failed.map((c) => `FAIL ${c.name} — ${c.error}`).join('\n'));
    }
    console.log(`\nD-425: ${checks.length - failed.length}/${checks.length} проверок влезания`);
    assert.strictEqual(failed.length, 0, `не влезает: ${failed.length} комбинаций`);
  });

  it('негативный контроль: старая формула переполняла экран', () => {
    /* Прошлый расчёт вычитал только промежутки, игнорируя padding сцены.
       На РЕАЛЬНОМ разрешении ТВ (1920x1080 px при плотности 2.0 = 960x540 dp)
       сетка 3x3 вылезала за экран на ~174 dp — это и было «приходится
       немного скроллить» из документа Кости. */
    const screen = { width: 960, height: 540 };
    const rows = 3;
    const maxCols = 3;
    const gap = 12;
    const availH = screen.height - gap * (rows + 1);
    const availW = screen.width - gap * (maxCols + 1);
    const oldWidth = Math.min(availW / maxCols, (availH / rows) * (16 / 9));
    const oldHeight = (oldWidth * 9) / 16;
    const oldTotal = rows * (oldHeight + TILE_MARGIN * 2) + STAGE_PAD_TOP + STAGE_PAD_BOTTOM;
    assert.ok(
      oldTotal > screen.height,
      'негативный контроль невалиден: старая формула не переполняет экран',
    );
    console.log(`негативный контроль: старая формула дала ${Math.round(oldTotal)} при 540 dp — переполнение воспроизведено`);

    /* А новая на том же экране обязана влезть. */
    const t = computeTile(screen, rows, [3, 3, 3]);
    const newTotal = rows * (t.height + TILE_MARGIN * 2) + STAGE_PAD_TOP + STAGE_PAD_BOTTOM;
    assert.ok(newTotal <= screen.height + 1, `новая формула тоже не влезла: ${Math.round(newTotal)}`);
  });
});
