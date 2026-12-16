'use strict';

/**
 * Тесты парсера отчёта СКУД. Не требуют БД и сети.
 *
 * Эталон — реальный отчёт за 26.10–01.11.2026. Значения проверены руками
 * по сырым событиям (см. комментарии у каждого кейса), поэтому тест ловит
 * регрессию именно в логике часов, а не «файл прочитался без ошибки».
 *
 * Запуск: npx jest tests/unit/skud-xls.test.js
 */

const fs = require('fs');
const path = require('path');
const skud = require('../../src/services/skud-xls');

const FIXTURE_DIR = path.join(__dirname, '..', 'fixtures', 'skud');

function fixtureBuffer() {
  const files = fs.readdirSync(FIXTURE_DIR).filter((f) => /\.xls$/i.test(f));
  if (!files.length) throw new Error('Нет фикстуры отчёта СКУД в tests/fixtures/skud');
  return fs.readFileSync(path.join(FIXTURE_DIR, files[0]));
}

describe('skud-xls: подписи считывателей', () => {
  test('системные имена → понятные места', () => {
    expect(skud.friendlyDeviceLabel('4 этаж (000B3A00EFCE)')).toBe('Бухгалтерия');
    expect(skud.friendlyDeviceLabel('6 этаж (000B3A00FB2C)')).toBe('Основной офис');
    expect(skud.friendlyDeviceLabel('6 этаж новая (000B3A00FCEC)')).toBe('Кабинет тендерного отдела');
  });

  test('неизвестное устройство оставляем как есть', () => {
    expect(skud.friendlyDeviceLabel('Склад (ABC)')).toBe('Склад (ABC)');
    expect(skud.friendlyDeviceLabel('')).toBe('');
  });
});

describe('skud-xls: разбор дат и заголовков', () => {
  test('parseStamp разбирает формат отчёта', () => {
    const s = skud.parseStamp('26.10.2026 10:23:29');
    expect(s).not.toBeNull();
    expect(s.iso).toBe('2026-10-26');
    expect(s.time).toBe('10:23:29');
  });

  test('parseStamp принимает час без ведущего нуля (выгрузка СКУД)', () => {
    const s = skud.parseStamp('09.11.2026 9:07:44');
    expect(s).not.toBeNull();
    expect(s.iso).toBe('2026-11-09');
    expect(s.time).toBe('09:07:44');
    expect(skud.parseStamp('27.08.2026 0:00:55').time).toBe('00:00:55');
  });

  test('parseStamp не ловит подвал «Страница 47 из 47» и пустые строки', () => {
    expect(skud.parseStamp('')).toBeNull();
    expect(skud.parseStamp('Страница 47 из 47')).toBeNull();
    expect(skud.parseStamp('03.11.2026 14:17:47')).not.toBeNull(); // дата печати — валидная дата
  });

  test('parsePersonHeader снимает «(таб.№)» и лишние пробелы', () => {
    expect(skud.parsePersonHeader('Тумаева Виктория Анатольевна (таб.№)'))
      .toBe('Тумаева Виктория Анатольевна');
    // в отчёте встречается двойной пробел перед маркером
    expect(skud.parsePersonHeader('Вилявисенсио-Мятов Хосе Александр  (таб.№)'))
      .toBe('Вилявисенсио-Мятов Хосе Александр');
  });

  test('parsePersonHeader не считает человеком шапку и обычные строки', () => {
    expect(skud.parsePersonHeader('Дата Время')).toBeNull();
    expect(skud.parsePersonHeader('Отчет "события"')).toBeNull();
    expect(skud.parsePersonHeader('')).toBeNull();
  });

  test('шапка периода читается из второй строки', () => {
    const rows = [['Отчет "события"'], ['период c 26.10.2026 00:00 по 01.11.2026 23:59']];
    expect(skud.parsePeriodHeader(rows)).toEqual({ from: '2026-10-26', to: '2026-11-01' });
  });
});

