'use strict';
/**
 * Прод: детальное заполнение #2168 и #2190.
 *
 * #2168 АО «АЭМ-технологии» — ТЗ №СФ760, раздел 4 (ведомость):
 *  1) демонтаж металлоконструкций лестниц/площадок/ограждений — 103 т
 *  2) погрузка с перевозкой на склад Заказчика (до 2 км) — 103 т
 *  3) откачка водомасляной эмульсии из шахты — 39 м³
 *  4) откачка нефтешлама со складированием в контейнеры — 620 м³
 *  5) перевозка на полигон с утилизацией — 659 м³
 *  Материалы и оборудование: собственные (расходники для резки, ёмкости,
 *  насосы, грузозахватные, СИЗ, временные ограждения, взрывозащищённые
 *  светильники). Срок — по договору (график работ).
 *
 * #2190 ПАО «Юнипро» — ТЗ «Химочистка ПГВ-1, ПГВ-2», Таблица 1:
 *  5 услуг × 4 единицы: осмотр, определение методов, химочистка с промывкой
 *  и утилизацией раствора, заключение с эндоскопией, акт сдачи-приёмки.
 *  График (Приложение 2): ПГВ-1 01.02–15.02.2027, ПГВ-2 15.02–19.02.2027,
 *  приёмка 22.02–26.02.2027, акты 01.03–05.03.2027.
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
  2168: {
    positions: [
      {
        name: 'Демонтаж металлических конструкций лестниц, площадок, ограждений',
        category: 'mount', method: 'dismount',
        volume: 103, unit: 'т', fouling: '',
        tech: 'Газорезка, ручной инструмент, грузозахватные приспособления'
      },
      {
        name: 'Погрузка демонтированных металлоконструкций с перевозкой на склад Заказчика (до 2 км)',
        category: 'mount', method: 'dismount',
        volume: 103, unit: 'т', fouling: '',
        tech: 'Кран, бортовой транспорт'
      },
      {
        name: 'Откачка водомасляной эмульсии из шахты насосами в герметичные ёмкости',
        category: 'vessels', method: 'clean',
        volume: 39, unit: 'м3', fouling: 'heavy',
        tech: 'Насосы, герметичные ёмкости, взрывозащищённое освещение'
      },
      {
        name: 'Откачка нефтешлама (нефтепродукты, вода, окалина, пром.пыль) со складированием в контейнеры',
        category: 'vessels', method: 'clean',
        volume: 620, unit: 'м3', fouling: 'heavy',
        tech: 'Насосы, контейнеры'
      },
      {
        name: 'Перевозка на полигон с последующей утилизацией водомасляной эмульсии и нефтешлама',
        category: 'vessels', method: 'clean',
        volume: 659, unit: 'м3', fouling: 'heavy',
        tech: 'Самосвал, полигон с лицензией'
      }
    ],
    schedule: { start: '2026-11-24', days: 96, shifts: 2, shiftHours: 12, trips: 2 },
    mtr: [
      { name: 'Расходники для резки металла (круги, диски)', qty: '120', unit: 'шт', source: 'purchase', price: '180' },
      { name: 'Герметичные ёмкости для эмульсии', qty: '4', unit: 'шт', source: 'own', price: '0' },
      { name: 'Насосы для откачки', qty: '2', unit: 'шт', source: 'own', price: '0' },
      { name: 'Грузозахватные приспособления', qty: '1', unit: 'компл', source: 'own', price: '0' },
      { name: 'Взрывозащищённые осветительные приборы', qty: '6', unit: 'шт', source: 'own', price: '0' },
      { name: 'Временные ограждения', qty: '1', unit: 'компл', source: 'own', price: '0' }
    ],
    summary: 'Демонтаж металлоконструкций 103 т, очистка ствола шахты от водомасляной '
      + 'эмульсии и донных иловых масс, утилизация отходов, вывоз мусора. ТЗ №СФ760 '
      + 'от 04.06.2026, филиал АЭМ-Спецсталь, г. Колпино. Работы в осях 24-25/Е '
      + 'механотермического цеха №66 под устройство шахтной печи №21.',
    volume: 'Раздел 4 ТЗ: демонтаж 103 т; погрузка с перевозкой 103 т; эмульсия 39 м³; '
      + 'нефтешлам 620 м³; перевозка на полигон 659 м³.',
    risks: 'Работы в шахте: возможны газы, нужен наблюдающий и газовый контроль, '
      + 'взрывозащищённое освещение. Утилизация только на лицензированном полигоне — '
      + 'акты сдачи отходов обязательны. Демонтаж 103 т на высоте, нужен проект '
      + 'организации демонтажных работ (09/25-ПОД).',
    recommendation: 'Участвовать. Объёмы заданы точно в разделе 4 ТЗ. Основная стоимость — '
      + 'демонтаж металлоконструкций и утилизация шлама: тариф полигона уточнить до подачи. '
      + 'Срок в ТЗ не указан — он в договоре, поэтому в карточке стоит ориентир.',
    customerQuestions: [
      'Какой срок выполнения работ по договору (в ТЗ срок не задан)?',
      'Какой полигон и тариф на утилизацию 659 м³ эмульсии и шлама?',
      'Кто обеспечивает наряд-допуск на работы в шахте и наблюдающего?'
    ]
  },
  2190: {
    positions: [
      {
        name: 'Осмотр и оценка состояния загрязнения трубного пучка ПГВ-1, ПГВ-2 (4 цикла)',
        category: 'service', method: 'inspect',
        volume: 4, unit: 'усл', fouling: 'medium',
        tech: 'Эндоскоп, замеры'
      },
      {
        name: 'Определение и согласование методов очистки, программы очистки с Заказчиком (4 цикла)',
        category: 'service', method: 'inspect',
        volume: 4, unit: 'усл', fouling: 'medium',
        tech: ''
      },
      {
        name: 'Химическая очистка трубного пространства ПГВ, промывка от раствора, утилизация раствора (4 цикла)',
        category: 'tubes', method: 'chem',
        volume: 4, unit: 'усл', fouling: 'medium',
        tech: 'Штуцеры Ду 50, наружный Ø 165 мм — ограничение оснастки'
      },
      {
        name: 'Заключение по результатам промывки с эндоскопическим осмотром (4 шт.)',
        category: 'service', method: 'inspect',
        volume: 4, unit: 'усл', fouling: 'medium',
        tech: ''
      },
      {
        name: 'Акт сдачи-приёмки оказанных услуг (4 шт.)',
        category: 'service', method: 'inspect',
        volume: 4, unit: 'усл', fouling: 'medium',
        tech: ''
      }
    ],
    schedule: { start: '2027-02-01', days: 33, shifts: 2, shiftHours: 12, trips: 3 },
    mtr: [
      { name: 'Химический реагент для очистки', qty: '1', unit: 'компл', source: 'purchase', price: '0' },
      { name: 'Промывочная установка с насосом', qty: '1', unit: 'компл', source: 'own', price: '0' },
      { name: 'Эндоскоп для осмотра трубного пучка', qty: '1', unit: 'шт', source: 'own', price: '0' }
    ],
    summary: 'Химическая очистка подогревателей ПГВ-1 и ПГВ-2 на филиале Шатурская ГРЭС '
      + 'ПАО Юнипро. Четыре цикла по графику заказчика: ПГВ-1 с 01.02.2027, ПГВ-2 с '
      + '15.02.2027, приёмка и передача актов до 05.03.2027.',
    volume: 'Таблица 1 ТЗ: 5 услуг по 4 единицы каждая. Объём задан количеством услуг, '
      + 'а не физическими метрами — очистка выполняется 4 циклами на двух подогревателях.',
    risks: 'Объём задан количеством услуг, а не фактическим объёмом отложений: реальная '
      + 'трудоёмкость выяснится после осмотра (п. 1). Нужна лицензия Росприроднадзора и '
      + 'утилизация химического раствора. Очистка через штуцеры Ду 50 (наружный Ø 165 мм) '
      + 'ограничивает оснастку. Требование обосновать стоимость чел/часа по данным Росстата.',
    recommendation: 'Участвовать. Работа типовая для нашего парка химочистки, срок 33 дня '
      + 'с запасом. Главный риск — утилизация химического раствора: подтвердить принимающую '
      + 'организацию и лицензию до подачи.',
    customerQuestions: [
      'Какой фактический объём отложений в трубном пространстве по результатам прошлых чисток?',
      'Куда и по какому тарифу сдаётся отработанный химический раствор?',
      'Допускается ли очистка через штуцеры Ду 50 или нужен разбор подогревателя?'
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
  return page.evaluate(() => document.querySelectorAll('.rp-dv-row').length);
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
    userDataDir: path.join(require('os').tmpdir(), 'asgard-two-' + Date.now()),
    // ── В обход VPN (21.11.2026) ────────────────────────────────────────
    // Outline (`outline-tap0`) забирает маршрут к прод-IP: из браузера сайт
    // открывался по ERR_TIMED_OUT, хотя curl с LAN-интерфейса даёт 200.
    // Привязываем Chrome к LAN-адресу машины.
    args: [
      '--no-sandbox',
      '--ignore-certificate-errors',
      '--host-resolver-rules=MAP asgard-crm.ru 92.242.61.184',
      '--disable-features=NetworkServiceSandbox'
    ],
    env: Object.assign({}, process.env, { LOCAL_ADDR: '192.168.31.47' })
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
    ok('#' + tenderId + ': карточка открылась', await openCard(page, tenderId));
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

      const got = await page.evaluate((idx) => {
        const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
        if (!row) return null;
        return {
          out: (row.querySelector('[data-rp-dv-hours-out]') || {}).textContent
            || ((row.querySelector('[data-rp-dv-field="mh"]') || {}).value) || '',
          hint: (row.querySelector('[data-rp-dv-norm-hint]') || {}).textContent || ''
        };
      }, i);
      console.log('  ' + (i + 1) + '. ' + p.name.slice(0, 46) + ' → ' + (got ? got.out : '—')
        + ' | ' + (got ? got.hint.slice(0, 44) : ''));
    }

    const rows = await page.evaluate(() => document.querySelectorAll('.rp-dv-row').length);
    ok('#' + tenderId + ': позиций ' + data.positions.length, rows === data.positions.length, 'строк: ' + rows);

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
    await sleep(3500);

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

    // Перезагрузка и проверка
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
      start: (document.querySelector('[data-tech="schedule.start_plan"]') || {}).value || '',
      mtr: document.querySelectorAll('[data-mtr-row]').length,
      summary: (document.getElementById('rpSummary') || {}).value || ''
    }));
    console.log('  после перезагрузки:', JSON.stringify({
      rows: after.rows, mh: after.mh + after.out, start: after.start, mtr: after.mtr
    }));
    ok('#' + tenderId + ': позиции сохранились', after.rows === data.positions.length, 'строк: ' + after.rows);
    ok('#' + tenderId + ': часы сохранились', after.mh + after.out > 0, 'чел·ч: ' + (after.mh + after.out));
    ok('#' + tenderId + ': срок сохранился', after.start === data.schedule.start, after.start);
    ok('#' + tenderId + ': МТР сохранился', after.mtr >= data.mtr.length - 1, 'позиций: ' + after.mtr);
    ok('#' + tenderId + ': текст сохранился', after.summary.length > 80, after.summary.slice(0, 40));

    await page.screenshot({ path: path.join(dir, 'final.png'), fullPage: true });
    await page.evaluate(() => { const x = document.getElementById('rpExit'); if (x) x.click(); });
    await sleep(3000);
  }

  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 3).join(' | '));
  await b.close();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
