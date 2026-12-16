'use strict';
/**
 * Скан mojibake по ВСЕМ текстовым колонкам справочника норм.
 *
 * Почему заново (02.12.2026): я починил только `work_norm_rates.name`, а в
 * карточке #2233 остались битыми ещё три места:
 *   - название метода («Обследование, дефектовка, диагностика»),
 *   - подпись поля ввода («Объектов обследования»),
 *   - единица («шт»),
 *   - название категории («Монтаж и такелаж ТО»).
 * Значит источников несколько: methods_json[].label, schema/input_schema
 * (подписи и единицы полей), и название категории в отдельной колонке.
 *
 * Запуск: node tools/scan_norm_mojibake.js [--apply]
 */

const { Pool } = require('pg');

/** UTF-8, прочитанный как cp1251: Р/С + СТРОЧНАЯ (заглавная+заглавная = норма). */
function looksMojibake(s) {
  const str = String(s || '');
  if (!str) return false;
  const pairs = str.match(/[РС][а-яё\u0080-\u00BF\u2010-\u203A]/g) || [];
  return pairs.length >= 2;
}

const CP1251 = (() => {
  const map = new Array(256).fill(null);
  for (let i = 0; i < 128; i += 1) map[i] = String.fromCharCode(i);
  const upper = 'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ';
  const lower = 'абвгдежзийклмнопрстуфхцчшщъыьэюя';
  for (let i = 0; i < 32; i += 1) map[0xC0 + i] = upper[i];
  for (let i = 0; i < 32; i += 1) map[0xE0 + i] = lower[i];
  map[0xA8] = 'Ё'; map[0xB8] = 'ё';
  map[0x80] = 'Ђ'; map[0x82] = '‚'; map[0x83] = 'ѓ'; map[0x84] = '„';
  map[0x85] = '…'; map[0x86] = '†'; map[0x87] = '‡'; map[0x88] = '€';
  map[0x89] = '‰'; map[0x8A] = 'Љ'; map[0x8B] = '‹'; map[0x8C] = 'Њ';
  map[0x8D] = 'Ќ'; map[0x8E] = 'Ћ'; map[0x8F] = 'Џ'; map[0x90] = 'ђ';
  map[0x91] = '‘'; map[0x92] = '’'; map[0x93] = '“'; map[0x94] = '”';
  map[0x95] = '•'; map[0x96] = '–'; map[0x97] = '—'; map[0x99] = '™';
  map[0x9A] = 'љ'; map[0x9B] = '›'; map[0x9C] = 'њ'; map[0x9D] = 'ќ';
  map[0x9E] = 'ћ'; map[0x9F] = 'џ'; map[0xA0] = ' '; map[0xA1] = 'Ў';
  map[0xA2] = 'ў'; map[0xA3] = 'Ј'; map[0xA4] = '¤'; map[0xA5] = 'Ґ';
  map[0xA6] = '¦'; map[0xA7] = '§'; map[0xA9] = '©'; map[0xAA] = 'Є';
  map[0xAB] = '«'; map[0xAC] = '¬'; map[0xAD] = '\u00AD'; map[0xAE] = '®';
  map[0xAF] = 'Ї'; map[0xB0] = '°'; map[0xB1] = '±'; map[0xB2] = 'І';
  map[0xB3] = 'і'; map[0xB4] = 'ґ'; map[0xB5] = 'µ'; map[0xB6] = '¶';
  map[0xB7] = '·'; map[0xB9] = '№'; map[0xBA] = 'є'; map[0xBB] = '»';
  map[0xBC] = 'ј'; map[0xBD] = 'Ѕ'; map[0xBE] = 'ѕ'; map[0xBF] = 'ї';
  return map;
})();
const CP1251_BY_CHAR = (() => {
  const m = new Map();
  CP1251.forEach((ch, byte) => { if (ch && !m.has(ch)) m.set(ch, byte); });
  return m;
})();

function unmojibake(s) {
  const str = String(s || '');
  const bytes = [];
  for (const ch of str) {
    if (CP1251_BY_CHAR.has(ch)) bytes.push(CP1251_BY_CHAR.get(ch));
    else {
      const cp = ch.codePointAt(0);
      if (cp < 128) bytes.push(cp);
      else return null;
    }
  }
  const out = Buffer.from(bytes).toString('utf8');
  return out.includes('\uFFFD') ? null : out;
}

