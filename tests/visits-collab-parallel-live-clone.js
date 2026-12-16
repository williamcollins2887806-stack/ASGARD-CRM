'use strict';
/**
 * Параллельная работа: хозяин и привлечённый одновременно.
 *
 * Сценарий, который в жизни бывает каждый день:
 *   1. Привлечённый открыл карточку, когда заездов не было (или было 1).
 *   2. Хозяин за это время сделал 3 заезда с датами и бригадой.
 *   3. Привлечённый открывает карточку снова — видит ли он работу хозяина,
 *      или его старый черновик «замораживает» карточку на прежнем состоянии?
 *
 * Это ключевой риск «работает на 100%, как основной»: если он не видит
 * свежие данные, он посчитает по устаревшим.
 *
 * Запуск: node tests/visits-collab-parallel-live-clone.js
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
  const owner = (await pool.query('SELECT id, login, name, role FROM users WHERE id = 3474')).rows[0];
  const collab = (await pool.query("SELECT id, login, name, role FROM users WHERE role='PM' AND id<>3474 ORDER BY id LIMIT 1")).rows[0];
  const snapFile = path.join(__dirname, 'fixtures', 'visits-clone-baseline.json');
  const snaps = JSON.parse(fs.readFileSync(snapFile, 'utf8'));

  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = $1', [TENDER]);
  // Старт: у хозяина ОДИН заезд.
  const base = JSON.parse(snaps[String(TENDER)]);
  base.visit_plan = { mode: 'continuous', trip_count: 1, confirmed_by: 'rp', unconfirmed: false, source: 'rp',
    visits: [{ id: 'v1', label: 'стартовый', period_start: '2027-03-01', period_end: '2027-03-10' }] };
  base.trip_count = 1;
  await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2', [JSON.stringify(base), TENDER]);

  // ── Приглашение обязательно перевыпустить ─────────────────────────────
  // Предыдущий прогон отозвал его (`revoked_at`), и без этого тест шёл под
  // РП, которого в команде нет: правка не уходила в черновик, и шаг
  // «черновик появился» падал на setup, а не на продукте.
  await pool.query(
    'UPDATE tender_rp_review_collaborators SET revoked_at = NULL, invited_at = NOW() '
    + 'WHERE tender_id = $1 AND pm_user_id = $2', [TENDER, collab.id]);
  const has = (await pool.query(
    'SELECT 1 FROM tender_rp_review_collaborators WHERE tender_id = $1 AND pm_user_id = $2',
    [TENDER, collab.id])).rows.length > 0;
  if (!has) {
    await pool.query(
      'INSERT INTO tender_rp_review_collaborators (review_id, tender_id, pm_user_id, invited_by_user_id, invited_at) '
      + 'SELECT id, tender_id, $2, $3, NOW() FROM tender_rp_reviews WHERE tender_id = $1',
      [TENDER, collab.id, owner.id]);
  }
  const mk = (u) => jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true }, SECRET, { expiresIn: '2h' });
  const b = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', userDataDir: path.join(os.tmpdir(), 'pptr-par-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1680, height: 1400 });
  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1000);
  const asUser = async (u) => {
    await page.evaluate((t, x) => { localStorage.setItem('asgard_token', t); localStorage.setItem('asgard_user', JSON.stringify(x)); },
      mk(u), { id: u.id, login: u.login, name: u.name, role: u.role });
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 60000 });
    await sleep(1000);
  };
  const open = async () => {
    const d = await page.evaluate(async () => {
      const t = localStorage.getItem('asgard_token');
      return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
    });
    await page.evaluate((x) => window.AsgardRpReviewModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
    await sleep(4500);
    return d;
  };
  const rows = () => page.evaluate(() => document.querySelectorAll('[data-rp-visit-root] [data-rp-visit-idx]').length);
  const dates = () => page.evaluate(() => Array.from(document.querySelectorAll('[data-rp-visit-start]')).map((e) => e.value));
  const close = async () => {
    // Закрываем реальной кнопкой `#rpExit`, а не несуществующим классом:
    // иначе модалка остаётся в DOM, следующее открытие добавляет вторую, и
    // проверки читают строки сразу двух карточек (7 вместо 3).
    await page.evaluate(() => {
      const btn = document.getElementById('rpExit');
      if (btn) btn.click();
      else if (window.AsgardUI && window.AsgardUI.hideModal) window.AsgardUI.hideModal();
    });
    await sleep(1000);
  };

  // ── Привлечённый открыл первым и что-то сделал (создал черновик) ─────
  await asUser(collab);
  await open();
  const rowsCollab1 = await rows();
  console.log('  привлечённый видит на старте: ' + rowsCollab1 + ' заезд(ов)');
  // Он меняет дату — это создаёт его черновик.
  await page.evaluate(() => {
    const s = document.querySelector('[data-rp-visit-start="0"]');
    if (s) { s.value = '2027-03-05'; s.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(3000);
  const draft1 = (await pool.query('SELECT draft_json FROM tender_rp_review_participant_drafts WHERE tender_id=$1 AND author_user_id=$2 ORDER BY id DESC LIMIT 1', [TENDER, collab.id])).rows[0];
  ok('черновик привлечённого появился', !!draft1, draft1 ? 'есть' : 'нет');
  // ── Черновик обязан стать СТАРШЕ работы хозяина (01.12.2026) ──────────
  // `saveBlocksSilently` ждёт 1.5 с тишины; без явной паузы черновик мог
  // сохраниться ПОСЛЕ хозяйской правки, и проверка «свежее главнее» падала
  // на таймингах теста, а не на продукте. Отодвигаем его в прошлое — это
  // ровно та ситуация, которую проверяем.
  await pool.query(
    "UPDATE tender_rp_review_participant_drafts SET updated_at = NOW() - INTERVAL '38 minutes' "
    + 'WHERE tender_id = $1 AND author_user_id = $2', [TENDER, collab.id]);
  await close();

  // ── Хозяин за это время сделал 3 заезда ──────────────────────────────
  await asUser(owner);
  await open();
  await page.evaluate(() => {
    const el = document.querySelector('[data-tech="schedule.trip_count"]');
    if (el) { el.value = '3'; el.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(3200);
  await page.evaluate(() => {
    const s2 = document.querySelector('[data-rp-visit-start="1"]');
    const e2 = document.querySelector('[data-rp-visit-end="1"]');
    if (s2) { s2.value = '2027-04-01'; s2.dispatchEvent(new Event('change', { bubbles: true })); }
    if (e2) { e2.value = '2027-04-20'; e2.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(3000);
  const ownerRj = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0].report_json;
  const ownerVisits = (ownerRj.visit_plan && ownerRj.visit_plan.visits) || [];
  console.log('  хозяин сделал: ' + ownerVisits.length + ' заездов, trip_count=' + ownerRj.visit_plan.trip_count);
  ok('хозяин сохранил 3 заезда', ownerVisits.length === 3, 'заездов: ' + ownerVisits.length);
  await close();

  // ── Привлечённый открывает снова ─────────────────────────────────────
  await asUser(collab);
  const d2 = await open();
  const rowsCollab2 = await rows();
  const dts2 = await dates();
  console.log('  привлечённый после работы хозяина: ' + rowsCollab2 + ' заезд(ов), даты ' + JSON.stringify(dts2));
  ok('привлечённый видит СВЕЖИЕ заезды хозяина (3)', rowsCollab2 === 3,
    'у него: ' + rowsCollab2 + ', у хозяина: ' + ownerVisits.length);
  ok('видит дату, которую поставил хозяин (апрель)', dts2.includes('2027-04-01'), JSON.stringify(dts2));

  const team = (d2.team_drafts || []).length;
  console.log('  черновиков в команде: ' + team + ', my_draft: ' + (d2.my_draft ? 'есть' : 'нет'));

  await close();
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = $1', [TENDER]);
  await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2', [snaps[String(TENDER)], TENDER]);
  await b.close();
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
