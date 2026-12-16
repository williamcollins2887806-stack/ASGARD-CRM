#!/usr/bin/env node
'use strict';
/**
 * tests/mimir-calc-stage.test.js — смета только после закрытого анализа.
 *
 * ── Канон (04.12.2026, правка заказчика) ─────────────────────────────────
 * Анализ и просчёт — РАЗНЫЕ конвейеры:
 *   анализ:  intake → read → clarify → dv → tech → decision
 *   просчёт: calc_plan → calc_smeta → done
 * Анализ закрывается решением «подаём» (stage=done) и денег не содержит.
 * Смета собирается только когда карточка перешла в просчёт.
 *
 * ── Дефект, который это закрывает ────────────────────────────────────────
 * `run_calc` проверял только права и не смотрел стадию. У Дениса сессия
 * 2230 стояла в `dv` (анализ открыт), и «посчитай» собирало смету по
 * незавершённому разбору. То же у edit_finance, edit_estimate,
 * finalize_calc и save_to_card(kind='calc').
 *
 * Проверки:
 *   C1 из dv / tech / decision — отказ, текст называет этап;
 *   C2 из calc_plan / calc_smeta / done — проходит;
 *   C3 блокирующий пробел блокирует, неблокирующий — нет;
 *   C4 гейт применяется во ВСЕХ пяти денежных инструментах;
 *   C5 отказ не подменяется выдуманными цифрами;
 *   C6 в finalize_calc нет второй копии проверки (одна логика).
 *
 * Usage: node tests/mimir-calc-stage.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src', 'services', 'mimir-agent-tools.js');
const src = fs.readFileSync(SRC, 'utf8');

let passed = 0;
let failed = 0;
function check(label, fn) {
  try { fn(); passed += 1; console.log('PASS ' + label); }
  catch (e) { failed += 1; console.log('FAIL ' + label + ' — ' + e.message); }
}

/** Вырезать функцию по балансу скобок (объявления могут идти в любом порядке). */
function grab(name) {
  const i = src.indexOf('async function ' + name);
  if (i < 0) throw new Error('нет функции ' + name);
  const open = src.indexOf('{', i);
  let depth = 0;
  for (let j = open; j < src.length; j += 1) {
    if (src[j] === '{') depth += 1;
    else if (src[j] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(i, j + 1);
    }
  }
  throw new Error('не закрыта ' + name);
}

// ── Загружаем настоящий assertCalcStage в песочницу с поддельным stageSvc ──
const fnSrc = grab('assertCalcStage');
const stageReal = require(path.join(ROOT, 'src', 'services', 'mimir-tender-stages'));

