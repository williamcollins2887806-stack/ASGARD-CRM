'use strict';
// Офлайн-проверка оценки пилотного звонка (evaluateCall) — без сети и без звонков.
const test = require('node:test');
const assert = require('node:assert/strict');
const {evaluateCall, PHONE} = require('../../../tools/pilot-calls-nikita');

function goodRow(over = {}) {
  return {
    call_id: 'c1', phone_e164: PHONE, status: 'completed', dry_run: true, quality_score: 95,
    metrics: {bug_codes: []}, actions: [
      {id: 9001, action: 'approve', payment_source: 'obs', comment: '', dry_run: true, applied: false, crm_changed: false, ok: true},
    ],
    ...over,
  };
}

test('пилотный звонок: чистый dry-run проходит', () => {
  const r = evaluateCall(goodRow());
  assert.equal(r.pass, true, JSON.stringify(r.defects));
});

test('пилотный звонок: чужой адресат, не dry-run, незавершённый — FAIL', () => {
  assert.equal(evaluateCall(goodRow({phone_e164: '+79990000000'})).pass, false);
  assert.equal(evaluateCall(goodRow({dry_run: false})).pass, false);
  assert.equal(evaluateCall(goodRow({status: 'in_progress'})).pass, false);
  assert.equal(evaluateCall(null).pass, false);
});

test('пилотный звонок: реальное изменение счёта и повтор действия — FAIL', () => {
  const changed = goodRow({actions: [{id: 9001, action: 'approve', applied: true, crm_changed: true}]});
  assert.equal(evaluateCall(changed).pass, false);
  const dup = goodRow({actions: [
    {id: 9001, action: 'approve', payment_source: 'obs', comment: '', applied: false, crm_changed: false, ok: true},
    {id: 9001, action: 'approve', payment_source: 'obs', comment: '', applied: false, crm_changed: false, ok: true},
  ]});
  assert.equal(evaluateCall(dup).pass, false);
});

test('пилотный звонок: критический баг и низкое качество — FAIL', () => {
  assert.equal(evaluateCall(goodRow({metrics: {bug_codes: ['BUG_TOOL_ERROR']}})).pass, false);
  assert.equal(evaluateCall(goodRow({metrics: {bug_codes: ['BUG_HISTORY_WRITTEN']}})).pass, false);
  assert.equal(evaluateCall(goodRow({quality_score: 40})).pass, false);
  // quality_score не посчитан (null) — не PASS: требование >= 50.
  assert.equal(evaluateCall(goodRow({quality_score: null})).pass, false);
  assert.equal(evaluateCall(goodRow({quality_score: undefined})).pass, false);
  // Критический баг в metrics.bugs (logger.finalize) тоже роняет звонок.
  assert.equal(evaluateCall(goodRow({metrics: {bugs: ['BUG_TOOL_ERROR']}, quality_score: 95})).pass, false);
  assert.equal(evaluateCall(goodRow({metrics: {bugs: ['BUG_METRICS']}, quality_score: 95})).pass, false);
  // Некритический баг и ожидаемый отказ «оплачен/пауза» — не FAIL.
  assert.equal(evaluateCall(goodRow({metrics: {bug_codes: ['BUG_RECONNECT']}, quality_score: 60})).pass, true);
  assert.equal(evaluateCall(goodRow({actions: [{id: 9001, action: 'approve', ok: false, error: 'Этот счёт уже оплачен'}]})).pass, true);
  assert.equal(evaluateCall(goodRow({actions: [{id: 9001, action: 'approve', ok: false, error: 'Этот счёт сейчас на паузе'}]})).pass, true);
  // Отказ schedule_callback «Перезвон не подтверждён CRM.» — это НЕ ожидаемый отказ, FAIL.
  assert.equal(evaluateCall(goodRow({actions: [{action: 'schedule_callback', ok: false, error: 'Перезвон не подтверждён CRM.'}]})).pass, false);
});

test('скрипт звонков отказывает без явного флага', () => {
  const {spawnSync} = require('node:child_process');
  const r = spawnSync(process.execPath, ['tools/pilot-calls-nikita.js', '--run'], {encoding: 'utf8', timeout: 15000});
  assert.notEqual(r.status, 0);
  assert.match(String(r.stderr || ''), /i-acknowledge-calls/);
});

