'use strict';
/**
 * МТР: разделение на оборудование, материалы и СИЗ + цена доезжает до сметы.
 * Регресс на дефект 18.11.2026 (тендеры 1350 и 2170).
 *
 * ── Что было ──────────────────────────────────────────────────────────────
 * РП: «Почему в МТР расходники, перчатки, форсунки и шланги. МТР это
 * оборудование. Вода и ветошь это не МТР».
 *
 * Плюс две денежные потери:
 *   1. `price` терялся при слиянии в анализе — смета получала price = 0,
 *      и техника уходила в раздел F «справочно», а G (закупка) и H (аренда)
 *      оставались нулями;
 *   2. `qty` подставлялся единицей, если модель не дала число: «1 кг кислоты»
 *      при реальных 142 кг. Цифра выглядела как расчёт, но им не была.
 *
 * Запуск: node tests/mtr-split-and-price.test.js
 */

const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';
const fs = require('fs');

const mtr = require(path.join(root, 'src/services/mtr-pipeline.js'));

let checks = 0;
function ok(name, fn) {
  try {
    fn();
    checks += 1;
    console.log('  ok   ' + name);
  } catch (e) {
    console.error('  FAIL ' + name + ' — ' + e.message);
    process.exitCode = 1;
  }
}

// ── Смешанный список, как приходит из анализа ─────────────────────────────
const ROWS = [
  { name: 'Установка пескоструйная (абразивоструйная)', qty: 1, unit: 'шт', source: 'purchase', price: 450000, kind: 'equipment' },
  { name: 'Компрессор винтовой (10–12 бар)', qty: 1, unit: 'шт', source: 'purchase', price: 350000, kind: 'equipment' },
  { name: 'Кран автомобильный', qty: 1, unit: 'смена', source: 'rent', price: 25000, kind: 'equipment' },
  { name: 'Абразив (купершлак)', qty: 68, unit: 'т', source: 'purchase', price: 12000, kind: 'consumable' },
  { name: 'Вода техническая', qty: 40, unit: 'м3', source: 'purchase', price: 50, kind: 'consumable' },
  { name: 'Ветошь обтирочная', qty: 20, unit: 'кг', source: 'purchase', price: 300, kind: 'consumable' },
  { name: 'Перчатки защитные', qty: 5, unit: 'пар', source: 'warehouse', price: 0, kind: 'ppe' }
];

const split = mtr.splitForSmeta(ROWS);

// ── 1. Три группы ─────────────────────────────────────────────────────────
ok('оборудование отделено от материалов', () => {
  assert.strictEqual(split.equipment.length, 3,
    'оборудования ' + split.equipment.length + ' (ожидалось 3: установка, компрессор, кран)');
  assert.ok(split.equipment.every((r) => r.kind === 'equipment'), 'в оборудовании чужой kind');
});

ok('материалы (абразив, вода, ветошь) НЕ в оборудовании', () => {
  assert.strictEqual(split.materials_purchase.length, 3,
    'материалов ' + split.materials_purchase.length + ' (ожидалось 3)');
  const names = split.materials_purchase.map((r) => r.name).join(' | ');
  assert.ok(/Абразив/.test(names) && /Вода/.test(names) && /Ветошь/.test(names), names);
  assert.ok(!split.equipment.some((r) => /Вода|Ветошь|Абразив/.test(r.name)),
    'вода/ветошь попали в оборудование');
});

ok('СИЗ отдельным разделом', () => {
  assert.strictEqual(split.ppe.length, 1, 'СИЗ: ' + split.ppe.length);
  assert.ok(/Перчатки/.test(split.ppe[0].name));
});

// ── 2. Разделы сметы ──────────────────────────────────────────────────────
ok('закупка оборудования (G) содержит только технику', () => {
  const names = split.section_g.map((r) => r.name).join(' | ');
  assert.ok(!/Вода|Ветошь|Абразив|Перчатки/.test(names),
    'в закупку оборудования попали материалы: ' + names);
  assert.ok(/пескоструйн|Компрессор/i.test(names), 'техника не попала в G: ' + names);
});

ok('аренда (H) отделена от закупки', () => {
  assert.strictEqual(split.section_h.length, 1);
  assert.ok(/Кран/.test(split.section_h[0].name));
});

// ── 3. Деньги ─────────────────────────────────────────────────────────────
ok('сумма закупки оборудования считается (G > 0)', () => {
  assert.ok(split.totals.purchase_sum > 0,
    'G = ' + split.totals.purchase_sum + ' — цена снова потерялась');
  assert.strictEqual(split.totals.purchase_sum, 800000, 'G сумма = ' + split.totals.purchase_sum);
});

ok('сумма аренды считается (H > 0)', () => {
  assert.strictEqual(split.totals.rent_sum, 25000, 'H сумма = ' + split.totals.rent_sum);
});

ok('материалы входят в себестоимость отдельной суммой', () => {
  assert.ok(split.totals.materials_sum > 0, 'материалы = ' + split.totals.materials_sum);
});

