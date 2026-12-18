#!/usr/bin/env node
'use strict';

/**
 * close_analysis — юнит-тесты (16.12.2026, закрывает FAIL вердикта L3).
 *
 * ── Что проверяем ───────────────────────────────────────────────────────
 * Инструмент закрытия анализа (write): GET карточку → мёрж report_json →
 * PUT с finalize:true → ПЕРЕЧИТАТЬ карточку и вернуть ФАКТ.
 * Сценарии:
 *   1. Успех (reject): PUT с finalize, merged report_json; в ответе
 *      ok=true, analysis_finalized_at, decision='reject', reject_reason.
 *   2. 400 CHECKLIST_REQUIRED → ok:false + список пунктов; анализ НЕ закрыт.
 *   3. 409 REVIEW_CONFLICT → ok:false, «карточку обновили, не закрываю».
 *   4. Уже закрыт → ok:true, already_closed:true, PUT не вызывается.
 *   5. 403 → ok:false, отказ прав.
 *   6. PUT 200, но analysis_finalized_at пуст → ok:false (не «закрыто»).
 *   7. Валидация аргументов: без decision / reject без причины → ошибка.
 *
 * Запуск: node tests/mimir-close-analysis.test.js
 */
const assert = require('assert');
const path = require('path');

process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
const ROOT = path.join(__dirname, '..');
const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools.js'));
const api = require(path.join(ROOT, 'src', 'services', 'mimir-crm-manifest.js'));

const close = (tools.__close_analysis || tools.HANDLERS.close_analysis).bind(tools.HANDLERS);
const USER = { id: 3474, role: 'PM' };

