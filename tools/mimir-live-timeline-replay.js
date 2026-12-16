'use strict';
/**
 * Проверка клиента на РЕАЛЬНОМ тайминге дельт.
 *
 * tests/reports/mimir-live-timings.json — запись живого ответа Олава
 * (tools/live-greet-check.js). Здесь эти дельты проигрываются через
 * настоящий плеер из public/assets/js/mimir-live.js с фейковым
 * AudioContext, который идёт в реальном времени. Считаем:
 *   • сколько секунд звука запланировано против длительности записи;
 *   • сколько секунд «пустоты» слышно (провалы > 250 мс);
 *   • не было ли наложений.
 *
 * Запуск: node tools/mimir-live-timeline-replay.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const SCRIPT = '/public/assets/js/mimir-live.js';
const TIMINGS = path.join(ROOT, 'tests', 'reports', 'mimir-live-timings.json');

const PAGE = `<!doctype html><html><body>
<script>
window.__log = [];
class FakeCtx {
  constructor() { this.sampleRate = 24000; this.state = 'running'; this.destination = {}; }
  get currentTime() { return (performance.now() - window.__t0) / 1000; }
  resume() { return Promise.resolve(); }
  suspend() { return Promise.resolve(); }
  createBuffer(ch, len, rate) {
    const data = new Float32Array(len);
    return { duration: len / rate, getChannelData: () => data, length: len };
  }
  createBufferSource() {
    const src = {
      buffer: null, onended: null,
      connect() { return this; },
      start(t) { window.__log.push({ start: t, dur: this.buffer.duration }); },
      stop() {},
    };
    return src;
  }
  createAnalyser() {
    return { fftSize: 512, smoothingTimeConstant: 0, connect() {},
      getByteTimeDomainData(a) { a.fill(128); }, frequencyBinCount: 256 };
  }
  createGain() { return { gain: { value: 0 }, connect() {} }; }
  createMediaStreamSource() { return { connect() {} }; }
  createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null }; }
}
window.AudioContext = FakeCtx;
window.webkitAudioContext = FakeCtx;
window.__t0 = performance.now();
window.__pcmBytes = (n) => {
  const buf = new Int16Array(n / 2);
  for (let i = 0; i < buf.length; i++) buf[i] = Math.round(Math.sin(i / 12) * 8000);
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
      if (req.url.startsWith('/t.html')) {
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
  if (!fs.existsSync(TIMINGS)) {
    console.error('Нет записи тайминга. Сначала: node tools/live-greet-check.js');
    process.exit(2);
  }
  const timings = JSON.parse(fs.readFileSync(TIMINGS, 'utf8'));
  const server = await serve();
  const port = server.address().port;
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${port}/t.html?mlvtest=1`, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__mlvTest);

  console.log('Реплей живого тайминга через плеер\n');
  console.log(`запись: ${timings.audio_sec.toFixed(1)} с, дельт ${timings.deltas.length}\n`);
  check('плеер загрузился без ошибок', errors.length === 0, errors.join('; ') || 'чисто');

  // Проигрываем дельты через их реальные интервалы.
  await page.evaluate(async (deltas) => {
    window.__log.length = 0;
    window.__t0 = performance.now();
    for (const d of deltas) {
      const wait = d.at - (performance.now() - window.__t0);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      window.__mlvTest.enqueue(window.__pcmBytes(d.bytes));
    }
  }, timings.deltas);

  const log = await page.evaluate(() => window.__log.slice());
  const scheduledSec = log.reduce((s, x) => s + x.dur, 0);

  // Наложения
  let overlap = null;
  for (let i = 1; i < log.length; i++) {
    const prevEnd = log[i - 1].start + log[i - 1].dur;
    if (log[i].start < prevEnd - 1e-6) { overlap = { i, prevEnd, start: log[i].start }; break; }
  }
  check('нет наложений чанков', overlap === null, overlap ? JSON.stringify(overlap) : `${log.length} чанков`);

  // Сколько звука запланировано против полученного.
  // Допуск 0.6 с: плеер намеренно подрезает ТИШИНУ между словами, когда
  // впереди скопилось неотыгранное аудио (догон по часам, 08.12.2026).
  check('звук не теряется сверх подрезки тишины', scheduledSec >= timings.audio_sec - 0.6,
    `запланировано ${scheduledSec.toFixed(2)} с из ${timings.audio_sec.toFixed(2)} с (разница ${(timings.audio_sec - scheduledSec).toFixed(2)} с — тишина)`);

  // Слышимые провалы: разрывы между концом одного и началом следующего.
  // ВАЖНО про метрику: после догона законный провал не больше стартового
  // запаса (PREBUFFER_FIRST = 250 мс) — сеть отдаёт звук пачками, и это
  // не дефект. Дефект — когда провал БОЛЬШЕ запаса и слышен как пропуск.
  const FIRST_BUFFER_MS = 250;
  const gaps = [];
  for (let i = 1; i < log.length; i++) {
    const prevEnd = log[i - 1].start + log[i - 1].dur;
    gaps.push({ at: prevEnd, ms: Math.round((log[i].start - prevEnd) * 1000) });
  }
  const audible = gaps.filter((g) => g.ms > FIRST_BUFFER_MS + 50);
  const worst = gaps.slice().sort((a, b) => b.ms - a.ms)[0] || { ms: 0 };
  check(`слышимых провалов > ${FIRST_BUFFER_MS + 50} мс нет`, audible.length === 0,
    `макс. провал ${worst.ms} мс, провалов ${audible.length} из ${gaps.length}`);

  // Итоговое отставание: конец запланированного минус длина записи.
  const lastEnd = log.length ? log[log.length - 1].start + log[log.length - 1].dur : 0;
  const lag = lastEnd - timings.audio_sec;
  check('отставание от записи < 400 мс', lag < 0.4, `${Math.round(lag * 1000)} мс`);

  await browser.close();
  server.close();
  console.log('\n─────────');
  console.log(`пройдено: ${pass}, провалено: ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
