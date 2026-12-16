#!/usr/bin/env node
'use strict';
/**
 * tests/mimir-norms-coverage.test.js — норма считается для КАЖДОЙ позиции.
 *
 * ── Дефект 07.12.2026 (жалоба Дениса, тендер 2230) ────────────────────────
 * «Разнеси в форму объёмы» → «изменено 8, не удалось 1»; в карточке 44
 * позиции, но 22 без метода и 23 без часов. Разбор показал три причины,
 * и каждая ломала норму молча:
 *
 *   1. `p.id = m.id || null` в пути «документ → позиции»: если модель не
 *      назвала id, позиция уходила с `id: null`. Интерфейс не мог привязать
 *      строку, карточка выглядела ПУСТОЙ при полной базе.
 *   2. Категория ставилась только моделью. Позиция-тег («СО 2203») её не
 *      получала, а `analyze-runner` считает норму только при наличии
 *      категории — 23 позиции оставались без часов.
 *   3. `resolveTubes` не умел п.м → трубки. Ведомость даёт «1736 п.м»,
 *      норма ждёт «трубки» — расчёт отвечал «объёмы в другой единице»,
 *      хотя справочник для труб живой (8 норм).
 *
 * Проверки:
 *   N1 у каждой позиции есть непустой id;
 *   N2 позиция-тег (п.м + трубки) получает категорию tubes;
 *   N3 ГМО/шарошки распознаются без слова «трубки»;
 *   N4 п.м ÷ длина = трубки, и норма считается;
 *   N5 метод, которого нет в справочнике, заменяется валидным;
 *   N6 чек-лист: заглушка q4 помечена pending_call, а не как ответ.
 *
 * Usage: node tests/mimir-norms-coverage.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

let passed = 0;
let failed = 0;
function check(label, fn) {
  try { fn(); passed += 1; console.log('PASS ' + label); }
  catch (e) { failed += 1; console.log('FAIL ' + label + ' — ' + e.message); }
}

const AI = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-tender-stages-ai.js'), 'utf8');
const STAGES = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-tender-stages.js'), 'utf8');
const NORMS = fs.readFileSync(path.join(ROOT, 'src', 'services', 'work-norms.js'), 'utf8');
const AUTOFILL = fs.readFileSync(path.join(ROOT, 'src', 'services', 'checklist-autofill.js'), 'utf8');

(async () => {
  const stages = require(path.join(ROOT, 'src', 'services', 'mimir-tender-stages'));
  const normInputs = require(path.join(ROOT, 'src', 'services', 'norm-inputs'));

  // ── N1: id есть у КАЖДОЙ позиции ─────────────────────────────────────
  check('N1 позиция без id модели получает свой id', () => {
    // В пути «документ → позиции» не должно остаться `id: null`.
    // Ищем КОД, а не упоминание в комментарии: объяснение «здесь стояло
    // `p.id = m.id || null`» полезно и должно остаться.
    const codeLines = AI.split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l));
    const live = codeLines.join('\n');
    assert.ok(!/p\.id\s*=\s*m\.id\s*\|\|\s*null/.test(live),
      'осталось `p.id = m.id || null` — позиции снова уйдут без id');
    assert.ok(/Гарантия id для КАЖДОЙ позиции/.test(AI),
      'нет гарантии id для позиций без совпадения с моделью');
    assert.ok(/p\.id = rowNo \? 'row-'/.test(AI),
      'id не генерируется из номера строки ведомости');
  });

  // ── N2: позиция-тег получает категорию ───────────────────────────────
  check('N2 позиция-тег (п.м + трубки) → категория tubes', () => {
    const cases = [
      { name: 'СО 2203', unit: 'п.м', tubes: 434, dn_mm: 25, length_m: 4 },
      { name: 'EV 2301', unit: 'п.м', tubes: 933, dn_mm: 32, length_m: 5.5 },
      { name: '2/1/01', unit: 'п.м', tubes: 170, dn_mm: 25, length_m: 2.5 },
      { name: 'НХ 2301', unit: 'п.м', tubes: 782, dn_mm: 25, length_m: 5 }
    ];
    for (const c of cases) {
      const g = stages.guessCategory(c);
      assert.ok(g && g.category_code === 'tubes',
        '«' + c.name + '» не распознана как tubes: ' + JSON.stringify(g));
    }
    // Трубопровод (п.м БЕЗ трубок) не должен уйти в tubes.
    const pipe = stages.guessCategory({ name: 'Труба Ду100', unit: 'п.м' });
    assert.ok(!pipe || pipe.category_code !== 'tubes',
      'трубопровод ошибочно стал tubes');
  });

  // ── N3: ГМО без слова «трубки» ───────────────────────────────────────
  check('N3 ГМО/шарошки распознаются без слова «трубки»', () => {
    for (const n of ['Чистка шарошками (ГМО) EV 2301', 'ГМО трубного пучка', 'шарошки']) {
      const g = stages.guessCategory({ name: n, unit: 'п.м' });
      assert.ok(g && g.category_code === 'tubes' && g.method_code === 'gmo',
        '«' + n + '» → ' + JSON.stringify(g));
    }
  });

  // ── N4: п.м → трубки и расчёт нормы ──────────────────────────────────
  check('N4 п.м ÷ длина = трубки, входы нормы заполнены', () => {
    const inputs = normInputs.inputsForPosition({
      name: 'СО 2203', unit: 'п.м', volume: 1736, tubes: 434,
      dn_mm: 25, length_m: 4, category_code: 'tubes', method_code: 'gdo'
    }, { categories: [] });
    assert.strictEqual(Number(inputs.tubes), 434,
      'трубки не заполнены: ' + JSON.stringify(inputs));
    assert.strictEqual(Number(inputs.length_m), 4,
      'длина трубки не заполнена: ' + JSON.stringify(inputs));
    // Пересчёт есть и в самой норме — для случая, когда tubes не задан явно.
    assert.ok(/погонные метры → трубки/.test(NORMS),
      'resolveTubes не умеет пересчёт п.м → трубки');
    assert.ok(/volume \/ len/.test(NORMS), 'нет арифметики объём ÷ длина');
  });

  check('N4 норма для труб выбирается по единице п.м', () => {
    // `unitFits` и скоринг должны принимать п.м для «трубных» норм.
    assert.ok(/ratePerTube/.test(NORMS), 'нет признака «норма на трубку»');
    assert.ok(/wantLinear && rateIsTube|rateIsTube/.test(NORMS),
      'скоринг не принимает п.м для трубных норм');
  });

  // ── N5: невалидный метод заменяется ──────────────────────────────────
  check('N5 метод вне справочника заменяется валидным', () => {
    assert.ok(/method_replaced_from/.test(AI),
      'метод модели не проверяется по каталогу — `hydro` для tubes ломает норму');
  });

  // ── N6: заглушки чек-листа ───────────────────────────────────────────
  check('N6 q4-заглушка помечена pending_call, а не как ответ', () => {
    const i = AUTOFILL.indexOf('плановая или внеплановая — в документах не указано');
    assert.ok(i > 0, 'не найдена заглушка q4');
    const seg = AUTOFILL.slice(i, i + 400);
    assert.ok(/pending_call: true/.test(seg),
      'q4 считается ЗАПОЛНЕННЫМ, хотя это вопрос');
  });

  // ── N7: сессии и нормы доступны для проверки ─────────────────────────
  check('N7 разбор вызывает guessCategory для позиций из документа', () => {
    assert.ok(/stages\.guessCategory\(p\)/.test(AI),
      'категория по-прежнему берётся только у модели');
    assert.ok(/category_guessed/.test(AI),
      'нет пометки, что категория подобрана (РП должен видеть)');
  });

  console.log('\n=== ИТОГ ===');
  console.log(failed ? `ПРОВАЛОВ: ${failed}` : `ВСЁ ЗЕЛЁНОЕ: ${passed} проверок`);
  process.exit(failed ? 1 : 0);
})();
