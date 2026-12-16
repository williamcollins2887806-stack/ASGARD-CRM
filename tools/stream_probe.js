'use strict';
/**
 * Проверка стрима reasoning напрямую через API `/mimir-chat/message`.
 *
 * Смысл: увидеть, что РЕАЛЬНО уходит в SSE. Живой лог показал рваные слова
 * («Собра ть», «фай л»), поэтому проверяем не только «события приходят», но
 * и что реплики — целые русские фразы без разрывов внутри слова.
 */
require('dotenv').config();
const http = require('http');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 3000;

function post(path, body, token) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      host: HOST, port: PORT, path, method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        ...(token ? { Authorization: 'Bearer ' + token } : {})
      }
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: buf }));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

(async () => {
  // Токен берём логином тестового пользователя через тот же API.
  const login = await post('/api/auth/login', {
    login: process.argv[2] || 'n.androsov',
    password: process.argv[3] || ''
  });
  let token = null;
  try {
    const j = JSON.parse(login.text);
    token = j.token || (j.data && j.data.token) || null;
  } catch (_) { token = null; }
  if (!token) {
    console.log('логин не удался: HTTP ' + login.status + ' ' + login.text.slice(0, 200));
    console.log('передайте логин и пароль аргументами: node tools/stream_probe.js <login> <password>');
    process.exit(2);
  }

  console.log('=== отправляю вопрос, читаю SSE ===');
  const data = JSON.stringify({
    text: 'Сколько мы потратили на инструменты за год? Ответь коротко.',
    tender_id: null
  });
  const out = await new Promise((resolve, reject) => {
    const req = http.request({
      host: HOST, port: PORT, path: '/api/mimir-chat/message', method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        Authorization: 'Bearer ' + token
      }
    }, (res) => {
      let buf = '';
      const events = [];
      res.on('data', (c) => {
        buf += c;
        // SSE: события разделены \n\n, поля `event:` и `data:`.
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = {};
          for (const line of block.split('\n')) {
            const m = line.match(/^(event|data):\s?(.*)$/);
            if (!m) continue;
            if (m[1] === 'event') ev.type = m[2];
            else ev.data = (ev.data || '') + m[2];
          }
          if (ev.type || ev.data) events.push(ev);
        }
      });
      res.on('end', () => resolve({ status: res.statusCode, events }));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });

  console.log('HTTP ' + out.status + ', событий: ' + out.events.length);
  const says = [];
  const acts = [];
  let answer = '';
  for (const ev of out.events) {
    let j = null;
    try { j = JSON.parse(ev.data || '{}'); } catch (_) { j = null; }
    if (!j) continue;
    const kind = j.type || ev.type;
    if (kind === 'reasoning' && j.text) says.push(j.text);
    else if (kind === 'tool' && j.name) acts.push(j.name + ':' + (j.status || ''));
    else if (kind === 'delta' && j.text) answer += j.text;
    else if (kind === 'question') says.push('[ВОПРОС] ' + j.question);
  }

  console.log('\n--- реплики (' + says.length + ') ---');
  says.slice(0, 20).forEach((s, i) => console.log((i + 1) + '. ' + s));

  // ── Главная проверка: ни одного рваного слова ─────────────────────────
  // Признак дефекта из лога: пробел ВНУТРИ слова. Ловим по типичным
  // коротким осколкам: 1-3 буквы, за которыми идёт слово с пробелом.
  const broken = [];
  for (const s of says) {
    // «Собра ть», «фай л», «рабо чей» — осколок 2-5 букв + пробел + хвост.
    const m = s.match(/[А-Яа-яЁё]{2,5}\s[а-яё]{1,3}\b/g);
    if (m) {
      for (const hit of m) {
        // Отсекаем нормальные короткие слова: «на до», «за тем», «по том».
        const tail = hit.split(/\s+/)[1] || '';
        const GLUE = ['то', 'же', 'ли', 'бы', 'ка', 'та', 'те', 'ть', 'ет', 'ит',
          'ый', 'ая', 'ое', 'ые', 'их', 'ом', 'ой', 'ей', 'ся', 'сь'];
        if (GLUE.indexOf(tail) >= 0) broken.push(hit);
      }
    }
  }
  console.log('\n--- рваные слова: ' + broken.length + ' ---');
  if (broken.length) broken.slice(0, 10).forEach((b) => console.log('  ! ' + b));

  console.log('\n--- ответ (' + answer.length + ' симв.) ---');
  console.log(answer.slice(0, 400));

  const ok = says.length > 0 && broken.length === 0;
  console.log('\nИТОГ: ' + (ok ? 'PASS — реплики идут целыми фразами'
    : 'FAIL — ' + (says.length ? 'есть рваные слова' : 'реплики не пришли вовсе')));
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error('упало: ' + e.message);
  process.exit(1);
});
