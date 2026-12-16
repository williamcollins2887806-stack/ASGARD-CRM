'use strict';
/**
 * Отчёт Мимира: живой файл с формулами (01.12.2026).
 *
 * Проверяем не «ok:true», а сам файл: перечитываем его ExcelJS и считаем
 * ячейки с формулами. Раньше отчёт отбивался на totals по заголовку
 * («Сумма, ₽» вместо key), и РП видел ошибку вместо таблицы.
 *
 * Сценарии:
 *  1. totals по заголовку — файл создаётся, есть SUBTOTAL.
 *  2. totals по key — тоже работает.
 *  3. Формат денег применён.
 *  4. Колонки-строки («Дата», «Сумма») принимаются.
 *  5. Пустой отчёт отклоняется с понятной причиной.
 *
 * Запуск: node tests/mimir-report-xlsx.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const ExcelJS = require('exceljs');
const reports = require('../src/services/report-any');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

async function formulasIn(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[0];
  let formulas = 0;
  let moneyFmt = 0;
  ws.eachRow((row) => {
    row.eachCell((cell) => {
      if (cell.value && typeof cell.value === 'object' && cell.value.formula) formulas += 1;
      if (cell.numFmt && /# ##0/.test(String(cell.numFmt))) moneyFmt += 1;
    });
  });
  return { formulas, moneyFmt, rows: ws.rowCount };
}

/**
 * Найти реальный путь файла: buildReport возвращает ОТНОСИТЕЛЬНЫЙ путь
 * внутри папки пользователя (`agent_files/<uid>/...`), а не абсолютный.
 * Это часть защиты (абсолютные пути запрещены), поэтому тест обязан
 * искать файл так же, как его находит инструмент.
 */
function absOf(rel) {
  const path = require('path');
  const af = require('../src/services/agent-file-tools');
  const dir = process.env.AGENT_FILES_DIR || path.join(process.cwd(), 'agent_files');
  // Перебираем вероятные корни: папка пользователя 1 и общая.
  const cands = [
    path.join(dir, '1', rel),
    path.join(dir, String(rel)),
    path.join(process.cwd(), rel),
    path.join(process.cwd(), 'agent_files', '1', rel)
  ];
  for (const c of cands) if (fs.existsSync(c)) return c;
  return cands[0];
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mimir-rep-'));

  // 1. totals по ЗАГОЛОВКУ — живой дефект
  {
    const spec = {
      title: 'Расходы по объекту',
      columns: [
        { key: 'num', label: 'Шифр' },
        { key: 'sum', label: 'Сумма, ₽' }
      ],
      rows: [['АС-1', 10000], ['АС-2', 6000]],
      totals: ['Сумма, ₽'],
      format: 'xlsx',
      path: 'label.xlsx'
    };
    const plan = reports.planReport(spec);
    check('totals по заголовку принимается', () => {
      assert.strictEqual(plan.ok, true, plan.error);
    });
    if (plan.ok) {
      const res = await reports.buildReport(1, spec);
      check('файл по заголовку создан', () => {
        assert.strictEqual(res.ok, true, res.error);
        assert.ok(fs.existsSync(absOf(res.path)), 'файла нет: ' + res.path);
      });
      if (res.ok) {
        const f = await formulasIn(absOf(res.path));
        check('в файле есть живая формула SUBTOTAL', () => {
          assert.ok(f.formulas > 0, 'формул 0 — итог молча пустой');
        });
        check('применён формат денег', () => {
          assert.ok(f.moneyFmt > 0, 'формат # ##0.00 не применён');
        });
      }
    }
  }

  // 2. totals по key
  {
    const spec = {
      title: 'По ключу',
      columns: [{ key: 'sum', label: 'Сумма, ₽' }],
      rows: [[5000]],
      totals: ['sum'],
      format: 'xlsx',
      path: 'key.xlsx'
    };
    const res = await reports.buildReport(1, spec);
    check('totals по key работает', () => {
      assert.strictEqual(res.ok, true, res.error);
    });
  }

  // 3. Колонки строками
  {
    const spec = {
      title: 'Колонки строками',
      columns: ['Дата', 'Статья', 'Сумма'],
      rows: [['01.04', 'материалы', 1000]],
      totals: ['Сумма'],
      format: 'xlsx',
      path: 'str.xlsx'
    };
    const res = await reports.buildReport(1, spec);
    check('колонки-строки принимаются', () => {
      assert.strictEqual(res.ok, true, res.error);
    });
  }

  // 4. Пустой отчёт
  {
    const bad = reports.planReport({ title: 'Пусто', columns: [{ key: 'a', label: 'A' }], rows: [] });
    check('пустой отчёт отклоняется', () => {
      assert.strictEqual(bad.ok, false);
      assert.ok(/query_data/.test(bad.error), 'нет подсказки: ' + bad.error);
    });
  }

  // 5. totals по несуществующей колонке
  {
    const bad = reports.planReport({
      title: 'Нет колонки',
      columns: [{ key: 'a', label: 'A' }],
      rows: [['x']],
      totals: ['Нет такой']
    });
    check('подытог по несуществующей колонке отклоняется', () => {
      assert.strictEqual(bad.ok, false);
      assert.ok(/подытог/.test(bad.error), bad.error);
    });
  }

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ОШИБКА:', e.message); process.exit(1); });
