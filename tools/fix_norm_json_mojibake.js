'use strict';
/**
 * Точечная правка JSON-полей справочника: перекодировка cp1251→UTF-8
 * по всем строкам рекурсивно. В отличие от scan_norm_mojibake, читает
 * строку-JSON как текст и пересобирает её заново — это надёжнее для jsonb,
 * где `!` и кавычки мешают разбору.
 *
 * Запуск: node tools/fix_norm_json_mojibake.js [--apply]
 */
const { Pool } = require('pg');

const CP1251 = (() => {
  const m = new Array(256).fill(null);
  for (let i = 0; i < 128; i += 1) m[i] = String.fromCharCode(i);
  const up = 'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ';
  const lo = 'абвгдежзийклмнопрстуфхцчшщъыьэюя';
  for (let i = 0; i < 32; i += 1) { m[0xC0 + i] = up[i]; m[0xE0 + i] = lo[i]; }
  m[0xA8] = 'Ё'; m[0xB8] = 'ё';
  const extra = {
    0x80: 'Ђ', 0x82: '‚', 0x83: 'ѓ', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡',
    0x88: '€', 0x89: '‰', 0x8A: 'Љ', 0x8B: '‹', 0x8C: 'Њ', 0x8D: 'Ќ', 0x8E: 'Ћ',
    0x8F: 'Џ', 0x90: 'ђ', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•',
    0x96: '–', 0x97: '—', 0x99: '™', 0x9A: 'љ', 0x9B: '›', 0x9C: 'њ', 0x9D: 'ќ',
    0x9E: 'ћ', 0x9F: 'џ', 0xA0: ' ', 0xA1: 'Ў', 0xA2: 'ў', 0xA3: 'Ј', 0xA4: '¤',
    0xA5: 'Ґ', 0xA6: '¦', 0xA7: '§', 0xA9: '©', 0xAA: 'Є', 0xAB: '«', 0xAC: '¬',
    0xAD: '\u00AD', 0xAE: '®', 0xAF: 'Ї', 0xB0: '°', 0xB1: '±', 0xB2: 'І', 0xB3: 'і',
    0xB4: 'ґ', 0xB5: 'µ', 0xB6: '¶', 0xB7: '·', 0xB9: '№', 0xBA: 'є', 0xBB: '»',
    0xBC: 'ј', 0xBD: 'Ѕ', 0xBE: 'ѕ', 0xBF: 'ї'
  };
  for (const [b, ch] of Object.entries(extra)) m[Number(b)] = ch;
  return m;
})();
const BY_CHAR = (() => {
  const m = new Map();
  CP1251.forEach((ch, b) => { if (ch && !m.has(ch)) m.set(ch, b); });
  return m;
})();

function isMojibake(s) {
  return (String(s || '').match(/[РС][а-яё\u0080-\u00BF\u2010-\u203A]/g) || []).length >= 2;
}

function fixStr(s) {
  if (!isMojibake(s)) return s;
  const bytes = [];
  for (const ch of String(s)) {
    if (BY_CHAR.has(ch)) bytes.push(BY_CHAR.get(ch));
    else {
      const cp = ch.codePointAt(0);
      if (cp < 128) bytes.push(cp);
      else return s;   // не cp1251-текст, не трогаем
    }
  }
  const out = Buffer.from(bytes).toString('utf8');
  return out.includes('\uFFFD') ? s : out;
}

function walk(v) {
  if (typeof v === 'string') return fixStr(v);
  if (Array.isArray(v)) return v.map(walk);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, val] of Object.entries(v)) o[fixStr(k)] = walk(val);
    return o;
  }
  return v;
}

(async () => {
  const apply = process.argv.includes('--apply');
  const pool = new Pool();
  const tables = [
    ['work_norm_categories', 'code'],
    ['work_norm_rates', 'code'],
    ['work_norm_coeffs', 'code'],
    ['work_norm_experiences', 'code'],
    ['work_norm_globals', 'key']
  ];
  let total = 0;
  for (const [t, pk] of tables) {
    let cols;
    try {
      cols = (await pool.query(
        "SELECT column_name, data_type FROM information_schema.columns WHERE table_name = $1", [t]
      )).rows.filter((c) => /char|text|json/i.test(c.data_type));
    } catch (_) { continue; }
    if (!cols.length) continue;
    let rows;
    try { rows = (await pool.query('SELECT * FROM ' + t)).rows; } catch (_) { continue; }
    for (const row of rows) {
      const upd = {};
      for (const c of cols) {
        const v = row[c.column_name];
        if (v == null) continue;
        if (typeof v === 'string') {
          const f = fixStr(v);
          if (f !== v) upd[c.column_name] = f;
        } else if (typeof v === 'object') {
          const f = walk(v);
          if (JSON.stringify(f) !== JSON.stringify(v)) upd[c.column_name] = f;
        }
      }
      const keys = Object.keys(upd);
      if (!keys.length) continue;
      total += 1;
      console.log('[' + t + '] ' + pk + '=' + row[pk] + ' → ' + keys.join(', '));
      for (const k of keys) {
        const before = JSON.stringify(row[k] != null ? (typeof row[k] === 'object' ? row[k] : String(row[k]).slice(0, 40)) : row[k]);
        const after = JSON.stringify(typeof upd[k] === 'object' ? upd[k] : String(upd[k]).slice(0, 40));
        console.log('   ' + k + ': ' + String(before).slice(0, 76));
        console.log('     → ' + String(after).slice(0, 76));
      }
      if (apply) {
        const sets = keys.map((c, i) => c + ' = $' + (i + 1)).join(', ');
        const vals = keys.map((c) => (typeof upd[c] === 'object' ? JSON.stringify(upd[c]) : upd[c]));
        vals.push(row[pk]);
        await pool.query('UPDATE ' + t + ' SET ' + sets + ' WHERE ' + pk + ' = $' + vals.length, vals);
      }
    }
  }
  console.log('\nстрок к правке: ' + total + (apply ? ' (применено)' : ' (dry-run)'));
  await pool.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
