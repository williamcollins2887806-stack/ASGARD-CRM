'use strict';
/**
 * Тестовый звонок на контекст Олава-секретаря (двусторонний разговор).
 *
 * В отличие от olav-test-call.js (просто Playback), здесь вызов уходит в
 * контекст [olav-test], который делает Answer() → AudioSocket(9092).
 * Секретарь сам играет приветствие и слушает ответы.
 *
 * Запуск: node tools/olav-secretary-call.js 79160614809 [секунды]
 */
const net = require('net');

const HOST = process.env.AMI_HOST || '127.0.0.1';
const PORT = Number(process.env.AMI_PORT || 5038);
const USER = process.env.AMI_USER || 'asgard';
const SECRET = process.env.AMI_SECRET || '';
const TRUNK = process.env.PBX_TRUNK || 'mango-trunk';
const CONTEXT = process.env.OLAV_CONTEXT || 'olav-test';

const number = String(process.argv[2] || '').replace(/\D/g, '');
const maxSec = Number(process.argv[3] || 90);
if (!number) { console.error('нужен номер'); process.exit(2); }
if (!SECRET) { console.error('нет AMI_SECRET'); process.exit(2); }

const dialNumber = number.length === 11 && number.startsWith('8')
  ? '7' + number.slice(1)
  : number;

const say = (m) => console.log(new Date().toISOString().slice(11, 19), m);
const sock = net.createConnection({ host: HOST, port: PORT });
let buf = '';
let ourChannel = '';
let answered = false;
let done = false;

function send(action) {
  const lines = Object.entries(action).map(([k, v]) => `${k}: ${v}`);
  lines.push('', '');
  sock.write(lines.join('\r\n'));
}

function finish(code) {
  if (done) return;
  done = true;
  // Вешаем канал, если он ещё жив: тест не должен оставлять висеть линию.
  if (ourChannel) { try { send({ Action: 'Hangup', Channel: ourChannel }); } catch (_) {} }
  setTimeout(() => { try { sock.end(); } catch (_) {} process.exit(code); }, 600);
}

sock.on('connect', () => {
  say('AMI подключён');
  send({ Action: 'Login', Username: USER, Secret: SECRET, Events: 'on' });
});

sock.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let i;
  while ((i = buf.indexOf('\r\n\r\n')) !== -1) {
    const block = buf.slice(0, i);
    buf = buf.slice(i + 4);
    handle(block);
  }
});

function handle(block) {
  const msg = {};
  for (const line of block.split('\r\n')) {
    const p = line.indexOf(':');
    if (p > 0) msg[line.slice(0, p).trim()] = line.slice(p + 1).trim();
  }
  const resp = msg.Response;
  const ev = msg.Event;

  if (resp === 'Success' && /Authentication accepted/i.test(msg.Message || '')) {
    say('авторизован, звоню на ' + dialNumber + ' → контекст ' + CONTEXT);
    send({
      Action: 'Originate',
      Channel: `PJSIP/${dialNumber}@${TRUNK}`,
      Context: CONTEXT,
      Exten: dialNumber,
      Priority: '1',
      CallerID: `Олав <79160614809>`,
      Timeout: '45000',
      Async: 'true',
      ActionID: 'olav-secretary',
    });
    return;
  }
  if (resp === 'Error') { say('AMI ERROR: ' + (msg.Message || '')); finish(1); return; }

  const ch = msg.Channel || '';
  if (/^Newchannel$/i.test(ev) && ch.includes(TRUNK) && !ourChannel) {
    ourChannel = ch;
    say('канал: ' + ch);
    return;
  }
  if (/^Newstate$/i.test(ev) && ch === ourChannel) {
    say('состояние: ' + (msg.ChannelStateDesc || ''));
    if (/Up|Answer/i.test(msg.ChannelStateDesc || '') && !answered) {
      answered = true;
      say('ОТВЕТИЛИ — говорите. Приветствие Олава начнётся сразу.');
      setTimeout(() => { say('тест ' + maxSec + ' с завершён'); finish(0); }, maxSec * 1000);
    }
    return;
  }
  if (/^Hangup$/i.test(ev) && ch === ourChannel) {
    say('канал закрыт, cause=' + (msg.Cause || '?'));
    finish(answered ? 0 : 1);
  }
}

sock.on('error', (e) => { say('AMI: ' + e.message); finish(1); });
setTimeout(() => { say('общий таймаут'); finish(1); }, (maxSec + 40) * 1000);
