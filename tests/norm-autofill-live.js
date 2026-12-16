'use strict';
/**
 * Жалоба РП: «внёс позицию, а ничего не посчиталось; где бригада, сроки, гант?»
 *
 * Проверяем ровно его случай: Трубные пучки ТО + ГДО, 1000 п.м, тяжёлые.
 * Ожидание: часы подставляются САМИ после выбора метода и объёма, гант виден
 * даже без заездов, а часы в бригаде показывают сумму по нормам.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = process.env.CLONE_URL || 'http://127.0.0.1:3005';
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
  const u = (await pool.query(
    "SELECT id,login,name,role FROM users WHERE login='n.androsov'")).rows[0];
  const tok = jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });

  // Чистая карточка, чтобы проверять с нуля — как у РП.
  const rv = (await pool.query(
    'SELECT id, report_json FROM tender_rp_reviews WHERE tender_id=2170')).rows[0];
  if (rv) {
    await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE id=$2',
      [JSON.stringify({ dv_positions: [] }), rv.id]);
  }

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'pptr-norm-' + Date.now()),
    args: ['--no-sandbox']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1100 });
  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1800);
  await page.evaluate((t, p) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(p));
  }, tok, { id: u.id, login: u.login, name: u.name, role: u.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 45000 }).catch(() => {});
  await sleep(2000);

  const d = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2170/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });
  await page.evaluate((x) => window.AsgardRpReviewModal.open(
    Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
  await sleep(5500);

  // ── 1. Гант виден сразу, без заездов ───────────────────────────────
  const gantt = await page.evaluate(() => ({
    hasVisitBlock: !!document.querySelector('[data-rp-visit-root]'),
    hasAdd: !!document.querySelector('[data-rp-visit-add]'),
    text: /График заездов/.test(document.body.innerText || '')
  }));
  ok('блок «График заездов» виден без единого заезда', gantt.hasVisitBlock,
    JSON.stringify(gantt));
  ok('кнопка «Добавить заезд» на месте', gantt.hasAdd);

  // ── 2. Добавляем строку и вводим как РП ────────────────────────────
  await page.evaluate(() => document.querySelector('[data-rp-dv-act="add"]').click());
  await sleep(2000);

  await page.evaluate(() => {
    const row = document.querySelector('[data-rp-dv-idx="0"]');
    const set = (f, v, ev) => {
      const el = row.querySelector('[data-rp-dv-field="' + f + '"]');
      if (!el) return;
      el.value = v;
      el.dispatchEvent(new Event(ev || 'change', { bubbles: true }));
    };
    set('name', 'Чистка ТО');
    set('volume', '1000');
    set('unit', 'п.м');
  });
  await sleep(2500);

  // Вид работ → Трубные пучки ТО
  await page.evaluate(() => {
    const sel = document.querySelector('[data-rp-dv-idx="0"] [data-rp-dv-field="category_code"]');
    sel.value = 'tubes';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(2500);

  // Способ → ГДО. Ищем по подписи, как это делает человек.
  const methodSet = await page.evaluate(() => {
    const sel = document.querySelector('[data-rp-dv-idx="0"] [data-rp-dv-field="method_code"]');
    if (!sel) return { err: 'нет селекта метода' };
    const opts = Array.from(sel.options).map((o) => ({ v: o.value, t: o.textContent.trim() }));
    const gdo = opts.find((o) => /гдо/i.test(o.t) || /^gdo$/i.test(o.v));
    if (!gdo) return { err: 'нет ГДО', opts: opts.slice(0, 8) };
    sel.value = gdo.v;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { picked: gdo, opts: opts.slice(0, 6) };
  });
  console.log('  выбор способа:', JSON.stringify(methodSet));
  await sleep(5000);

  // ── 3. Часы должны подставиться САМИ ───────────────────────────────
  const after = await page.evaluate(() => {
    const row = document.querySelector('[data-rp-dv-idx="0"]');
    if (!row) return { err: 'нет строки' };
    return {
      mh: (row.querySelector('[data-rp-dv-field="mh"]') || {}).value || '',
      hint: (row.querySelector('[data-rp-dv-norm-hint]') || {}).textContent || '',
      hintBad: (row.querySelector('[data-rp-dv-norm-hint]') || {}).className || ''
    };
  });
  console.log('  после выбора:', JSON.stringify(after));
  ok('часы подставились автоматически', Number(after.mh) > 0,
    'чел·ч=' + after.mh + ' · ' + after.hint);
  ok('источник часов показан', !!after.hint && after.hint !== 'считаю…', after.hint);

  // ── 4. Итог «Человеко-часов» не пустой ─────────────────────────────
  const total = await page.evaluate(() => {
    const el = document.getElementById('rpReviewTechHost');
    if (!el) return { err: 'нет формы' };
    const b = el.querySelector('[data-tech-manhours]');
    return { text: b ? b.textContent.trim() : null };
  });
  const totalNum = Number(String(total.text || '').replace(/[^\d]/g, ''));
  ok('часы в бригаде не пустые («—» больше нет)', totalNum > 0,
    'показано: «' + total.text + '»');

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'p5'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'p5', 'norm-autofill.png') });

  // ── 5. Бригада и сроки подобрались сами ─────────────────────────────
  const crew = await page.evaluate(() => {
    const el = document.getElementById('rpReviewTechHost');
    if (!el) return { err: 'нет формы' };
    const tbl = el.querySelector('table');
    const rows = Array.from(tbl ? tbl.querySelectorAll('tbody tr') : []).map((tr) => {
      const cells = Array.from(tr.querySelectorAll('td')).map((td) => td.innerText.trim());
      const inputs = Array.from(tr.querySelectorAll('input')).map((i) => i.value);
      return { hours: cells[3] || '', count: inputs[0] || '', shifts: inputs[1] || '' };
    });
    const b = el.querySelector('[data-tech-manhours]');
    return {
      rows,
      total: b ? b.textContent.trim() : null,
      days: (el.querySelector('[data-tech="schedule.work_days"]') || {}).value || null,
      shiftMode: (el.querySelector('[data-tech="schedule.shift_mode"]') || {}).value || null,
      stillEmpty: /Состав не заполнен/.test(el.innerText || '')
    };
  });
  ok('бригада подобралась сама (нет «Состав не заполнен»)', !crew.stillEmpty,
    crew.stillEmpty ? 'состав пуст' : 'роли заполнены: ' + crew.rows.length);
  ok('в составе есть люди', crew.rows.length >= 2,
    'ролей ' + crew.rows.length + ', часы ' + crew.rows.map((r) => r.hours).join('+'));
  ok('рабочие дни определены', Number(crew.days) > 0, 'дней=' + crew.days);

  // Строки и итог обязаны сходиться — иначе РП не знает, какой цифре верить.
  const sumRows = crew.rows.reduce((s, r) => s + (Number(String(r.hours).replace(/[^\d]/g, '')) || 0), 0);
  const totalN = Number(String(crew.total || '').replace(/[^\d]/g, ''));
  ok('часы по строкам сходятся с итогом', sumRows === 0 || totalN === 0 || Math.abs(sumRows - totalN) <= 2,
    'строки=' + sumRows + ', итог=' + crew.total);

  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'p5', 'crew-autofill.png') });

  await b.close();
  await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