ok('cost_sum = G + H + материалы', () => {
  const expect = split.totals.purchase_sum + split.totals.rent_sum + split.totals.materials_sum;
  assert.strictEqual(split.totals.cost_sum, Math.round(expect * 100) / 100,
    'cost_sum = ' + split.totals.cost_sum + ', ожидалось ' + expect);
});

// ── 4. Старые записи без `kind` определяются по имени ─────────────────────
ok('строка без kind: ветошь → consumable', () => {
  const s = mtr.splitForSmeta([{ name: 'Ветошь обтирочная', qty: 5, unit: 'кг', source: 'purchase', price: 300 }]);
  assert.strictEqual(s.materials_purchase.length, 1, 'ветошь не опознана как материал');
});

ok('строка без kind: газоанализатор → ppe', () => {
  const s = mtr.splitForSmeta([{ name: 'Газоанализатор многоканальный', qty: 2, unit: 'шт', source: 'purchase', price: 70000 }]);
  assert.strictEqual(s.ppe.length, 1, 'газоанализатор не опознан как СИЗ');
});

ok('строка без kind: установка → equipment', () => {
  const s = mtr.splitForSmeta([{ name: 'Установка гидроструйной очистки', qty: 1, unit: 'шт', source: 'purchase', price: 350000 }]);
  assert.strictEqual(s.equipment.length, 1);
});

// ── 5. UI: две таблицы, а не свалка ───────────────────────────────────────
const UI = fs.readFileSync(path.join(root, 'public/assets/js/mimir_stages_ui.js'), 'utf8');

ok('UI делит МТР на оборудование / материалы / СИЗ', () => {
  assert.ok(/Оборудование и оснастка/.test(UI), 'нет группы «Оборудование и оснастка»');
  assert.ok(/Материалы\s*·/.test(UI) || /Материалы ·/.test(UI), 'нет группы «Материалы»');
  assert.ok(/СИЗ\s*·/.test(UI) || /СИЗ ·/.test(UI), 'нет группы «СИЗ»');
});

ok('UI предупреждает о строках без количества', () => {
  assert.ok(/без количества/i.test(UI), 'нет предупреждения о нулевом количестве');
});

ok('UI не превращает пустое поле в ноль при сохранении', () => {
  assert.ok(/qtyRaw === '' \? null/.test(UI), 'пустое количество записывается как 0');
});

ok('CSS содержит стиль подзаголовка группы', () => {
  const CSS = fs.readFileSync(path.join(root, 'public/assets/css/mimir-stages.css'), 'utf8');
  assert.ok(/\.mst-block__sub/.test(CSS), 'нет стиля .mst-block__sub');
});

// ── 6. Контур: qty не подставляется единицей молча ────────────────────────
const AI = fs.readFileSync(path.join(root, 'src/services/mimir-tender-stages-ai.js'), 'utf8');

ok('normalizeMtrRow не ставит qty = 1 молча', () => {
  assert.ok(/qty_known/.test(AI), 'нет признака qty_known');
  const block = AI.slice(AI.indexOf('function normalizeMtrRow'), AI.indexOf('function generateMtr'));
  assert.ok(/qty\s*=\s*qtyKnown\s*\?/.test(block),
    'нормализатор по-прежнему подставляет единицу');
});

ok('generateMtr возвращает equipment / materials / ppe', () => {
  const block = AI.slice(AI.indexOf('function generateMtr'));
  assert.ok(/equipment:\s*equipmentRows/.test(block), 'нет поля equipment');
  assert.ok(/materials:\s*consumableRows/.test(block), 'нет поля materials');
  assert.ok(/ppe:\s*ppeRows/.test(block), 'нет поля ppe');
});

// ── 7. Контур анализа: цена и kind доезжают до состояния ──────────────────
const RUNNER = fs.readFileSync(path.join(root, 'src/services/analyze-runner.js'), 'utf8');

ok('analyze-runner передаёт price при слиянии МТР', () => {
  assert.ok(/price:\s*Number\(r\.price\)\s*>\s*0/.test(RUNNER),
    'цена теряется при слиянии — смета получит price = 0');
});

ok('analyze-runner передаёт kind при слиянии МТР', () => {
  assert.ok(/kind:\s*r\.kind/.test(RUNNER), 'тип ресурса теряется');
});

ok('analyze-runner передаёт справочник техники в buildMtr', () => {
  assert.ok(/equipment_norms:\s*Array\.isArray\(mtrCatalog\.equipment\)/.test(RUNNER),
    'на первичном анализе справочник не участвует');
});

ok('analyze-runner передаёт документы в агент МТР', () => {
  const block = RUNNER.slice(RUNNER.indexOf('generateMtr('), RUNNER.indexOf('generateMtr(') + 1200);
  assert.ok(/documents:\s*\(documents/.test(block),
    'агент МТР не видит полных текстов документов');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
