'use strict';

/**
 * tests/contract-extract-quality.test.js
 *
 * Гейт на качество данных, которые автогенерация пишет в реестр договоров.
 * Дефекты 25.11.2026 (заказчик: «что это за договор такой странный»):
 *
 *   1. Номер с хвостовой точкой:      «УТ-2522.»     → «УТ-2522»
 *   2. Склейка двух договоров:        «КР320п26 от 04.05.2026; 12.03/1339 от 12.03.2025»
 *                                                     → «КР320п26»
 *   3. Контрагент = мы сами:          ИНН 7736244785 (наша шапка) вместо поставщика.
 *
 * Все три — чистые функции, поэтому проверяем без БД.
 */

const assert = require('node:assert');
const path = require('node:path');
const cfd = require(path.join(__dirname, '..', 'src', 'services', 'contract-from-document'));

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, pass: true });
    console.log(`PASS  ${name}`);
  } catch (e) {
    results.push({ name, pass: false, proof: e.message });
    console.log(`FAIL  ${name}\n      ${e.message}`);
  }
}

const OWN = '7736244785';

// ── 1. Номер без мусора ───────────────────────────────────────────────────

check('хвостовая точка в номере снимается', () => {
  const got = cfd.extractContractNumber('Договор поставки № УТ-2522.');
  assert.strictEqual(got, 'УТ-2522', 'получили «' + got + '»');
});

check('номер не склеивает два договора через «;»', () => {
  const got = cfd.extractContractNumber(
    'Договор № КР320п26 от 04.05.2026; 12.03/1339 от 12.03.2025');
  assert.strictEqual(got, 'КР320п26', 'получили «' + got + '»');
});

check('номер не тянет вторую дату «от …»', () => {
  const got = cfd.extractContractNumber('Договор № 16/2026 от 05.11.2026');
  assert.strictEqual(got, '16/2026', 'получили «' + got + '»');
});

check('нормальный номер не портится', () => {
  const cases = [
    ['ДОГОВОР № 16/2026', '16/2026'],
    ['Договор поставки № 12.03/1339 от 12.03.25', '12.03/1339'],
    ['Договор № МЛСП-245.5 от 09.09.2024', 'МЛСП-245.5'],
    ['Договор-счёт № ЭТ-10-26-16', 'ЭТ-10-26-16'],
  ];
  for (const [text, want] of cases) {
    const got = cfd.extractContractNumber(text);
    assert.strictEqual(got, want, text + ' → «' + got + '», ожидали «' + want + '»');
  }
});

check('дата не принимается за номер', () => {
  const got = cfd.extractContractNumber('Договор № 05.11.2026');
  assert.strictEqual(got, null, 'дата стала номером: «' + got + '»');
});

// ── 2. ИНН контрагента ≠ наш ИНН ──────────────────────────────────────────

check('свой ИНН из шапки не становится контрагентом', () => {
  // Реальный расклад счёта: наш ИНН напечатан ВЫШЕ поставщика.
  const text = `ООО «Асгард-Сервис»\nИНН 7736244785 КПП 770101001\n\n`
    + `Поставщик: ООО "Безопасность Труда", ИНН 3017052355`;
  const got = cfd.extractContractInn(text, OWN);
  assert.strictEqual(got, '3017052355', 'контрагентом стал «' + got + '»');
});

check('свой ИНН отбрасывается, даже если он один', () => {
  const got = cfd.extractContractInn('ИНН 7736244785 — наша организация', OWN);
  assert.strictEqual(got, null, 'наш ИНН вернулся как контрагент: «' + got + '»');
});

check('ИНН из блока «Поставщик» приоритетнее первого в тексте', () => {
  const text = 'Покупатель ИНН 7707083893 (Сбербанк)\nИсполнитель: ООО Ромашка, ИНН 500100732259';
  const got = cfd.extractContractInn(text, OWN);
  assert.strictEqual(got, '500100732259', 'выбран «' + got + '» вместо ИНН исполнителя');
});

check('ИНН из 12 цифр (ИП) распознаётся', () => {
  const text = 'Поставщик: ИП Лосев, ИНН 510600971999';
  const got = cfd.extractContractInn(text, OWN);
  assert.strictEqual(got, '510600971999', 'получили «' + got + '»');
});

// ── Итог ─────────────────────────────────────────────────────────────────

const failed = results.filter((r) => !r.pass);
console.log(`\nИТОГ: ${results.length - failed.length}/${results.length} проверок пройдено`);
if (failed.length) {
  console.log('ПРОВАЛЫ:');
  failed.forEach((f) => console.log('  - ' + f.name + ': ' + f.proof));
  process.exit(1);
}