/** Обойти JSON рекурсивно: заменить все строки, похожие на mojibake. */
function fixJson(value, stats) {
  if (typeof value === 'string') {
    if (!looksMojibake(value)) return value;
    const fixed = unmojibake(value);
    if (!fixed) return value;
    stats.fixed += 1;
    if (stats.samples.length < 8) stats.samples.push({ before: value.slice(0, 60), after: fixed.slice(0, 60) });
    return fixed;
  }
  if (Array.isArray(value)) return value.map((v) => fixJson(v, stats));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = fixJson(v, stats);
    return out;
  }
  return value;
}

(async () => {
  const apply = process.argv.includes('--apply');
  const pool = new Pool();
  // Таблицы справочника норм.
  const tables = ['work_norm_categories', 'work_norm_rates', 'work_norm_coeffs',
    'work_norm_chemistry', 'work_norm_equipment', 'work_norm_experiences',
    'work_norm_globals', 'work_norm_unit_conversions', 'work_norm_layer_defaults'];
  let totalFixed = 0;

  for (const t of tables) {
    let cols;
    try {
      const r = await pool.query(
        "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position",
        [t]
      );
      cols = r.rows;
    } catch (_) { continue; }
    if (!cols.length) continue;
    const textCols = cols.filter((c) => /char|text|json/i.test(c.data_type)).map((c) => c.column_name);
    if (!textCols.length) continue;

    const pk = cols.find((c) => c.column_name === 'code') ? 'code' : cols[0].column_name;
    const rows = await pool.query('SELECT * FROM ' + t);
    for (const row of rows.rows) {
      const updates = {};
      for (const col of textCols) {
        const val = row[col];
        if (val == null) continue;
        if (typeof val === 'string') {
          // ── JSON, приехавший строкой (02.12.2026) ────────────────────────
          // `methods_json` и `input_schema_json` в некоторых строках лежат
          // ТЕКСТОМ, а не jsonb. Первая версия сканера видела string и
          // проверяла его целиком — а JSON-строка с кириллицей внутри
          // выглядела как «не похоже на mojibake» и пропускалась.
          // Разбираем и чиним рекурсивно.
          const trimmed = val.trim();
          if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length > 2) {
            let parsed = null;
            try { parsed = JSON.parse(trimmed); } catch (_) { parsed = null; }
            if (parsed && typeof parsed === 'object') {
              const stats = { fixed: 0, samples: [] };
              const fixedJson = fixJson(parsed, stats);
              if (stats.fixed > 0) {
                updates[col] = JSON.stringify(fixedJson);
                console.log('  ' + t + '.' + row[pk] + '.' + col + ' (строка-JSON): ' + stats.fixed + ' строк');
                stats.samples.slice(0, 3).forEach((s) => console.log('     ' + s.before + '  ->  ' + s.after));
              }
              continue;
            }
          }
          if (!looksMojibake(val)) continue;
          const fixed = unmojibake(val);
          if (fixed) {
            updates[col] = fixed;
            console.log('  ' + t + '.' + row[pk] + '.' + col + ': "' + val.slice(0, 40) + '" -> "' + fixed.slice(0, 40) + '"');
          }
        } else if (typeof val === 'object') {
          const stats = { fixed: 0, samples: [] };
          const fixedJson = fixJson(val, stats);
          if (stats.fixed > 0) {
            updates[col] = fixedJson;
            console.log('  ' + t + '.' + row[pk] + '.' + col + ': ' + stats.fixed + ' строк');
            stats.samples.slice(0, 3).forEach((s) => console.log('     ' + s.before + '  ->  ' + s.after));
          }
        }
      }
      const keys = Object.keys(updates);
      if (!keys.length) continue;
      totalFixed += keys.length;
      console.log('[' + t + '] ' + pk + '=' + row[pk] + ' → ' + keys.join(', '));
      if (apply) {
        const sets = keys.map((c, i) => c + ' = $' + (i + 1)).join(', ');
        // Для jsonb-колонок передаём строку — Postgres приведёт сам.
        const vals = keys.map((c) => (typeof updates[c] === 'object'
          ? JSON.stringify(updates[c]) : updates[c]));
        vals.push(row[pk]);
        await pool.query('UPDATE ' + t + ' SET ' + sets + ' WHERE ' + pk + ' = $' + vals.length, vals);
      }
    }
  }
  console.log('\nитого полей к правке: ' + totalFixed + (apply ? ' (применено)' : ' (dry-run)'));
  await pool.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
