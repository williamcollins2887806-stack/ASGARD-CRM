'use strict';
/** Раннер тестов голосового ИИ-агента (realtime): unit + mock. Падает при ошибке загрузки. */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DIR = __dirname;
const tests = [
  path.join(DIR, 'unit', 'core.test.js'),
  path.join(DIR, 'unit', 'policy-defaults.test.js'),
  path.join(DIR, 'unit', 'invoice-pilot.test.js'),
  path.join(DIR, 'unit', 'emulation.test.js'),
  path.join(DIR, 'mock', 'state.test.js'),
  path.join(DIR, 'mock', 'api.test.js'),
  path.join(DIR, 'mock', 'realtime-ws.test.js'),
  path.join(DIR, 'mock', 'logs.test.js'),
  path.join(DIR, 'mock', 'offline-scenarios.test.js'),
  path.join(DIR, 'mock', 'hybrid.test.js'),
  path.join(DIR, 'mock', 'live-dialog.test.js'),
  path.join(DIR, 'mock', 'context-sync.test.js'),
  path.join(DIR, 'unit', 'pilot-calls.test.js'),
  path.join(DIR, 'unit', 'batch-dialog.test.js'),
  path.join(DIR, 'mock', 'friend-call.test.js'),
  path.join(DIR, 'mock', 'hr-offer.test.js'),
  path.join(DIR, 'mock', 'friend-call-ws.test.js'),
  path.join(DIR, 'mock', 'two-nikitas-ws.test.js'),
  path.join(DIR, 'mock', 'emulator-bus.test.js'),
];

let failed = 0;
for (const t of tests) {
  if (!fs.existsSync(t)) { console.error('MISSING TEST:', t); failed++; continue; }
  console.log('\n===== ' + path.relative(DIR, t) + ' =====');
  const r = spawnSync(process.execPath, [t], { stdio: 'inherit', timeout: 120000 });
  if (r.status !== 0) {
    console.error('FAILED:', t, 'exit=' + r.status);
    failed++;
  }
}

console.log('\n==============================');
console.log(failed ? `VOICE-REALTIME TESTS FAILED: ${failed}` : 'VOICE-REALTIME TESTS PASSED');
process.exit(failed ? 1 : 0);
