#!/usr/bin/env node
'use strict';

/**
 * Контракт Мимира: read-back после записи и сводка контракта из кода.
 *
 * ── Что проверяем (16.12.2026) ──────────────────────────────────────────
 *   1. crm_call после write делает read-back: 200 без изменения → ok:false
 *      (иначе Мимир пишет РП «закрыл», а карточка пуста — беседы 1275/1276).
 *   2. finalize: после PUT читается та же карточка и проверяется
 *      review.analysis_finalized_at (уже изменилось → verified; нет → отказ).
 *   3. read_contract отдаёт структурный контракт (поля тела, роли, ошибки),
 *      НО не исходный код: ни `function`, ни `const ... =>`, ни `fastify.`.
 *   4. Манифест закрытия: finalize (а не is_final), readback прописан.
 *   5. crm_call передаёт params не-GET в тело (payload не undefined).
 *
 * Запуск: node tests/mimir-contract-gate.test.js
 */

const assert = require('assert');
const path = require('path');

process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';

const ROOT = path.join(__dirname, '..');
const harness = require(path.join(ROOT, 'src', 'services', 'mimir-crm-harness.js'));
const manifest = require(path.join(ROOT, 'src', 'services', 'mimir-crm-manifest.js'));
const contracts = require(path.join(ROOT, 'src', 'services', 'mimir-route-contracts.js'));

