'use strict';
/**
 * Скриншоты КАРТОЧКИ «Отчёт РП» (не модалки Мимира) с заполненной ведомостью.
 *
 * Показывает то, что просил РП: объёмы, категория, метод, чел·ч, технология,
 * бригада, заезды и МТР — всё В КАРТОЧКЕ, без открытия второй модалки.
 *
 * Запуск: node tests/card-visual.js [tenderId]
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = process.env.CLONE_URL || 'http://127.0.0.1:3001';
const TENDER = Number(process.argv[2]) || 2170;
const OUT = path.join(__dirname, 'screenshots', 'card');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const root = path.join(__dirname, '..');
const SECRET = (() => {
  try {
    const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
    const m = env.match(/^JWT_SECRET=(.+)$/m);
    return m ? m[1].trim() : 'asgard-jwt-secret-2026';
  } catch (_) { return 'asgard-jwt-secret-2026'; }
})();

(async () => {
  const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live' });
  const u = (await pool.query("SELECT id, login, name, role FROM users WHERE login='n.androsov'")).rows[0];
  const token = jwt.sign(
    { id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true },
    SECRET, { expiresIn: '2h' });

  // Наполняем карточку так, как это делает РП руками.
  const rv = await pool.query('SELECT id FROM tender_rp_reviews WHERE tender_id = $1', [TENDER]);
  const base = rv.rows[0]
    ? (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE id = $1', [rv.rows[0].id])).rows[0].report_json
    : {};
  const rj = typeof base === 'string' ? JSON.parse(base) : (base || {});
  rj.dv_positions = [
    { name: 'Очистка ёмкости РВС-5000 от нефтешлама', volume: 120, unit: 'м3',
      category_code: 'vessels', category_name: 'Ёмкости и резервуары',
      method_code: 'clean', method_name: 'чистка', mh: 480,
      tech_equip: 'АВД высокого давления 1000 бар', fouling: 'medium', period: 'июль 2027' },
    { name: 'Гидроструйная очистка трубного пучка Т-1', volume: 350, unit: 'м2',
      category_code: 'tubes', category_name: 'Трубные пучки ТО',
      method_code: 'hydro', method_name: 'гидроструй', mh: 700,
      tech_equip: 'АВД + гибкие копья', fouling: 'heavy', period: 'декабрь 2027' },
    { name: 'Обследование/дефектовка оборудования (муфта/клапан)', volume: 1, unit: 'шт',
      category_code: 'service', category_name: 'Обследование и дефектовка',
      method_code: 'inspect', method_name: 'обследование', mh: 40,
      tech_equip: '—', period: 'июль 2027' }
  ];
  rj.analysis_crew = {
    source: 'rp', locked_by_rp: true, shifts_per_day: 1, shift_hours: 12, work_days: 27,
    roles: [
      { role_code: 'worker', role: 'Слесарь', count: 5 },
      { role_code: 'itr', role: 'ИТР (РП)', count: 1 },
      { role_code: 'master', role: 'Мастер', count: 1 }
    ]
  };
  rj.visit_plan = {
    mode: 'visits', trip_count: 2,
    visits: [
      { id: 'v1', label: 'Заезд 1 · ёмкость', period_start: '2027-07-05', period_end: '2027-08-12' },
      { id: 'v2', label: 'Заезд 2 · трубный пучок', period_start: '2027-12-01', period_end: '2027-12-20' }
    ]
  };
  rj.mtr_suggestions = [
    { name: 'АВД / Hammelmann ≥1000 бар', qty: 2, unit: 'шт', price: 450000, source: 'purchase', kind: 'equipment' },
    { name: 'Автокран 25 т (аренда)', qty: 6, unit: 'смен', price: 18000, source: 'rent', kind: 'equipment' },
    { name: 'Перчатки нитриловые', qty: 20, unit: 'пар', price: 120, source: 'purchase', kind: 'ppe' }
  ];
  if (rv.rows[0]) {
    await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2',
      [JSON.stringify(rj), rv.rows[0].id]);
    console.log('карточка #' + TENDER + ' наполнена');
  }

  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox', '--window-size=1600,1100']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1100 });
  fs.mkdirSync(OUT, { recursive: true });

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1200);
  await page.evaluate((tok, prof) => {
    localStorage.setItem('asgard_token', tok);
    localStorage.setItem('asgard_user', JSON.stringify(prof));
  }, token, { id: u.id, login: u.login, name: u.name, role: u.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await sleep(4500);

  const boot = await page.evaluate(async (id) => {
    const t = localStorage.getItem('asgard_token');
    const r = await fetch('/api/tenders/' + id + '/rp-review', { headers: { Authorization: 'Bearer ' + t } });
    return { status: r.status, d: await r.json().catch(() => null) };
  }, TENDER);
  const tender = boot.d && boot.d.tender ? boot.d.tender : Object.assign({ id: TENDER }, boot.d);

  await page.evaluate((t) => window.AsgardRpReviewModal.open(t, [], function () {}, { mode: 'analysis' }), tender);
  await sleep(5000);
  await page.screenshot({ path: path.join(OUT, '01-card-top.png') });
  console.log('📸 01-card-top.png');

  // Скроллим к ведомости и снимаем строки с категорией/методом/чел·ч.
  await page.evaluate(() => {
    const el = document.querySelector('[data-rp-dv-root]') || document.querySelector('.rp-dv-block');
    if (el) el.scrollIntoView({ block: 'start' });
  });
  await sleep(1200);
  await page.screenshot({ path: path.join(OUT, '02-card-dv.png') });
  console.log('📸 02-card-dv.png');

  const fields = await page.evaluate(() => {
    const first = document.querySelector('[data-rp-dv-idx]');
    if (!first) return { rows: 0 };
    return {
      rows: document.querySelectorAll('[data-rp-dv-idx]').length,
      hasCategory: !!first.querySelector('[data-rp-dv-field="category_code"]'),
      hasMethod: !!first.querySelector('[data-rp-dv-field="method_code"]'),
      hasMh: !!first.querySelector('[data-rp-dv-field="mh"]'),
      cats: Array.from(first.querySelectorAll('[data-rp-dv-field="category_code"] option')).length,
      catValue: (first.querySelector('[data-rp-dv-field="category_code"]') || {}).value,
      mhValue: (first.querySelector('[data-rp-dv-field="mh"]') || {}).value
    };
  });
  console.log('поля строки: ' + JSON.stringify(fields));

  // Низ карточки: техплан, бригада, заезды, МТР.
  await page.evaluate(() => {
    const el = document.querySelector('.rp-review-tech-block') || document.querySelector('[data-rp-visit-root]');
    if (el) el.scrollIntoView({ block: 'start' });
  });
  await sleep(1200);
  await page.screenshot({ path: path.join(OUT, '03-card-tech.png') });
  console.log('📸 03-card-tech.png');

  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await sleep(1200);
  await page.screenshot({ path: path.join(OUT, '04-card-bottom.png') });
  console.log('📸 04-card-bottom.png');

  await browser.close();
  await pool.end();
  console.log('готово: ' + OUT);
})().catch(async (e) => { console.log('FATAL ' + e.message); process.exit(1); });
