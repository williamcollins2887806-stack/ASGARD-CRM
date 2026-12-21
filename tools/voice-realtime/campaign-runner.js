'use strict';
/**
 * Запускатель кампаний голосового ИИ-агента:
 *   - AMI Originate в контекст [olav-test-rt]/[olav-test] через Mango trunk;
 *   - claim pending-цели (FOR UPDATE SKIP LOCKED), DNC-фильтр, quiet hours 09:00–20:00 МСК,
 *   - retry с backoff, нормализация телефона в E.164.
 * Запуск: node tools/voice-realtime/campaign-runner.js --campaign <id> [--limit N] [--dry-run]
 */

const net = require('net');
const { claimNext, normalizeE164, inQuietHours, finishTarget, atomic } = require('../../src/services/voice-queue');

const HOST = process.env.AMI_HOST || '127.0.0.1';
const PORT = Number(process.env.AMI_PORT || 5038);
const USER = process.env.AMI_USER || process.env.AMI_USERNAME || 'asgard';
const SECRET = process.env.AMI_SECRET || '';
const TRUNK = process.env.PBX_TRUNK || 'mango-trunk';
const CONTEXT = process.env.OLAV_CONTEXT || 'olav-test-rt';
const CANCEL_ID = process.env.VOICE_REALTIME_CALLER_ID || '79160614809';

function moscowHour(d = new Date()) {
  return (d.getUTCHours() + 3) % 24;
}

function dialDisposition(msg) {
  const status = String(msg.DialStatus || '').toUpperCase();
  const cause = String(msg.Cause || '');
  if (status === 'CANCEL' || cause === '21') return 'declined';
  if (status === 'NOANSWER' || cause === '19') return 'no_answer';
  if (status === 'BUSY' || cause === '17' || String(msg.Reason) === '5') return 'busy';
  return 'unconfirmed';
}

function amiOriginate(dialNumber, opts = {}) {
  return new Promise((resolve, reject) => {
    if (!SECRET) return reject(new Error('нет AMI_SECRET'));
    const sock = net.createConnection({ host: HOST, port: PORT });
    let buf = '';
    let done = false;
    let dispatching = false;
    const actionId = require('crypto').randomUUID();
    let timer;
    const finish = (err, res) => {
      if (done) return;
      clearTimeout(timer); done = true;
      try { sock.end(); } catch (_) {}
      if (err) reject(err); else resolve(res);
    };
    const send = (action) => {
      const lines = Object.entries(action).map(([k, v]) => `${k}: ${v}`);
      lines.push('', '');
      sock.write(lines.join('\r\n'));
    };
    sock.on('connect', () => send({ Action: 'Login', Username: USER, Secret: SECRET, Events: 'on' }));
    sock.on('error', (e) => finish(e));
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n\r\n')) !== -1) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 4);
        const msg = {};
        for (const line of block.split('\r\n')) {
          const p = line.indexOf(':');
          if (p > 0) msg[line.slice(0, p).trim()] = line.slice(p + 1).trim();
        }
        if (msg.Response === 'Success' && /Authentication accepted/i.test(msg.Message || '')) {
          if (dispatching || done) continue;
          dispatching = true;
          if (!opts.db || !opts.target || dialNumber !== opts.target.phone_e164) return finish(new Error('Нет подтверждённой цели'));
          dispatch(opts.db, opts.target, () => {
            if (done || sock.destroyed) throw new Error('AMI closed');
            send({
            Action: 'Originate',
            Channel: `PJSIP/${dialNumber}@${TRUNK}`,
            Context: opts.context || CONTEXT,
            Exten: dialNumber,
            Priority: '1',
            CallerID: `Никита <${opts.callerId || CANCEL_ID}>`,
            Timeout: '45000',
            Async: 'true',
            Variable: `VOICE_REALTIME_PHONE=${dialNumber},VOICE_REALTIME_CAMPAIGN_ID=${opts.target.campaign_id},VOICE_REALTIME_TARGET_ID=${opts.target.id},VOICE_REALTIME_CALL_ID=${opts.target.call_id}`,
            ActionID: actionId,
            });
          }).then(sent => { if (!sent) finish(new Error('Набор запрещён')); }, finish);
          return;
        }
        if (msg.Event === 'OriginateResponse' && msg.ActionID === actionId) {
          if (msg.Response === 'Success') return finish(null, { ok: true, channel: msg.Channel, actionId });
          const err = new Error('Originate: ' + (msg.Reason || 'unknown'));
          err.disposition = dialDisposition(msg);
          return finish(err);
        }
        if (msg.Response === 'Error' && (!msg.ActionID || msg.ActionID === actionId)) return finish(new Error('AMI rejected request'));
      }
    });
    timer = setTimeout(() => finish(new Error('AMI timeout')), 55000);
  });
}

