'use strict';
/**
 * Тест: допсоглашение ложится в карточку договора, а не теряется.
 *
 * Дефект 25.11.2026 (Д. Путков, «Безопасность Труда»):
 *   «Письма под ОБС. Проблема: клипает одно и то же письмо, но разные номера
 *    в шапке делает как нужно» + «доп соглашение ... система почему то
 *    к одной строке сразу все прикрипила».
 *
 * Что проверяем:
 *   1. Классификатор узнаёт допсоглашение по имени файла (kind='addendum'),
 *      а не отдаёт `other` (из-за `other` файл падал в `not_invoice` и терялся).
 *   2. Скан без текста привязывается к договору-родителю из ТОГО ЖЕ письма
 *      (Пираев шлёт «Договор + Допсоглашение» одной пачкой).
 *   3. Файл ДОБАВЛЯЕТСЯ к уже существующему скану, а не выбрасывается
 *      (раньше COALESCE молча съедал второй файл).
 *   4. Повторная привязка того же файла не создаёт дубль.
 *   5. Без договора-родителя файл НЕ создаёт мусорный договор.
 *
 * Запуск: node tests/contract-addendum.test.js
 */
const assert = require('assert');

let pass = 0;
let fail = 0;
const fails = [];
function ok(name, fn) {
  try { fn(); console.log('  PASS ' + name); pass++; }
  catch (e) { console.log('  FAIL ' + name + ' — ' + e.message); fails.push(name); fail++; }
}
async function okAsync(name, fn) {
  try { await fn(); console.log('  PASS ' + name); pass++; }
  catch (e) { console.log('  FAIL ' + name + ' — ' + e.message); fails.push(name); fail++; }
}

