'use strict';

/**
 * Связь общего табеля с графиком офиса + новые статусы «мед»/«ож».
 *
 * Решения 17.11.2026:
 *   - смена/дорога/склад/медосмотр → рабочий день 8 ч (база)
 *   - ожидание → только СРМ, без СРМ ноль, день ВНЕ нормы
 *   - табель заполняет только пустые дни, ручная отметка главнее
 */

const oh = require('../../src/services/office-hours');

const base = {
  officeMinutes: 0,
  crmMinutes: 0,
  crmSessions: [],
  officeSegments: [],
  crmHasData: false,
  skudMissing: false,
  normMinutes: 480,
  crmActivitySince: '2026-11-04'
};

describe('табель → график: маппинг отметок', () => {
  test('смена (day/night/half) → объект', () => {
    for (const m of ['day', 'night', 'half']) {
      expect(oh.tabelMarkToStatus(m)).toBe('об');
    }
  });

  test('дорога и переезды → командировка', () => {
    for (const m of ['travel', 'road', 'ship', 'helicopter']) {
      expect(oh.tabelMarkToStatus(m)).toBe('км');
    }
  });

  test('склад → склад, медосмотр → мед, ожидание → ож', () => {
    expect(oh.tabelMarkToStatus('warehouse')).toBe('ск');
    expect(oh.tabelMarkToStatus('medical')).toBe('мед');
    expect(oh.tabelMarkToStatus('waiting')).toBe('ож');
  });

  test('remote/training/office из табеля', () => {
    expect(oh.tabelMarkToStatus('remote')).toBe('уд');
    expect(oh.tabelMarkToStatus('training')).toBe('уч');
    expect(oh.tabelMarkToStatus('office')).toBe('оф');
  });

  test('регистр и пробелы не важны', () => {
    expect(oh.tabelMarkToStatus('  DAY  ')).toBe('об');
    expect(oh.tabelMarkToStatus('Medical')).toBe('мед');
  });

  test('неизвестная отметка не угадывается', () => {
    expect(oh.tabelMarkToStatus('vacation')).toBeNull();
    expect(oh.tabelMarkToStatus('')).toBeNull();
    expect(oh.tabelMarkToStatus(null)).toBeNull();
  });
});

describe('статус «мед» (медосмотр): рабочее время', () => {
  test('без СРМ зачитывается базовой нормой', () => {
    const r = oh.creditDay({ ...base, date: '2026-11-10', statusCode: 'мед' });
    expect(r.source).toBe('presence');
    expect(r.credited_minutes).toBe(480);
    expect(r.counts_in_norm).toBe(true);
  });

  test('СРМ больше нормы → берётся СРМ', () => {
    const r = oh.creditDay({
      ...base, date: '2026-11-10', statusCode: 'мед',
      crmMinutes: 600, crmSessions: [{ from: '09:00', to: '18:59', minutes: 600 }]
    });
    expect(r.source).toBe('presence_crm');
    expect(r.credited_minutes).toBe(600);
  });

  test('входит в PRESENCE_STATUSES и CRM_STATUSES', () => {
    expect(oh.PRESENCE_STATUSES.has('мед')).toBe(true);
    expect(oh.CRM_STATUSES.has('мед')).toBe(true);
  });
});

describe('статус «ож» (ожидание): не рабочее время', () => {
  test('без активности — ноль и день ВНЕ нормы', () => {
    const r = oh.creditDay({ ...base, date: '2026-11-10', statusCode: 'ож' });
    expect(r.source).toBe('waiting');
    expect(r.credited_minutes).toBe(0);
    // Ожидание не должно создавать недоработку: человека туда отправили.
    expect(r.counts_in_norm).toBe(false);
  });

  test('с активностью в СРМ — засчитывается только СРМ', () => {
    const r = oh.creditDay({
      ...base, date: '2026-11-10', statusCode: 'ож',
      crmMinutes: 120, crmSessions: [{ from: '10:00', to: '11:59', minutes: 120 }]
    });
    expect(r.source).toBe('crm');
    expect(r.credited_minutes).toBe(120);
    expect(r.counts_in_norm).toBe(false);
  });

  test('в EXCLUDED_STATUSES — как отпуск', () => {
    expect(oh.EXCLUDED_STATUSES.has('ож')).toBe(true);
  });
});

describe('правки табеля уважают ручную отметку', () => {
  test('ожидание не раздувает норму в своде', () => {
    const days = [
      oh.creditDay({ ...base, date: '2026-11-09', statusCode: 'ож' }),
      oh.creditDay({ ...base, date: '2026-11-10', statusCode: 'об' })
    ];
    const s = oh.summarizeDays(days);
    // Только 10.11 попал в норму: ожидание выпало.
    expect(s.norm_minutes).toBe(480);
    expect(s.days_counted).toBe(1);
    expect(s.credited_minutes).toBe(480);
  });

  test('медосмотр и объект в одном месяце складываются', () => {
    const days = [
      oh.creditDay({ ...base, date: '2026-11-09', statusCode: 'мед' }),
      oh.creditDay({ ...base, date: '2026-11-10', statusCode: 'об' })
    ];
    const s = oh.summarizeDays(days);
    expect(s.norm_minutes).toBe(960);
    expect(s.credited_minutes).toBe(960);
    expect(s.delta_hours).toBe(0);
  });
});
