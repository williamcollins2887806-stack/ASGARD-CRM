'use strict';
/**
 * D-580 (WP2-2.3): calc_check + tender-cost-formula + verifyAnswerArithmetic.
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.DB_PORT || '1';
process.env.DB_NAME = process.env.DB_NAME || 'unit_test';
process.env.DB_USER = process.env.DB_USER || 'unit_test';

const assert = require('assert');
const path = require('path');

let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log('  PASS  ' + n + (e ? ' — ' + e : '')); } else { fail++; console.log('  FAIL  ' + n + ' — ' + (e || '')); } };

(async () => {
  const f = require('../src/services/tender-cost-formula');
  const tools = require('../src/services/mimir-agent-tools');
  const api = require('../src/routes/mimir_chat_api');

  console.log('=== 1. tender-cost-formula: базы и проценты ===');
  {
    const r = f.computeTenderCost({ blocks: { personnel: 100000, current_costs: 20000, travel: 10000, transport: 5000, chemistry: 15000 } });
    ok('ФОТ-налог 55% от personnel = 55000', r.fot_tax === 55000);
    ok('персонал с налогом = 155000', r.personnel_with_tax === 155000);
    ok('прямые = 155000+20000+10000+5000 = 190000', r.direct === 190000, String(r.direct));
    ok('накладные 15% от ПРЯМЫХ (не от subtotal с химией) = 28500', r.overhead === 28500, String(r.overhead));
    ok('расходные 3% от прямых = 5700', r.consumables === 5700, String(r.consumables));
    ok('промежуточная = 190000+15000+28500+5700 = 239200', r.subtotal_with_overhead === 239200, String(r.subtotal_with_overhead));
    ok('непредвиденные 12% от (прямые+накладные+расходные) = 28704', r.contingency === 28704, String(r.contingency));
    ok('себестоимость = 239200+28704 = 267904', r.total_cost === 267904, String(r.total_cost));
    ok('наценка минимум ×2 → 535808', r.total_with_margin === 535808, String(r.total_with_margin));
    ok('НДС 20% (не 22%) = 107161.60', r.vat === 107161.6, String(r.vat));
    ok('basis поясняет базы', /от прямых/.test(r.basis.overhead) && /прямые \+ накладные/.test(r.basis.contingency));
    ok('копейки целые', Number.isInteger(r.cents.total_cost) && Number.isInteger(r.cents.vat));
  }
  {
    // Копейки: 1.005 → 101 копеек (half-up), не 100 из-за float.
    ok('cents(1.005) = 101 (half-up)', f.cents(1.005) === 101, String(f.cents(1.005)));
    ok('cents(0.1+0.2) = 30', f.cents(0.1 + 0.2) === 30);
    const r2 = f.computeTenderCost({ blocks: { personnel: 12345.67, chemistry: 0.05 }, settings: { overhead_pct: 12.5 } });
    ok('дробный процент 12.5% считается в копейках', Number.isInteger(r2.cents.overhead));
  }

  console.log('\n=== 2. calc_check mode=tender ===');
  {
    const out = JSON.parse(await tools.executeTool({ query: async () => ({ rows: [] }) }, { id: 1, role: 'director' },
      'calc_check', { mode: 'tender', blocks: { personnel: 100000, chemistry: 15000 } }));
    // прямые = 155000; накладные 15% = 23250; расходные 3% = 4650;
    // subtotal_with_overhead = 155000 + 15000 + 23250 + 4650 = 197900;
    // непредвиденные 12% = 23748; себестоимость = 221648.
    ok('ok:true, прямые 155000', out.ok === true && out.direct === 155000, JSON.stringify({ direct: out.direct }));
    ok('total_cost = 221648', out.total_cost === 221648, String(out.total_cost));
  }

  console.log('\n=== 3. calc_check mode=items: ловит 210 051 ≠ 200 051 ===');
  {
    const out = JSON.parse(await tools.executeTool({ query: async () => ({ rows: [] }) }, { id: 1, role: 'director' },
      'calc_check', { mode: 'items', items: [
        { name: 'A', qty: 3, price: 70017 },
        { name: 'B', qty: 1, price: 0 },
      ], expected: 200051 }));
    ok('ok:false при несовпадении итога', out.ok === false, JSON.stringify(out));
    ok('total = 210051, expected 200051, diff = 10000', out.total === 210051 && out.expected === 200051 && out.diff === 10000,
      JSON.stringify({ total: out.total, expected: out.expected, diff: out.diff }));
    ok('match:false', out.match === false);
  }
  {
    const out = JSON.parse(await tools.executeTool({ query: async () => ({ rows: [] }) }, { id: 1, role: 'director' },
      'calc_check', { mode: 'items', items: [
        { name: 'A', qty: 2, price: 100.5 },
        { name: 'B', qty: 1, price: 99.5 },
      ] }));
    ok('корректный итог 300.50 → ok:true', out.ok === true && out.total === 300.5, JSON.stringify({ ok: out.ok, total: out.total }));
  }
  {
    // Строка с неверной суммой (claimed) ловится.
    const out = JSON.parse(await tools.executeTool({ query: async () => ({ rows: [] }) }, { id: 1, role: 'director' },
      'calc_check', { mode: 'items', items: [{ name: 'A', qty: 2, price: 100, sum: 250 }] }));
    ok('неверная сумма строки 2×100=250 → ok:false, match:false, diff:-50',
      out.ok === false && out.rows[0].match === false && out.rows[0].diff === -50, JSON.stringify(out.rows[0]));
  }

  console.log('\n=== 4. calc_check mode=expr ===');
  {
    const out = JSON.parse(await tools.executeTool({ query: async () => ({ rows: [] }) }, { id: 1, role: 'director' },
      'calc_check', { mode: 'expr', expr: '210 051 + 15 000 = 200 051' }));
    ok('неверное равенство ловится', out.ok === false && out.rows[0].match === false, JSON.stringify(out.rows[0]));
  }
  {
    const out = JSON.parse(await tools.executeTool({ query: async () => ({ rows: [] }) }, { id: 1, role: 'director' },
      'calc_check', { mode: 'expr', expr: '10% от 5000 = 500; 1200*350 = 420000' }));
    ok('проценты «10% от 5000» и умножение верны → ok:true',
      out.ok === true && out.rows.length === 2, JSON.stringify(out));
  }
  {
    const out = JSON.parse(await tools.executeTool({ query: async () => ({ rows: [] }) }, { id: 1, role: 'director' },
      'calc_check', { mode: 'expr', expr: 'require("fs")' }));
    ok('опасное выражение отклоняется (только числа и + - * /)', out.ok === false && /недопустимые символы/.test(JSON.stringify(out)), JSON.stringify(out));
  }

  console.log('\n=== 5. verifyAnswerArithmetic (ответ до done) ===');
  {
    const bad = 'Расчёт:\n210 051 + 15 000 = 200 051 ₽\nИтого к оплате 200 051.';
    const c = api.verifyAnswerArithmetic(bad);
    ok('ловит 210051+15000=200051', c.length === 1 && /210 051 \+ 15 000 = 225 051/.test(c[0]) && /200 051/.test(c[0]), c.join(' | '));
  }
  {
    const good = 'Расчёт:\n210 051 + 15 000 = 225 051 ₽';
    ok('корректное равенство без concern', api.verifyAnswerArithmetic(good).length === 0, api.verifyAnswerArithmetic(good).join(' | '));
  }
  {
    const tbl = '| Позиция | Сумма |\n|---|---|\n| Работы | 100 000 |\n| Материалы | 50 000 |\n| Итого | 200 000 |';
    const c = api.verifyAnswerArithmetic(tbl);
    ok('ловит неверный итог таблицы (150000 ≠ 200000)', c.length === 1 && /150 000/.test(c[0]) && /200 000/.test(c[0]), c.join(' | '));
    const tblOk = '| Позиция | Сумма |\n|---|---|\n| Работы | 100 000 |\n| Материалы | 50 000 |\n| Итого | 150 000 |';
    ok('корректный итог таблицы — 0 concern', api.verifyAnswerArithmetic(tblOk).length === 0, api.verifyAnswerArithmetic(tblOk).join(' | '));
  }

  console.log('\n=== 6. Инструмент зарегистрирован ===');
  {
    const defs = tools.getToolDefinitions();
    const d = defs.find((x) => x.function.name === 'calc_check');
    ok('calc_check в DEFS', !!d && d.function.parameters.properties.mode);
    ok('calc_check не write', !tools.WRITE_TOOLS.has('calc_check'));
    const src = require('fs').readFileSync(path.join(__dirname, '..', 'src/routes/mimir_chat_api.js'), 'utf8');
    ok('verifyAnswerArithmetic вызывается перед done', /for \(const ac of verifyAnswerArithmetic\(full\)\)/.test(src));
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
})();
