/**
 * Тест крона «не указан объект» (V512).
 *
 * Проверяем главное — ГРАНИЦЫ ОКНА: заказчик прямо сказал «по старым не
 * отправляй, только по новым». Если окно сломать, в первый же прогон улетят
 * письма по всем старым долгам реестра.
 *
 * Запуск: node tests/no-object-reminder-cron.test.js
 */
const assert = require('assert');

const cron = require('../src/services/no-object-reminder-cron');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' — ' + e.message); }
}

console.log('[1] окно 72 часа');

check('HOURS_BEFORE = 72', () => {
  assert.strictEqual(cron.HOURS_BEFORE, 72);
});

check('ширина окна сутки (защита от пропущенного прогона)', () => {
  assert.strictEqual(cron.LOOKBACK, 24);
});

console.log('\n[2] SQL-запрос: границы и фильтры');

/** Перехватываем SQL, чтобы проверить условия, не имея БД. */
function captureSql() {
  const calls = [];
  const db = {
    query: async (sql, params) => { calls.push({ sql: String(sql), params }); return { rows: [] }; },
  };
  return { db, calls };
}

(async () => {
  const { db, calls } = captureSql();
  await cron.findDue(db);
  const q = calls[0] || { sql: '', params: [] };

  check('окно задано через BETWEEN двух границ', () => {
    assert.ok(/created_at BETWEEN/i.test(q.sql), 'нет BETWEEN по created_at');
  });

  check('верхняя граница — не раньше 72 ч', () => {
    assert.strictEqual(String(q.params[1]), '72');
  });

  check('нижняя граница — не позже 96 ч (72+24)', () => {
    assert.strictEqual(String(q.params[0]), '96');
  });

  check('фильтр «нет объекта» через work_id IS NULL', () => {
    assert.ok(/d\.work_id IS NULL/i.test(q.sql));
  });

  check('только входящие счета, не заявки', () => {
    assert.ok(/d\.dir = 'in'/i.test(q.sql));
    assert.ok(/package_type/.test(q.sql));
  });

  check('не удалённые', () => {
    assert.ok(/deleted_at IS NULL/i.test(q.sql));
  });

  check('антидубль через doc_no_object_reminder', () => {
    assert.ok(/doc_no_object_reminder/i.test(q.sql), 'нет проверки отметки');
    assert.ok(/NOT EXISTS/i.test(q.sql), 'нет NOT EXISTS');
  });

  check('получатель — ОТВЕТСТВЕННЫЙ, а не автор записи', () => {
    // ДЕФЕКТ 22.11.2026: «Гужва → Андросову, это Тумаева. Тумаева ответственный».
    // Крон брал created_by; у счёта 2282 автор — «Администратор системы»
    // (запись создана скриптом), а doc_owner_id — Тумаева.
    assert.ok(/COALESCE\(d\.doc_owner_id,\s*d\.pm_id,\s*d\.created_by\)/i.test(q.sql),
      'нет COALESCE(doc_owner_id, pm_id, created_by) — адресатом станет случайный автор');
    assert.ok(/AS recipient_email/i.test(q.sql), 'нет recipient_email');
    assert.ok(!/AS initiator_email/i.test(q.sql), 'осталось старое initiator_email');
  });

  check('есть LIMIT — крон не завалит почту пачкой', () => {
    assert.ok(/LIMIT \d+/i.test(q.sql));
  });

  console.log('\n[3] письмо');

  const d = {
    id: 2263, invoice_number: '169000-076360/2035', invoice_date: '2026-11-18',
    counterparty_name: 'ООО "ЛЕ МОНЛИД"', amount_gross: 34451,
    recipient_name: 'Морозов Иван', recipient_email: 'i.morozov@asgard-service.com',
  };
  const letter = cron.buildLetter(d, 'office@asgard-service.com');

  check('в теме есть номер счёта и контрагент', () => {
    assert.ok(letter.subject.includes('169000-076360/2035'));
    assert.ok(letter.subject.includes('ЛЕ МОНЛИД'));
  });

  check('в тексте есть сумма и адрес карточки', () => {
    assert.ok(/34\s?451/.test(letter.text), 'нет суммы');
    assert.ok(letter.text.includes('#2263'), 'нет ссылки на строку');
  });

  check('текст говорит, что делать', () => {
    assert.ok(/выбрать работу/i.test(letter.text));
    assert.ok(/комментарии/i.test(letter.text), 'нет выхода для «вне объекта»');
  });

  check('обращение по имени инициатора', () => {
    assert.ok(letter.text.startsWith('Морозов Иван'), 'нет обращения по имени');
  });

  check('без копии — без упоминания копии', () => {
    const solo = cron.buildLetter(d, null);
    assert.ok(!/Копия/i.test(solo.text), 'упоминает копию, хотя её нет');
  });

  console.log('\n[4] получатели');

  check('Cc берётся из env, если задан', async () => {
    // проверяется вызовом ниже
  });

  const old = process.env.NO_OBJECT_CC;
  process.env.NO_OBJECT_CC = 'test-office@example.com';
  const cc = await cron.resolveOfficeEmail({ query: async () => ({ rows: [] }) });
  if (old === undefined) delete process.env.NO_OBJECT_CC;
  else process.env.NO_OBJECT_CC = old;
  check('resolveOfficeEmail уважает NO_OBJECT_CC', () => {
    assert.strictEqual(cc, 'test-office@example.com');
  });

  console.log('\n[5] отправка: пропуски и отметки');

  // База всегда отдаёт офис; env-переопределение снимаем перед этим блоком,
  // иначе он перебьёт «офис из БД» в последующих кейсах.
  delete process.env.NO_OBJECT_CC;

  // Счёт без автора и без офиса — пропускаем, а не падаем
  const noOne = {
    query: async (sql) => {
      if (/FROM doc_registry/.test(sql)) {
        return { rows: [{ id: 1, invoice_number: 'X', invoice_date: '2026-11-20', counterparty_name: 'Y', amount_gross: 100, recipient_email: null }] };
      }
      if (/OFFICE_MANAGER/.test(sql)) return { rows: [] };
      return { rows: [] };
    },
  };
  const r1 = await cron.tick(noOne, { sendFn: async () => ({ ok: true }), log: { info() {} } });
  check('без автора и без офиса — пропуск, не падение', () => {
    assert.strictEqual(r1.errors.length, 0, 'не должно быть ошибок: ' + r1.errors.join('; '));
    assert.strictEqual(r1.sent, 0);
    assert.strictEqual(r1.skipped, 1);
  });

  // Нет автора, есть офис → уходит офису
  let sentTo = null;
  const officeOnly = {
    query: async (sql) => {
      if (/FROM doc_registry/.test(sql)) {
        return { rows: [{ id: 2, invoice_number: 'Z', invoice_date: '2026-11-20', counterparty_name: 'W', amount_gross: 200, recipient_email: null }] };
      }
      if (/OFFICE_MANAGER/.test(sql)) return { rows: [{ email: 'office@x.ru' }] };
      return { rows: [] };
    },
  };
  const r2 = await cron.tick(officeOnly, {
    sendFn: async (db, mo) => { sentTo = mo; return { ok: true }; },
    log: { info() {} },
  });
  check('без автора письмо уходит офис-менеджеру', () => {
    assert.strictEqual(r2.sent, 1);
    assert.strictEqual(sentTo.to, 'office@x.ru');
    assert.strictEqual(sentTo.cc, null);
  });

  // Инициатор + офис → To инициатор, Cc офис
  let sentTo2 = null;
  const withBoth = {
    query: async (sql) => {
      if (/FROM doc_registry/.test(sql)) {
        return { rows: [{ id: 3, invoice_number: 'Q', invoice_date: '2026-11-20', counterparty_name: 'R',
            amount_gross: 300, recipient_email: 'i@x.ru', recipient_name: 'Иван' }] };
      }
      if (/OFFICE_MANAGER/.test(sql)) return { rows: [{ email: 'office@x.ru' }] };
      return { rows: [] };
    },
  };
  const r3 = await cron.tick(withBoth, {
    sendFn: async (db, mo) => { sentTo2 = mo; return { ok: true }; },
    log: { info() {} },
  });
  check('инициатор в To, офис в Cc', () => {
    assert.strictEqual(sentTo2.to, 'i@x.ru');
    assert.strictEqual(sentTo2.cc, 'office@x.ru');
  });

  // Если офис совпал с инициатором — не дублируем в Cc
  let sentTo3 = null;
  const sameAddr = {
    query: async (sql) => {
      if (/FROM doc_registry/.test(sql)) {
        return { rows: [{ id: 4, invoice_number: 'S', invoice_date: '2026-11-20', counterparty_name: 'T',
            amount_gross: 400, recipient_email: 'same@x.ru', recipient_name: 'Пётр' }] };
      }
      if (/OFFICE_MANAGER/.test(sql)) return { rows: [{ email: 'same@x.ru' }] };
      return { rows: [] };
    },
  };
  await cron.tick(sameAddr, {
    sendFn: async (db, mo) => { sentTo3 = mo; return { ok: true }; },
    log: { info() {} },
  });
  check('Cс не дублирует To', () => {
    assert.strictEqual(sentTo3.cc, null);
  });

  // Ошибка отправки не должна валить прогон
  const failing = {
    query: async (sql) => {
      if (/FROM doc_registry/.test(sql)) {
        return { rows: [{ id: 5, invoice_number: 'U', invoice_date: '2026-11-20', counterparty_name: 'V',
            amount_gross: 500, recipient_email: 'a@x.ru', recipient_name: 'А' }] };
      }
      if (/OFFICE_MANAGER/.test(sql)) return { rows: [{ email: 'b@x.ru' }] };
      return { rows: [] };
    },
  };
  const r5 = await cron.tick(failing, {
    sendFn: async () => { throw new Error('SMTP down'); },
    log: { info() {} },
  });
  check('сбой SMTP — в errors, прогон не падает', () => {
    assert.strictEqual(r5.sent, 0);
    assert.strictEqual(r5.errors.length, 1);
    assert.ok(/SMTP down/.test(r5.errors[0]));
  });

  console.log(`\nИТОГ: PASS ${pass}, FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})();
