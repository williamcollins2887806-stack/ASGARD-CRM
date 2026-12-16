/**
 * Авторизация игры: CRM-токен и Field-токен должны оба приниматься.
 *
 * Настоящая причина бага: fieldAuthenticate при ошибке отвечает
 * reply.send(401), а не бросает исключение. Обёртка try/catch вокруг него
 * не перехватывала отказ, фолбэк на CRM-токен не выполнялся, и десктоп
 * молча оставался без сервера. Здесь проверяем контракт, а не догадку:
 * подсовываем декоратор, который ОТВЕЧАЕТ 401, как настоящий.
 *
 *   node tests/game-oil/auth.js
 */
'use strict';

const jwt = require('jsonwebtoken');

let fail = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
};

async function main() {
  const Fastify = require('fastify');
  const app = Fastify({ logger: false });

  const SECRET = process.env.JWT_SECRET || 'test-secret';
  process.env.JWT_SECRET = SECRET;

  const db = {
    async query(sql, params) {
      const q = String(sql).replace(/\s+/g, ' ');
      // работник с карточкой есть только для user_id = 7
      if (q.includes('FROM employees WHERE user_id = $1')) {
        return params[0] === 7
          ? { rows: [{ id: 42, fio: 'Ярл Тест', is_active: true, user_id: 7 }] }
          : { rows: [] };
      }
      return { rows: [] };
    },
    pool: { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) },
  };
  app.decorate('db', db);

  // Точная копия контракта настоящего декоратора: при ошибке ОТВЕЧАЕТ,
  // а не бросает. Именно из-за этого прежний try/catch не работал.
  app.decorate('fieldAuthenticate', async (req, reply) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return reply.code(401).send({ error: 'Требуется авторизация Field' });
    try {
      const payload = jwt.verify(token, `${SECRET}_field`);
      if (payload.type !== 'field') return reply.code(401).send({ error: 'Неверный тип токена' });
      req.fieldEmployee = { id: payload.employee_id, user_id: null };
      return undefined;
    } catch {
      return reply.code(401).send({ error: 'Токен недействителен или истёк' });
    }
  });

  await app.register(require('../../src/routes/oil-game'), { prefix: '/api/oil' });
  await app.ready();

  const crmToken = jwt.sign({ id: 7, login: 'yarl' }, SECRET, { expiresIn: '1h' });
  const fieldToken = jwt.sign({ type: 'field', employee_id: 42 }, `${SECRET}_field`, { expiresIn: '1h' });
  const noEmployeeToken = jwt.sign({ id: 999 }, SECRET, { expiresIn: '1h' });

  // ── CRM-токен ─────────────────────────────────────────────────────────────
  const crm = await app.inject({
    headers: { authorization: `Bearer ${crmToken}` },
    method: 'GET', url: '/api/oil/state',
  });
  check('CRM-токен (asgard_token) принимается', crm.statusCode !== 401,
    `${crm.statusCode} ${crm.statusCode === 401 ? crm.body.slice(0, 90) : ''}`);
  check('CRM-токен доходит до обработчика, а не падает на авторизации',
    crm.statusCode !== 401 && crm.statusCode !== 403, `${crm.statusCode}`);

  // ── Field-токен ───────────────────────────────────────────────────────────
  const field = await app.inject({
    headers: { authorization: `Bearer ${fieldToken}` },
    method: 'GET', url: '/api/oil/state',
  });
  check('Field-токен принимается', field.statusCode !== 401, `${field.statusCode}`);

  // ── без токена ────────────────────────────────────────────────────────────
  const anon = await app.inject({ method: 'GET', url: '/api/oil/state' });
  check('без токена 401', anon.statusCode === 401, `${anon.statusCode}`);

  // ── чужой токен ───────────────────────────────────────────────────────────
  const foreign = await app.inject({
    headers: { authorization: `Bearer ${jwt.sign({ id: 1 }, 'other-secret')}` },
    method: 'GET', url: '/api/oil/state',
  });
  check('токен с чужим секретом не пускает', foreign.statusCode === 401, `${foreign.statusCode}`);

  // ── CRM-пользователь без карточки работника ───────────────────────────────
  const noEmp = await app.inject({
    headers: { authorization: `Bearer ${noEmployeeToken}` },
    method: 'GET', url: '/api/oil/state',
  });
  check('пользователь без карточки работника получает 403', noEmp.statusCode === 403, `${noEmp.statusCode}`);

  await app.close();
  console.log(fail === 0 ? '\nAUTH OK' : `\nAUTH FAIL: ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error('FAIL', e); process.exit(1); });
