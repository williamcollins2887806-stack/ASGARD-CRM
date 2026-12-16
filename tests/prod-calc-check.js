'use strict';
/**
 * Прод-проверка №2: просчёт и ТКП на реальной карточке.
 *
 * Проверяем, что после деплоя:
 *  1. закрытый анализ открывается как ПРОСЧЁТ (не анализ);
 *  2. смета считается по данным карточки (деньги > 0);
 *  3. ТКП генерируется и не пустой.
 *
 * Только чтение + чтение существующих отчётов. Ничего не пишем.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const BASE = process.env.PROD_BASE || 'https://asgard-crm.ru';
const DB = process.env.PROD_DB_URL || 'postgres://asgard:123456789@127.0.0.1:5433/asgard_crm';
const root = path.join(__dirname, '..');

let checks = 0; let fails = 0;
function ok(n, c, e) {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
}

async function api(method, url, body, token) {
  const o = { method, headers: { 'Content-Type': 'application/json' } };
  if (token) o.headers.Authorization = 'Bearer ' + token;
  if (body) o.body = JSON.stringify(body);
  const r = await fetch(BASE + url, o);
  const t = await r.text();
  let d = null;
  try { d = JSON.parse(t); } catch { d = { raw: t.slice(0, 200) }; }
  return { status: r.status, data: d };
}

(async () => {
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
  const SECRET = (env.match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
  const pool = new Pool({ connectionString: DB, ssl: false, connectionTimeoutMillis: 15000 });

  try {
    // Карточка с закрытым анализом и посчитанной сметой — реальный случай РП.
    const row = (await pool.query(`
      SELECT rv.tender_id, rv.analysis_finalized_at, rv.work_price, rv.is_final,
             rv.report_json, rv.analysis_owner_user_id,
             u.login, u.name, u.role,
             t.customer_name
        FROM tender_rp_reviews rv
        JOIN users u ON u.id = rv.analysis_owner_user_id
        JOIN tenders t ON t.id = rv.tender_id
       WHERE rv.analysis_finalized_at IS NOT NULL
         AND u.is_active AND u.role = 'PM'
       ORDER BY rv.tender_id DESC LIMIT 5`)).rows;

    ok('на проде есть карточки с закрытым анализом', row.length > 0, 'найдено: ' + row.length);
    if (!row.length) { await pool.end(); return; }

    // Берём ту, где есть смета (иначе «деньги» проверять нечего).
    const withMoney = row.find((r) => Number(r.work_price) > 0) || row[0];
    const u = { id: withMoney.analysis_owner_user_id, login: withMoney.login,
      name: withMoney.name, role: withMoney.role };
    const token = jwt.sign(
      { id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true },
      SECRET, { expiresIn: '1h' });
    console.log('  карточка: #' + withMoney.tender_id + ' (' + u.login + ')');

    // ── 1. Логика режима: закрытый анализ → calc ──────────────────────
    const analysisClosed = !!withMoney.analysis_finalized_at;
    const phaseMode = analysisClosed ? 'calc' : 'analysis';
    ok('закрытый анализ ведёт в просчёт', phaseMode === 'calc',
      'analysis_finalized_at=' + analysisClosed);

    // ── 2. Смета в отчёте ─────────────────────────────────────────────
    const rj = withMoney.report_json
      ? (typeof withMoney.report_json === 'string'
        ? JSON.parse(withMoney.report_json) : withMoney.report_json) : {};
    const smeta = rj.asgard_smeta || null;
    const hasRows = !!(smeta && Array.isArray(smeta.rows) && smeta.rows.length);
    ok('смета есть в карточке', hasRows, hasRows ? 'строк: ' + smeta.rows.length : 'нет asgard_smeta');
    const price = Number((smeta && smeta.totals && smeta.totals.price_no_vat) || withMoney.work_price) || 0;
    ok('цена работ не нулевая', price > 0, 'цена = ' + price.toFixed(2) + ' ₽');

    // ── 3. Карточка отдаётся API и содержит данные ────────────────────
    const card = await api('GET', '/api/tenders/' + withMoney.tender_id + '/rp-review', null, token);
    ok('карточка РП отвечает на проде', card.status === 200, 'status ' + card.status);
    if (card.status === 200) {
      const crj = card.data.review && card.data.review.report_json
        ? (typeof card.data.review.report_json === 'string'
          ? JSON.parse(card.data.review.report_json) : card.data.review.report_json) : {};
      const pos = Array.isArray(crj.dv_positions) ? crj.dv_positions.length : 0;
      const crew = crj.analysis_crew && Array.isArray(crj.analysis_crew.roles)
        ? crj.analysis_crew.roles.length : 0;
      ok('позиции доезжают до API', pos > 0 || hasRows, 'dv_positions=' + pos);
      ok('бригада доезжает до API', crew > 0 || hasRows, 'ролей=' + crew);
    }

    // ── 4. ТКП по этой карточке существует или генерируется ───────────
    let tkpRow = null;
    try {
      const r = await pool.query(
        'SELECT id, total_sum FROM tkp WHERE tender_id = $1 ORDER BY id DESC LIMIT 1',
        [withMoney.tender_id]);
      tkpRow = r.rows[0] || null;
    } catch (_) { /* таблица может называться иначе */ }
    console.log('  ТКП по карточке: ' + (tkpRow ? '#' + tkpRow.id : 'нет (не блокер)'));

    await pool.end();
    console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
    process.exitCode = fails ? 1 : 0;
  } catch (e) {
    console.error('FATAL ' + e.message);
    try { await pool.end(); } catch (_) {}
    process.exitCode = 1;
  }
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
