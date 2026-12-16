'use strict';
/**
 * Перепроверка двух FAIL второго верификатора (01.12.2026).
 *
 * FAIL 1: «Заездов 3 → 1» молча снимало visit_id у позиций — ФОТ падал
 *         1 224 000 → 621 000, логистика в 8–9 раз, без предупреждения.
 * FAIL 2: `start-quick` двигал updated_at черновика без правки содержимого —
 *         привлечённый РП «омолаживал» свой черновик и оставался со старой
 *         структурой (2 заезда вместо 3 у хозяина), 3 из 5 прогонов.
 *
 * Запуск: node tests/visits-verifier2-fails-live-clone.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3100';
const TENDER = 2199;
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0; let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' });
  const snaps = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'visits-clone-baseline.json'), 'utf8'));
  const owner = (await pool.query('SELECT id, login, name, role FROM users WHERE id = 3474')).rows[0];
  const collab = (await pool.query("SELECT id, login, name, role FROM users WHERE role='PM' AND id<>3474 ORDER BY id LIMIT 1")).rows[0];
  const mk = (u) => jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true }, SECRET, { expiresIn: '2h' });

  const b = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', userDataDir: path.join(os.tmpdir(), 'pptr-vf2-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1680, height: 1300 });
  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(900);
  const asUser = async (u) => {
    await page.evaluate((t, x) => { localStorage.setItem('asgard_token', t); localStorage.setItem('asgard_user', JSON.stringify(x)); },
      mk(u), { id: u.id, login: u.login, name: u.name, role: u.role });
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 60000 });
    await sleep(900);
  };
  const closeCard = async () => {
    await page.evaluate(() => {
      const btn = document.getElementById('rpExit');
      if (btn) btn.click();
      else if (window.AsgardUI && window.AsgardUI.hideModal) window.AsgardUI.hideModal();
    });
    await sleep(900);
  };
  const openCard = async () => {
    const d = await page.evaluate(async () => {
      const t = localStorage.getItem('asgard_token');
      return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
    });
    await page.evaluate((x) => window.AsgardRpReviewModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
    await sleep(4600);
    return d;
  };

  await asUser(owner);

  // ══ FAIL 1: уменьшение числа заездов с позициями ═══════════════════════
  console.log('\n── FAIL 1: «Заездов 3 → 1» не теряет позиции молча ──');
  const base1 = JSON.parse(snaps[String(TENDER)]);
  base1.visit_plan = { mode: 'visits', trip_count: 3, confirmed_by: 'rp', unconfirmed: false, source: 'rp',
    visits: [
      { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
      { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' },
      { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20' }
    ] };
  base1.trip_count = 3;
  base1.analysis_crew = { source: 'rp', locked_by_rp: true,
    roles: [{ role_code: 'worker', count: 1 }],
    visits: [
      { id: 'v1', label: 'март', roles: [{ role_code: 'worker', count: 1 }] },
      { id: 'v2', label: 'апрель', roles: [{ role_code: 'worker', count: 3 }] },
      { id: 'v3', label: 'май', roles: [{ role_code: 'worker', count: 6 }] }
    ] };
  base1.dv_positions = [
    { id: 'p1', name: 'Апрельская', volume: 10, unit: 'шт', mh: 100, visit_id: 'v2' },
    { id: 'p2', name: 'Майская', volume: 10, unit: 'шт', mh: 100, visit_id: 'v3' }
  ];
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE tender_id=$2', [JSON.stringify(base1), TENDER]);
  await openCard();

  // Ставим «Заездов = 1» — там две привязанные позиции.
  await page.evaluate(() => {
    const el = document.querySelector('[data-tech="schedule.trip_count"]');
    if (el) { el.value = '1'; el.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(3400);
  const after1 = await page.evaluate(() => ({
    toasts: Array.from(document.querySelectorAll('[class*="toast"]')).map((t) => t.innerText.replace(/\s+/g, ' ')),
    tripField: (() => { const el = document.querySelector('[data-tech="schedule.trip_count"]'); return el ? el.value : null; })(),
    rows: document.querySelectorAll('[data-rp-visit-root] [data-rp-visit-idx]').length
  }));
  const saved1 = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0].report_json;
  const vv1 = (saved1.visit_plan && saved1.visit_plan.visits) || [];
  const linked = (saved1.dv_positions || []).filter((p) => p && p.visit_id).length;
  console.log('  после «3 → 1»: строк=' + vv1.length + ', привязок=' + linked + ', поле=' + after1.tripField);
  console.log('  тосты: ' + JSON.stringify(after1.toasts.filter(Boolean)));
  ok('число заездов не уменьшилось (отказ)', vv1.length === 3, 'строк: ' + vv1.length);
  ok('привязки позиций целы', linked === 2, 'привязок: ' + linked);
  ok('РП увидел причину отказа', after1.toasts.some((t) => /позиц|перенесите|нельзя/i.test(t)),
    JSON.stringify(after1.toasts.filter(Boolean).slice(0, 2)));

  // А без позиций в хвосте — уменьшение проходит.
  // Карточку закрываем С САВОМ, иначе flushSaveNow допишет прежнее состояние
  // (3 заезда) и перезапишет подготовленные данные — проверка падала на своём
  // же следе, а не на продукте.
  await closeCard();
  // ── Второй сценарий: уменьшение БЕЗ работы в хвосте ──────────────────
  // Ставим данные напрямую в БД и заходим с чистым браузером (без
  // localStorage-страховки), иначе тест поднимает чужое состояние. Новая
  // вкладка — самый надёжный способ: никакого кеша от предыдущего шага.
  const base1b = JSON.parse(JSON.stringify(base1));
  base1b.dv_positions = [{ id: 'p1', name: 'Мартовская', volume: 10, unit: 'шт', mh: 100, visit_id: 'v1' }];
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE tender_id=$2', [JSON.stringify(base1b), TENDER]);

  const page2 = await b.newPage();
  await page2.setViewport({ width: 1680, height: 1300 });
  await page2.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1000);
  await page2.evaluate((t, u) => { localStorage.clear(); localStorage.setItem('asgard_token', t); localStorage.setItem('asgard_user', JSON.stringify(u)); },
    mk(owner), { id: owner.id, login: owner.login, name: owner.name, role: owner.role });
  await page2.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page2.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 60000 });
  await sleep(1200);
  const d1b = await page2.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });
  await page2.evaluate((x) => window.AsgardRpReviewModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d1b);
  await sleep(4600);
  const beforeCut = await page2.evaluate(() => document.querySelectorAll('[data-rp-visit-root] [data-rp-visit-idx]').length);
  await page2.evaluate(() => {
    const el = document.querySelector('[data-tech="schedule.trip_count"]');
    if (!el) return;
    el.focus();
    el.value = '1';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(4000);
  const saved1b = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0].report_json;
  const vv1b = (saved1b.visit_plan && saved1b.visit_plan.visits) || [];
  console.log('  до среза: ' + beforeCut + ' строк, после: ' + vv1b.length
    + ', привязок: ' + ((saved1b.dv_positions || []).filter((p) => p && p.visit_id).length));
  ok('без работы в хвосте уменьшение работает', vv1b.length === 1, 'строк: ' + vv1b.length);
  await page2.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
  await sleep(900);
  await page2.close();

  // ══ FAIL 2: start-quick не двигает updated_at без правки ═══════════════
  console.log('\n── FAIL 2: start-quick не «омолаживает» черновик ──');
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = $1', [TENDER]);
  await pool.query('UPDATE tender_rp_review_collaborators SET revoked_at = NULL WHERE tender_id=$1 AND pm_user_id=$2', [TENDER, collab.id]);
  const base2 = JSON.parse(snaps[String(TENDER)]);
  base2.visit_plan = { mode: 'visits', trip_count: 3, confirmed_by: 'rp', unconfirmed: false, source: 'rp',
    visits: [
      { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
      { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' },
      { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20' }
    ] };
  base2.trip_count = 3;
  await pool.query("UPDATE tender_rp_reviews SET report_json=$1::jsonb, updated_at=NOW() WHERE tender_id=$2", [JSON.stringify(base2), TENDER]);
  // Черновик участника со старой структурой (2 заезда), сохранён раньше.
  const old = new Date(Date.now() - 3600e3).toISOString();
  await pool.query(`INSERT INTO tender_rp_review_participant_drafts
    (review_id,tender_id,author_user_id,phase,draft_json,status,created_at,updated_at)
    VALUES ((SELECT id FROM tender_rp_reviews WHERE tender_id=$1),$1,$2,'analysis',$3::jsonb,'working',$4::timestamptz,$4::timestamptz)`,
    [TENDER, collab.id, JSON.stringify({ visit_plan: { mode: 'visits', trip_count: 2, visits: [
      { id: 'v1', label: 'старый март', period_start: '2027-03-01', period_end: '2027-03-20' },
      { id: 'v2', label: 'старый апрель', period_start: '2027-04-01', period_end: '2027-04-20' }
    ] } }), old]);

  const tok = mk(collab);
  const before = (await pool.query('SELECT updated_at FROM tender_rp_review_participant_drafts WHERE tender_id=$1 AND author_user_id=$2', [TENDER, collab.id])).rows[0].updated_at;
  // Служебный вызов, который карточка делает на каждом открытии.
  const sq = await fetch(BASE + '/api/tenders/2199/rp-review/start-quick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok },
    body: JSON.stringify({ phase: 'analysis' })
  });
  ok('start-quick отвечает 200', sq.status === 200, 'status ' + sq.status);
  await sleep(600);
  const after = (await pool.query('SELECT updated_at FROM tender_rp_review_participant_drafts WHERE tender_id=$1 AND author_user_id=$2', [TENDER, collab.id])).rows[0].updated_at;
  const deltaMs = Math.abs(new Date(after).getTime() - new Date(before).getTime());
  console.log('  updated_at: ' + new Date(before).toISOString() + ' → ' + new Date(after).toISOString()
    + ' (Δ ' + Math.round(deltaMs / 1000) + ' c)');
  ok('start-quick НЕ сдвинул дату черновика', deltaMs < 2000, 'Δ ' + Math.round(deltaMs) + ' мс');

  // Привлечённый открывает карточку и обязан увидеть 3 заезда хозяина.
  await asUser(collab);
  const d2 = await openCard();
  const rows2 = await page.evaluate(() => document.querySelectorAll('[data-rp-visit-root] [data-rp-visit-idx]').length);
  const dates2 = await page.evaluate(() => Array.from(document.querySelectorAll('[data-rp-visit-start]')).map((e) => e.value));
  const draftAfter = (await pool.query('SELECT updated_at FROM tender_rp_review_participant_drafts WHERE tender_id=$1 AND author_user_id=$2', [TENDER, collab.id])).rows[0];
  console.log('  привлечённый: строк=' + rows2 + ', даты=' + JSON.stringify(dates2));
  console.log('  дата его черновика после открытия: ' + new Date(draftAfter.updated_at).toISOString());
  ok('привлечённый видит 3 заезда хозяина (а не 2 из старого черновика)', rows2 === 3,
    'строк: ' + rows2);
  ok('видит дату хозяина (май)', dates2.includes('2027-05-01'), JSON.stringify(dates2));
  // ── Черновик обновится его ПРАВКОЙ, а не открытием ────────────────────
  // Пока участник ничего не менял, его черновик законно хранит старое (2):
  // это его прошлая работа, а не структура карточки. Карточка при этом
  // показывает 3 заезда хозяина (проверено выше) — считать он будет по ним.
  // Проверяем: как только он трогает заезд, в черновик едет СВЕЖАЯ структура.
  await page.evaluate(() => {
    const s = document.querySelector('[data-rp-visit-start="2"]');
    if (s) { s.value = '2027-06-01'; s.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(3400);
  const draftJsonNow = (await pool.query(
    'SELECT draft_json, updated_at FROM tender_rp_review_participant_drafts WHERE tender_id=$1 AND author_user_id=$2',
    [TENDER, collab.id])).rows[0];
  const draftVisits = (draftJsonNow && draftJsonNow.draft_json
    && draftJsonNow.draft_json.visit_plan && draftJsonNow.draft_json.visit_plan.visits) || [];
  const ageSec = Math.round((Date.now() - new Date(draftJsonNow.updated_at).getTime()) / 1000);
  console.log('  после его правки: в черновике ' + draftVisits.length + ' заездов, возраст ' + ageSec + ' c');
  ok('его правка сохранила СВЕЖУЮ структуру (3 заезда)', draftVisits.length === 3,
    'строк в черновике: ' + draftVisits.length);
  ok('черновик обновился его действием', ageSec < 120, ageSec + ' c');

  await closeCard();
  for (const [id, json] of Object.entries(snaps)) {
    await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE tender_id=$2', [json, Number(id)]);
  }
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id=$1', [TENDER]);
  await b.close();
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message + '\n' + String(e.stack).split('\n').slice(1, 4).join('\n')); process.exit(1); });
