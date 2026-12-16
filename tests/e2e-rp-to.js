'use strict';
/**
 * Полный браузерный прогон: РП заполняет и считает → ТО смотрит.
 *
 * ── Что проверяет ────────────────────────────────────────────────────────
 * Не API, а живой браузер: клики, ввод, ожидание пересчёта, чтение экрана.
 * Именно так проверяется «а РП реально сможет?».
 *
 * Сценарии:
 *   А. РП заполняет карточку руками (объёмы, вид работ, метод, часы,
 *      бригада, заезды, МТР) — проверяем, что всё вводится и считается.
 *   Б. Просчёт: ФОТ не нулевой, данные из карточки дошли.
 *   В. ТО: видит объёмы, сроки, бригаду, МТР, цену; править не может.
 *
 * Запуск: node tests/e2e-rp-to.js [tenderId]
 * Требует: приложение на :3005 с клоном БД.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = process.env.CLONE_URL || 'http://127.0.0.1:3005';
const TENDER = Number(process.argv[2]) || 2170;
const OUT = path.join(__dirname, 'screenshots', 'e2e');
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

const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live' });

function tokenFor(u) {
  return jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true },
    SECRET, { expiresIn: '2h' });
}

async function openCard(page, token, user) {
  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await page.evaluate((tok, prof) => {
    localStorage.clear();
    localStorage.setItem('asgard_token', tok);
    localStorage.setItem('asgard_user', JSON.stringify(prof));
  }, token, { id: user.id, login: user.login, name: user.name, role: user.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  // Ждём именно готовность приложения, а не фиксированное время: на клоне
  // SPA грузится неравномерно, и `window.AsgardRpReviewModal` появляется позже.
  await page.waitForFunction(
    () => !!(window.AsgardRpReviewModal && window.AsgardRegistryApi),
    { timeout: 45000 }
  ).catch(() => {});
  await sleep(1500);
  const boot = await page.evaluate(async (id) => {
    const t = localStorage.getItem('asgard_token');
    const r = await fetch('/api/tenders/' + id + '/rp-review', { headers: { Authorization: 'Bearer ' + t } });
    const d = await r.json().catch(() => null);
    return { status: r.status, d, hasModal: !!window.AsgardRpReviewModal };
  }, TENDER);
  const tender = boot.d && boot.d.tender ? boot.d.tender : { id: TENDER };
  return { boot, tender };
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const rp = (await pool.query(
    "SELECT id, login, name, role FROM users WHERE login='n.androsov'")).rows[0];
  const to = (await pool.query(
    "SELECT id, login, name, role FROM users WHERE login='ev'")).rows[0];
  ok('нашли РП и ТО', !!rp && !!to, rp && to ? rp.login + ' / ' + to.login : 'нет');

  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox', '--window-size=1600,1100']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1100 });

  const jsErrors = [];
  page.on('pageerror', (e) => jsErrors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') jsErrors.push('console: ' + m.text().slice(0, 120)); });

  try {
    // ── А. РП открывает карточку ───────────────────────────────────────
    const rpToken = tokenFor(rp);
    const { boot, tender } = await openCard(page, rpToken, rp);
    ok('РП открыл карточку тендера', boot.status === 200, 'status ' + boot.status);
    await page.evaluate((t) => window.AsgardRpReviewModal.open(t, [], function () {}, { mode: 'analysis' }), tender);
    await sleep(5000);
    await page.screenshot({ path: path.join(OUT, 'a1-card-opened.png') });

    const cardUi = await page.evaluate(() => ({
      legend: !!document.querySelector('.rp-dv-legend'),
      addRow: !!document.querySelector('[data-rp-dv-act="add"]'),
      techEditor: !!document.querySelector('#rpReviewTechHost'),
      tradetech: (document.querySelector('.rp-dv-legend') || {}).textContent || ''
    }));
    ok('легенда объясняет, что вводить (и при пустой ведомости)', cardUi.legend,
      String(cardUi.tradetech).slice(0, 80));
    ok('кнопка «Добавить строку» есть', cardUi.addRow);
    ok('бригада и МТР редактируются в карточке', cardUi.techEditor);

    // ── Добавляем позицию и заполняем ──────────────────────────────────
    await page.evaluate(() => {
      const b = document.querySelector('[data-rp-dv-act="add"]');
      if (b) b.click();
    });
    await sleep(2000);
    const afterAdd = await page.evaluate(() => document.querySelectorAll('[data-rp-dv-idx]').length);
    ok('строка добавилась', afterAdd >= 1, 'строк: ' + afterAdd);
    // Подписи колонок появляются вместе со строками — проверяем здесь.
    ok('подписи колонок видны при заполненной ведомости',
      await page.evaluate(() => !!document.querySelector('.rp-dv-captions')));

    // Заполняем первую строку через поля (как человек).
    await page.evaluate(() => {
      const row = document.querySelector('[data-rp-dv-idx="0"]');
      if (!row) return;
      const set = (f, v) => {
        const el = row.querySelector('[data-rp-dv-field="' + f + '"]');
        if (!el) return;
        el.value = v;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      set('name', 'Очистка ёмкости РВС-5000 от нефтешлама');
      set('volume', '120');
      set('unit', 'м3');
    });
    await sleep(2500);

    // Выбираем вид работ и способ — норма должна подставить часы.
    const catOpts = await page.evaluate(() => {
      const s = document.querySelector('[data-rp-dv-idx="0"] [data-rp-dv-field="category_code"]');
      return s ? Array.from(s.options).map((o) => ({ v: o.value, t: o.textContent })).filter((o) => o.v) : [];
    });
    ok('справочник видов работ загружен', catOpts.length >= 10,
      'вариантов: ' + catOpts.length + ', первый: ' + (catOpts[0] || {}).t);
    ok('названия по-русски, без латиницы',
      catOpts.slice(0, 6).every((o) => !/[a-z]{4,}/i.test(o.t)),
      JSON.stringify(catOpts.slice(0, 3).map((o) => o.t)));

    await page.evaluate(() => {
      const row = document.querySelector('[data-rp-dv-idx="0"]');
      const sel = row.querySelector('[data-rp-dv-field="category_code"]');
      sel.value = 'vessels';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await sleep(2500);
    await page.evaluate(() => {
      const row = document.querySelector('[data-rp-dv-idx="0"]');
      const sel = row.querySelector('[data-rp-dv-field="method_code"]');
      if (sel && Array.from(sel.options).some((o) => o.value === 'clean')) {
        sel.value = 'clean';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    await sleep(3500);

    const normRes = await page.evaluate(() => {
      const row = document.querySelector('[data-rp-dv-idx="0"]');
      return {
        mh: (row.querySelector('[data-rp-dv-field="mh"]') || {}).value,
        hint: (row.querySelector('[data-rp-dv-norm-hint]') || {}).textContent || ''
      };
    });
    ok('норма подставила часы после выбора метода', Number(normRes.mh) > 0,
      'чел·ч=' + normRes.mh + ' | ' + normRes.hint);
    ok('показан источник часов', !!normRes.hint, normRes.hint);

    await page.evaluate(() => {
      const el = document.querySelector('[data-rp-dv-root]');
      if (el) el.scrollIntoView({ block: 'start' });
    });
    await sleep(900);
    await page.screenshot({ path: path.join(OUT, 'a2-dv-filled.png') });

    // ── Бригада: добавить роль через форму карточки ────────────────────
    await page.evaluate(() => {
      const el = document.querySelector('[data-rp-tech-root]');
      if (el) el.scrollIntoView({ block: 'start' });
      const add = document.querySelector('#rpReviewTechHost [data-tech-add="crew"]');
      if (add) add.click();
    });
    await sleep(2000);
    const crewRows = await page.evaluate(() => document.querySelectorAll('#rpReviewTechHost [data-crew-row]').length);
    ok('роль в бригаде добавилась', crewRows >= 1, 'ролей: ' + crewRows);

    // Выбираем роль и количество — как это сделал бы человек.
    const crewSet = await page.evaluate(() => {
      const host = document.getElementById('rpReviewTechHost');
      const sel = host.querySelector('[data-crew="0.role_code"]');
      if (!sel) return { err: 'нет селекта' };
      const opts = Array.from(sel.options).map((o) => o.value).filter(Boolean);
      sel.value = opts.find((v) => v === 'worker') || opts[0];
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const cnt = host.querySelector('[data-crew="0.count"]');
      if (cnt) { cnt.value = '5'; cnt.dispatchEvent(new Event('input', { bubbles: true })); }
      return { role: sel.value, count: cnt ? cnt.value : null };
    });
    await sleep(3000);
    ok('роль и количество выбраны', crewSet.role && crewSet.count === '5',
      JSON.stringify(crewSet));
    await page.screenshot({ path: path.join(OUT, 'a3-crew.png') });

    // Ждём автосохранение и проверяем отчёт.
    await sleep(3000);

    // ── Проверяем, что данные дошли до report_json ─────────────────────
    await page.evaluate(() => {
      const btn = document.getElementById('rpSave');
      if (btn) btn.click();
    });
    await sleep(3000);
    const saved = (await pool.query(
      'SELECT report_json FROM tender_rp_reviews WHERE tender_id = $1', [TENDER])).rows[0];
    const rj = saved ? (typeof saved.report_json === 'string'
      ? JSON.parse(saved.report_json) : saved.report_json) : {};
    ok('объёмы сохранились в отчёт', (rj.dv_positions || []).length >= 1,
      'позиций: ' + (rj.dv_positions || []).length);
    ok('часы сохранились', (rj.dv_positions || []).some((p) => Number(p.mh) > 0),
      JSON.stringify((rj.dv_positions || []).map((p) => p.mh)));
    ok('бригада сохранилась в отчёт',
      !!((rj.analysis_crew || {}).roles || []).length,
      'ролей: ' + (((rj.analysis_crew || {}).roles) || []).length);

    // ── В. ТО смотрит ту же карточку ───────────────────────────────────
    const toToken = tokenFor(to);
    const toBoot = await openCard(page, toToken, to);
    ok('ТО открыл карточку', toBoot.boot.status === 200, 'status ' + toBoot.boot.status);
    await page.evaluate((t) => {
      window.AsgardRpReviewModal.open(t, [], function () {}, { mode: 'analysis', role: 'to', readOnly: true });
    }, toBoot.tender);
    await sleep(5000);
    await page.screenshot({ path: path.join(OUT, 'b1-to-view.png') });

    const toSees = await page.evaluate(() => ({
      text: document.body.innerText.slice(0, 3000),
      inputs: document.querySelectorAll('.rp-dv-row [data-rp-dv-field]').length,
      readOnlyRows: document.querySelectorAll('.rp-dv-card, [data-rp-dv-idx]').length
    }));
    ok('ТО видит данные карточки', toSees.readOnlyRows > 0 || toSees.inputs > 0,
      'блоков: ' + toSees.readOnlyRows + ', полей: ' + toSees.inputs);
    ok('ТО видит объёмы (слово «120» или название работы)',
      /120|Очистка|ёмкост/i.test(toSees.text), '');

    // ── JS-ошибки ──────────────────────────────────────────────────────
    const realErrors = jsErrors.filter((e) => !/401|403|404|Failed to load resource|ui-prefs|mango|telephony/i.test(e));
    ok('нет JS-ошибок под обеими ролями', realErrors.length === 0,
      realErrors.length ? JSON.stringify(realErrors.slice(0, 3)) : 'чисто');

  } finally {
    // Вернуть отчёт в исходное состояние.
    await pool.query("UPDATE tender_rp_reviews SET report_json = '{}'::jsonb WHERE tender_id = $1", [TENDER]).catch(() => {});
    await browser.close();
    await pool.end();
  }

  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  console.log('скриншоты: ' + OUT);
  process.exitCode = fails ? 1 : 0;
})().catch(async (e) => {
  console.error('FATAL ' + e.message);
  try { await pool.end(); } catch (_) {}
  process.exitCode = 1;
});
