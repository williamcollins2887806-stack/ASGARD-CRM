'use strict';
/**
 * Смоук на ПРОДЕ после деплоя 20.28.961.
 * Только чтение: открываем карточки #2199 / #2215 / #2219, проверяем, что
 * новый контур заездов живой (поля дат, кнопки, отсутствие prompt), JS-ошибок
 * нет, и НЕ сохраняем ничего.
 *
 * Запуск: node tests/visits-prod-smoke.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = process.env.PROD_BASE || 'https://asgard-crm.ru';
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0; let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  // Токен владельца карточек берём из прода: n.androsov id=3474.
  const tok = jwt.sign({ id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич', role: 'PM', pinVerified: true },
    SECRET, { expiresIn: '30m' });

  const b = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', userDataDir: path.join(os.tmpdir(), 'pptr-prod-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1680, height: 1300 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(1500);
  await page.evaluate((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({ id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич', role: 'PM' }));
  }, tok);
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 90000 });
  await sleep(1500);

  // Версия оболочки, которую реально получил браузер.
  const ver = await page.evaluate(() => {
    const s = Array.from(document.querySelectorAll('script[src]')).map((x) => x.getAttribute('src') || '');
    const hit = s.find((x) => /rp_review_modal\.js/.test(x));
    const m = hit ? hit.match(/v=([\d.]+)/) : null;
    return { tag: hit, version: m ? m[1] : null };
  });
  console.log('  оболочка: ' + ver.tag);
  ok('прод отдаёт новую версию оболочки', !!ver.version && ver.version >= '20.28.961',
    'v=' + ver.version);

  // Смотрим карточки: только чтение (никаких сохранений).
  for (const id of [2199, 2215, 2219]) {
    const d = await page.evaluate(async (tid) => {
      const t = localStorage.getItem('asgard_token');
      const r = await fetch('/api/tenders/' + tid + '/rp-review', { headers: { Authorization: 'Bearer ' + t } });
      return { status: r.status, body: r.ok ? await r.json() : null };
    }, id);
    if (!d.body) { ok('#' + id + ' отдаёт карточку', false, 'status ' + d.status); continue; }
    await page.evaluate((x) => window.AsgardRpReviewModal.open(
      Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d.body);
    await sleep(4600);
    const info = await page.evaluate(() => {
      const root = document.querySelector('[data-rp-visit-root]');
      return root ? {
        rows: root.querySelectorAll('[data-rp-visit-idx]').length,
        dates: root.querySelectorAll('[data-rp-visit-start]').length,
        add: !!root.querySelector('[data-rp-visit-add]'),
        del: root.querySelectorAll('[data-rp-visit-del]').length,
        crew: root.querySelectorAll('[data-rp-visit-crew]').length,
        text: (root.innerText || '').replace(/\s+/g, ' ').slice(0, 130)
      } : null;
    });
    ok('#' + id + ': блок графика есть', !!info, info ? info.rows + ' строк' : 'нет');
    if (info) {
      ok('#' + id + ': поля дат и кнопки живы',
        info.dates >= 1 && info.add && info.del >= 1 && info.crew >= 1,
        'дат ' + info.dates + ', add ' + info.add + ', del ' + info.del + ', crew ' + info.crew);
    }
    await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
    await sleep(900);
  }

  // prompt в правке заездов не должно быть вызовов.
  const promptCalls = await page.evaluate(async () => {
    const src = await (await fetch('/assets/js/rp_review_modal.js?probe=1')).text();
    const calls = (src.match(/window\.prompt\s*\(/g) || []).length;
    const hasRemoveVisitAt = /function removeVisitAt/.test(src);
    const hasRefuse = /Нельзя уменьшить до/.test(src);
    return { calls, hasRemoveVisitAt, hasRefuse, size: src.length };
  });
  console.log('  rp_review_modal: ' + promptCalls.size + ' байт, prompt-вызовов ' + promptCalls.calls);
  ok('прод отдаёт файл с removeVisitAt', promptCalls.hasRemoveVisitAt);
  ok('прод отдаёт запрет уменьшения заездов с позициями', promptCalls.hasRefuse);
  ok('prompt в правке заездов не используется', promptCalls.calls === 0, 'вызовов: ' + promptCalls.calls);

  const realErrs = errs.filter((e) => !/favicon|manifest|sw\.js|ServiceWorker|net::ERR_|401|Failed to load resource/i.test(e));
  ok('нет JS-ошибок на проде', realErrs.length === 0, realErrs.slice(0, 3).join(' | '));

  await b.close();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
