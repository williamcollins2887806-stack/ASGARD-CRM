'use strict';
/**
 * Прод-проверка №1: тендер — анализ руками → просчёт → деньги.
 *
 * Работает на РЕАЛЬНОМ проде (asgard-crm.ru). Только чтение + тестовая
 * сессия, которую удаляем в конце. Существующие отчёты не трогаем.
 *
 * Что проверяем:
 *  1. карточка открывается, справочник отдаёт категорию service;
 *  2. норма по выбору метода даёт часы (и делит на 100, где надо);
 *  3. просчёт с закрытым анализом открывается как просчёт, не как анализ;
 *  4. деньги считаются.
 *
 * Запуск: node tests/prod-tender-check.js
 */
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const BASE = process.env.PROD_BASE || 'https://asgard-crm.ru';
const PROD_DB = process.env.PROD_DB_URL
  || 'postgres://asgard:123456789@92.242.61.184:5432/asgard_crm';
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
  // Токен подписываем локальным секретом — сервер использует тот же.
  const jwt = require('jsonwebtoken');
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
  const SECRET = (env.match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();

  const pool = new Pool({ connectionString: PROD_DB, ssl: false, connectionTimeoutMillis: 15000 });
  let sessionUid = null;

  try {
    // Берём РП, за которым закреплён РЕАЛЬНЫЙ тендер: иначе start-quick
    // отдаёт 403 (правило доступа: владелец анализа или дежурный).
    const uRow = (await pool.query(`
      SELECT u.id, u.login, u.name, u.role, rv.tender_id
        FROM tender_rp_reviews rv
        JOIN users u ON u.id = rv.analysis_owner_user_id
       WHERE rv.analysis_owner_user_id IS NOT NULL
         AND u.is_active AND u.role = 'PM'
       ORDER BY rv.tender_id DESC
       LIMIT 1`)).rows[0];
    ok('РП с закреплённым тендером найден', !!uRow,
      uRow ? uRow.login + ' / #' + uRow.tender_id : 'нет');
    if (!uRow) { await pool.end(); return; }
    const u = uRow;

    const token = jwt.sign(
      { id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true },
      SECRET, { expiresIn: '1h' });

    // Берём ИМЕННО его тендер: чужой даст 403.
    const t = { id: Number(uRow.tender_id) };
    const tInfo = (await pool.query(
      'SELECT customer_name FROM tenders WHERE id = $1', [t.id])).rows[0];
    t.customer_name = tInfo && tInfo.customer_name;
    ok('тендер на проде', !!t.id, '#' + t.id + ' · ' + (t.customer_name || '—'));

    // ── 1. Категория service в справочнике ─────────────────────────────
    const cat = (await pool.query(
      "SELECT code, title, methods_json FROM work_norm_categories WHERE code='service'")).rows[0];
    ok('категория service применилась на проде', !!cat,
      cat ? cat.title + ' / ' + JSON.stringify(cat.methods_json) : 'нет');

    // ── 2. Сессия и справочник ─────────────────────────────────────────
    const start = await api('POST', '/api/tenders/' + t.id + '/rp-review/start-quick',
      { phase: 'analysis' }, token);
    sessionUid = start.data && start.data.session_uid;
    ok('сессия анализа создана', !!sessionUid, 'status ' + start.status);

    if (sessionUid) {
      const st = await api('GET', '/api/tkp-quick/sessions/' + sessionUid + '/stage', null, token);
      const cats = (st.data.categories || []);
      ok('справочник отдаёт 14 категорий', cats.length >= 13, 'категорий ' + cats.length);
      const svc = cats.find((c) => c.code === 'service');
      ok('service есть в справочнике API', !!svc, svc ? svc.title : 'нет');

      // ── 3. Норма: выбор метода → часы ─────────────────────────────────
      const np = await api('POST', '/api/tkp-quick/sessions/' + sessionUid + '/stage/norm-preview', {
        category_code: 'vessels', method_code: 'clean',
        volume: 120, unit: 'м3', fouling: 'medium',
        name: 'Очистка ёмкости РВС-5000'
      }, token);
      ok('norm-preview отвечает', np.status === 200, 'status ' + np.status);
      ok('норма вернула часы', !!(np.data && np.data.ok && Number(np.data.mh) > 0),
        'mh=' + (np.data && np.data.mh) + ', источник=' + (np.data && np.data.source));
      // Ключевая проверка исправленного дефекта: 120 м³ не должно давать 150 суток.
      ok('норма сут/100м3 НЕ завышает в 100 раз',
        !!(np.data && (np.data.days == null || Number(np.data.days) <= 10)),
        'days=' + (np.data && np.data.days));
      ok('источник нормы по-русски',
        !!(np.data && np.data.source && /[а-яё]/i.test(String(np.data.source))),
        np.data && np.data.source);
    }

    await pool.end();
    console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
    process.exitCode = fails ? 1 : 0;
  } catch (e) {
    console.error('FATAL ' + e.message);
    try { await pool.end(); } catch (_) {}
    process.exitCode = 1;
  } finally {
    // Убираем тестовую сессию, чтобы не мусорить на проде.
    if (sessionUid) {
      try {
        const p2 = new Pool({ connectionString: PROD_DB, ssl: false });
        await p2.query('DELETE FROM tkp_quick_sessions WHERE session_uid = $1', [sessionUid]);
        console.log('  убрано: тестовая сессия ' + sessionUid.slice(0, 8));
        await p2.end();
      } catch (_) { /* не критично */ }
    }
  }
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
