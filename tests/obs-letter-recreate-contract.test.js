'use strict';

/**
 * tests/obs-letter-recreate-contract.test.js
 *
 * Регресс на жалобы заказчика 22.12.2026 (счёт 8570, ЧУЗ РЖД-Медицина):
 *   1. «СРМ создаёт письмо без договора ОБС, а должна брать последний,
 *      который использовался в СРМ» — договор по умолчанию = последний
 *      использованный ОБС-договор, а не КР320п26 жёстко.
 *   2. «Не всегда получается удалить старое письмо и новое не пересоздаёт» —
 *      recreate гасит старую редакцию ДО save, а save при force не возвращает
 *      reused-старую строку; карточка ловит клик удаления (портал в body).
 *   3. Word и PDF скачиваются как СОХРАНЁННЫЕ файлы одной транзакции, а не
 *      пересобираются порознь (из-за чего расходятся с предпросмотром).
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');

process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'test-not-used';

const { pickLastUsedSubcontractId } = require('../src/services/obs-contract-default');

function mkDb(rows) {
  return {
    calls: [],
    query: async (sql) => {
      if (/subcontract_limit_state/.test(String(sql))) return { rows };
      return { rows: [] };
    },
  };
}

test('договор по умолчанию — последний использованный (КР-433п26), а не КР320п26', async () => {
  const db = mkDb([
    { id: 2, number: 'КР-433п26', remaining: 1000000, exhausted: false, last_used_at: '2026-12-07' },
    { id: 1, number: 'КР320п26', remaining: 500000, exhausted: false, last_used_at: '2026-11-26' },
  ]);
  const id = await pickLastUsedSubcontractId(db, { amount: 10000 });
  assert.strictEqual(id, 2, 'берётся последний использованный договор');
});

test('если у последнего использованного не хватает остатка — берётся тот, где хватает', async () => {
  const db = mkDb([
    { id: 2, number: 'КР-433п26', remaining: 100, exhausted: false, last_used_at: '2026-12-07' },
    { id: 1, number: 'КР320п26', remaining: 500000, exhausted: false, last_used_at: '2026-11-26' },
  ]);
  const id = await pickLastUsedSubcontractId(db, { amount: 100000 });
  assert.strictEqual(id, 1, 'выбрали договор, покрывающий сумму');
});

test('если покрывающего нет — возвращается последний использованный (честная ошибка лимита)', async () => {
  const db = mkDb([
    { id: 2, number: 'КР-433п26', remaining: 100, exhausted: false, last_used_at: '2026-12-07' },
  ]);
  const id = await pickLastUsedSubcontractId(db, { amount: 100000 });
  assert.strictEqual(id, 2);
});

test('пустой справочник — null, без падения', async () => {
  assert.strictEqual(await pickLastUsedSubcontractId(mkDb([]), { amount: 1 }), null);
});

test('recreate гасит старую редакцию ДО проверки идемпотентности', () => {
  const src = fs.readFileSync(require.resolve('../src/services/obs-letter-registry'), 'utf8');
  const saveStart = src.indexOf('async function saveObsLetter');
  const idemAt = src.indexOf('if (!opts.force && doc.obs_letter_doc_id)');
  const retireAt = src.indexOf('if (opts.force && doc.obs_letter_doc_id)');
  assert.ok(retireAt > saveStart, 'блок гашения внутри saveObsLetter');
  assert.ok(retireAt < idemAt, 'гашение стоит ДО проверки идемпотентности');
  assert.ok(/deleted_at=NOW\(\)/.test(src.slice(retireAt, retireAt + 500)), 'старая строка мягко удаляется');
});

test('роут letter-file отдаёт сохранённый DOCX/PDF, а не пересобирает порознь', () => {
  const src = fs.readFileSync(require.resolve('../src/routes/doc-registry'), 'utf8');
  assert.ok(/savedDocx/.test(src), 'ищется сохранённый .docx рядом с .pdf');
  assert.ok(/X-Obs-Letter-Source', 'saved-file'/.test(src), 'PDF отдаётся сохранённым файлом');
});

test('модалка при существующем письме сохраняет через /recreate', () => {
  const src = fs.readFileSync(require.resolve('../public/assets/js/obs-letter-modal'), 'utf8');
  assert.ok(/existingLetterId/.test(src), 'модалка помнит id существующего письма');
  assert.ok(/'\/recreate'/.test(src), 'вызывает эндпоинт пересоздания');
  assert.ok(/payload\.recreate = true/.test(src), 'предпросмотр знает про пересоздание');
});

test('карточка реестра ловит клик «Удалить письмо» (портал в body)', () => {
  const src = fs.readFileSync(require.resolve('../public/assets/js/doc-hub'), 'utf8');
  const drawerPart = src.slice(src.indexOf('async function openDrawer'));
  assert.ok(/data-obs-del/.test(drawerPart), 'в openDrawer есть обработчик удаления письма');
});

test('фон директора идёт тем же saveObsLetter (договор + docx + переписка)', () => {
  const src = fs.readFileSync(require.resolve('../src/routes/payment-invoices'), 'utf8');
  assert.ok(/saveObsLetter\(db, docId/.test(src), 'applyPaymentSourceToRegistry использует saveObsLetter');
  const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.ok(!/obsLetter\.generateObsLetterPdf\(/.test(code), 'кустарный вызов generateObsLetterPdf убран из роута');
});

// ─── 23.12.2026: договор поставщика в письме (жалоба Аделины, счёт 8570) ───
const obs = require('../src/services/obs-letter');

function makeLetterData(over) {
  return Object.assign({
    doc: {
      id: 1, invoice_number: '8570', invoice_date: '2026-11-30',
      amount_gross: 106603, vat_amount: 0, vat_rate: 0,
      counterparty_name: 'ЧУЗ "КБ "РЖД-МЕДИЦИНА" Г. САНКТ-ПЕТЕРБУРГА"', comment_text: '',
    },
    work: null,
    subcontract: { number: 'КР-433п26', agreement_date: '2026-08-11' },
    contractLabel: '210-09-2023Д', contractDate: '25 сентября 2023 г.',
    items: ['Оказание медицинских услуг — 1 шт'],
    company: {
      name_short: 'ООО «Асгард-Сервис»', name_full: 'ООО «Асгард-Сервис»',
      inn: '1', kpp: '2', ogrn: '3', legal_address: 'д', phone: 'т', email: 'e',
      bank_name: 'б', bank_rs: 'р', bank_ks: 'к', bank_bik: 'бик',
    },
    gendir: { name: 'Кудряшов О.С.', position: 'Генеральный директор' }, initiator: null,
    aiBody: {
      gist: 'Для допуска персонала к работам привлекло ЧУЗ «КБ «РЖД-МЕДИЦИНА» Г. САНКТ-ПЕТЕРБУРГА» '
        + 'для оказания услуг (мед услуги) по договору № 210-09-2023Д от 25 сентября 2023 г.',
      why: 'Указанные расходы необходимы.', scaffold: 'dopusk', type: 'service',
    },
    subcontract_party: 'ООО «ГСП Ремонт»',
    work_context: 'выполняет работы по ремонту теплоизоляции аппаратов и трубопроводов в интересах Астраханского ГПЗ',
    payment_pct: 100,
  }, over || {});
}

test('договор поставщика в абзаце «привлекло … по договору», а не субподряд с ГСП', () => {
  const text = obs.buildLetterParagraphs(makeLetterData(), {}).join('\n');
  const lines = text.split('\n');
  // Основание письма — договор субподряда (1-я строка).
  assert.ok(/Договора субподряда № КР-433п26/.test(lines[0]), 'основание — субподряд');
  // В абзаце про привлечение поставщика — договор поставщика.
  const gist = lines.find((l) => /привлекло/.test(l)) || '';
  assert.ok(/210-09-2023Д/.test(gist), 'в абзаце договор поставщика: ' + gist);
  assert.ok(!/КР-433п26/.test(gist), 'субподряд НЕ дублируется в абзаце: ' + gist);
});

test('если договора поставщика нет — «по счёту № …, от …» без «по договору № .»', () => {
  const text = obs.buildLetterParagraphs(makeLetterData({
    contractLabel: '', contractDate: '', aiBody: null,
  }), {}).join('\n');
  const gist = text.split('\n').find((l) => /привлекло/.test(l)) || '';
  assert.ok(/по счёту № 8570/.test(gist), 'фраза «по счёту»: ' + gist);
  assert.ok(!/по договору №\s*\./.test(gist), 'нет пустого «по договору № .»: ' + gist);
  assert.ok(!/КР-433п26/.test(gist), 'субподряд не попал в абзац поставщика');
});

test('contractLabel берётся из contract_label карточки, а не из subcontract', () => {
  const src = fs.readFileSync(require.resolve('../src/services/obs-letter'), 'utf8');
  assert.ok(/contractLabel: String\(doc\.contract_label \|\| ''\)\.trim\(\)/.test(src),
    'contractLabel = contract_label счёта');
  assert.ok(!/contractLabel: subcontract \? subcontract\.number/.test(src),
    'subcontract больше не подставляется в contractLabel');
});

test('URL_PREFIX экспортирован (иначе letter-file не находит сохранённый файл)', () => {
  assert.strictEqual(typeof obs.URL_PREFIX, 'string');
  assert.ok(/^\/uploads\/doc-hub\/obs-letters/.test(obs.URL_PREFIX));
});

