'use strict';
/**
 * Тестовый звонок Даше (GPT-Live 1.2) через AMI Originate в контекст `olav-dasha`.
 *
 * Запуск на проде из /var/www/asgard-crm:
 *   node tools/dasha-phone/originate.js [секунды=300]
 * Номер жёстко: 79160614809. Секрет AMI берётся из .env (не печатается).
 */
const fs = require('fs');
const net = require('net');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const env = {};
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
} catch (_) {}

const HOST = process.env.AMI_HOST || '127.0.0.1';
const PORT = Number(process.env.AMI_PORT || 5038);
const USER = process.env.AMI_USER || env.AMI_USERNAME || 'asgard';
const SECRET = process.env.AMI_SECRET || env.AMI_SECRET || '';
const TRUNK = process.env.PBX_TRUNK || env.PBX_TRUNK || 'mango-trunk';
const CONTEXT = process.env.DASHA_CONTEXT || 'olav-dasha';
const DIGITS = '79160614809';
const MAX_SEC = Number(process.argv[2] || process.env.DASHA_CALL_MAX_SEC || 0);

if (!SECRET) { console.error('нет AMI_SECRET'); process.exit(2); }

const sock = net.createConnection({ host: HOST, port: PORT });
let buf = '';
let channel = '';
let answered = false;
let done = false;
const say = (m) => console.log(new Date().toISOString().slice(11, 19), m);
const send = (o) => sock.write(Object.entries(o).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
const finish = (reason, code = 0) => {
  if (done) return;
  done = true;
  say('RESULT: ' + reason + ' answered=' + answered + ' channel=' + channel);
  try { if (channel) send({ Action: 'Hangup', Channel: channel }); } catch (_) {}
  setTimeout(() => { try { sock.end(); } catch (_) {} process.exit(code); }, 800);
};

sock.on('connect', () => { say('AMI подключён'); send({ Action: 'Login', Username: USER, Secret: SECRET, Events: 'on' }); });
sock.on('error', (e) => finish('error ' + e.message, 1));
sock.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let i;
  while ((i = buf.indexOf('\r\n\r\n')) !== -1) {
    const block = buf.slice(0, i); buf = buf.slice(i + 4);
    const msg = {};
    for (const line of block.split('\r\n')) { const p = line.indexOf(':'); if (p > 0) msg[line.slice(0, p).trim()] = line.slice(p + 1).trim(); }
    if (msg.Response === 'Success' && /Authentication accepted/i.test(msg.Message || '')) {
      say('авторизован, звоню на ' + DIGITS + ' → контекст ' + CONTEXT);
      send({
        Action: 'Originate', Channel: `PJSIP/${DIGITS}@${TRUNK}`, Context: CONTEXT,
        Exten: DIGITS, Priority: '1', CallerID: `Даша <${DIGITS}>`, Timeout: '45000', Async: 'true',
        ActionID: 'dasha-test',
      });
    }
    if (msg.Response === 'Error') { finish('AMI ERROR: ' + (msg.Message || ''), 1); return; }
    if (msg.Event === 'OriginateResponse' && msg.ActionID === 'dasha-test' && msg.Response !== 'Success') return finish('Originate: ' + (msg.Reason || 'unknown'), 1);
    if (msg.Event === 'Newchannel' && msg.Channel && msg.Channel.includes(TRUNK) && !channel) { channel = msg.Channel; say('канал: ' + channel); }
    if (msg.Event === 'Newstate' && channel && msg.Channel === channel && /Up|Answer/i.test(msg.ChannelStateDesc || '') && !answered) {
      answered = true;
      say('ОТВЕТИЛИ — говорите с Дашей.');
      if (MAX_SEC > 0) setTimeout(() => finish('тест ' + MAX_SEC + ' с завершён'), MAX_SEC * 1000);
    }
    if (msg.Event === 'Hangup' && channel && msg.Channel === channel) finish('Hangup cause=' + (msg.Cause || '?'));
  }
});
if (MAX_SEC > 0) setTimeout(() => finish('общий таймаут', 1), (MAX_SEC + 45) * 1000);
