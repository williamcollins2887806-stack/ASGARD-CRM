'use strict';
/**
 * Категория `service` / метод `inspect` для обследования и дефектовки.
 *
 * ── Дефект (19.11.2026, тендер 2176) ──────────────────────────────────────
 * Позиция «Обследование/дефектовка оборудования (муфта/клапан)» попадала
 * в категорию `vessels` через слово «оборудование» и получала метод
 * «чистка, гидродинамика». Работы по факту нет — есть услуга осмотра.
 * Нормы выработки (чел·ч/м²) к ней неприменимы.
 *
 * Запуск: node tests/dv-classify-service.test.js
 */

const assert = require('assert');
const path = require('path');
const root = path.join(__dirname, '..');
const { classifyOne, CATEGORY_METHODS } = require(path.join(root, 'src/services/dv-classify'));

let n = 0;
function ok(name, fn) {
  try { fn(); n += 1; console.log('  ok   ' + name); }
  catch (e) { console.error('  FAIL ' + name + ' — ' + e.message); process.exitCode = 1; }
}

const cases = [
  ['Обследование/дефектовка оборудования (муфта/клапан)', 'шт'],
  ['Дефектовка запорной арматуры', 'шт'],
  ['Обследование теплообменного аппарата Т-1', 'шт'],
  ['Техническое диагностирование трубопровода', 'м'],
  ['Дефектная ведомость по результатам обследования', 'шт'],
  ['Визуальный осмотр поверхности', 'м2']
];

ok('категория service объявлена в CATEGORY_METHODS', () => {
  assert.ok(Array.isArray(CATEGORY_METHODS.service), 'service нет в CATEGORY_METHODS');
  assert.ok(CATEGORY_METHODS.service.includes('inspect'), 'метода inspect нет');
});

cases.forEach(([name, unit]) => {
  ok('обследование/дефектовка → service/inspect: ' + name.slice(0, 45), () => {
    const r = classifyOne({ name, unit });
    assert.ok(r, 'правило не сработало — позиция без категории');
    assert.strictEqual(r.category_code, 'service', 'категория ' + r.category_code + ' вместо service');
    assert.strictEqual(r.method_code, 'inspect', 'метод ' + r.method_code + ' вместо inspect');
  });
});

// ── Регресс: реальные работы не должны стать «обследованием» ──────────────
const regression = [
  ['Зачистка ёмкости от нефтешлама', 'м3', 'vessels'],
  ['Гидроструйная очистка трубного пучка', 'м2', 'tubes'],
  ['Пескоструйная очистка корпуса печи', 'м2', 'repair_weld'],
  ['Очистка градирни от накипи', 'м2', 'towers_hvac'],
  ['Механическая очистка барабана котла', 'м2', 'boilers'],
  ['Промывка трубопровода', 'м', 'pipelines'],
  ['Демонтаж теплообменника', 'шт', 'mount']
];

regression.forEach(([name, unit, want]) => {
  ok('не сломана работа → ' + want + ': ' + name.slice(0, 42), () => {
    const r = classifyOne({ name, unit });
    assert.ok(r, 'категория потерялась: ' + name);
    assert.strictEqual(r.category_code, want,
      'получила ' + r.category_code + ' вместо ' + want + ' — правило inspect слишком широкое');
  });
});

// ── Услуга не должна требовать нормы выработки ────────────────────────────
ok('classifyPositions не ставит needs_classification для service', () => {
  const { classifyPositions } = require(path.join(root, 'src/services/dv-classify'));
  const res = classifyPositions([{ id: 'p1', name: 'Обследование/дефектовка оборудования', unit: 'шт', volume: 1 }]);
  const p = res.positions[0];
  assert.strictEqual(p.category_code, 'service');
  assert.strictEqual(p.needs_classification, false, 'услуга ошибочно помечена как требующая классификации');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + n + ' проверок');
