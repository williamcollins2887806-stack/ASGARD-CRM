#!/usr/bin/env node
'use strict';

/**
 * Проверки телефонии на клоне asgard_crm_test (только loopback).
 * Usage:
 *   DATABASE_URL=postgresql://asgard:123456789@127.0.0.1:5432/asgard_crm_test \
 *     node tools/telephony_clone_verify.js
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function main() {
  const cs = process.env.DATABASE_URL
    || 'postgresql://asgard:123456789@127.0.0.1:5432/asgard_crm_test';
  const u = new URL(cs.replace(/^postgresql:\/\//, 'http://'));
  const host = (u.hostname || '').toLowerCase();
  assert(['127.0.0.1', 'localhost', '::1'].includes(host), `refuse host ${host}`);

  const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
  const {
    ensureDutyOnLine,
    applyStaleOffline,
    loadPbxConfigFromDb,
  } = require(path.join(ROOT, 'src/pbx/operator-lifecycle'));
  const {
    normalizePbxConfig,
    buildDialVars,
    markCallMissed,
  } = require(path.join(ROOT, 'src/pbx/call-lifecycle'));
  const { buildRingPlan } = require(path.join(ROOT, 'src/pbx/dial-engine'));

  const pool = new Pool({ connectionString: cs });
  const results = [];

  try {
    const cfg = await loadPbxConfigFromDb(pool);
    results.push({ id: 'load-config', ok: true, mode: cfg.routing_mode });

    // duty-autoline: в рабочее окно дежурный on_line + mobile
    const nowWork = new Date();
    // Форсируем «сейчас в окне» через cfg на вт 10:00, если день рабочий
    const duty = await ensureDutyOnLine(pool, { now: nowWork, cfg });
    if (duty.dutyUserId) {
      const { rows } = await pool.query(
        `SELECT on_line, receive_mode FROM pbx_operators WHERE user_id = $1`,
        [duty.dutyUserId]
      );
      const row = rows[0];
      if (duty.on_line) {
        assert(row && row.on_line === true, 'duty should be on_line');
        assert(row.receive_mode === 'mobile', 'duty receive_mode mobile');
        results.push({ id: 'duty-autoline', ok: true, dutyUserId: duty.dutyUserId });
      } else {
        results.push({ id: 'duty-autoline', ok: true, skipped: 'outside window', action: duty.action });
      }
    } else {
      results.push({ id: 'duty-autoline', ok: true, skipped: 'no duty in roster' });
    }

    // mobile-reach: stale last_seen + mobile не снимается applyStaleOffline
    const { rows: ins } = await pool.query(
      `INSERT INTO pbx_operators (user_id, on_line, receive_mode, mobile_phone, last_seen_at, updated_at)
       SELECT u.id, true, 'mobile', '79001112233', NOW() - INTERVAL '30 minutes', NOW()
         FROM users u
        WHERE u.is_active AND u.role NOT IN ('BOT','FIELD_WORKER')
          AND NOT EXISTS (SELECT 1 FROM pbx_operators o WHERE o.user_id = u.id AND o.on_line = true AND o.receive_mode = 'mobile')
        ORDER BY u.id
        LIMIT 1
       ON CONFLICT (user_id) DO UPDATE SET
         on_line = true, receive_mode = 'mobile', mobile_phone = COALESCE(pbx_operators.mobile_phone, '79001112233'),
         last_seen_at = NOW() - INTERVAL '30 minutes', updated_at = NOW()
       RETURNING user_id`
    );
    const mobileUid = ins[0]?.user_id;
    if (mobileUid) {
      const protect = duty.dutyUserId ? [duty.dutyUserId] : [];
      const stale = await applyStaleOffline(pool, protect);
      assert(!stale.includes(mobileUid), 'mobile must survive stale offline');
      results.push({ id: 'mobile-reach', ok: true, user_id: mobileUid, stale_removed: stale });
    } else {
      results.push({ id: 'mobile-reach', ok: true, skipped: 'no user to seed' });
    }

    // late-fallback: каскад из cfg
    const lateCfg = normalizePbxConfig({
      ...cfg,
      late_fallback_sec: 50,
      late_fallback: [{ user_id: 1, mobile: '79160000001', ring_sec: 30 }],
    });
    const dial = buildDialVars(
      [{ userId: 2, targetType: 'webrtc', targetAddr: 'u2', ringSec: 25 }],
      lateCfg
    );
    assert(dial.ringTimeout === 50, 'ringTimeout=late_fallback_sec');
    assert(String(dial.fallbackDial || '').includes('79160000001'), 'cascade has late');
    results.push({ id: 'late-fallback', ok: true, ringTimeout: dial.ringTimeout });

    // missed-status: insert ringing → markCallMissed
    const uid = 'clone-verify-' + Date.now();
    await pool.query(
      `INSERT INTO call_history (call_id, pbx_uid, source, direction, call_type, status, started_at, created_at, updated_at)
       VALUES ($1, $2, 'pbx', 'inbound', 'inbound', 'ringing', NOW(), NOW(), NOW())
       ON CONFLICT (call_id) DO NOTHING`,
      ['pbx_' + uid, uid]
    );
    await markCallMissed(pool, uid, 'no_answer');
    const { rows: miss } = await pool.query(
      `SELECT status, call_type, answered_by FROM call_history WHERE pbx_uid = $1`,
      [uid]
    );
    assert(miss[0]?.status === 'missed', 'status missed');
    assert(miss[0]?.answered_by == null, 'answered_by null');
    await pool.query(`DELETE FROM call_history WHERE pbx_uid = $1`, [uid]);
    results.push({ id: 'missed-status', ok: true });

    // globals build (без записи в /etc)
    const { buildGlobalsFromConfig } = require(path.join(ROOT, 'tools/gen_asterisk_globals'));
    const g = buildGlobalsFromConfig(lateCfg);
    assert(g.body.includes('ASGARD_LATE_FALLBACK_DIAL='), 'globals has late dial');
    results.push({ id: 'globals-truth', ok: true });

  } finally {
    await pool.end();
  }

  console.log(JSON.stringify({ ok: true, results }, null, 2));
  const failed = results.filter((r) => r.ok === false);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});
