'use strict';
/**
 * Прод: детальное заполнение #2187, #2176, #2184, #2183.
 *
 * ── Что известно по документам ──────────────────────────────────────────
 * #2187 (ИСО Красноярск, гидродинамическая промывка растворопроводов):
 *   В запросе (ИсоКР-Проект-Исх-03050/26) есть только ссылка на «Ведомость
 *   дефектов № 493-26 от 17.11.2026» как приложение. Самого документа в
 *   комплекте нет — объём неизвестен. Ставим экспертную оценку с пометкой и
 *   вопрос заказчику.
 * #2176 (Сахалинская энергия, ремонт факельного оголовка):
 *   в ТЗ только состав работ (разборка → дефектация → ремонт → сборка) и
 *   форма КП. Количественных объёмов нет. Требуется референс-лист по
 *   факельным оголовкам за 5 лет.
 * #2184 (Арктикгаз, приготовление растворов):
 *   ТЗ даёт предмет и требования, но не объём в м³ — работы по заявкам на
 *   месторождениях. Часы — оценка годового объёма.
 * #2183 (Газпром Ямбург, ремонт трубопроводов):
 *   сводная ведомость объёмов (Форма 1.2.1) пустая, её заполняет участник.
 *   Объёмы рассыпаны по дефектным ведомостям и чертежам. Ставим оценку
 *   сверху и требуем сводную ведомость у заказчика.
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
  2187: {
    positions: [
      {
        name: 'Гидродинамическая промывка растворопроводов и оборудования ГОУ АО РУСАЛ Красноярск',
        volume: 1, unit: 'компл', hours: 480,
        tech: 'Установка ГДО высокого давления'
      },
      {
        name: 'Подготовительные и заключительные работы, сбор и вывоз отходов промывки',
        volume: 1, unit: 'компл', hours: 120,
        tech: 'Ёмкости, самосвал'
      }
    ],
    schedule: { start: '2026-12-07', days: 20, shifts: 2, shiftHours: 12, trips: 1 },
    mtr: [
      { name: 'Установка гидродинамической очистки', qty: '1', unit: 'компл', source: 'own', price: '0' },
      { name: 'Ёмкости для отходов промывки', qty: '4', unit: 'шт', source: 'own', price: '0' },
      { name: 'СИЗ и спецодежда', qty: '1', unit: 'компл', source: 'own', price: '0' }
    ],
    summary: 'Гидродинамическая промывка растворопроводов и оборудования ГОУ АО РУСАЛ '
      + 'Красноярск, филиал ООО ИСО. Запрос ИсоКР-Проект-Исх-03050/26 от 17.11.2026.',
    volume: 'В запросе указана только ссылка на «Ведомость дефектов № 493-26 от 17.11.2026» '
      + 'как приложение. Самой ведомости в комплекте документов нет — точные метры и '
      + 'количество оборудования не установлены. Часы стоят экспертной оценкой.',
    risks: 'КРИТИЧНО: ведомость дефектов № 493-26, где указаны объёмы, в комплекте '
      + 'отсутствует. Без неё объём и цена — оценка. Работа на действующем производстве '
      + 'РУСАЛ: пропускной режим, требования по охране труда, возможно согласование '
      + 'каждого выхода на площадку.',
    recommendation: 'Подавать только после получения ведомости дефектов № 493-26. Сейчас '
      + 'объём неизвестен — цена будет оценочной и может уйти от факта в разы. '
      + 'Запросить документ у заказчика до подачи.',
    customerQuestions: [
      'Пришлите ведомость дефектов № 493-26 от 17.11.2026 — без неё объём неизвестен.',
      'Какие именно растворопроводы и оборудование ГОУ входят в объём (метры, диаметры, количество единиц)?',
      'Куда и по какому тарифу вывозятся отходы промывки?'
    ]
  },
  2176: {
    positions: [
      {
        name: 'Разборка, дефектация и входной контроль факельного оголовка низкого давления',
        volume: 1, unit: 'компл', hours: 240,
        tech: 'Грузозахватные приспособления, контроль'
      },
      {
        name: 'Ремонтно-восстановительные работы оголовка с конструктивом поддува воздуха',
        volume: 1, unit: 'компл', hours: 960,
        tech: 'Сварка, механообработка, контроль швов'
      },
      {
        name: 'Сборка, упаковка и подготовка оголовка к отгрузке',
        volume: 1, unit: 'компл', hours: 160,
        tech: 'Упаковка, тара'
      }
    ],
    schedule: { start: '2026-12-04', days: 30, shifts: 2, shiftHours: 12, trips: 1 },
    mtr: [
      { name: 'Материалы для ремонта корпуса и поддува', qty: '1', unit: 'компл', source: 'purchase', price: '0' },
      { name: 'Сварочные материалы, электроды', qty: '1', unit: 'компл', source: 'purchase', price: '0' },
      { name: 'Упаковка и тара', qty: '1', unit: 'компл', source: 'purchase', price: '0' }
    ],
    summary: 'Ремонт факельного оголовка низкого давления с конструктивом поддува воздуха '
      + 'для эффективности горения. ООО «Сахалинская энергия». Объём задан комплектом: '
      + 'разборка и дефектация → ремонтно-восстановительные работы → сборка и упаковка.',
    volume: 'В ТЗ только состав работ и форма КП. Количественных объёмов нет: '
      + 'ни массы, ни количества оголовков. Объём определяется дефектацией после разборки.',
    risks: 'КРИТИЧНО: заказчик требует референс-лист по ремонту факельных оголовков с '
      + 'поддувом воздуха за последние 5 лет. Если опыта нет — отклонение по формальному '
      + 'требованию. Объём работ определяется после дефектации, поэтому цена может '
      + 'измениться. Факельная система — требования взрывобезопасности.',
    recommendation: 'Подавать при наличии референса по факельным оголовкам с поддувом '
      + 'воздуха. Цену давать с оговоркой пересчёта после дефектации: иначе рискуем '
      + 'зафиксировать стоимость работ, объём которых не знаем.',
    customerQuestions: [
      'Есть ли дефектная ведомость на оголовок — что именно подлежит замене?',
      'Какой тип и типоразмер оголовка, сколько единиц в объёме?',
      'Кто даёт материалы (корпус, поддув) — заказчик или подрядчик?',
      'Какие критерии приёмки после ремонта (испытания, контроль швов)?'
    ]
  },
  2184: {
    positions: [
      {
        name: 'Приготовление полимер-глинистых и полимер-солевых растворов (РВО до 2,2 г/см³)',
        volume: 1, unit: 'компл', hours: 2400,
        tech: 'Смесительные установки, лаборатория'
      },
      {
        name: 'Приготовление блокирующих составов (БС)',
        volume: 1, unit: 'компл', hours: 960,
        tech: 'Смесительные установки'
      },
      {
        name: 'Инженерное сопровождение приготовления РВО и БС на месторождениях',
        volume: 1, unit: 'компл', hours: 1200,
        tech: 'Лаборатория, специалисты'
      }
    ],
    schedule: { start: '2027-01-11', days: 330, shifts: 2, shiftHours: 12, trips: 12 },
    mtr: [
      { name: 'Химреагенты для РВО (по заявкам)', qty: '1', unit: 'компл', source: 'purchase', price: '0' },
      { name: 'Бентонит, соль, полимеры', qty: '1', unit: 'компл', source: 'purchase', price: '0' },
      { name: 'Смесительное оборудование', qty: '1', unit: 'компл', source: 'own', price: '0' }
    ],
    summary: 'Приготовление и сопровождение приготовления полимер-глинистых и '
      + 'полимер-солевых растворов, блокирующих составов, инженерное сопровождение. '
      + 'Месторождения всех лицензионных участков АО «Арктикгаз», ЯНАО.',
    volume: 'ТЗ задаёт предмет и требования, но НЕ фиксирует объём в м³: работы ведутся по '
      + 'заявкам на месторождениях в течение 2027 года. Часы — оценка годового объёма.',
    risks: 'Объём не задан числом — только предмет и требования. Выручка зависит от '
      + 'количества заявок, планировать сложно. Нужны лаборатория, склады химреагентов и '
      + 'персонал на месторождениях в ЯНАО — логистика дорогая. Возможна потребность в '
      + 'лицензии на обращение с отходами бурения.',
    recommendation: 'Участвовать только при наличии базы химреагентов и персонала в ЯНАО. '
      + 'Иначе логистика съест маржу. Цену давать ставкой за м³ и за сутки сопровождения, '
      + 'а не фиксированной суммой за год — объём неизвестен.',
    customerQuestions: [
      'Какое плановое количество растворов в м³ на 2027 год по каждому месторождению?',
      'Есть ли гарантированный минимальный объём заявок или он плавающий?',
      'Кто обеспечивает химреагенты — заказчик или подрядчик?',
      'Нужна ли лицензия на обращение с отходами бурения и кто её оформляет?'
    ]
  },
  2183: {
    positions: [
      {
        name: 'Ремонт межпромысловых трубопроводов, коллекторов и внутриплощадочных сетей добычи газа ЯНГКМ и ЗНГКМ',
        volume: 1, unit: 'компл', hours: 24000,
        tech: 'Сварка, такелаж, контроль швов (РК/УЗК)'
      },
      {
        name: 'Антикоррозийная защита металлоконструкций системой СБЭ-111 «УНИПОЛ»',
        volume: 1, unit: 'компл', hours: 4800,
        tech: 'Пескоструй, грунт-эмаль СБЭ-111'
      },
      {
        name: 'Вывоз металлолома и строительного мусора на полигон г. Новый Уренгой',
        volume: 1, unit: 'компл', hours: 960,
        tech: 'Самосвал, полигон ТСО'
      }
    ],
    schedule: { start: '2027-01-11', days: 355, shifts: 2, shiftHours: 12, trips: 24 },
    mtr: [
      { name: 'Грунт-эмаль СБЭ-111 «УНИПОЛ»', qty: '1', unit: 'компл', source: 'purchase', price: '0' },
      { name: 'Абразив для подготовки поверхности', qty: '1', unit: 'компл', source: 'purchase', price: '0' },
      { name: 'Сварочные материалы, электроды', qty: '1', unit: 'компл', source: 'purchase', price: '0' }
    ],
    summary: 'Ремонт межпромысловых трубопроводов, коллекторов, внутриплощадочных сетей '
      + 'добычи газа ЯНГКМ и ЗНГКМ для нужд ООО «Газпром добыча Ямбург» в 2027 году. '
      + 'Заказчик отбора — ООО «ГСП Ремонт». Работы в ЯНАО, действующие газовые объекты.',
    volume: 'Сводная ведомость объёмов (Форма 1.2.1) в комплекте ПУСТАЯ — её заполняет '
      + 'участник. Фактические объёмы рассыпаны по дефектным ведомостям и рабочим чертежам: '
      + 'ремонт стыков по диаметрам Ду32…Ду159, антикоррозийная защита по площади, вывоз '
      + 'металлолома по тоннам и километрам. Часы — оценка сверху.',
    risks: 'КРИТИЧНО: сводной ведомости объёмов нет, объём рассыпан по чертежам. Без '
      + 'обсчёта по каждой дефектной ведомости цена будет фантазией. Работы в ЯНАО '
      + '(Ямбург, Заполярное) в зимний период, действующие газовые объекты — требования '
      + 'промбезопасности и допусков. Заказчик отбора — ООО «ГСП Ремонт», не сам Газпром: '
      + 'проверить платёжеспособность и условия договора.',
    recommendation: 'Подавать только с полным обсчётом по дефектным ведомостям. Масштаб '
      + 'работ большой (год), требует постоянного присутствия бригад в ЯНАО. Сначала '
      + 'запросить сводную ведомость или разрешение считать по чертежам.',
    customerQuestions: [
      'Есть ли сводная ведомость объёмов помимо дефектных ведомостей и чертежей?',
      'Какие объёмы по каждому месторождению (ЯНГКМ, ЗНГКМ) на 2027 год?',
      'Какие требования к сварщикам (НАКС, группы) и контролю швов (РК/УЗК)?',
      'Условия договора с ООО «ГСП Ремонт»: оплата, аванс, сроки закрытия актов?'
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
  }, SECRET, { expiresIn: '8h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'asgard-rest-' + Date.now()),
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
        if (d.tech) set('tech_equip', d.tech);
      }, i, p);
      await sleep(1300);

      // Сразу режим «часы» и значение — объёмов в документах нет,
      // поэтому норма всё равно не посчитает.
      await page.evaluate((idx) => {
        const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
        if (!row) return;
        const mode = row.querySelector('[data-rp-dv-field="labor_mode"]');
        if (mode) { mode.value = 'hours'; mode.dispatchEvent(new Event('change', { bubbles: true })); }
      }, i);
      await sleep(2200);
      await page.evaluate((idx, h) => {
        const el = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"] [data-rp-dv-field="mh"]');
        if (el) { el.value = String(h); el.dispatchEvent(new Event('change', { bubbles: true })); }
      }, i, p.hours);
      await sleep(1500);

      const got = await page.evaluate((idx) => {
        const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
        const el = row && row.querySelector('[data-rp-dv-field="mh"]');
        return el ? el.value : '';
      }, i);
      console.log('  ' + (i + 1) + '. ' + p.name.slice(0, 44) + ' → ' + got + ' ч');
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
    await sleep(4500);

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
      start: (document.querySelector('[data-tech="schedule.start_plan"]') || {}).value || '',
      risks: (document.getElementById('rpRisks') || {}).value || ''
    }));
    console.log('  итог: строк ' + after.rows + ', чел·ч ' + (after.mh + after.out)
      + ', МТР ' + after.mtr + ', старт ' + after.start);
    ok('#' + tenderId + ': позиции', after.rows === data.positions.length, 'строк ' + after.rows);
    ok('#' + tenderId + ': часы', after.mh + after.out > 0, 'чел·ч ' + (after.mh + after.out));
    ok('#' + tenderId + ': МТР', after.mtr >= data.mtr.length - 1, 'позиций ' + after.mtr);
    ok('#' + tenderId + ': риски заполнены', after.risks.length > 60, after.risks.slice(0, 40));

    await page.screenshot({ path: path.join(dir, 'final.png'), fullPage: true });
    await page.evaluate(() => { const x = document.getElementById('rpExit'); if (x) x.click(); });
    await sleep(2500);
  }

  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 2).join(' | '));
  await b.close();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