let pass = 0;
let fail = 0;
const bad = [];
async function check(name, fn) {
  try { await fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

function fakeServer(opts) {
  const o = opts || {};
  const seen = [];
  let gets = 0;
  return {
    seen,
    inject: async (req) => {
      seen.push(req);
      if (req.method === 'GET') {
        gets += 1;
        // getPayload — объект до записи, getAfterPayload — после (чтение №2).
        const payload = (gets > 1 && o.getAfterPayload)
          ? o.getAfterPayload
          : (o.getPayload || { review: { analysis_finalized_at: null } });
        return { statusCode: 200, body: JSON.stringify(payload) };
      }
      return { statusCode: o.writeStatus || 200, body: o.writeBody || '{}' };
    }
  };
}

(async () => {
  console.log('=== 1. READ-BACK ПОСЛЕ WRITE ===');

  await check('finalize: поле не изменилось → ok:false (ложное «закрыл» запрещено)', async () => {
    const srv = fakeServer({ getPayload: { review: { analysis_finalized_at: null } } });
    const r = await harness.call({
      server: srv, token: 't', id: 'pm-duty.rp-review.finalize',
      params: { id: 2265, decision: 'reject', finalize: true, mode: 'analysis', reject_reason: 'нет объёмов' }
    });
    assert.strictEqual(r.ok, false, 'ok должен быть false при 200 без эффекта');
    assert.strictEqual(r.verified, false, 'verified должен быть false');
    assert.ok(/не подтвердила изменение/.test(r.text), 'нет предупреждения в тексте: ' + r.text.slice(0, 120));
  });

  await check('finalize: поле изменилось → ok:true и verified:true', async () => {
    const srv = fakeServer({
      getPayload: { review: { analysis_finalized_at: null } },
      getAfterPayload: { review: { analysis_finalized_at: '2026-12-16T10:00:00Z' } }
    });
    const r = await harness.call({
      server: srv, token: 't', id: 'pm-duty.rp-review.finalize',
      params: { id: 2265, decision: 'reject', finalize: true, mode: 'analysis' }
    });
    assert.strictEqual(r.ok, true, 'ok ' + r.ok + ' — ' + r.text.slice(0, 120));
    assert.strictEqual(r.verified, true, 'verified=' + r.verified);
    assert.ok(/\[проверка:/.test(r.text), 'нет блока проверки');
  });

  await check('GET-адрес read-back не делает', async () => {
    const srv = fakeServer({});
    await harness.call({ server: srv, token: 't', id: 'pm-duty.rp-review.get', params: { id: 1 } });
    assert.strictEqual(srv.seen.length, 1, 'GET не должен добавлять read-back: ' + srv.seen.length);
  });

  await check('tasks.create: id из ответа → GET /api/tasks/:id (idFrom)', async () => {
    const srv = fakeServer({ writeBody: '{"task":{"id":555}}' });
    const r = await harness.call({
      server: srv, token: 't', id: 'tasks.create',
      params: { title: 'Позвонить', assignee_id: 3469, deadline: '2026-12-20' }
    });
    assert.strictEqual(r.ok, true, 'ok=' + r.ok + ' ' + r.text.slice(0, 120));
    assert.strictEqual(r.verified, true, 'verified=' + r.verified);
    const get = srv.seen.filter((x) => x.method === 'GET').map((x) => x.url);
    assert.ok(get.includes('/api/tasks/555'), 'нет GET /api/tasks/555: ' + get.join(','));
  });

  await check('tasks.create: без id в ответе → verified:false', async () => {
    const srv = fakeServer({ writeBody: '{}' });
    const r = await harness.call({
      server: srv, token: 't', id: 'tasks.create',
      params: { title: 'x', assignee_id: 1 }
    });
    assert.strictEqual(r.verified, false, 'verified=' + r.verified);
  });

  console.log('\n=== 1б. READ-BACK СТРОГИЙ ДЛЯ КАТАЛОГА ===');

  await check('каталог: POST 200 без изменения состояния → ok:false', async () => {
    // Адрес каталога (не из ядра), у которого есть GET того же пути.
    const srv = fakeServer({ getPayload: { items: [] }, getAfterPayload: { items: [] } });
    const r = await harness.call({
      server: srv, token: 't', path: '/api/acts', method: 'POST', body: { title: 'x' }
    });
    assert.strictEqual(r.ok, false, 'ok должен быть false при 200 без эффекта: ' + r.text.slice(0, 140));
    assert.strictEqual(r.verified, false, 'verified=' + r.verified);
    assert.ok(/не подтвердила изменение/.test(r.text), 'нет предупреждения');
  });

  await check('каталог: POST 200 с изменением состояния → ok:true', async () => {
    const srv = fakeServer({ getPayload: { items: [] }, getAfterPayload: { items: [{ id: 1 }] } });
    const r = await harness.call({
      server: srv, token: 't', path: '/api/acts', method: 'POST', body: { title: 'x' }
    });
    assert.strictEqual(r.ok, true, 'ok=' + r.ok + ' ' + r.text.slice(0, 140));
    assert.strictEqual(r.verified, true, 'verified=' + r.verified);
  });

  console.log('\n=== 2. ТЕЛО ЗАПРОСА ===');

  await check('params не-GET уходят в payload', async () => {
    const srv = fakeServer({});
    await harness.call({
      server: srv, token: 't', id: 'pm-duty.rp-review.finalize',
      params: { id: 2265, decision: 'reject', finalize: true, mode: 'analysis', reject_reason: 'x' }
    });
    const put = srv.seen.filter((x) => x.method === 'PUT')[0];
    assert.ok(put && put.payload, 'нет payload');
    assert.strictEqual(put.payload.finalize, true);
    assert.strictEqual(put.payload.decision, 'reject');
    assert.ok(!('id' in put.payload), 'id не должен попадать в тело');
  });

  await check('GET: params — в query, не в тело', async () => {
    const srv = fakeServer({});
    await harness.call({ server: srv, token: 't', id: 'estimates.by-tender', params: { tender_id: 42 } });
    assert.ok(/tender_id=42/.test(srv.seen[0].url), 'url: ' + srv.seen[0].url);
    assert.ok(!srv.seen[0].payload, 'у GET не должно быть тела');
  });

  console.log('\n=== 3. READ_CONTRACT: СТРУКТУРА, БЕЗ КОДА ===');

  await check('read_contract отдаёт поля finalize и коды ошибок', () => {
    const txt = contracts.describe(manifest.getEntry('pm-duty.rp-review.finalize'));
    assert.ok(/Поля тела, которые читает роут/.test(txt), 'нет списка полей');
    assert.ok(/finalize/.test(txt), 'нет поля finalize');
    assert.ok(/REVIEW_CONFLICT/.test(txt), 'нет кода конфликта');
    assert.ok(/PM_ROLES/.test(txt), 'нет ролей');
  });

  await check('read_contract НЕ выдаёт исходный код', () => {
    for (const id of ['pm-duty.rp-review.finalize', 'tasks.create', 'pm-duty.rp-review.get']) {
      const txt = contracts.describe(manifest.getEntry(id));
      assert.ok(!/\bfunction\b/.test(txt), id + ': в сводке есть function (код?)');
      assert.ok(!/=>/.test(txt), id + ': в сводке есть стрелочная функция (код?)');
      assert.ok(!/fastify\.(get|post|put|patch|delete|route)\(/.test(txt), id + ': в сводке объявление роута');
      assert.ok(!/db\.query\(/.test(txt), id + ': в сводке SQL-код');
      assert.ok(!/require\(/.test(txt), id + ': в сводке require');
    }
  });

  console.log('\n=== 4. МАНИФЕСТ ЗАКРЫТИЯ ===');

  await check('гейт ловит фиктивное поле, слово которого есть в комментарии роута', () => {
    // Негативный контроль (вердикт L3): `analysis_snapshot` встречается в
    // тексте блока роута (в комментарии), но тело его НЕ читает. Строгий
    // гейт сверяет только разобранные поля, поэтому такое поле — FAIL.
    const contracts = require(path.join(ROOT, 'src', 'services', 'mimir-route-contracts.js'));
    const desc = contracts.describe(manifest.getEntry('pm-duty.rp-review.finalize'));
    const readerLine = desc.split('\n').find((l) => /Поля тела, которые читает роут/.test(l));
    assert.ok(readerLine, 'нет списка полей в сводке');
    assert.ok(!/^    - analysis_snapshot/m.test(desc), 'фиктивное поле попало в разобранные');
    // А настоящее поле finalize — есть.
    assert.ok(/^    - finalize/m.test(desc), 'finalize не распознан роутом');
  });

  await check('finalize описан контрактом роута', () => {
    const e = manifest.getEntry('pm-duty.rp-review.finalize');
    assert.ok(e, 'нет finalize');
    assert.ok(e.params && Object.prototype.hasOwnProperty.call(e.params, 'finalize'), 'нет поля finalize');
    assert.ok(!Object.prototype.hasOwnProperty.call(e.params, 'is_final'), 'осталось устаревшее is_final');
    assert.ok(e.readback && e.readback.changedField === 'review.analysis_finalized_at', 'нет readback-поля');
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
