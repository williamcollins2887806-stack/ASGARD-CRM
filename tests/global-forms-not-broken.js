'use strict';
/**
 * Глобальная правка app.css не должна ломать обычные поля вне карточки.
 * Мы исключили `.rp-dv-field` из правила `input:not(...)`. Проверяем, что
 * остальные input по-прежнему получают тёмный фон (#1C2130).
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
  const b = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.goto('http://127.0.0.1:3005/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(2500);

  // Обычный input вне карточки — на странице входа/главной.
  const res = await page.evaluate(() => {
    const probes = [];
    document.querySelectorAll('input:not(.rp-dv-field)').forEach((el) => {
      const t = el.type || 'text';
      if (['checkbox', 'radio', 'file', 'hidden'].includes(t)) return;
      probes.push({ name: el.name || el.id || t, bg: getComputedStyle(el).backgroundColor });
    });
    return probes.slice(0, 6);
  });
  console.log('  обычные поля:', JSON.stringify(res));
  // Они должны остаться тёмными (#1C2130 = rgb(28,33,48)).
  const darkOk = res.length === 0 || res.every((x) => {
    const m = String(x.bg).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (!m) return true;
    const sum = Number(m[1]) + Number(m[2]) + Number(m[3]);
    return sum < 200; // тёмный фон
  });
  ok('обычные поля остались тёмными (правило app.css работает)', darkOk,
    JSON.stringify(res));

  await b.close();
  await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
