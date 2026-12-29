'use strict';
/**
 * D-580 (WP5): ввод во время ответа — Steer + очередь.
 * Мок-БД (in-memory) + статическая проверка сервера и клиентов.
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.DB_PORT || '1';
process.env.DB_NAME = process.env.DB_NAME || 'unit_test';
process.env.DB_USER = process.env.DB_USER || 'unit_test';

const fs = require('fs');
const path = require('path');
let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log('  PASS  ' + n + (e ? ' — ' + e : '')); } else { fail++; console.log('  FAIL  ' + n + ' — ' + (e || '')); } };

/** Мини-БД для mimir_message_inbox. */
function makeDb() {
  const rows = [];
  let nextId = 1;
  return {
    rows,
    query: async (sql, params) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (/^INSERT INTO mimir_message_inbox/.test(s)) {
        const [conv, uid, run, mode, text, att, msgId] = params;
        const row = {
          id: nextId++, conversation_id: conv, user_id: uid, run_id: run,
          mode, status: 'pending', text, attachments: att, message_id: msgId,
          created_at: new Date().toISOString(), delivered_at: null,
        };
        rows.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (/^SELECT count\(\*\)::int AS n FROM mimir_message_inbox WHERE conversation_id = \$1 AND status = 'pending'/.test(s)) {
        return { rows: [{ n: rows.filter((r) => r.conversation_id === params[0] && r.status === 'pending').length }] };
      }
      if (/^SELECT id, user_id, run_id, mode, text, attachments, message_id, created_at FROM mimir_message_inbox WHERE conversation_id = \$1 AND status = 'pending' AND mode = \$2/.test(s)) {
        return { rows: rows.filter((r) => r.conversation_id === params[0] && r.status === 'pending' && r.mode === params[1]).sort((a, b) => a.id - b.id) };
      }
      if (/^UPDATE mimir_message_inbox SET status = 'delivered', delivered_at = NOW\(\) WHERE id = \$1 AND status = 'pending'/.test(s)) {
        const r = rows.find((x) => x.id === params[0] && x.status === 'pending');
        if (!r) return { rows: [], rowCount: 0 };
        r.status = 'delivered'; r.delivered_at = new Date().toISOString();
        return { rows: [r], rowCount: 1 };
      }
      if (/^UPDATE mimir_message_inbox SET status = 'delivered', delivered_at = NOW\(\) WHERE conversation_id = \$1 AND status = 'pending' RETURNING/.test(s)) {
        const hit = rows.filter((r) => r.conversation_id === params[0] && r.status === 'pending');
        hit.forEach((r) => { r.status = 'delivered'; r.delivered_at = new Date().toISOString(); });
        return { rows: hit, rowCount: hit.length };
      }
      if (/^UPDATE mimir_message_inbox SET status = 'cancelled'/.test(s)) {
        const hit = rows.filter((r) => r.status === 'pending');
        hit.forEach((r) => { r.status = 'cancelled'; });
        return { rows: hit, rowCount: hit.length };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

(async () => {
  const inbox = require('../src/services/mimir-inbox');

  console.log('=== 1. enqueue / pendingSteer / pendingQueue ===');
  {
    const db = makeDb();
    const a = await inbox.enqueue(db, { conversationId: 50, userId: 7, runId: 9, mode: 'steer', text: 'учти НДС' });
    const b = await inbox.enqueue(db, { conversationId: 50, userId: 7, runId: 9, mode: 'queue', text: 'потом посчитай маржу' });
    ok('enqueue steer → ok', a.ok && a.row.mode === 'steer' && a.row.status === 'pending');
    ok('enqueue queue → ok', b.ok && b.row.mode === 'queue');
    const st = await inbox.pendingSteer(db, 50);
    const qu = await inbox.pendingQueue(db, 50);
    ok('pendingSteer видит только steer', st.length === 1 && st[0].text === 'учти НДС');
    ok('pendingQueue видит только queue', qu.length === 1 && qu[0].text === 'потом посчитай маржу');
    ok('нет утечки в чужую беседу', (await inbox.pendingSteer(db, 51)).length === 0);
  }

  console.log('\n=== 2. markDelivered / cancel / drainPending ===');
  {
    const db = makeDb();
    const a = await inbox.enqueue(db, { conversationId: 50, userId: 7, mode: 'steer', text: 'a' });
    ok('markDelivered → true', (await inbox.markDelivered(db, a.row.id)) === true);
    ok('повторный markDelivered → false', (await inbox.markDelivered(db, a.row.id)) === false);
    const b = await inbox.enqueue(db, { conversationId: 50, userId: 7, mode: 'queue', text: 'b' });
    ok('cancel pending → true', (await inbox.cancel(db, b.row.id)) === true);
    ok('cancel уже доставленного → false', (await inbox.cancel(db, a.row.id)) === false);
    await inbox.enqueue(db, { conversationId: 50, userId: 7, mode: 'steer', text: 'c' });
    const drained = await inbox.drainPending(db, 50);
    ok('drainPending забирает pending', drained.length === 1 && drained[0].text === 'c');
    ok('pendingCount после drain = 0', (await inbox.pendingCount(db, 50)) === 0);
  }

  console.log('\n=== 3. Лимит 10 pending ===');
  {
    const db = makeDb();
    for (let i = 0; i < 10; i++) await inbox.enqueue(db, { conversationId: 50, userId: 7, mode: 'steer', text: 'm' + i });
    const over = await inbox.enqueue(db, { conversationId: 50, userId: 7, mode: 'steer', text: 'm10' });
    ok('11-е сообщение → INBOX_FULL', over.ok === false && over.code === 'INBOX_FULL');
  }

  console.log('\n=== 4. Нет таблицы (42P01) — не падаем ===');
  {
    const db = { query: async () => { const e = new Error('relation does not exist'); e.code = '42P01'; throw e; } };
    const r = await inbox.enqueue(db, { conversationId: 50, userId: 7, mode: 'steer', text: 'x' });
    ok('enqueue 42P01 → NO_TABLE', r.ok === false && r.code === 'NO_TABLE');
    ok('pendingSteer 42P01 → []', (await inbox.pendingSteer(db, 50)).length === 0);
    ok('drainPending 42P01 → []', (await inbox.drainPending(db, 50)).length === 0);
  }

  console.log('\n=== 5. Миграция V580 и сервер ===');
  {
    const mig = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'V580__mimir_message_inbox.sql'), 'utf8');
    ok('V580: CREATE TABLE IF NOT EXISTS mimir_message_inbox', /CREATE TABLE IF NOT EXISTS mimir_message_inbox/.test(mig));
    ok('V580: mode steer|queue, status pending|delivered|cancelled', /mode\s+TEXT NOT NULL DEFAULT 'steer' CHECK \(mode IN \('steer', 'queue'\)\)/.test(mig)
      && /status\s+TEXT NOT NULL DEFAULT 'pending' CHECK \(status IN \('pending', 'delivered', 'cancelled'\)\)/.test(mig));
    ok('V580: индексы pending', /idx_mimir_inbox_pending/.test(mig) && /idx_mimir_inbox_created/.test(mig));
  }
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_chat_api.js'), 'utf8');
    ok('сервер: 202 + inbox.enqueue при занятой беседе', /inbox\.enqueue\(db, \{/.test(src) && /reply\.code\(202\)\.send\(\{[\s\S]{0,200}queued: true/.test(src));
    ok('сервер: старый клиент без mode → 409 сохранён', /if \(inboxMode\) \{[\s\S]{0,800}reply\.code\(409\)/.test(src));
    ok('сервер: steer вклинивается на шаге (pendingSteer)', /inbox\.pendingSteer\(db, conversationId\)/.test(src) && /Сообщение РП во время работы/.test(src));
    ok('сервер: queue → done more:true + start turn', /more: true, queued_from/.test(src) && /send\(\{ type: 'start', turn: turnNo/.test(src));
    ok('сервер: drainPending на старте хода', /inbox\.drainPending\(db, conversationId\)/.test(src));
    ok('сервер: expireOld в sweeper', /inbox\.expireOld\(db\)/.test(src));
    ok('сервер: SSE inbox события', /type: 'inbox', id: s\.id/.test(src));
  }

  console.log('\n=== 6. Клиенты (desktop + mobile) ===');
  {
    const desk = fs.readFileSync(path.join(__dirname, '..', 'public/assets/js/mimir_chat_app.js'), 'utf8');
    ok('desktop: нет переключателя «В очередь» / «Вклинить»', !/data-mca-inbox-queue/.test(desk) && !/S\.inboxQueue/.test(desk));
    ok('desktop: doSend при S.sending шлёт mode=steer и ждёт 202', /if \(S\.sending\) \{[\s\S]{0,1200}mode: mode/.test(desk) && /var mode = 'steer'/.test(desk) && /rq\.status === 202/.test(desk));
    ok('desktop: handleEvent inbox / say / start turn>1 / done more', /obj\.type === 'inbox'/.test(desk) && /obj\.type === 'say'/.test(desk)
      && /obj\.turn && obj\.turn > 1/.test(desk) && /obj\.type === 'done' && obj\.more === true/.test(desk));
    ok('desktop: ввод не блокируется при S.sending (inboxReady)', /S\.inboxReady/.test(desk));
    const mob = fs.readFileSync(path.join(__dirname, '..', 'public/mobile-app/src/pages/Mimir.jsx'), 'utf8');
    ok('mobile: нет переключателя inboxQueue', !/inboxQueue/.test(mob) && !/'В очередь' : 'Вклинить'/.test(mob));
    ok('mobile: send при streaming шлёт mode=steer и ждёт 202', /if \(streaming\) \{[\s\S]{0,1400}mode/.test(mob) && /const mode = 'steer'/.test(mob) && /resp\.status === 202/.test(mob));
    ok('mobile: case inbox / say / start turn>1 / done more', /case 'inbox'/.test(mob) && /case 'say'/.test(mob)
      && /obj\.turn && obj\.turn > 1/.test(mob) && /obj\.more === true/.test(mob));
    ok('mobile: canSend не блокируется streaming', /const canSend = !uploading && !busyNote/.test(mob));
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
})();
