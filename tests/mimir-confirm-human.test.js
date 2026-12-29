'use strict';
/**
 * D-580 (WP2-2.8): у КАЖДОГО write-инструмента человеческая подпись карточки
 * подтверждения (не «Выполнить: delete_positions»).
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.DB_PORT || '1';
process.env.DB_NAME = process.env.DB_NAME || 'unit_test';
process.env.DB_USER = process.env.DB_USER || 'unit_test';

const path = require('path');
let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log('  PASS  ' + n + (e ? ' — ' + e : '')); } else { fail++; console.log('  FAIL  ' + n + ' — ' + (e || '')); } };

const titles = require('../src/services/mimir-confirm-titles');
const tools = require('../src/services/mimir-agent-tools');

const missing = [];
for (const w of tools.WRITE_TOOLS) {
  const t = titles.confirmTitle(w);
  if (!t || t.startsWith('Выполнить:') || !titles.hasTitle(w)) missing.push(w + ' → ' + t);
}
ok('у всех ' + tools.WRITE_TOOLS.size + ' WRITE_TOOLS есть человеческая подпись', missing.length === 0, missing.join('; '));

const NEW11 = ['delete_positions', 'set_positions', 'edit_crew', 'edit_visits', 'set_checklist_answer',
  'clear_checklist_answer', 'undo_last', 'reserve_stock', 'issue_stock', 'crm_call', 'close_analysis'];
for (const t of NEW11) {
  ok(`новая подпись ${t}`, titles.hasTitle(t) && !titles.confirmTitle(t).startsWith('Выполнить:'), titles.confirmTitle(t));
}

ok('неизвестный инструмент → «Выполнить: ...»', titles.confirmTitle('zzz_unknown') === 'Выполнить: zzz_unknown');

// В роуте больше нет локальной копии — только импорт модуля.
const src = require('fs').readFileSync(path.join(__dirname, '..', 'src/routes/mimir_chat_api.js'), 'utf8');
ok('роут импортирует confirmTitle из модуля', /const \{ confirmTitle \} = require\('\.\.\/services\/mimir-confirm-titles'\)/.test(src));
ok('локальной карты confirmTitle в роуте нет', !/function confirmTitle\(/.test(src));

console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
if (fail) process.exitCode = 1;
