'use strict';
/**
 * Живая проверка возвращённых счетов: подписываем JWT тем же секретом и
 * дёргаем прод-API на 127.0.0.1:3000. Ничего не пишем.
 *
 * Проверяем ровно то, на что жаловался заказчик:
 *   1) инициатор видит СВОИ возвращённые;
 *   2) причина возврата приходит в списке (return_reason);
 *   3) возврат бухгалтерией (payment_status=rework) не тонет в «В работе»;
 *   4) директор видит чужие возвращённые;
 *   5) архив директора/бухгалтерии отдаёт причину.
 */
const path = require('path');
require('dotenv').config({ path: path.join(process.cwd(), '.env') });
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass++; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); }
  else { fail++; console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); }
};

const pool = new Pool(
  process.env.VERIFY_DATABASE_URL ? { connectionString: process.env.VERIFY_DATABASE_URL }
    : process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL }
    : { host: 'localhost', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm' }
);

function tokenFor(u) {
  return jwt.sign(
    { id: u.id, login: u.login, name: u.name, role: u.role, email: u.email, pinVerified: true },
    process.env.JWT_SECRET || process.env.SECRET || 'asgard-secret',
    { expiresIn: '10m' }
  );
}

async function api(pathname, user) {
  const t = tokenFor(user);
  const r = await fetch(BASE + pathname, { headers: { Authorization: 'Bearer ' + t } });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch (_) { j = null; }
  return { status: r.status, body: j, raw: text.slice(0, 200) };
}

