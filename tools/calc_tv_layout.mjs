/**
 * D-426: раскладка зала на ТВ — машинная проверка вместо «на глаз».
 *
 * Повторяет ровно ту арифметику, что в ting-tv-rn/src/Hall.js: размер плитки
 * считается от фактических размеров сцены, а не от flex + aspectRatio.
 * Для каждого числа участников (1..10) перебирает вариант числа колонок и
 * выбирает тот, что даёт самую крупную плитку, не вылезая за сцену.
 *
 * Запуск: node tools/calc_tv_layout.mjs [ширина_dp] [высота_dp]
 *
 * Почему dp, а не px: Android TV 1080p сообщает плотность 320 dpi (2.0),
 * поэтому react-native видит 960x540 dp. Считать в px — значит ошибиться вдвое.
 */

const STAGE_PAD_TOP = 74;
const STAGE_PAD_BOTTOM = 112;
const STAGE_PAD_SIDE = 14;
const TILE_MARGIN = 6;

const W = Number(process.argv[2] || 960);
const H = Number(process.argv[3] || 540);

const innerW = W - STAGE_PAD_SIDE * 2;
const innerH = H - STAGE_PAD_TOP - STAGE_PAD_BOTTOM;

/** Размер плитки для заданных колонок/строк — та же формула, что в Hall.js. */
function tileBox(cols, rowsCount) {
  const m2 = TILE_MARGIN * 2;
  const wByWidth = innerW / cols - m2;
  const hByHeight = innerH / rowsCount - m2;
  if (wByWidth <= 0 || hByHeight <= 0) return null;
  const widthByHeight = hByHeight * (16 / 9);
  const width = Math.max(48, Math.min(widthByHeight, wByWidth));
  return { width, height: (width * 9) / 16 };
}

/** Подбор числа колонок: максимум площади плитки при условии, что всё влезает. */
function bestLayout(n) {
  let best = null;
  for (let cols = 1; cols <= n; cols += 1) {
    const rowsCount = Math.ceil(n / cols);
    const box = tileBox(cols, rowsCount);
    if (!box) continue;
    const totalH = rowsCount * box.height + (rowsCount - 1) * TILE_MARGIN * 2;
    const totalW = cols * box.width + (cols - 1) * TILE_MARGIN * 2;
    if (totalH > innerH + 0.5 || totalW > innerW + 0.5) continue;
    const score = box.width * box.height;
    if (!best || score > best.score) best = { cols, rows: rowsCount, ...box, score, totalH, totalW };
  }
  return best;
}

console.log(`Сцена ${W}x${H} dp, внутренняя область ${Math.round(innerW)}x${Math.round(innerH)} dp`);
console.log(`Верхняя панель ${STAGE_PAD_TOP} dp, док ${STAGE_PAD_BOTTOM} dp\n`);
console.log('уч. | кол. | ряд. | плитка dp    | занято по высоте | запас до дока | вердикт');
console.log('----+------+------+--------------+------------------+---------------+--------');

let failures = 0;
for (let n = 1; n <= 10; n += 1) {
  const b = bestLayout(n);
  if (!b) {
    failures += 1;
    console.log(`${String(n).padStart(3)} | нет варианта, не влезает`);
    continue;
  }
  const spare = innerH - b.totalH;
  const tileArea = Math.round(b.width) * Math.round(b.height);
  // плитка уже 160 dp по ширине на 10-футовом экране — лица не различить
  const readable = b.width >= 160;
  const verdict = readable ? 'ок' : 'ПЛИТКА МЕЛКАЯ';
  if (!readable) failures += 1;
  console.log(
    `${String(n).padStart(3)} | ${String(b.cols).padStart(4)} | ${String(b.rows).padStart(4)} | `
    + `${String(Math.round(b.width)).padStart(4)}x${String(Math.round(b.height)).padEnd(4)} `
    + `(${(tileArea / 1000).toFixed(0)} тыс dp²) | ${String(Math.round(b.totalH)).padStart(6)} из `
    + `${Math.round(innerH)} | ${String(Math.round(spare)).padStart(9)} | ${verdict}`,
  );
}

console.log('');
if (failures) {
  console.log(`ПРОВАЛ: ${failures} раскладок непригодны для 10-футового экрана`);
  process.exit(1);
}
console.log('Все раскладки 1..10 влезают в сцену и остаются читаемыми');
