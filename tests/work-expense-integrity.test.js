'use strict';
/**
 * 06.12.2026: единый тест на класс «расход потерян / не учтён».
 *
 * Ловит ТРИ дефекта, найденные аудитом прода:
 *   1. Два формата source_key для одной связи (`invoice:<id>` и `doc_registry:<id>`)
 *      — отчёт по каноническому ключу не видит половину расходов.
 *   2. Триггер works.cost_fact не срабатывал на смену work_id (перенос расхода
 *      на другой объект) — старый объект навсегда оставался завышенным.
 *   3. Категория 'office' и подкатегория 'other' у category='other' нарушали
 *      CHECK-констрейнты — офисный расход молча не создавался.
 *
 * Запуск: node tests/work-expense-integrity.test.js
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

/* ══════════ 1. Оба формата ключа ══════════ */
console.log('=== 1. Поиск расхода понимает ОБА формата ключа ===');

const reg = codeOnly(read('src/routes/doc-registry.js'));
ok('ищет по списку ключей (ANY), а не по одному',
  /source_key\s*=\s*ANY\(\$1::text\[\]\)/.test(reg));
ok('в списке есть invoice:<id>', /invoice:\$\{doc\.id\}/.test(reg));
ok('в списке есть doc_registry:<id>', /doc_registry:\$\{doc\.id\}/.test(reg));
ok('проверка дублей исключает ОБА ключа',
  /NOT IN \(\$2, \$5\)/.test(reg));

/* ══════════ 2. Миграция триггера ══════════ */
console.log('\n=== 2. Триггер cost_fact слушает смену work_id ===');

const mig = read('migrations/V548__work_cost_fact_trigger_fix.sql');
ok('миграция существует и не пустая', mig.length > 500);
ok('триггер на INSERT OR UPDATE OR DELETE (без OF amount)',
  /AFTER INSERT OR UPDATE OR DELETE ON public\.work_expenses/.test(mig));
ok('не осталось узкого OF amount',
  !/AFTER INSERT OR DELETE OR UPDATE OF amount/.test(codeOnly(mig)
    .split('\n').filter((l) => !/^--/.test(l)).join('\n')));
ok('пересчитывает СТАРЫЙ объект при переносе',
  /_old_id IS NOT NULL AND _old_id IS DISTINCT FROM _new_id/.test(mig));
ok('пересчитывает НОВЫЙ объект', /IF _new_id IS NOT NULL/.test(mig));
ok('при UPDATE берёт и OLD, и NEW',
  /_old_id := OLD\.work_id;[\s\S]{0,40}_new_id := NEW\.work_id/.test(mig));

/* ══════════ 3. Категория расхода ══════════ */
console.log('\n=== 3. Категория расхода не нарушает CHECK ===');

ok('офисный расход пишется как other, а не office',
  /doc\.spend_kind === 'office' \? 'other'/.test(reg));
ok('категории office в коде не осталось',
  !/category: doc\.spend_kind === 'office' \? 'office'/.test(reg));

const restore = read('tools/restore_lost_work_expenses.js');
ok('подкатегория NULL для category=other',
  /cat === 'materials'\) \? 'other' : null/.test(restore));
ok('дата форматируется в YYYY-MM-DD (не «Mon Nov 30»)',
  /getFullYear\(\)/.test(restore) && /padStart\(2, '0'\)/.test(restore));

/* ══════════ 4. Скрипты восстановления ══════════ */
console.log('\n=== 4. Инструменты восстановления ===');
ok('есть восстановление потерянных расходов',
  fs.existsSync(path.join(ROOT, 'tools/restore_lost_work_expenses.js')));
ok('есть отчёт по расхождениям ИНН',
  fs.existsSync(path.join(ROOT, 'tools/report_wrong_inn_links.js')));
ok('скрипт идемпотентен (ON CONFLICT DO NOTHING)',
  /ON CONFLICT \(source_table, source_key\)[\s\S]{0,80}DO NOTHING/.test(restore));
ok('не создаёт расход при совпадении суммы+номера (защита от дубля)',
  /ABS\(amount-\$2::numeric\)/.test(restore));

console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
process.exit(fail === 0 ? 0 : 1);
