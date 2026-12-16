#!/usr/bin/env node
'use strict';
/**
 * Исправление mojibake в справочнике норм: одна запись, `service_inspect_mh`.
 *
 * Текст `РћР±СЃР»РµРґРѕРІР°РЅРёРµ / РґРµС„РµРєС‚РѕРІРєР° — С‡РµР»·С‡ РЅР° Рѕ…`
 * — это UTF-8 байты, прочитанные как cp1251 и записанные обратно в UTF-8.
 * Лечение: символ → его cp1251-байт → декодировать как UTF-8.
 *
 * Запуск (на проде или клоне):
 *   node tools/fix_norm_rate_mojibake.js --dry
 *   node tools/fix_norm_rate_mojibake.js --apply
 */

process.env.PGCLIENTENCODING = 'UTF8';
const { Pool } = require('pg');

// cp1251 → Unicode (только нужное: 0x80–0xFF покрывает кириллицу и пунктуацию)
const CP1251 = (() => {
  const map = new Array(256).fill(null);
  for (let i = 0; i < 128; i += 1) map[i] = String.fromCharCode(i);
  // 0xC0–0xFF: А-я по порядку
  const upper = 'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ';
  const lower = 'абвгдежзийклмнопрстуфхцчшщъыьэюя';
  for (let i = 0; i < 32; i += 1) map[0xC0 + i] = upper[i];
  for (let i = 0; i < 32; i += 1) map[0xE0 + i] = lower[i];
  map[0xA8] = 'Ё'; map[0xB8] = 'ё';
  map[0x80] = 'Ђ'; map[0x81] = 'Ѓ'; map[0x82] = '‚'; map[0x83] = 'ѓ';
  map[0x84] = '„'; map[0x85] = '…'; map[0x86] = '†'; map[0x87] = '‡';
  map[0x88] = '€'; map[0x89] = '‰'; map[0x8A] = 'Љ'; map[0x8B] = '‹';
  map[0x8C] = 'Њ'; map[0x8D] = 'Ќ'; map[0x8E] = 'Ћ'; map[0x8F] = 'Џ';
  map[0x90] = 'ђ'; map[0x91] = '‘'; map[0x92] = '’'; map[0x93] = '“';
  map[0x94] = '”'; map[0x95] = '•'; map[0x96] = '–'; map[0x97] = '—';
  map[0x98] = null; map[0x99] = '™'; map[0x9A] = 'љ'; map[0x9B] = '›';
  map[0x9C] = 'њ'; map[0x9D] = 'ќ'; map[0x9E] = 'ћ'; map[0x9F] = 'џ';
  map[0xA0] = ' '; map[0xA1] = 'Ў'; map[0xA2] = 'ў'; map[0xA3] = 'Ј';
  map[0xA4] = '¤'; map[0xA5] = 'Ґ'; map[0xA6] = '¦'; map[0xA7] = '§';
  map[0xA9] = '©'; map[0xAA] = 'Є'; map[0xAB] = '«'; map[0xAC] = '¬';
  map[0xAD] = '\u00AD'; map[0xAE] = '®'; map[0xAF] = 'Ї';
  map[0xB0] = '°'; map[0xB1] = '±'; map[0xB2] = 'І'; map[0xB3] = 'і';
  map[0xB4] = 'ґ'; map[0xB5] = 'µ'; map[0xB6] = '¶'; map[0xB7] = '·';
  map[0xB9] = '№'; map[0xBA] = 'є'; map[0xBB] = '»'; map[0xBC] = 'ј';
  map[0xBD] = 'Ѕ'; map[0xBE] = 'ѕ'; map[0xBF] = 'ї';
  return map;
})();

const CP1251_BY_CHAR = (() => {
  const m = new Map();
  CP1251.forEach((ch, byte) => { if (ch && !m.has(ch)) m.set(ch, byte); });
  return m;
})();

/**
 * Похоже ли на «UTF-8, прочитанный как cp1251».
 *
 * Признак надёжный: Р/С + СТРОЧНАЯ буква — «Рћ», «Р±», «Рµ».
 * Проверка «Р + любая не-ASCII» давала ложные срабатывания на обычном
 * русском: «РАЗДЕЛ» → пара «РА» (заглавная + заглавная) — это нормальный
 * текст, а не дефект. W-класс кириллицы (заглавная+заглавная) исключаем.
 */
function looksMojibake(s) {
  const str = String(s || '');
  if (!str) return false;
  // Р/С + строчная буква (а-я, ё) или символ пунктуации 0x80–0xBF.
  const pairs = str.match(/[РС][а-яё\u0080-\u00BF\u2010-\u203A]/g) || [];
  return pairs.length >= 3;
}

/** Обратная перекодировка cp1251 → utf8. Возвращает null, если не вышло. */
function unmojibake(s) {
  const str = String(s || '');
  // Спецслучай: UTF-8 «—» (E2 80 94), прочитанный как cp1251, даёт
  // «вЂ”» — эти два символа есть в cp1251, поэтому работает общий путь.
  const bytes = [];
  for (const ch of str) {
    if (CP1251_BY_CHAR.has(ch)) {
      bytes.push(CP1251_BY_CHAR.get(ch));
    } else {
      const cp = ch.codePointAt(0);
      if (cp < 128) bytes.push(cp);
      else return null;   // символ не из cp1251 — это не наш случай
    }
  }
  const buf = Buffer.from(bytes);
  const out = buf.toString('utf8');
  if (out.includes('\uFFFD')) return null;
  return out;
}

(async () => {
  const apply = process.argv.includes('--apply');
  const pool = new Pool();
  const { rows } = await pool.query(
    "SELECT code, name FROM work_norm_rates WHERE COALESCE(name,'') <> '' ORDER BY code"
  );
  let hits = 0;
  for (const r of rows) {
    if (!looksMojibake(r.name)) continue;
    const fixed = unmojibake(r.name);
    hits += 1;
    console.log('--- ' + r.code);
    console.log('  было : ' + r.name);
    if (!fixed) { console.log('  итог : не удалось перекодировать (пропуск)'); continue; }
    console.log('  стало: ' + fixed);
    if (apply) {
      await pool.query('UPDATE work_norm_rates SET name = $1 WHERE code = $2', [fixed, r.code]);
      console.log('  записано');
    }
  }
  console.log('\nнайдено подозрительных: ' + hits + (apply ? ' (применено)' : ' (dry-run)'));
  await pool.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