let pass = 0;
let fail = 0;
const bad = [];
async function check(name, fn) {
  try { await fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

/** Фейковый Fastify: GET — карточка, PUT — заданный ответ, GET после — состояние. */
function fakeServer(opts) {
  const o = opts || {};
  const calls = [];
  let gets = 0;
  const srv = {
    calls,
    inject: async (req) => {
      calls.push(req);
      if (req.method === 'GET') {
        gets += 1;
        const state = (gets === 1)
          ? (o.before || { review: { id: 1, tender_id: 2265, decision: 'pending', analysis_finalized_at: null, report_json: { mode: 'analysis', scope: 'промывка' }, updated_at: '2026-12-16T10:00:00Z' } })
          : (o.after || { review: { id: 1, tender_id: 2265, decision: 'reject', analysis_finalized_at: '2026-12-16T10:01:00Z', updated_at: '2026-12-16T10:01:00Z' } });
        return { statusCode: 200, body: JSON.stringify(state) };
      }
      return { statusCode: o.putStatus || 200, body: JSON.stringify(o.putBody || { review: { id: 1 } }) };
    }
  };
  return srv;
}

(async () => {
  console.log('=== 1. УСПЕХ (reject) ===');

  await check('reject закрывает анализ и возвращает факт', async () => {
    const srv = fakeServer({
      after: {
        review: { id: 1, decision: 'reject', analysis_finalized_at: '2026-12-16T10:01:00Z', is_final: true },
        analysis_snapshot: { reject_preset: 'other', reject_reason: 'нет объёмов' }
      }
    });
    const raw = await close(dbNone(), USER, {
      __fastify: srv, __token: 't',
      tender_id: 2265, decision: 'reject', reject_preset: 'other', reject_reason: 'нет объёмов'
    });
    const j = JSON.parse(raw);
    assert.strictEqual(j.ok, true, 'ok: ' + raw.slice(0, 200));
    assert.ok(j.analysis_finalized_at, 'нет analysis_finalized_at');
    assert.strictEqual(j.decision, 'reject');
    assert.strictEqual(j.reject_reason, 'нет объёмов');
    const put = srv.calls.find((c) => c.method === 'PUT');
    assert.ok(put, 'PUT не вызван');
    assert.strictEqual(put.payload.finalize, true, 'в теле нет finalize=true: ' + JSON.stringify(put.payload));
    assert.strictEqual(put.payload.mode, 'analysis');
    assert.strictEqual(put.payload.decision, 'reject');
    assert.strictEqual(put.payload.reject_reason, 'нет объёмов');
    // report_json мёрж: сохранился прежний scope
    assert.strictEqual(put.payload.report_json.scope, 'промывка', 'report_json затерт: ' + JSON.stringify(put.payload.report_json));
    assert.strictEqual(put.payload.report_json.reject_reason, 'нет объёмов');
  });

  await check('PUT 200, но analysis_finalized_at пуст → ok:false (не «закрыто»)', async () => {
    const srv = fakeServer({
      after: { review: { id: 1, decision: 'reject', analysis_finalized_at: null, is_final: false } }
    });
    const j = JSON.parse(await close(dbNone(), USER, {
      __fastify: srv, __token: 't', tender_id: 2265, decision: 'reject', reject_reason: 'x'
    }));
    assert.strictEqual(j.ok, false, 'ok должен быть false');
    assert.ok(/analysis_finalized_at НЕ проставлен/.test(j.message || ''), 'нет объяснения: ' + j.message);
  });

  console.log('\n=== 2. 400 CHECKLIST_REQUIRED ===');

  await check('без чек-листа → ok:false и список пунктов', async () => {
    const srv = fakeServer({
      putStatus: 400,
      putBody: {
        error: 'Заполните чек-лист анализа перед закрытием',
        code: 'CHECKLIST_REQUIRED',
        missing: [{ id: 'q1', text: 'Есть постоянные подрядчики?' }]
      }
    });
    const j = JSON.parse(await close(dbNone(), USER, {
      __fastify: srv, __token: 't', tender_id: 2265, decision: 'reject', reject_preset: 'other'
    }));
    assert.strictEqual(j.ok, false);
    assert.strictEqual(j.code, 'CHECKLIST_REQUIRED');
    assert.ok(Array.isArray(j.missing) && j.missing.length === 1, 'нет missing');
    assert.ok(/q1/.test(j.message), 'в сообщении нет пункта q1: ' + j.message);
  });

  console.log('\n=== 3. 409 REVIEW_CONFLICT ===');

  await check('конфликт → ok:false, «перечитай карточку»', async () => {
    const srv = fakeServer({
      putStatus: 409,
      putBody: { error: 'Отчёт изменился у другого пользователя', code: 'REVIEW_CONFLICT' }
    });
    const j = JSON.parse(await close(dbNone(), USER, {
      __fastify: srv, __token: 't', tender_id: 2265, decision: 'reject', reject_preset: 'other'
    }));
    assert.strictEqual(j.ok, false);
    assert.strictEqual(j.code, 'REVIEW_CONFLICT');
    assert.ok(/обновили/.test(j.message), 'нет понятного сообщения: ' + j.message);
  });

  console.log('\n=== 4. УЖЕ ЗАКРЫТ ===');

  await check('закрытый анализ → already_closed, PUT не вызывается', async () => {
    const srv = fakeServer({
      before: {
        review: { id: 1, decision: 'reject', analysis_finalized_at: '2026-12-16T09:00:00Z', updated_at: '2026-12-16T09:00:00Z' }
      }
    });
    const j = JSON.parse(await close(dbNone(), USER, {
      __fastify: srv, __token: 't', tender_id: 2265, decision: 'reject', reject_reason: 'x'
    }));
    assert.strictEqual(j.ok, true);
    assert.strictEqual(j.already_closed, true);
    assert.strictEqual(srv.calls.filter((c) => c.method === 'PUT').length, 0, 'PUT вызван повторно');
  });

  console.log('\n=== 5. 403 ===');

  await check('нет прав → ok:false', async () => {
    const srv = fakeServer({
      putStatus: 403,
      putBody: { error: 'Вы не хозяин фазы', need_override: true }
    });
    const j = JSON.parse(await close(dbNone(), USER, {
      __fastify: srv, __token: 't', tender_id: 2265, decision: 'reject', reject_preset: 'other'
    }));
    assert.strictEqual(j.ok, false);
    assert.strictEqual(j.code, 'NO_ACCESS');
  });

  console.log('\n=== 6. ВАЛИДАЦИЯ АРГУМЕНТОВ ===');

  await check('без tender_id — ошибка', async () => {
    const r = String(await close(dbNone(), USER, { __fastify: {}, __token: 't', decision: 'reject' }));
    assert.ok(/tender_id/.test(r), r.slice(0, 120));
  });
  await check('неверный decision — ошибка', async () => {
    const r = String(await close(dbNone(), USER, { __fastify: {}, __token: 't', tender_id: 1, decision: 'maybe' }));
    assert.ok(/submit или reject/.test(r), r.slice(0, 120));
  });
  await check('reject без причины — ошибка', async () => {
    const r = String(await close(dbNone(), USER, { __fastify: {}, __token: 't', tender_id: 1, decision: 'reject' }));
    assert.ok(/причина/.test(r), r.slice(0, 120));
  });

  console.log('\n=== 7. РЕГИСТРАЦИЯ ===');

  await check('close_analysis в DEFINITIONS/WRITE/IMPLEMENTED/реестре', () => {
    assert.ok(tools.TOOL_NAMES.includes('close_analysis'));
    assert.ok(tools.WRITE_TOOLS.has('close_analysis'));
    assert.ok(tools.IMPLEMENTED_WRITE_TOOLS.has('close_analysis'));
    assert.ok(tools.isWriteCall('close_analysis', {}));
    const reg = require(path.join(ROOT, 'src', 'services', 'mimir-tools-registry.js'));
    assert.ok((reg.TOOLS || []).some((t) => t.name === 'close_analysis'), 'нет в реестре');
  });

  console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
  if (fail) {
    bad.forEach((b) => console.log(' - ' + b));
    process.exit(1);
  }
  console.log('OK');
})().catch((e) => {
  console.error('FATAL: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});

/** close_analysis читает server/token из args; db может быть пустым. */
function dbNone() { return {}; }