(async () => {
  // ── Какие возвращённые проверяем ───────────────────────────────────────
  // Берём реальные возвраты с причиной: сначала директорский, затем бухгалтерский.
  const inv = (await pool.query(
    `SELECT id, created_by, status, payment_status, dir_comment, payment_comment
       FROM payment_invoices
      WHERE (status IN ('rejected','rework') OR payment_status = 'rework')
        AND COALESCE(NULLIF(btrim(dir_comment),''), NULLIF(btrim(payment_comment),'')) IS NOT NULL
      ORDER BY id DESC LIMIT 6`)).rows;
  if (!inv.length) {
    console.log('Нет возвращённых с причиной — проверять нечего');
    await pool.end();
    process.exit(2);
  }
  console.log('Возвращённые для проверки: ' +
    inv.map((x) => `#${x.id}(${x.status}/${x.payment_status || '-'})`).join(', '));

  const initiatorId = inv[0] && inv[0].created_by;
  const initiator = (await pool.query(
    'SELECT id, login, name, role, email FROM users WHERE id=$1', [initiatorId])).rows[0];
  /* D-560r (13.12.2026): тест брал инициатором ПЕРВОГО попавшегося автора
     возвращённого счёта. На клоне это `PROC`, а `PROC` по коду карточки
     (`payment-invoices.js:1033`) — привилегированная роль: видит ЛЮБОЙ счёт.
     Отсюда два ложных FAIL («чужой счёт → 200» и «инициатор видит чужих»):
     проверялось не поведение прав, а роль выборки. Для негативного контроля
     нужна НЕпривилегированная роль — берём автора-непривилегированного, иначе
     честно пропускаем контроль, а не выдаём FAIL. */
  const PRIV = new Set(['ADMIN', 'BUH', 'PROC', 'HEAD_PM', 'HEAD_TO']);
  const isPrivRole = (role) => PRIV.has(String(role || '')) || /^DIRECTOR/.test(String(role || ''));
  let plainId = null;
  if (initiator && isPrivRole(initiator.role)) {
    const cand = (await pool.query(
      `SELECT DISTINCT pi.created_by FROM payment_invoices pi
         JOIN users u ON u.id = pi.created_by
        WHERE (pi.status IN ('rejected','rework') OR pi.payment_status='rework')
          AND u.role <> ALL($1::text[]) AND u.role NOT LIKE 'DIRECTOR%'
        LIMIT 1`, [[...PRIV]])).rows[0];
    plainId = cand ? cand.created_by : null;
  } else {
    plainId = initiatorId;
  }
  const plain = plainId
    ? (await pool.query('SELECT id, login, name, role, email FROM users WHERE id=$1', [plainId])).rows[0]
    : null;
  const director = (await pool.query(
    `SELECT id, login, name, role, email FROM users
      WHERE role IN ('DIRECTOR_GEN','DIRECTOR_COMM','DIRECTOR_DEV')
      ORDER BY (role='DIRECTOR_GEN') DESC, id LIMIT 1`)).rows[0];
  const buh = (await pool.query(
    `SELECT id, login, name, role, email FROM users WHERE role='BUH' ORDER BY id LIMIT 1`)).rows[0];
  console.log(`Инициатор: ${initiator ? initiator.name + ' (' + initiator.role + ')' : '—'}`);
  console.log(`Директор:  ${director ? director.name + ' (' + director.role + ')' : '—'}`);
  console.log(`Бухгалтер: ${buh ? buh.name : '—'}`);
  console.log('');

  console.log('=== 1. Инициатор (непривилегированная роль): /api/my-requests ===');
  const asUser = plain || initiator;
  const asUserId = plain ? plain.id : initiatorId;
  console.log(`  от имени: ${asUser ? asUser.name + ' (' + asUser.role + ')' : '—'}`);
  const mine = await api('/api/my-requests', asUser);
  ok('/my-requests 200', mine.status === 200, String(mine.status));
  const items = (mine.body && mine.body.invoices && mine.body.invoices.items) || [];
  ok('список не пустой', items.length > 0, `${items.length} шт.`);

  // Инициатору принадлежат только ЕГО возвраты. Чужие для него — 403, это
  // правильное поведение и проверяется отдельно ниже как negative control.
  const own = inv.filter((x) => Number(x.created_by) === Number(asUserId));
  const checks = own.map((x) => items.find((i) => Number(i.id) === Number(x.id))).filter(Boolean);
  ok(`свои возвращённые инициатора присутствуют в списке (${own.length} шт.)`,
    checks.length === own.length, `${checks.length} из ${own.length}`);

  for (const it of checks) {
    const src = inv.find((x) => Number(x.id) === Number(it.id));
    const expectReason = String(src.dir_comment || src.payment_comment || '').trim();
    ok(`#${it.id}: is_returned=true`, it.is_returned === true, String(it.is_returned));
    ok(`#${it.id}: этап = ${it.stage && it.stage.code}`,
      it.stage && ['rejected', 'rework'].includes(it.stage.code), String(it.stage && it.stage.code));
    ok(`#${it.id}: причина пришла (${expectReason.slice(0, 40)})`,
      it.return_reason === (expectReason || null), String(it.return_reason).slice(0, 60));
    ok(`#${it.id}: автор возврата определён`, ['dir', 'buh'].includes(it.returned_by), String(it.returned_by));
  }

  console.log('\n=== 2. Инициатор: своя карточка /api/payment-invoices/:id ===');
  for (const x of own) {
    const d = await api('/api/payment-invoices/' + x.id, asUser);
    ok(`#${x.id}: карточка 200`, d.status === 200, String(d.status));
    if (d.status === 200) {
      ok(`#${x.id}: dir_comment в карточке`,
        String(d.body.dir_comment || '') === String(x.dir_comment || ''),
        String(d.body.dir_comment || '').slice(0, 40));
    }
  }

  console.log('\n=== 2b. Negative control: чужой счёт инициатору недоступен ===');
  const foreign = inv.find((x) => Number(x.created_by) !== Number(asUserId));
  if (plain && foreign) {
    const df = await api('/api/payment-invoices/' + foreign.id, plain);
    ok(`#${foreign.id} (чужой) → 403`, df.status === 403, String(df.status));
  } else if (!plain) {
    console.log('  SKIP  нет автора с непривилегированной ролью — контроль не проведён');
  } else {
    console.log('  SKIP  чужих возвращённых нет — контроль не проведён');
  }

  console.log('\n=== 3. Директор: все возвращённые (/my-requests?all=1) ===');
  const all = await api('/api/my-requests?all=1', director);
  ok('all=1 → 200', all.status === 200, String(all.status));
  const allItems = (all.body && all.body.invoices && all.body.invoices.items) || [];
  const scope = all.body && all.body.invoices && all.body.invoices.scope;
  ok('scope=all (директор видит чужие)', scope === 'all', String(scope));
  const reworkChip = allItems.filter((i) => i.stage && i.stage.code === 'rework');
  ok('возврат бухгалтерией помечен отдельным этапом rework', reworkChip.length > 0,
    `${reworkChip.length} шт.: ${reworkChip.map((i) => '#' + i.id).join(',')}`);

  console.log('\n=== 3b. Реестр возвращённых: /api/payment-invoices/returned ===');
  const reg = await api('/api/payment-invoices/returned', director);
  ok('реестр возвращённых 200', reg.status === 200, String(reg.status));
  const regItems = (reg.body && reg.body.items) || [];
  ok('реестр не пуст', regItems.length > 0, `${regItems.length} шт.`);
  const need = inv.every((x) => regItems.some((i) => Number(i.id) === Number(x.id)));
  ok('директор видит ВСЕ проверяемые возвращённые (без обрезки лимитом)', need,
    regItems.map((i) => '#' + i.id).join(','));
  ok('у каждой строки есть причина возврата ИЛИ явная пометка «старый возврат»',
    regItems.every((i) => i.return_reason || i.return_reason_missing),
    `с причиной ${regItems.filter((i) => i.return_reason).length}, старых без причины ${regItems.filter((i) => i.return_reason_missing).length}, всего ${regItems.length}`);
  ok('в реестре только возвращённые',
    regItems.every((i) => ['rejected', 'rework'].includes(i.stage && i.stage.code)),
    [...new Set(regItems.map((i) => i.stage && i.stage.code))].join(','));

  const regMine = await api('/api/payment-invoices/returned', asUser);
  ok('инициатор получает свой реестр возвращённых', regMine.status === 200, String(regMine.status));
  const rm = (regMine.body && regMine.body.items) || [];
  const mineIds = inv.filter((x) => Number(x.created_by) === Number(asUserId)).map((x) => x.id);
  const mineGot = mineIds.every((id) => rm.some((i) => Number(i.id) === Number(id) && i.return_reason));
  ok(`инициатор видит свои возвращённые с причиной (${mineIds.length} шт.)`, mineGot,
    `нужны ${mineIds.join(',')} | пришло ${rm.map((i) => '#' + i.id).join(',')}`);
  ok('инициатор НЕ видит чужих возвращённых',
    rm.every((i) => Number(i.created_by) === Number(asUserId)),
    `создатели в реестре: ${[...new Set(rm.map((i) => i.created_by))].join(',')}`);

  console.log('\n=== 4. Архив директора: причина возврата ===');
  const arch = await api('/api/approval/archive?limit=100&kind=invoice', director);
  ok('архив 200', arch.status === 200, String(arch.status));
  const archItems = (arch.body && arch.body.items) || [];
  const rejInArch = archItems.filter((i) => i.status === 'rejected' || i.status === 'rework');
  ok('в архиве есть возвращённые', rejInArch.length > 0, `${rejInArch.length} шт.`);
  ok('в архиве есть return_reason', rejInArch.some((i) => i.return_reason),
    rejInArch.filter((i) => i.return_reason).slice(0, 2).map((i) => `#${i.id}: ${String(i.return_reason).slice(0, 30)}`).join(' | '));

  console.log('\n=== 5. Бухгалтерия: архив доступен ===');
  const archBuh = await api('/api/approval/archive?limit=50&kind=invoice', buh);
  ok('бухгалтерия видит архив', archBuh.status === 200, String(archBuh.status));

  console.log('\n──────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(fail === 0 ? '  ИТОГ: ВОЗВРАЩЁННЫЕ ОК' : '  ИТОГ: ЕСТЬ ПРОВАЛЫ');
  await pool.end();
  process.exit(fail === 0 ? 0 : 1);
})().catch(async (e) => {
  console.error('ПАДЕНИЕ:', e.message);
  try { await pool.end(); } catch (_) { /* */ }
  process.exit(2);
});
