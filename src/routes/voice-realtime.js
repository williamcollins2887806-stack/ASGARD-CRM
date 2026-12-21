'use strict';
/**
 * Внутренний API голосового ИИ-агента (/api/voice-realtime).
 *   - auth fail-closed по X-Voice-Token (sha256 + timingSafeEqual), socket.remoteAddress loopback;
 *   - /invoices/queue, /invoices/decide закрыты: голосовой токен не подтверждает решение директора;
 *   - /calls, /targets/outcome, /callbacks, /leads, /campaigns, /targets/next;
 *   - /journal, /journal/:sid, /journal/:sid/recording, /journal/summary — журнал звонков ИИ (UI);
 *   - dry-run: бизнес-таблицы не меняются, пишется только voice_realtime_actions.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DIR_ROLES } = require('../lib/director-roles');
// Журнал звонков ИИ содержит суммы счетов, поставщиков и записи разговоров.
// Доступ — только ролям, которым доступны финансовые данные (счета, бухгалтерия).
const JOURNAL_ROLES = [...new Set([...DIR_ROLES, 'BUH', 'PROC', 'OFFICE_MANAGER', 'PM', 'HEAD_PM'])];
const journalGuard = (fastify) => fastify.requireRoles ? fastify.requireRoles(JOURNAL_ROLES) : fastify.authenticate;

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest(); }

function normalizeRemote(addr) {
  let a = String(addr || '');
  if (a.startsWith('::ffff:')) a = a.slice(7);
  return a;
}

function isLoopback(addr) {
  const a = normalizeRemote(addr);
  return a === '127.0.0.1' || a === '::1' || a === 'localhost';
}

function idempotencyKey(callId, action, ids) {
  const sorted = [...new Set((ids || []).map(Number).filter((n) => Number.isFinite(n)))].sort((a, b) => a - b);
  return crypto.createHash('sha256').update(`${callId}|${action}|${sorted.join(',')}`).digest('hex');
}

module.exports = async function voiceRealtimeRoutes(fastify) {
  const db = fastify.db;
  const ROOT = process.env.ASGARD_ROOT || path.resolve(__dirname, '..', '..');

  // ── auth ──────────────────────────────────────────────────────────────
  const token = String(process.env.VOICE_REALTIME_TOKEN || '').trim();
  const tokenOk = token.length >= 32;
  const tokenHash = tokenOk ? sha256(token) : null;

  fastify.addHook('onRequest', async (request, reply) => {
    // Журнал (/journal...) — браузерный UI: доступ по JWT (fastify.authenticate), не по X-Voice-Token.
    const urlPath = String(request.url || '').split('?')[0];
    if (/\/journal(\/|$)/.test(urlPath)) return;
    // Только внутренний API: браузерные Origin запрещены.
    if (request.headers.origin) return reply.code(403).send({ error: 'Forbidden', code: 'origin_forbidden' });
    if (!tokenOk) return reply.code(503).send({ error: 'Voice API not configured', code: 'token_not_configured' });
    const remote = request.socket && request.socket.remoteAddress;
    if (!isLoopback(remote)) return reply.code(403).send({ error: 'Forbidden', code: 'not_loopback' });
    const got = request.headers['x-voice-token'];
    if (!got || typeof got !== 'string') return reply.code(403).send({ error: 'Forbidden', code: 'token_required' });
    const h = sha256(got);
    if (h.length !== tokenHash.length || !crypto.timingSafeEqual(h, tokenHash)) {
      return reply.code(403).send({ error: 'Forbidden', code: 'token_invalid' });
    }
    if ((mode !== '0' || process.env.VOICE_REALTIME_CAMPAIGNS_ENABLED !== '1') && /\/(callbacks|leads|campaigns(?:\/.*)?|targets\/.*)\/?$/i.test(urlPath)) {
      return reply.code(403).send({ok:false,code:'campaigns_disabled'});
    }
  });

  // Отсутствующий/неизвестный режим не подтверждает пилот и не разрешает запись.
  const mode = process.env.VOICE_REALTIME_DRY_RUN;
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  const { normalizeE164, claimNext, registerContact, finishTarget } = require('../services/voice-queue');

  // V578 не хранит авторизованное решение директора. Не подставляем пользователя по логину.
  fastify.get('/invoices/queue', async (_, reply) => reply.code(403).send({ ok: false, code: 'crm_authorization_required' }));

  // ── invoices/decide ───────────────────────────────────────────────────
  fastify.post('/invoices/decide', async (request, reply) => {
    const body = request.body || {};
    const action = String(body.action || '').toLowerCase();
    if (action !== 'approve' && action !== 'reject') {
      return reply.code(400).send({ ok: false, code: 'bad_action', error: 'action: approve|reject' });
    }
    if (typeof body.call_id !== 'string' || !uuid.test(body.call_id)) {
      return reply.code(400).send({ ok: false, code: 'call_id_required', error: 'call_id обязателен (uuid)' });
    }
    const ids = Array.isArray(body.ids) ? body.ids : [];
    if (!ids.length || ids.length > 20 || new Set(ids).size !== ids.length || ids.some(id => !Number.isInteger(id) || id < 1 || id > 2147483647)) {
      return reply.code(400).send({ ok: false, code: 'ids_required', error: 'ids: массив 1..20 id счетов' });
    }
    if (action === 'approve' && body.payment_source !== 'obs' && body.payment_source !== 'regular') {
      return reply.code(400).send({ ok: false, code: 'payment_source_required', error: 'Укажите контур оплаты: obs или regular' });
    }
    if (action === 'reject' && (typeof body.reason !== 'string' || !body.reason.trim())) {
      return reply.code(400).send({ ok: false, code: 'comment_required', error: 'Укажите причину возврата' });
    }

    const code = 'crm_authorization_required';
    return reply.code(403).send({ ok: false, code, applied: false, crm_changed: false,
      results: ids.map(id => ({ id, action, ok: false, applied: false, code })) });
  });

  // ── calls ─────────────────────────────────────────────────────────────
  fastify.post('/calls', async (request, reply) => {
    const b = { ...request.body };
    if (typeof b.call_id !== 'string' || !uuid.test(b.call_id)) return reply.code(400).send({ ok:false, code:'call_id_required' });
    b.call_id = b.call_id.toLowerCase();
    b.dry_run = mode !== '0' || b.dry_run !== false || b.scenario_id === 'ov-invoices';
    if (b.phone_e164 != null && !(b.phone_e164 = normalizeE164(b.phone_e164))) return reply.code(400).send({ok:false,code:'bad_phone'});
    // Для кампаний источник адресата — захваченная попытка, не env процесса или модель.
    if (b.status === 'in_progress' && b.scenario_id !== 'ov-invoices' && !b.dry_run) {
      const { rows:[target] } = await db.query(`SELECT t.* FROM voice_realtime_targets t JOIN voice_realtime_campaigns g ON g.id=t.campaign_id
        WHERE t.call_id=$1 AND g.type=$2 AND g.status='active' AND t.status IN ('claimed','calling')
        AND NOT EXISTS(SELECT FROM voice_realtime_dnc WHERE phone_e164=t.phone_e164)`,[b.call_id,b.scenario_id]);
      if (!target || (b.phone_e164 && b.phone_e164 !== target.phone_e164)) return reply.code(409).send({ ok:false, code:'target_mismatch' });
      Object.assign(b,{phone_e164:target.phone_e164,target_id:target.id,campaign_id:target.campaign_id});
    } else { delete b.target_id; delete b.campaign_id; }
    if (b.status === 'in_progress' && b.phone_e164 && (await db.query('SELECT 1 FROM voice_realtime_dnc WHERE phone_e164=$1',[b.phone_e164])).rowCount) return reply.code(409).send({ok:false,code:'dnc'});
    const cols = ['call_id', 'campaign_id', 'target_id', 'scenario_id', 'phone_e164', 'direction', 'status',
      'started_at', 'ended_at', 'duration_ms', 'outcome', 'transcript', 'metrics', 'actions', 'quality_score',
      'dry_run', 'error', 'recording_path', 'recording_url', 'recording_size_bytes', 'asterisk_uniqueid', 'asterisk_channel'];
    const vals = cols.map((c) => {
      if (b[c] === undefined) return null;
      if (['outcome', 'transcript', 'metrics', 'actions'].includes(c)) return JSON.stringify(b[c]);
      return b[c];
    });
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(',');
    const updates = cols.filter(c => !['call_id','scenario_id','campaign_id','target_id','phone_e164','direction','dry_run','started_at','asterisk_uniqueid'].includes(c)).map(c => `${c}=COALESCE(EXCLUDED.${c}, voice_realtime_calls.${c})`).join(', ');
    try {
      const r = await db.query(
        `INSERT INTO voice_realtime_calls (${cols.join(',')}) VALUES (${placeholders})
         ON CONFLICT (call_id) DO UPDATE SET ${updates}
         WHERE EXCLUDED.status='completed' AND voice_realtime_calls.ended_at IS NULL
           AND (EXCLUDED.phone_e164 IS NULL OR voice_realtime_calls.phone_e164=EXCLUDED.phone_e164)
           AND (EXCLUDED.scenario_id IS NULL OR voice_realtime_calls.scenario_id=EXCLUDED.scenario_id)
         RETURNING id, call_id, target_id, phone_e164, dry_run`, vals);
      const row = r.rows[0];
      if (!row || row.call_id !== b.call_id) return reply.code(409).send({ok:false,code:'call_conflict'});
      if (row.target_id && b.status === 'completed') await finishTarget(db,row.target_id,row.call_id,'completed');
      return { ok:true, ...row, crm_dry_run:mode === '1' };
    } catch (e) {
      fastify.log.error('[voice-realtime] calls: ' + e.message);
      return reply.code(500).send({ error: e.message });
    }
  });

  // ── targets/outcome, callbacks, leads ─────────────────────────────────
  fastify.post('/targets/outcome', async (request, reply) => {
    const b = request.body || {};
    if (!uuid.test(b.call_id) || !b.target_id || !['busy','no_answer','declined','unconfirmed','completed'].includes(b.status)) return reply.code(400).send({ok:false,code:'bad_outcome'});
    const result = await finishTarget(db,b.target_id,b.call_id,b.status);
    return reply.code(result.ok ? 200 : 409).send(result);
  });

  for (const kind of ['dnc','callbacks']) fastify.post('/'+kind, async (request, reply) => {
    const b = request.body || {};
    if (!uuid.test(b.call_id)) return reply.code(400).send({ok:false,code:'call_id_required'});
    const result = await registerContact(db,b.call_id,kind,b);
    return reply.code(result.ok ? 200 : 409).send(result);
  });

  fastify.post('/leads', async (request, reply) => {
    const b = request.body || {};
    if (!b.phone_e164) return reply.code(400).send({ error: 'phone_e164 required' });
    try {
      const r = await db.query(
        `INSERT INTO voice_realtime_leads (campaign_id, phone_e164, payload, status)
         VALUES ($1,$2,$3::jsonb,$4) RETURNING id`,
        [b.campaign_id || null, b.phone_e164, JSON.stringify(b.payload || {}), b.status || 'new']);
      return { ok: true, id: r.rows[0].id };
    } catch (e) { return reply.code(500).send({ error: e.message }); }
  });

  // ── campaigns ─────────────────────────────────────────────────────────
  fastify.post('/campaigns', async (request, reply) => {
    const b = request.body || {};
    if (!b.type) return reply.code(400).send({ error: 'type required' });
    try {
      const r = await db.query(
        `INSERT INTO voice_realtime_campaigns (type, title, status, payload, created_by)
         VALUES ($1,$2,$3,$4::jsonb,$5) RETURNING id`,
        [b.type, b.title || null, b.status || 'draft', JSON.stringify(b.payload || {}), b.created_by || null]);
      return { ok: true, id: r.rows[0].id };
    } catch (e) { return reply.code(500).send({ error: e.message }); }
  });

  fastify.post('/campaigns/:id/targets/import', async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    const targets = Array.isArray(request.body && request.body.targets) ? request.body.targets : [];
    if (!id || !targets.length) return reply.code(400).send({ error: 'campaign id и targets обязательны' });
    let inserted = 0;
    for (const t of targets) {
      const phone = normalizeE164(t.phone_e164 || t.phone);
      if (!phone) continue;
      try {
        await db.query(
          `INSERT INTO voice_realtime_targets (campaign_id, phone_e164, payload)
           VALUES ($1,$2,$3::jsonb) ON CONFLICT (campaign_id, phone_e164) DO NOTHING`,
          [id, phone, JSON.stringify(t.payload || {})]);
        inserted++;
      } catch (_) {}
    }
    return { ok: true, inserted };
  });

  fastify.post('/targets/next', async (request, reply) => {
    try {
      if (!request.body?.campaign_id) return reply.code(400).send({ok:false,code:'campaign_required'});
      return {ok:true,target:await claimNext(db,request.body.campaign_id,request.body.dry_run === true)};
    } catch (e) { return reply.code(500).send({ error: e.message }); }
  });

  // ── journal (UI) ──────────────────────────────────────────────────────
  fastify.get('/journal/summary', { preHandler: [journalGuard(fastify)] }, async (request, reply) => {
    try {
      const r = await db.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE quality_score < 50)::int AS bugs,
                COUNT(*) FILTER (WHERE quality_score >= 50 AND quality_score < 80)::int AS warn,
                COUNT(*) FILTER (WHERE quality_score >= 80)::int AS good
           FROM voice_realtime_calls`);
      const byScenario = await db.query(
        `SELECT COALESCE(scenario_id,'—') AS scenario_id, COUNT(*)::int AS c FROM voice_realtime_calls GROUP BY 1 ORDER BY 2 DESC`);
      const byOutcome = await db.query(
        `SELECT COALESCE(outcome->>'decision','—') AS decision, COUNT(*)::int AS c FROM voice_realtime_calls GROUP BY 1 ORDER BY 2 DESC`);
      return Object.assign({}, r.rows[0] || {}, { by_scenario: byScenario.rows, by_outcome: byOutcome.rows });
    } catch (e) { return reply.code(500).send({ error: e.message }); }
  });

  fastify.get('/journal', { preHandler: [journalGuard(fastify)] }, async (request, reply) => {
    const q = request.query || {};
    const page = Math.max(1, parseInt(q.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(q.limit, 10) || 20));
    const offset = (page - 1) * limit;
    const where = [];
    const params = [];
    let i = 1;
    if (q.date_from) { where.push(`started_at >= $${i++}`); params.push(q.date_from); }
    if (q.date_to) { where.push(`started_at <= $${i++}`); params.push(q.date_to); }
    if (q.direction) { where.push(`direction = $${i++}`); params.push(q.direction); }
    if (q.scenario) { where.push(`scenario_id = $${i++}`); params.push(q.scenario); }
    if (q.outcome) { where.push(`(outcome->>'decision') = $${i++}`); params.push(q.outcome); }
    if (q.quality_max !== undefined && q.quality_max !== '') { where.push(`quality_score <= $${i++}`); params.push(Number(q.quality_max)); }
    if (q.dry_run !== undefined && q.dry_run !== '') { where.push(`dry_run = $${i++}`); params.push(q.dry_run === 'true' || q.dry_run === '1'); }
    if (q.search) {
      where.push(`(phone_e164 ILIKE $${i} OR scenario_id ILIKE $${i} OR COALESCE(outcome::text,'') ILIKE $${i})`);
      params.push(`%${q.search}%`); i++;
    }
    const sortMap = { started_at: 'started_at', duration_ms: 'duration_ms', quality_score: 'quality_score' };
    const sort = sortMap[q.sort] || 'started_at';
    const order = String(q.order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
    try {
      const rows = await db.query(
        `SELECT call_id, campaign_id, target_id, scenario_id, phone_e164, direction, status, started_at, ended_at,
                duration_ms, quality_score, dry_run, recording_path IS NOT NULL AS has_recording, outcome,
                (SELECT COUNT(*) FROM voice_realtime_calls x WHERE x.call_id = c.call_id) AS _x
           FROM voice_realtime_calls c ${whereSql}
          ORDER BY ${sort} ${order} NULLS LAST LIMIT $${i++} OFFSET $${i++}`,
        [...params, limit, offset]);
      const cnt = await db.query(`SELECT COUNT(*)::int AS c FROM voice_realtime_calls ${whereSql}`, params);
      return { items: rows.rows, total: cnt.rows[0].c, page, limit };
    } catch (e) { return reply.code(500).send({ error: e.message }); }
  });

  fastify.get('/journal/:sid', { preHandler: [journalGuard(fastify)] }, async (request, reply) => {
    const sid = String(request.params.sid || '');
    try {
      const r = await db.query(
        `SELECT * FROM voice_realtime_calls WHERE call_id::text=$1 OR call_id=$2 LIMIT 1`,
        [sid, /^[0-9a-f-]{36}$/i.test(sid) ? sid : '00000000-0000-0000-0000-000000000000']);
      if (!r.rows[0]) return reply.code(404).send({ error: 'не найдено' });
      const dir = path.join(ROOT, 'tmp', 'calls-rt', sid);
      let events = [];
      try {
        const ef = path.join(dir, 'events.jsonl');
        if (fs.existsSync(ef)) events = fs.readFileSync(ef, 'utf8').split(/\r?\n/).filter(Boolean).slice(-500).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
      } catch (_) {}
      let transcript = '';
      try { const tf = path.join(dir, 'transcript.txt'); if (fs.existsSync(tf)) transcript = fs.readFileSync(tf, 'utf8'); } catch (_) {}
      return Object.assign({}, r.rows[0], { events, transcript_text: transcript });
    } catch (e) { return reply.code(500).send({ error: e.message }); }
  });

  fastify.get('/journal/:sid/recording', { preHandler: [journalGuard(fastify)] }, async (request, reply) => {
    const sid = String(request.params.sid || '').replace(/[^a-z0-9._-]/gi, '');
    const candidates = [
      path.join(ROOT, 'uploads', 'private', 'voice-realtime', `${sid}.wav`),
      path.join(ROOT, 'tmp', 'calls-rt', sid, 'recording.wav'),
    ];
    const file = candidates.find((p) => fs.existsSync(p));
    if (!file) return reply.code(404).send({ error: 'запись не найдена' });
    const stat = fs.statSync(file);
    const range = request.headers.range;
    if (range) {
      const parts = String(range).replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10) || 0;
      const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
      if (start >= stat.size || end >= stat.size || start > end) return reply.code(416).send({ error: 'range' });
      reply.code(206)
        .header('Content-Range', `bytes ${start}-${end}/${stat.size}`)
        .header('Accept-Ranges', 'bytes')
        .header('Content-Type', 'audio/wav')
        .header('Content-Length', String(end - start + 1));
      return reply.send(fs.createReadStream(file, { start, end }));
    }
    reply.header('Content-Type', 'audio/wav').header('Accept-Ranges', 'bytes').header('Content-Length', String(stat.size));
    return reply.send(fs.createReadStream(file));
  });
};

module.exports.DIR_ROLES = DIR_ROLES;
module.exports.idempotencyKey = idempotencyKey;
module.exports.isLoopback = isLoopback;
