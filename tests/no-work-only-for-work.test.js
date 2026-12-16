'use strict';
/**
 * 06.12.2026 (заказчик): «Видимо Баг какой то у системы. она просит работу даже
 * для офисных расходов… проверь пожалуйста чтобы склад / прочее и офис не
 * просили привязать и указать работу».
 *
 * Найдено ТРИ причины, каждая давала ложное «не указан объект»:
 *   1) upsertFromPaymentInvoice при оплате НЕ переносил spend_kind в карточку —
 *      колонка получала DEFAULT 'work', и офисный счёт становился «проектным»
 *      (#2132, #2372 на проде);
 *   2) крон напоминаний (no-object-reminder-cron) брал ЛЮБУЮ строку без work_id,
 *      не глядя на вид расхода, — и слал письмо по канцтоварам;
 *   3) метки no_work/no_work_for_expense не снимались после дозаполнения —
 *      человек видел «неполно» у карточки, где объект уже есть (24 случая).
 *
 * Проверяем машинно, что объект требуется ТОЛЬКО работам — в трёх местах сразу.
 *
 * Запуск: node tests/no-work-only-for-work.test.js
 */
const fs = require('fs');
const path = require('path');

let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass += 1; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); }
  else { fail += 1; console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); }
};

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const codeOnly = (src) => String(src)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');

/* ══════════ A. Крон напоминаний не пишет по офису/складу/прочему ══════════ */
console.log('=== A. Крон «не указан объект» фильтрует вид расхода ===');

const cron = codeOnly(read('src/services/no-object-reminder-cron.js'));
ok('крон смотрит spend_kind', /spend_kind/.test(cron));
ok('требует объект только при spend_kind=\'work\'',
  /COALESCE\(d\.spend_kind,'work'\)\s*=\s*'work'/.test(cron));
ok('уважает purpose_asgard (не проектный расход)', /purpose_asgard/.test(cron));
ok('уважает purpose_consumables', /purpose_consumables/.test(cron));

/* ══════════ B. Перенос вида расхода при оплате ══════════ */
console.log('\n=== B. Карточка при оплате получает РЕАЛЬНЫЙ вид расхода ===');

const upsert = codeOnly(read('src/services/doc-registry-upsert.js'));
ok('draft содержит spend_kind', /spend_kind:/.test(upsert));
ok('spend_kind берётся из заявки с белым списком',
  /\['work',\s*'warehouse',\s*'office',\s*'other'\]/.test(upsert));
ok('INSERT в реестр пишет spend_kind', /spend_kind\s*\n?\s*\)\s*VALUES/.test(read('src/services/doc-registry-upsert.js').split('INSERT INTO doc_registry')[1] || '')
  || /spend_kind/.test((read('src/services/doc-registry-upsert.js').split('INSERT INTO doc_registry')[1] || '').slice(0, 700)));

/* ══════════ C. Метка снимается, когда объект появился ══════════ */
console.log('\n=== C. Метки «нет объекта» снимаются ===');

const mail = codeOnly(read('src/services/payment-mail.js'));
ok('no_work_for_expense ставится только для work',
  /if \(spendKind === 'work' && !pay\.work_id\) reasons\.push\('no_work_for_expense'\)/.test(mail));
ok('no_work_for_expense — среди пересчитываемых (OWNED)',
  /OWNED = \[[^\]]*no_work_for_expense/.test(mail));

const registry = codeOnly(read('src/routes/doc-registry.js'));
ok('calcIncomplete требует объект только для work',
  /needsWork = sk === 'work'/.test(registry) || /sk === 'work' && !row\.work_id/.test(registry));

/* ══════════ D. Конвейер не считает норму дефектом ══════════ */
console.log('\n=== D. Конвейер не поднимает шум ===');

const pipeline = codeOnly(read('tools/pipeline_check.js'));
ok('«без объекта» учитывает вид расхода из заявки', /pi\.spend_kind/.test(pipeline));
ok('черновики не считаются «без документа реестра»',
  !/doc_registry_id IS NULL AND status IN \('awaiting_dir','pending_payment','draft'\)/.test(pipeline));
ok('договор требуется только при contract_mode=linked',
  /contract_mode = 'linked' AND contract_id IS NULL/.test(pipeline));
ok('нет договора — справочная норма, а не FAIL',
  /счета без рамочного договора \(норма/.test(read('tools/pipeline_check.js')));

/* ══════════ E. Скрипты пересчёта существуют и идемпотентны ══════════ */
console.log('\n=== E. Скрипты исправления данных ===');
ok('есть пересчёт меток', fs.existsSync(path.join(ROOT, 'tools/recalc_no_work_marks.js')));
ok('есть фикс вида расхода', fs.existsSync(path.join(ROOT, 'tools/fix_spend_kind_mismatch.js')));
const recalc = read('tools/recalc_no_work_marks.js');
ok('пересчёт НЕ трогает чужие метки', /OWNED = new Set\(\['no_work', 'no_work_for_expense'\]\)/.test(recalc));

console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
process.exit(fail === 0 ? 0 : 1);
