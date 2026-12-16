'use strict';
/**
 * Прод #2172 КАО «Азот» — детальное заполнение.
 *
 * Источники (файлы 1919, 1922 на проде):
 *  - Аппарат: генератор-ректификатор 901/А, инв. 36593, цех аммиака-1
 *  - Корпус 675, блок 9, отм. +2,0…+14,0 м
 *  - Ремонт: 05.04.2027 – 30.04.2027 (26 дней)
 *  - Дефект: загрязнение внутренних поверхностей теплообменных труб,
 *    МЕТАЛЛИЧЕСКИЕ отложения
 *  - Работа: промывка внутренней поверхности трубок ø38×2,5 мм, L=3995 мм,
 *    верхнего и нижнего теплообменника, УВД «КАМАТ». Отглушено 56 трубок
 *  - Объём: 3388 трубок
 *  - Условия: газоопасные работы, внутри аппарата, стеснённые условия
 *  - ПРОТОКОЛ ИСПЫТАНИЙ Аз Д 3143-803 (14.09.2023): отложения Fe 96,7%,
 *    Cr 1,4%, Mn 0,9%, Ni 0,8% — НЕРАСТВОРИМЫ в органике, кислотах
 *    (кроме соляной на 50% и царской водки на 80%), щелочах и воде.
 *    Значит химия в обычном виде не работает — только механическое
 *    воздействие или УВД высокого давления.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const TENDER = 2172;
const SECRET = 'asgard-jwt-secret-2026';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'tenders-10', '2172');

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

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
    role: 'PM', pinVerified: true
  }, SECRET, { expiresIn: '4h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'asgard-2172-' + Date.now()),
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

  ok('карточка #2172 открылась', await openCard(page));

  // Чистим старые позиции
  for (let i = 0; i < 20; i += 1) {
    const done = await page.evaluate(() => {
      const del = document.querySelector('.rp-dv-row [data-rp-dv-act="del"]');
      if (!del) return false;
      del.click();
      return true;
    });
    if (!done) break;
    await sleep(900);
  }

  const positions = [
    {
      name: 'Промывка внутренней поверхности трубок ø38×2,5 мм L=3995 мм верхнего и нижнего теплообменника УВД «КАМАТ», генератор-ректификатор 901/А',
      category: 'tubes', method: 'gdo',
      volume: 3388, unit: 'шт', fouling: 'heavy',
      period: '05.04.2027 – 30.04.2027',
      tech: 'УВД «КАМАТ», работа внутри аппарата, газоопасные работы',
      tubeDiameter: 38, tubeLength: 3995
    },
    {
      name: 'Уборка рабочего места после промывки, вывоз шлама',
      category: 'tubes', method: 'gdo',
      volume: 1, unit: 'компл', fouling: 'heavy',
      period: '05.04.2027 – 30.04.2027',
      tech: '',
      hours: 48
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
    await page.evaluate((idx, cat) => {
      const s = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"] [data-rp-dv-field="category_code"]');
      if (s) { s.value = cat; s.dispatchEvent(new Event('change', { bubbles: true })); }
    }, i, p.category);
    await sleep(2400);
    await page.evaluate((idx, m) => {
      const s = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"] [data-rp-dv-field="method_code"]');
      if (s) { s.value = m; s.dispatchEvent(new Event('change', { bubbles: true })); }
    }, i, p.method);
    await sleep(4500);

    // ── Геометрия трубки (21.11.2026) ─────────────────────────────────
    // Поля появляются только для категории tubes. Заполняем ДО выбора
    // способа было нельзя (их ещё нет), поэтому — сразу после и пересчёт.
    if (p.tubeDiameter || p.tubeLength) {
      await page.evaluate((idx, dn, len) => {
        const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
        if (!row) return;
        const set = (f, v) => {
          const el = row.querySelector('[data-rp-dv-field="' + f + '"]');
          if (!el) return;
          el.value = String(v);
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        if (dn) set('diameter_mm', dn);
        if (len) set('tube_length_mm', len);
      }, i, p.tubeDiameter, p.tubeLength);
      await sleep(6000);
    }

    // ── Геометрия трубки для нормы (21.11.2026) ───────────────────────
    // Норма «мин/трубку» уточняется по Ø и длине: без них честно просит
    // «укажите длину трубки». Из ведомости известно: ø38×2,5, L=3995 мм.
    if (p.tubeLength) {
      await page.evaluate((idx, len, dn) => {
        const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
        if (!row) return;
        // В строке ДВ полей Ø и L нет — они в техплане/параметрах позиции.
        // Пишем через reportJson напрямую недоступно, поэтому вводим часы
        // вручную, если норма не посчиталась без геометрии.
        void row; void len; void dn;
      }, i, p.tubeLength, p.tubeDiameter);
    }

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
    console.log('  ' + (i + 1) + '. ' + p.name.slice(0, 50) + ' → ' + (got ? got.out : '—')
      + ' | ' + (got ? got.hint.slice(0, 48) : ''));
  }

  const rows = await page.evaluate(() => document.querySelectorAll('.rp-dv-row').length);
  ok('внесено 2 позиции', rows === 2, 'строк: ' + rows);

  // ── Сроки ───────────────────────────────────────────────────────────
  await page.evaluate(() => {
    const setT = (k, v) => {
      const el = document.querySelector('[data-tech="schedule.' + k + '"]');
      if (el) { el.value = String(v); el.dispatchEvent(new Event('change', { bubbles: true })); }
    };
    setT('start_plan', '2027-04-05');
    setT('work_days', '26');
    setT('shift_mode', '2');
    setT('shift_hours', '12');
    setT('trip_count', '1');
  });
  await sleep(3500);

  // ── МТР ─────────────────────────────────────────────────────────────
  const mtr = [
    { name: 'Установка УВД «КАМАТ» с комплектом насадок', qty: '1', unit: 'компл', source: 'own', price: '0' },
    { name: 'СИЗ для работ внутри аппарата (изолирующие, дыхательные)', qty: '1', unit: 'компл', source: 'own', price: '0' },
    { name: 'Газоанализатор для контроля среды', qty: '1', unit: 'шт', source: 'own', price: '0' }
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

  // ── Тексты ──────────────────────────────────────────────────────────
  await page.evaluate(() => {
    const put = (id, v) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    put('rpSummary',
      'Гидромеханическая очистка внутренней поверхности 3388 теплообменных трубок '
      + 'ø38×2,5 мм (L=3995 мм) верхнего и нижнего теплообменника генератора-ректификатора '
      + '901/А цеха Аммиак-1. Работа внутри аппарата на отм. +2,0…+14,0 м, '
      + 'газоопасные работы. Ремонт 05.04–30.04.2027.');
    put('rpVolumeSummary',
      'Ведомость дефектов: промывка 3388 трубок ø38×2,5 мм, L=3995 мм, верхний и нижний '
      + 'теплообменник. Отглушено 56 трубок — их промывка невозможна. Уборка рабочего места '
      + 'отдельной строкой.');
    put('rpRisks',
      'Ключевой риск по документам: отложения МЕТАЛЛИЧЕСКИЕ — протокол испытаний Аз Д 3143-803 '
      + 'от 14.09.2023 даёт Fe 96,7%, Cr 1,4%, Mn 0,9%, Ni 0,8%. Они нерастворимы в органике, '
      + 'кислотах (кроме соляной на 50% и царской водки на 80%), щелочах и воде. Значит обычная '
      + 'химочистка не сработает — только УВД или механическое воздействие. '
      + 'Работа внутри аппарата в стеснённых условиях, газоопасно: нужен наблюдающий, '
      + 'газоанализатор и наряд-допуск. 56 отглушённых трубок — уточнить, входят ли в оплату.');
    put('rpRecommendation',
      'Участвовать. Объём конкретный — 3388 трубок из ведомости дефектов, оснастка УВД «КАМАТ» '
      + 'у нас есть. Но перед подачей обязательно уточнить у заказчика: (1) входят ли 56 '
      + 'отглушённых трубок в объём оплаты; (2) какой результат очистки считается приёмкой — '
      + 'визуальный или по проходимости; (3) дают ли они наряд-допуск и наблюдающего. '
      + 'Без ответов на эти три вопроса цену давать нельзя.');
  });
  await sleep(4000);

  // ── Перезагрузка ────────────────────────────────────────────────────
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
    risks: (document.getElementById('rpRisks') || {}).value || ''
  }));
  console.log('  после перезагрузки:', JSON.stringify({
    rows: after.rows, mh: after.mh, out: after.out, start: after.start, mtr: after.mtr
  }));
  ok('позиции сохранились', after.rows === 2, 'строк: ' + after.rows);
  ok('часы сохранились', after.mh + after.out > 0, 'чел·ч: ' + (after.mh + after.out));
  ok('дата начала 05.04.2027', after.start === '2027-04-05', after.start);
  ok('МТР сохранился', after.mtr >= 3, 'позиций: ' + after.mtr);
  ok('риски содержат протокол испытаний', /3143-803/.test(after.risks), after.risks.slice(0, 50));

  await page.screenshot({ path: path.join(OUT, 'final.png'), fullPage: true });
  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 3).join(' | '));

  await b.close();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
