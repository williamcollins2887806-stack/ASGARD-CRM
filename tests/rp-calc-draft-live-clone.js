'use strict';
/**
 * Живая проверка: соисполнитель сохраняет просчёт в свой черновик.
 *
 * Инцидент 02.12.2026: `API is not defined` в saveAsDraft — черновик Дениса
 * на #2215 остался `{}`. Проверяем, что теперь сохранение проходит и данные
 * реально ложатся в `tender_rp_review_participant_drafts`.
 *
 * Запуск: node tests/rp-calc-draft-live-clone.js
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
  // Владелец — 3474, привлечённый — 3462 (как Денис на проде).
  const owner = (await pool.query('SELECT id, login, name, role FROM users WHERE id = 3474')).rows[0];
  const collab = (await pool.query("SELECT id, login, name, role FROM users WHERE id = 3462")).rows[0];

  // Чистим и выдаём приглашение.
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = $1', [TENDER]);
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
  // Карточка в фазе просчёта — с данными, чтобы расчёт был осмысленным.
  const base = JSON.parse(snaps[String(TENDER)]);
  base.analysis_snapshot = base.analysis_snapshot || { decision: 'submit' };
  // Без объёмов/бригады движок честно не считает (`hasDataToCount` → false),
  // и сметы в черновике не будет. Даём состав — как у реального просчёта.
  base.analysis_crew = base.analysis_crew || {
    source: 'rp', locked_by_rp: true,
    roles: [{ role_code: 'worker', role: 'Слесарь', count: 3 }],
    work_days: 10, shifts_per_day: 1, shift_hours: 12
  };
  base.dv_positions = (Array.isArray(base.dv_positions) && base.dv_positions.length)
    ? base.dv_positions
    : [{ id: 'p1', name: 'Промывка контура', volume: 100, unit: 'м2', mh: 800, labor_mode: 'hours' }];
  await pool.query(
    "UPDATE tender_rp_reviews SET report_json=$1::jsonb, analysis_finalized_at = COALESCE(analysis_finalized_at, NOW()), updated_at=NOW() WHERE tender_id=$2",
    [JSON.stringify(base), TENDER]);

  const mk = (u) => jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true }, SECRET, { expiresIn: '2h' });
  const b = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', userDataDir: path.join(os.tmpdir(), 'pptr-draft-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1680, height: 1300 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1000);
  await page.evaluate((t, u) => {
    localStorage.clear();
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(u));
  }, mk(collab), { id: collab.id, login: collab.login, name: collab.name, role: collab.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpCalcModal, { timeout: 60000 });
  await sleep(1200);

  const d = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });
  console.log('  флаги: is_final_owner=' + d.is_final_owner + ', can_finalize=' + d.can_finalize);

  await page.evaluate((x) => window.AsgardRpCalcModal.open(
    Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'calc' }), d);
  await sleep(5200);

  // Нажимаем «Рассчитать» и ЖДЁМ, пока смета реально появится в состоянии.
  await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const calcBtn = btns.find((x) => /рассчитать|собрать смету|начать расчёт/i.test(x.textContent || ''));
    if (calcBtn) calcBtn.click();
  });
  // Ждём готовности: кнопка «Считаю…» сменяется, а state.estimate получает rows.
  let estReady = null;
  for (let i = 0; i < 20; i += 1) {
    await sleep(1200);
    estReady = await page.evaluate(() => {
      const st = window.AsgardRpCalcModal && window.AsgardRpCalcModal.__stateForTest
        ? window.AsgardRpCalcModal.__stateForTest() : null;
      if (!st) return { noHook: true };
      return {
        smetaReady: !!st.smetaReady,
        hasEstimate: !!(st.estimate && Array.isArray(st.estimate.rows) && st.estimate.rows.length),
        rows: st.estimate && Array.isArray(st.estimate.rows) ? st.estimate.rows.length : 0,
        total: st.estimate && st.estimate.totals ? st.estimate.totals.total : null
      };
    });
    if (estReady && estReady.hasEstimate) break;
  }
  console.log('  смета в состоянии: ' + JSON.stringify(estReady));

  const saveClick = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const b2 = btns.find((x) => /^сохранить/i.test((x.textContent || '').trim()));
    if (b2) { b2.click(); return b2.textContent.trim(); }
    return null;
  });
  console.log('  сохранить: ' + saveClick);
  await sleep(6000);

  // Главное: данные в черновике.
  const draft = (await pool.query(
    'SELECT id, phase, status, draft_json, updated_at FROM tender_rp_review_participant_drafts '
    + 'WHERE tender_id = $1 AND author_user_id = $2 ORDER BY id DESC LIMIT 1',
    [TENDER, collab.id])).rows[0];
  ok('черновик участника создан', !!draft, draft ? 'id ' + draft.id + ', ' + draft.phase : 'нет');
  if (draft) {
    const bytes = JSON.stringify(draft.draft_json || {}).length;
    const dj = draft.draft_json || {};
    console.log('  ключи черновика: ' + Object.keys(dj).join(','));
    const sm = dj.asgard_smeta || dj.estimate || null;
    const rows = sm && Array.isArray(sm.rows) ? sm.rows : [];
    const rowCount = rows.length;
    console.log('  размер черновика: ' + bytes + ' байт, смета: '
      + (sm ? 'есть (строк ' + rowCount + ')' : 'нет'));
    ok('черновик НЕ пустой (данные дошли)', bytes > 200, bytes + ' байт');
    // Черновик должен нести смету — иначе соисполнитель теряет расчёт
    // (именно это и случилось у Дениса: файл остался `{}`).
    ok('в черновике есть смета', rowCount > 0,
      sm ? 'строк: ' + rowCount + ', ключи: ' + Object.keys(sm).join(',') : 'asgard_smeta отсутствует');
  }

  const apiErrs = errs.filter((e) => /API is not defined|is not defined/.test(e));
  ok('нет ReferenceError при сохранении', apiErrs.length === 0, apiErrs.slice(0, 2).join(' | '));

  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = $1', [TENDER]);
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE tender_id=$2', [snaps[String(TENDER)], TENDER]);
  await b.close();
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
