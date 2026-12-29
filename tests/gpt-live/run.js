'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DIR = __dirname;
const tests = [
  path.join(DIR, 'bus-24k.test.js'),
  path.join(DIR, 'prompts.test.js'),
  path.join(DIR, 'hr-crm.test.js'),
  path.join(DIR, 'two-agents-ws.test.js'),
  path.join(DIR, 'live-client-abort.test.js'),
  path.join(DIR, 'live-client-shutdown.test.js'),
  path.join(DIR, 'dasha-filter.test.js'),
];

let failed = 0;
for (const t of tests) {
  if (!fs.existsSync(t)) {
    console.error('MISSING TEST:', t);
    failed++;
    continue;
  }
  console.log('\n===== ' + path.relative(DIR, t) + ' =====');
  const r = spawnSync(process.execPath, ['--test', t], { stdio: 'inherit', timeout: 60000 });
  if (r.status !== 0) {
    console.error('FAILED:', t, 'exit=' + r.status);
    failed++;
  }
}

if (failed) {
  console.error('\nGPT-Live offline: FAIL', failed);
  process.exit(1);
}
console.log('\nGPT-Live offline: PASS');
