'use strict';
/**
 * Прод-проверка №3: тендер #2176 (жалоба РП) и заявка канбана.
 *
 * #2176 — «ООО САХАЛИНСКАЯ ЭНЕРГИЯ, ремонт факельного оголовка НД»:
 * именно на нём были Gantt 1994–2026, дубли МТР и «обследование» с методом
 * чистки. Проверяем, что после деплоя этих дефектов нет.
 *
 * Заявка: у карточки канбана есть кнопка ручного разбора → роут ensure-tender.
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

(async () => {
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
  const SECRET = (env.match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
  const pool = new Pool({ connectionString: DB, ssl: false, connectionTimeoutMillis: 15000 });

  try {
    // ── 1. Тендер 2176 ────────────────────────────────────────────────
    const t = (await pool.query(
      'SELECT id, customer_name, tender_title FROM tenders WHERE id = 2176')).rows[0];
    ok('#2176 существует на проде', !!t, t ? (t.customer_name || '') + ' · ' + String(t.tender_title || '').slice(0, 50) : 'нет');

    if (t) {
      const s = (await pool.query(
        `SELECT stage_state FROM tkp_quick_sessions
          WHERE tender_id = 2176 AND stage_state IS NOT NULL
          ORDER BY id DESC LIMIT 1`)).rows[0];
      const st = s && s.stage_state ? s.stage_state : {};
      const pos = Array.isArray(st.positions) ? st.positions : [];
      console.log('  сессия #2176: позиций ' + pos.length);

      if (pos.length) {
        // ── Gantt: даты не должны уходить в 1994–2006 ───────────────────
        const dates = [];
        pos.forEach((p) => {
          [p.period_start, p.period_end].forEach((d) => {
            const y = Number(String(d || '').slice(0, 4));
            if (y) dates.push(y);
          });
        });
        const minY = dates.length ? Math.min(...dates) : null;
        ok('Gantt не уходит в 1994/2006', minY == null || minY >= 2020,
          'минимальный год: ' + minY);

        // ── «Обследование» не должно иметь метод чистки ────────────────
        const inspect = pos.filter((p) => /обследован|дефектовк|диагностик/i.test(String(p.name || '')));
        const wrong = inspect.filter((p) => /clean|hydro|gdo|chem/i.test(String(p.method_code || ''))
          && String(p.category_code) !== 'service');
        ok('обследование не получает метод чистки', wrong.length === 0,
          'правильно: ' + (inspect.length - wrong.length) + ' из ' + inspect.length
          + (wrong.length ? ' · плохие: ' + wrong.slice(0, 2).map((p) => p.method_code).join(',') : ''));

        // ── МТР: нет склейки разных единиц в одну строку ───────────────
        const mtr = Array.isArray(st.mtr_suggestions) ? st.mtr_suggestions : [];
        let badMtr = 0;
        const seen = new Map();
        mtr.forEach((m) => {
          const k = String(m.name || '').toLowerCase().trim();
          if (!k) return;
          if (seen.has(k)) {
            const prev = seen.get(k);
            if (String(prev.unit || '') !== String(m.unit || '') && !prev.same_name_diff_unit && !m.same_name_diff_unit) badMtr += 1;
          }
          seen.set(k, m);
        });
        ok('МТР: разные единицы не склеены молча', badMtr === 0,
          'МТР строк: ' + mtr.length + ', склеек без пометки: ' + badMtr);
      }
    }

    // ── 2. Заявка канбана: роут ensure-tender ─────────────────────────
    const card = (await pool.query(`
      SELECT c.id, c.entity_kind, c.entity_id, c.owner_user_id, u.login, u.role
        FROM personal_kanban_cards c
        JOIN users u ON u.id = c.owner_user_id
       WHERE c.entity_kind IN ('pre_tender','inbox_application')
         AND c.is_closed = false AND u.is_active
       ORDER BY c.id DESC LIMIT 1`)).rows[0];
    ok('заявка канбана найдена', !!card,
      card ? 'карта #' + card.id + ' (' + card.entity_kind + ')' : 'нет');

    if (card) {
      const token = jwt.sign(
        { id: card.owner_user_id, login: card.login, name: card.login, role: card.role, pinVerified: true },
        SECRET, { expiresIn: '1h' });
      const r = await fetch(BASE + '/api/personal-kanban/cards/' + card.id + '/ensure-tender', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: '{}'
      });
      const d = await r.json().catch(() => null);
      ok('роут ensure-tender отвечает', r.status === 200,
        'status ' + r.status + (d && d.tender_id ? ', tender_id=' + d.tender_id : ''));
      if (d && d.tender_id) {
        const td = (await pool.query(
          'SELECT id, tender_title, customer_name FROM tenders WHERE id = $1', [d.tender_id])).rows[0];
        ok('у созданного тендера есть название работ',
          !!(td && String(td.tender_title || '').trim()),
          td ? '«' + String(td.tender_title).slice(0, 55) + '»' : 'нет');
      }
    }

    await pool.end();
    console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
    process.exitCode = fails ? 1 : 0;
  } catch (e) {
    console.error('FATAL ' + e.message);
    try { await pool.end(); } catch (_) {}
    process.exitCode = 1;
  }
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
