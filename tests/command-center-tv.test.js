'use strict';

/**
 * Unit tests: command-center TV funnel mapping, sound map, token auth helpers.
 * Run: node tests/command-center-tv.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
  appsFunnel,
  presenceFromRows,
  shortName
} = require('../src/services/command-center-snapshot');

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log('PASS', name);
  } catch (e) {
    failed++;
    console.error('FAIL', name, e.message);
  }
}

check('appsFunnel maps all 11 COLS → 8 stages', () => {
  const raw = {
    new: 4, calc: 1, approval: 0, kp_prep: 1,
    sent: 15, addendum: 1, win: 0, lose: 7, trash: 10,
    work: 3, done: 2
  };
  const f = appsFunnel(raw);
  assert.strictEqual(f.market, 4);
  assert.strictEqual(f.claim, 2); // calc+approval+kp_prep
  assert.strictEqual(f.tkp, 15);
  assert.strictEqual(f.ask, 1);
  assert.strictEqual(f.won, 0);
  assert.strictEqual(f.reject, 17); // lose+trash
  assert.strictEqual(f.contract, 3); // work = договор
  assert.strictEqual(f.done, 2);
});

check('appsFunnel empty raw → zeros', () => {
  const f = appsFunnel({});
  assert.strictEqual(f.market, 0);
  assert.strictEqual(f.contract, 0);
  assert.strictEqual(f.reject, 0);
});

check('presenceFromRows: оф/уд/км/пг/об', () => {
  const p = presenceFromRows([
    { name: 'Иванов Иван Иванович', code: 'оф' },
    { name: 'Петров П П', code: 'уд' },
    { name: 'Сидоров', code: 'км' },
    { name: 'Козлов', code: 'пг' },
    { name: 'Орлов', code: 'об' },
    { name: 'Мусор', code: '??' }
  ]);
  assert.strictEqual(p.office, 1);
  assert.strictEqual(p.remote, 1);
  assert.strictEqual(p.trip, 1);
  assert.strictEqual(p.meet, 1);
  assert.strictEqual(p.onsite, 1);
  assert.strictEqual(p.transit, 1);
  assert.strictEqual(p.total, 5);
  assert.strictEqual(p.staffAll, 6);
  assert.ok(p.who.office[0].includes('Иванов'));
});

check('shortName formats FIO', () => {
  assert.strictEqual(shortName('Андросов Никита Александрович'), 'Андросов Н. А.');
  assert.strictEqual(shortName('Газретов'), 'Газретов');
});

check('route file registers snapshot/events/login/pair', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '../src/routes/command-center-tv.js'),
    'utf8'
  );
  assert.ok(src.includes('/tv-snapshot'));
  assert.ok(src.includes('/tv-events'));
  assert.ok(src.includes('/tv-login'));
  assert.ok(src.includes('/tv-pair/start'));
  assert.ok(src.includes('/tv-pair/approve'));
  assert.ok(src.includes('401'));
});

check('tv-auth roles + pair lifecycle', () => {
  const auth = require('../src/services/command-center-tv-auth');
  assert.ok(auth.isTvRole('ADMIN'));
  assert.ok(auth.isTvRole('DIRECTOR_GEN'));
  assert.ok(!auth.isTvRole('MANAGER'));
  const started = auth.startPairSession({ publicOrigin: 'https://asgard-crm.ru' });
  assert.ok(started.code.length === 8);
  assert.ok(started.approveUrl.includes(started.code));
  const pending = auth.consumePair(started.code);
  assert.strictEqual(pending.status, 'pending');
  const fakeUser = { id: 1, login: 'dir', name: 'D', role: 'ADMIN' };
  const ok = auth.approvePair(started.code, { token: 'tok', user: fakeUser });
  assert.ok(ok.ok);
  const approved = auth.consumePair(started.code);
  assert.strictEqual(approved.status, 'approved');
  assert.strictEqual(approved.token, 'tok');
  const gone = auth.consumePair(started.code);
  assert.strictEqual(gone.status, 'expired');
});

check('download page + pair page exist', () => {
  assert.ok(fs.existsSync(path.join(__dirname, '../public/command-center-tv-apk.html')));
  assert.ok(fs.existsSync(path.join(__dirname, '../public/command-center-tv/pair.html')));
  const apkPage = fs.readFileSync(path.join(__dirname, '../public/command-center-tv-apk.html'), 'utf8');
  assert.ok(apkPage.includes('/asgard-command-tv.apk'));
});

check('TV shell has login gate', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '../public/command-center-tv/index.html'),
    'utf8'
  );
  assert.ok(html.includes('id="cc-login"'));
  assert.ok(html.includes('ensureTvAuthThenStart'));
  assert.ok(html.includes('tv-pair/start'));
});

check('index registers command-center-tv route + SPA', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
  assert.ok(src.includes("require('./routes/command-center-tv')"));
  assert.ok(src.includes('/command-center-tv'));
});

check('public TV shell has themes + sounds + queue + trip', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '../public/command-center-tv/index.html'),
    'utf8'
  );
  assert.ok(html.includes('data-theme'));
  assert.ok(html.includes('enqueueBanner'));
  assert.ok(html.includes('preloadSounds'));
  assert.ok(html.includes("['office', 'remote', 'trip', 'onsite']"));
  assert.ok(html.includes('startTvRuntime'));
  assert.ok(html.includes('hold: 1400'));
  assert.ok(!html.includes("from: 'transit'"));
  const sounds = ['win', 'lose', 'app', 'call', 'contract', 'presence', 'online'];
  for (const k of sounds) {
    const p = path.join(__dirname, '../public/command-center-tv/sounds', k + '.wav');
    assert.ok(fs.existsSync(p), 'missing sound ' + k);
    assert.ok(fs.statSync(p).size > 100, 'tiny sound ' + k);
  }
});

check('soundKeyFor mapping present in shell', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '../public/command-center-tv/index.html'),
    'utf8'
  );
  assert.ok(html.includes('function soundKeyFor'));
  assert.ok(html.includes("return 'contract'"));
  assert.ok(html.includes("return 'call'"));
  assert.ok(html.includes("return 'presence'"));
});

check('APK package id com.asgard.command.tv', () => {
  const gradle = fs.readFileSync(
    path.join(__dirname, '../command-center-android/android/app/build.gradle'),
    'utf8'
  );
  assert.ok(gradle.includes('com.asgard.command.tv'));
  const cap = fs.readFileSync(
    path.join(__dirname, '../command-center-android/capacitor.config.ts'),
    'utf8'
  );
  assert.ok(cap.includes("appId: 'com.asgard.command.tv'"));
  assert.ok(!cap.includes('server:')); // local shell, no remote url
});

check('no location.reload in TV client', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '../public/command-center-tv/index.html'),
    'utf8'
  );
  assert.ok(!/location\.reload\s*\(/.test(html));
});

if (failed) {
  console.error('\n' + failed + ' FAILED');
  process.exit(1);
}
console.log('\nALL PASS');
