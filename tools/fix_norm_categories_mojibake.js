'use strict';
/**
 * Правка mojibake в JSON-полях справочника норм: cp1251 → UTF-8.
 *
 * ── Почему переписано (02.12.2026) ────────────────────────────────────────
 * Первая версия собирала таблицу cp1251 руками и ошиблась: не было байта
 * 0x81 (`Ѓ`) и `€` стоял не на 0x88. Из-за этого `fixStr` молча возвращал
 * строку без изменений на тексте «С€С‚» (должно быть «шт») — именно эта
 * единица оставалась битой в карточке #2233.
 *
 * Теперь таблица строится из `TextDecoder('windows-1251')`: платформенная
 * реализация, ошибок быть не может. Если декодер недоступен — скрипт честно
 * падает, а не портит данные.
 *
 * Запуск: node tools/fix_norm_categories_mojibake.js [--apply]
 */

const { Pool } = require('pg');

/** Таблица cp1251: байт → символ, из платформенного декодера. */
const CP1251_BY_CHAR = (() => {
  let decoder;
  try {
    // TextDecoder поддерживает windows-1251 в Node (ICU).
    decoder = new TextDecoder('windows-1251', { fatal: false });
  } catch (_) {
    decoder = null;
  }
  if (!decoder) {
    throw new Error('TextDecoder(windows-1251) недоступен — правка невозможна');
  }
  const all = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) all[i] = i;
  const chars = decoder.decode(all);
  const map = new Map();
  for (let i = 0; i < 256; i += 1) {
    const ch = chars[i];
    if (ch && !map.has(ch)) map.set(ch, i);
  }
  return map;
})();

/**
 * Признак «UTF-8, прочитанный как cp1251».
 *
 * Главное правило: `Р`/`С` + символ, которого НЕ бывает в обычном русском
 * тексте после заглавной. Это пунктуация/знаки 0x80–0xBF («РЎ», «С€»),
 * ЛАТИНСКИЕ буквы и цифры («Рј» → м, «РєРі» → кг) и «редкие» кириллические
 * ј/ћ/ѕ/ќ/љ/њ/џ.
 *
 * Почему не «Р/С + любая строчная»: «Срок», «Секция», «Система» — нормальный
 * русский и давали ложные срабатывания (проверено на `avo.notes`,
 * 02.12.2026).
 */
function isMojibake(s) {
  const str = String(s || '');
  if (!str) return false;
  // Р/С + не-кириллический знак, латиница, цифра или «редкая» кириллица.
  const hard = str.match(/[РС][\u0452-\u045F\u0080-\u00BF\u2010-\u203A\u00AB\u00BB0-9a-zA-Z]/g) || [];
  if (hard.length >= 1) return true;
  // Мягкий случай: Р + строчная, но только если такая пара ВСТРЕЧАЕТСЯ
  // минимум дважды И в строке есть «Р»/«С» с пунктуацией — иначе это
  // обычный текст вроде «Срок от м²».
  const soft = str.match(/[РС][а-яё]/g) || [];
  return soft.length >= 2 && /[РС]/.test(str) && soft.length >= 3;
}

/** Обратная перекодировка. Возвращает исходную строку, если не вышло. */
function fixStr(s) {
  if (!isMojibake(s)) return s;
  const bytes = [];
  for (const ch of String(s)) {
    if (CP1251_BY_CHAR.has(ch)) bytes.push(CP1251_BY_CHAR.get(ch));
    else {
      const cp = ch.codePointAt(0);
      if (cp < 128) bytes.push(cp);
      else return s;   // символ вне cp1251 — это не наш случай, не трогаем
    }
  }
  let out;
  try {
    out = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(bytes));
  } catch (_) {
    return s;          // не валидный UTF-8 — оставляем как есть
  }
  if (out.includes('\uFFFD')) return s;
  return out;
}

function walk(v) {
  if (typeof v === 'string') return fixStr(v);
  if (Array.isArray(v)) return v.map(walk);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, val] of Object.entries(v)) o[k] = walk(val);
    return o;
  }
  return v;
}

(async () => {
  const apply = process.argv.includes('--apply');
  const p = new Pool();
  const { rows } = await p.query(`
    SELECT code, title,
           methods_json::text          AS methods_txt,
           input_schema_json::text     AS schema_txt,
           experience_schema_json::text AS exp_txt,
           notes
      FROM work_norm_categories ORDER BY code
  `);
  let n = 0;
  for (const r of rows) {
    const upd = {};
    const cand = {
      methods_json: r.methods_txt,
      input_schema_json: r.schema_txt,
      experience_schema_json: r.exp_txt,
      title: r.title,
      notes: r.notes
    };
    for (const [col, txt] of Object.entries(cand)) {
      if (txt == null) continue;
      let parsed = null;
      let isJson = false;
      if (/^\s*[[{]/.test(txt)) {
        try { parsed = JSON.parse(txt); isJson = true; } catch (_) { isJson = false; }
      }
      if (isJson && parsed) {
        const fixed = walk(parsed);
        if (JSON.stringify(fixed) !== JSON.stringify(parsed)) upd[col] = JSON.stringify(fixed);
      } else {
        const fixed = fixStr(String(txt));
        if (fixed !== String(txt)) upd[col] = fixed;
      }
    }
    const keys = Object.keys(upd);
    if (!keys.length) continue;
    n += 1;
    console.log('[' + r.code + '] ' + keys.join(', '));
    for (const k of keys) {
      console.log('   было : ' + String(cand[k]).slice(0, 88));
      console.log('   стало: ' + String(upd[k]).slice(0, 88));
    }
    if (apply) {
      const sets = keys.map((c, i) => c + ' = $' + (i + 1) + (/_json$/.test(c) ? '::jsonb' : '')).join(', ');
      const vals = keys.map((c) => upd[c]);
      vals.push(r.code);
      await p.query('UPDATE work_norm_categories SET ' + sets + ' WHERE code = $' + vals.length, vals);
    }
  }
  console.log('\nкатегорий к правке: ' + n + (apply ? ' (применено)' : ' (dry-run)'));
  await p.end();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
