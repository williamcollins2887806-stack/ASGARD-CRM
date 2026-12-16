'use strict';
/**
 * Проверка доработок D-560 (12.12.2026), найденных L3-верификатором:
 *   A) автор возврата определён верно (бухгалтерия, а не «директор»);
 *   B) переподача возвращённого счёта работает (раньше 500: sent_for_approval_at);
 *   C) отклонение по почтовой ссылке ОСТАВЛЯЕТ причину (раньше молча);
 *   D) точный COUNT возвращённых (/returned.total = COUNT(*), не длина выборки);
 *   E) редактирование позиций у возвращённого счёта не меняет статус возврата.
 *
 * Пишет ТОЛЬКО в клон. После себя откатывает изменения.
 */
const path = require('path');
require('dotenv').config({ path: path.join(process.cwd(), '.env') });
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass++; console.log(`  PASS  ${n}${e ? ' - ' + e : ''}`); }
  else { fail++; console.log(`  FAIL  ${n}${e ? ' - ' + e : ''}`); }
};

const pool = new Pool(
  process.env.VERIFY_DATABASE_URL
    ? { connectionString: process.env.VERIFY_DATABASE_URL }
    : { host: 'localhost', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' }
);

/* Адаптер под интерфейс fastify.db: сервисы вызывают и db.query(), и
   db.pool.connect() для транзакций. Без него проверка почтового решения падала
   бы на undefined, а не на реальном коде. */
const db = {
  query: (...args) => pool.query(...args),
  pool,
};

function tokenFor(u) {
  return jwt.sign(
    { id: u.id, login: u.login, name: u.name, role: u.role, email: u.email, pinVerified: true },
    process.env.JWT_SECRET || process.env.SECRET || 'asgard-secret',
    { expiresIn: '10m' }
  );
}

async function api(pathname, user, opts = {}) {
  const t = tokenFor(user);
  const r = await fetch(BASE + pathname, {
    method: opts.method || 'GET',
    headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch (_) { j = null; }
  return { status: r.status, body: j, raw: text.slice(0, 300) };
}

(async () => {
  const director = (await pool.query(
    `SELECT id, login, name, role, email FROM users
      WHERE role IN ('DIRECTOR_GEN','ADMIN') AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
  const buh = (await pool.query(
    `SELECT id, login, name, role, email FROM users WHERE role='BUH' AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
  if (!director) { console.log('Нет директора в клоне'); await pool.end(); process.exit(2); }

  // ── D) точный COUNT ───────────────────────────────────────────────
  console.log('\n=== D. Точный COUNT возвращённых ===');
  const dbCnt = (await pool.query(
    `SELECT count(*)::int n FROM payment_invoices
      WHERE status IN ('rejected','rework') OR payment_status='rework'`)).rows[0].n;
  const regAll = await api('/api/payment-invoices/returned', director);
  ok('/returned 200', regAll.status === 200, String(regAll.status));
  ok('total = COUNT(*) по БД', Number(regAll.body?.total) === dbCnt,
    `API ${regAll.body?.total} / БД ${dbCnt}`);
  ok('kpi.returned = COUNT(*)', Number(regAll.body?.kpi?.returned) === dbCnt,
    `kpi ${regAll.body?.kpi?.returned} / БД ${dbCnt}`);
  ok('items пришли', Array.isArray(regAll.body?.items) && regAll.body.items.length > 0,
    `${regAll.body?.items?.length} строк`);

  // ── A) автор возврата ─────────────────────────────────────────────
  console.log('\n=== A. Автор возврата (buh vs dir) ===');
  const buhReturns = (await pool.query(
    `SELECT id, payment_comment, dir_comment FROM payment_invoices
      WHERE COALESCE(NULLIF(btrim(payment_comment),''),'') <> ''
        AND (status IN ('rejected','rework') OR payment_status = 'rework')
      ORDER BY id DESC LIMIT 5`)).rows;
  let authChecked = 0;
  for (const r of buhReturns) {
    const item = (regAll.body?.items || []).find((x) => Number(x.id) === Number(r.id));
    if (!item) continue;
    authChecked++;
    ok(`#${r.id}: возврат подписан «бухгалтерия»`, item.returned_by === 'buh',
      `returned_by=${item.returned_by}`);
  }
  ok('проверено хотя бы одно бухгалтерское возвращение', authChecked > 0, `${authChecked} шт.`);

  const dirReturns = (await pool.query(
    `SELECT id, dir_comment FROM payment_invoices
      WHERE COALESCE(NULLIF(btrim(dir_comment),''),'') <> ''
        AND COALESCE(NULLIF(btrim(payment_comment),''),'') = ''
        AND (status IN ('rejected','rework') OR payment_status = 'rework')
      ORDER BY id DESC LIMIT 3`)).rows;
  let dirChecked = 0;
  for (const r of dirReturns) {
    const item = (regAll.body?.items || []).find((x) => Number(x.id) === Number(r.id));
    if (!item) continue;
    dirChecked++;
    ok(`#${r.id}: возврат подписан «директор»`, item.returned_by === 'dir',
      `returned_by=${item.returned_by}`);
  }
  ok('проверено хотя бы одно директорское возвращение', dirChecked > 0, `${dirChecked} шт.`);

  /* D-560k (шестой L3-аудит 13.12.2026): проверки C/B/E раньше брали ПЕРВЫЙ
     попавшийся счёт клона и меняли его, а потом «откатывали» вручную. На живой
     базе это означало: (1) проверка зависела от того, какие счета есть, и
     падала на проде без `awaiting_dir`; (2) откат возвращал не всё, и в клоне
     копились чужие правки. Теперь каждый сценарий создаёт СВОЮ строку и
     удаляет её в конце — гейт ничего не трогает за пределами своих данных. */
  const MARK = 'Проверка D-560: доработки';
  const made = [];
  async function mkInvoice(fields) {
    const cols = Object.keys(fields);
    const ph = cols.map((_, i) => '$' + (i + 1));
    const { rows } = await pool.query(
      `INSERT INTO payment_invoices (${cols.join(',')}) VALUES (${ph.join(',')}) RETURNING id`,
      cols.map((c) => fields[c]));
    made.push(rows[0].id);
    return rows[0].id;
  }
  const baseRow = () => ({
    supplier_name: MARK, amount: 5000, created_by: owner.id, submitted_at: new Date(),
  });
  const owner = (await pool.query(
    "SELECT id, login, name, role, email FROM users WHERE role='OFFICE_MANAGER' ORDER BY id LIMIT 1")).rows[0];
  if (!owner) { console.log('нет OFFICE_MANAGER в клоне'); await pool.end(); process.exit(2); }
  // ── C) отклонение по почтовой ссылке оставляет причину ────────────
  console.log('\n=== C. Отклонение по почтовой ссылке: причина сохраняется ===');
  {
    const victimId = await mkInvoice({ ...baseRow(), status: 'awaiting_dir', payment_status: null });
    const victim = { id: victimId, status: 'awaiting_dir' };
    const before = { status: 'awaiting_dir', dir_comment: null };
    // Прямой вызов сервиса (роут требует токен-ссылку, которую не выпустить без письма).
    const paymentMail = require('../src/services/payment-mail');
    let rejected = null;
    try {
      rejected = await paymentMail.applyDecision(db, { ...victim, ...before, status: 'awaiting_dir' },
        'reject', null, { reason: 'Проверка: причина из формы письма' });
    } catch (e) { rejected = { error: e.message }; }
    const after = (await pool.query(
      'SELECT status, dir_comment FROM payment_invoices WHERE id=$1', [victim.id])).rows[0];
    ok('статус стал rejected', after.status === 'rejected', after.status);
    ok('dir_comment записан', !!(after.dir_comment && after.dir_comment.trim()),
      after.dir_comment || 'ПУСТО');
    ok('текст причины совпал с переданным', String(after.dir_comment || '').includes('из формы письма'),
      after.dir_comment);
  }

  // ── B) переподача возвращённого счёта ─────────────────────────────
  console.log('\n=== B. Переподача возвращённого счёта (resubmit) ===');
  {
    /* Свой возвращённый счёт: переподача — операция инициатора, чужие строки
       клона не трогаем. */
    const retId = await mkInvoice({
      ...baseRow(), status: 'rejected', payment_status: null,
      dir_comment: 'верните дату', submitted_at: new Date(),
    });
    const res = await api(`/api/approval/payment_invoices/${retId}/resubmit`, owner, { method: 'POST' });
    ok('resubmit не 500', res.status !== 500, `HTTP ${res.status} ${res.raw || ''}`);
    ok('resubmit принят', res.status === 200, `HTTP ${res.status} ${res.body?.error || ''}`);
    const after = (await pool.query(
      'SELECT status, payment_status, dir_comment FROM payment_invoices WHERE id=$1', [retId])).rows[0];
    ok('статус стал awaiting_dir', after.status === 'awaiting_dir', after.status);
    ok('payment_status очищен', after.payment_status == null, String(after.payment_status));
    ok('причина возврата снята', !after.dir_comment, after.dir_comment || 'пусто');
  }

  // ── E) правка позиций у возвращённого не теряет статус возврата ───
  console.log('\n=== E. Правка позиций возвращённого счёта ===');
  {
    const lineVictimId = await mkInvoice({
      ...baseRow(), status: 'rejected', payment_status: null,
      dir_comment: 'поправьте количество',
      line_items_json: JSON.stringify([{ name: 'Проверка', qty: 1, price: 5000, sum: 5000 }]),
    });
    const lineVictim = (await pool.query(
      `SELECT id, status, payment_status, amount, line_items_json, dir_comment
         FROM payment_invoices WHERE id=$1`, [lineVictimId])).rows[0];
    const lines = lineVictim.line_items_json;
    const payload = Array.isArray(lines) && lines.length
      ? lines.map((l) => ({ ...l }))
      : [{ name: 'Проверка', qty: 1, price: Number(lineVictim.amount) || 100, sum: Number(lineVictim.amount) || 100 }];
    const res = await api(`/api/payment-invoices/${lineVictim.id}`, owner, {
      method: 'PATCH',
      body: { line_items_json: payload },
    });
    ok('PATCH позиций не 500', res.status !== 500, `HTTP ${res.status} ${res.raw || ''}`);
    const after = (await pool.query(
      'SELECT status, payment_status, amount, dir_comment FROM payment_invoices WHERE id=$1',
      [lineVictim.id])).rows[0];
    if (res.status >= 200 && res.status < 300) {
      ok('статус возврата сохранён', after.status === lineVictim.status, after.status);
      ok('сумма счёта не изменилась', Number(after.amount) === Number(lineVictim.amount),
        `${after.amount} vs ${lineVictim.amount}`);
      ok('причина возврата не стёрта',
        String(after.dir_comment || '') === String(lineVictim.dir_comment || ''),
        after.dir_comment || 'пусто');
    } else {
      ok('отказ по позициям объяснён', res.status === 403 || res.status === 409 || res.status === 400,
        `HTTP ${res.status} ${res.body?.error || ''}`);
    }
  }

  /* ── уборка: только свои строки ──────────────────────────────────── */
  await pool.query('DELETE FROM payment_invoices WHERE id = ANY($1::int[])', [made]);
  await pool.query('DELETE FROM payment_invoices WHERE supplier_name=$1', [MARK]);
  ok('тестовые строки убраны',
    (await pool.query('SELECT 1 FROM payment_invoices WHERE supplier_name=$1', [MARK])).rowCount === 0);

  console.log('\n' + '─'.repeat(38));
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(fail === 0 ? '  ИТОГ: ДОРАБОТКИ ОК' : '  ИТОГ: ЕСТЬ ДЕФЕКТЫ');
  await pool.end();
  process.exit(fail === 0 ? 0 : 1);
})().catch(async (e) => {
  console.error('СБОЙ:', e);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
