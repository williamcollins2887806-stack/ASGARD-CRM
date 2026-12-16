'use strict';
/**
 * D-560f — гейт на ТРИ дефекта, найденных независимым L3-аудитом 12.12.2026.
 *
 * 1. API выдумывал автора возврата: 16 из 37 счетов без комментария и без
 *    отметок решения получали `returned_by: 'dir'`. Проверяем, что автор либо
 *    подтверждён данными, либо честно `null`, и что API не расходится с БД
 *    ни на одном из 37.
 * 2. Кнопка «Удалить возвращённый счёт» на buh-возвратах вела в 409.
 *    Отдельный гейт: `verify_d560f_delete_2026_12_12.js` (11/11).
 * 3. Кнопка переподачи не рисовалась на buh-возвратах, где `submitted_at IS NULL`,
 *    но `doc_registry_id` заполнен. Проверяем в браузере ровно такой счёт.
 */
const path = require('path');
require('dotenv').config({ path: path.join(process.cwd(), '.env') });
const { chromium } = require('playwright');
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
  console.log('=== A. Автор возврата: API против БД на ВСЕХ возвращённых ===');
  const dbRows = (await pool.query(
    `SELECT id, status, payment_status, dir_comment, payment_comment,
            dir_decided_at, buh_acted_at, submitted_at, doc_registry_id, created_by
       FROM payment_invoices
      WHERE status IN ('rejected','rework') OR payment_status='rework'
      ORDER BY id`)).rows;
  ok('в клоне есть возвращённые', dbRows.length > 0, `${dbRows.length} шт.`);

  const adm = (await pool.query(
    "SELECT id, login, name, role, email FROM users WHERE role='ADMIN' ORDER BY id LIMIT 1")).rows[0];
  const t = tok(adm);
  const resp = await fetch(`${BASE}/api/payment-invoices/returned?limit=500`,
    { headers: { Authorization: 'Bearer ' + t } });
  const api = (await resp.json()).items || [];
  ok('/returned отвечает 200', resp.status === 200, `HTTP ${resp.status}, items=${api.length}`);
  ok('в API столько же, сколько в БД', api.length === dbRows.length,
    `API ${api.length} / БД ${dbRows.length}`);

  const apiById = new Map(api.map((i) => [Number(i.id), i]));
  let fabricated = 0; let lost = 0; const fabIds = []; const lostIds = [];
  for (const r of dbRows) {
    const it = apiById.get(Number(r.id));
    if (!it) continue;
    const hasText = !!String(r.dir_comment || '').trim() || !!String(r.payment_comment || '').trim();
    const hasMark = !!r.dir_decided_at || !!r.buh_acted_at;
    if (it.returned_by && !hasText && !hasMark) { fabricated++; fabIds.push(r.id); }
    if (hasText && !it.return_reason) { lost++; lostIds.push(r.id); }
  }
  ok('НЕТ выдуманного автора (было 16)', fabricated === 0,
    fabricated ? `выдумано на #${fabIds.join(', #')}` : '0 счетов');
  ok('НЕТ потерянной причины', lost === 0,
    lost ? `потеряна на #${lostIds.join(', #')}` : '0 счетов');

  const noAuthor = api.filter((i) => !i.returned_by);
  ok('беспричинные честно помечены is_returned', noAuthor.every((i) => i.is_returned),
    `${noAuthor.length} шт. с by=null`);
  ok('беспричинные: auto_closed ИЛИ явно отправлялись',
    noAuthor.every((i) => i.auto_closed || i.return_reason_missing),
    noAuthor.filter((i) => !i.auto_closed).length + ' отправлявшихся без причины');

  console.log('\n=== B. Совпадение с /api/approval/archive (второй экран) ===');
  const archResp = await fetch(`${BASE}/api/approval/archive?limit=500`,
    { headers: { Authorization: 'Bearer ' + t } });
  if (archResp.status === 200) {
    const arch = (await archResp.json());
    const list = Array.isArray(arch) ? arch : (arch.items || []);
    const archById = new Map(list.map((i) => [Number(i.id), i]));
    let diff = 0; const diffIds = [];
    for (const r of dbRows) {
      const a = archById.get(Number(r.id));
      const b = apiById.get(Number(r.id));
      if (!a || !b) continue;
      if (String(a.returned_by || '') !== String(b.returned_by || '')) { diff++; diffIds.push(r.id); }
    }
    ok('автор в /returned и /approval/archive совпадает', diff === 0,
      diff ? `расхождение на #${diffIds.join(', #')}` : '0 расхождений');
  } else {
    ok('архив доступен', false, `HTTP ${archResp.status}`);
  }

  console.log('\n=== C. Кнопка на buh-возврате без submitted_at (случай аудита) ===');
  const tricky = (await pool.query(
    `SELECT id, created_by, supplier_name, payment_comment
       FROM payment_invoices
      WHERE payment_status='rework' AND status='pending_payment'
        AND submitted_at IS NULL AND doc_registry_id IS NOT NULL
      ORDER BY id LIMIT 1`)).rows[0];
  if (!tricky) {
    ok('такой счёт есть в клоне', false, 'не найден');
  } else {
    ok('такой счёт есть в клоне', true, `#${tricky.id} (${tricky.supplier_name})`);
    const author = (await pool.query(
      'SELECT id, login, name, role, email FROM users WHERE id=$1', [tricky.created_by])).rows[0];
    const ta = tok(author);
    const browser = await chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript((x) => {
      localStorage.setItem('asgard_token', x); localStorage.setItem('auth_token', x);
    }, ta);
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    await page.goto(BASE + '/#/my-procurement', { waitUntil: 'commit', timeout: 60000 });
    await page.waitForTimeout(6000);
    const payTab = page.locator('button, [role=tab], .proc-tab').filter({ hasText: /Счета на оплату/ }).first();
    if (await payTab.count()) { await payTab.click(); await page.waitForTimeout(3500); }
    const retKpi = page.locator('[data-stage="rejected"]').first();
    if (await retKpi.count()) { await retKpi.click(); await page.waitForTimeout(2500); }
    const card = page.locator('.proc-pay-card').filter({ hasText: tricky.supplier_name }).first();
    ok('карточка найдена', (await card.count()) > 0);
    if (await card.count()) { await card.click({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(3000); }
    const text = await page.locator('body').innerText();
    ok('модалка открыта', /Счёт на оплату/i.test(text), text.slice(0, 70).replace(/\n/g, ' | '));
    ok('кнопка «Подать заново» есть (было: «Перейти в очередь оплаты»)',
      (await page.locator('#pi-resubmit').count()) > 0);
    ok('причина бухгалтерии видна', text.includes(tricky.payment_comment),
      String(tricky.payment_comment).slice(0, 60));
    ok('нет ложного «Возвращён директором»', !/Возвращён директором/.test(text));
    ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 2).join(' | ') || '0');
    await page.screenshot({ path: 'tests/reports/d560f-tricky-desktop.png', fullPage: false });
    await browser.close();
  }

  await pool.end();
  console.log('\n──────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(`  ИТОГ: ${fail === 0 ? 'НАХОДКИ АУДИТА ЗАКРЫТЫ' : 'ЕСТЬ ДЕФЕКТЫ'}`);
  process.exit(fail === 0 ? 0 : 1);
})();