describe('skud-xls: бинарное состояние (два считывателя на одном проёме)', () => {
  test('вход → вход подряд: второй вход отбрасывается', () => {
    const out = skud.collapseState([
      { ts: 1, direction: 'вход' },
      { ts: 2, direction: 'вход' },
      { ts: 3, direction: 'выход' }
    ]);
    expect(out.map((e) => e.ts)).toEqual([1, 3]);
  });

  test('collapseState: выход при «уже снаружи» отбрасывается (без правил дня)', () => {
    const out = skud.collapseState([
      { ts: 1, direction: 'выход' },
      { ts: 2, direction: 'вход' },
      { ts: 3, direction: 'выход' },
      { ts: 4, direction: 'выход' }
    ]);
    expect(out.map((e) => e.ts)).toEqual([2, 3]);
  });
});

describe('skud-xls: computeDayPresence (забытые входы/выходы)', () => {
  const t = (h, m, s = 0) => Date.UTC(2026, 9, 30, h, m, s); // 30.10.2026

  test('первый выход дня = вход (кейс Андросов 14.10)', () => {
    // 10:34 выход, 10:38 вход, … 11:37 выход → старт с 10:34, не отбрасываем утро целиком
    const evs = [
      { ts: Date.UTC(2026, 9, 14, 10, 34, 14), direction: 'выход', time: '10:34:14' },
      { ts: Date.UTC(2026, 9, 14, 10, 38, 28), direction: 'вход', time: '10:38:28' },
      { ts: Date.UTC(2026, 9, 14, 11, 7, 12), direction: 'выход', time: '11:07:12' },
      { ts: Date.UTC(2026, 9, 14, 11, 8, 41), direction: 'вход', time: '11:08:41' },
      { ts: Date.UTC(2026, 9, 14, 11, 15, 9), direction: 'выход', time: '11:15:09' },
      { ts: Date.UTC(2026, 9, 14, 11, 16, 38), direction: 'вход', time: '11:16:38' },
      { ts: Date.UTC(2026, 9, 14, 11, 37, 56), direction: 'выход', time: '11:37:56' }
    ];
    const r = skud.computeDayPresence(evs, { dayIso: '2026-10-14', mergeGapMin: 60 });
    expect(r.firstIn.assumed_entry).toBe(true);
    expect(r.minutes).toBe(64); // 10:34–11:37
    expect(r.openEnded).toBe(false);
  });

  test('сиротский выход ≤3 ч дотягивает до последнего (кейс 30.10)', () => {
    const evs = [
      { ts: t(13, 27, 31), direction: 'выход', time: '13:27:31' },
      { ts: t(13, 29, 33), direction: 'вход', time: '13:29:33' },
      { ts: t(15, 55, 53), direction: 'выход', time: '15:55:53' },
      { ts: t(15, 59, 4), direction: 'вход', time: '15:59:04' },
      { ts: t(15, 59, 15), direction: 'выход', time: '15:59:15' },
      { ts: t(17, 27, 17), direction: 'выход', time: '17:27:17' }
    ];
    const r = skud.computeDayPresence(evs, { dayIso: '2026-10-30', mergeGapMin: 60 });
    // 13:27–17:27 = 240 мин (сирота 15:59→17:27 ≈ 88 мин ≤ 180)
    expect(r.minutes).toBe(240);
    expect(r.lastOut.ts).toBe(t(17, 27, 17));
  });

  test('сиротский выход >3 ч не дотягиваем', () => {
    const evs = [
      { ts: t(10, 0, 0), direction: 'вход' },
      { ts: t(12, 0, 0), direction: 'выход' },
      { ts: t(16, 0, 0), direction: 'выход' } // 4 ч после выхода
    ];
    const r = skud.computeDayPresence(evs, { dayIso: '2026-10-30', mergeGapMin: 60, orphanExtendMin: 180 });
    expect(r.minutes).toBe(120); // только 10:00–12:00
    expect(r.lastOut.ts).toBe(t(12, 0, 0));
  });

  test('незакрытый вход закрывается в 18:00', () => {
    const evs = [
      { ts: t(10, 0, 0), direction: 'вход', time: '10:00:00' }
    ];
    const r = skud.computeDayPresence(evs, { dayIso: '2026-10-30', mergeGapMin: 60 });
    expect(r.openEnded).toBe(true);
    expect(r.minutes).toBe(480); // 10:00–18:00
    expect(r.lastOut.assumed_close).toBe('day_close_18');
  });

  test('незакрытый вход + ночной выход до 06:00 след.дня', () => {
    const evs = [
      { ts: t(20, 0, 0), direction: 'вход', time: '20:00:00' }
    ];
    const early = [{ ts: Date.UTC(2026, 9, 31, 1, 30, 0), direction: 'выход', time: '01:30:00' }];
    const r = skud.computeDayPresence(evs, {
      dayIso: '2026-10-30',
      mergeGapMin: 60,
      nextDayEarlyExits: early
    });
    expect(r.openEnded).toBe(true);
    expect(r.consumedNextEarly.ts).toBe(early[0].ts);
    expect(r.minutes).toBe(330); // 20:00–01:30 = 5.5 ч
  });

  test('isNextCalendarDay: пт→пн не считается «следующим днём»', () => {
    expect(skud.isNextCalendarDay('2026-11-06', '2026-11-07')).toBe(true);
    expect(skud.isNextCalendarDay('2026-11-06', '2026-11-09')).toBe(false);
    expect(skud.addDaysIso('2026-11-06', 1)).toBe('2026-11-07');
  });

  test('дыра в проходах (пт→пн) не даёт 72ч: закрываем в 18:00', () => {    // Как Аурелия: вход 06.11 05:37, следующий «выход» только 09.11 05:58.
    // Раньше nextIso=09.11 подставлялся как early exit → 72:21.
    const byDate = new Map([
      ['2026-11-06', [{ ts: Date.UTC(2026, 10, 6, 5, 37, 39), direction: 'вход', time: '05:37:39' }]],
      ['2026-11-09', [
        { ts: Date.UTC(2026, 10, 9, 5, 55, 44), direction: 'вход', time: '05:55:44' },
        { ts: Date.UTC(2026, 10, 9, 5, 58, 47), direction: 'выход', time: '05:58:47' }
      ]]
    ]);
    const dates = [...byDate.keys()].sort();
    const iso = dates[0];
    const nextIso = dates[1];
    const nextIsCalendar = skud.isNextCalendarDay(iso, nextIso);
    expect(nextIsCalendar).toBe(false);
    const nextDayEarlyExits = nextIsCalendar
      ? (byDate.get(nextIso) || []).filter((e) => e.direction === 'выход' && new Date(e.ts).getUTCHours() < 6)
      : [];
    const r = skud.computeDayPresence(byDate.get(iso), {
      dayIso: iso,
      mergeGapMin: 60,
      nextDayEarlyExits
    });
    expect(r.minutes).toBe(742); // 05:37:39–18:00:00
    expect(r.minutes).toBeLessThan(24 * 60);
    expect(r.lastOut.assumed_close).toBe('day_close_18');
  });

  test('режим «прочих»: незакрытый вход обрывается через 6 ч и помечается auto_after_hours', () => {
    // Уборка: пришла 05:37, карту на выходе не приложила.
    // Не тянем до 18:00 и до следующего дня — ровно 6 часов + явный признак.
    const evs = [{ ts: Date.UTC(2026, 10, 6, 5, 37, 39), direction: 'вход', time: '05:37:39' }];
    const r = skud.computeDayPresence(evs, {
      dayIso: '2026-11-06',
      mergeGapMin: 60,
      openCloseAfterMin: 6 * 60
    });
    expect(r.minutes).toBe(360);
    expect(r.openEnded).toBe(true);
    expect(r.lastOut.assumed_close).toBe('auto_after_hours');
    expect(r.lastOut.time).toBe('11:37:39');
  });

  test('режим «прочих» игнорирует ночной выход за потолком смены (24 ч → 6 ч)', () => {
    // 02.09 Аурелия: вход 05:41, «выход» 05:51 СЛЕДУЮЩЕГО дня = 1450 мин.
    // Без потолка это 24 часа; с потолком — 6 часов и пометка «система».
    const evs = [{ ts: Date.UTC(2026, 8, 2, 5, 41, 19), direction: 'вход', time: '05:41:19' }];
    const early = [{ ts: Date.UTC(2026, 8, 3, 5, 51, 17), direction: 'выход' }];
    const r = skud.computeDayPresence(evs, {
      dayIso: '2026-09-02',
      mergeGapMin: 60,
      nextDayEarlyExits: early,
      openCloseAfterMin: 6 * 60
    });
    expect(r.minutes).toBe(360);
    expect(r.consumedNextEarly).toBeNull();
    expect(r.lastOut.assumed_close).toBe('auto_after_hours');
  });

  test('обычный сотрудник по-прежнему закрывается ночным выходом (правило не сломано)', () => {
    const evs = [{ ts: Date.UTC(2026, 8, 2, 5, 41, 19), direction: 'вход', time: '05:41:19' }];
    const early = [{ ts: Date.UTC(2026, 8, 3, 5, 51, 17), direction: 'выход' }];
    const r = skud.computeDayPresence(evs, {
      dayIso: '2026-09-02',
      mergeGapMin: 60,
      nextDayEarlyExits: early
    });
    expect(r.minutes).toBe(1450);
    expect(r.lastOut.assumed_close).toBe('next_early_exit');
  });
});

