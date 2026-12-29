'use strict';
/**
 * D-580: страж arity для всех SQL-вызовов payment-mail.js.
 *
 * Инцидент 18.12.2026: UPDATE в applyInvoiceFields использовал $42/$43, а
 * массив параметров содержал 39 значений ($1..$39). Postgres падал с
 * «could not determine data type of parameter $38», ошибка глоталась
 * console.error — поля счёта (контрагент, источник доставки) молча не
 * переносились в реестр.
 *
 * Проверяем машинно КАЖДЫЙ db.query с параметрами:
 *  - max($N) === number of params;
 *  - номера $N идут непрерывно 1..max (дырка = Postgres не выведет тип);
 *  - в UPDATE applyInvoiceFields нет $42/$43; $38/$39 на месте.
 */
const fs = require('fs');
const path = require('path');

let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass++; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); }
  else { fail++; console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); }
};

const FILE = path.join(__dirname, '..', 'src/services/payment-mail.js');
const src = fs.readFileSync(FILE, 'utf8');

// Разбор элементов массива/списка верхнего уровня по запятым с учётом скобок.
const splitTop = (s0) => {
  // Вырезаем комментарии: в них бывают запятые и скобки (иначе split ломается).
  const s = s0.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  const out = []; let depth = 0; let cur = ''; let q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      cur += ch;
      if (ch === '\\') { cur += s[++i] || ''; continue; }
      if (ch === q) q = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { q = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
};

// Вырезает -- комментарии и '...' литералы, чтобы $N внутри них не считались.
const stripSqlNoise = (sql) => sql
  .replace(/^\s*--.*$/gm, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/'(?:''|[^'])*'/g, "''");

const placeholdersOf = (sql) => {
  const clean = stripSqlNoise(sql);
  const nums = [...clean.matchAll(/\$(\d+)/g)].map((m) => parseInt(m[1], 10));
  return [...new Set(nums)].sort((a, b) => a - b);
};

const arityCheck = (sql, paramCount) => {
  const nums = placeholdersOf(sql);
  if (!nums.length) return { ok: paramCount === 0 || paramCount == null, max: 0, count: paramCount || 0, missing: [], extra: [] };
  const max = Math.max(...nums);
  const set = new Set(nums);
  const missing = [];
  for (let i = 1; i <= max; i++) if (!set.has(i)) missing.push(i);
  const extra = [];
  for (let i = max + 1; i <= (paramCount || 0); i++) extra.push(i);
  return { ok: max === paramCount && missing.length === 0 && extra.length === 0, max, count: paramCount || 0, missing, extra, nums };
};

// ── 1. Сбор всех db.query(...) с SQL и массивом параметров ─────────────────
const queries = [];
const re = /db\.query\(/g;
let m;
while ((m = re.exec(src))) {
  let i = m.index + m[0].length;
  // Пропускаем пробелы/переводы строк
  while (/\s/.test(src[i])) i++;
  let sql = null;
  const q = src[i];
  if (q === '`' || q === "'" || q === '"') {
    let j = i + 1; let buf = '';
    while (j < src.length) {
      const ch = src[j];
      if (q === '`' && ch === '\\') { buf += src[j + 1] || ''; j += 2; continue; }
      if (q !== '`' && ch === '\\') { buf += src[j + 1] || ''; j += 2; continue; }
      if (ch === q) break;
      buf += ch; j++;
    }
    if (src[j] === q) {
      sql = buf;
      i = j + 1;
    }
  }
  if (sql == null) continue; // sql переменная или конкатенация — пропускаем
  while (/\s/.test(src[i])) i++;
  let params = null;
  if (src[i] === ',') {
    i++;
    while (/\s/.test(src[i])) i++;
    if (src[i] === '[') {
      let depth = 0; let j = i; let buf = '';
      for (; j < src.length; j++) {
        const ch = src[j];
        if (ch === '[') depth++;
        if (ch === ']') depth--;
        if (depth === 0) break;
        buf += ch;
      }
      // buf без внешних скобок
      const inner = buf.slice(1);
      params = splitTop(inner);
      i = j + 1;
    }
  }
  const line = src.slice(0, m.index).split('\n').length;
  queries.push({ line, sql, params });
}

ok('найдены SQL-вызовы db.query', queries.length >= 8, `найдено ${queries.length}`);

let bad = 0;
for (const q of queries) {
  const pc = q.params ? q.params.length : 0;
  const r = arityCheck(q.sql, pc);
  if (!r.ok) {
    bad++;
    console.log(`   ! строка ${q.line}: max=$${r.max}, params=${r.count}, missing=[${r.missing.join(',')}], extra=[${r.extra.join(',')}]`);
  }
}
ok('все SQL-вызовы: max($N) == params и $1..$max без дырок', bad === 0, `${queries.length - bad}/${queries.length}`);

// ── 2. Точечные проверки applyInvoiceFields ────────────────────────────────
const upd = queries.find((q) => /UPDATE doc_registry d\s+SET/.test(q.sql) && /WHERE d\.id = \$1/.test(q.sql));
ok('найден UPDATE applyInvoiceFields', !!upd);
if (upd) {
  const nums = placeholdersOf(upd.sql);
  const max = Math.max(...nums);
  ok('UPDATE: параметров ровно 39', (upd.params || []).length === 39, `факт: ${(upd.params || []).length}`);
  ok('UPDATE: max($N) == 39', max === 39, `факт: $${max}`);
  ok('UPDATE: нет $40..$43', ![40, 41, 42, 43].some((n) => nums.includes(n)));
  ok('UPDATE: есть $38 и $39', nums.includes(38) && nums.includes(39));
  ok('UPDATE: нет дырок $1..$39',
    Array.from({ length: 39 }, (_, k) => k + 1).every((n) => nums.includes(n)));
  const p = upd.params || [];
  ok('params[37] = supplier_name (${pay.supplier_name ? ... : null})',
    /pay\.supplier_name/.test(p[37] || ''), `факт: ${(p[37] || '').slice(0, 80)}`);
  ok('params[38] = delivery_payer_source',
    /delivery_payer_source/.test(p[38] || ''), `факт: ${(p[38] || '').slice(0, 80)}`);
  ok('counterparty_name берёт $38', /counterparty_name[\s\S]{0,320}?\$38/.test(upd.sql));
  ok('delivery_payer_source берёт $39', /delivery_payer_source[\s\S]{0,220}?\$39/.test(upd.sql));
}

// ── 3. Негативный контроль: тест реально ловит дефект $42/$43 ──────────────
{
  const brokenSql = `UPDATE doc_registry d SET a = COALESCE($38,''), b = $39, c = COALESCE($42,''), WHERE d.id = $1`;
  // Здесь дырка в нумерации (нет $2..$37), но главное — max($N) > params.
  const r = arityCheck(`SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39, $42, $43`, 39);
  ok('негативный контроль: $42/$43 при 39 параметрах → FAIL', r.ok === false && r.max === 43);
  ok('негативный контроль: дырка $38..$41 видна', r.missing.join(',') === '40,41');
  void brokenSql;
}

console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
if (fail) process.exitCode = 1;
