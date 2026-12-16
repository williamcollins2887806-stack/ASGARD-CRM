'use strict';
/**
 * generateDv стримит progress без полного JSON: completeOrStream эмитит model_stream.
 */

const path = require('path');
const fs = require('fs');

const aiPath = path.join(__dirname, '..', 'src', 'services', 'mimir-tender-stages-ai.js');
const src = fs.readFileSync(aiPath, 'utf8');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}
function ok(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

check('есть completeOrStream / model_stream', () => {
  ok(/async function completeOrStream/.test(src), 'helper completeOrStream');
  ok(/step:\s*'model_stream'/.test(src), 'эмитит model_stream');
  ok(/positions_draft/.test(src), 'черновик позиций по "name":');
});

check('chunk и раунды зовут completeOrStream', () => {
  const calls = src.match(/completeOrStream\(/g) || [];
  ok(calls.length >= 2, 'stream и в порциях, и в раундах (≥2)');
});

check('schedule_pass после склейки', () => {
  ok(/step:\s*'schedule_pass'/.test(src) || /visit_plan_pass/.test(src),
    'досбор графика после порций');
});

check('PROMPT поднимает schedule_mode вверх', () => {
  const prompt = fs.readFileSync(
    path.join(__dirname, '..', 'templates', 'prompts', 'PROMPT-dv-v1.md'),
    'utf8'
  );
  const jsonStart = prompt.indexOf('```json');
  const sample = prompt.slice(jsonStart, jsonStart + 800);
  const schedIdx = sample.indexOf('schedule_mode');
  // Ищем именно ключ positions, не position_ids.
  const posIdx = sample.search(/"positions"\s*:/);
  ok(schedIdx > 0 && (posIdx < 0 || posIdx > schedIdx), 'schedule_mode раньше positions в схеме');
});

console.log(`\nstream-model-progress: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
