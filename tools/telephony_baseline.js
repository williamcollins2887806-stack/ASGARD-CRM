#!/usr/bin/env node
'use strict';

/**
 * Снимок эталона телефонии ДО/ПОСЛЕ правок (только чтение).
 *
 * Usage:
 *   node tools/telephony_baseline.js --out tests/reports/TELEPHONY-BASELINE-before.json
 *   DATABASE_URL=postgresql://asgard:...@127.0.0.1:5432/asgard_crm_test node tools/telephony_baseline.js --out ...
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function sha256File(rel) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function op(id, overrides = {}) {
  const now = Date.parse('2026-11-24T09:00:00+03:00');
  return {
    user_id: id,
    can_accept: true,
    sort_order: id * 10,
    receive_mode: 'browser',
    on_line: true,
    mobile_phone: `791600000${String(id).padStart(2, '0')}`,
    sip_username: `u${id}`,
    miss_streak: 0,
    paused_until: null,
    webrtc_registered: true,
    last_seen_at: new Date(now).toISOString(),
    ...overrides,
  };
}

function matrixStates() {
  const fresh = '2026-11-24T08:58:00.000+03:00';
  const stale = '2026-11-24T08:00:00.000+03:00';
  const modes = ['browser', 'mobile', 'both'];
  const out = [];
  for (const mode of modes) {
    for (const onLine of [true, false]) {
      for (const hb of ['fresh', 'stale']) {
        out.push({
          key: `${mode}|on_line=${onLine}|hb=${hb}`,
          ops: [
            op(3474, {
              receive_mode: mode,
              on_line: onLine,
              webrtc_registered: mode !== 'mobile',
              last_seen_at: hb === 'fresh' ? fresh : stale,
              mobile_phone: '79160614809',
              sip_username: 'u3474',
            }),
            op(3460, {
              receive_mode: 'mobile',
              on_line: true,
              webrtc_registered: false,
              last_seen_at: fresh,
              mobile_phone: '79168888934',
              sip_username: 'u3460',
            }),
          ],
          dutyUserId: 3474,
        });
      }
    }
  }
  return out;
}

function runPlanMatrix() {
  const { buildRingPlan } = require(path.join(ROOT, 'src/pbx/dial-engine'));
  const { normalizePbxConfig, buildDialVars } = require(path.join(ROOT, 'src/pbx/call-lifecycle'));
  const now = new Date('2026-11-24T06:00:00.000Z'); // 09:00 MSK
  const cfg = normalizePbxConfig({
    routing_mode: 'duty_first',
    timezone: 'Europe/Moscow',
    work_hours: {
      mon: { start: '09:00', end: '23:00' },
      tue: { start: '09:00', end: '23:00' },
      wed: { start: '09:00', end: '23:00' },
      thu: { start: '09:00', end: '23:00' },
      fri: { start: '09:00', end: '23:00' },
      sat: null,
      sun: null,
    },
    duty_until: '23:59',
    browser_ring_sec: 25,
    mobile_ring_sec: 30,
    late_fallback_sec: 50,
    late_fallback: [],
  });
  return matrixStates().map((row) => {
    const plan = buildRingPlan(row.ops, row.dutyUserId, cfg, now);
    const dial = buildDialVars(plan.targets, cfg);
    return {
      key: row.key,
      withinHours: plan.withinHours,
      on_line_count: plan.on_line_count,
      targets: (plan.targets || []).map((t) => ({
        userId: t.userId,
        targetType: t.targetType,
        targetAddr: t.targetAddr,
        ringSec: t.ringSec,
      })),
      dialString: dial.dialString || '',
      ringTimeout: dial.ringTimeout,
      fallbackDial: dial.fallbackDial || '',
      cascade2: dial.cascade2 || '',
      cascade3: dial.cascade3 || '',
      cascade4: dial.cascade4 || '',
      cascade5: dial.cascade5 || '',
    };
  });
}

async function loadDbSlice(databaseUrl) {
  if (!databaseUrl) return null;
  let parsed;
  try {
    parsed = new URL(databaseUrl.replace(/^postgresql:\/\//, 'http://'));
  } catch (_) {
    return { error: 'bad DATABASE_URL' };
  }
  const host = (parsed.hostname || '').toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    return { error: `refusing non-loopback host: ${host}` };
  }
  const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const cfg = await pool.query(`SELECT value_json FROM settings WHERE key = 'pbx_config' LIMIT 1`);
    let pbx = cfg.rows[0]?.value_json || {};
    if (typeof pbx === 'string') {
      try { pbx = JSON.parse(pbx); } catch (_) { pbx = {}; }
    }
    const safeCfg = {
      routing_mode: pbx.routing_mode,
      dial_strategy: pbx.dial_strategy,
      duty_until: pbx.duty_until,
      failopen_mobile: pbx.failopen_mobile,
      duty_mobile_fallback: pbx.duty_mobile_fallback,
      browser_ring_sec: pbx.browser_ring_sec,
      mobile_ring_sec: pbx.mobile_ring_sec,
      late_fallback_sec: pbx.late_fallback_sec,
      late_fallback: pbx.late_fallback || pbx.backups || [],
      backups: pbx.backups || [],
      work_hours: pbx.work_hours,
    };
    const hist = await pool.query(
      `SELECT id, pbx_uid, direction, status, answer_via, parent_call_id,
              answered_by, user_id, from_number, client_number, duration
         FROM call_history
        WHERE id = ANY($1::int[])
        ORDER BY id`,
      [[3389, 3390, 3391, 3392, 3378]]
    );
    const duty = await pool.query(
      `SELECT pm_user_id, period_start, period_end
         FROM pm_duty_roster
        WHERE CURRENT_DATE BETWEEN period_start AND period_end
        ORDER BY created_at DESC LIMIT 1`
    );
    const ops = await pool.query(
      `SELECT user_id, on_line, receive_mode, webrtc_registered,
              right(regexp_replace(COALESCE(mobile_phone,''), '\\D', '', 'g'), 10) AS mobile_tail
         FROM pbx_operators
        WHERE user_id IN (3474, 3460)
        ORDER BY user_id`
    );
    return {
      pbx_config: safeCfg,
      historical_calls: hist.rows,
      duty: duty.rows[0] || null,
      operators: ops.rows,
    };
  } finally {
    await pool.end();
  }
}

async function main() {
  const out = arg('--out', path.join(ROOT, 'tests/reports/TELEPHONY-BASELINE-before.json'));
  const databaseUrl = process.env.DATABASE_URL || null;

  const payload = {
    captured_at: new Date().toISOString(),
    fixed_now: '2026-11-24T09:00:00+03:00',
    plan_matrix: runPlanMatrix(),
    files: {
      extensions_asgard_sha256: sha256File('ops/asterisk/extensions_asgard.conf'),
      gen_asterisk_globals_sha256: sha256File('tools/gen_asterisk_globals.js'),
    },
    db: await loadDbSlice(databaseUrl),
  };

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(payload, null, 2), 'utf8');
  console.log(`OK wrote ${out}`);
  console.log(`plan_matrix rows: ${payload.plan_matrix.length}`);
  if (payload.db && payload.db.error) console.warn('DB skipped:', payload.db.error);
  else if (payload.db) console.log('DB slice: historical=', (payload.db.historical_calls || []).length);
}

main().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});
