'use strict';
/**
 * Снимаю каждый логический блок карточки анализа по отдельности —
 * надёжнее полноэкранного снимка: оверлей модалки в headless
 * рендерится вне вьюпорта, и page.screenshot даёт пустое полотно.
 * Заодно печатаю, какие блоки есть и сколько в них текста.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = Number(process.argv[2] || 2172);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'blocks-' + TENDER);

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
    role: 'PM', pinVerified: true
  }, 'asgard-jwt-secret-2026', { expiresIn: '2h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'blk-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1200 });
  await page.setCacheEnabled(false);
  await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.evaluate((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({
      id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич', role: 'PM'
    }));
  }, tok);
  await page.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(10000);
  await page.evaluate((id) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const r = rows.find((x) => new RegExp('#' + id + '\\b').test(x.textContent || ''));
    const btn = r && Array.from(r.querySelectorAll('button')).find((y) => /Отчёт/i.test(y.textContent || ''));
    if (btn) btn.click();
  }, TENDER);
  await sleep(9000);
  await page.waitForFunction(() => document.querySelectorAll('.rp-dv-row, .rp-dv-card').length > 0, { timeout: 25000 })
    .catch(() => console.log('ВНИМАНИЕ: строки ДВ не появились'));

  // Перечисляю прямых потомков тела вкладки «Отчёт»
  const blocks = await page.evaluate(() => {
    const modal = document.querySelector('.rp-review-modal');
    if (!modal) return { err: 'модалки нет' };
    // Ищем контейнер, где лежат все блоки анализа
    const dv = modal.querySelector('.rp-dv-row, .rp-dv-card');
    let host = dv;
    while (host && host.parentElement && host.parentElement !== modal
           && host.parentElement.children.length <= 2) host = host.parentElement;
    host = host ? host.parentElement : modal;
    const kids = Array.from(host.children);
    return {
      hostClass: (host.className || '').toString(),
      blocks: kids.map((el, i) => ({
        i,
        tag: el.tagName.toLowerCase(),
        cls: (el.className || '').toString().slice(0, 70),
        h: Math.round(el.getBoundingClientRect().height),
        txt: (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 90)
      }))
    };
  });
  console.log('Хост: ' + blocks.hostClass);
  console.log(JSON.stringify(blocks.blocks, null, 1));

  const n = blocks.blocks ? blocks.blocks.length : 0;
  for (let i = 0; i < n; i++) {
    const h = await page.evaluate((idx) => {
      const modal = document.querySelector('.rp-review-modal');
      const dv = modal.querySelector('.rp-dv-row, .rp-dv-card');
      let host = dv;
      while (host && host.parentElement && host.parentElement !== modal
             && host.parentElement.children.length <= 2) host = host.parentElement;
      host = host ? host.parentElement : modal;
      const el = host.children[idx];
      return el ? Math.round(el.getBoundingClientRect().height) : 0;
    }, i);
    if (h < 8) continue;
    const el = await page.evaluateHandle((idx) => {
      const modal = document.querySelector('.rp-review-modal');
      const dv = modal.querySelector('.rp-dv-row, .rp-dv-card');
      let host = dv;
      while (host && host.parentElement && host.parentElement !== modal
             && host.parentElement.children.length <= 2) host = host.parentElement;
      host = host ? host.parentElement : modal;
      return host.children[idx];
    }, i);
    try {
      await el.asElement().screenshot({
        path: path.join(OUT, 'b' + String(i + 1).padStart(2, '0') + '.png')
      });
    } catch (e) { console.log('блок ' + (i + 1) + ' не снялся: ' + e.message); }
  }
  console.log('Снято блоков: ' + n);

  // Вкладки — снимаю по кнопке
  for (const name of ['Чек-лист', 'Вопросы']) {
    await page.evaluate((title) => {
      const t = Array.from(document.querySelectorAll('[data-rptab]'))
        .find((x) => x.textContent.trim() === title);
      if (t) t.click();
    }, name);
    await sleep(4500);
    const tabEl = await page.$('.rp-review-modal');
    if (tabEl) {
      await tabEl.screenshot({
        path: path.join(OUT, 'tab-' + (name === 'Чек-лист' ? 'cl' : 'q') + '.png'),
        captureBeyondViewport: true
      }).catch((e) => console.log('вкладка ' + name + ': ' + e.message));
    }
  }

  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
