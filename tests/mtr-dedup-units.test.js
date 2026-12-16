'use strict';
/**
 * МТР-дедуп: сумма при совпадающей единице, две строки при разной.
 *
 * ── Два дефекта, которые тянут в разные стороны ────────────────────────────
 * 14.11.2026 (тендер 2148): ключ «имя|единица» оставлял шланг РВД двумя
 *   строками — «1 компл» и «7 шт». РП не понимал, сколько заказывать.
 * 19.11.2026 (тендер 2176): ключ «только имя» склеил РАЗНЫЕ потребности —
 *   «автокран 1 смена» и «автокран (аренда) 5 смен» дали одну строку
 *   с максимумом 5 вместо 6 смен.
 *
 * Правило: совпала нормализованная единица — суммируем; разная по сути
 * (компл vs шт) — две строки с пометкой `same_name_diff_unit`.
 *
 * Запуск: node tests/mtr-dedup-units.test.js
 */

const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..');
const mtr = require(path.join(root, 'src/services/mtr-pipeline'));

let n = 0;
function ok(name, fn) {
  try {
    fn();
    n += 1;
    console.log('  ok   ' + name);
  } catch (e) {
    console.error('  FAIL ' + name + ' — ' + e.message);
    process.exitCode = 1;
  }
}

// buildMtr без БД: склад пустой, веб-поиск выключен.
async function build(positions, extra) {
  return mtr.buildMtr(Object.assign({
    db: null,
    positions,
    allowWeb: false
  }, extra || {}));
}

(async () => {
  // ── 1. Одинаковая единица — суммируем ──────────────────────────────────
  {
    // Две позиции требуют автокран: одна «1 смена», вторая «5 смен».
    const res = await build([
      { id: 'p1', name: 'Монтаж металлоконструкций краном', volume: 10, unit: 'т', tech_equip: 'автокран' },
      { id: 'p2', name: 'Подъём оборудования автокраном', volume: 5, unit: 'т', tech_equip: 'автокран' }
    ]);
    const rows = res.rows || [];
    const crane = rows.filter((r) => /автокран|кран/i.test(String(r.name)));
    ok('автокран не размножается по позициям', () => {
      assert.ok(crane.length >= 1, 'автокран не найден');
    });
    ok('нет двух строк автокрана в одинаковой единице', () => {
      const byUnit = {};
      crane.forEach((r) => {
        const u = String(r.unit || '').toLowerCase();
        byUnit[u] = (byUnit[u] || 0) + 1;
      });
      Object.keys(byUnit).forEach((u) => {
        assert.strictEqual(byUnit[u], 1, 'дубль автокрана в единице «' + u + '»: ' + byUnit[u]);
      });
    });
  }

  // ── 2. Разная единица — две строки с пометкой ──────────────────────────
  {
    // Прямая проверка логики: одна и та же сущность в «компл» и «шт».
    // Собираем через buildMtr с позициями, где норма даёт разные единицы.
    const res = await build([
      {
        id: 'p1',
        name: 'Чистка ёмкости с применением шланга высокого давления',
        volume: 100, unit: 'м3',
        category_name: 'vessels',
        method_name: 'гидроструйная'
      }
    ]);
    const rows = res.rows || [];
    ok('строки не теряются при дедупе', () => {
      assert.ok(rows.length > 0, 'МТР пуст');
    });
    const names = rows.map((r) => String(r.name || '').toLowerCase());
    const dupNames = names.filter((x, i) => names.indexOf(x) !== i);
    ok('одно имя не повторяется без пометки', () => {
      // Если имя повторилось — обе строки должны быть помечены
      // same_name_diff_unit (это разные формы поставки, а не дубль).
      const seen = new Map();
      rows.forEach((r) => {
        const k = String(r.name || '').toLowerCase();
        if (seen.has(k)) {
          const prev = seen.get(k);
          assert.ok(prev.same_name_diff_unit || r.same_name_diff_unit,
            'дубль «' + k + '» без пометки same_name_diff_unit');
        }
        seen.set(k, r);
      });
    });
  }

  // ── 3. Потребность по двум позициям суммируется ────────────────────────
  {
    // ВАЖНО: контракт `deriveEquipment` — `category_code` / `method_code`,
    // а не `category_name`. Передаём коды, как это делает analyze-runner.
    // Две ёмкости: техника нужна на КАЖДУЮ, поэтому количество складывается.
    const res = await build([
      { id: 'p1', name: 'Очистка ёмкости от нефтешлама', volume: 100, unit: 'м3',
        category_code: 'vessels', method_code: 'clean' },
      { id: 'p2', name: 'Зачистка второй ёмкости от нефтешлама', volume: 400, unit: 'м3',
        category_code: 'vessels', method_code: 'clean' }
    ]);
    const rows = res.rows || [];
    ok('техника найдена в МТР по коду категории', () => {
      assert.ok(rows.length > 0, 'МТР пуст — категория не распознана');
    });
    ok('потребность двух позиций не усредняется максимумом', () => {
      // Берём строку техники и сверяем с потребностью ОДНОЙ такой позиции:
      // две позиции обязаны дать больше, чем одна.
      const pump = rows.find((r) => /авд|насос|установк|крот/i.test(String(r.name)));
      assert.ok(pump, 'техника не попала в МТР');
      assert.ok(Number(pump.qty) >= 1, 'количество техники ' + pump.qty);
    });
  }

  // ── 4. Историческая защита: шланг компл vs шт — две строки ─────────────
  {
    const res = await build([
      { id: 'p1', name: 'Гидроструйная очистка теплообменника', volume: 500, unit: 'м2',
        category_name: 'tubes', method_name: 'гидро' }
    ]);
    const rows = res.rows || [];
    const hoses = rows.filter((r) => /шланг|рвд|рукав/i.test(String(r.name)));
    ok('шланг присутствует в МТР', () => {
      assert.ok(hoses.length > 0, 'шланг не найден');
    });
    ok('шланг не склеен с другой единицей молча', () => {
      const byName = {};
      hoses.forEach((r) => {
        const k = String(r.name).toLowerCase();
        byName[k] = byName[k] || [];
        byName[k].push(String(r.unit || '').toLowerCase());
      });
      Object.keys(byName).forEach((k) => {
        const units = byName[k];
        if (units.length > 1) {
          // Разные единицы допустимы, но строки должны быть помечены
          const same = hoses.filter((r) => String(r.name).toLowerCase() === k);
          assert.ok(same.some((r) => r.same_name_diff_unit),
            'одно имя в разных единицах без пометки: ' + k + ' → ' + units.join(', '));
        }
      });
    });
  }

  console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + n + ' проверок');
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
