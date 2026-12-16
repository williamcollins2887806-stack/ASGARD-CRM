'use strict';
/**
 * ЖИВОЙ прогон: привлечённый РП (collab) видит новый контур и работает так же.
 *
 * Проверяем требование (01.12.2026): «дежурный РП привлекает другого — тот
 * видит новый контур и может работать на 100%, просто финализировать не может».
 *
 * Что делает тест:
 *   1. Приглашает второго РП в отчёт #2199 через API (как кнопка «Привлечь»).
 *   2. Заходит под ним и открывает карточку.
 *   3. Проверяет: контур доступен (даты, бригада, + заезд, ×), а не read-only.
 *   4. Ручные действия пишутся в ЕГО ЧЕРНОВИК, а не в общий отчёт.
 *   5. Видит ли он данные, которые уже сделал хозяин (не пустую карточку).
 *   6. Не может финализировать (нет кнопки/доступа).
 *
 * Запуск: node tests/visits-collab-live-clone.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3100';
const TENDER = 2199;
const OUT = 'C:\\Users\\Nikita-ASGARD\\ASGARD-CRM\\tests\\screenshots\\visits-clone';
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' });
  fs.mkdirSync(OUT, { recursive: true });

  const owner = (await pool.query('SELECT id, login, name, role FROM users WHERE id = 3474')).rows[0];
  const collab = (await pool.query("SELECT id, login, name, role FROM users WHERE role = 'PM' AND id <> 3474 ORDER BY id LIMIT 1")).rows[0];
  ok('есть второй РП для привлечения', !!collab, collab && collab.login);
  if (!collab) { await pool.end(); return; }

  // Карточка хозяина с уже готовым графиком: привлечённый обязан это увидеть.
  const snapFile = path.join(__dirname, 'fixtures', 'visits-clone-baseline.json');
  const snaps = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
  const base = JSON.parse(snaps[String(TENDER)]);
  base.visit_plan = {
    mode: 'visits', trip_count: 2, confirmed_by: 'rp', unconfirmed: false, source: 'rp',
    visits: [
      { id: 'v1', label: 'март (сделал хозяин)', period_start: '2027-03-01', period_end: '2027-03-20' },
      { id: 'v2', label: 'апрель (сделал хозяин)', period_start: '2027-04-01', period_end: '2027-04-20' }
    ]
  };
  base.trip_count = 2;
  base.analysis_crew = {
    source: 'rp', locked_by_rp: true,
    roles: [{ role_code: 'worker', role: 'Слесарь', count: 2 }],
    visits: [{ id: 'v1', label: 'март (сделал хозяин)', roles: [{ role_code: 'worker', count: 3 }] }]
  };
  await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2',
    [JSON.stringify(base), TENDER]);
  // Чистим прежние черновики, чтобы стартовать с нуля.
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = $1', [TENDER]);
  // ── Приглашение перевыпустить (01.12.2026) ────────────────────────────
  // Предыдущий прогон отзывает его, и без этого РП идёт как посторонний:
  // правка не уходит в черновик, проверки падают на setup.
  await pool.query(
    'UPDATE tender_rp_review_collaborators SET revoked_at = NULL, invited_at = NOW() '
    + 'WHERE tender_id = $1 AND pm_user_id = $2', [TENDER, collab.id]);
  // localStorage чистим перед стартом: страховка предыдущего прогона иначе
  // поднимает старую структуру и тест читает свой же след.
  await pool.query("UPDATE tender_rp_reviews SET updated_at = NOW() WHERE tender_id = $1", [TENDER]);

  const ownerTok = jwt.sign({ id: owner.id, login: owner.login, name: owner.name, role: owner.role, pinVerified: true }, SECRET, { expiresIn: '2h' });
  const collabTok = jwt.sign({ id: collab.id, login: collab.login, name: collab.name, role: collab.role, pinVerified: true }, SECRET, { expiresIn: '2h' });

  const browser = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', userDataDir: path.join(os.tmpdir(), 'pptr-collab-' + Date.now()), args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1680, height: 1400 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  const loginAs = async (tok, user) => {
    await page.evaluate((t, u) => {
      // ── Чистим локальную страховку при смене пользователя (01.12.2026) ──
      // Иначе localStorage предыдущего прогона поднимает свою структуру, и
      // тест проверяет след, а не продукт. В жизни у каждого свой браузер,
      // но страховка обязана сверяться с версией отчёта — это ниже.
      Object.keys(localStorage).forEach((k) => {
        if (/rp[_-]?(review|stash|draft)/i.test(k)) localStorage.removeItem(k);
      });
      localStorage.setItem('asgard_token', t);
      localStorage.setItem('asgard_user', JSON.stringify(u));
    }, tok, { id: user.id, login: user.login, name: user.name, role: user.role });
  };

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1000);
  await loginAs(ownerTok, owner);
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 60000 });
  await sleep(1200);

  // ── 1. Хозяин приглашает второго РП (тот же роут, что кнопка) ─────────
  const invite = await page.evaluate(async (payload) => {
    const t = localStorage.getItem('asgard_token');
    const r = await fetch('/api/tenders/2199/rp-review/invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t },
      body: JSON.stringify(payload)
    });
    return { status: r.status, body: (await r.text()).slice(0, 240) };
  }, { pm_user_id: collab.id });
  ok('приглашение второго РП прошло', invite.status === 200, 'status ' + invite.status + ' ' + invite.body.slice(0, 100));

  // ── 2. Привлечённый открывает карточку ───────────────────────────────
  await loginAs(collabTok, collab);
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 60000 });
  await sleep(1200);

  const d = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });
  console.log('  флаги collab: is_final_owner=' + d.is_final_owner
    + ', can_finalize=' + d.can_finalize
    + ', final_owner_user_id=' + d.final_owner_user_id
    + ', my_draft=' + (d.my_draft ? 'есть' : 'нет'));
  ok('привлечённый не финальный хозяин', d.is_final_owner === false, 'is_final_owner=' + d.is_final_owner);
  ok('привлечённому запрещено финализировать', d.can_finalize === false, 'can_finalize=' + d.can_finalize);

  await page.evaluate((x) => window.AsgardRpReviewModal.open(
    Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
  await sleep(4800);

  // ── 3. Видит ли он уже сделанный график хозяина ──────────────────────
  const seen = await page.evaluate(() => {
    const root = document.querySelector('[data-rp-visit-root]');
    if (!root) return null;
    return {
      rows: root.querySelectorAll('[data-rp-visit-idx]').length,
      text: (root.innerText || '').replace(/\s+/g, ' ').slice(0, 240),
      dates: root.querySelectorAll('[data-rp-visit-start]').length,
      add: !!root.querySelector('[data-rp-visit-add]'),
      del: root.querySelectorAll('[data-rp-visit-del]').length,
      crew: root.querySelectorAll('[data-rp-visit-crew]').length,
      locked: document.querySelector('[data-rp-visit-root]').closest('.rp-review-modal')
        ? null : null
    };
  });
  ok('привлечённый видит график хозяина (2 заезда)', !!seen && seen.rows === 2,
    seen ? String(seen.rows) : 'нет блока');
  // Даты живут в value полей, а не в тексте: innerText их не покажет.
  const seenDates = await page.evaluate(() => Array.from(
    document.querySelectorAll('[data-rp-visit-start]')).map((el) => el.value));
  ok('видит даты, которые сделал хозяин', seenDates.includes('2027-03-01')
    && seenDates.includes('2027-04-01'), JSON.stringify(seenDates));

  // ── 4. Контур редактирования доступен (не read-only) ─────────────────
  ok('видны поля дат (правится, а не картинка)', !!seen && seen.dates >= 2,
    seen ? String(seen.dates) : '');
  ok('видна кнопка «Добавить заезд»', !!seen && seen.add);
  ok('видны кнопки удаления заезда', !!seen && seen.del >= 1, String(seen && seen.del));
  ok('видна кнопка бригады заезда', !!seen && seen.crew >= 1, String(seen && seen.crew));

  // ── 5. Он реально работает: добавляет заезд и правит даты ────────────
  await page.evaluate(() => { const b = document.querySelector('[data-rp-visit-add]'); if (b) b.click(); });
  await sleep(2600);
  const afterAdd = await page.evaluate(() =>
    document.querySelectorAll('[data-rp-visit-root] [data-rp-visit-idx]').length);
  ok('привлечённый добавил заезд', afterAdd === 3, 'строк: ' + afterAdd);

  await page.evaluate(() => {
    const s = document.querySelector('[data-rp-visit-start="2"]');
    const e = document.querySelector('[data-rp-visit-end="2"]');
    if (s) { s.value = '2027-06-01'; s.dispatchEvent(new Event('change', { bubbles: true })); }
    if (e) { e.value = '2027-06-15'; e.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(3000);

  // ── 6. Правки ушли в ЕГО ЧЕРНОВИК, а не в общий отчёт ────────────────
  const ownerRj = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id = $1', [TENDER])).rows[0].report_json;
  const draftRow = (await pool.query(
    'SELECT author_user_id, draft_json FROM tender_rp_review_participant_drafts WHERE tender_id = $1 AND author_user_id = $2 ORDER BY id DESC LIMIT 1',
    [TENDER, collab.id])).rows[0];
  ok('черновик привлечённого создан', !!draftRow, draftRow ? 'author ' + draftRow.author_user_id : 'нет');
  const draft = draftRow ? draftRow.draft_json : null;
  const dv = (draft && draft.visit_plan && Array.isArray(draft.visit_plan.visits)) ? draft.visit_plan.visits : [];
  ok('его правка заезда лежит в ЧЕРНОВИКЕ', dv.length === 3, 'заездов в черновике: ' + dv.length);
  const ov = (ownerRj.visit_plan && Array.isArray(ownerRj.visit_plan.visits)) ? ownerRj.visit_plan.visits : [];
  ok('общий отчёт хозяина не тронут', ov.length === 2, 'заездов у хозяина: ' + ov.length);
  ok('в черновике есть его дата', JSON.stringify(dv).includes('2027-06-01'),
    JSON.stringify(dv).slice(0, 180));

  // ── 7. Финализировать не может ───────────────────────────────────────
  const fin = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    const r = await fetch('/api/tenders/2199/rp-review', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t },
      body: JSON.stringify({ mode: 'analysis', report_json: { decision: 'submit' }, decision: 'submit', is_final: true })
    });
    return { status: r.status, body: (await r.text()).slice(0, 200) };
  });
  const finalState = (await pool.query('SELECT is_final FROM tender_rp_reviews WHERE tender_id = $1', [TENDER])).rows[0];
  ok('отчёт не стал финальным от его действий', finalState.is_final === false, 'is_final=' + finalState.is_final);

  // ── 8. Хозяин видит его черновик и может влить ────────────────────────
  await loginAs(ownerTok, owner);
  const ownerSees = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    const r = await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
    return {
      team: r.team_drafts ? r.team_drafts.length : 0,
      summary: r.team_summary || null
    };
  });
  ok('хозяин видит черновик привлечённого', ownerSees.team >= 1,
    'черновиков в команде: ' + ownerSees.team);

  const shotEl = await page.$('[data-rp-visit-root]');
  if (shotEl) {
    await shotEl.evaluate((n) => n.scrollIntoView({ block: 'center' }));
    await sleep(500);
    await shotEl.screenshot({ path: path.join(OUT, 'shot-collab-view.png') });
  }

  const realErrs = errs.filter((e) => !/favicon|manifest|sw\.js|net::ERR_|401|Failed to load resource/i.test(e));
  ok('нет JS-ошибок у привлечённого', realErrs.length === 0, realErrs.slice(0, 2).join(' | '));

  // ── Уборка ────────────────────────────────────────────────────────────
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = $1', [TENDER]);
  await pool.query("UPDATE tender_rp_review_collaborators SET revoked_at = NOW() WHERE tender_id = $1 AND pm_user_id = $2 AND revoked_at IS NULL", [TENDER, collab.id]);
  await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2', [snaps[String(TENDER)], TENDER]);

  await browser.close();
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message + '\n' + String(e.stack).split('\n').slice(1, 4).join('\n')); process.exit(1); });
