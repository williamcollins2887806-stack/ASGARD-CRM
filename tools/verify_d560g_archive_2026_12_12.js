'use strict';
/**
 * D-560g — гейт на два дефекта архива, найденных вторым L3-аудитом 12.12.2026.
 *
 * B. `/api/approval/archive` брал причину как `dir_comment || payment_comment`
 *    независимо от вычисленного автора. Когда комментарий есть у обоих,
 *    архив показывал причину директора, а `/payment-invoices/:id` — причину
 *    бухгалтерии: один возврат, две разные причины на двух экранах.
 * C. Те же поля заполнялись без проверки, что счёт возвращён: 189 оплаченных
 *    и ждущих оплаты счетов получали непустой `returned_by`, то есть отметка
 *    об оплате выдавалась за возврат.
 */
const path = require('path');
require('dotenv').config({ path: path.join(process.cwd(), '.env') });
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_clone' });
let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass++; console.log(`  PASS  ${n}${e ? ' - ' + e : ''}`); }
  else { fail++; console.log(`  FAIL  ${n}${e ? ' - ' + e : ''}`); }
};
const tok = (u) => jwt.sign(
  { id: u.id, login: u.login, name: u.name, role: u.role, email: u.email, pinVerified: true },
  process.env.JWT_SECRET || 'asgard-secret', { expiresIn: '30m' });

