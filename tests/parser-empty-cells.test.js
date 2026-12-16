'use strict';
/**
 * Гейт: пустые ячейки в таблице не сдвигают колонки.
 *
 * ── Дефект, который проверяем ─────────────────────────────────────────────
 * `tkp-parser` собирал строку через `row.eachCell({ includeEmpty: false })`
 * и падал значения в массив подряд. Пустая ячейка в середине строки
 * исчезала, и ВСЕ следующие значения съезжали влево. На ведомости 2138
 * «Период» (апрель/декабрь) оказывался под колонкой «Осадок_т», период
 * терялся, и две разные чистки одного аппарата схлопывались в одну.
 *
 * Проверка строит книгу с ПУСТЫМИ ячейками в середине и требует, чтобы
 * после извлечения текста «декабрь» остался в колонке периода.
 *
 * Запуск: node tests/parser-empty-cells.test.js
 */
const assert = require('assert');
const path = require('path');
const os = require('os');
const fs = require('fs');
const XLSX = require('xlsx');

const parser = require(path.join(__dirname, '..', 'src', 'services', 'tkp-parser'));

let pass = 0;
const failures = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { failures.push(name + ': ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}
async function checkAsync(name, fn) {
  try { await fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { failures.push(name + ': ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

/** Книга с шапкой из 8 колонок и ПУСТЫМИ ячейками в середине строк данных. */
function buildWorkbookWithGaps() {
  const aoa = [
    // Шапка: все 8 колонок заполнены.
    ['№', 'Наименование_позиция', 'Характер_отложений', 'Материал',
      'Длина_трубки_мм', 'Кол_во_трубок_шт', 'Объём_всего_за_год', 'Период'],
    // Данные: 'Материал' пуст — все значения после него не должны съехать.
    [1, 'теплообменник 2104L', 'иловые отложения', '', 6090, 899, 5474.91, 'апрель'],
    // 'Материал' пуст — второй период у того же аппарата.
    [2, 'теплообменник 2104L', 'иловые отложения', '', 6090, 899, 5474.91, 'декабрь'],
    // Пусты и 'Материал', и 'Длина_трубки_мм'.
    [3, 'холодильник 527', 'накипь', '', '', 120, 640, 'март']
  ];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '1_Дефектная_ведомость');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

(async () => {
  const buf = buildWorkbookWithGaps();

  await checkAsync('текст сохраняет значение периода после пустой ячейки', async () => {
    const r = await parser.extractTextOnly({
      buf, originalName: 'ведомость.xlsx', allowOcr: false
    });
    const text = String(r.text || '');
    assert.ok(text.includes('апрель'), 'в тексте нет «апрель»');
    assert.ok(text.includes('декабрь'), 'в тексте нет «декабрь»');
    assert.ok(text.includes('март'), 'в тексте нет «март»');
  });

  await checkAsync('структурный разбор видит период у всех трёх строк', async () => {
    const r = await parser.extractTextOnly({
      buf, originalName: 'ведомость.xlsx', allowOcr: false
    });
    const pos = (r.structure && Array.isArray(r.structure.positions)) ? r.structure.positions : [];
    if (!pos.length) throw new Error('структура не разобрана: positions=0');
    const withPeriod = pos.filter((p) => String(p.period || '').trim());
    assert.strictEqual(withPeriod.length, 3,
      'период распознан у ' + withPeriod.length + ' из ' + pos.length);
    const periods = withPeriod.map((p) => String(p.period).trim().toLowerCase()).sort();
    assert.deepStrictEqual(periods, ['апрель', 'декабрь', 'март'].sort(),
      'периоды: ' + periods.join(', '));
  });

  await checkAsync('две чистки одного аппарата не схлопываются', async () => {
    const r = await parser.extractTextOnly({
      buf, originalName: 'ведомость.xlsx', allowOcr: false
    });
    const pos = (r.structure && Array.isArray(r.structure.positions)) ? r.structure.positions : [];
    // Одно название, два периода — это ДВЕ позиции, а не одна.
    const same = pos.filter((p) => /2104L/i.test(String(p.name || '')));
    assert.strictEqual(same.length, 2,
      'строк «2104L» найдено ' + same.length + ', ожидалось 2');
    const keys = new Set(same.map((p) => String(p.period || '').toLowerCase()));
    assert.strictEqual(keys.size, 2, 'периоды не различаются: ' + [...keys].join(', '));
  });

  await checkAsync('длина трубки в мм переводится в метры', async () => {
    const r = await parser.extractTextOnly({
      buf, originalName: 'ведомость.xlsx', allowOcr: false
    });
    const pos = (r.structure && Array.isArray(r.structure.positions)) ? r.structure.positions : [];
    const row = pos.find((p) => /2104L/i.test(String(p.name || '')));
    if (!row) throw new Error('строка 2104L не найдена');
    // В файле 6090 мм — в позиции должно быть 6.09 м, а не 1 и не 6090.
    const len = Number(row.length_m);
    assert.ok(Number.isFinite(len) && len > 6 && len < 6.2,
      'length_m = ' + row.length_m + ', ожидалось 6.09');
  });

  console.log('\nитог: ' + pass + ' PASS, ' + failures.length + ' FAIL');
  if (failures.length) {
    failures.forEach((f) => console.log(' - ' + f));
    process.exit(1);
  }
})();
