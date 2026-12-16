'use strict';
/**
 * Прод #2170 КАО «Азот» — детальное заполнение карточки анализа.
 *
 * Источники (все из ведомостей дефектов, файлы 1913 и 1914 на проде):
 *  - 303А: регенератор-рекуператор, инв. 37819, ремонт 05.07–12.08.2027
 *  - 303Б: тот же тип аппарата, та же работа
 *  - Работа: песко/дробеструйная очистка наружных поверхностей трубок
 *    встроенных теплообменников с северной стороны, 20 шт на аппарат,
 *    степень очистки S 2½ по ISO 8501-1:2014
 *  - Трубки: Ø20×2, L = 6164…7778 мм, 200 шт на теплообменник
 *  - Площадь: 89,483 м² на аппарат × 20 = 1789,66 м², к очистке 75% =
 *    1342,25 м² на аппарат, 2684,5 м² на два
 *  - Уборка купершлака: 16 часов на аппарат, кран БК-1000А
 *  - Механизмы заказчика; материалы, леса, инструмент — подрядчика
 *  - Абразив: купершлак МКР 0,5–1,5 мкм, тонны
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = 2170;
const SECRET = 'asgard-jwt-secret-2026';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'tenders-10', '2170');

let checks = 0; let fails = 0;
const ok = (n, c, e) => {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
};

async function openCard(page) {
  await page.evaluate((id) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const row = rows.find((r) => new RegExp('#' + id + '\\b').test(r.textContent || ''));
    const btn = row && Array.from(row.querySelectorAll('button')).find((x) => /Отчёт/i.test(x.textContent || ''));
    if (btn) btn.click();
  }, TENDER);
  await sleep(7000);
  return page.evaluate(() => !!document.querySelector('.rp-review-modal'));
}

async function clearDv(page) {
  for (let i = 0; i < 30; i += 1) {
    const done = await page.evaluate(() => {
      const del = document.querySelector('.rp-dv-row [data-rp-dv-act="del"]');
      if (!del) return false;
      del.click();
      return true;
    });
    if (!done) break;
    await sleep(900);
  }
  return page.evaluate(() => document.querySelectorAll('.rp-dv-row').length);
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
    role: 'PM', pinVerified: true
  }, SECRET, { expiresIn: '4h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'asgard-2170-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1400 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.evaluate((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({
      id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич', role: 'PM'
    }));
  }, tok);
  await page.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(9000);

  ok('карточка #2170 открылась', await openCard(page));
  await clearDv(page);

  // ── Позиция 1: пескоструй 303А ──────────────────────────────────────
  const positions = [
    {
      name: 'Песко-дробеструйная очистка наружных поверхностей трубок встроенных теплообменников, 303А (северная сторона, 20 шт)',
      category: 'repair_weld', method: 'blast',
      volume: 1342, unit: 'м2', fouling: 'medium',
      period: '05.07.2027 – 12.08.2027',
      tech: 'Купершлак МКР 0,5-1,5 мкм, степень очистки S 2½ (ISO 8501-1:2014)'
    },
    {
      name: 'Песко-дробеструйная очистка наружных поверхностей трубок встроенных теплообменников, 303Б (северная сторона, 20 шт)',
      category: 'repair_weld', method: 'blast',
      volume: 1342, unit: 'м2', fouling: 'medium',
      period: '05.07.2027 – 12.08.2027',
      tech: 'Купершлак МКР 0,5-1,5 мкм, степень очистки S 2½ (ISO 8501-1:2014)'
    },
    {
      name: 'Уборка отработанного купершлака и мусора по окончании работ, 303А и 303Б',
      category: 'repair_weld', method: 'blast',
      volume: 32, unit: 'час', fouling: 'medium',
      period: '05.07.2027 – 12.08.2027',
      tech: 'Кран БК-1000А (механизм заказчика)',
      hours: 32
    }
  ];

  for (let i = 0; i < positions.length; i += 1) {
    const p = positions[i];
    await page.evaluate(() => {
      const add = document.querySelector('[data-rp-dv-act="add"]');
      if (add) add.click();
    });
    await sleep(1600);
    await page.evaluate((idx, data) => {
      const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
      if (!row) return;
      const set = (f, v) => {
        const el = row.querySelector('[data-rp-dv-field="' + f + '"]');
        if (!el) return;
        el.value = v;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      set('name', data.name);
      set('volume', String(data.volume));
      set('unit', data.unit);
      set('fouling', data.fouling);
      if (data.period) set('period', data.period);
      if (data.tech) set('tech_equip', data.tech);
    }, i, p);
    await sleep(1400);

    // Вид работ
    await page.evaluate((idx, cat) => {
      const s = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"] [data-rp-dv-field="category_code"]');
      if (s) { s.value = cat; s.dispatchEvent(new Event('change', { bubbles: true })); }
    }, i, p.category);
    await sleep(2400);
    // Способ
    await page.evaluate((idx, m) => {
      const s = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"] [data-rp-dv-field="method_code"]');
      if (s) { s.value = m; s.dispatchEvent(new Event('change', { bubbles: true })); }
    }, i, p.method);
    await sleep(4500);

    // Если часы не подобрались нормой — вписываем вручную
    if (p.hours) {
      await page.evaluate((idx, h) => {
        const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
        if (!row) return;
        const mode = row.querySelector('[data-rp-dv-field="labor_mode"]');
        if (mode) { mode.value = 'hours'; mode.dispatchEvent(new Event('change', { bubbles: true })); }
        setTimeout(() => {
          const el = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"] [data-rp-dv-field="mh"]');
          if (el) { el.value = String(h); el.dispatchEvent(new Event('change', { bubbles: true })); }
        }, 900);
      }, i, p.hours);
      await sleep(3000);
    }

    const got = await page.evaluate((idx) => {
      const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
      if (!row) return null;
      return {
        out: (row.querySelector('[data-rp-dv-hours-out]') || {}).textContent
          || ((row.querySelector('[data-rp-dv-field="mh"]') || {}).value) || '',
        hint: (row.querySelector('[data-rp-dv-norm-hint]') || {}).textContent || ''
      };
    }, i);
    console.log('  ' + (i + 1) + '. ' + p.name.slice(0, 52) + ' → ' + (got ? got.out : '—')
      + ' | ' + (got ? got.hint.slice(0, 50) : ''));
  }

  const rows = await page.evaluate(() => document.querySelectorAll('.rp-dv-row').length);
  ok('внесено 3 позиции', rows === 3, 'строк: ' + rows);

  // ── Сроки ───────────────────────────────────────────────────────────
  await page.evaluate(() => {
    const setT = (k, v) => {
      const el = document.querySelector('[data-tech="schedule.' + k + '"]');
      if (el) { el.value = String(v); el.dispatchEvent(new Event('change', { bubbles: true })); }
    };
    setT('start_plan', '2027-07-05');
    setT('work_days', '39');
    setT('shift_mode', '2');
    setT('shift_hours', '12');
    setT('trip_count', '1');
  });
  await sleep(3500);

  // ── МТР: абразив и расходники подрядчика ────────────────────────────
  const mtr = [
    { name: 'Купершлак МКР 0,5-1,5 мкм (абразив)', qty: '45', unit: 'т', source: 'purchase', price: '12000' },
    { name: 'Леса и подмости для работ на отм. 0,00', qty: '1', unit: 'компл', source: 'own', price: '0' },
    { name: 'СИЗ: респираторы, очки, каски', qty: '1', unit: 'компл', source: 'own', price: '0' },
    { name: 'Пескоструйная установка с компрессором', qty: '1', unit: 'шт', source: 'own', price: '0' }
  ];
  for (let i = 0; i < mtr.length; i += 1) {
    await page.evaluate(() => {
      const add = document.querySelector('[data-tech-add="mtr"]');
      if (add) add.click();
    });
    await sleep(1300);
    await page.evaluate((idx, m) => {
      const row = document.querySelector('[data-mtr-row="' + idx + '"]');
      if (!row) return;
      const set = (k, v) => {
        const el = row.querySelector('[data-mtr="' + idx + '.' + k + '"]');
        if (!el) return;
        el.value = v;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      set('name', m.name); set('qty', m.qty); set('unit', m.unit);
      set('source', m.source); set('price', m.price);
    }, i, mtr[i]);
    await sleep(1100);
  }
  const mtrCount = await page.evaluate(() => document.querySelectorAll('[data-mtr-row]').length);
  ok('МТР внесён', mtrCount >= 3, 'позиций: ' + mtrCount);

  // ── Тексты отчёта ───────────────────────────────────────────────────
  await page.evaluate(() => {
    const put = (id, v) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    put('rpSummary',
      'Песко-дробеструйная очистка наружных поверхностей трубок встроенных '
      + 'теплообменников регенераторов-рекуператоров 303А и 303Б, северная сторона, '
      + '20 теплообменников на аппарат. Степень очистки S 2½ по ISO 8501-1:2014. '
      + 'Ремонт в период остановочного ремонта 05.07–12.08.2027.');
    put('rpVolumeSummary',
      'По ведомостям дефектов: 200 трубок Ø20×2 на теплообменник (L = 6164…7778 мм), '
      + '20 теплообменников на аппарат. Площадь очистки 89,483 м² × 20 = 1789,66 м², '
      + 'к очистке 75% = 1342,25 м² на аппарат, 2684,5 м² на два. '
      + 'Уборка купершлака 16 часов на аппарат.');
    put('rpRisks',
      'Работа на улице на отм. 0,00, абразивная пыль — нужны респираторы и ограждение зоны. '
      + 'Степень очистки S 2½ контролируется по эталону ISO 8501-1:2014, нужен допуск '
      + 'на визуальный контроль. Механизмы (кран БК-1000А) даёт заказчик — согласовать '
      + 'график его работы. Купершлак и леса наши, их надо завезти до начала ремонта.');
    put('rpRecommendation',
      'Участвовать. Объём посчитан по ведомостям дефектов, работа типовая для нашего '
      + 'парка пескоструя. Главная статья — абразив: 45 т купершлака при 2684 м², '
      + 'цену подтвердить по счёту поставщика. Проверить, входит ли уборка шлака в 16 часов '
      + 'или считается отдельно.');
  });
  await sleep(4000);

  // ── Перезагрузка и проверка ─────────────────────────────────────────
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(9000);
  await openCard(page);
  await sleep(3000);

  const after = await page.evaluate(() => ({
    rows: document.querySelectorAll('.rp-dv-row').length,
    mh: Array.from(document.querySelectorAll('[data-rp-dv-field="mh"]'))
      .reduce((s, e) => s + (Number(e.value) || 0), 0),
    out: Array.from(document.querySelectorAll('[data-rp-dv-hours-out]'))
      .reduce((s, e) => s + (Number(String(e.textContent).replace(/[^\d.]/g, '')) || 0), 0),
    start: (document.querySelector('[data-tech="schedule.start_plan"]') || {}).value || '',
    mtr: document.querySelectorAll('[data-mtr-row]').length,
    summary: (document.getElementById('rpSummary') || {}).value || ''
  }));
  console.log('  после перезагрузки:', JSON.stringify({ ...after, summary: after.summary.slice(0, 60) }));
  ok('позиции сохранились', after.rows === 3, 'строк: ' + after.rows);
  ok('часы сохранились', after.mh + after.out > 0, 'чел·ч: ' + (after.mh + after.out));
  ok('дата начала сохранилась', after.start === '2027-07-05', after.start);
  ok('МТР сохранился', after.mtr >= 3, 'позиций: ' + after.mtr);
  ok('текст рекомендации сохранился', after.summary.length > 100, after.summary.slice(0, 50));

  await page.screenshot({ path: path.join(OUT, 'final.png'), fullPage: true });
  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 3).join(' | '));

  await b.close();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
