/**
 * D-426: проверка ФАКТИЧЕСКОЙ раскладки зала — не «формулы вообще», а того
 * набора колонок, который выдаёт gridFor() в api.js, и той арифметики, что
 * в Hall.js (включая потолок высоты 0.62 для одного ряда).
 *
 * Ловит именно тот класс дефекта, на который указал заказчик: при двух
 * участниках плитка упиралась в док. И расширяет проверку до 10 участников.
 *
 * Запуск: node tools/verify_tv_layout.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const apiSrc = readFileSync(join(here, '..', 'ting-tv-rn', 'src', 'api.js'), 'utf8');

/* gridFor тянем из настоящего файла, а не переписываем в тесте: иначе тест
   позеленеет, а приложение останется сломанным. */
const fnStart = apiSrc.indexOf('export function gridFor');
if (fnStart < 0) throw new Error('gridFor не найден в api.js');
const fnEnd = apiSrc.indexOf('\n}', fnStart) + 2;
const gridForSrc = apiSrc.slice(fnStart, fnEnd).replace('export function', 'function');
// eslint-disable-next-line no-new-func
const gridFor = new Function(`${gridForSrc}; return gridFor;`)();

const STAGE_PAD_TOP = 74;
const STAGE_PAD_BOTTOM = 112;
const STAGE_PAD_SIDE = 14;
const TILE_MARGIN = 6;
const MAX_TILE_H_RATIO = 0.62;

const W = Number(process.argv[2] || 960);
const H = Number(process.argv[3] || 540);
const innerW = W - STAGE_PAD_SIDE * 2;
const innerH = H - STAGE_PAD_TOP - STAGE_PAD_BOTTOM;

/** Та же арифметика, что в Hall.js (tileSize useMemo). */
function tileFor(rows, maxCols) {
  const rowsCount = rows.length;
  const m2 = TILE_MARGIN * 2;
  const wByWidth = innerW / maxCols - m2;
  const hByHeight = innerH / rowsCount - m2;
  if (wByWidth <= 0 || hByHeight <= 0) return null;
  const widthByHeight = hByHeight * (16 / 9);
  const widthBySingleRow = rowsCount === 1
    ? Math.min(wByWidth, innerH * MAX_TILE_H_RATIO * (16 / 9))
    : wByWidth;
  const width = Math.max(48, Math.min(widthByHeight, widthBySingleRow));
  return { width, height: (width * 9) / 16 };
}

function modeFor(n) {
  if (n <= 0) return 'wait';
  if (n === 1) return 'spot';
  if (n === 2) return 'dual';
  if (n <= 7) return 'spot-rail';
  if (n <= 9) return 'g3';
  if (n <= 12) return 'g4';
  return 'g5';
}

console.log(`Сцена ${W}x${H} dp, внутренняя ${Math.round(innerW)}x${Math.round(innerH)} dp`);
console.log('Потолок одиночного ряда: высота <= ' + (MAX_TILE_H_RATIO * 100).toFixed(0) + '% свободного места\n');
console.log('уч. | режим     | кол. | ряд. | плитка dp | low edge | запас до дока | вердикт');
console.log('----+-----------+------+------+-----------+----------+---------------+--------');

let fail = 0;
for (let n = 1; n <= 10; n += 1) {
  const mode = modeFor(n);
  const { cols } = gridFor(mode, n);
  const tiles = Array.from({ length: n }, (_, i) => i);
  const rows = [];
  for (let i = 0; i < tiles.length; i += cols) rows.push(tiles.slice(i, i + cols));
  const maxCols = Math.max(1, ...rows.map((r) => r.length));
  const box = tileFor(rows, maxCols);

  if (!box) {
    fail += 1;
    console.log(`${String(n).padStart(3)} | ${mode.padEnd(9)} | нет размера — не влезает`);
    continue;
  }

  const usedH = rows.length * box.height + (rows.length - 1) * TILE_MARGIN * 2;
  const spare = innerH - usedH;
  const usedW = maxCols * box.width + (maxCols - 1) * TILE_MARGIN * 2;

  const overflowY = usedH > innerH + 0.5;
  const overflowX = usedW > innerW + 0.5;
  const tiny = box.width < 160;
  const problems = [];
  if (overflowY) problems.push('ВЫЛЕЗАЕТ ПО ВЫСОТЕ');
  if (overflowX) problems.push('ВЫЛЕЗАЕТ ПО ШИРИНЕ');
  if (tiny) problems.push('ПЛИТКА МЕЛКАЯ');
  if (problems.length) fail += 1;

  console.log(
    `${String(n).padStart(3)} | ${mode.padEnd(9)} | ${String(cols).padStart(4)} | ${String(rows.length).padStart(4)} | `
    + `${String(Math.round(box.width)).padStart(4)}x${String(Math.round(box.height)).padEnd(4)} | `
    + `${String(Math.round(usedH)).padStart(4)}/${Math.round(innerH)} | ${String(Math.round(spare)).padStart(8)} dp | `
    + (problems.length ? problems.join(', ') : 'ок'),
  );
}

console.log('');
if (fail) {
  console.log(`ПРОВАЛ: ${fail} из 10 раскладок непригодны`);
  process.exit(1);
}
console.log('PASS: 1..10 участников влезают в сцену, ни одна плитка не мельче 160 dp');
