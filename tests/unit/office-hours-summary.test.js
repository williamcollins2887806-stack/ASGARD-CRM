'use strict';

/**
 * Регрессия на «Мои часы» (график офиса):
 *   1) Δ зачёт + переработка == Δ факт (иначе цифры рядом противоречат друг другу);
 *   2) текущий день не входит в норму — в 00:10 человек не должен быть в минусе
 *      на полную норму дня.
 *
 * Запуск: npx jest --selectProjects unit --testPathPattern office-hours
 */

const officeHours = require('../../src/services/office-hours');

function day(p) {
  return {
    counts_in_norm: true,
    crm_minutes: 0,
    crm_remote_minutes: 0,
    office_minutes: 0,
    credited_minutes: 0,
    norm_minutes: 480,
    ...p
  };
}

describe('summarizeDays: дельта и переработка', () => {
  test('переработка видна, а Δ зачёт сходится с Δ факт (потолок убран)', () => {
    const days = [
      day({ date: '2026-11-02', office_minutes: 573, credited_minutes: 573 }),
      day({ date: '2026-11-06', crm_remote_minutes: 717, credited_minutes: 717 })
    ];
    const s = officeHours.summarizeDays(days);

    // Потолка нет: зачёт = то, что человек отработал.
    expect(s.credited_minutes).toBe(1290);
    expect(s.worked_minutes).toBe(1290);
    expect(s.norm_minutes).toBe(960);

    // Переработка = зачёт − норма.
    expect(s.overtime_minutes).toBe(330);
    expect(s.overtime_hours).toBe(5.5);

    // Главный инвариант: дельта по зачёту равна дельте по факту.
    expect(s.delta_credited_minutes).toBe(330);
    expect(s.delta_worked_minutes).toBe(330);
    expect(s.delta_hours).toBe(5.5);
  });

  test('Δ зачёт — это ровно то, что видно в «N из M ч»', () => {
    const days = [
      day({ date: '2026-11-02', office_minutes: 400, credited_minutes: 400 }),
      day({ date: '2026-11-03', office_minutes: 240, credited_minutes: 240 })
    ];
    const s = officeHours.summarizeDays(days);
    const visible = Math.round(((s.credited_minutes - s.norm_minutes) / 60) * 100) / 100;
    expect(s.delta_credited_hours).toBe(visible);
    expect(s.delta_credited_hours).toBe(-5.33); // 640 мин против 960
  });

  test('переработка считается по итогу, а не по отдельным дням', () => {
    const days = [
      day({ date: '2026-11-02', office_minutes: 600, credited_minutes: 600 }), // +120 к норме дня
      day({ date: '2026-11-03', office_minutes: 120, credited_minutes: 120 })  // −360
    ];
    const s = officeHours.summarizeDays(days);
    expect(s.credited_minutes).toBe(720);   // без потолка: 600 + 120
    expect(s.worked_minutes).toBe(720);
    // Переработка — по ИТОГУ: 720 против нормы 960 → переработки нет (−4 ч).
    // Дневная переработка одного дня гасится недоработкой другого — иначе
    // человек с одним длинным днём и тремя пустыми выглядел бы «в переработке».
    expect(s.overtime_minutes).toBe(0);
    expect(s.delta_credited_hours).toBe(-4); // 720 − 960
    expect(s.delta_hours).toBe(-4);
  });
});

describe('summarizeDays: текущий день', () => {
  test('сегодняшний день не входит в норму, но факт виден отдельно', () => {
    const days = [
      day({ date: '2026-11-16', office_minutes: 480, credited_minutes: 480 }),
      day({ date: '2026-11-17', crm_remote_minutes: 15, credited_minutes: 15 })
    ];
    const withoutOpt = officeHours.summarizeDays(days);
    const withOpt = officeHours.summarizeDays(days, { currentIso: '2026-11-17' });

    // Без исключения: 2 дня × 8 ч = 16 ч нормы, включая сегодняшние полные 8 ч.
    expect(withoutOpt.norm_hours).toBe(16);
    expect(withoutOpt.delta_credited_hours).toBe(-7.75); // (495 − 960) / 60

    // С исключением: норма 8 ч (только 16-е), сегодняшние 15 минут — отдельным полем.
    expect(withOpt.norm_hours).toBe(8);
    expect(withOpt.in_progress_hours).toBe(0.25);
    expect(withOpt.in_progress_date).toBe('2026-11-17');
    expect(withOpt.days_counted).toBe(1);
    // Зачёт = 480 из 480 → ровно ноль, дельта не «−8 ч из-за утра».
    expect(withOpt.delta_credited_hours).toBe(0);
  });

  test('в начале дня человек не выглядит в минусе на всю норму', () => {
    const days = [day({ date: '2026-11-17', crm_remote_minutes: 1, credited_minutes: 1 })];
    const s = officeHours.summarizeDays(days, { currentIso: '2026-11-17' });
    expect(s.norm_minutes).toBe(0);
    expect(s.delta_credited_hours).toBe(0);
    expect(s.in_progress_minutes).toBe(1);
  });
});
