'use strict';
/** Проверка: тексты отчёта доступны и сохраняются БЕЗ Мимира. */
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
    userDataDir: path.join(require('os').tmpdir(), 'pptr-text-' + Date.now()), args: ['--no-sandbox'] });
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

  const fields = await page.evaluate(() => ({
    summary: !!document.getElementById('rpSummary'),
    volume: !!document.getElementById('rpVolumeSummary'),
    risks: !!document.getElementById('rpRisks'),
    reco: !!document.getElementById('rpRecommendation'),
    mimirHint: /Нажмите «Анализ Мимир»/.test(document.body.innerText || '')
  }));
  ok('поле «рекомендация» есть без Мимира', fields.summary, JSON.stringify(fields));
  ok('поле «объём» есть', fields.volume);
  ok('поле «риски» есть', fields.risks);
  ok('нет тупиковой подсказки «нажмите Анализ Мимир»', !fields.mimirHint);

  // Вводим тексты как РП и проверяем сохранение.
  await page.evaluate(() => {
    const put = (id, v) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    put('rpSummary', 'Рекомендую участие: работа типовая, объём небольшой.');
    put('rpVolumeSummary', 'Ведомость: чистка теплообменников поз. 303 А, Б.');
    put('rpRisks', 'Риск: доступ внутрь аппарата, нужен наблюдающий.');
    put('rpRecommendation', 'Подаём.');
  });
  await sleep(5000);

  const saved = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0].report_json;
  ok('рекомендация сохранилась', String(saved.summary || '').includes('Рекомендую участие'),
    String(saved.summary || '').slice(0, 60));
  ok('объём сохранился', String(saved.volume_summary || '').includes('303'),
    String(saved.volume_summary || '').slice(0, 60));
  ok('риски сохранились', String(saved.risks || '').includes('наблюдающий'),
    String(saved.risks || '').slice(0, 60));
  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 2).join(' | '));

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'texts'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'texts', 'manual-texts.png'), fullPage: true });
  await b.close(); await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
