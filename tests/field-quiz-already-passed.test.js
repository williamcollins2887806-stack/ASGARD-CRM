'use strict';
/**
 * Проверка GET/POST /api/field/academy/lessons/:id/quiz на кейсе «уже пройдено».
 * До фикса: GET → 400 «Испытание уже пройдено» → работник видел ошибку.
 * После:  GET → 200 { already_passed: true, score }, POST → 409 ALREADY_PASSED.
 */
const assert = require('assert');
const Fastify = require('fastify');

const db = {
  async query(sql, params) {
    const s = String(sql).replace(/\s+/g, ' ');
    if (/FROM academy_worker_progress/.test(s)) {
      return { rows: [{ read_completed_at: '2026-10-19T15:10:15Z', attempts: 2, blocked_until: null, passed: true, score: 100 }] };
    }
    if (/FROM academy_quiz_questions/.test(s)) return { rows: [] };
    return { rows: [] };
  }
};

function build() {
  const app = Fastify({ logger: false });
  app.decorate('db', db);
  app.decorate('authenticate', async (req) => { req.fieldEmployee = { id: 10030 }; });
  app.decorate('requireRoles', () => async () => {});
  app.decorate('fieldAuthenticate', async (req) => { req.fieldEmployee = { id: 10030 }; });
  app.addHook('onRequest', async (req) => { req.user = { id: 1, role: 'ADMIN' }; });
  app.register(require('../src/routes/field-academy'), { prefix: '/api/field/academy' });
  return app;
}

(async () => {
  const app = build();
  await app.ready();

  const get = await app.inject({ method: 'GET', url: '/api/field/academy/lessons/159/quiz' });
  assert.strictEqual(get.statusCode, 200, 'GET должен вернуть 200, получено ' + get.statusCode + ' ' + get.body);
  const b = get.json();
  assert.strictEqual(b.already_passed, true, 'нет флага already_passed');
  assert.strictEqual(b.score, 100, 'score должен прийти из прогресса');
  assert.deepStrictEqual(b.questions, [], 'вопросы не должны уходить для сданного урока');
  console.log('PASS 1/3  GET  → 200 already_passed=true, score=100, questions=[]');

  const post = await app.inject({ method: 'POST', url: '/api/field/academy/lessons/159/quiz', payload: { answers: [] } });
  assert.strictEqual(post.statusCode, 409, 'POST должен вернуть 409, получено ' + post.statusCode);
  assert.strictEqual(post.json().code, 'ALREADY_PASSED');
  console.log('PASS 2/3  POST → 409 ALREADY_PASSED (не 400 «ошибка»)');

  // Контроль: до фикса было именно 400 — убеждаемся, что такого ответа нет
  assert.notStrictEqual(get.statusCode, 400, 'GET не должен отдавать 400');
  assert.notStrictEqual(post.statusCode, 400, 'POST не должен отдавать 400');
  console.log('PASS 3/3  ни GET, ни POST не отдают 400 на штатном «уже сдано»');

  await app.close();
  console.log('\nVERIFIED: 3/3');
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
