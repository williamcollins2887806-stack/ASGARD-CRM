'use strict';
const { randomUUID } = require('node:crypto');

const maxAttempts = Number(process.env.VOICE_REALTIME_MAX_ATTEMPTS || 3);
function normalizeE164(raw) {
  if (typeof raw !== 'string' || !/^\+?[\d ()-]+$/.test(raw)) return null;
  let d = raw.replace(/\D/g, '');
  if (/^8\d{10}$/.test(d)) d = '7' + d.slice(1);
  if (d.length === 10) d = '7' + d;
  return /^7\d{10}$/.test(d) ? '+' + d : null;
}
function inQuietHours(d = new Date()) {
  const m = new Date(d.getTime() + 3 * 3600000);
  const h = m.getUTCHours();
  return !(m.getUTCDay() >= 1 && m.getUTCDay() <= 5 && h >= Math.max(9, Number(process.env.VOICE_REALTIME_QUIET_START || 9)) && h < Math.min(20, Number(process.env.VOICE_REALTIME_QUIET_END || 20)));
}
// V578: общий короткий замок на выдачу и изменение очереди. Не держим при сетевом ожидании.
async function atomic(db, work) {
  const c = await db.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(578,580)');
    const result = await work(c);
    await c.query('COMMIT');
    return result;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const fail = code => ({ok:false, scheduled:false, code});
async function registerContact(db, callId, kind, body) {
  return atomic(db, async c => {
    const {rows:[call]} = await c.query('SELECT * FROM voice_realtime_calls WHERE call_id=$1 FOR UPDATE',[callId]);
    const phone = normalizeE164(call?.phone_e164);
    if (!phone || (body.phone_e164 && normalizeE164(body.phone_e164) !== phone)) return fail('call_mismatch');
    if (kind === 'dnc') {
      await c.query(`INSERT INTO voice_realtime_dnc(phone_e164,source,reason) VALUES($1,'voice-realtime','Запрет абонента') ON CONFLICT DO NOTHING`,[phone]);
      await c.query(`UPDATE voice_realtime_callbacks SET status='cancelled' WHERE phone_e164=$1 AND status IN ('pending','claimed')`,[phone]);
      await c.query(`UPDATE voice_realtime_targets SET status='dnc',next_attempt_at=NULL,updated_at=now() WHERE phone_e164=$1 AND status IN ('pending','retry','claimed','calling','callback')`,[phone]);
      return {ok:true,dnc:true,call_id:callId};
    }
    if (call.dry_run || call.scenario_id === 'ov-invoices' || !call.target_id || call.ended_at || call.status !== 'in_progress' || body.confirmed !== true) return fail('confirmation_required');
    const {rows:[target]} = await c.query(`SELECT t.* FROM voice_realtime_targets t JOIN voice_realtime_campaigns g ON g.id=t.campaign_id
      WHERE t.id=$1 AND t.call_id=$2 AND t.phone_e164=$3 AND g.status='active' AND t.status IN ('claimed','calling','callback')
      AND NOT EXISTS(SELECT FROM voice_realtime_dnc WHERE phone_e164=$3) FOR UPDATE OF t`,[call.target_id,callId,phone]);
    if (!target) return fail('target_unavailable');
    const cancel = body.cancel === true;
    const at = new Date(body.at);
    if (!cancel && (!(target.attempts < maxAttempts) || typeof body.at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(body.at) || !(at > new Date()) || inQuietHours(at))) return fail('invalid_time_or_limit');
    // После отмены запоздалый повтор старой команды не должен создать новую запись.
    const key = `callback:${callId}:${cancel?'cancel':at.toISOString()}:${body.replace_id || 'new'}`;
    const {rows:[old]} = await c.query('SELECT result FROM voice_realtime_actions WHERE idempotency_key=$1',[key]);
    if (old) {
      const {rows:[current]} = await c.query('SELECT status FROM voice_realtime_callbacks WHERE id=$1',[old.result.id]);
      if (current?.status !== (cancel?'cancelled':'pending')) return fail('stale_callback');
      return {...old.result,idempotent_replay:true};
    }
    const remember = async result => {
      await c.query(`INSERT INTO voice_realtime_actions(idempotency_key,call_id,action,result) VALUES($1,$2,$3,$4)`,[key,callId,cancel?'cancel_callback':'schedule_callback',result]);
      return result;
    };
    const {rows:[prev]} = await c.query(`SELECT * FROM voice_realtime_callbacks WHERE target_id=$1 AND status='pending' FOR UPDATE`,[target.id]);
    if (prev && !cancel && +prev.at === +at) return {ok:true,scheduled:true,id:prev.id,at,idempotent_replay:true};
    if (prev && String(body.replace_id) !== prev.id) return fail('callback_conflict');
    if (!prev && (cancel || body.replace_id)) return fail('callback_missing');
    if (prev) await c.query(`UPDATE voice_realtime_callbacks SET status='cancelled' WHERE id=$1`,[prev.id]);
    await c.query(`UPDATE voice_realtime_targets SET status=$2,next_attempt_at=$3,updated_at=now() WHERE id=$1`,[target.id,cancel?'calling':'callback',cancel?null:at]);
    if (cancel) return remember({ok:true,scheduled:false,cancelled:true,id:prev.id});
    const {rows:[row]} = await c.query(`INSERT INTO voice_realtime_callbacks(target_id,phone_e164,at,reason) VALUES($1,$2,$3,$4) RETURNING id`,[target.id,phone,at,String(body.reason || '').slice(0,300)]);
    return remember({ok:true,scheduled:true,id:row.id,at});
  });
}
async function claimNext(db, campaignId, preview=false, offset=0, now=new Date()) {
  if (!preview && inQuietHours(now)) return null;
  const pick = async c => {
    const {rows:[t]} = await c.query(`SELECT t.* FROM voice_realtime_targets t JOIN voice_realtime_campaigns g ON g.id=t.campaign_id
      WHERE g.id=$1 AND g.status='active' AND g.type<>'ov-invoices' AND t.status IN ('pending','retry','callback') AND t.attempts<$2
      AND t.phone_e164 ~ '^[+]7[0-9]{10}$' AND (t.next_attempt_at IS NULL OR t.next_attempt_at <= $3)
      AND NOT EXISTS(SELECT FROM voice_realtime_dnc d WHERE d.phone_e164=t.phone_e164)
      AND NOT EXISTS(SELECT FROM voice_realtime_targets x WHERE x.phone_e164=t.phone_e164 AND x.id<>t.id AND x.status IN ('claimed','calling','retry','callback'))
      AND NOT EXISTS(SELECT FROM voice_realtime_calls v WHERE v.phone_e164=t.phone_e164 AND v.status='in_progress')
      AND (t.status<>'callback' OR EXISTS(SELECT FROM voice_realtime_callbacks b WHERE b.target_id=t.id AND b.status='pending' AND b.at=t.next_attempt_at))
      AND NOT EXISTS(SELECT FROM voice_realtime_callbacks b WHERE b.phone_e164=t.phone_e164 AND b.status='pending' AND b.target_id IS DISTINCT FROM t.id)
      ORDER BY (t.status='callback') DESC,t.id LIMIT 1 OFFSET $4 ${preview?'':'FOR UPDATE OF t,g SKIP LOCKED'}`,[campaignId,maxAttempts,now,offset]);
    if (!t || preview) return t || null;
    if (t.status === 'callback') await c.query(`UPDATE voice_realtime_callbacks SET status='claimed' WHERE target_id=$1 AND status='pending'`,[t.id]);
    return (await c.query(`UPDATE voice_realtime_targets SET status='claimed',attempts=attempts+1,call_id=$2,next_attempt_at=NULL,updated_at=now() WHERE id=$1 RETURNING *`,[t.id,randomUUID()])).rows[0];
  };
  return preview ? pick(db) : atomic(db,pick);
}
async function finishTarget(db,id,callId,disposition) {
  const retry = ['busy','no_answer'].includes(disposition);
  const {rows:[row]} = await db.query(`UPDATE voice_realtime_targets SET
    status=CASE WHEN $3 AND attempts<$4 THEN 'retry' WHEN $5='completed' THEN 'completed' ELSE 'failed' END,
    next_attempt_at=CASE WHEN $3 AND attempts<$4 THEN now()+attempts*$6::int*interval '1 minute' END,
    outcome=jsonb_build_object('disposition',$5::text),updated_at=now()
    WHERE id=$1 AND call_id=$2 AND status IN ('claimed','calling') RETURNING status`,[id,callId,retry,maxAttempts,disposition,disposition==='busy'?30:60]);
  return row ? {ok:true,status:row.status} : fail('stale_attempt');
}
module.exports={normalizeE164,inQuietHours,claimNext,registerContact,finishTarget,atomic};
