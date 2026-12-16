'use strict';
/**
 * Визуальная приёмка: объёмы без калькулятора норм — только ручной mh.
 * Клон :3100, БД asgard_crm_clone. Без деплоя.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = process.env.BASE || 'http://127.0.0.1:3100';
const TENDER = Number(process.env.TENDER || 2206);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'dv-manual-mh');
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8')
  .match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();

function ok(name, cond, detail) {
  const pass = !!cond;
  console.log((pass ? 'PASS' : 'FAIL') + '  ' + name + (detail ? ' — ' + detail : ''));
  return pass;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
    role: 'PM', pinVerified: true
  }, SECRET, { expiresIn: '2h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'asgard-dv-mh-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1200 });
  page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('CONSOLE', m.text());
  });

  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.evaluate((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('token', t);
    localStorage.setItem('asgard_user', JSON.stringify({
      id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич', role: 'PM'
    }));
  }, tok);
  await page.setCacheEnabled(false);
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 45000 }).catch(() => {});
  await sleep(1500);

  const preload = await page.evaluate(async (id) => {
    const t = localStorage.getItem('asgard_token');
    const r = await fetch('/api/tenders/' + id + '/rp-review', { headers: { Authorization: 'Bearer ' + t } });
    const j = await r.json().catch(() => ({}));
    return {
      status: r.status,
      dv: (j.review && j.review.report_json && j.review.report_json.dv_positions || []).length,
      hasTender: !!(j.tender && j.tender.id),
      err: j.error || j.message || null
    };
  }, TENDER);
  console.log('preload:', preload);

  const opened = await page.evaluate(async (id) => {
    const t = localStorage.getItem('asgard_token');
    const d = await (await fetch('/api/tenders/' + id + '/rp-review', {
      headers: { Authorization: 'Bearer ' + t }
    })).json();
    if (!window.AsgardRpReviewModal || typeof window.AsgardRpReviewModal.open !== 'function') {
      return 'no-modal';
    }
    window.AsgardRpReviewModal.open(
      Object.assign({}, d.tender || { id: id }, { review: d.review }),
      [],
      function () {},
      { mode: 'analysis' }
    );
    return 'api';
  }, TENDER);
  console.log('open:', opened);
  await sleep(6000);

  const shot1 = path.join(OUT, 'dv-block-' + TENDER + '.png');
  const root = await page.$('[data-rp-dv-root]');
  if (root) {
    await root.screenshot({ path: shot1 });
  } else {
    await page.screenshot({ path: shot1, fullPage: false });
  }

  const dom = await page.evaluate(() => {
    const legend = (document.querySelector('.rp-dv-legend') || {}).textContent || '';
    const hint = (document.querySelector('[data-rp-dv-norm-hint]') || {}).textContent || '';
    const mh = document.querySelector('[data-rp-dv-field="mh"]');
    const mode = document.querySelector('[data-rp-dv-field="labor_mode"]');
    const manual = document.querySelector('[data-rp-dv-act="manual-hours"]');
    const geoDn = document.querySelector('[data-rp-dv-field="diameter_mm"]');
    const alt = document.querySelector('.rp-dv-norm-alt');
    const foot = (document.querySelector('[data-rp-dv-mh-out]') || {}).textContent || '';
    const dates = {
      start: !!document.querySelector('[data-rp-dv-field="period_start"]'),
      end: !!document.querySelector('[data-rp-dv-field="period_end"]'),
      startReq: !!(document.querySelector('[data-rp-dv-field="period_start"]') || {}).required,
      endReq: !!(document.querySelector('[data-rp-dv-field="period_end"]') || {}).required,
      mhReq: !!(mh && mh.required)
    };
    return {
      hasRoot: !!document.querySelector('[data-rp-dv-root]'),
      rows: document.querySelectorAll('.rp-dv-row').length,
      legend: legend.slice(0, 220),
      hint: hint.slice(0, 120),
      hasMh: !!mh,
      mhValue: mh ? mh.value : null,
      hasMode: !!mode,
      hasManualBtn: !!manual,
      hasGeo: !!geoDn,
      hasAlt: !!alt,
      foot,
      dates,
      dryInLegend: /сухая трудоёмкость/i.test(legend),
      dryInHint: /сухая|бригада/i.test(hint)
    };
  });
  console.log('DOM:', JSON.stringify(dom, null, 2));

  let fails = 0;
  const check = (n, c, d) => { if (!ok(n, c, d)) fails += 1; };
  check('блок объёмов на экране', dom.hasRoot);
  check('есть строки', dom.rows >= 1, 'rows=' + dom.rows);
  check('нет селекта labor_mode', !dom.hasMode);
  check('нет кнопки «вписать часы»', !dom.hasManualBtn);
  check('нет Ø мм', !dom.hasGeo);
  check('нет альтернатив нормы', !dom.hasAlt);
  check('есть поле mh', dom.hasMh);
  check('легенда про сухую трудоёмкость', dom.dryInLegend, dom.legend);
  check('подсказка про сухую/бригаду', dom.dryInHint, dom.hint);
  check('даты с/по на месте', dom.dates.start && dom.dates.end);
  check('required на mh и датах', dom.dates.mhReq && dom.dates.startReq && dom.dates.endReq);

  // Правка mh → итог в подвале
  if (dom.hasMh) {
    await page.evaluate(() => {
      const mh = document.querySelector('[data-rp-dv-field="mh"]');
      if (!mh) return;
      mh.value = '123';
      mh.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await sleep(800);
    const after = await page.evaluate(() => ({
      mh: (document.querySelector('[data-rp-dv-field="mh"]') || {}).value,
      foot: (document.querySelector('[data-rp-dv-mh-out]') || {}).textContent || '',
      hint: (document.querySelector('[data-rp-dv-norm-hint]') || {}).textContent || ''
    }));
    console.log('after mh edit:', after);
    check('mh принял 123', String(after.mh) === '123');
    check('итог обновился', /123/.test(after.foot), after.foot);
    const shot2 = path.join(OUT, 'dv-after-mh-' + TENDER + '.png');
    const root2 = await page.$('[data-rp-dv-root]');
    if (root2) await root2.screenshot({ path: shot2 });
  }

  // Гейт assertDvRowsComplete через готовность — сухой вызов функции недоступен;
  // проверяем, что без дат toast не пускает ready, если кнопка есть.
  const gate = await page.evaluate(() => {
    const btn = document.getElementById('rpDraftReady');
    if (!btn) return { hasBtn: false };
    // очистим конец периода у первой строки
    const end = document.querySelector('[data-rp-dv-field="period_end"]');
    if (end) {
      end.value = '';
      end.dispatchEvent(new Event('change', { bubbles: true }));
    }
    btn.click();
    return { hasBtn: true };
  });
  await sleep(600);
  const toastText = await page.evaluate(() => {
    const t = document.querySelector('.toast, .asgard-toast, [class*="toast"]');
    return (t && t.textContent) || document.body.innerText.slice(0, 400);
  });
  console.log('gate click:', gate, 'toast snippet:', String(toastText).slice(0, 200));
  if (gate.hasBtn) {
    check('гейт ругается на объёмы/даты', /Объём|чел|дат|обязатель/i.test(toastText), String(toastText).slice(0, 120));
  } else {
    console.log('SKIP  кнопка «Отметить готовым» нет на этой карточке (возможно locked/final)');
  }

  console.log('screenshots:', OUT);
  console.log(fails ? ('RESULT FAIL ' + fails) : 'RESULT PASS');
  await b.close();
  process.exit(fails ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
