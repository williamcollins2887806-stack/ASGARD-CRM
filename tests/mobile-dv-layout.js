'use strict';
/**
 * Телефон 390px: строка ведомости должна влезать в экран и быть доступной.
 *
 * ── Дефект (21.11.2026) ──────────────────────────────────────────────────
 * Строка была 606 px при контейнере 318 px и НЕ скроллилась: 8 полей из 9
 * недостижимы. РП с телефона не мог заполнить ни объём, ни единицу, ни срок.
 * Причина — шапка подписей сохраняла десктопный шаблон из 7 треков.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');
const root = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET = (() => {
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
  const m = env.match(/^JWT_SECRET=(.+)$/m);
  return m ? m[1].trim() : 'asgard-jwt-secret-2026';
})();

let checks = 0; let fails = 0;
function ok(n, c, e) {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
}

(async () => {
  const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live' });
  const u = (await pool.query("SELECT id,login,name,role FROM users WHERE login='n.androsov'")).rows[0];
  const tok = jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true }, SECRET, { expiresIn: '1h' });
  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    // Свой профиль на прогон: иначе параллельные тесты конфликтуют за один
    // userDataDir и падают с «browser is already running».
    userDataDir: path.join(require('os').tmpdir(), 'pptr-mobile-' + Date.now()),
    args: ['--no-sandbox']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true });
  await page.goto('http://127.0.0.1:3005/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1800);
  await page.evaluate((t, p) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(p));
  }, tok, { id: u.id, login: u.login, name: u.name, role: u.role });
  await page.goto('http://127.0.0.1:3005/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 45000 }).catch(() => {});
  await sleep(2000);
  const d = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2170/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });
  await page.evaluate((x) => window.AsgardRpReviewModal.open(
    Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
  await sleep(6000);

  const m = await page.evaluate(() => {
    const row = document.querySelector('[data-rp-dv-idx]');
    if (!row) return { err: 'нет строки' };
    const rect = row.getBoundingClientRect();
    const viewport = window.innerWidth;
    // Каждое поле: попадает ли в экран.
    const fields = Array.from(row.querySelectorAll('[data-rp-dv-field]')).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        f: el.getAttribute('data-rp-dv-field'),
        x: Math.round(r.left), right: Math.round(r.right),
        w: Math.round(r.width),
        inView: r.left >= -2 && r.right <= viewport + 2
      };
    });
    const captions = document.querySelector('.rp-dv-captions');
    return {
      media700: window.matchMedia('(max-width: 700px)').matches,
      rowTemplate: getComputedStyle(row).gridTemplateColumns,
      captionsDisplay: (()=>{const c=document.querySelector('.rp-dv-captions');return c?getComputedStyle(c).display:'нет'})(),
      rowWidth: Math.round(rect.width),
      viewport,
      fieldsTotal: fields.length,
      fieldsInView: fields.filter((x) => x.inView).length,
      offenders: fields.filter((x) => !x.inView),
      captionsHidden: !captions || getComputedStyle(captions).display === 'none',
      // Переполнение по горизонтали у самой карточки.
      bodyScrollW: document.documentElement.scrollWidth
    };
  });
  console.log('  замер:', JSON.stringify({
    rowWidth: m.rowWidth, viewport: m.viewport, inView: m.fieldsInView + '/' + m.fieldsTotal,
    media700: m.media700, template: m.rowTemplate, captions: m.captionsDisplay
  }));

  ok('строка ведомости влезает в экран (≤ ширины + 40px)',
    (m.rowWidth || 0) <= m.viewport + 40,
    'строка=' + m.rowWidth + ', экран=' + m.viewport);
  ok('все поля строки доступны на телефоне',
    m.fieldsInView === m.fieldsTotal,
    m.fieldsInView + ' из ' + m.fieldsTotal + ', вне экрана: ' +
      JSON.stringify((m.offenders || []).map((x) => x.f)));
  ok('шапка подписей скрыта на телефоне (не распирает блок)',
    m.captionsHidden === true);
  ok('нет горизонтального переполнения страницы',
    (m.bodyScrollW || 0) <= m.viewport + 40,
    'scrollWidth=' + m.bodyScrollW);

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'p4'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'p4', 'mobile-dv.png'), fullPage: false });

  await b.close();
  await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
