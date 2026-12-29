'use strict';

/**
 * Единое обращение «Имя Отчество» для всех экранов CRM.
 * Запуск: npx jest tests/unit/person-name.test.js
 */
const fs = require('fs');
const path = require('path');
const { namePatronymic, splitPersonName, normalizeFullName, isInitial } = require('../../src/lib/person-name');

describe('person-name: обращение «Имя Отчество»', () => {
  test('полное ФИО → Имя Отчество (без фамилии)', () => {
    expect(namePatronymic('Андросов Никита Андреевич')).toBe('Никита Андреевич');
    expect(namePatronymic('Кудряшов Олег Сергеевич')).toBe('Олег Сергеевич');
    expect(namePatronymic('Гажилиев Олег Викторович')).toBe('Олег Викторович');
  });

  test('двойная фамилия и «Оглы» не ломают разбор', () => {
    expect(namePatronymic('Вилявисенсио-Мятов Хосе Александр')).toBe('Хосе Александр');
    expect(namePatronymic('Ахмедов Шамхал Фахраддин Оглы')).toBe('Шамхал Фахраддин Оглы');
  });

  test('ФИО из двух слов → только имя (без фамилии)', () => {
    expect(namePatronymic('Морозов Иван')).toBe('Иван');
  });

  test('инициалы вместо имени → остаётся фамилия', () => {
    expect(namePatronymic('Ардиев А.А.')).toBe('Ардиев');
    expect(namePatronymic('Иванейкин Ю.Н.')).toBe('Иванейкин');
  });

  test('латиница (тестовые аккаунты, боты) не калечится', () => {
    expect(namePatronymic('Test PM')).toBe('Test PM');
    expect(namePatronymic('Мимир')).toBe('Мимир');
  });

  test('скобочные пометки не становятся именем', () => {
    expect(namePatronymic('Горбанев (Бригадир)')).toBe('Горбанев');
  });

  test('отдельное отчество работает как подсказка', () => {
    expect(namePatronymic('Морозов Иван', 'Михайлович')).toBe('Иван Михайлович');
    // Явно заполненная колонка patronymic авторитетнее отчества внутри ФИО.
    expect(namePatronymic('Андросов Никита Андреевич', 'Петрович')).toBe('Никита Петрович');
  });

  test('normalizeFullName дописывает отчество в двухсловное ФИО', () => {
    expect(normalizeFullName('Андросов Никита', 'Андреевич')).toBe('Андросов Никита Андреевич');
    expect(normalizeFullName('Никита', 'Андреевич')).toBe('Никита Андреевич');
    expect(normalizeFullName('Андросов Никита Андреевич', 'Петрович')).toBe('Андросов Никита Андреевич');
  });

  test('splitPersonName и isInitial', () => {
    const p = splitPersonName('Андросов Никита Андреевич');
    expect(p).toMatchObject({ surname: 'Андросов', name: 'Никита', patronymic: 'Андреевич' });
    expect(isInitial('А.')).toBe(true);
    expect(isInitial('А.А.')).toBe(true);
    expect(isInitial('Андрей')).toBe(false);
  });

  test('зеркала (vanilla/v2/mobile) дают тот же результат', () => {
    const cases = [
      ['Андросов Никита Андреевич', undefined],
      ['Морозов Иван', undefined],
      ['Ардиев А.А.', undefined],
      ['Test PM', undefined],
      ['Горбанев (Бригадир)', undefined],
      ['Морозов Иван', 'Михайлович'],
    ];
    // Vanilla IIFE
    const vm = require('vm');
    const vanillaSrc = fs.readFileSync(path.join(__dirname, '../../public/assets/js/person_name.js'), 'utf8');
    const sandbox = { window: {} };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(vanillaSrc, sandbox);
    for (const [raw, patr] of cases) {
      expect(sandbox.window.AsgardPersonName.namePatronymic(raw, patr))
        .toBe(namePatronymic(raw, patr));
    }
  });
});
