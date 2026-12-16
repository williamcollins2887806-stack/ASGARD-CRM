'use strict';
/**
 * Прод: детальное заполнение #2181 и #2189.
 *
 * #2181 АО «СЛПК» — «Список позиций» (файл 2014):
 *  5 комплектов: дренаж смесителя №1, входная ЗА ДУ 800 смесителей №2, №3,
 *  №4, дренаж смесителя №4. В ТЗ (2016) уточняется: замена дренажной З/А
 *  ДУ200 смесителя №1. Работа — СМР по замене запорной арматуры.
 *
 * #2189 ООО «МНКТ» — ТЗ «Зачистка резервуаров...»:
 *  перечень объектов по месторождениям (РТ г. Нурлат ЦДНГ-1 и др.):
 *  аппараты ёмкостные V=200/50 м³, отстойники ОБН-200/ОГ-200П,
 *  газосепараторы, подземные ёмкости. Объём шлама по каждому объекту
 *  0,5–10 т/м³. Объёмы ориентировочные, оплата по факту утилизации.
 *  Срок 01.03.2027 – 31.12.2027.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://127.0.0.1:8443';
const SECRET = 'asgard-jwt-secret-2026';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'tenders-10');

const DATA = {
  2181: {
    positions: [
      {
        name: 'Замена запорной арматуры дренажа смесителя №1 (ДУ200)',
        category: 'mount', method: 'flange',
        volume: 1, unit: 'компл', fouling: '',
        tech: 'Сварка, такелаж, НАКС'
      },
      {
        name: 'Замена входной задвижки ДУ 800 смесителя №2',
        category: 'mount', method: 'flange',
        volume: 1, unit: 'компл', fouling: '',
        tech: 'Кран для ДУ 800, сварка, НАКС'
      },
      {
        name: 'Замена входной задвижки ДУ 800 смесителя №3',
        category: 'mount', method: 'flange',
        volume: 1, unit: 'компл', fouling: '',
        tech: 'Кран для ДУ 800, сварка, НАКС'
      },
      {
        name: 'Замена входной задвижки ДУ 800 смесителя №4',
        category: 'mount', method: 'flange',
        volume: 1, unit: 'компл', fouling: '',
        tech: 'Кран для ДУ 800, сварка, НАКС'
      },
      {
        name: 'Замена запорной арматуры дренажа смесителя №4',
        category: 'mount', method: 'flange',
        volume: 1, unit: 'компл', fouling: '',
        tech: 'Сварка, такелаж, НАКС'
      }
    ],
    schedule: { start: '2027-01-11', days: 45, shifts: 2, shiftHours: 12, trips: 2 },
    mtr: [
      { name: 'Задвижки ДУ 800 (поставляет Заказчик)', qty: '3', unit: 'шт', source: 'customer', price: '0' },
      { name: 'Запорная арматура дренажа ДУ200', qty: '2', unit: 'шт', source: 'customer', price: '0' },
      { name: 'Электроды сварочные, круги отрезные', qty: '1', unit: 'компл', source: 'purchase', price: '0' },
      { name: 'Кран для монтажа ДУ 800', qty: '1', unit: 'усл', source: 'rent', price: '0' },
      { name: 'Прокладки, крепёж', qty: '1', unit: 'компл', source: 'purchase', price: '0' }
    ],
    summary: 'Комплекс сварочно-монтажных работ по замене запорной арматуры смесителей '
      + 'ВОС, АО СЛПК. Пять комплектов по списку позиций заказчика: дренаж смесителя №1 '
      + '(ДУ200), входные задвижки ДУ 800 смесителей №2, №3, №4 и дренаж смесителя №4. '
      + 'Цель — обеспечение водоснабжения комбината.',
    volume: 'Список позиций заказчика: 5 комплектов. Дренажная З/А смесителя №1 — ДУ200, '
      + 'входные задвижки смесителей №2–№4 — ДУ 800.',
    risks: 'СМР на действующем производстве: нужны сварщики с допуском НАКС и контроль швов. '
      + 'ДУ 800 — тяжёлая арматура, нужен кран и такелажная оснастка. Работы, вероятно, в '
      + 'остановочный период — сроки сжатые. Арматуру поставляет заказчик: проверить сроки '
      + 'поставки, иначе бригада простаивает.',
    recommendation: 'Участвовать. Объём понятный — 5 комплектов. Ключевое: наличие сварщиков '
      + 'с НАКС и такелажа под ДУ 800. Уточнить у заказчика сроки поставки арматуры и окно '
      + 'остановки — от этого зависит, не будет ли простоя.',
    customerQuestions: [
      'Когда заказчик поставит задвижки ДУ 800 и арматуру дренажа?',
      'Какое окно остановки производства и сколько времени даётся на каждый смеситель?',
      'Требуется ли контроль швов (РК/УЗК) и за чей счёт?'
    ]
  },
  2189: {
    positions: [
      {
        name: 'Монтаж временных взрывозащищённых линий вентиляции и освещения в резервуарах',
        category: 'vessels', method: 'clean',
        volume: 12, unit: 'апп', fouling: 'heavy',
        tech: 'Взрывозащищённое оборудование, вентиляторы'
      },
      {
        name: 'Откачка технологического остатка НГВЖ и подтоварной воды в коммуникации Заказчика',
        category: 'vessels', method: 'clean',
        volume: 1500, unit: 'м3', fouling: 'heavy',
        tech: 'Насосы, герметичные ёмкости'
      },
      {
        name: 'Мойка и зачистка внутренних поверхностей аппаратов до чистого металла от НГВЖ и донных отложений',
        category: 'vessels', method: 'clean',
        volume: 2000, unit: 'м3', fouling: 'heavy',
        tech: 'Гидроочистка, ручной инструмент, ветошь'
      },
      {
        name: 'Дегазация аппаратов до норм ПБ под огневые работы (0,00 мг/дм³, H2S ниже ПДК)',
        category: 'vessels', method: 'clean',
        volume: 12, unit: 'апп', fouling: 'heavy',
        tech: 'Газоанализаторы, принудительная вентиляция'
      },
      {
        name: 'Сбор, транспортирование и утилизация шлама очистки по актам взвешивания',
        category: 'vessels', method: 'clean',
        volume: 120, unit: 'т', fouling: 'heavy',
        tech: 'Самосвал, полигон с лицензией'
      }
    ],
    schedule: { start: '2027-03-01', days: 300, shifts: 2, shiftHours: 12, trips: 8 },
    mtr: [
      { name: 'Насосы для откачки НГВЖ', qty: '3', unit: 'шт', source: 'own', price: '0' },
      { name: 'Герметичные ёмкости', qty: '6', unit: 'шт', source: 'own', price: '0' },
      { name: 'Взрывозащищённые светильники и вентиляторы', qty: '1', unit: 'компл', source: 'own', price: '0' },
      { name: 'Газоанализаторы', qty: '2', unit: 'шт', source: 'own', price: '0' },
      { name: 'Ветошь, ТМС, расходники', qty: '1', unit: 'компл', source: 'purchase', price: '0' }
    ],
    summary: 'Зачистка, дегазация и подготовка резервуаров под огневые работы на объектах '
      + 'Западно-Бурейкинского, Сунчелеевского, Нуркеевского и Актанышского месторождений '
      + 'ООО МНКТ. Срок с 01.03.2027 по 31.12.2027. С утилизацией шлама по актам взвешивания.',
    volume: 'Перечень объектов ТЗ: аппараты ёмкостные V=200 и 50 м³, отстойники ОБН-200 и '
      + 'ОГ-200П, газосепараторы V=4 м³, подземные ёмкости V=1,5…25 м³. Ориентировочный объём '
      + 'донного шлама 0,5…10 т на объект. Объёмы ориентировочные, оплата по факту.',
    risks: 'ТЗ прямо называет объёмы ориентировочными: оплата идёт по фактически '
      + 'утилизированному весу шлама (акты взвешивания). Значит выручка зависит от факта, '
      + 'а не от заявленного объёма — риск недобора. Работы на действующих объектах добычи '
      + 'нефти: взрывозащищённое оборудование, дегазация до 0,00 мг/дм³, содержание H2S ниже '
      + 'ПДК. Нужна лицензия Росприроднадзора на обращение с отходами.',
    recommendation: 'Участвовать с оговоркой: считать по ориентировочным объёмам, а в договоре '
      + 'фиксировать расчёт по факту утилизации. Основная маржа — в утилизации шлама, её '
      + 'просчитывать отдельно по весу. Заранее согласовать полигон и тариф.',
    customerQuestions: [
      'Какой полигон принимает шлам и по какому тарифу за тонну?',
      'Кто оплачивает взвешивание и оформление актов приёма-передачи отходов?',
      'Есть ли гарантированный минимальный объём шлама на 2027 год?',
      'Какой класс опасности шлама и требуется ли паспорт отхода?'
    ]
  }
};

async function openCard(page, id) {
  await page.evaluate((tid) => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const row = rows.find((r) => new RegExp('#' + tid + '\\b').test(r.textContent || ''));
    const btn = row && Array.from(row.querySelectorAll('button')).find((x) => /Отчёт/i.test(x.textContent || ''));
    if (btn) btn.click();
  }, id);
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
}

let checks = 0; let fails = 0;
const ok = (n, c, e) => {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
};

(async () => {
  const tok = jwt.sign({
    id: 3474, login: 'n.androsov', name: 'Андросов Никита Андреевич',
    role: 'PM', pinVerified: true
  }, SECRET, { expiresIn: '6h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'asgard-81-89-' + Date.now()),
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

  for (const idKey of Object.keys(DATA)) {
    const tenderId = Number(idKey);
    const data = DATA[idKey];
    const dir = path.join(OUT, String(tenderId));
    fs.mkdirSync(dir, { recursive: true });

    console.log('\n=== #' + tenderId + ' ===');
    ok('#' + tenderId + ': открылась', await openCard(page, tenderId));
    await clearDv(page);

    for (let i = 0; i < data.positions.length; i += 1) {
      const p = data.positions[i];
      await page.evaluate(() => {
        const add = document.querySelector('[data-rp-dv-act="add"]');
        if (add) add.click();
      });
      await sleep(1600);
      await page.evaluate((idx, d) => {
        const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
        if (!row) return;
        const set = (f, v) => {
          const el = row.querySelector('[data-rp-dv-field="' + f + '"]');
          if (!el) return;
          el.value = String(v);
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        set('name', d.name);
        set('volume', d.volume);
        set('unit', d.unit);
        if (d.fouling) set('fouling', d.fouling);
        if (d.tech) set('tech_equip', d.tech);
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

      // Если норма не дала часов — ставим экспертную оценку по режиму
      const got = await page.evaluate((idx) => {
        const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
        if (!row) return 0;
        const outEl = row.querySelector('[data-rp-dv-hours-out]');
        const mhEl = row.querySelector('[data-rp-dv-field="mh"]');
        return Number(String((outEl && outEl.textContent) || (mhEl && mhEl.value) || '').replace(/[^\d.]/g, '')) || 0;
      }, i);

      if (!(got > 0) && p.hours) {
        await page.evaluate((idx, h) => {
          const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
          if (!row) return;
          const mode = row.querySelector('[data-rp-dv-field="labor_mode"]');
          if (mode) { mode.value = 'hours'; mode.dispatchEvent(new Event('change', { bubbles: true })); }
          setTimeout(() => {
            const el = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"] [data-rp-dv-field="mh"]');
            if (el) { el.value = String(h); el.dispatchEvent(new Event('change', { bubbles: true })); }
          }, 800);
        }, i, p.hours);
        await sleep(2600);
      }
      const finalHours = await page.evaluate((idx) => {
        const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
        if (!row) return '—';
        const outEl = row.querySelector('[data-rp-dv-hours-out]');
        const mhEl = row.querySelector('[data-rp-dv-field="mh"]');
        return (outEl && outEl.textContent) || (mhEl && mhEl.value) || '—';
      }, i);
      console.log('  ' + (i + 1) + '. ' + p.name.slice(0, 44) + ' → ' + finalHours);
    }

    await page.evaluate((d) => {
      const setT = (k, v) => {
        const el = document.querySelector('[data-tech="schedule.' + k + '"]');
        if (el) { el.value = String(v); el.dispatchEvent(new Event('change', { bubbles: true })); }
      };
      setT('start_plan', d.start);
      setT('work_days', d.days);
      setT('shift_mode', d.shifts);
      setT('shift_hours', d.shiftHours);
      setT('trip_count', d.trips);
    }, data.schedule);
    await sleep(3000);

    for (let i = 0; i < data.mtr.length; i += 1) {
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
      }, i, data.mtr[i]);
      await sleep(1100);
    }

    await page.evaluate((d) => {
      const put = (id, v) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      put('rpSummary', d.summary);
      put('rpVolumeSummary', d.volume);
      put('rpRisks', d.risks);
      put('rpRecommendation', d.recommendation);
    }, data);
    await sleep(4000);

    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(9000);
    await openCard(page, tenderId);
    await sleep(3000);
    const after = await page.evaluate(() => ({
      rows: document.querySelectorAll('.rp-dv-row').length,
      mh: Array.from(document.querySelectorAll('[data-rp-dv-field="mh"]'))
        .reduce((s, e) => s + (Number(e.value) || 0), 0),
      out: Array.from(document.querySelectorAll('[data-rp-dv-hours-out]'))
        .reduce((s, e) => s + (Number(String(e.textContent).replace(/[^\d.]/g, '')) || 0), 0),
      mtr: document.querySelectorAll('[data-mtr-row]').length,
      start: (document.querySelector('[data-tech="schedule.start_plan"]') || {}).value || ''
    }));
    console.log('  итог: строк ' + after.rows + ', чел·ч ' + (after.mh + after.out)
      + ', МТР ' + after.mtr + ', старт ' + after.start);
    ok('#' + tenderId + ': позиции', after.rows === data.positions.length, 'строк ' + after.rows);
    ok('#' + tenderId + ': часы', after.mh + after.out > 0, 'чел·ч ' + (after.mh + after.out));
    ok('#' + tenderId + ': МТР', after.mtr >= data.mtr.length - 1, 'позиций ' + after.mtr);

    await page.screenshot({ path: path.join(dir, 'final.png'), fullPage: true });
    await page.evaluate(() => { const x = document.getElementById('rpExit'); if (x) x.click(); });
    await sleep(2500);
  }

  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 2).join(' | '));
  await b.close();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
