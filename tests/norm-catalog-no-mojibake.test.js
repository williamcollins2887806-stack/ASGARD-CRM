'use strict';
/**
 * Проверка: карточка #2233 не показывает крокозябры в подписях справочника.
 *
 * Источники были три, все в справочнике норм:
 *   1. work_norm_rates.name     — название нормы;
 *   2. work_norm_categories.input_schema_json — подписи полей и ЕДИНИЦЫ
 *      («Объектов обследования», «шт»);
 *   3. work_norm_categories.methods_json[].label — название метода
 *      («Обследование, дефектовка, диагностика»).
 *
 * Запуск: node tests/norm-catalog-no-mojibake.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

let pass = 0; let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

/** Дефект: Р/С + не-кириллица, латиница, цифра или «редкая» кириллица. */
function looksMojibake(s) {
  const str = String(s || '');
  if (!str) return false;
  const hard = str.match(/[РС][\u0452-\u045F\u0080-\u00BF\u2010-\u203A\u00AB\u00BB0-9a-zA-Z]/g) || [];
  if (hard.length >= 1) return true;
  const soft = str.match(/[РС][а-яё]/g) || [];
  return soft.length >= 3;
}

/** Рекурсивно найти все строки-JSON, похожие на дефект. */
function findBroken(value, pathStr, out) {
  if (typeof value === 'string') {
    if (looksMojibake(value)) out.push({ path: pathStr, value: value.slice(0, 60) });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => findBroken(v, pathStr + '[' + i + ']', out));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) findBroken(v, pathStr + '.' + k, out);
  }
}

check('детектор: ловит эталонный дефект', () => {
  // «РћР±СЃР»РµРґРѕРІР°РЅРёРµ» в escape-виде, чтобы файл остался валидным.
  const broken = '\u0420\u04ab\u0420\u00b1\u0420\u0401\u0420\u00bb\u0420\u00b5\u0420\u0491';
  assert.ok(looksMojibake(broken), 'эталон не пойман');
});

check('детектор: «РАЗДЕЛ» — не дефект', () => {
  assert.ok(!looksMojibake('РАЗДЕЛ 4 очистка чаш градирен'), 'ложное на РАЗДЕЛ');
  assert.ok(!looksMojibake('Сборка и установка узла задвижки Ду800'), 'ложное на Сборка');
  assert.ok(!looksMojibake('Обследование, дефектовка, диагностика'), 'ложное на норме');
});

check('скрипт полного скана существует и умеет --apply', () => {
  const f = path.join(__dirname, '..', 'tools', 'scan_norm_mojibake.js');
  assert.ok(fs.existsSync(f), 'нет tools/scan_norm_mojibake.js');
  const src = fs.readFileSync(f, 'utf8');
  assert.ok(/--apply/.test(src), 'нет --apply');
  assert.ok(/input_schema_json|fixJson/.test(src), 'скан не заходит в JSON-поля');
  assert.ok(/work_norm_categories/.test(src), 'скан не смотрит категории');
});

// ── Живая проверка справочника ──────────────────────────────────────────
const dbConf = {
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT) || 5432,
  user: process.env.PGUSER || 'asgard',
  password: process.env.PGPASSWORD || '123456789',
  database: process.env.NORM_DB || 'asgard_crm_clone'
};

(async () => {
  let pool = null;
  try {
    pool = new Pool(dbConf);
    const cats = await pool.query('SELECT code, * FROM work_norm_categories');
    const broken = [];
    for (const row of cats.rows) {
      for (const [k, v] of Object.entries(row)) {
        if (v == null || k === 'code') continue;
        if (typeof v === 'object') findBroken(v, row.code + '.' + k, broken);
        else if (looksMojibake(v)) broken.push({ path: row.code + '.' + k, value: String(v).slice(0, 50) });
      }
    }
    console.log('  категорий проверено: ' + cats.rows.length
      + ', битых полей: ' + broken.length);
    broken.slice(0, 5).forEach((b) => console.log('    ' + b.path + ': ' + b.value));
    check('справочник категорий без mojibake', () => {
      assert.strictEqual(broken.length, 0,
        'битые: ' + broken.slice(0, 4).map((b) => b.path).join(', '));
    });

    // Отдельно: подписи полей «обследования» должны читаться по-русски.
    const inspect = await pool.query(
      "SELECT input_schema_json FROM work_norm_categories WHERE code = 'service'"
    );
    if (inspect.rows.length && inspect.rows[0].input_schema_json) {
      const s = JSON.stringify(inspect.rows[0].input_schema_json);
      check('подписи полей категории service читаются', () => {
        assert.ok(!looksMojibake(s), 'в service остались битые подписи');
      });
    }
  } catch (e) {
    console.log('  (база недоступна: ' + e.message + ' — живая проверка пропущена)');
  } finally {
    if (pool) await pool.end().catch(() => {});
  }

  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' passed, ' + fail + ' failed');
  if (fail) process.exitCode = 1;
})();
