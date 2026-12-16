/**
 * keyboard-state.js — чистая логика своей клавиатуры Мимира.
 *
 * ── Зачем отдельный модуль (07.12.2026) ───────────────────────────────────
 * Жалоба: «нет шифта, нет знаков, клавиатура сломана». Когда состояние
 * Shift, порядок слоёв и перевод в заглавные живут внутри компонента,
 * проверить их можно только глазами или регуляркой по исходнику — а
 * регулярка зелёная и на сломанном коде (именно так гейт сначала пропустил
 * `readOnly` в комментарии).
 *
 * Здесь три правила без зависимостей. Их вызывает компонент, их же
 * проверяет `tools/verify_keyboard_geometry.js` настоящими assert'ами.
 */

/** Слои по кругу: ru → num → sym → ru. Как в iOS. */
export const LAYERS = ['ru', 'num', 'sym'];

/**
 * Следующий слой.
 * @param {string} current
 * @returns {string}
 */
export function nextLayer(current) {
  const i = LAYERS.indexOf(String(current || ''));
  if (i < 0) return 'ru';
  return LAYERS[(i + 1) % LAYERS.length];
}

/** Режимы Shift: off → once → caps → off. Как в iOS (двойной tap = Caps). */
export const SHIFT_MODES = ['off', 'once', 'caps'];

/**
 * Следующий режим Shift.
 * @param {string} current
 * @returns {'off'|'once'|'caps'}
 */
export function nextShift(current) {
  const i = SHIFT_MODES.indexOf(String(current || ''));
  if (i < 0) return 'once';
  return SHIFT_MODES[(i + 1) % SHIFT_MODES.length];
}

/**
 * Что реально вставить в поле по нажатию клавиши.
 *
 * Заглавные — только для букв: `?` и `м²` Shift не трогает, иначе на
 * цифровом слое заглавная `ё` превратилась бы в `Ё`, а `м²` — в `М²`.
 *
 * @param {string} ch — символ с клавиши
 * @param {'off'|'once'|'caps'} shift
 * @param {string} layer
 * @returns {string}
 */
export function applyCase(ch, shift, layer) {
  const s = String(ch == null ? '' : ch);
  if (layer !== 'ru') return s;
  if (shift === 'off') return s;
  return s.toUpperCase();
}

/**
 * Нужно ли сбросить Shift после вставки символа.
 * `once` сбрасывается, `caps` остаётся — иначе Caps Lock не работал бы.
 *
 * @param {'off'|'once'|'caps'} shift
 * @returns {'off'|'once'|'caps'}
 */
export function shiftAfterChar(shift) {
  return shift === 'once' ? 'off' : shift;
}
