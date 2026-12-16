'use strict';
/**
 * Машинная проверка вёрстки КАРТОЧКИ: ничего не наезжает, не вылезает,
 * поля читаемы. Скриншоты снимаются отдельно — здесь измеримые критерии.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3001';
const TENDER = Number(process.argv[2]) || 2170;
const root = path.join(__dirname, '..');
const SECRET = (() => {
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
  const m = env.match(/^JWT_SECRET=(.+)$/m);
  return m ? m[1].trim() : 'asgard-jwt-secret-2026';
})();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let checks = 0; let fails = 0;
function ok(n, c, e) {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
}

(async () => {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live' });
  const u = (await pool.query("SELECT id, login, name, role FROM users WHERE login='n.androsov'")).rows[0];
  await pool.end();
  const token = jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true },
    SECRET, { expiresIn: '2h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox', '--window-size=1600,1100']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1100 });
  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1200);
  await page.evaluate((tok, prof) => {
    localStorage.setItem('asgard_token', tok);
    localStorage.setItem('asgard_user', JSON.stringify(prof));
  }, token, { id: u.id, login: u.login, name: u.name, role: u.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await sleep(4000);

  const boot = await page.evaluate(async (id) => {
    const t = localStorage.getItem('asgard_token');
    const r = await fetch('/api/tenders/' + id + '/rp-review', { headers: { Authorization: 'Bearer ' + t } });
    return await r.json().catch(() => null);
  }, TENDER);
  const tender = boot && boot.tender ? boot.tender : Object.assign({ id: TENDER }, boot);
  await page.evaluate((t) => window.AsgardRpReviewModal.open(t, [], function () {}, { mode: 'analysis' }), tender);
  await sleep(5000);

  const audit = await page.evaluate(() => {
    const root = document.querySelector('.rp-review, .modal, body');
    const out = { overflow: [], overlaps: [], fields: {}, small: [] };
    const hsa = (el) => {
      let p = el.parentElement;
      while (p) {
        const cs = getComputedStyle(p);
        if (/auto|scroll/.test(cs.overflowX) || /auto|scroll/.test(cs.overflow)) return true;
        p = p.parentElement;
      }
      return false;
    };
    document.querySelectorAll('.rp-dv-row, .rp-dv-row *, .rp-review-tech-block *').forEach((el) => {
      if (el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0
        && !/auto|scroll/.test(getComputedStyle(el).overflowX) && !hsa(el)) {
        out.overflow.push({ cls: String(el.className || '').slice(0, 50), over: el.scrollWidth - el.clientWidth });
      }
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > window.innerWidth + 2) {
        out.overflow.push({ cls: String(el.className || '').slice(0, 50), offscreen: Math.round(r.right - window.innerWidth) });
      }
    });
    // Наезд полей внутри строки ведомости.
    document.querySelectorAll('.rp-dv-row').forEach((row, ri) => {
      const boxes = Array.from(row.querySelectorAll('.rp-dv-field, select'))
        .map((x) => ({ r: x.getBoundingClientRect(), f: x.getAttribute('data-rp-dv-field') }))
        .filter((x) => x.r.width > 0);
      for (let i = 1; i < boxes.length; i += 1) {
        if (boxes[i - 1].r.right > boxes[i].r.left + 1) {
          // Разные строки в flex-wrap — это норма: проверяем только одну линию.
          if (Math.abs(boxes[i - 1].r.top - boxes[i].r.top) < 4) {
            out.overlaps.push({ row: ri, a: boxes[i - 1].f, b: boxes[i].f, px: Math.round(boxes[i - 1].r.right - boxes[i].r.left) });
          }
        }
      }
    });
    // Поля: высота и ширина — кликабельность.
    const f = document.querySelector('[data-rp-dv-idx]');
    if (f) {
      ['category_code', 'method_code', 'mh', 'volume', 'name', 'unit', 'tech_equip'].forEach((k) => {
        const el = f.querySelector('[data-rp-dv-field="' + k + '"]');
        if (!el) { out.fields[k] = null; return; }
        const r = el.getBoundingClientRect();
        out.fields[k] = { w: Math.round(r.width), h: Math.round(r.height) };
        if (r.height < 18 || r.width < 40) out.small.push({ k, w: Math.round(r.width), h: Math.round(r.height) });
      });
    }
    return out;
  });

  ok('нет горизонтального переполнения в карточке', audit.overflow.length === 0,
    JSON.stringify(audit.overflow.slice(0, 4)));
  ok('поля строки не наезжают друг на друга', audit.overlaps.length === 0,
    JSON.stringify(audit.overlaps.slice(0, 4)));
  ['category_code', 'method_code', 'mh', 'volume', 'name', 'unit', 'tech_equip'].forEach((k) => {
    const v = audit.fields[k];
    ok('поле «' + k + '» на месте и кликабельно', !!(v && v.w >= 40 && v.h >= 18),
      v ? v.w + '×' + v.h + 'px' : 'нет');
  });

  // Категории: должно быть всё, что в справочнике (+ пустая опция).
  const cats = await page.evaluate(() => {
    const sel = document.querySelector('[data-rp-dv-field="category_code"]');
    return sel ? Array.from(sel.options).map((o) => o.value).filter(Boolean).length : 0;
  });
  ok('в селекте категории есть весь справочник', cats >= 13, 'категорий ' + cats);

  // Методы подчиняются категории.
  const meth = await page.evaluate(() => {
    const s = document.querySelector('[data-rp-dv-field="method_code"]');
    return s ? Array.from(s.options).map((o) => o.value).filter(Boolean) : [];
  });
  ok('методы подставлены под выбранную категорию', meth.length > 0, JSON.stringify(meth));

  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  await b.close();
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
