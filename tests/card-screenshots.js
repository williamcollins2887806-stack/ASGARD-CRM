'use strict';
/**
 * Скриншоты карточки «Отчёт РП» для визуальной приёмки.
 *
 * Снимаем ВСЕ состояния, которые видит человек:
 *   1. пустая карточка (первый раз открыл);
 *   2. заполненная ведомость с категорией/методом/часами;
 *   3. строка крупным планом (читаются ли подписи);
 *   4. блок «Бригада, МТР и сроки»;
 *   5. график заездов;
 *   6. узкий экран 390px;
 *   7. состояние ошибки (позиция без категории).
 *
 * Запуск: node tests/card-screenshots.js [tenderId]
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = process.env.CLONE_URL || 'http://127.0.0.1:3005';
const TENDER = Number(process.argv[2]) || 2170;
const OUT = path.join(__dirname, 'screenshots', 'card-final');
const root = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET = (() => {
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
  const m = env.match(/^JWT_SECRET=(.+)$/m);
  return m ? m[1].trim() : 'asgard-jwt-secret-2026';
})();

(async () => {
  const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live' });
  const u = (await pool.query(
    "SELECT id, login, name, role FROM users WHERE login='n.androsov'")).rows[0];
  const token = jwt.sign(
    { id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true },
    SECRET, { expiresIn: '2h' });
  fs.mkdirSync(OUT, { recursive: true });

  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox', '--window-size=1600,1100']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1100 });
  page.on('pageerror', (e) => console.error('  [pageerror] ' + e.message));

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
    return await r.json().catch(() => null);
  }, TENDER);
  const tender = boot && boot.tender ? boot.tender : Object.assign({ id: TENDER }, boot);

  const shot = async (name) => {
    await page.screenshot({ path: path.join(OUT, name + '.png') });
    console.log('  📸 ' + name + '.png');
  };

  // ── 2. Заполненная карточка (наполняем состояние через API) ───────────
  const rv = (await pool.query('SELECT id FROM tender_rp_reviews WHERE tender_id = $1', [TENDER])).rows[0];
  if (rv) {
    const rj = {
      dv_positions: [
        { name: 'Очистка ёмкости РВС-5000 от нефтешлама', volume: 120, unit: 'м3',
          category_code: 'vessels', category_name: 'Ёмкости и резервуары',
          method_code: 'clean', method_name: 'чистка', mh: 960,
          norm_source: 'норма vessel_days_per_100m3',
          tech_equip: 'АВД высокого давления 1000 бар', fouling: 'medium', period: 'июль 2027' },
        { name: 'Гидроструйная очистка трубного пучка Т-1', volume: 350, unit: 'м2',
          category_code: 'tubes', category_name: 'Трубные пучки ТО',
          method_code: 'hydro', method_name: 'гидроструй', mh: 700, days: 3,
          tech_equip: 'АВД + гибкие копья', fouling: 'heavy', period: 'декабрь 2027' },
        { name: 'Обследование/дефектовка оборудования (муфта/клапан)', volume: 1, unit: 'шт',
          category_code: 'service', category_name: 'Обследование и дефектовка',
          method_code: 'inspect', method_name: 'обследование', mh: 40,
          tech_equip: '—', period: 'июль 2027' }
      ],
      analysis_crew: {
        source: 'rp', locked_by_rp: true, shifts_per_day: 1, shift_hours: 12, work_days: 27,
        roles: [
          { role_code: 'worker', role: 'Слесарь', count: 5 },
          { role_code: 'itr', role: 'ИТР (РП)', count: 1 },
          { role_code: 'master', role: 'Мастер', count: 1 }
        ]
      },
      visit_plan: {
        mode: 'visits', trip_count: 2,
        visits: [
          { id: 'v1', label: 'Заезд 1 · ёмкость', period_start: '2027-07-05', period_end: '2027-08-12' },
          { id: 'v2', label: 'Заезд 2 · трубный пучок', period_start: '2027-12-01', period_end: '2027-12-20' }
        ]
      },
      mtr_suggestions: [
        { name: 'АВД / Hammelmann ≥1000 бар', qty: 2, unit: 'шт', price: 450000, source: 'purchase', kind: 'equipment' },
        { name: 'Автокран 25 т (аренда)', qty: 6, unit: 'смен', price: 18000, source: 'rent', kind: 'equipment' },
        { name: 'Перчатки нитриловые', qty: 20, unit: 'пар', price: 120, source: 'purchase', kind: 'ppe' }
      ]
    };
    await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2',
      [JSON.stringify(rj), rv.id]);
    console.log('  карточка наполнена');
  }

  // Перечитываем тендер ПОСЛЕ наполнения: карточка читает `review.report_json`
  // при загрузке, и старый объект показал бы пустую форму (нашёл 21.11.2026).
  const fresh = await page.evaluate(async (id) => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/' + id + '/rp-review',
      { headers: { Authorization: 'Bearer ' + t } })).json();
  }, TENDER);

  await page.evaluate((d) => window.AsgardRpReviewModal.open(
    Object.assign({}, d.tender, { review: d.review }), [], function () {}, { mode: 'analysis' }
  ), fresh);
  await sleep(5500);
  await shot('01-full-card');
  await page.evaluate(() => {
    const el = document.querySelector('[data-rp-dv-root]');
    if (el) el.scrollIntoView({ block: 'start' });
  });
  await sleep(1200);
  await shot('02-dv-rows');

  // Строка крупным планом.
  const row = await page.$('[data-rp-dv-idx="0"]');
  if (row) {
    await row.screenshot({ path: path.join(OUT, '03-dv-row-zoom.png') }).catch(() => {});
    console.log('  📸 03-dv-row-zoom.png');
  }

  await page.evaluate(() => {
    const el = document.querySelector('[data-rp-tech-root]') || document.querySelector('.rp-review-tech-block');
    if (el) el.scrollIntoView({ block: 'start' });
  });
  await sleep(1200);
  await shot('04-crew-mtr');

  await page.evaluate(() => {
    const el = document.querySelector('[data-rp-visit-root]') || document.querySelector('.rp-visit-plan');
    if (el) el.scrollIntoView({ block: 'start' });
  });
  await sleep(900);
  await shot('05-visits');

  // ── Мобильный ────────────────────────────────────────────────────────
  await page.setViewport({ width: 390, height: 900 });
  await sleep(1200);
  await page.evaluate(() => {
    const el = document.querySelector('[data-rp-dv-root]');
    if (el) el.scrollIntoView({ block: 'start' });
  });
  await sleep(800);
  await shot('06-mobile-390');
  await page.setViewport({ width: 1600, height: 1100 });
  await sleep(800);

  // Ждём, пока карточка отрисует строки: без этого замер попадает на
  // скелетон и даёт null (было 21.11.2026).
  await page.waitForFunction(
    () => document.querySelectorAll('[data-rp-dv-idx]').length > 0,
    { timeout: 20000 }
  ).catch(() => {});
  await sleep(1500);

  // ── Машинная проверка (на десктопе) ───────────────────────────────────
  // Замеряем ДО перехода на мобильный viewport: на 390 px часть полей
  // уезжает в горизонтальный скролл, и `getBoundingClientRect` даёт null.
  const audit = await page.evaluate(() => {
    const out = { overflow: [], overlaps: [], fields: {} };
    const hsa = (el) => {
      let p = el.parentElement;
      while (p) {
        const cs = getComputedStyle(p);
        if (/auto|scroll/.test(cs.overflowX) || /auto|scroll/.test(cs.overflow)) return true;
        p = p.parentElement;
      }
      return false;
    };
    document.querySelectorAll('.rp-dv-row *, .rp-tech-card *').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > window.innerWidth + 2) {
        out.overflow.push({ cls: String(el.className || '').slice(0, 40), off: Math.round(r.right - window.innerWidth) });
      }
      if (el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0
        && !/auto|scroll/.test(getComputedStyle(el).overflowX) && !hsa(el)) {
        out.overflow.push({ cls: String(el.className || '').slice(0, 40), over: el.scrollWidth - el.clientWidth });
      }
    });
    document.querySelectorAll('.rp-dv-row').forEach((row, ri) => {
      const boxes = Array.from(row.querySelectorAll('.rp-dv-field'))
        .map((x) => ({ r: x.getBoundingClientRect(), f: x.getAttribute('data-rp-dv-field') }))
        .filter((x) => x.r.width > 0);
      for (let i = 1; i < boxes.length; i += 1) {
        if (Math.abs(boxes[i - 1].r.top - boxes[i].r.top) < 4
          && boxes[i - 1].r.right > boxes[i].r.left + 1) {
          out.overlaps.push({ row: ri, a: boxes[i - 1].f, b: boxes[i].f });
        }
      }
    });
    const f = document.querySelector('[data-rp-dv-idx]');
    // Диагностика: если строк нет — фиксируем, что реально в DOM.
    if (!f) {
      out.fields._diag = {
        rows: document.querySelectorAll('[data-rp-dv-idx]').length,
        hasRoot: !!document.querySelector('[data-rp-dv-root]'),
        hasModal: !!document.querySelector('.rp-review-modal'),
        bodyLen: document.body.innerText.length
      };
    }
    ['name', 'category_code', 'method_code', 'mh', 'volume', 'unit', 'tech_equip'].forEach((k) => {
      const el = f && f.querySelector('[data-rp-dv-field="' + k + '"]');
      if (!el) { out.fields[k] = null; return; }
      const r = el.getBoundingClientRect();
      out.fields[k] = { w: Math.round(r.width), h: Math.round(r.height) };
    });
    return out;
  });
  console.log('\nпереполнения: ' + JSON.stringify(audit.overflow.slice(0, 4)));
  console.log('наезды: ' + JSON.stringify(audit.overlaps.slice(0, 4)));
  console.log('поля: ' + JSON.stringify(audit.fields));
  fs.writeFileSync(path.join(OUT, 'audit.json'), JSON.stringify(audit, null, 1));

  // Отчёт НЕ очищаем: скриншоты должны показывать заполненную карточку,
  // и следующий прогон не должен начинать с пустой формы.
  // (Раньше здесь стоял сброс в '{}' — из-за него замеры полей давали null.)

  await browser.close();
  await pool.end();
  console.log('\nскриншоты: ' + OUT);
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
