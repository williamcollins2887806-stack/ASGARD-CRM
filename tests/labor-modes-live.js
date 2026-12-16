'use strict';
/** Проверка трёх режимов ввода часов в строке ДВ. */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3005';
const TENDER = 2170;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8')
  .match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
let checks = 0; let fails = 0;
const ok = (n, c, e) => {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
};

(async () => {
  const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live' });
  const pm = (await pool.query("SELECT id,login,name,role FROM users WHERE login='n.androsov'")).rows[0];
  await pool.query('DELETE FROM pm_duty_roster WHERE CURRENT_DATE BETWEEN period_start AND period_end');
  await pool.query(`INSERT INTO pm_duty_roster (pm_user_id, period_start, period_end, assigned_by_user_id, created_at)
     VALUES ($1, CURRENT_DATE, CURRENT_DATE, 1, NOW())`, [pm.id]);
  const rv = (await pool.query('SELECT id FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0];
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb, is_final=false WHERE id=$2',
    [JSON.stringify({ dv_positions: [] }), rv.id]);

  const tok = jwt.sign({ id: pm.id, login: pm.login, name: pm.name, role: pm.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });
  const b = await puppeteer.launch({ headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'pptr-mode-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1300 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1600);
  await page.evaluate((t, p) => {
    localStorage.setItem('asgard_token', t); localStorage.setItem('asgard_user', JSON.stringify(p));
  }, tok, { id: pm.id, login: pm.login, name: pm.name, role: pm.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 45000 }).catch(() => {});
  await sleep(1500);
  const d = await page.evaluate(async (id) => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/' + id + '/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  }, TENDER);
  await page.evaluate((x) => window.AsgardRpReviewModal.open(
    Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
  await sleep(5000);

  // Добавляем позицию
  await page.evaluate(() => document.querySelector('[data-rp-dv-act="add"]').click());
  await sleep(1800);

  const hasMode = await page.evaluate(() => {
    const sel = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"] [data-rp-dv-field="labor_mode"]');
    return sel ? Array.from(sel.options).map((o) => o.value) : null;
  });
  ok('селект режима есть, три варианта', Array.isArray(hasMode) && hasMode.length === 3,
    JSON.stringify(hasMode));

  // Заполняем название и объём
  await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    const set = (f, v) => { const e = row.querySelector('[data-rp-dv-field="' + f + '"]'); if (e) { e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); } };
    set('name', 'Тест режимов'); set('volume', '100'); set('unit', 'м2');
  });
  await sleep(1500);

  // ── Режим «люди × дни» ──────────────────────────────────────────────
  await page.evaluate(() => {
    const sel = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"] [data-rp-dv-field="labor_mode"]');
    sel.value = 'crew'; sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(2500);
  const crewFields = await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    return {
      crew: !!row.querySelector('[data-rp-dv-field="crew_size"]'),
      days: !!row.querySelector('[data-rp-dv-field="crew_days"]'),
      out: (row.querySelector('[data-rp-dv-hours-out]') || {}).textContent || ''
    };
  });
  ok('режим «люди × дни» показывает поля чел и дн', crewFields.crew && crewFields.days,
    JSON.stringify(crewFields));

  // Вводим 4 человека, 10 дней
  await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    const set = (f, v) => { const e = row.querySelector('[data-rp-dv-field="' + f + '"]'); if (e) { e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); } };
    set('crew_size', '4');
  });
  await sleep(1500);
  await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    const e = row.querySelector('[data-rp-dv-field="crew_days"]');
    if (e) { e.value = '10'; e.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(2500);

  const crewCalc = await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    const out = row.querySelector('[data-rp-dv-hours-out]');
    const hint = row.querySelector('[data-rp-dv-norm-hint]');
    return {
      out: out ? out.textContent.trim() : '',
      hint: hint ? hint.textContent.trim() : ''
    };
  });
  // 4 × 10 × 9.25 = 370
  const num = Number(String(crewCalc.out).replace(/[^\d.]/g, ''));
  ok('часы = люди × дни × 9,25 (4×10×9,25=370)', Math.abs(num - 370) <= 2,
    'показано: ' + crewCalc.out);
  ok('подпись объясняет формулу', /4\s*×\s*10/.test(crewCalc.hint), crewCalc.hint);

  // ── Режим «часы» ────────────────────────────────────────────────────
  await page.evaluate(() => {
    const sel = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"] [data-rp-dv-field="labor_mode"]');
    sel.value = 'hours'; sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(2500);
  const hoursField = await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    const mh = row.querySelector('[data-rp-dv-field="mh"]');
    return { hasMh: !!mh, crew: !!row.querySelector('[data-rp-dv-field="crew_size"]') };
  });
  ok('режим «часы» показывает поле часов', hoursField.hasMh, JSON.stringify(hoursField));
  ok('режим «часы» убрал поля людей', !hoursField.crew);

  await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    const e = row.querySelector('[data-rp-dv-field="mh"]');
    if (e) { e.value = '500'; e.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(3000);
  const saved = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0].report_json;
  const pos0 = (saved.dv_positions || [])[0] || {};
  ok('часы сохранились в карточке', Number(pos0.mh) === 500, 'mh=' + pos0.mh);
  ok('режим сохранён', pos0.labor_mode === 'hours', 'mode=' + pos0.labor_mode);

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'modes'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'modes', 'three-modes.png'), fullPage: true });
  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 3).join(' | '));

  await b.close(); await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
