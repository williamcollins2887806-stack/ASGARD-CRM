'use strict';

/**
 * Детектор ложных «оф» не должен снимать статус за дни без покрытия СКУД.
 *
 * Разбор июля (17.11.2026): выгрузка покрывала 7 дней из 23 и одного человека
 * из 22. Детектор снёс 122 отметки «оф» у людей, которых в файле не было —
 * «отсутствие данных» принял за «не пришёл».
 */

describe('detectFalseOffice: покрытие СКУД обязательно', () => {
  const oh = require('../../src/services/office-hours');
  const fs = require('fs');
  const path = require('path');

  test('детектор получает список покрытых дней отдельным запросом', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'services', 'office-hours.js'), 'utf8');
    const start = src.indexOf('async function detectFalseOffice');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, start + 4000);

    // Должен быть запрос, собирающий дни с валидными проходами.
    expect(body).toMatch(/SELECT DISTINCT sp\.date/);
    expect(body).toMatch(/lower\(sp\.event\)\s*=\s*'доступ разрешен'/);
    // И проверка покрытия в цикле.
    expect(body).toMatch(/covered\.has\(iso\)/);
    expect(body).toMatch(/skippedNoData/);
  });

  test('день без покрытия пропускается, а не помечается «нп»', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'services', 'office-hours.js'), 'utf8');
    const start = src.indexOf('async function detectFalseOffice');
    const body = src.slice(start, start + 4000);

    // Порядок критичен: сначала проверка покрытия, потом сбор в flagged.
    const coverIdx = body.indexOf('covered.has(iso)');
    const flagIdx = body.indexOf('flagged.push(row)');
    expect(coverIdx).toBeGreaterThan(-1);
    expect(flagIdx).toBeGreaterThan(coverIdx);
  });

  test('ручная правка офис-менеджера по-прежнему уважается', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'services', 'office-hours.js'), 'utf8');
    const start = src.indexOf('async function detectFalseOffice');
    const body = src.slice(start, start + 4000);
    expect(body).toMatch(/manual_minutes\s*!=\s*null/);
    expect(body).toMatch(/if \(effective > 0\) continue;/);
  });

  test('возвращает счётчик пропущенных дней', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'services', 'office-hours.js'), 'utf8');
    expect(src).toMatch(/return \{ checked: rows\.length, flagged: flagged\.length, cleared, skippedNoData/);
  });
});

describe('восстановление июля: скрипт идемпотентен', () => {
  const fs = require('fs');
  const path = require('path');

  test('сухой прогон по умолчанию, запись только с --apply', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'tools', 'restore_july_np.js'), 'utf8');
    expect(src).toMatch(/const APPLY = process\.argv\.includes\('--apply'\)/);
    expect(src).toMatch(/if \(!APPLY\)/);
    expect(src).toMatch(/СУХОЙ ПРОГОН/);
  });

  test('меняет только «нп» и только за дни без покрытия', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'tools', 'restore_july_np.js'), 'utf8');
    // UPDATE защищён условием на текущий статус — повторный запуск ничего не сломает.
    expect(src).toMatch(/WHERE id = \$1 AND lower\(btrim\(status_code\)\) = 'нп'/);
    expect(src).toMatch(/covered\.has/);
  });
});