// Последняя проверка после авторизации AMI. Только один отправитель может сменить claimed → calling.
async function dispatch(db, target, send, now = new Date()) {
  return atomic(db, async c => {
    if (inQuietHours(now)) return false;
    const r = await c.query(`UPDATE voice_realtime_targets t SET status='calling',updated_at=now()
      FROM voice_realtime_campaigns g WHERE t.id=$1 AND t.call_id=$2 AND t.status='claimed'
      AND g.id=t.campaign_id AND g.status='active' AND t.phone_e164=$3
      AND NOT EXISTS(SELECT FROM voice_realtime_dnc WHERE phone_e164=t.phone_e164) RETURNING t.id`,[target.id,target.call_id,target.phone_e164]);
    if (!r.rowCount) return false;
    await c.query(`UPDATE voice_realtime_callbacks SET status='dispatched' WHERE target_id=$1 AND status='claimed'`,[target.id]);
    send();
    return true;
  });
}

async function run() {
  const args = process.argv.slice(2);
  const campaignArg = args.includes('--campaign') ? args[args.indexOf('--campaign') + 1] : null;
  const dryRun = args.includes('--dry-run');
  const limitArg = args.includes('--limit') ? Number(args[args.indexOf('--limit') + 1] || 1) : 1;
  const campaignId = Number(campaignArg || process.env.VOICE_REALTIME_CAMPAIGN_ID || 0);
  if (!campaignId) { console.error('нужен --campaign <id>'); process.exit(2); }
  if (!dryRun && (process.env.VOICE_REALTIME_DRY_RUN !== '0' || process.env.VOICE_REALTIME_CAMPAIGNS_ENABLED !== '1')) throw new Error('Кампании не разрешены');
  if (!dryRun && inQuietHours()) { console.log('quiet hours (09:00–20:00 МСК, будни) — не звоним'); return; }

  const db = require('../../src/services/db');
  let dialed = 0;
  for (let i = 0; i < limitArg; i++) {
    const target = await claimNext(db, campaignId, dryRun, i);
    if (!target) { console.log('pending/retry целей нет'); break; }
    const phone = normalizeE164(target.phone_e164);
    if (dryRun) {
      console.log('[dry-run] target', target.id, 'campaign', campaignId, 'valid phone:', !!phone);
      continue;
    }
    if (!phone) {
      await db.query(`UPDATE voice_realtime_targets SET status='failed', outcome=$2::jsonb WHERE id=$1`,
        [target.id, JSON.stringify({ error: 'bad_phone' })]);
      continue;
    }
    try {
      await amiOriginate(phone, { db, target });
      console.log('originate: target', target.id);
      dialed++;
    } catch (e) {
      console.error('originate fail', phone, e.message);
      const disposition = e.disposition || 'unconfirmed';
      await finishTarget(db,target.id,target.call_id,disposition);
    }
  }
  console.log('dialed:', dialed);
  process.exit(0);
}

if (require.main === module) run().catch((e) => { console.error(e); process.exit(1); });

module.exports = { amiOriginate, normalizeE164, inQuietHours, moscowHour, dialDisposition, claimNext, dispatch };