test('dry-run CRM: окружение процесса важнее .env', () => {
  const {crmDryStatus} = require('../../../tools/pilot-calls-nikita');
  // env=0 при .env=1 → НЕ dry-run (dotenv не перезаписывает окружение).
  const dangerous = crmDryStatus({VOICE_REALTIME_DRY_RUN: '0'}, 'VOICE_REALTIME_DRY_RUN=1\n', '/var/www');
  assert.equal(dangerous.dry, false);
  assert.match(dangerous.issue, /0/);
  // env=1 → dry-run.
  assert.equal(crmDryStatus({VOICE_REALTIME_DRY_RUN: '1'}, '', '/var/www').dry, true);
  // env не задан → по .env.
  assert.equal(crmDryStatus({}, 'VOICE_REALTIME_DRY_RUN=1\n', '/var/www').dry, true);
  assert.equal(crmDryStatus({}, 'VOICE_REALTIME_DRY_RUN=0\n', '/var/www').dry, false);
  assert.equal(crmDryStatus({}, '', '/var/www').dry, false);
});

test('процессы: выбирается наш CRM (cwd проекта), а не чужой fitlove; демон без flock', () => {
  const {findCrmProcess, findDaemonProcess} = require('../../../tools/pilot-calls-nikita');
  const procs = [
    {pid: 2133, argv: ['/usr/bin/node', 'src/index.js'], cmd: '/usr/bin/node src/index.js', cwd: '/opt/fitlove', env: {VOICE_REALTIME_DRY_RUN: '0'}},
    {pid: 1773401, argv: ['/usr/bin/node', '--dns-result-order=ipv4first', 'src/index.js'], cmd: '/usr/bin/node --dns-result-order=ipv4first src/index.js', cwd: '/var/www/asgard-crm', env: {}},
    {pid: 1400305, argv: ['flock', '-n', '/var/www/asgard-crm/tmp/voice-realtime.lock', 'node', '/var/www/asgard-crm/tools/voice-realtime/index.js', '--port', '9093'], cmd: 'flock -n ... node ... voice-realtime/index.js --port 9093', cwd: '/var/www/asgard-crm', env: {}},
    {pid: 1400307, argv: ['node', '/var/www/asgard-crm/tools/voice-realtime/index.js', '--port', '9093'], cmd: 'node /var/www/asgard-crm/tools/voice-realtime/index.js --port 9093', cwd: '/var/www/asgard-crm', env: {VOICE_REALTIME_DRY_RUN: '1', VOICE_REALTIME_PHONE: '+79160614809'}},
  ];
  const crm = findCrmProcess(procs, '/var/www/asgard-crm');
  assert.equal(crm.pid, 1773401); // не чужой fitlove с env=0
  const daemon = findDaemonProcess(procs);
  assert.equal(daemon.pid, 1400307); // не flock-обёртка
  // Если cwd CRM не совпал ни с чем и кандидатов двое — не угадываем.
  const twoCrm = procs.filter(p => /src\/index\.js/.test(p.cmd)).map(p => ({...p, cwd: p.cwd === '/opt/fitlove' ? '/opt/fitlove' : '/other'}));
  assert.equal(findCrmProcess(twoCrm, '/var/www/asgard-crm'), null);
  assert.equal(findCrmProcess([], '/var/www/asgard-crm'), null);
});

test('новые записи журнала: дельта известных, чужая запись не маскируется', () => {
  const {pickNewRows} = require('../../../tools/pilot-calls-nikita');
  const known = new Set(['a', 'b']);
  const rows = [
    {call_id: 'a', status: 'completed'},
    {call_id: 'c', status: 'completed'},
    {call_id: 'd', status: 'in_progress'},
  ];
  const fresh = pickNewRows(rows, known);
  assert.deepEqual(fresh.map(r => r.call_id), ['c', 'd']);
  assert.equal(fresh.length > 1, true); // две новые записи → неоднозначность
  // Нет новых — пусто.
  assert.deepEqual(pickNewRows([{call_id: 'a'}], known), []);
});
