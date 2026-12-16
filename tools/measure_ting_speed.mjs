/**
 * Гейт замера скорости Тинга: оба бага D-427.
 *
 * Баг 1: замер не наполнял окно — качал файл один раз и ждал.
 * Баг 2: сервер отвечал 415 на application/octet-stream, поэтому отдача
 *        всегда была 0 Мбит/с.
 *
 * Проверяем не «код выглядит правильно», а поведение:
 *   1) скачивание В ЦИКЛЕ за окно отдаёт заметно больше, чем один файл;
 *   2) POST с octet-stream возвращает 200 и received > 0.
 *
 * Запуск: node tools/measure_ting_speed.mjs [базовый_url]
 */
const BASE = process.argv[2] || 'https://asgard-crm.ru';
const DL = '/assets/img/ting-brand/ting-mark-v3-1024.png';
const ROOM = process.argv[3] || '482917';
const WINDOW_MS = 4000;
const STREAMS = 4;

function bust(tag) {
  return `?cb=${Date.now()}-${tag}-${Math.random().toString(36).slice(2, 8)}`;
}

async function oneDownload(tag, stopAt) {
  let bytes = 0;
  let round = 0;
  while (Date.now() < stopAt) {
    const url = BASE + DL + bust(`${tag}-${round += 1}`);
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) break;
      const buf = await res.arrayBuffer();
      bytes += buf.byteLength;
    } catch {
      break;
    }
  }
  return bytes;
}

async function singleFile(tag) {
  try {
    const res = await fetch(BASE + DL + bust(tag), { cache: 'no-store' });
    if (!res.ok) return 0;
    const buf = await res.arrayBuffer();
    return buf.byteLength;
  } catch {
    return 0;
  }
}

async function measureUpload(bytes = 262144) {
  const chunk = Buffer.alloc(bytes);
  for (let i = 0; i < chunk.length; i += 1) chunk[i] = (i * 37 + 11) & 0xff;
  const t = Date.now();
  const res = await fetch(`${BASE}/api/thing/public/${ROOM}/client-log`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: chunk,
  });
  const sec = Math.max(0.001, (Date.now() - t) / 1000);
  let json = null;
  try { json = await res.json(); } catch { /* */ }
  return { status: res.status, received: json && json.received, mbps: (bytes * 8) / sec / 1e6 };
}

const fails = [];
console.log(`сервер: ${BASE}\n`);

// --- Баг 1: один файл против цикла
const t0 = Date.now();
const once = await Promise.all([0, 1, 2, 3].map((i) => singleFile('once' + i)));
const onceSec = (Date.now() - t0) / 1000;
const onceBytes = once.reduce((a, b) => a + b, 0);

const t1 = Date.now();
const stopAt = t1 + WINDOW_MS;
const loop = await Promise.all(Array.from({ length: STREAMS }, (_, i) => oneDownload('s' + i, stopAt)));
const loopSec = (Date.now() - t1) / 1000;
const loopBytes = loop.reduce((a, b) => a + b, 0);

const onceMbps = (onceBytes * 8) / onceSec / 1e6;
const loopMbps = (loopBytes * 8) / loopSec / 1e6;

console.log('баг 1 — замер приёма:');
console.log(`  один файл:  ${(onceBytes / 1048576).toFixed(2)} МБ за ${onceSec.toFixed(2)} с = ${onceMbps.toFixed(1)} Мбит/с`);
console.log(`  цикл ${WINDOW_MS / 1000} с:   ${(loopBytes / 1048576).toFixed(2)} МБ за ${loopSec.toFixed(2)} с = ${loopMbps.toFixed(1)} Мбит/с`);
if (loopBytes <= onceBytes) {
  fails.push('цикл не даёт больше байт, чем один файл');
}
if (loopMbps < 20) {
  fails.push(`замер приёма подозрительно низкий: ${loopMbps.toFixed(1)} Мбит/с`);
}

// --- Баг 2: отдача
console.log('\nбаг 2 — замер отдачи:');
const up = await measureUpload();
console.log(`  POST octet-stream: ${up.status}, received=${up.received}, ${up.mbps.toFixed(2)} Мбит/с`);
if (up.status !== 200) fails.push(`отдача отвечает ${up.status}, ждали 200`);
if (!up.received) fails.push('сервер не подтвердил принятые байты');

console.log('');
if (fails.length) {
  console.log('ПРОВАЛ:');
  fails.forEach((f) => console.log('  -', f));
  process.exit(1);
}
console.log(`PASS: цикл даёт в ${(loopBytes / Math.max(1, onceBytes)).toFixed(1)}x больше байт; отдача 200 и байты приняты`);
