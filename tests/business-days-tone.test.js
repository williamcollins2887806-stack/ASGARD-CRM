'use strict';

/**
 * D-574 (14.12.2026, заказчик): «почему все счета горят красным, хотя они ещё
 * не просрочены» + «почему у части счетов вид расхода не указан, хотя инициатор
 * указал работу».
 *
 * Тест держит два инварианта, которые ломались на проде:
 *
 *  1) СРОК. Счёт со сроком в БУДУЩЕМ не может быть красным — ни в каком режиме,
 *     даже если в строке нет метки согласования. Раньше `getPendingForBuh` не
 *     выбирал `dir_approved_at`, режим падал в «оплатить сразу», часы считались
 *     от `updated_at` — и счёт «до 28.01.2027» показывал
 *     «просрочено (сразу, >24ч)». На проде горели 12 счетов из 13.
 *
 *  2) ДАТА. `date` приходит из драйвера как JS Date (тип-парсер 1082). Старый
 *     код делал `String(d).slice(0,10)` и получал «Thu Jan 28» — не дату.
 *     Из-за этого любой расчёт срока молча возвращал 0 р.д.
 *
 *  3) ВИД РАСХОДА. Если у счёта есть `work_id`, подпись обязана быть «Работы»
 *     даже когда `spend_kind` пуст (счёт из мастера, карточки реестра ещё нет).
 *
 * Запуск: node tests/business-days-tone.test.js
 */

const assert = require('assert');
const b = require('../src/lib/business-days');
const { spendLabel } = require('../src/lib/spend-label');

const cal = new Map();          // календаря нет → пн–пт
let passed = 0;
const failures = [];

/* Заглушка БД: календарь пуст (работаем по пн–пт), чтобы тест не зависел от
   базы и не писал предупреждение «календарь не прочитан». */
const fakeDb = { query: async () => ({ rows: [] }) };

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; })
    .catch((e) => { failures.push(`${name}: ${e.message}`); });
}

const tone = (row) => b.toneForRow(fakeDb, row);

(async () => {
  // ── 1. Будущий срок не бывает красным ────────────────────────────────────
  await check('срок 28.01.2027 с меткой согласования → не red', async () => {
    const t = await tone({
      status: 'pending_payment', payment_status: 'pending_payment',
      due_date: new Date('2027-01-28T12:00:00.000Z'),
      dir_approved_at: new Date('2026-10-27T13:04:12.745Z'),
    });
    assert.notStrictEqual(t.tone, 'red', `получено ${t.tone} / ${t.label}`);
    assert.ok(/р\.д\./.test(t.label), `подпись должна содержать р.д., получено «${t.label}»`);
  });

  await check('срок 03.02.2027 БЕЗ метки согласования → не red', async () => {
    const t = await tone({
      status: 'pending_payment', payment_status: 'pending_payment',
      due_date: new Date('2027-02-03T12:00:00.000Z'),
    });
    assert.notStrictEqual(t.tone, 'red', `получено ${t.tone} / ${t.label}`);
  });

  await check('срок 22.01.2027 без метки → не red', async () => {
    const t = await tone({
      status: 'pending_payment', payment_status: 'pending_payment',
      due_date: '2027-01-22T12:00:00.000Z',
    });
    assert.notStrictEqual(t.tone, 'red', `получено ${t.tone} / ${t.label}`);
  });

  // ── 2. Реальная просрочка остаётся красной ───────────────────────────────
  await check('срок 09.12.2026 (прошёл) → red', async () => {
    const t = await tone({
      status: 'pending_payment', payment_status: 'pending_payment',
      due_date: new Date('2026-12-09T12:00:00.000Z'),
      dir_approved_at: new Date('2026-12-05T10:00:00Z'),
    });
    assert.strictEqual(t.tone, 'red', `получено ${t.tone} / ${t.label}`);
  });

  await check('без срока, согласован давно → red', async () => {
    const t = await tone({
      status: 'pending_payment', payment_status: 'pending_payment',
      due_date: null, dir_approved_at: new Date('2026-11-20T10:00:00Z'),
      updated_at: new Date('2026-11-20T10:00:00Z'),
    });
    assert.strictEqual(t.tone, 'red', `получено ${t.tone} / ${t.label}`);
  });

  // ── 3. Возвращённые не ждут оплаты ───────────────────────────────────────
  await check('возвращён бухгалтерией → returned, не red', async () => {
    const t = await tone({
      status: 'pending_payment', payment_status: 'rework',
      due_date: new Date('2026-12-01T12:00:00.000Z'),
    });
    assert.strictEqual(t.tone, 'returned', `получено ${t.tone}`);
  });

  await check('возвращён директором → returned', async () => {
    const t = await tone({ status: 'rework', due_date: new Date('2026-12-01T12:00:00.000Z') });
    assert.strictEqual(t.tone, 'returned', `получено ${t.tone}`);
  });

  // ── 4. Дата приходит и объектом, и строкой ───────────────────────────────
  await check('Date-объект: режим = later', async () => {
    const m = b.paymentDueMode({
      due_date: new Date('2027-01-28T12:00:00Z'),
      dir_approved_at: new Date('2026-10-27T13:04:12Z'),
    });
    assert.strictEqual(m, 'later', `получено ${m}`);
  });

  await check('строка: режим = later', async () => {
    const m = b.paymentDueMode({
      due_date: '2027-01-28T12:00:00.000Z',
      dir_approved_at: '2026-10-27T13:04:12.745Z',
    });
    assert.strictEqual(m, 'later', `получено ${m}`);
  });

  await check('due_date_eff учитывается, когда due_date пуст', async () => {
    const t = await tone({
      status: 'pending_payment', payment_status: 'pending_payment',
      due_date: null, due_date_eff: '2027-02-03T12:00:00.000Z',
      dir_approved_at: '2026-12-10T10:00:00Z',
    });
    assert.notStrictEqual(t.tone, 'red', `получено ${t.tone} / ${t.label}`);
  });

  // ── 5. Вид расхода при указанной работе ──────────────────────────────────
  await check('spend_kind пуст, но work_id есть → «Работы»', () => {
    const sp = spendLabel({ spend_kind: null, work_id: 417, work_title: 'Капремонт АГПЗ' });
    assert.strictEqual(sp.code, 'work', `получено ${sp.code}`);
    assert.strictEqual(sp.label, 'Работы');
    assert.ok(sp.detail, 'ожидалось название объекта в detail');
  });

  await check('spend_kind пуст и работы нет → «не указан»', () => {
    const sp = spendLabel({ spend_kind: null });
    assert.strictEqual(sp.code, 'unknown', `получено ${sp.code}`);
    assert.strictEqual(sp.label, 'Вид расхода не указан');
  });

  await check('spend_kind=other не перебивается work_id', () => {
    const sp = spendLabel({ spend_kind: 'other', work_id: 417, work_title: 'Объект' });
    assert.strictEqual(sp.code, 'other', `получено ${sp.code}`);
  });

  // ── Итог ─────────────────────────────────────────────────────────────────
  console.log(`business-days-tone: ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.error('  FAIL ' + f);
    process.exit(1);
  }
})();
