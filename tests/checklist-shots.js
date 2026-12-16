'use strict';
/** Снимаю вкладку «Чек-лист» целиком и по шагам — проверить читаемость. */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = Number(process.argv[2] || 2172);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'checklist');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Н.А.',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '2h' });
  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'cl-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors'],
    protocolTimeout: 240000
  });
  const p = await b.newPage();
  await p.setViewport({ width: 1500, height: 1200 });
  await p.setCacheEnabled(false);
  await p.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.evaluate((t) => localStorage.setItem('asgard_token', t), tok);
  await p.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await sleep(11000);
  await p.evaluate((tid) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const r = rows.find((x) => new RegExp('#' + tid + '\\b').test(x.textContent || ''));
    const btn = r && Array.from(r.querySelectorAll('button')).find((y) => /Отчёт/i.test(y.textContent || ''));
    if (btn) btn.click();
  }, TENDER);
  await sleep(11000);

  await p.evaluate(() => {
    const t = Array.from(document.querySelectorAll('[data-rptab]')).find((x) => x.textContent.trim() === 'Чек-лист');
    if (t) t.click();
  });
  await sleep(6000);

  // Раскрываю все шаги: свёрнутые не показывают содержимое.
  await p.evaluate(() => {
    document.querySelectorAll('.rp-cl-step').forEach((s) => {
      const head = s.querySelector('.rp-cl-step__head, [data-rp-cl-toggle], button, summary');
      if (head && !s.classList.contains('is-open')) head.click();
    });
  });
  await sleep(2500);

  const info = await p.evaluate(() => {
    const steps = Array.from(document.querySelectorAll('.rp-cl-step'));
    const items = Array.from(document.querySelectorAll('.rp-cl-item'));
    const groups = Array.from(document.querySelectorAll('.rp-cl-group'));
    return {
      steps: steps.map((s) => ({
        head: (s.querySelector('.rp-cl-step__head, strong, b') || {}).innerText || '',
        h: Math.round(s.getBoundingClientRect().height),
        items: s.querySelectorAll('.rp-cl-item').length
      })),
      itemsCount: items.length,
      hints: document.querySelectorAll('.rp-cl-hint').length,
      groupsCount: groups.length,
      clipped: items.filter((i) => i.scrollWidth > i.clientWidth + 2).length,
      // Готовность: заполненные ответы
      answered: Array.from(document.querySelectorAll('.rp-cl-item textarea, .rp-cl-item input[type="text"]'))
        .filter((x) => (x.value || '').trim().length > 0).length
    };
  });
  console.log(JSON.stringify(info, null, 1));

  // .rp-cl-step — это статичная памятка «с чего начать» (4 шага), а не
  // аккордеон. Содержимое живёт в группах .rp-cl-group — снимаю их.
  const n = await p.evaluate(() => document.querySelectorAll('.rp-cl-group').length);
  for (let i = 0; i < n; i++) {
    const el = await p.evaluateHandle((idx) => document.querySelectorAll('.rp-cl-group')[idx], i);
    try {
      await el.asElement().screenshot({ path: path.join(OUT, 'group-' + (i + 1) + '.png') });
    } catch (e) { console.log('группа ' + (i + 1) + ': ' + e.message); }
  }
  console.log('снято групп: ' + n);
  // Памятку шагов тоже снимаю целиком
  const stepsEl = await p.$('.rp-cl-steps');
  if (stepsEl) await stepsEl.screenshot({ path: path.join(OUT, 'steps-memo.png') });

  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
