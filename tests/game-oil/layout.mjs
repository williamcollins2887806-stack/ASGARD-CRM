/**
 * Тест раскладки поля с перспективой.
 * Запуск: node tests/game-oil/layout.mjs
 */
import {
  MAX_RIGS, ROWS, PLACE_ORDER, slotFor, cameraFactor, rowScale,
  drawOrder, hitOrder, canBuyRig,
} from '../../public/game/oil-asgard/js/render/layout.js';

let fail = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
}

// ── места ───────────────────────────────────────────────────────────────────
const slots = Array.from({ length: MAX_RIGS }, (_, i) => slotFor(i));

check('первая качалка на переднем плане', slots[0].row === 0, `row=${slots[0].row}`);
check('первая качалка слева', slots[0].dx < 0, `dx=${slots[0].dx}`);
check('первая качалка в полный размер', slots[0].scale === 1, `scale=${slots[0].scale}`);

check('вторая качалка на втором плане', slots[1].row === 1, `row=${slots[1].row}`);
check('вторая качалка мельче первой вдвое', Math.abs(slots[1].scale / slots[0].scale - 0.5) <= 0.15,
  `${(slots[1].scale / slots[0].scale).toFixed(2)}`);

check('четвёртая встаёт рядом с первой спереди', slots[3].row === 0 && slots[3].dx > 0,
  `row=${slots[3].row} dx=${slots[3].dx}`);

check('дальше только глубина', slots.slice(4).every((s) => s.row >= 1), 'ок');

// ── ряды ────────────────────────────────────────────────────────────────────
check('четыре ряда', ROWS.length === 4, `${ROWS.length}`);
check('мест в рядах ровно 12', ROWS.reduce((s, r) => s + r.slots.length, 0) === MAX_RIGS, '2+3+4+3');
check('передний ряд крупнее дальнего в 2.4+ раза',
  rowScale(0) / rowScale(3) >= 2.4, `${(rowScale(0) / rowScale(3)).toFixed(2)}`);
check('размер убывает от ряда к ряду',
  rowScale(0) > rowScale(1) && rowScale(1) > rowScale(2) && rowScale(2) > rowScale(3),
  `${rowScale(0)} > ${rowScale(1)} > ${rowScale(2)} > ${rowScale(3)}`);

// ── порядок покупки не выходит за пределы ───────────────────────────────────
check('порядок покупки покрывает все 12 мест',
  PLACE_ORDER.length === MAX_RIGS && PLACE_ORDER.every((r) => r >= 0 && r < ROWS.length), '');

const usage = ROWS.map(() => 0);
for (let i = 0; i < MAX_RIGS; i += 1) usage[slotFor(i).row] += 1;
check('мест хватает без переполнения каждого ряда',
  usage.every((n, r) => n === ROWS[r].slots.length), usage.join(','));
check('места внутри ряда не повторяются',
  new Set(slots.map((s) => `${s.row}:${s.col}`)).size === MAX_RIGS, `${new Set(slots.map((s) => `${s.row}:${s.col}`)).size}`);

// ── камера ──────────────────────────────────────────────────────────────────
check('камера в начале не отдалена', cameraFactor(1) === 1, `${cameraFactor(1)}`);
check('камера отдаляется монотонно',
  Array.from({ length: MAX_RIGS - 1 }, (_, i) => cameraFactor(i + 1) > cameraFactor(i + 2)).every(Boolean), '');
check('на 12 качалках заметно отдалена', cameraFactor(12) <= 0.75, `${cameraFactor(12)}`);

// ── пределы ─────────────────────────────────────────────────────────────────
check('12 качалок — предел', canBuyRig(11) === true && canBuyRig(12) === false, '');
const beyond = slotFor(99);
check('индекс за пределом зажимается', beyond.row >= 0 && beyond.row < ROWS.length, `row=${beyond.row}`);

// ── порядок отрисовки ───────────────────────────────────────────────────────
const order = drawOrder(6);
check('рисуем сзади вперёд',
  order.every((idx, k) => k === 0 || PLACE_ORDER[order[k - 1]] >= PLACE_ORDER[idx]),
  order.join(','));
check('хит-тест идёт спереди назад', hitOrder(6)[0] === drawOrder(6).slice(-1)[0], '');

// ── краевой случай: одна качалка ────────────────────────────────────────────
check('на поле из одной качалки сцена не пустая',
  drawOrder(1).length === 1 && drawOrder(1)[0] === 0, '');

console.log(fail === 0 ? '\nLAYOUT OK' : `\nLAYOUT FAIL: ${fail}`);
process.exit(fail === 0 ? 0 : 1);
