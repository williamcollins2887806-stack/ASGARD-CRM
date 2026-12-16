'use strict';
/**
 * Рабочие часы для напоминаний.
 *
 * ПРАВИЛО ЗАКАЗЧИКА (22.11.2026): второе напоминание — через 72 часа, но
 * ТОЛЬКО в рабочее время. Напоминание, пришедшее в субботу в 3 утра, не
 * прочитают: оно утонет до понедельника, а к понедельнику потеряет смысл.
 *
 * Окно: Пн–Пт, 09:00–18:00 МСК. Суббота и воскресенье — не напоминаем,
 * переносим на утро понедельника.
 */

const MSK_TZ = 'Europe/Moscow';
const WORK_START_HOUR = 9;
const WORK_END_HOUR = 18;

/** Части даты в Москве. */
function mskParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('ru-RU', {
    timeZone: MSK_TZ,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    weekday: 'short',
    hour12: false,
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  // Intl отдаёт строки; приводим к числам, где нужно.
  const hour = parseInt(parts.hour, 10);
  const minute = parseInt(parts.minute, 10);
  // «24» вместо «00» бывает в некоторых сборках ICU.
  const h = hour === 24 ? 0 : hour;
  const weekdayRu = String(parts.weekday || '').toLowerCase();
  // Сб/Вс — выходной.
  const isWeekend = weekdayRu.startsWith('сб') || weekdayRu.startsWith('вс');
  return {
    year: parseInt(parts.year, 10),
    month: parseInt(parts.month, 10),
    day: parseInt(parts.day, 10),
    hour: h,
    minute,
    weekday: parts.weekday,
    isWeekend,
  };
}

/** Сейчас рабочее время? */
function isWorkingHours(date = new Date()) {
  const p = mskParts(date);
  if (p.isWeekend) return false;
  if (p.hour < WORK_START_HOUR) return false;
  if (p.hour >= WORK_END_HOUR) return false;
  return true;
}

/**
 * Ближайшее рабочее время, начиная с `from`.
 *
 * Логика:
 *   - в окне 09:00–18:00 будни → возвращаем как есть;
 *   - раньше 09:00 будни → сегодня 09:00;
 *   - позже 18:00 будни → следующий будний день 09:00;
 *   - выходной → следующий понедельник 09:00.
 *
 * @returns {Date}
 */
function nextWorkingTime(from = new Date()) {
  // Проверяем шагами по 15 минут до 8 суток вперёд: так не нужно считать
  // переходы дней и праздники вручную, а стоимость ничтожна (одна проверка
  // на напоминание раз в сутки).
  const step = 15 * 60 * 1000;
  const limit = 8 * 24 * 60 * 60 * 1000;
  let t = new Date(from.getTime());
  // Округляем вверх до ближайших 15 минут, чтобы не попасть в 09:00:00.001.
  const ms = t.getTime();
  t = new Date(Math.ceil(ms / step) * step);
  for (let elapsed = 0; elapsed <= limit; elapsed += step) {
    if (isWorkingHours(t)) return t;
    t = new Date(t.getTime() + step);
  }
  return new Date(from.getTime());   // страховка: не нашли — оставляем как есть
}

/**
 * Срок следующего напоминания.
 *
 * Решение заказчика: первое через 24 часа, второе через 72 часа после
 * первого, и оба — только в рабочее время.
 *
 * @param {object} opts
 * @param {number} opts.hours — через сколько часов от `from`
 * @param {Date} [opts.from]
 * @param {boolean} [opts.workingOnly]
 * @returns {Date}
 */
function computeDueAt({ hours, from = new Date(), workingOnly = true }) {
  const base = new Date(from.getTime() + hours * 3600 * 1000);
  return workingOnly ? nextWorkingTime(base) : base;
}

module.exports = {
  MSK_TZ,
  WORK_START_HOUR,
  WORK_END_HOUR,
  mskParts,
  isWorkingHours,
  nextWorkingTime,
  computeDueAt,
};
