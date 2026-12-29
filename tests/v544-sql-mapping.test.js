'use strict';
/**
 * V544: построчная сверка «колонка ↔ $N» в INSERT/UPDATE реестра.
 * Ошибка здесь = молчаливый перенос не тех данных (деньги), поэтому проверяем
 * машинно, а не глазами.
 */
const fs = require('fs');
const path = require('path');

let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); } else { fail++; console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); } };

const srcRaw = fs.readFileSync(path.join(__dirname, '..', 'src/services/payment-mail.js'), 'utf8');
// Убираем SQL-комментарии -- ... до конца строки: в них бывают скобки и $N,
// и они ломают наивный разбор «колонки ↔ значения».
const src = srcRaw.replace(/^\s*--.*$/gm, '');

// ── 1. INSERT в ensureRegistryDoc ──────────────────────────────────────────
const insMatch = src.match(/INSERT INTO doc_registry\(([\s\S]*?)\)\s*VALUES\s*\(([\s\S]*?)\)\s*ON CONFLICT/);
ok('найден INSERT ensureRegistryDoc', !!insMatch);
if (insMatch) {
  const cols = insMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
  // Разбор значений ПО СКОБКАМ: наивный split(',') ломается на запятой внутри
  // COALESCE('[]'::jsonb) — и тогда весь список сдвигается, давая ложные FAIL.
  const splitTop = (s) => {
    const out = []; let depth = 0; let cur = '';
    for (const ch of s) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };
  const valsRaw = splitTop(insMatch[2]);
  ok('колонок и значений поровну', cols.length === valsRaw.length,
    `${cols.length} колонок / ${valsRaw.length} значений`);

  // Точечные соответствия для V544 — самая рискованная часть.
  const pairs = {
    payment_due_at: '$22', contract_id: '$23', contract_mode: '$24',
    contract_label: '$25', contract_date: '$26', dept_code: '$27',
    payment_kind: '$28', payment_schedule: '$29', purpose_customer: '$30',
    purpose_asgard: '$31', purpose_consumables: '$32',
    counterparty_email: '$33', counterparty_phone: '$34',
    initiator_obs_wanted: '$35', original_path_url: '$36',
    attachments: '$37', parsed_json: '$38', receive_channel: '$21'
  };
  for (const [col, marker] of Object.entries(pairs)) {
    const i = cols.indexOf(col);
    if (i < 0) { ok(`колонка ${col} есть в INSERT`, false); continue; }
    const v = valsRaw[i] || '';
    // Значение может быть обёрнуто в COALESCE(...) — это законно (NOT NULL jsonb).
    ok(`${col} ← ${marker}`, v.includes(marker), `факт: ${v}`);
  }
}

// ── 2. UPDATE в applyInvoiceFields ─────────────────────────────────────────
const updMatch = src.match(/UPDATE doc_registry d\s+SET([\s\S]*?)WHERE d\.id = \$1/);
ok('найден UPDATE applyInvoiceFields', !!updMatch);
if (updMatch) {
  const set = updMatch[1];
  const updPairs = {
    receive_channel: '$20', payment_due_at: '$21', contract_id: '$22',
    contract_mode: '$23', contract_label: '$24', contract_date: '$25',
    dept_code: '$26', payment_kind: '$27', payment_schedule: '$28',
    purpose_customer: '$29', purpose_asgard: '$30', purpose_consumables: '$31',
    counterparty_email: '$32', counterparty_phone: '$33',
    initiator_obs_wanted: '$34', original_path_url: '$35',
    attachments: '$36', parsed_json: '$37',
    // 20.12.2026 (D-580): были $42/$43 при 39 параметрах → Postgres падал
    // «could not determine data type of parameter $38», поля молча терялись.
    counterparty_name: '$38', delivery_payer_source: '$39'
  };
  for (const [col, marker] of Object.entries(updPairs)) {
    // Тело SET-выражения для payment_schedule/parsed_json длиннее 220 символов
    // (CASE с jsonb_typeof), поэтому окно поиска — до следующего столбца.
    const re = new RegExp(`${col}\\s*=[\\s\\S]{0,600}?\\${marker}`);
    ok(`UPDATE ${col} ← ${marker}`, re.test(set));
  }
  // D-580: в UPDATE нет параметров $40..$43 (их нет в массиве из 39 значений).
  ok('UPDATE не ссылается на $40..$43',
    !/\$(40|41|42|43)\b/.test(set), 'иначе Postgres упадёт на несуществующем параметре');
  ok('counterparty_name → $38', /counterparty_name\s*=[\s\S]{0,320}?\$38/.test(set));
  ok('delivery_payer_source → $39', /delivery_payer_source\s*=[\s\S]{0,240}?\$39/.test(set));
  // Ручная правка не затирается: у новых полей должно быть COALESCE(d.x, $n).
  ok('правило «заполняем только пустое» соблюдено',
    /original_path_url = COALESCE\(NULLIF\(d\.original_path_url,''\), \$35\)/.test(set)
    && /payment_due_at  = COALESCE\(d\.payment_due_at, \$21::date\)/.test(set));
  ok('NOT NULL jsonb: attachments/parsed_json не пишутся null',
    /COALESCE\(\$37::jsonb, '\[\]'::jsonb\)/.test(src));
}

console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
if (fail) process.exitCode = 1;
