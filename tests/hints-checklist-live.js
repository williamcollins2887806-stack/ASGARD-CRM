'use strict';
/** Проверка: подсказки-примеры в полях и новый визуал чек-листа. */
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
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb, is_final=false WHERE tender_id=$2',
    [JSON.stringify({ dv_positions: [] }), TENDER]);

  const tok = jwt.sign({ id: pm.id, login: pm.login, name: pm.name, role: pm.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });
  const b = await puppeteer.launch({ headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'pptr-hint-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1400 });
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

  // ── 1. Подсказки в текстах отчёта ───────────────────────────────────
  const texts = await page.evaluate(() => {
    const get = (id) => { const e = document.getElementById(id); return e ? (e.getAttribute('placeholder') || '') : null; };
    return {
      summary: get('rpSummary'),
      volume: get('rpVolumeSummary'),
      risks: get('rpRisks'),
      reco: get('rpRecommendation')
    };
  });
  ok('подсказка в «Суть для ТО»', /Например/.test(texts.summary || ''), (texts.summary || '').slice(0, 60));
  ok('подсказка в «Объём коротко»', /Например/.test(texts.volume || ''), (texts.volume || '').slice(0, 60));
  ok('подсказка в «Риски»', /Например/.test(texts.risks || ''), (texts.risks || '').slice(0, 60));
  ok('подсказка в «Рекомендация»', /Например/.test(texts.reco || ''), (texts.reco || '').slice(0, 60));

  // ── 2. Чек-лист: шаги карточками и подсказки ────────────────────────
  await page.evaluate(() => {
    const tab = Array.from(document.querySelectorAll('[data-rptab]')).find((x) => /Чек-лист/i.test(x.textContent || ''));
    if (tab) tab.click();
  });
  await sleep(4500);

  const cl = await page.evaluate(() => {
    const steps = document.querySelectorAll('.rp-cl-step');
    const hints = document.querySelectorAll('.rp-cl-hint');
    const progs = document.querySelectorAll('.rp-cl-progress');
    const items = document.querySelectorAll('.rp-cl-item');
    return {
      steps: steps.length,
      stepHasNum: document.querySelectorAll('.rp-cl-step-n').length,
      hints: hints.length,
      progs: progs.length,
      items: items.length,
      sampleHint: hints[0] ? hints[0].textContent.slice(0, 60) : ''
    };
  });
  console.log('  чек-лист:', JSON.stringify(cl));
  ok('шаги чек-листа отрисованы карточками', cl.steps === 4 && cl.stepHasNum === 4,
    'шагов: ' + cl.steps);
  ok('подсказки под вопросами есть', cl.hints > 5, 'подсказок: ' + cl.hints);
  ok('прогресс-полоски в группах', cl.progs >= 1, 'полосок: ' + cl.progs);

  // ── 3. Полнота подсказок: у каждого вопроса есть либо hint, либо это свободная строка
  ok('подсказки покрывают вопросы', cl.hints >= cl.items - 2,
    'вопросов: ' + cl.items + ', подсказок: ' + cl.hints);

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'checklist'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'checklist', 'checklist-new.png'), fullPage: true });

  await page.setViewport({ width: 390, height: 900, deviceScaleFactor: 2 });
  await sleep(2000);
  const mob = await page.evaluate(() => ({
    docW: document.documentElement.scrollWidth,
    winW: window.innerWidth
  }));
  ok('мобильный 390 без горизонтального скролла', mob.docW <= mob.winW + 1, JSON.stringify(mob));
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'checklist', 'checklist-390.png'), fullPage: true });

  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 3).join(' | '));

  await b.close(); await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
