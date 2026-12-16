#!/usr/bin/env node
'use strict';

/**
 * Исправление `answered_by` по событиям вебхука Mango.
 *
 * ЗАЧЕМ (30.11.2026). Журнал показывал дежурного там, где трубку снял другой:
 *   30.11 12:33 — ответил Хосе (79168888934), записан Андросов;
 *   27.11 15:12 — ответил Баринов, записана Гущина;
 *   30.11 10:45 — ответил Андросов, записана Гущина.
 *
 * Причина: `answered_by` заполнялся первым обработанным summary плеча, а не
 * фактическим ответом. В `pbx_call_legs.meta` признака ответа не было, поэтому
 * восстановить постфактум из плеч невозможно.
 *
 * Источник истины — `telephony_events_log`: Mango присылает summary на КАЖДОЕ
 * плечо, и у ответившего `entry_result = 1` и `talk_time > 0`, у остальных
 * `entry_result = 0` / `disconnect_reason = 1120`.
 *
 * Скрипт:
 *   1) находит звонки за окно;
 *   2) берёт все summary-события этого звонка (совпадение по create_time);
 *   3) выбирает ответившее плечо с наибольшим talk_time;
 *   4) резолвит to.number → user_id;
 *   5) при расхождении обновляет answered_by и пишет meta плеча.
 *
 * Usage:
 *   DATABASE_URL=... node tools/backfill_answered_by_events.js --days 21
 *   DATABASE_URL=... node tools/backfill_answered_by_events.js --days 21 --apply
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

const digits10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);

async function resolveUserByPhone(db, number) {
  const d = digits10(number);
  if (d.length !== 10) return null;
  const q = async (sql) => (await db.query(sql, [d])).rows[0] || null;
  const byOp = await q(
    `SELECT user_id AS id FROM pbx_operators
      WHERE right(regexp_replace(COALESCE(mobile_phone, ''), '\\D', '', 'g'), 10) = $1
      LIMIT 1`);
  if (byOp?.id) return Number(byOp.id);
  const byStatus = await q(
    `SELECT user_id AS id FROM user_call_status
      WHERE right(regexp_replace(COALESCE(fallback_mobile, ''), '\\D', '', 'g'), 10) = $1
      LIMIT 1`);
  if (byStatus?.id) return Number(byStatus.id);
  const byUser = await q(
    `SELECT id FROM users
      WHERE is_active = true
        AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $1
      LIMIT 1`);
  return byUser?.id ? Number(byUser.id) : null;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const daysIdx = process.argv.indexOf('--days');
  const days = daysIdx !== -1 ? Math.max(1, parseInt(process.argv[daysIdx + 1], 10) || 21) : 21;
  const cs = process.env.DATABASE_URL;
  if (!cs) { console.error('нужен DATABASE_URL'); process.exit(2); }

  const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
  const pool = new Pool({ connectionString: cs });

  try {
    // Звонки с pbx_uid: uid = <unix>.<seq>, unix — время начала вызова.
    const { rows: calls } = await pool.query(
      `SELECT id, pbx_uid, answered_by, answer_via,
              to_char(started_at,'DD.MM HH24:MI') AS at,
              COALESCE(duration_seconds, duration, 0) AS sec,
              EXTRACT(EPOCH FROM started_at)::bigint AS epoch
         FROM call_history
        WHERE direction = 'inbound'
          AND status = 'answered'
          AND COALESCE(pbx_uid, '') <> ''
          AND started_at > NOW() - ($1 || ' days')::interval
        ORDER BY started_at DESC`,
      [String(days)]
    );

    console.log(`Звонков к проверке: ${calls.length} (за ${days} дн.)`);
    let changed = 0;
    let noEvidence = 0;
    let same = 0;

    for (const call of calls) {
      // Все summary этого звонка: create_time совпадает с unix-частью uid.
      const { rows: events } = await pool.query(
        `SELECT payload
           FROM telephony_events_log
          WHERE event_type = 'summary'
            AND payload->>'create_time' = $1
            AND payload#>>'{from,number}' = '92.242.61.184'
          ORDER BY id`,
        [String(call.epoch)]
      );

      // Ответившие плечи: entry_result=1 и talk_time>0.
      const candidates = [];
      for (const ev of events) {
        const p = typeof ev.payload === 'string' ? JSON.parse(ev.payload) : ev.payload;
        const entry = Number(p.entry_result);
        const createT = Number(p.create_time);
        const endT = Number(p.end_time);
        const talk = Number.isFinite(endT) && endT > createT && p.talk_time
          && Number(p.talk_time) > 1000000000
          ? endT - Number(p.talk_time)
          : Number(p.talk_time) || 0;
        if (entry !== 1 || talk <= 0) continue;
        const num = p.to && (p.to.number || p.to.extension);
        if (!num) continue;
        candidates.push({ number: num, talk });
      }

      if (!candidates.length) { noEvidence += 1; continue; }

      candidates.sort((a, b) => b.talk - a.talk);
      let chosen = null;
      for (const c of candidates) {
        const uid = await resolveUserByPhone(pool, c.number);
        if (uid) { chosen = { ...c, userId: uid }; break; }
      }
      if (!chosen) { noEvidence += 1; continue; }

      // Плечо синхронизируем ВСЕГДА, даже если answered_by уже верный:
      // первый прогон мог упасть между апдейтом строки и апдейтом плеча
      // (так и случилось 30.11.2026), и тогда признак ответа терялся навсегда.
      if (apply) {
        await pool.query(
          `UPDATE pbx_call_legs
              SET outcome = 'answered',
                  talk_ms = GREATEST(COALESCE(talk_ms, 0), $2::int * 1000),
                  meta = COALESCE(meta, '{}'::jsonb)
                         || jsonb_build_object('entry_result', 1,
                                               'talk_time', $2::int,
                                               'backfilled_from_webhook', true),
                  ended_at = COALESCE(ended_at, NOW())
            WHERE call_id = ANY($1::text[])
              AND role = 'ring'
              AND target_addr IS NOT NULL
              AND right(regexp_replace(target_addr, '\\D', '', 'g'), 10) = $3`,
          [
            [String(call.pbx_uid), 'pbx_' + call.pbx_uid],
            chosen.talk,
            digits10(chosen.number),
          ]
        );
      }

      if (Number(call.answered_by) === chosen.userId) { same += 1; continue; }

      const { rows: before } = await pool.query(
        'SELECT name FROM users WHERE id = $1', [call.answered_by || 0]);
      const { rows: after } = await pool.query(
        'SELECT name FROM users WHERE id = $1', [chosen.userId]);

      console.log(
        `  ${call.at}  ${call.pbx_uid}  ${call.sec}с  ` +
        `было: ${before[0]?.name || '—'} → станет: ${after[0]?.name || chosen.userId} ` +
        `(${chosen.number}, разговор ${chosen.talk}с)`
      );
      changed += 1;

      if (!apply) continue;

      await pool.query(
        `UPDATE call_history SET
           answered_by = $2,
           answer_via = COALESCE(answer_via, 'mobile'),
           updated_at = NOW()
         WHERE id = $1`,
        [call.id, chosen.userId]
      );
    }

    console.log('');
    console.log(`совпадает: ${same}, нет данных: ${noEvidence}, `
      + (apply ? `исправлено: ${changed}` : `к исправлению: ${changed}`));
    if (!apply && changed) console.log('Повторите с --apply.');
  } finally {
    await pool.end();
  }
}

main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
