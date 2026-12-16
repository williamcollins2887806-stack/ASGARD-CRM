'use strict';
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');
const { Pool } = require('pg');

const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8')
  .match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
const BASE = 'http://127.0.0.1:3100';
const TENDER = 2206;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const pool = new Pool({
    host: '127.0.0.1', user: 'asgard', password: '123456789', database: 'asgard_crm_clone'
  });
  await pool.query(
    `UPDATE tender_rp_reviews
     SET report_json = jsonb_set(report_json, '{dv_positions,0,mh}', '185'::jsonb, true)
     WHERE tender_id = $1`,
    [TENDER]
  );

  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов', role: 'PM', pinVerified: true
  }, SECRET, { expiresIn: '1h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox'],
    userDataDir: path.join(require('os').tmpdir(), 'dv-eye-' + Date.now())
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1100 });
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.evaluate((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('token', t);
    localStorage.setItem('asgard_user', JSON.stringify({
      id: 3474, login: 'n.androsov', role: 'PM'
    }));
  }, tok);
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 45000 });
  const d = await page.evaluate(async (id) => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/' + id + '/rp-review', {
      headers: { Authorization: 'Bearer ' + t }
    })).json();
  }, TENDER);
  await page.evaluate((x) => {
    window.AsgardRpReviewModal.open(
      Object.assign({}, x.tender, { review: x.review }),
      [],
      function () {},
      { mode: 'analysis' }
    );
  }, d);
  await sleep(5000);
  await page.evaluate(() => {
    const el = document.querySelector('[data-rp-dv-root]');
    if (el) el.scrollIntoView({ block: 'start' });
  });
  await sleep(400);

  const outDir = path.join(__dirname, 'screenshots', 'dv-manual-mh');
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, 'dv-row-eye-2206.png');
  const row = await page.$('.rp-dv-row');
  if (row) await row.screenshot({ path: out });
  else {
    const root = await page.$('[data-rp-dv-root]');
    if (root) await root.screenshot({ path: out });
  }

  const eye = await page.evaluate(() => {
    const rowEl = document.querySelector('.rp-dv-row');
    const box = rowEl && rowEl.getBoundingClientRect();
    return {
      mh: (document.querySelector('[data-rp-dv-field="mh"]') || {}).value,
      hint: (document.querySelector('[data-rp-dv-norm-hint]') || {}).textContent,
      vol: (document.querySelector('[data-rp-dv-field="volume"]') || {}).value,
      foot: (document.querySelector('[data-rp-dv-mh-out]') || {}).textContent,
      mode: !!document.querySelector('[data-rp-dv-field="labor_mode"]'),
      geo: !!document.querySelector('[data-rp-dv-field="diameter_mm"]'),
      rowH: box ? Math.round(box.height) : null,
      rowW: box ? Math.round(box.width) : null
    };
  });
  console.log(JSON.stringify(eye, null, 2));
  console.log('shot', out);
  await b.close();
  await pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
