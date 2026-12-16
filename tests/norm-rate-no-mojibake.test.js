'use strict';
/**
 * Проверка: карточка #2233 больше не показывает крокозябры в названии нормы.
 *
 * Источник был `work_norm_rates.name` для `service_inspect_mh`:
 *   «РћР±СЃР»РµРґРѕРІР°РЅРёРµ / РґРµС„РµРєС‚РѕРІРєР° — С‡РµР»В·С‡ РЅР° РѕР±СЉРµРєС‚»
 * (UTF-8, прочитанный как cp1251). Лечение — tools/fix_norm_rate_mojibake.js.
 *
 * Запуск: node tests/norm-rate-no-mojibake.test.js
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

/** Признак «UTF-8, прочитанный как cp1251»: Р/С + СТРОЧНАЯ (не заглавная). */
function looksMojibake(s) {
  const str = String(s || '');
  if (!str) return false;
  const pairs = str.match(/[РС][а-яё\u0080-\u00BF\u2010-\u203A]/g) || [];
  return pairs.length >= 3;
}

check('детектор mojibake ловит известный дефект', () => {
  // Строка из прода (экранирована, чтобы файл оставался валидным UTF-8).
  const broken = '\u0420\u04ab\u0420\u00b1\u0420\u0401\u0420\u00bb'
    + '\u0420\u00b5\u0420\u0491\u0420\u0455\u0420\u0401\u0420\u00b0';
  assert.ok(looksMojibake(broken), 'детектор не поймал эталонный дефект');
});

check('нормальный русский текст НЕ считается mojibake', () => {
  assert.ok(!looksMojibake('Ремонт Компаблок — сут/шт'), 'ложное срабатывание на «Ремонт»');
  assert.ok(!looksMojibake('Обследование / дефектовка — чел·ч на объект'), 'ложное на норме');
  assert.ok(!looksMojibake('Расчистка площадей от камыша вручную'), 'ложное на расчистке');
});

check('скрипт лечения существует и умеет --apply', () => {
  const f = path.join(__dirname, '..', 'tools', 'fix_norm_rate_mojibake.js');
  assert.ok(fs.existsSync(f), 'нет tools/fix_norm_rate_mojibake.js');
  const src = fs.readFileSync(f, 'utf8');
  assert.ok(/--apply/.test(src), 'скрипт не поддерживает --apply');
  assert.ok(/--dry|looksMojibake/.test(src), 'нет dry-run режима');
  assert.ok(/UPDATE work_norm_rates/.test(src), 'скрипт не пишет исправление');
});

// ── Живая проверка базы (если доступна) ─────────────────────────────────
const dbName = process.env.NORM_DB || 'asgard_crm_clone';
const dbConf = {
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT) || 5432,
  user: process.env.PGUSER || 'asgard',
  password: process.env.PGPASSWORD || '123456789',
  database: dbName
};

(async () => {
  let pool = null;
  try {
    pool = new Pool(dbConf);
    const { rows } = await pool.query(
      "SELECT code, name FROM work_norm_rates WHERE code = 'service_inspect_mh'"
    );
    if (rows.length) {
      const name = String(rows[0].name || '');
      console.log('  service_inspect_mh.name = ' + name);
      check('норма service_inspect_mh без mojibake', () => {
        assert.ok(!looksMojibake(name), 'название всё ещё битое: ' + name);
        assert.ok(/Обследование/i.test(name), 'название не восстановлено: ' + name);
      });
    } else {
      console.log('  (service_inspect_mh нет в ' + dbName + ' — пропуск живой проверки)');
    }
    // Общий скан: битых норм быть не должно.
    const all = await pool.query('SELECT code, name FROM work_norm_rates');
    const broken = all.rows.filter((r) => looksMojibake(r.name));
    check('в справочнике норм нет битых названий', () => {
      assert.strictEqual(broken.length, 0,
        'битые: ' + broken.map((b) => b.code).join(', '));
    });
  } catch (e) {
    console.log('  (база недоступна: ' + e.message + ' — живая проверка пропущена)');
  } finally {
    if (pool) await pool.end().catch(() => {});
  }

  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' passed, ' + fail + ' failed');
  if (fail) process.exitCode = 1;
})();
