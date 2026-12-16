export const PASS_ORDER = ['root', 'fill', 'cap'];
export const PASS_LABEL = { root: 'Корень', fill: 'Заполнение', cap: 'Облицовка' };

const LIVE = {
  hot: ['Стоп. Жар.', 'Металл кипит. Медленнее.', 'Дуга высокая.'],
  cold: ['Мало жара.', 'Прогрей стык.', 'Холодный валик.'],
  good: ['Ровно.', 'Держи.', 'Так.'],
  drift: ['Верни к стыку.', 'Не гуляй.', 'Кромка слева.'],
};

const BAD_INTRO = /шов на дворе|Дружина будет|как из саги/i;
const SAFE_INTROS = [
  'Объект КС-7. Стык на третьей нитке. До обеда.',
  'Пришёл — значит, работа есть.',
  'Наряд твой. Разбирайся.',
];

export function liveLine(kind) {
  const list = LIVE[kind] || LIVE.good;
  return list[Math.floor(Math.random() * list.length)];
}

/** Отсекает старый бред из кэша game_days */
export function sanitizeMimirIntro(text) {
  const t = String(text || '').trim();
  if (!t || BAD_INTRO.test(t)) {
    return SAFE_INTROS[Math.floor(Math.random() * SAFE_INTROS.length)];
  }
  return t;
}
