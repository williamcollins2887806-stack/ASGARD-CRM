/**
 * ASGARD OIL — раскладка поля с перспективой.
 *
 * Качалки не «сеткой сверху вниз», а рядами в глубину:
 *   1-я всегда передний план (левый), новые уходят назад и вправо,
 *   4-я встаёт рядом с первой на переднем плане, дальше — только глубина.
 *
 * Все функции чистые (без DOM и canvas), чтобы покрыть тестом.
 */

export const MAX_RIGS = 12;

/**
 * Ряды: y — доля высоты игровой зоны (1.0 = линия земли переднего плана),
 * scale — относительный размер, slots — центры по X в долях ширины зоны.
 */
/**
 * Ряды: y — доля высоты игровой зоны (1.0 = линия земли переднего плана),
 * depth — перспективный размер относительно переднего ряда (0.5 = вдвое меньше),
 * slots — центры по X в долях половины ширины зоны, в порядке занятия.
 */
export const ROWS = Object.freeze([
  { y: 1.00, depth: 1.00, slots: [-0.52, 0.52] },
  { y: 0.78, depth: 0.60, slots: [0.55, 0.02, -0.52] },
  { y: 0.60, depth: 0.45, slots: [0.72, 0.24, -0.24, -0.72] },
  { y: 0.44, depth: 0.35, slots: [0.52, 0, -0.52] },
]);

/**
 * Порядок занятия мест по индексу покупки (0 — первая качалка).
 * 1 → перед-лево, 2 → второй план, 3 → второй план, 4 → перед-право,
 * 5 → второй план, 6–9 → третий план, 10–12 → четвёртый.
 */
export const PLACE_ORDER = Object.freeze([0, 1, 1, 0, 1, 2, 2, 2, 2, 3, 3, 3]);

/** Сколько мест занято в каждом ряду к моменту покупки индекса (включительно). */
function rowUsage(index) {
  const used = ROWS.map(() => 0);
  const count = Math.max(0, Math.min(MAX_RIGS, index + 1));
  for (let i = 0; i < count; i += 1) used[PLACE_ORDER[i]] += 1;
  return used;
}

/**
 * Место качалки на экране.
 * @param {number} index индекс покупки (0 — первая)
 * @returns {{row:number, col:number, dx:number, dy:number, scale:number, depth:number}}
 *   dx — смещение по X в долях ширины игровой зоны, dy — высота ряда (1 = передняя линия).
 */
export function slotFor(index) {
  const i = Math.max(0, Math.min(MAX_RIGS - 1, Number(index) || 0));
  const row = PLACE_ORDER[i];
  // сколько мест в этом ряду занято ДО этой качалки
  const used = rowUsage(i - 1);
  const col = Math.max(0, Math.min(ROWS[row].slots.length - 1, used[row]));
  const r = ROWS[row];
  return {
    row,
    col,
    dx: r.slots[col],
    dy: r.y,
    scale: r.depth,
    depth: r.depth,
  };
}

/**
 * Общее отдаление камеры при росте поля.
 * 1 → 1.0, 2 → 0.94, 4 → 0.86, 6 → 0.80, 9 → 0.74, 12 → 0.70.
 * Мягкое: ряды уже дают перспективу, двойное сжатие делало дальний план нечитаемым.
 */
export function cameraFactor(total) {
  const n = Math.max(1, Math.min(MAX_RIGS, Number(total) || 1));
  return Math.max(0.70, 1 - 0.027 * (n - 1));
}

/** Размер ряда — для проверки в тесте. */
export function rowScale(row) {
  return ROWS[Math.max(0, Math.min(ROWS.length - 1, row))].depth;
}

/** Предел качалок на локации. */
export function canBuyRig(total) {
  return (Number(total) || 0) < MAX_RIGS;
}

/**
 * Порядок отрисовки: сзади вперёд, чтобы ближние перекрывали дальние.
 * Возвращает индексы в порядке рисования.
 */
export function drawOrder(total) {
  const n = Math.max(0, Math.min(MAX_RIGS, Number(total) || 0));
  const list = [];
  for (let i = 0; i < n; i += 1) list.push({ i, row: PLACE_ORDER[i] });
  // дальние ряды первыми, внутри ряда — слева направо по индексу
  list.sort((a, b) => (b.row - a.row) || (a.i - b.i));
  return list.map((x) => x.i);
}

/** Порядок хит-теста: спереди назад (ближняя качалка перехватывает тап). */
export function hitOrder(total) {
  return drawOrder(total).slice().reverse();
}