describe('skud-xls: интервалы и склейка', () => {
  test('разрыв меньше порога склеивается, больше — нет', () => {
    const events = [
      { ts: Date.UTC(2026, 9, 26, 10, 0), direction: 'вход' },
      { ts: Date.UTC(2026, 9, 26, 11, 0), direction: 'выход' },
      { ts: Date.UTC(2026, 9, 26, 11, 30), direction: 'вход' },  // разрыв 30 мин
      { ts: Date.UTC(2026, 9, 26, 12, 30), direction: 'выход' }
    ];
    // порог 60 мин → два интервала сливаются в один: 10:00–12:30 = 150 мин
    expect(skud.buildIntervals(events, 60).segments[0].minutes).toBe(150);
    // порог 10 мин → остаются два интервала: 60 + 60 = 120 мин
    const strict = skud.buildIntervals(events, 10);
    expect(strict.segments.length).toBe(2);
    expect(strict.segments.reduce((s, x) => s + x.minutes, 0)).toBe(120);
  });

  test('вход без выхода закрывается последним событием дня и помечается openEnded', () => {
    const events = [
      { ts: Date.UTC(2026, 9, 26, 10, 0), direction: 'вход' },
      { ts: Date.UTC(2026, 9, 26, 10, 30), direction: 'вход' } // второй вход, не выход
    ];
    const r = skud.buildIntervals(events, 60);
    expect(r.openEnded).toBe(true);
    expect(r.segments.length).toBe(1);
    expect(r.segments[0].minutes).toBe(30);
  });
});