function makeGate(stage, state) {
  const sandbox = {
    module: { exports: {} },
    require: (p) => {
      if (/mimir-tender-stages/.test(p)) {
        return {
          isCalcStage: stageReal.isCalcStage,
          STAGE_LABELS: stageReal.STAGE_LABELS,
          normalizeState: () => state,
          loadStage: async () => ({ stage, state })
        };
      }
      return require(p);
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSrc + '\nmodule.exports = assertCalcStage;', sandbox);
  return sandbox.module.exports;
}

const EMPTY = { gaps: [], positions: [], calc: {} };

(async () => {
  // ── C1: анализ открыт — отказ ─────────────────────────────────────────
  for (const stage of ['intake', 'read', 'clarify', 'dv', 'tech', 'decision']) {
    const gate = makeGate(stage, EMPTY);
    const res = await gate(null, 's1');
    check(`C1 этап «${stage}» — отказ с названием этапа`, () => {
      assert.strictEqual(res.ok, false, 'гейт пропустил ' + stage);
      assert.strictEqual(res.code, 'WRONG_STAGE');
      const label = stageReal.STAGE_LABELS[stage];
      assert.ok(label && res.message.indexOf(label) !== -1,
        'в тексте нет этапа «' + label + '»: ' + res.message);
      assert.ok(/анализ ещё не закрыт/.test(res.message),
        'не сказано, что анализ не закрыт');
    });
  }

  // ── C2: просчёт — пропуск ─────────────────────────────────────────────
  for (const stage of ['calc_plan', 'calc_smeta', 'done']) {
    const gate = makeGate(stage, EMPTY);
    const res = await gate(null, 's1');
    check(`C2 этап «${stage}» — пропускает`, () => {
      assert.strictEqual(res.ok, true, 'гейт не пропустил ' + stage + ': ' + res.message);
      assert.strictEqual(res.stage, stage);
    });
  }

  // ── C3: блокирующие пробелы ───────────────────────────────────────────
  {
    const blocking = {
      gaps: [
        { id: 'schedule', label: 'Нет сроков работ', blocking: true, resolved: false },
        { id: 'contact', label: 'Нет контакта', blocking: false, resolved: false }
      ],
      positions: [], calc: {}
    };
    const gate = makeGate('calc_plan', blocking);
    const res = await gate(null, 's1');
    check('C3 блокирующий пробел — отказ', () => {
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.code, 'BLOCKING_GAPS');
      assert.ok(/schedule/.test(res.message), 'не назван пробел: ' + res.message);
      assert.ok(!/contact/.test(res.message), 'неблокирующий попал в отказ');
    });
  }
  {
    // Закрытый и пропущенный блокирующие пробелы не мешают.
    const closed = {
      gaps: [
        { id: 'a', blocking: true, resolved: true },
        { id: 'b', blocking: true, waived: true },
        { id: 'c', blocking: false, resolved: false }
      ],
      positions: [], calc: {}
    };
    const gate = makeGate('calc_plan', closed);
    const res = await gate(null, 's1');
    check('C3 закрытые и waive-пробелы не мешают', () => {
      assert.strictEqual(res.ok, true, 'заблокировал зря: ' + res.message);
    });
  }

  // ── C4: гейт во всех пяти инструментах ────────────────────────────────
  check('C4 гейт применён в 5 денежных инструментах', () => {
    const tools = ['run_calc', 'edit_finance', 'edit_estimate', 'finalize_calc', 'save_to_card'];
    for (const t of tools) {
      // Ищем объявление инструмента и срез до следующего `async`.
      const i = src.indexOf('async ' + t + '(db, user, args)');
      assert.ok(i > 0, 'нет инструмента ' + t);
      const next = src.indexOf('async ', i + 10);
      const body = src.slice(i, next > 0 ? next : src.length);
      assert.ok(/assertCalcStage\(/.test(body),
        t + ' не проверяет стадию — деньги можно собрать на открытом анализе');
    }
  });

  // ── C5: отказ честный, без выдуманных цифр ────────────────────────────
  check('C5 отказ не содержит выдуманных сумм', () => {
    const gate = makeGate('dv', EMPTY);
    return gate(null, 's1').then((res) => {
      assert.ok(!/\d{4,}/.test(res.message),
        'в отказе есть числа-суммы: ' + res.message);
      assert.ok(/Сначала закрой/.test(res.message),
        'не сказано, что делать');
    });
  });

  // ── C6: одна логика пробелов, а не две копии ──────────────────────────
  check('C6 finalize_calc не дублирует проверку пробелов', () => {
    const i = src.indexOf('async finalize_calc(db, user, args)');
    const next = src.indexOf('async ', i + 10);
    const body = src.slice(i, next > 0 ? next : src.length);
    assert.ok(/assertCalcStage\(/.test(body), 'finalize_calc не зовёт общий гейт');
    // Старая копия фильтра блокирующих пробелов должна уйти.
    assert.ok(!/filter\(\(g\) => !g\.resolved && !g\.waived && g\.blocking\)/.test(body),
      'в finalize_calc осталась вторая копия проверки пробелов');
  });

  console.log('\n=== ИТОГ ===');
  console.log(failed ? `ПРОВАЛОВ: ${failed}` : `ВСЁ ЗЕЛЁНОЕ: ${passed} проверок`);
  process.exit(failed ? 1 : 0);
})();
