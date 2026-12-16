#!/usr/bin/env node
'use strict';
/**
 * Гейт карточки анализа 10.12.2026 ↔ инструменты Мимира:
 * is_warranty сохраняется, даты патчатся, edit_visits зеркалит даты на строки.
 *
 * Usage: node tests/mimir-dv-card-gate.test.js
 */
const assert = require('assert');
const path = require('path');
if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const stages = require(path.join(__dirname, '..', 'src', 'services', 'mimir-tender-stages'));
const chat = require(path.join(__dirname, '..', 'src', 'services', 'mimir-chat'));

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

check('R1 is_warranty true через patch', () => {
  const st = { positions: [{ id: 'p1', name: 'А', volume: 1, unit: 'шт', mh: 10 }] };
  const out = stages.applyPositionPatch(st, 'p1', { is_warranty: 'гарант' });
  assert.strictEqual(out.positions[0].is_warranty, true);
});

check('R2 is_warranty false через patch', () => {
  const st = { positions: [{ id: 'p1', name: 'А', volume: 1, unit: 'шт', mh: 10 }] };
  const out = stages.applyPositionPatch(st, 'p1', { is_warranty: false });
  assert.strictEqual(out.positions[0].is_warranty, false);
});

check('R3 period_start/end через patch (ДД.ММ.ГГГГ)', () => {
  const st = { positions: [{ id: 'p1', name: 'А', volume: 1, unit: 'шт', mh: 10 }] };
  const out = stages.applyPositionPatch(st, 'p1', {
    period_start: '01.03.2027', period_end: '15.03.2027'
  });
  assert.strictEqual(out.positions[0].period_start, '2027-03-01');
  assert.strictEqual(out.positions[0].period_end, '2027-03-15');
});

check('R4 normalizeDv сохраняет is_warranty', () => {
  const dv = stages.normalizeDv({
    positions: [{
      id: 'p1', name: 'Чистка', volume: 10, unit: 'м2', mh: 20,
      is_warranty: true, period_start: '2027-04-01', period_end: '2027-04-10'
    }]
  }, { categories: [] });
  const p = (dv.positions || [])[0];
  assert.ok(p, 'нет позиции');
  assert.strictEqual(p.is_warranty, true);
  assert.strictEqual(p.period_start, '2027-04-01');
});

check('R5 edit_visits копирует даты на строки без дат', () => {
  const st = {
    positions: [
      { id: 'p1', name: 'А', volume: 1, unit: 'шт', mh: 8 },
      { id: 'p2', name: 'Б', volume: 2, unit: 'шт', mh: 12, period_start: '2027-01-01', period_end: '2027-01-05' }
    ]
  };
  const applied = stages.applyVisitPatch(st, {
    visits: [{ id: 'v1', period_start: '2027-06-01', period_end: '2027-06-20' }]
  });
  const p1 = applied.state.positions.find((x) => x.id === 'p1');
  const p2 = applied.state.positions.find((x) => x.id === 'p2');
  assert.strictEqual(p1.period_start, '2027-06-01');
  assert.strictEqual(p1.period_end, '2027-06-20');
  // Ручные даты p2 не затираем.
  assert.strictEqual(p2.period_start, '2027-01-01');
  assert.strictEqual(p2.period_end, '2027-01-05');
});

check('R6 промпт знает правило 2е (не выдумывать ФИО) и 2ж (гейт карточки)', () => {
  const src = require('fs').readFileSync(
    path.join(__dirname, '..', 'src', 'services', 'mimir-chat.js'), 'utf8'
  );
  assert.ok(src.indexOf('2е.') >= 0 && /не выдумывай ФИО/i.test(src), 'нет 2е');
  assert.ok(src.indexOf('2ж.') >= 0 && /ГОТОВНОСТЬ К/.test(src), 'нет 2ж');
  assert.ok(typeof chat.buildSystemPrompt === 'function' || src.indexOf('buildSystemPrompt') >= 0
    || src.indexOf('TOPIC_GUARD') >= 0 || src.indexOf('2ж.') >= 0);
});

console.log(fail ? ('FAIL ' + fail + '/' + (pass + fail)) : ('OK ' + pass + '/' + pass));
process.exit(fail ? 1 : 0);
