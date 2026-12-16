'use strict';
/** Проверяет, что сумма часов по строкам бригады == итогу «бригада за срок». */
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = Number(process.argv[2] || 2172);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Н.А.',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '2h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'sum-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors'],
    protocolTimeout: 240000
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1500, height: 1200 });
  await page.setCacheEnabled(false);
  await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.evaluate((t) => localStorage.setItem('asgard_token', t), tok);
  await page.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await sleep(11000);
  await page.evaluate((id) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const r = rows.find((x) => new RegExp('#' + id + '\\b').test(x.textContent || ''));
    const btn = r && Array.from(r.querySelectorAll('button')).find((y) => /Отчёт/i.test(y.textContent || ''));
    if (btn) btn.click();
  }, TENDER);
  await sleep(13000);

  const d = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('[data-crew-row]'));
    const out = rows.map((r) => {
      const sel = r.querySelector('select');
      const nums = Array.from(r.querySelectorAll('input[type="number"]'));
      const cells = Array.from(r.querySelectorAll('td'));
      return {
        role: sel ? sel.value : '',
        count: nums[0] ? nums[0].value : '',
        shifts: nums[1] ? nums[1].value : '',
        hoursCell: cells[3] ? cells[3].innerText.trim() : '',
        lastCell: nums.length ? nums[nums.length - 1].value : ''
      };
    });
    const totalEl = document.querySelector('.rp-tech-total');
    const plan = window.__RP_TECH_DEBUG || null;
    return { rows: out, total: totalEl ? totalEl.innerText : '', debug: plan };
  });
  console.log(JSON.stringify(d, null, 1));
  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
