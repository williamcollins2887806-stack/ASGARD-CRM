/* audit_d560n_race_probe.js — разбор гонки «возврат ↔ оплата»: печатает тела ответов
 * и фактическое состояние строки. Только свои строки, удаляются в finally. */
const path = require('path');
try { require('dotenv').config({ path: path.join(process.cwd(), '.env') }); } catch (_) { }
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const BASE = 'http://127.0.0.1:3100';
const SECRET = process.env.JWT_SECRET || 'asgard-jwt-secret-2026';
const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_clone' });
const q = (s, p) => pool.query(s, p);
let USERS = {};
async function call(m, u, t, b) {
  const r = await fetch(BASE + u, { method: m, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t }, body: b === undefined ? undefined : JSON.stringify(b) });
  const txt = await r.text(); let d; try { d = JSON.parse(txt); } catch { d = txt.slice(0, 120); }
  return { status: r.status, data: d };
}
(async () => {
  const pick = async (roles) => (await q(`SELECT id, role, name FROM users WHERE is_active=true AND role = ANY($1::text[]) ORDER BY id LIMIT 1`, [roles])).rows[0];
  const proc = await pick(['PROC', 'PM']); const buh = await pick(['BUH']);
  const tk = (u) => jwt.sign({ id: u.id, role: u.role, name: u.name }, SECRET, { expiresIn: '1h' });
  const tp = tk(proc), tb = tk(buh);
  let both = 0;
  for (let i = 0; i < 10; i++) {
    const id = (await q(`INSERT INTO payment_invoices(status,payment_status,supplier_name,amount,created_by,submitted_at,
        line_items_json) VALUES('pending_payment','pending_payment',$1,5000,$2,NOW(),'[{"name":"П","qty":1,"price":5000,"sum":5000}]'::jsonb)
        RETURNING id`, ['RACE-PROBE-' + i, proc.id])).rows[0].id;
    try {
      const [rw, cash] = await Promise.all([
        call('POST', `/api/approval/payment_invoices/${id}/rework`, tb, { comment: 'возврат ' + i }),
        call('POST', `/api/approval/payment_invoices/${id}/issue-cash`, tb, { amount: 100, comment: 'касса ' + i })
      ]);
      const row = (await q('SELECT status, payment_status, pp_number FROM payment_invoices WHERE id=$1', [id])).rows[0];
      if (rw.status === 200 && cash.status === 200) both++;
      console.log(`#${id}: rework ${rw.status} ${JSON.stringify(rw.data).slice(0, 90)} | cash ${cash.status} ${JSON.stringify(cash.data).slice(0, 90)} → ${row.status}/${row.payment_status}`);
    } finally {
      await q('DELETE FROM payment_invoices WHERE id=$1', [id]).catch(() => {});
    }
  }
  console.log('both200=' + both);
  const bal = (await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0];
  console.log('касса сейчас ' + bal.amount);
  await pool.end();
})();