function fakeDb() {
  const state = { contracts: new Map(), intake: [] };
  state.contracts.set(228, {
    id: 228, number: '12.03/1339', counterparty_name: 'ООО «Безопасность Труда»',
    customer_inn: '3017052355', file_path: 'uploads/mail/x/Договор _12.03_1339 от 12.03.25.pdf',
    file_url: 'uploads/mail/x/Договор _12.03_1339 от 12.03.25.pdf',
    is_active: true, attachments: [],
  });
  state.contracts.get(228).attachments = [{
    name: 'Договор _12.03_1339 от 12.03.25.pdf',
    path: state.contracts.get(228).file_path, kind: 'scan',
  }];

  const db = {
    _state: state,
    async query(sql, params) {
      // UPDATE contracts SET attachments = ...
      if (/UPDATE contracts[\s\S]*attachments = CASE/i.test(sql)) {
        const [id, path, , fileName, kind] = params;
        const c = state.contracts.get(id);
        if (!c) return { rows: [] };
        // Дедуп ТОЛЬКО по пути (как в реальном SQL после правки 25.11.2026).
        const dup = (c.attachments || []).some((a) => a.path === path);
        if (!dup) {
          c.attachments = c.attachments || [];
          c.attachments.push({ name: fileName, path, kind });
        }
        c.file_path = c.file_path || path;
        return { rows: [{ attachments: c.attachments }] };
      }
      // SELECT договора, привязанного в этом письме
      if (/FROM doc_email_intake i[\s\S]*JOIN contracts c/i.test(sql)) {
        const emailId = params[0];
        const ids = state.intake
          .filter((r) => r.email_id === emailId && /^contract_(attached|exists|created)/.test(r.error || ''))
          .map((r) => Number(String(r.error).replace(/\D/g, '')))
          .filter((n) => state.contracts.has(n));
        const uniq = [...new Set(ids)];
        return { rows: uniq.map((id) => state.contracts.get(id)) };
      }
      // SELECT договора по ИНН (после правки: regexp_replace по customer_inn
      // либо counterparty_id::text IN (SELECT s.id::text FROM suppliers))
      if (/regexp_replace\(COALESCE\(ct\.customer_inn/i.test(sql)) {
        const inn = params[0];
        const rows = [...state.contracts.values()].filter((c) => {
          if (!c.is_active) return false;
          const cInn = String(c.customer_inn || '').replace(/\D/g, '');
          return cInn === inn;
        });
        return { rows: rows.slice(0, 3) };
      }
      return { rows: [] };
    },
  };
  return db;
}

(async () => {
  const { classifyDocument } = require('../src/services/doc-classifier');
  const { ensureContractFromDocument, attachFileToContract, resolveAddendumParent } =
    require('../src/services/contract-from-document');

  console.log('\n1. Классификатор узнаёт допсоглашение по имени');
  ok('«Допсоглашение _2.jpg» → addendum', () => {
    const r = classifyDocument('', { fileName: 'Допсоглашение _2.jpg' });
    assert.strictEqual(r.kind, 'addendum', 'получили ' + r.kind);
    assert.strictEqual(r.is_invoice, false);
  });
  ok('«4. Доп.Согл _4.pdf» → addendum', () => {
    const r = classifyDocument('', { fileName: '4. Доп.Согл _4.pdf' });
    assert.strictEqual(r.kind, 'addendum', 'получили ' + r.kind);
  });
  ok('«Дополнительное соглашение №3.pdf» → addendum', () => {
    const r = classifyDocument('', { fileName: 'Дополнительное соглашение №3.pdf' });
    assert.strictEqual(r.kind, 'addendum', 'получили ' + r.kind);
  });
  ok('«Договор _12.03_1339 от 12.03.25.pdf» → contract (не путаем)', () => {
    // У договора текстовый слой есть (на проде 14 865 символов) — проверяем
    // по реальному пути, а не по имени.
    const body = 'ДОГОВОР № 12.03/1339\nг. Киров\n'
      + 'ООО «Асгард-Сервис» и ООО «Безопасность Труда» заключили настоящий договор '
      + 'на оказание услуг по чистке теплообменников. Стоимость работ 150 000 руб.';
    const r = classifyDocument(body, { fileName: 'Договор _12.03_1339 от 12.03.25.pdf' });
    assert.strictEqual(r.kind, 'contract', 'получили ' + r.kind);
  });
  ok('«Счёт _УТ-2762 от 24.11.2026.pdf» → invoice (не путаем)', () => {
    const r = classifyDocument('Счёт на оплату № УТ-2762 от 24.11.2026, сумма 27137.87 руб.',
      { fileName: 'Счёт _УТ-2762 от 24.11.2026.pdf' });
    assert.strictEqual(r.is_invoice, true);
  });

  console.log('\n2. Скан без текста привязывается к договору из того же письма');
  await okAsync('допник (0 символов OCR) → вложения договора #228', async () => {
    const db = fakeDb();
    db._state.intake.push({ email_id: 5799, error: 'contract_attached:scan_attached#228' });
    const res = await ensureContractFromDocument(db, {
      text: '',                            // OCR не дал ни символа
      fileName: 'Допсоглашение _2.jpg',
      filePath: 'uploads/mail/2026-11-25/aaa/Допсоглашение _2.jpg',
      emailId: 5799,
      log: { info() {}, warn() {} },
    });
    assert.strictEqual(res.action, 'attached', 'получили ' + res.action + '/' + res.reason);
    assert.ok(/addendum/.test(res.reason), 'reason=' + res.reason);
    const c = db._state.contracts.get(228);
    assert.strictEqual(c.attachments.length, 2, 'файлов: ' + c.attachments.length);
    assert.strictEqual(c.attachments[1].kind, 'addendum');
    console.log('       → договор #228: ' + c.attachments.map((a) => a.kind).join(' + '));
  });

  await okAsync('скан НЕ создаёт мусорный договор, если родителя нет', async () => {
    const db = fakeDb();
    const res = await ensureContractFromDocument(db, {
      text: '', fileName: 'Допсоглашение _9.jpg',
      filePath: 'uploads/mail/x/Допсоглашение _9.jpg',
      emailId: 99999,                      // письмо без договора
      log: { info() {}, warn() {} },
    });
    assert.strictEqual(res.action, 'skipped', 'получили ' + res.action);
    assert.strictEqual(res.reason, 'addendum_no_parent');
    assert.strictEqual(db._state.contracts.size, 1, 'договоров: ' + db._state.contracts.size);
  });

  await okAsync('допсоглашение С ТЕКСТОМ без родителя тоже НЕ создаёт договор', async () => {
    // Блокирующий дефект по жалобе «а не создавать отдельно»: раньше документ
    // с текстовым слоем доходил до INSERT и заводил дубль в реестре.
    const db = fakeDb();
    const body = 'ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ №2\nк Договору № 99/9999 от 01.01.2026\n'
      + 'Стороны договорились изменить стоимость работ. Сумма 100 000 руб.';
    const res = await ensureContractFromDocument(db, {
      text: body, fileName: 'Допсоглашение _2.pdf',
      filePath: 'uploads/mail/x/Допсоглашение _2.pdf',
      emailId: 88888, log: { info() {}, warn() {} },
    });
    assert.strictEqual(res.action, 'skipped', 'получили ' + res.action + '/' + res.reason);
    assert.strictEqual(res.reason, 'addendum_no_parent');
    assert.strictEqual(db._state.contracts.size, 1, 'договоров: ' + db._state.contracts.size);
  });

  console.log('\n3. Файл добавляется к существующему скану (дефект COALESCE)');
  await okAsync('скан уже есть → допник всё равно добавился', async () => {
    const db = fakeDb();
    const c = db._state.contracts.get(228);
    assert.ok(c.file_path, 'скан должен быть');
    const res = await attachFileToContract(db, {
      contract: c, filePath: 'uploads/mail/x/Допсоглашение _2.jpg',
      fileName: 'Допсоглашение _2.jpg', kind: 'addendum',
      log: { info() {}, warn() {} },
    });
    assert.strictEqual(res.action, 'attached');
    assert.strictEqual(c.attachments.length, 2);
    assert.strictEqual(c.attachments[1].kind, 'addendum', 'второй файл должен быть допником');
  });

  console.log('\n4. Повторная привязка не плодит дубли');
  await okAsync('тот же файл дважды → 2 файла, не 3', async () => {
    const db = fakeDb();
    const c = db._state.contracts.get(228);
    const o = {
      contract: c, filePath: 'uploads/mail/x/Допсоглашение _2.jpg',
      fileName: 'Допсоглашение _2.jpg', kind: 'addendum',
      log: { info() {}, warn() {} },
    };
    await attachFileToContract(db, o);
    await attachFileToContract(db, o);
    assert.strictEqual(c.attachments.length, 2, 'файлов: ' + c.attachments.length);
  });

  await okAsync('РАЗНЫЕ файлы с одинаковым именем → оба сохраняются', async () => {
    // Дефект, найденный верификатором: дедуп по имени молча выбрасывал второй
    // файл и рапортовал успех. Пираев прислал ровно так: ea#1518 и ea#1556.
    const db = fakeDb();
    const c = db._state.contracts.get(228);
    await attachFileToContract(db, {
      contract: c, filePath: 'uploads/mail/2026-11-23/aaa/Допсоглашение _2.jpg',
      fileName: 'Допсоглашение _2.jpg', kind: 'addendum',
      log: { info() {}, warn() {} },
    });
    await attachFileToContract(db, {
      contract: c, filePath: 'uploads/mail/2026-11-25/bbb/Допсоглашение _2.jpg',
      fileName: 'Допсоглашение _2.jpg', kind: 'addendum',
      log: { info() {}, warn() {} },
    });
    assert.strictEqual(c.attachments.length, 3, 'файлов: ' + c.attachments.length);
  });

  console.log('\n5. Резолвер родителя');
  await okAsync('письмо с двумя договорами → null (угадывать нельзя)', async () => {
    const db = fakeDb();
    db._state.contracts.set(300, {
      id: 300, number: 'ДРУГОЙ', customer_inn: '111', file_path: 'f.pdf',
      is_active: true, attachments: [],
    });
    db._state.intake.push({ email_id: 7, error: 'contract_attached:scan_attached#228' });
    db._state.intake.push({ email_id: 7, error: 'contract_attached:scan_attached#300' });
    const r = await resolveAddendumParent(db, { emailId: 7, log: { warn() {} } });
    assert.strictEqual(r, null);
  });
  await okAsync('ровно один договор в письме → он', async () => {
    const db = fakeDb();
    db._state.intake.push({ email_id: 5743, error: 'contract_attached:scan_attached#228' });
    const r = await resolveAddendumParent(db, { emailId: 5743, log: { warn() {} } });
    assert.ok(r && r.contract.id === 228, 'получили ' + JSON.stringify(r && r.contract && r.contract.id));
    assert.strictEqual(r.reason, 'same_email_contract');
  });
  await okAsync('письма нет, но ИНН однозначен → по ИНН', async () => {
    const db = fakeDb();
    const r = await resolveAddendumParent(db, {
      emailId: null, counterpartyInn: '3017052355', log: { warn() {} },
    });
    // emailId=null → выходим сразу; проверяем ветку 2 отдельно
    assert.strictEqual(r, null);
    const r2 = await resolveAddendumParent(db, {
      emailId: 555, counterpartyInn: '3017052355', log: { warn() {} },
    });
    assert.ok(r2 && r2.reason === 'counterparty_inn', 'reason=' + (r2 && r2.reason));
  });

  console.log('\n8. Из номера счёта и допсоглашения договор НЕ создаётся');
  await okAsync('«УТ-2762» → skipped, договор не создан', async () => {
    const { ensureContractFromInvoice } = require('../src/services/contract-auto');
    const db = fakeDb();
    db.query = async (sql) => {
      if (/FROM contracts/i.test(sql)) return { rows: [] };   // ничего не нашли
      return { rows: [] };
    };
    const res = await ensureContractFromInvoice(db, {
      number: 'УТ-2762',
      counterpartyInn: '3017052355',
      counterpartyName: 'ООО "Безопасность Труда"',
    }, { log: { info() {}, warn() {} } });
    assert.strictEqual(res.action, 'skipped', 'получили ' + res.action + '/' + res.reason);
    assert.strictEqual(res.reason, 'looks_like_invoice_number');
  });

  await okAsync('«Заказ клиента №УТ-2577» → skipped', async () => {
    const { ensureContractFromInvoice } = require('../src/services/contract-auto');
    const db = fakeDb();
    db.query = async () => ({ rows: [] });
    const res = await ensureContractFromInvoice(db, {
      number: 'Заказ клиента №УТ-2577',
      counterpartyInn: '3017052355', counterpartyName: 'ООО "Безопасность Труда"',
    }, { log: { info() {}, warn() {} } });
    assert.strictEqual(res.action, 'skipped', 'получили ' + res.action);
    assert.strictEqual(res.reason, 'looks_like_invoice_number');
  });

  await okAsync('«ДС №3 к Дог776» → skipped (создавать отдельно нельзя)', async () => {
    const { ensureContractFromInvoice } = require('../src/services/contract-auto');
    const db = fakeDb();
    db.query = async () => ({ rows: [] });
    const res = await ensureContractFromInvoice(db, {
      number: 'ДС №3 к Дог776',
      counterpartyInn: '6670319410', counterpartyName: 'ООО "ЭКОПРОМ"',
    }, { log: { info() {}, warn() {} } });
    assert.strictEqual(res.action, 'skipped', 'получили ' + res.action);
    assert.strictEqual(res.reason, 'looks_like_addendum');
  });

  await okAsync('нормальный номер «12.03/1339» не блокируется', async () => {
    const { ensureContractFromInvoice } = require('../src/services/contract-auto');
    const db = fakeDb();
    db.query = async () => ({ rows: [] });
    const res = await ensureContractFromInvoice(db, {
      number: '12.03/1339',
      counterpartyInn: '3017052355', counterpartyName: 'ООО "Безопасность Труда"',
    }, { log: { info() {}, warn() {} } });
    assert.notStrictEqual(res.reason, 'looks_like_invoice_number', 'не должен блокироваться');
    assert.notStrictEqual(res.reason, 'looks_like_addendum', 'не должен блокироваться');
  });

  console.log('\n9. Регрессии от исправлений (дефекты верификатора, раунд 2)');
  await okAsync('настоящий договор с фразой «доп. соглашением» — НЕ допсоглашение', async () => {
    // B3: раньше проверка искала «доп. согл» в любом месте текста, и договор
    // поставки уходил в ветку допсоглашения.
    const db = fakeDb();
    const body = 'ДОГОВОР ПОСТАВКИ № 45-У\nг. Киров\n'
      + 'Поставщик обязуется передать товар. Все изменения оформляются '
      + 'дополнительным соглашением сторон. Сумма 500 000 руб.';
    db.query = (() => {
      const orig = db.query.bind(db);
      return async (sql, params) => {
        if (/FROM contracts|SELECT filename/i.test(sql)) return { rows: [] };
        return orig(sql, params);
      };
    })();
    const res = await ensureContractFromDocument(db, {
      text: body, fileName: 'Договор поставки 45-У.pdf',
      // Родителя намеренно нет — если код ошибочно сочтёт это допсоглашением,
      // получим skipped/addendum_no_parent вместо создания.
      filePath: 'uploads/mail/x/Договор поставки 45-У.pdf',
      emailId: 777, counterpartyInn: '6670319410',
      log: { info() {}, warn() {} },
    });
    assert.notStrictEqual(res.reason, 'addendum_no_parent',
      'договор не должен считаться допсоглашением');
  });

  await okAsync('допсоглашение с длинной преамбулой — распознаётся', async () => {
    // П.1 верификатора: окно text.slice(0,300) пропускало документ, у которого
    // шапка допсоглашения была дальше 300-го символа.
    const db = fakeDb();
    const pad = 'Настоящий документ составлен в двух экземплярах. '.repeat(30); // ~1400 символов
    const body = pad + '\nДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ №2\nк Договору № 12.03/1339\n'
      + 'Стороны изменили стоимость работ.';
    db._state.intake.push({ email_id: 5, error: 'contract_attached:scan_attached#228' });
    const res = await ensureContractFromDocument(db, {
      text: body, fileName: 'scan.pdf',
      filePath: 'uploads/mail/x/scan.pdf', emailId: 5,
      log: { info() {}, warn() {} },
    });
    assert.strictEqual(res.action, 'attached', 'получили ' + res.action + '/' + res.reason);
    assert.ok(/addendum/.test(res.reason), 'reason=' + res.reason);
  });

  await okAsync('номер по суффиксу НЕ матчится: «2/2025» ≠ «21/02/2025»', async () => {
    // П.2 верификатора: `tok.endsWith(numDigits)` привязывал файл к чужому договору.
    const db = fakeDb();
    db._state.contracts.set(166, {
      id: 166, number: '2/2025', customer_inn: '3017052355', is_active: true,
      file_path: 'f.pdf', attachments: [],
    });
    db._state.intake = [];
    const orig = db.query.bind(db);
    db.query = async (sql, params) => {
      if (/SELECT filename FROM email_attachments/i.test(sql)) {
        return { rows: [{ filename: 'Договор 21/02/2025.pdf' }] };
      }
      if (/FROM contracts WHERE COALESCE\(is_active, TRUE\) = TRUE/i.test(sql)) {
        return { rows: [...db._state.contracts.values()] };
      }
      return orig(sql, params);
    };
    const r = await resolveAddendumParent(db, {
      emailId: 1, counterpartyInn: '3017052355', log: { warn() {} },
    });
    assert.ok(!r || r.contract.id !== 166,
      '«2/2025» не должен ловить «21/02/2025», получили #' + (r && r.contract && r.contract.id));
  });

  await okAsync('договор с пустым ИНН не привязывается (fail-closed)', async () => {
    const db = fakeDb();
    db._state.contracts.set(171, {
      id: 171, number: '12.03/1339', customer_inn: null, is_active: true,
      file_path: 'f.pdf', attachments: [],
    });
    db._state.intake = [];
    const orig = db.query.bind(db);
    db.query = async (sql, params) => {
      if (/SELECT filename FROM email_attachments/i.test(sql)) {
        return { rows: [{ filename: 'Договор _12.03_1339 от 12.03.25.pdf' }] };
      }
      if (/FROM contracts WHERE COALESCE\(is_active, TRUE\) = TRUE/i.test(sql)) {
        return { rows: [...db._state.contracts.values()] };
      }
      return orig(sql, params);
    };
    const r = await resolveAddendumParent(db, {
      emailId: 1, counterpartyInn: '3017052355', log: { warn() {} },
    });
    assert.ok(!r || r.contract.id !== 171,
      'договор без ИНН не должен выбираться, получили #' + (r && r.contract && r.contract.id));
    if (r) assert.strictEqual(r.contract.id, 228);
  });

  await okAsync('допсоглашение, а ниже «Договор № …» — остаётся допсоглашением', async () => {
    // Блокирующий дефект раунда 2 (нашёл верификатор 25.11.2026): приоритет
    // «Договор в шапке» вытеснял заголовок допсоглашения, и настоящий бланк
    // «ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ № 3 / Договор № 45-У» создавал отдельный
    // договор «45-У» на 120 000 ₽ — ровно то, что запретил заказчик.
    const db = fakeDb();
    db.query = async () => ({ rows: [] });   // родителя намеренно нет
    const body = 'ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ № 3\n'
      + 'к Договору № 45-У от 01.02.2026\n'
      + 'Стороны изменили стоимость работ на 120 000 руб.';
    const res = await ensureContractFromDocument(db, {
      text: body, fileName: 'scan.pdf',
      filePath: 'uploads/mail/x/scan.pdf', emailId: 42,
      log: { info() {}, warn() {} },
    });
    assert.strictEqual(res.action, 'skipped', 'получили ' + res.action + '/' + res.reason);
    assert.strictEqual(res.reason, 'addendum_no_parent',
      'допник не должен создавать договор, reason=' + res.reason);
  });

  await okAsync('«Договор № 45-У» выше заголовка допника — тоже допсоглашение', async () => {
    const db = fakeDb();
    db.query = async () => ({ rows: [] });
    const body = 'Договор № 45-У\n'
      + 'ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ № 2\n'
      + 'Сумма 300 000 руб.';
    const res = await ensureContractFromDocument(db, {
      text: body, fileName: 'scan.pdf',
      filePath: 'uploads/mail/x/scan.pdf', emailId: 43,
      log: { info() {}, warn() {} },
    });
    assert.strictEqual(res.action, 'skipped', 'получили ' + res.action + '/' + res.reason);
    assert.strictEqual(res.reason, 'addendum_no_parent');
  });

  await okAsync('бланк с реквизитами над заголовком (5 строк) — распознаётся', async () => {
    // MINOR-1 (верификатор 25.11.2026): при окне в 3 строки бланк, где над
    // заголовком идут название/адрес/ИНН/телефон, создавал дубль договора.
    const db = fakeDb();
    db.query = async () => ({ rows: [] });
    const body = 'ООО «Безопасность Труда»\n'
      + '623730, Свердловская обл., г. Реж\n'
      + 'ИНН 3017052355, КПП 667701001\n'
      + 'тел. +7 (343) 000-00-00\n'
      + 'ДОПОЛНИТЕЛЬНОЕ СОГЛАШЕНИЕ № 1\n'
      + 'к Договору № 12.03/1339\nСумма 90 000 руб.';
    const res = await ensureContractFromDocument(db, {
      text: body, fileName: 'blank.pdf',   // имя БЕЗ «доп» — проверяем именно текст
      filePath: 'uploads/mail/x/blank.pdf', emailId: 51,
      log: { info() {}, warn() {} },
    });
    assert.strictEqual(res.action, 'skipped', 'получили ' + res.action + '/' + res.reason);
    assert.strictEqual(res.reason, 'addendum_no_parent',
      'бланк должен считаться допсоглашением, reason=' + res.reason);
  });

  console.log('\n7. Защиты ветки «номер из имени соседнего файла» (дефекты верификатора)');  await okAsync('«776» не должен совпасть с «1776» (подстрочный матч)', async () => {
    const db = fakeDb();
    // У контрагента есть и «776», и «1776».
    db._state.contracts.set(400, {
      id: 400, number: '1776', customer_inn: '6670319410', is_active: true,
      file_path: 'f.pdf', attachments: [],
    });
    db._state.intake = [];
    const orig = db.query.bind(db);
    db.query = async (sql, params) => {
      if (/SELECT filename FROM email_attachments/i.test(sql)) {
        return { rows: [{ filename: 'Договор 1776 от 01.01.2026.pdf' }] };
      }
      if (/FROM contracts WHERE COALESCE\(is_active, TRUE\) = TRUE/i.test(sql)) {
        return { rows: [...db._state.contracts.values()] };
      }
      return orig(sql, params);
    };
    const r = await resolveAddendumParent(db, {
      emailId: 1, counterpartyInn: '6670319410', log: { warn() {} },
    });
    assert.ok(r && r.contract.id === 400,
      'должен выбраться #400 «1776», получили ' + (r && r.contract && r.contract.id));
  });

  await okAsync('ИНН не совпал → чужой договор не берём', async () => {
    const db = fakeDb();
    // Единственный номер «12.03/1339» принадлежит ДРУГОМУ контрагенту.
    db._state.contracts.set(22, {
      id: 22, number: '12/03-1ГУ', customer_inn: '301700368537', is_active: true,
      file_path: 'f.pdf', attachments: [],
    });
    db._state.intake = [];
    const orig = db.query.bind(db);
    db.query = async (sql, params) => {
      if (/SELECT filename FROM email_attachments/i.test(sql)) {
        return { rows: [{ filename: 'Договор _12.03_1339 от 12.03.25.pdf' }] };
      }
      if (/FROM contracts WHERE COALESCE\(is_active, TRUE\) = TRUE/i.test(sql)) {
        return { rows: [...db._state.contracts.values()] };
      }
      return orig(sql, params);
    };
    const r = await resolveAddendumParent(db, {
      emailId: 2, counterpartyInn: '3017052355', log: { warn() {} },
    });
    assert.ok(!r || r.contract.id === 228,
      'чужой #22 не должен выбираться, получили ' + (r && r.contract && r.contract.id));
    if (r) assert.strictEqual(r.contract.id, 228);
  });

  console.log('\n6. Порядок обработки: допник раньше договора в том же письме');
  await okAsync('договор ещё не в intake → находим по имени соседнего файла', async () => {
    const db = fakeDb();
    // Допсоглашение разобралось ПЕРВЫМ: записи про договор ещё нет.
    db._state.intake = [];
    // Добавляем счётчик: имя файла договора в том же письме.
    const orig = db.query.bind(db);
    db.query = async (sql, params) => {
      if (/SELECT filename FROM email_attachments/i.test(sql)) {
        return { rows: [{ filename: 'Договор _12.03_1339 от 12.03.25.pdf' }] };
      }
      if (/FROM contracts WHERE COALESCE\(is_active, TRUE\) = TRUE/i.test(sql)) {
        return { rows: [...db._state.contracts.values()] };
      }
      return orig(sql, params);
    };
    const res = await ensureContractFromDocument(db, {
      text: '', fileName: 'Допсоглашение _2.jpg',
      filePath: 'uploads/mail/x/Допсоглашение _2.jpg',
      emailId: 5743, log: { info() {}, warn() {} },
    });
    assert.strictEqual(res.action, 'attached', 'получили ' + res.action + '/' + res.reason);
    assert.ok(/sibling_filename/.test(res.reason), 'reason=' + res.reason);
    assert.strictEqual(db._state.contracts.get(228).attachments.length, 2);
  });

  console.log('\n──────────────────────────────────────');
  console.log(`PASS ${pass} / FAIL ${fail}`);
  if (fail) { console.log('Провалы: ' + fails.join('; ')); process.exit(1); }
})();