(async () => {
  const adm = (await pool.query(
    "SELECT id, login, name, role, email FROM users WHERE role='ADMIN' ORDER BY id LIMIT 1")).rows[0];
  const t = tok(adm);

  console.log('=== A. Ни один НЕ возвращённый счёт не подписан как возврат (было 189) ===');
  const archResp = await fetch(`${BASE}/api/approval/archive?limit=500`, { headers: { Authorization: 'Bearer ' + t } });
  const archBody = await archResp.json();
  const arch = Array.isArray(archBody) ? archBody : (archBody.items || []);
  ok('архив отвечает 200', archResp.status === 200, `HTTP ${archResp.status}, ${arch.length} строк`);

  const ids = arch.map((i) => Number(i.id)).filter(Number.isFinite);
  const dbRows = (await pool.query(
    `SELECT id, status, payment_status FROM payment_invoices WHERE id = ANY($1::int[])`, [ids])).rows;
  const dbById = new Map(dbRows.map((r) => [Number(r.id), r]));
  const falseReturns = [];
  for (const a of arch) {
    const r = dbById.get(Number(a.id));
    if (!r) continue;
    const isReturned = r.status === 'rejected' || r.status === 'rework' || r.payment_status === 'rework';
    if (!isReturned && (a.returned_by || a.return_reason)) {
      falseReturns.push(`${a.id}(${r.status}/${r.payment_status})→${a.returned_by}`);
    }
  }
  ok('НЕТ ложных возвратов в архиве (было 189)', falseReturns.length === 0,
    falseReturns.length ? `${falseReturns.length} шт.: ${falseReturns.slice(0, 6).join(', ')}` : '0 счетов');

  console.log('\n=== B. Причина в архиве = причина в карточке (автор и текст) ===');
  const retRows = (await pool.query(
    `SELECT id FROM payment_invoices
      WHERE status IN ('rejected','rework') OR payment_status='rework' ORDER BY id`)).rows;
  let mismatch = 0; const bad = [];
  for (const r of retRows) {
    const one = await fetch(`${BASE}/api/payment-invoices/${r.id}`, { headers: { Authorization: 'Bearer ' + t } });
    if (one.status !== 200) continue;
    const o = await one.json();
    const a = arch.find((x) => Number(x.id) === Number(r.id));
    if (!a) continue;
    const bySame = String(o.returned_by || '') === String(a.returned_by || '');
    const textSame = String(o.return_reason || '') === String(a.return_reason || '');
    if (!bySame || !textSame) {
      mismatch++;
      if (bad.length < 5) bad.push(`#${r.id}: карточка=${o.returned_by}/${String(o.return_reason || '').slice(0, 24)} архив=${a.returned_by}/${String(a.return_reason || '').slice(0, 24)}`);
    }
  }
  ok('архив и карточка совпадают по всем возвращённым', mismatch === 0,
    mismatch ? bad.join(' | ') : `${retRows.length} счетов, 0 расхождений`);

  console.log('\n=== C. Ветка «оба комментария»: причина берётся у финального автора ===');
  /* Живое воспроизведение: директор согласовал с замечанием, бухгалтерия вернула.
     Ожидание: обе стороны показывают причину БУХГАЛТЕРИИ (она вернула последней),
     а не директора. Раньше архив отдавал dir_comment. */
  const owner = (await pool.query(
    "SELECT id, login, name, role, email FROM users WHERE role='OFFICE_MANAGER' ORDER BY id LIMIT 1")).rows[0];
  const dir = (await pool.query(
    "SELECT id, login, name, role, email FROM users WHERE role='DIRECTOR_GEN' ORDER BY id LIMIT 1")).rows[0];
  const buh = (await pool.query(
    "SELECT id, login, name, role, email FROM users WHERE role='BUH' ORDER BY id LIMIT 1")).rows[0];
  if (!owner || !dir || !buh) {
    ok('есть роли для сценария', false, 'не найдены DIRECTOR_GEN/BUH/OFFICE_MANAGER');
  } else {
    const { rows } = await pool.query(
      `INSERT INTO payment_invoices (status, payment_status, supplier_name, amount, created_by, submitted_at)
       VALUES ('awaiting_dir', NULL, 'ПРОВЕРКА D-560g архив', 500, $1, NOW()) RETURNING id`, [owner.id]);
    const id = rows[0].id;
    try {
      const r1 = await fetch(`${BASE}/api/payment-invoices/${id}/dir-approve`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + tok(dir), 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment: 'ДИР: оплатить после акта' }),
      });
      ok('шаг 1: директор согласовал с замечанием', r1.status === 200, `HTTP ${r1.status}`);
      const r2 = await fetch(`${BASE}/api/approval/payment_invoices/${id}/rework`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + tok(buh), 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment: 'БУХ: дата неверная' }),
      });
      ok('шаг 2: бухгалтерия вернула', r2.status === 200, `HTTP ${r2.status}`);

      const one = await (await fetch(`${BASE}/api/payment-invoices/${id}`, { headers: { Authorization: 'Bearer ' + t } })).json();
      const arch2 = await (await fetch(`${BASE}/api/approval/archive?limit=500`, { headers: { Authorization: 'Bearer ' + t } })).json();
      const list2 = Array.isArray(arch2) ? arch2 : (arch2.items || []);
      const a2 = list2.find((x) => Number(x.id) === Number(id));
      ok('автор в обеих выдачах — бухгалтерия', one.returned_by === 'buh' && a2 && a2.returned_by === 'buh',
        `карточка=${one.returned_by}, архив=${a2 && a2.returned_by}`);
      ok('причина в обеих выдачах — бухгалтерии',
        /БУХ/.test(String(one.return_reason || '')) && a2 && /БУХ/.test(String(a2.return_reason || '')),
        `карточка="${String(one.return_reason || '').slice(0, 30)}", архив="${String((a2 && a2.return_reason) || '').slice(0, 30)}"`);
    } finally {
      await pool.query('DELETE FROM payment_invoices WHERE id=$1', [id]);
    }
    ok('тестовая строка убрана', (await pool.query(
      'SELECT 1 FROM payment_invoices WHERE id=$1', [id])).rowCount === 0);
  }

  await pool.end();
  console.log('\n──────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(`  ИТОГ: ${fail === 0 ? 'АРХИВ СОГЛАСОВАН С КАРТОЧКОЙ' : 'ЕСТЬ ДЕФЕКТЫ'}`);
  process.exit(fail === 0 ? 0 : 1);
})();
