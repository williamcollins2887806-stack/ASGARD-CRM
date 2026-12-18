'use strict';
/**
 * Тестовый звонок Олава на телефон: AMI Originate → Playback приветствия.
 *
 * Зачем через AMI, а не через dialplan: контекст `outbound` в
 * extensions.conf звонит через chan_sip (`SIP/mango-trunk/...`), а транк
 * мигрирован на PJSIP (`PJSIP/...@mango-trunk`). Правка зонтика на проде
 * ради теста не нужна — Originate ставит вызов напрямую в канал транка.
 *
 * Запуск (на проде, из /var/www/asgard-crm чтобы был ws/net):
 *   node /root/probe/olav-test-call.js 79160614809 asgard/olav-intro
 */
const net = require('net');

const HOST = process.env.AMI_HOST || '127.0.0.1';
const PORT = Number(process.env.AMI_PORT || 5038);
const USER = process.env.AMI_USER || 'asgard';
const SECRET = process.env.AMI_SECRET || '';
const TRUNK = process.env.PBX_TRUNK || 'mango-trunk';

const number = String(process.argv[2] || '').replace(/\D/g, '');
const sound = String(process.argv[3] || 'asgard/olav-intro');

if (!number) { console.error('нужен номер'); process.exit(2); }
if (!SECRET) { console.error('нет AMI_SECRET'); process.exit(2); }

// 8XXXXXXXXXX → 7XXXXXXXXXX (как в dialplan)
const dialNumber = number.length === 11 && number.startsWith('8')
  ? '7' + number.slice(1)
  : number;

const sock = net.createConnection({ host: HOST, port: PORT });
let buf = '';
let origId = null;
let answered = false;
let done = false;

const say = (m) => console.log(m);

function send(action) {
  const lines = Object.entries(action).map(([k, v]) => `${k}: ${v}`);
  lines.push('', '');
  sock.write(lines.join('\r\n'));
}

function finish(code) {
  if (done) return;
  done = true;
  setTimeout(() => { try { sock.end(); } catch (_) {} process.exit(code); }, 300);
}

sock.on('connect', () => {
  say('AMI подключён, логин…');
  send({ Action: 'Login', Username: USER, Secret: SECRET, Events: 'on' });
});

sock.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  // AMI: блоки разделены пустой строкой
  let idx;
  while ((idx = buf.indexOf('\r\n\r\n')) !== -1) {
    const block = buf.slice(0, idx);
    buf = buf.slice(idx + 4);
    handleBlock(block);
  }
});

function handleBlock(block) {
  const lines = block.split('\r\n');
  const msg = {};
  for (const line of lines) {
    const i = line.indexOf(':');
    if (i > 0) msg[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const resp = msg.Response;
  const ev = msg.Event;

  if (resp === 'Success' && msg.Message === 'Authentication accepted') {
    say('авторизован, звоню на ' + dialNumber);
    send({
      Action: 'Originate',
      Channel: `PJSIP/${dialNumber}@${TRUNK}`,
      Application: 'Playback',
      Data: sound,
      CallerID: `Олав <79160614809>`,
      Timeout: '45000',
      Async: 'true',
      ActionID: 'olav-test-call',
    });
    return;
  }
  if (resp === 'Error') {
    say('AMI ERROR: ' + (msg.Message || JSON.stringify(msg)));
    finish(1);
    return;
  }
  if (resp === 'Success' && msg.ActionID === 'olav-test-call') {
    origId = msg.ActionID;
    say('Originate принят');
    return;
  }
  if (!ev) return;

  // ВАЖНО: Asterisk не кладёт номер в имя канала — оно выглядит как
  // `PJSIP/mango-trunk-00000077`. Раньше фильтр искал номер телефона и не
  // находил ни одного события, поэтому успешный звонок отчитывался как
  // «таймаут» (три ложных FAIL 16.12.2026). Опознаём канал по транку.
  const ch = msg.Channel || '';
  const isOurChannel = ch.includes(TRUNK);

  if (/^Newchannel$/i.test(ev) && isOurChannel && !ourChannel) {
    ourChannel = ch;
    say('канал создан: ' + ch + ' state=' + msg.ChannelStateDesc);
  }
  if (/^Newstate$/i.test(ev) && isOurChannel && (!ourChannel || ch === ourChannel)) {
    say('состояние: ' + msg.ChannelStateDesc);
    if (/Up|Answer/i.test(msg.ChannelStateDesc || '')) {
      answered = true;
      say('АБОНЕНТ ОТВЕТИЛ — играет приветствие');
      setTimeout(() => {
        say('приветствие доиграно');
        finish(0);
      }, 40000);
    }
  }
  if (/^Hangup$/i.test(ev) && isOurChannel && (!ourChannel || ch === ourChannel)) {
    say('звонок завершён, cause=' + (msg.Cause || '?') + ' (' + (msg['Cause-txt'] || '') + ')');
    finish(answered ? 0 : 1);
  }
}

sock.on('error', (e) => { console.error('AMI socket:', e.message); finish(1); });
setTimeout(() => { say('таймаут 60 с'); finish(1); }, 60000);
