'use strict';
/**
 * Режим карточки «Отчёт»: показываем только то, что реально есть.
 *
 * ── История ──────────────────────────────────────────────────────────────
 * 1) Сначала закрытый анализ открывался обратно в анализе — РП не мог перейти
 *    в просчёт («а как просчёт открыть?»).
 * 2) Затем починили слишком широко: «анализ закрыт» стало синонимом «просчёт
 *    есть», и ТО по кнопке «Отчёт» попадал в пустую форму просчёта с баннером
 *    «Смета не рассчитана» — при отказе «не подаём» и при анализе без сметы.
 *
 * ── Действующий контракт (21.11.2026) ────────────────────────────────────
 * Режим выбирается по НАЛИЧИЮ расчёта (`AsgardRegistryApi.reviewDisplayMode`):
 *   • решение «не подаём»            → analysis (просчёта не бывает);
 *   • есть финал / цена / смета/ТКП  → calc;
 *   • иначе                          → analysis + плашка «Нужен просчёт»
 *                                      и кнопка перехода (у того, кто считает).
 *
 * Запуск: node tests/analysis-to-calc.test.js
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const vm = require('vm');

const root = path.join(__dirname, '..');
const tabSrc = fs.readFileSync(path.join(root, 'public/assets/js/registry_tab.js'), 'utf8');
const detailSrc = fs.readFileSync(path.join(root, 'public/assets/js/registry_detail.js'), 'utf8');
const modalSrc = fs.readFileSync(path.join(root, 'public/assets/js/rp_review_modal.js'), 'utf8');
const apiSrc = fs.readFileSync(path.join(root, 'public/assets/js/registry_api.js'), 'utf8');
const dutySrc = fs.readFileSync(path.join(root, 'public/assets/js/pm_duty.js'), 'utf8');

let n = 0;
function ok(name, fn) {
  try { fn(); n += 1; console.log('  ok   ' + name); }
  catch (e) { console.error('  FAIL ' + name + ' — ' + e.message); process.exitCode = 1; }
}

/** Загружает registry_api.js в песочницу: модуль браузерный, нужны заглушки. */
function loadRegistryApi() {
  const sandbox = {
    window: {},
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: () => Promise.reject(new Error('network disabled in test')),
    console,
    JSON,
    Number,
    Math,
    String,
    Object,
    Array,
    Promise,
    URLSearchParams
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(apiSrc, sandbox, { filename: 'registry_api.js' });
  return sandbox.window.AsgardRegistryApi;
}

const API = loadRegistryApi();

ok('reviewDisplayMode: отказ «не подаём» — всегда анализ', () => {
  const row = { rp_review: { decision: 'reject', is_final: true, work_price: 500000 } };
  assert.strictEqual(API.reviewDisplayMode(row), 'analysis');
});

ok('reviewDisplayMode: анализа нет вовсе — анализ', () => {
  assert.strictEqual(API.reviewDisplayMode({}), 'analysis');
  assert.strictEqual(API.reviewDisplayMode(null), 'analysis');
});

ok('reviewDisplayMode: анализ закрыт, но просчёта нет — анализ', () => {
  const row = {
    analysis_finalized_at: '2026-11-20T10:00:00Z',
    rp_review: {
      decision: 'submit',
      analysis_finalized_at: '2026-11-20T10:00:00Z',
      is_final: false,
      work_price: null,
      estimate_file_id: null,
      report_json: { mode: 'calc', summary: 'суть без сметы' }
    }
  };
  assert.strictEqual(API.reviewDisplayMode(row), 'analysis',
    'закрытый анализ без цены/сметы снова открывается как просчёт — пустая форма вернётся');
});

ok('reviewDisplayMode: есть цена работ — просчёт', () => {
  assert.strictEqual(API.reviewDisplayMode({ rp_review: { work_price: 1200000 } }), 'calc');
});

ok('reviewDisplayMode: есть файл сметы — просчёт', () => {
  assert.strictEqual(API.reviewDisplayMode({ rp_review: { estimate_file_id: 44 } }), 'calc');
});

ok('reviewDisplayMode: есть финальный отчёт — просчёт', () => {
  assert.strictEqual(API.reviewDisplayMode({ rp_review: { is_final: true, decision: 'submit' } }), 'calc');
});

ok('reviewDisplayMode: посчитанная смета в report_json — просчёт', () => {
  const row = {
    rp_review: {
      report_json: JSON.stringify({
        mode: 'calc',
        asgard_smeta: { template: 'asgard_v1', rows: [{ name: 'x' }], totals: { price_no_vat: 999000 } }
      })
    }
  };
  assert.strictEqual(API.reviewDisplayMode(row), 'calc');
});

ok('reviewDisplayMode: смета пришла строкой — тоже считается', () => {
  const row = {
    rp_review: {
      report_json: '{"asgard_smeta":{"totals":{"cost":150000}}}'
    }
  };
  assert.strictEqual(API.reviewDisplayMode(row), 'calc');
});

ok('calcEvidence не падает на битом report_json', () => {
  assert.doesNotThrow(() => API.calcEvidence({ rp_review: { report_json: '{не json' } }));
  assert.strictEqual(API.calcEvidence({ rp_review: { report_json: '{не json' } }), false);
});

// ── Точки применения хелпера ──────────────────────────────────────────────
ok('реестр: режим берётся из reviewDisplayMode', () => {
  const m = tabSrc.match(/const phaseMode = ([^;]+);/);
  assert.ok(m, 'не нашли phaseMode в registry_tab.js');
  assert.ok(/reviewDisplayMode/.test(m[1]), 'phaseMode не использует reviewDisplayMode: ' + m[1]);
});

ok('реестр: ячейка «Отчёт» тоже через reviewDisplayMode', () => {
  const i = tabSrc.indexOf("querySelectorAll('.reg-rp-edit, .reg-rp-view')");
  assert.ok(i > 0, 'не нашли обработчик кнопки отчёта');
  const block = tabSrc.slice(i, i + 1600);
  assert.ok(/reviewDisplayMode/.test(block), 'кнопка отчёта выбирает режим мимо хелпера');
});

ok('карточка тендера (detail): режим из reviewDisplayMode', () => {
  assert.ok(/reviewDisplayMode/.test(detailSrc), 'registry_detail.js не использует reviewDisplayMode');
});

ok('просчёты РП (pm_duty): режим из reviewDisplayMode', () => {
  assert.ok(/reviewDisplayMode/.test(dutySrc), 'pm_duty.js не использует reviewDisplayMode');
});

// ── Кнопка перехода в просчёт ────────────────────────────────────────────
ok('в карточке есть кнопка «Перейти к просчёту»', () => {
  assert.ok(/data-rp-open-calc/.test(modalSrc), 'нет кнопки перехода в просчёт');
  assert.ok(/Перейти к просчёту/.test(modalSrc), 'нет подписи кнопки');
});

ok('кнопка ведёт в AsgardRpCalcModal', () => {
  const i = modalSrc.indexOf('data-rp-open-calc');
  assert.ok(i > 0, 'нет кнопки');
  const handler = modalSrc.slice(modalSrc.indexOf("querySelectorAll('[data-rp-open-calc]')"));
  assert.ok(/AsgardRpCalcModal\.open/.test(handler.slice(0, 900)),
    'кнопка не открывает модуль просчёта — останется тупик');
});

ok('плашка «нужен просчёт» рисуется в любом режиме', () => {
  // Условие больше не должно требовать mode === 'calc': при отказе карточка
  // открывается в анализе, и человек должен видеть, почему просчёта нет.
  const i = modalSrc.indexOf('rp-review-calc-banner');
  assert.ok(i > 0, 'нет плашки');
  const before = modalSrc.slice(Math.max(0, i - 700), i);
  const cond = before.slice(before.lastIndexOf('if ('));
  assert.ok(!/mode === 'calc' &&/.test(cond),
    'плашка всё ещё привязана к mode === "calc": ' + cond.slice(0, 200));
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + n + ' проверок');
