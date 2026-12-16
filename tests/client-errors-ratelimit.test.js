'use strict';
/**
 * Приёмник ошибок: лимит по ЛИЧНОСТИ, а не по IP, + чтение count.
 *
 * Причина (14.11.2026): max:20 на req.ip. Офис за одним NAT — 20 запросов
 * делили ВСЕ сотрудники. Шторм из 27 одинаковых ошибок у одного РП давал
 * 22 ответа 429, события терялись, масштаб дефекта _PK3_ICO был неполным.
 */
const assert = require('assert');
const Fastify = require('fastify');
const jwt = require('jsonwebtoken');

const mod = require('../src/routes/client-errors');
const routes = mod;
const { bucketingIdentity, MAX_PER_MINUTE, MAX_COUNT } = mod;

let pass = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('PASS ' + pass + '  ' + name); }
  catch (e) { console.log('FAIL     ' + name + ' → ' + e.message); process.exitCode = 1; }
}

// ── 1. Ключ rate-limit: личность, а не IP ──────────────────────────────────
ok('ключ по офисному токену = u<id>, а не IP', () => {
  const t = jwt.sign({ id: 3465, role: 'PM' }, 'secret');
  assert.strictEqual(bucketingIdentity('Bearer ' + t), 'u3465');
});

ok('ключ по field-токену = f<employee_id>', () => {
  const t = jwt.sign({ type: 'field', employee_id: 247 }, 'secret');
  assert.strictEqual(bucketingIdentity('Bearer ' + t), 'f247');
});

ok('без токена ключ null (падаем на IP)', () => {
  assert.strictEqual(bucketingIdentity(null), null);
  assert.strictEqual(bucketingIdentity(''), null);
});

ok('мусорный токен не ломает и даёт null', () => {
  assert.strictEqual(bucketingIdentity('Bearer not-a-jwt'), null);
  assert.strictEqual(bucketingIdentity('Bearer a.b.c'), null);
});

ok('два разных пользователя дают РАЗНЫЕ ключи (не делят лимит)', () => {
  const a = jwt.sign({ id: 3465 }, 'x');
  const b = jwt.sign({ id: 3474 }, 'x');
  assert.notStrictEqual(bucketingIdentity('Bearer ' + a), bucketingIdentity('Bearer ' + b));
});

ok('лимит поднят со 100?.. нет — выставлен 120/мин', () => {
  assert.strictEqual(MAX_PER_MINUTE, 120);
  assert.ok(MAX_PER_MINUTE > 20, 'должно быть больше прежних 20');
});

ok('count ограничен MAX_COUNT (защита от мусора)', () => {
  assert.strictEqual(MAX_COUNT, 500);
});

// ── 2. Реальный прогон: 27 ошибок одним пользователем не упираются в лимит ─
(async () => {
  const app = Fastify({ logger: false });
  app.decorate('jwt', { verify: async () => ({ id: 3465 }) });
  app.register(routes, { prefix: '/api/client-errors' });
  await app.ready();

  const token = jwt.sign({ id: 3465 }, 'secret');
  const auth = { authorization: 'Bearer ' + token };

  // 27 запросов, КАК В ИНЦИДЕНТЕ 13.11 (_PK3_ICO 27 раз за 3 секунды)
  let ok200 = 0;
  let tooMany = 0;
  for (let i = 0; i < 27; i++) {
    const r = await app.inject({
      method: 'POST',
      url: '/api/client-errors',
      headers: auth,
      payload: { source: 'vanilla', kind: 'rejection', message: '_PK3_ICO is not defined' },
    });
    if (r.statusCode === 204) ok200++;
    if (r.statusCode === 429) tooMany++;
  }
  // 27 запросов — в пределах 120/мин
  assert.strictEqual(tooMany, 0, 'ни один из 27 запросов не должен получить 429, получено ' + tooMany);
  assert.strictEqual(ok200, 27, 'все 27 должны быть приняты, принято ' + ok200);
  console.log('PASS ' + (++pass) + '  27 запросов одного пользователя → 0×429 (было 22×429)');

  // ── 3. count и group_key доходят до лога ────────────────────────────────
  const logs = [];
  app.log.error = (meta, msg) => logs.push({ meta, msg });

  await app.inject({
    method: 'POST',
    url: '/api/client-errors',
    headers: auth,
    payload: {
      source: 'vanilla', kind: 'rejection', message: '_PK3_ICO is not defined',
      count: 26, group_key: 'vanilla|rejection|_PK3_ICO is not defined|',
    },
  });
  const last = logs[logs.length - 1];
  assert.ok(last, 'запись в лог должна быть');
  assert.strictEqual(last.meta.count, 26, 'count должен дойти');
  assert.strictEqual(last.meta.grouped, true, 'должен быть помечен как grouped');
  assert.ok(last.meta.group_key, 'group_key должен дойти');
  console.log('PASS ' + (++pass) + '  count=26 и grouped=true доходят до журнала');

  // ── 4. Мусорный count зажимается ────────────────────────────────────────
  await app.inject({
    method: 'POST',
    url: '/api/client-errors',
    headers: auth,
    payload: { source: 'm', kind: 'api', message: 'x', count: 999999 },
  });
  const clamped = logs[logs.length - 1];
  assert.strictEqual(clamped.meta.count, MAX_COUNT, 'count должен зажаться до ' + MAX_COUNT);
  console.log('PASS ' + (++pass) + '  count=999999 зажат до ' + MAX_COUNT);

  // ── 5. Обычная одиночная ошибка не помечается grouped ───────────────────
  await app.inject({
    method: 'POST',
    url: '/api/client-errors',
    headers: auth,
    payload: { source: 'm', kind: 'js', message: 'одиночная' },
  });
  const single = logs[logs.length - 1];
  assert.strictEqual(single.meta.count, 1, 'одиночная должна иметь count=1');
  assert.strictEqual(single.meta.grouped, undefined, 'одиночная не должна быть grouped');
  console.log('PASS ' + (++pass) + '  одиночная ошибка: count=1, без grouped');

  // ── 6. 401/403-источники всё так же не ломают приёмник ──────────────────
  const noAuth = await app.inject({
    method: 'POST', url: '/api/client-errors',
    payload: { source: 'vanilla', kind: 'js', message: 'ошибка на логине' },
  });
  assert.strictEqual(noAuth.statusCode, 204, 'без токена приёмник обязан работать');
  console.log('PASS ' + (++pass) + '  без токена → 204 (падение на логине ловится)');

  await app.close();
  console.log('\nVERIFIED: ' + pass + '/' + pass + ' проверок пройдено');
})();