describe('skud-xls: реальный отчёт за 26.10–01.11.2026', () => {
  let parsed;
  beforeAll(() => {
    parsed = skud.parseBuffer(fixtureBuffer(), { mergeGapMin: 60 });
  });

  test('период и число людей', () => {
    expect(parsed.periodFrom).toBe('2026-10-26');
    expect(parsed.periodTo).toBe('2026-11-01');
    expect(parsed.people.length).toBe(20);
  });

  test('технические дубли «проход» не удваивают часы', () => {
    // Проверяем именно парсер, а не содержимое skud_punches: «проход» до записи
    // в БД не доходит (он отбрасывается раньше), поэтому смотреть надо на
    // rowsUsed против rowsTotal — но это косвенно. Здесь прямая проверка:
    // одна и та же пара «доступ разрешен» + «проход» даёт ОДИН интервал.
    const rows = [
      ['', 'Иванов Иван Иванович (таб.№)'],
      ['', '26.10.2026 09:00:00', 'доступ разрешен', '', '', 'вход', '6 этаж (A)'],
      ['', '26.10.2026 09:00:02', 'проход', '', '', 'вход', '6 этаж (A)'],
      ['', '26.10.2026 18:00:00', 'доступ разрешен', '', '', 'выход', '6 этаж (A)'],
      ['', '26.10.2026 18:00:02', 'проход', '', '', 'выход', '6 этаж (A)']
    ];
    const parsed = skud.parseRows(rows, { mergeGapMin: 60 });
    const day = parsed.people[0].days[0];
    // 09:00–18:00 = 540 минут, а не 1080 и не 1080+2
    expect(day.minutes).toBe(540);
    expect(day.segments.length).toBe(1);
    // Технические «проход» не должны попасть в доказательную базу как
    // отдельные прохождения.
    expect(day.punches.length).toBe(2);
    expect(day.punches.every((p) => p.event !== 'проход')).toBe(true);
  });

  test('в реальном отчёте строк с событием «проход» в punch-ах нет', () => {
    // В исходном файле «проход» ~1190 строк, но в punches их быть не должно.
    for (const person of parsed.people) {
      for (const day of person.days) {
        for (const p of day.punches) {
          expect(String(p.event).toLowerCase()).not.toBe('проход');
        }
      }
    }
  });

  test('Тумаева 26.10 = 7:88 ч (10:23–14:25 + 15:48–19:41, обеденный разрыв 83 мин не склеиваем)', () => {
    const p = parsed.people.find((x) => x.rawName.includes('Тумаева'));
    const day = p.days.find((d) => d.date === '2026-10-26');
    // 242 + 233 = 475 мин = 7 ч 55 мин
    expect(day.minutes).toBe(475);
    expect(day.segments.length).toBe(2);
    expect(day.openEnded).toBe(false);
  });

  test('Тумаева за неделю = 24.49 ч (3 дня)', () => {
    const p = parsed.people.find((x) => x.rawName.includes('Тумаева'));
    const total = p.days.reduce((s, d) => s + d.minutes, 0);
    expect(Math.round(total / 60)).toBe(24);
    expect(p.days.length).toBe(3);
  });

  test('Зубань за неделю ≈ 42.5 ч (5 дней) — эталон текущего парсера (фикстура 26.10–01.11)', () => {
    const p = parsed.people.find((x) => x.rawName.includes('Зубань'));
    const total = p.days.reduce((s, d) => s + d.minutes, 0);
    expect(Math.round(total / 60)).toBe(43);
    expect(p.days.length).toBe(5);
    expect(total).toBe(2552);
  });

  test('дни с незакрытым входом помечены (Данилова — все 5 дней)', () => {
    const p = parsed.people.find((x) => x.rawName.includes('Данилова'));
    const openDays = p.days.filter((d) => d.openEnded);
    expect(openDays.length).toBe(5);
  });

  test('«неизвестный ключ» не попадает в расчёт часов (Ермошин — 5 событий)', () => {
    const p = parsed.people.find((x) => x.rawName.includes('Ермошин'));
    expect(p).toBeTruthy();
    expect(p.skippedEvents).toBe(5);
    expect(p.days.length).toBe(0);
  });

  test('в отчёте есть люди без аккаунта CRM — они возвращаются парсером отдельно', () => {
    const names = parsed.people.map((p) => p.rawName);
    expect(names).toContain('Айти Константин');
    expect(names).toContain('Аурелия Уборка');
  });

  test('sha256 считается от исходного файла и стабилен', () => {
    const again = skud.parseBuffer(fixtureBuffer(), { mergeGapMin: 60 });
    expect(again.sha256).toBe(parsed.sha256);
    expect(parsed.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('skud-xls: устойчивость', () => {
  test('пустой файл — понятная ошибка', () => {
    expect(() => skud.parseBuffer(Buffer.alloc(0))).toThrow(/Пустой файл/);
  });

  test('не отчёт СКУД — понятная ошибка, а не пустой результат', () => {
    const XLSX = require('xlsx');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Просто', 'таблица'], [1, 2]]), 'Лист1');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    expect(() => skud.parseBuffer(buf)).toThrow(/Не найдено ни одного сотрудника/);
  });

  test('looksLikeSkudRows распознаёт шапку отчёта', () => {
    const rows = [['Отчет "события"'], ['период c 26.10.2026 00:00 по 01.11.2026 23:59']];
    expect(skud.looksLikeSkudRows(rows)).toBe(true);
    expect(skud.looksLikeSkudRows([['Счёт на оплату'], ['ИНН 1234']])).toBe(false);
  });
});
