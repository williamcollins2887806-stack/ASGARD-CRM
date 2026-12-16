'use strict';
/**
 * Логика просчёта: открылся — данные карточки уже внутри — считает сам.
 *
 * Сценарий РП: заполнил анализ руками → закрыл → вкладка «Просчёты» →
 * «Отчёт» → открылся ПРОСЧЁТ с моими объёмами и бригадой, смета считается
 * без нажатия «Начать расчёт вручную».
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3005';
const T = 2170;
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

  // Готовим карточку: анализ закрыт, данные заполнены, цены нет.
  const before = (await pool.query(
    'SELECT id, report_json, analysis_finalized_at, work_price, estimate_file_id FROM tender_rp_reviews WHERE tender_id=$1', [T])).rows[0];
  const cardData = {
    dv_positions: [
      { name: 'Очистка ёмкости РВС-5000', volume: 120, unit: 'м3', mh: 960,
        category_code: 'vessels', method_code: 'clean', tech_equip: 'АВД 1000' },
      { name: 'Гидроструйная очистка трубного пучка Т-1', volume: 350, unit: 'м2', mh: 700,
        category_code: 'tubes', method_code: 'hydro', tech_equip: 'АВД + копья' }
    ],
    analysis_crew: { roles: [{ role_code: 'worker', role: 'Слесарь', count: 5 },
      { role_code: 'master', role: 'Мастер', count: 1 }], work_days: 27, shifts_per_day: 1 },
    visit_plan: { mode: 'visits', trip_count: 2, visits: [
      { id: 'v1', period_start: '2027-07-05', period_end: '2027-08-12' },
      { id: 'v2', period_start: '2027-12-01', period_end: '2027-12-20' }] },
    mtr_suggestions: [{ name: 'АВД 1000 бар', qty: 2, unit: 'шт', price: 450000, source: 'purchase' }]
  };
  await pool.query(`UPDATE tender_rp_reviews SET report_json=$1::jsonb,
      analysis_finalized_at=COALESCE(analysis_finalized_at,NOW()), work_price=NULL,
      estimate_file_id=NULL, is_final=false WHERE tender_id=$2`,
    [JSON.stringify(cardData), T]);

  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1050 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await page.evaluate((t, p) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(p));
  }, tok, { id: u.id, login: u.login, name: u.name, role: u.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpCalcModal, { timeout: 40000 }).catch(() => {});
  await sleep(2000);

  // Открываем ПРОСЧЁТ (как вкладка «Просчёты»).
  const opened = await page.evaluate(async (tenderId) => {
    const t = localStorage.getItem('asgard_token');
    const d = await (await fetch('/api/tenders/' + tenderId + '/rp-review',
      { headers: { Authorization: 'Bearer ' + t } })).json();
    const row = Object.assign({}, d.tender, { rp_review: d.review, analysis_finalized_at: true });
    window.AsgardRpCalcModal.open(row, [], function () {}, { mode: 'calc' });
    return { hasCalc: !!window.AsgardRpCalcModal };
  }, T);
  ok('модуль просчёта доступен', opened.hasCalc);
  await sleep(6000);

  const state = await page.evaluate(() => {
    const root = document.querySelector('[data-rp-calc-root]');
    if (!root) return { noCalc: true };
    // Только содержимое модалки, не страница под ней.
    const txt = root.innerText || '';
    const inputs = Array.from(root.querySelectorAll('input')).map((x) => x.value).filter(Boolean);
    const hasMoney = /[0-9][0-9\s]{4,}/.test(txt);
    return {
      textLen: txt.length,
      hasBanner: /Смета не рассчитана/.test(txt),
      hasPositions: /Очистка ёмкости|Гидроструйная/.test(txt),
      hasCrew: /Слесарь|Мастер/.test(txt),
      hasMoney,
      inputs: inputs.slice(0, 6),
      tabs: Array.from(root.querySelectorAll('.rp-calc-tab')).map((x) => x.textContent.trim())
    };
  });
  ok('открылся просчёт (не анализ)', !state.noCalc, JSON.stringify(state).slice(0, 150));
  ok('бригада из карточки видна в просчёте', state.hasCrew === true);
  ok('вкладка называется по-русски, без «МТР»',
    (state.tabs || []).some((t) => /материалы/i.test(t)),
    JSON.stringify(state.tabs));
  ok('деньги посчитались без кнопки «начать вручную»', state.hasMoney === true,
    'баннер=' + state.hasBanner);
  ok('баннер «смета не рассчитана» не висит при посчитанных деньгах',
    state.hasBanner === false, 'баннер=' + state.hasBanner);

  // Объёмы живут на вкладке «Объёмы» — переключаемся и проверяем там.
  const switched = await page.evaluate(() => {
    const root = document.querySelector('[data-rp-calc-root]');
    if (!root) return { err: 'нет просчёта' };
    const tab = Array.from(root.querySelectorAll('[data-rp-tab]'))
      .find((x) => x.getAttribute('data-rp-tab') === 'dv');
    if (!tab) return { err: 'нет вкладки Объёмы' };
    tab.click();
    return { clicked: true };
  });
  console.log('  переключение вкладки:', JSON.stringify(switched));
  await sleep(2500);
  const dvState = await page.evaluate(() => {
    const root = document.querySelector('[data-rp-calc-root]');
    const panel = root ? root.querySelector('[data-panel="dv"]') : null;
    // Читаем ИМЕННО строки ведомости, а не общий текст: значения лежат
    // в input/select, и innerText их не отдаёт.
    const rowInputs = panel ? Array.from(panel.querySelectorAll('[data-dv-field]')) : [];
    const values = rowInputs.map((x) => x.value).filter(Boolean);
    return {
      rowCount: panel ? panel.querySelectorAll('[data-dv-idx]').length : 0,
      values: values.slice(0, 10),
      hasVolume: values.includes('120') || values.includes('350'),
      hasName: values.some((v) => /Очистка|Гидроструйная/.test(v)),
      text: (panel ? panel.innerText : '').slice(0, 300)
    };
  });
  console.log('  вкладка «Объёмы»:', JSON.stringify(dvState.text).slice(0, 300));
  ok('объёмы из карточки видны на вкладке «Объёмы»',
    dvState.hasName === true && dvState.hasVolume === true,
    'строк=' + dvState.rowCount + ', значения=' + JSON.stringify(dvState.values.slice(0, 6)));

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'e2e'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'e2e', 'l1-calc-with-card-data.png') });

  ok('нет JS-ошибок', errs.filter((e) => !/401|403|404|Failed to load/.test(e)).length === 0,
    JSON.stringify(errs.slice(0, 2)));

  // Вернуть как было.
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb, analysis_finalized_at=$2, work_price=$3, estimate_file_id=$4 WHERE tender_id=$5',
    [JSON.stringify(before.report_json), before.analysis_finalized_at, before.work_price, before.estimate_file_id, T]).catch(() => {});

  await browser.close();
  await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
