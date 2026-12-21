'use strict';
/**
 * Фикстура для тестового клона (asgard_crm_test): план данных и примитивное применение.
 *   node tests/voice-realtime/fixtures/seed-clone.js --apply
 *   node tests/voice-realtime/fixtures/seed-clone.js --cleanup
 * Требует DB_NAME=asgard_crm_test (защита от случайного запуска на проде).
 */

const PREFIX = 'VRFIX_';

function buildPlan() {
  const baseDate = '2026-12-18';
  const invoices = [
    // 15 счетов awaiting_dir: 2 срочных + разные суммы/НДС/инициаторы
    { prefix: PREFIX + '001', supplier_name: 'ООО «ДНС РИТЕЙЛ»', amount: 145999, vat_rate: 22, status: 'awaiting_dir', is_urgent: true, initiator_note: 'Смартфон', invoice_number: 'VR-001', due_date: baseDate, initiator_login: 'go' },
    { prefix: PREFIX + '002', supplier_name: 'ООО «ИНТЕР»', amount: 10000, vat_rate: 0, status: 'awaiting_dir', is_urgent: true, initiator_note: 'Оплата API для CRM', invoice_number: 'VR-002', due_date: '2026-12-17', initiator_login: 'go' },
    { prefix: PREFIX + '003', supplier_name: 'ИП Купцов Максим Викторович', amount: 1384650, vat_rate: 5, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Отель, Астрахань', invoice_number: 'VR-003', due_date: '2026-12-18', initiator_login: 'go' },
    { prefix: PREFIX + '004', supplier_name: 'ООО «Газпром питание»', amount: 741150, vat_rate: 5, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Питание сотрудников', invoice_number: 'VR-004', due_date: '2026-12-20', initiator_login: 'go' },
    { prefix: PREFIX + '005', supplier_name: 'ООО «Саммит Системс»', amount: 12705, vat_rate: 5, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Интернет в офисе', invoice_number: 'VR-005', due_date: '2026-12-22', initiator_login: 'go' },
    { prefix: PREFIX + '006', supplier_name: 'ООО «Удачный Выбор»', amount: 2744, vat_rate: 22, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Курьерские услуги', invoice_number: 'VR-006', due_date: '2026-12-21', initiator_login: 'go' },
    { prefix: PREFIX + '007', supplier_name: 'АО «ТРИВИО»', amount: 30640.44, vat_rate: 22, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Перемещение персонала', invoice_number: 'VR-007', due_date: '2026-12-15', initiator_login: 'go' },
    { prefix: PREFIX + '008', supplier_name: 'ООО «ФИРМА ТЕХНОАВИА»', amount: 964600, vat_rate: 0, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Авиабилеты для бригады', invoice_number: 'VR-008', due_date: '2026-12-24', initiator_login: 'go' },
    { prefix: PREFIX + '009', supplier_name: 'ООО «ЭЙ ДЖИ ТИ»', amount: 1552302, vat_rate: 0, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Диагностика', invoice_number: 'VR-009', due_date: '2026-12-25', initiator_login: 'go' },
    { prefix: PREFIX + '010', supplier_name: 'ООО «ЮРТЭКС+»', amount: 31756.60, vat_rate: 22, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Спецодежда', invoice_number: 'VR-010', due_date: '2026-12-15', initiator_login: 'go' },
    { prefix: PREFIX + '011', supplier_name: 'ООО «Безопасность Труда»', amount: 43855.38, vat_rate: 22, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Обучение по ОТ', invoice_number: 'VR-011', due_date: '2026-12-04', initiator_login: 'go' },
    { prefix: PREFIX + '012', supplier_name: 'ООО «ИНФИНИТ»', amount: 100520, vat_rate: 0, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Калибровка приборов', invoice_number: 'VR-012', due_date: '2026-12-27', initiator_login: 'go' },
    { prefix: PREFIX + '013', supplier_name: 'ООО «ВЫСОТА-ПРО»', amount: 466500, vat_rate: 0, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Аренда подъёмника', invoice_number: 'VR-013', due_date: '2026-12-28', initiator_login: 'go' },
    { prefix: PREFIX + '014', supplier_name: 'АО «ПТС»', amount: 642550, vat_rate: 0, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Промывка теплообменников', invoice_number: 'VR-014', due_date: '2026-12-29', initiator_login: 'go' },
    { prefix: PREFIX + '015', supplier_name: 'ООО «Офисмаг»', amount: 725247, vat_rate: 22, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Оргтехника', invoice_number: 'VR-015', due_date: '2026-12-30', initiator_login: 'go' },
    // 3 проблемных
    { prefix: PREFIX + '016', supplier_name: 'ООО «ПаузаТест»', amount: 5000, vat_rate: 22, status: 'awaiting_dir', is_urgent: false, initiator_note: 'На паузе', pause_reason: 'уточняем реквизиты', invoice_number: 'VR-016', due_date: '2026-12-20', initiator_login: 'go' },
    { prefix: PREFIX + '017', supplier_name: 'ООО «ОплаченТест»', amount: 7000, vat_rate: 22, status: 'awaiting_dir', payment_status: 'paid', is_urgent: false, initiator_note: 'Уже оплачен', invoice_number: 'VR-017', due_date: '2026-12-20', initiator_login: 'go' },
    { prefix: PREFIX + '018', supplier_name: 'ООО «ПозицииТест»', amount: 9000, vat_rate: 22, status: 'awaiting_dir', is_urgent: false, initiator_note: 'Позиции не сходятся', invoice_number: 'VR-018', due_date: '2026-12-20', initiator_login: 'go' },
  ];
  const workers = Array.from({ length: 5 }, (_, i) => ({
    prefix: PREFIX + 'W' + (i + 1),
    fio: 'Тестовый Рабочий ' + (i + 1),
    phone: '+7999000000' + (i + 1),
    role_tag: 'bricklayer',
    payments: [{ amount: 15000 + i * 5000, status: i % 2 === 0 ? 'paid' : 'pending', confirmed_by_worker: i % 2 === 0, payment_method: 'card' }],
  }));
  const tickets = [{ prefix: PREFIX + 'T1', flight: 'SU1234', carrier: 'Аэрофлот', departure_at: '2026-12-20T09:00:00+03:00', airport: 'Шереметьево', passenger: 'Тестовый Рабочий 1', ticket_number: 'VR-T1' }];
  return { prefix: PREFIX, invoices, workers, tickets, trips: [{ prefix: PREFIX + 'TRIP1', ticket_details: 'SU1234 Шереметьево' }], ppe: 'Каска, спецодежда, перчатки' };
}

async function apply(db) {
  const plan = buildPlan();
  const dir = await db.query(`SELECT id FROM users WHERE login=$1`, ['go']);
  const initiatorId = dir.rows[0] ? dir.rows[0].id : null;
  for (const inv of plan.invoices) {
    await db.query(
      `INSERT INTO payment_invoices (supplier_name, amount, vat_rate, status, is_urgent, initiator_note, invoice_number, due_date, pause_reason, payment_status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [inv.supplier_name, inv.amount, inv.vat_rate, inv.status, inv.is_urgent, inv.initiator_note, inv.invoice_number, inv.due_date, inv.pause_reason || null, inv.payment_status || null, initiatorId]);
  }
  return { invoices: plan.invoices.length };
}

async function cleanup(db) {
  const r1 = await db.query(`DELETE FROM payment_invoices WHERE supplier_name LIKE $1 OR invoice_number LIKE 'VR-%'`, [PREFIX + '%']);
  return { deleted_invoices: r1.rowCount || 0 };
}

if (require.main === module) {
  const dry = process.argv.includes('--apply') ? false : true;
  console.log(JSON.stringify(buildPlan(), null, 2));
  if (dry) { console.log('\n(dry) передайте --apply с DB_NAME=asgard_crm_test'); process.exit(0); }
  if (String(process.env.DB_NAME || '') !== 'asgard_crm_test') {
    console.error('Отказ: DB_NAME должен быть asgard_crm_test'); process.exit(2);
  }
  const db = require('../../../src/services/db');
  (process.argv.includes('--cleanup') ? cleanup(db) : apply(db))
    .then((r) => { console.log(r); process.exit(0); })
    .catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { buildPlan, apply, cleanup, PREFIX };
