#!/usr/bin/env node
'use strict';
/**
 * tests/mimir-export-query-xlsx.test.js — мост SQL→Excel (conv 1267, 10.12.2026).
 *
 * Usage: node tests/mimir-export-query-xlsx.test.js
 */
const assert = require('assert');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools.js'));

let passed = 0;
let failed = 0;
function check(label, fn) {
  try { fn(); passed += 1; console.log('PASS ' + label); }
  catch (e) { failed += 1; console.log('FAIL ' + label + ' — ' + e.message); }
}

check('R1 инструмент в getToolDefinitions', () => {
  const defs = tools.getToolDefinitions();
  const def = defs.find((d) => d.function && d.function.name === 'export_query_xlsx');
  assert.ok(def, 'нет export_query_xlsx в defs');
  assert.ok(def.function.description.indexOf('query_data') >= 0
    || def.function.description.indexOf('лимит') >= 0,
    'описание должно отводить от пагинации query_data');
});

check('R2 WRITE + IMPLEMENTED', () => {
  assert.ok(tools.WRITE_TOOLS.has('export_query_xlsx'), 'нет в WRITE_TOOLS');
  assert.ok(tools.IMPLEMENTED_WRITE_TOOLS.has('export_query_xlsx'), 'нет в IMPLEMENTED');
  assert.ok(tools.TOOL_NAMES.includes('export_query_xlsx'), 'нет в TOOL_NAMES');
});

check('R3 handler есть', () => {
  assert.equal(typeof tools.HANDLERS.export_query_xlsx, 'function');
});

check('R4 query_data подсказывает export_query_xlsx', () => {
  const def = tools.getToolDefinitions().find((d) => d.function && d.function.name === 'query_data');
  assert.ok(def && def.function.description.indexOf('export_query_xlsx') >= 0);
});

check('R5 промпт знает export_query_xlsx', () => {
  const fs = require('fs');
  const src = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-chat.js'), 'utf8');
  assert.ok(src.indexOf('export_query_xlsx') >= 0);
  assert.ok(src.indexOf('НЕ листай query_data') >= 0
    || src.indexOf('Не листай query_data') >= 0);
});

console.log(failed ? ('FAIL ' + failed + '/' + (passed + failed)) : ('OK ' + passed + '/' + passed));
process.exit(failed ? 1 : 0);
