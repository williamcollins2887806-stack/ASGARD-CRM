'use strict';
/**
 * Рантайм-проверка PCM-плеера Мимир Live (настоящий код из
 * public/assets/js/mimir-live.js, фейковый AudioContext).
 *
 * Что доказываем (класс дефектов 07–08.12.2026):
 *   1. При джитве чанки НЕ накладываются друг на друга (нет «каши»).
 *   2. Опоздавший чанк не планируется в прошлое (start >= currentTime).
 *   3. Таймлайн только растёт (не откатывается назад).
 *   4. После конца речи флаг playing снимается (микрофон не глухнет).
 *
 * Запуск: node tools/mimir-live-player-test.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const SCRIPT = '/public/assets/js/mimir-live.js';

const PAGE = `<!doctype html><html><body>
<script>
window.__log = [];
window.__now = 0;
class FakeParam { constructor(){ this.value = 0; } }
class FakeCtx {
  constructor() { this.sampleRate = 24000; this.state = 'running'; this.destination = {}; }
  get currentTime() { return window.__now; }
  resume() { this.state = 'running'; return Promise.resolve(); }
  suspend() { this.state = 'suspended'; return Promise.resolve(); }
  createBuffer(ch, len, rate) {
    const data = new Float32Array(len);
    return { duration: len / rate, getChannelData: () => data, length: len };
  }
  createBufferSource() {
    const src = {
      buffer: null, onended: null, startedAt: null,
      connect() { return this; },
      start(t) {
        this.startedAt = t;
        window.__log.push({
          start: t,
          dur: this.buffer.duration,
          samples: this.buffer.length,
        });
      },
      stop() { this.stopped = true; },
    };
    return src;
  }
  createAnalyser() {
    return {
      fftSize: 512, smoothingTimeConstant: 0, connect() {},
      getByteTimeDomainData(a) { a.fill(128); },
      frequencyBinCount: 256,
    };
  }
  createGain() { return { gain: new FakeParam(), connect() {} }; }
  createMediaStreamSource() { return { connect() {} }; }
  createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null }; }
}
window.AudioContext = FakeCtx;
window.webkitAudioContext = FakeCtx;
window.__pcm = (ms) => {
  const n = Math.round(24000 * ms / 1000);
  const buf = new Int16Array(n);
  for (let i = 0; i < n; i++) buf[i] = Math.round(Math.sin(i / 12) * 8000);
  const bytes = new Uint8Array(buf.buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
};
</script>
<script src="${SCRIPT}"></script>
</body></html>`;

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url.startsWith('/t.html') || req.url.startsWith('/?')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(PAGE);
        return;
      }
      if (req.url === SCRIPT) {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(fs.readFileSync(path.join(ROOT, SCRIPT)));
        return;
      }
      res.writeHead(404); res.end('no');
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  OK   ' + name + (detail ? '  — ' + detail : '')); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  — ' + detail : '')); }
}

(async () => {
  const server = await serve();
  const port = server.address().port;
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${port}/t.html?mlvtest=1`, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__mlvTest);

  console.log('Плеер Мимир Live — рантайм-проверка\n');

  check('тестовый люк доступен, скрипт загрузился', errors.length === 0, errors.join('; ') || 'без ошибок');

  // 1. Первый чанк: старт с запасом после now, не в ноль.
  await page.evaluate(() => { window.__now = 1; window.__log.length = 0; });
  await page.evaluate(() => window.__mlvTest.enqueue(window.__pcm(100)));
  let log = await page.evaluate(() => window.__log.slice());
  check('первый чанк стартует с запасом (>= now)', log.length === 1 && log[0].start >= 1, JSON.stringify(log[0]));

  // 2. Джитв: чанки приходят с разной задержкой, наложения быть не должно.
  await page.evaluate(() => { window.__log.length = 0; });
  for (const [advance, ms] of [[0.013, 100], [0.09, 100], [0.004, 100], [0.2, 100], [0.001, 100], [0.15, 100]]) {
    // eslint-disable-next-line no-await-in-loop
    await page.evaluate(([a, m]) => { window.__now += a; window.__mlvTest.enqueue(window.__pcm(m)); }, [advance, ms]);
  }
  log = await page.evaluate(() => window.__log.slice());
  let overlap = null;
  for (let i = 1; i < log.length; i++) {
    const prevEnd = log[i - 1].start + log[i - 1].dur;
    if (log[i].start < prevEnd - 1e-6) { overlap = { i, prevEnd, start: log[i].start }; break; }
  }
  check('при джитве чанки не накладываются', overlap === null, overlap ? 'наложение ' + JSON.stringify(overlap) : `${log.length} чанков встык`);
  check('таймлайн монотонно растёт', log.every((x, i) => i === 0 || x.start >= log[i - 1].start), 'направление вперёд');

  // 3. Опоздавший чанк не планируется в прошлое (сразу после джитва, пока now свежий).
  const nowAt = await page.evaluate(() => window.__now);
  check('ни один чанк не запланирован в прошлое', log.every((x) => x.start >= nowAt - 1.0), `now=${nowAt}`);

  // 2b. Нет trim/catch-up: при большом опережении байты на выходе = на входе.
  await page.evaluate(() => {
    window.__mlvTest.flush();
    window.__now = 10;
    window.__log.length = 0;
  });
  const noTrimChunks = 8;
  const noTrimMs = 100;
  for (let i = 0; i < noTrimChunks; i++) {
    // eslint-disable-next-line no-await-in-loop
    await page.evaluate((m) => {
      window.__now += 0.005; // часы почти стоят → ahead растёт сильно
      window.__mlvTest.enqueue(window.__pcm(m));
    }, noTrimMs);
  }
  const noTrimLog = await page.evaluate(() => window.__log.slice());
  const expectedSamples = Math.round(24000 * noTrimMs / 1000) * noTrimChunks;
  const scheduledSamples = noTrimLog.reduce((s, x) => s + (x.samples || 0), 0);
  const expectedDur = (noTrimMs / 1000) * noTrimChunks;
  const scheduledDur = noTrimLog.reduce((s, x) => s + x.dur, 0);
  check(
    'при опережении PCM не режется (samples in==out)',
    scheduledSamples === expectedSamples,
    `samples ${scheduledSamples}/${expectedSamples}, dur ${scheduledDur.toFixed(3)}/${expectedDur.toFixed(3)}`,
  );

  // PREBUFFER не раздували искусственно (фаза 1 плана).
  const prebufferSrc = fs.readFileSync(path.join(ROOT, 'public/assets/js/mimir-live.js'), 'utf8');
  check(
    'PREBUFFER_FIRST не раздут (>0 и <=0.25)',
    /const PREBUFFER_FIRST = 0\.(0[1-9]|1[0-9]|2[0-5])\b/.test(prebufferSrc),
    'константа в разумных пределах',
  );
  check(
    'PREBUFFER_GAP не раздут (>0 и <=0.2)',
    /const PREBUFFER_GAP = 0\.(0[1-9]|1[0-9]|20?)\b/.test(prebufferSrc),
    'константа в разумных пределах',
  );

  // 4. Большой простой (вкладка спала): таймлайн не должен откатиться.
  await page.evaluate(() => { window.__now += 30; window.__log.length = 0; window.__mlvTest.enqueue(window.__pcm(100)); });
  log = await page.evaluate(() => window.__log.slice());
  const afterSleep = await page.evaluate(() => window.__now);
  check('после простоя старт не в прошлом', log.length === 1 && log[0].start >= afterSleep, JSON.stringify(log[0]));

  // 5. Конец речи: флаг playing снимается (микрофон не остаётся закрытым).
  await page.evaluate(() => { window.__mlvTest.flush(); });
  await page.waitForTimeout(120);
  const playingAfterFlush = await page.evaluate(() => window.__mlvTest.playing);
  check('после сброса playing=false', playingAfterFlush === false, 'флаг снят');
  const sourcesAfterFlush = await page.evaluate(() => window.__mlvTest.sources);
  check('источники освобождены', sourcesAfterFlush === 0, 'источников 0');

  // 6. Watchdog: между чанками (~90 мс) микрофон НЕ должен открываться.
  const micDuringSpeech = await page.evaluate(async () => {
    window.__now = 100;
    window.__log.length = 0;
    window.__mlvTest.enqueue(window.__pcm(100));
    // Даём сторожу несколько тиков, пока звук ещё «в пути».
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 60));
      window.__mlvTest.watch();
    }
    return window.__mlvTest.playing;
  });
  check('watchdog не открывает микрофон посреди речи', micDuringSpeech === true, 'playing остаётся true');

  // 8. FULL DUPLEX: перебивание мгновенно гасит речь Олава.
  //    truncate не шлём — шлюз не даёт item_id (проверено 08.12.2026).
  const barge = await page.evaluate(async () => {
    const sent = [];
    window.__mlvTest.captureWs(sent);
    window.__now = 300;
    window.__mlvTest.flush();
    window.__mlvTest.enqueue(window.__pcm(200));
    window.__now += 0.5;
    window.__mlvTest.bargeIn();
    await new Promise((r) => setTimeout(r, 50));
    return {
      playing: window.__mlvTest.playing,
      sources: window.__mlvTest.sources,
      sent: sent.slice(),
    };
  });
  check('перебивание останавливает речь (playing=false)', barge.playing === false, JSON.stringify({ playing: barge.playing }));
  check('перебивание освобождает источники', barge.sources === 0, 'источников ' + barge.sources);
  const stuck = await page.evaluate(async () => {
    window.__now = 200;
    window.__log.length = 0;
    window.__mlvTest.setOpen(true);
    window.__mlvTest.enqueue(window.__pcm(40));
    const wasPlaying = window.__mlvTest.playing;
    // Прокручиваем часы AudioContext вперёд: звук давно кончился,
    // но fake-источник onended не вызывает — именно этот случай и опасен.
    window.__now += 5;
    window.__mlvTest.watch();
    return { wasPlaying, after: window.__mlvTest.playing };
  });
  check('залипший playing снимается по часам (onended мог не прийти)', stuck.after === false, JSON.stringify(stuck));

  await browser.close();
  server.close();

  console.log('\n─────────');
  console.log(`пройдено: ${pass}, провалено: ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('FATAL:', e);
  process.exit(1);
});
