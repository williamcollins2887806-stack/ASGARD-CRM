#!/usr/bin/env node
'use strict';
/**
 * Генератор ТКП (полное КП) по промывке трубопроводов АГПЗ.
 *
 * Цены взяты из tmp/agpz_tkp_prices.json — он считается из себестоимости
 * (tmp/agpz_avd_split.py) и решений РП 25.11.2026:
 *   блок 1 (работа)   — маржа 50 % к себестоимости, цена за м.п.;
 *   блок 2 (простой)  — 30 % к себестоимости суток, оплата по факту;
 *   блок 3 (утилизация) — 4 000 000 ₽ без НДС, полигон или стоки заказчика;
 *   вода не входит — есть у заказчика;
 *   срок в ТКП — при непрерывной работе.
 *
 * Запуск на проде: node tools/gen_tkp_agpz.js
 * Режим проверки:  node tools/gen_tkp_agpz.js --dry
 */
const path = require('path');
const fs = require('fs');

// На проде скрипт лежит внутри /var/www/asgard-crm, локально — в рабочем дереве.
// Корень определяем по расположению файла, ASGARD_ROOT нужен только для запуска извне.
const ROOT = process.env.ASGARD_ROOT || path.resolve(__dirname, '..');
process.chdir(ROOT);

function loadEnv() {
  const env = {};
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_0-9]+)=(.*)$/);
    if (m) {
      const v = m[2].replace(/^"(.*)"$/, '$1');
      env[m[1]] = v;
      if (process.env[m[1]] == null || process.env[m[1]] === '') process.env[m[1]] = v;
    }
  }
  return env;
}

const DRY = process.argv.includes('--dry');
const env = DRY ? {} : loadEnv();

const PRICE_FILE = process.env.AGPZ_PRICE_FILE
  || path.join(ROOT, 'tmp/agpz_tkp_prices.json');

const CUSTOMER_NAME = 'ООО «Газпром переработка» (Астраханский ГПЗ)';
// ИНН головной организации ООО «Газпром переработка», КПП филиала Астраханский ГПЗ — 301943001.
// Источник: ЕГРЮЛ, проверено 25.11.2026 (rusprofile, b2book). Не выдумывать заново.
const CUSTOMER_INN = '1102054991';
const CUSTOMER_ADDRESS = '416160, Астраханская область, Красноярский район, с. Джанай';
const AUTHOR_ID = Number(process.env.AGPZ_AUTHOR_ID || 0) || null;

const price = JSON.parse(fs.readFileSync(PRICE_FILE, 'utf8'));

function round2(v) { return Math.round((Number(v) || 0) * 100) / 100; }
function fmt(v) {
  return Number(v || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtInt(v) {
  return Number(Math.round(v) || 0).toLocaleString('ru-RU');
}

const w = price.work;
const idle = price.idle;
const disp = price.disposal;
const t = price.trudyomkost;

// ── позиции таблицы стоимости ─────────────────────────────────────────────────
// Цена за м.п. и количество метров — чтобы заказчик видел и объём, и ставку.
const items = [
  {
    name: `Гидродинамическая промывка трубопровода Ø325 мм (${fmtInt(15000)} м.п.)`,
    unit: 'м.п.',
    qty: 15000,
    price: w.lines[0].price_per_m,
    total: w.lines[0].price
  },
  {
    name: `Гидродинамическая промывка трубопровода Ø89–108 мм (${fmtInt(1500)} м.п.)`,
    unit: 'м.п.',
    qty: 1500,
    price: w.lines[1].price_per_m,
    total: w.lines[1].price
  },
  {
    name: 'Приём, транспортирование и утилизация промывочных стоков и шлама '
      + '(вывоз на полигон; альтернатива — слив в системы заказчика)',
    unit: 'компл.',
    qty: 1,
    price: disp.price,
    total: disp.price
  }
];

const subtotal = round2(items.reduce((s, x) => s + x.total, 0));
const vatPct = price.meta.vat_pct;
const vatSum = round2(Math.round(subtotal * 100) * Math.round(vatPct * 100) / 10000 / 100);
const total = round2(subtotal + vatSum);

// ── текст ТКП ─────────────────────────────────────────────────────────────────
const deadlineText = `Срок выполнения работ — ${t.work_calendar_continuous} календарных суток `
  + 'при непрерывном режиме работ (без остановок на раскачку трубопровода). '
  + `При работе с перерывами на раскачку по 4 суток срок увеличивается до ${t.total_days} суток, `
  + 'а дни простоя оплачиваются отдельно по фактическому количеству.';

const ENDOSCOPE_M = Math.round((15000 + 1500) * 0.02);

const scope = [
  'Технология выполнения работ:',
  '— Мобилизация установки сверхвысокого давления 1100 бар / 140 л/мин, шлангов, кабельного барабана и насадок на объект.',
  '— Диагностика трубопровода видеоэндоскопом: ' + fmtInt(ENDOSCOPE_M) + ' м.п. — 2 % общей протяжённости '
    + '(15 000 м Ø325 мм и 1 500 м Ø89–108 мм). Съёмка до и после промывки, отчёт с видеофиксацией по участкам.',
  '— Отбор проб отложений и лабораторный анализ состава: твёрдость, плотность, химический состав '
    + '(барит, соли жёсткости, продукты коррозии, механические примеси).',
  '— Выбор окончательного технологического режима промывки по результатам анализа: давление, расход, '
    + 'тип насадок, скорость прохода. Режим согласовывается с заказчиком до начала основных работ.',
  '— Гидродинамическая промывка трубопровода Ø325 мм протяжённостью 15 000 м.п. через колодцы, '
    + 'участками между колодцами (около 80 м), с непрерывной откачкой шлама илососом.',
  '— Гидродинамическая промывка трубопровода Ø89–108 мм протяжённостью 1 500 м.п. участками по 20 м, '
    + 'две установки одновременно.',
  '— Контроль давления и состояния трубопровода, работа по наряду-допуску в газоопасной среде.',
  '— Сбор промывочных стоков и шлама, вывоз и утилизация на полигоне (либо слив в системы заказчика по его выбору).',
  '— Исполнительная документация: акты выполненных работ по участкам, ведомость фактически промытых метров, '
    + 'протокол лабораторного анализа отложений, отчёт видеоэндоскопии, акты учёта суток простоя '
    + 'и акты приёма стоков и шлама.',
  'Состав бригады на объекте: мастер по АВД, мастер по арматуре, 4 слесаря, инженерно-технический работник смены, '
    + 'наблюдающие и спасатели на постах работ в колодцах. Режим — две смены по 12 часов.',
  'Чем работаем: дизельная установка сверхвысокого давления 1100 бар / 140 л/мин с комплектом насадок Ø325 и Ø108, '
    + 'шланги высокого давления, кабельный барабан, педаль управления, видеоэндоскоп, средства индивидуальной защиты '
    + 'и шланговый СИЗОД для работ в среде с сероводородом.'
].join('\n');

const apparatus = items.map((it, i) => ({
  equipment: it.name,
  inventory_no: it.unit,
  // В колонке «Объём и расчётные данные» показываем и метры, и ставку за метр:
  // заказчик должен видеть, из чего сложилась сумма, а не только итог.
  tube_data: it.unit === 'м.п.'
    ? `${fmtInt(it.qty)} м.п. × ${fmt(it.price)} руб./м.п.`
    : `${fmtInt(it.qty)} ${it.unit}`,
  qty: String(it.qty),
  amount_no_vat: round2(it.total)
}));

const conditions = {
  mobilization: `Мобилизация установки и бригады — в течение 10 рабочих дней с даты подписания договора. ${deadlineText}`,
  personnel: 'Мастер по АВД — 2 чел., мастер по арматуре — 2 чел., слесари — 8 чел., ИТР смены — 2 чел., '
    + 'наблюдающие и спасатели — 8 чел. Всего 22 человека в двух сменах, режим 24/7 по 12 часов, '
    + 'плюс инженерно-технический работник участка — 23-й.',
  regime: 'Работа в две смены по 12 часов, режим 24/7. Работы в колодцах — по наряду-допуску, '
    + 'в газоопасной среде, с контролем воздушной среды и шланговым СИЗОД.',
  payment: 'Аванс 30 % в течение 5 банковских дней с даты подписания договора. '
    + 'Остаток — в течение 10 рабочих дней после подписания акта выполненных работ. '
    + `Простой между циклами промывки оплачивается по факту: ${fmtInt(idle.price_per_day)} руб. `
    + 'за одни сутки простоя без НДС, количество суток подтверждается двусторонним актом. '
    + 'Утилизация стоков и шлама — отдельной позицией по факту вывоза.',
  customer_resources: 'Доступ на объект и к колодцам, техническая вода в объёме до 140 л/мин, '
    + 'электроснабжение, место для размещения установки и персонала, приём откачанных стоков '
    + 'в системы заказчика (если выбран этот вариант вместо полигона).',
  price_summary: ''
};

// Цена за м.п. должна быть видна заказчику отдельной колонкой: он покупает метры,
// а не «работы целиком». Кладём ставку в данные строки, а не только в сумму.
const RATE_BY_NAME = new Map(items.map((it) => [it.name, it.price]));

const full = {
  object_name: 'Астраханский газоперерабатывающий завод, напорный трубопровод промстоков',
  basis: 'Обращение заказчика о промывке трубопроводов, технические данные объекта',
  conditions,
  scope,
  scope_boundary: 'Граница объёма — позиции настоящего коммерческого предложения. '
    + 'В цену входят: анализ отложений и выбор окончательного технологического режима, видеоэндоскопическая '
    + `диагностика ${fmtInt(ENDOSCOPE_M)} м.п. (2 % протяжённости), исполнительная документация, `
    + 'гидродинамическая промывка обоих трубопроводов, приём и утилизация стоков и шлама. '
    + 'В объём не входят: ремонт трубопровода при вскрытии свищей, опрессовка и гидроиспытание, '
    + 'химобработка, замена запорной арматуры.',
  apparatus,
  transport_amount: 0,
  table_labels: {
    tbl_title: 'СТОИМОСТЬ РАБОТ И ЗАТРАТ',
    tbl_col1: 'Наименование работ',
    tbl_col2: 'Ед. изм.',
    tbl_col3: 'Объём и ставка',
    tbl_col4: 'Кол-во',
    tbl_col5: 'Сумма без НДС, руб.'
  },
  cost_notes: 'Материально-техническое обеспечение — установка сверхвысокого давления, насадки, шланги, '
    + 'кабельный барабан, педаль, СИЗ и СИЗОД исполнителя.',
  acceptance: [
    'Приёмка работ — по акту выполненных работ с указанием фактически промытых метров по каждому диаметру.',
    'Количество суток простоя подтверждается двусторонним актом за подписью представителей сторон.',
    'Объём вывезенных и утилизированных стоков и шлама подтверждается актами взвешивания и приёма на полигоне.',
    'Гарантия на выполненные работы — 12 месяцев с даты подписания акта.'
  ].join('\n'),
  risks: [
    'Срок и стоимость зависят от своевременного отключения трубопровода и предоставления доступа к колодцам.',
    'Фактическую производительность промывки определяем на первом участке: состав отложений на объекте '
      + 'диагностикой не подтверждён. По результатам первого участка срок корректируется двусторонним актом.',
    '',
    'ПОРЯДОК ПЕРЕСЧЁТА ПО РЕЗУЛЬТАТАМ АНАЛИЗА ОТЛОЖЕНИЙ',
    'Стоимость рассчитана на отложения с твёрдостью от 2,5 по шкале Мооса и выше (барит, плотные солевые '
      + 'и коррозионные отложения) — под промывку установкой сверхвысокого давления.',
    'После получения лабораторного анализа, если фактическая твёрдость отложений окажется ниже 2 по шкале Мооса, '
      + 'предложение пересчитывается, и заказчику направляется альтернативный вариант — очистка скребком '
      + '(механическая очистка лебёдкой со скребком).',
    'Скребок дешевле и быстрее гидродинамической промывки, но неэффективен на отложениях с твёрдостью '
      + 'выше 1,8–2,5 по шкале Мооса: на таких отложениях есть риск повреждения трубопровода и застревания '
      + 'скребка между колодцами.',
    'На трубопроводах из ПНД применение скребка дополнительно опасно повреждением внутренней стенки: '
      + 'скребок оставляет задиры и риски, которые становятся очагами дальнейшего отложения и коррозии.',
    'Решение о переходе на скребок принимает заказчик после получения пересчитанного предложения. '
      + 'Исполнитель не применяет скребок на участках из ПНД и на отложениях с твёрдостью выше 2 по шкале Мооса, '
      + 'если заказчик не принял этот риск письменно.'
  ].join('\n'),
  customer_duties: [
    'Обеспечить отключение трубопровода на время работ и его последующую раскачку.',
    'Предоставить доступ ко всем колодцам на трассе и обслуживаемые люки.',
    'Обеспечить подачу технической воды в объёме до 140 л/мин.',
    'Обеспечить доступ к трубопроводу для отбора проб отложений и видеоэндоскопической диагностики.',
    'Назначить ответственное лицо для согласования порядка работ, наряда-допуска и приёмки результата.',
    'Определить место приёма промывочных стоков: системы заказчика либо полигон.',
    'Передать имеющуюся техническую документацию по трубопроводу: схему трассы, материал и годы укладки участков.'
  ].join('\n'),
  deliverables: [
    'Акт выполненных работ с ведомостью фактически промытых участков по каждому диаметру.',
    'Протокол лабораторного анализа отложений (состав, твёрдость по Моосу, плотность).',
    `Отчёт видеоэндоскопической диагностики ${fmtInt(ENDOSCOPE_M)} м.п. с видеофиксацией до и после промывки.`,
    'Акт учёта суток простоя между циклами промывки.',
    'Акты приёма и утилизации стоков и шлама.',
    'Отчёт о параметрах промывки по участкам (давление, расход, время прохода).'
  ].join('\n')
};

// Итог КП не включает простой: для заказчика это главная развилка. Пишем
// прямо в «Цене предложения», а не только мелким шрифтом в условиях оплаты.
full.conditions.price_summary =
  `${fmt(subtotal)} руб. без НДС; НДС ${vatPct}% — ${fmt(vatSum)} руб.; итого с НДС — ${fmt(total)} руб. `
  + 'Стоимость указана БЕЗ учёта простоя между циклами промывки. Простой оплачивается отдельно '
  + `по факту: ${fmtInt(idle.price_per_day)} руб. за одни сутки без НДС. Для ориентира: при `
  + `${t.idle_days} сутках простоя (перерывы по 4 суток между циклами) общая сумма составит `
  + `${fmtInt(subtotal + t.idle_days * idle.price_per_day)} руб. без НДС.`;

const subject = 'Гидродинамическая промывка трубопроводов Ø325 мм (15 000 м.п.) и Ø108 мм (1 500 м.п.) '
  + 'установкой сверхвысокого давления 1100 бар с утилизацией промывочных стоков';

const description = 'Промывка напорного трубопровода промстоков АГПЗ установкой сверхвысокого давления '
  + '1100 бар / 140 л/мин. Трубопровод Ø325 мм — 15 000 м.п., Ø108 мм — 1 500 м.п. '
  + 'Работы в колодцах по наряду-допуску, с откачкой шлама и утилизацией стоков. '
  + `Срок — ${t.work_calendar_continuous} суток при непрерывном режиме.`;

const itemsPayload = {
  items,
  full,
  vat_pct: vatPct,
  subtotal,
  vat_sum: vatSum,
  total_with_vat: total,
  payment_terms: conditions.payment,
  warranty_text: 'Гарантия на выполненные работы — 12 месяцев с даты подписания акта.',
  deadline_text: deadlineText,
  scope_included: scope.split('\n').slice(1).map((l) => l.replace(/^—\s*/, '')),
  scope_excluded: [
    'Ремонт трубопровода при вскрытии свищей.',
    'Опрессовка и гидроиспытание после промывки.',
    'Видеодиагностика и химобработка.',
    'Работы, не указанные в настоящем предложении.'
  ],
  tech: {
    crew: [
      { role: 'Мастер по АВД', count: 2 },
      { role: 'Мастер по арматуре', count: 2 },
      { role: 'Слесарь', count: 8 },
      { role: 'ИТР смены', count: 2 },
      { role: 'Наблюдающий / спасатель ОЗП', count: 8 },
      { role: 'ИТР участка', count: 1 }
    ],
    mtr: [
      { name: 'Установка сверхвысокого давления 1100 бар / 140 л/мин', qty: 1, unit: 'компл.', source: 'аренда' },
      { name: 'Комплект насадок Ø325 и Ø108', qty: 1, unit: 'компл.', source: 'исполнитель' },
      { name: 'Шланги высокого давления, кабельный барабан, педаль', qty: 1, unit: 'компл.', source: 'аренда' },
      { name: 'СИЗ и шланговый СИЗОД', qty: 23, unit: 'компл.', source: 'исполнитель' }
    ],
    work_days: t.work_days,
    trip_count: 1,
    shifts_per_day: 2,
    shift_hours: 12,
    man_hours: Math.round(t.hours),
    warranty: '12 месяцев'
  },
  meta: {
    source: 'agpz_avd_2026_11',
    mode: 'full',
    generated_at: new Date().toISOString(),
    price_no_vat: subtotal,
    idle_price_per_day: idle.price_per_day,
    idle_days_reference: t.idle_days
  }
};

async function main() {
  // Печать суммы для сверки — работает и в --dry.
  console.log('Позиции КП:');
  for (const it of items) {
    console.log(`  ${it.name.slice(0, 70).padEnd(72)}${fmtInt(it.qty).padStart(8)} ${it.unit.padEnd(6)}`
      + ` × ${fmt(it.price).padStart(12)} = ${fmt(it.total).padStart(16)}`);
  }
  console.log(`\n  Итого без НДС: ${fmt(subtotal)}`);
  console.log(`  НДС ${vatPct} %:      ${fmt(vatSum)}`);
  console.log(`  Итого с НДС:   ${fmt(total)}`);
  console.log(`\n  Простой: ${fmtInt(idle.price_per_day)} ₽/сут без НДС (по факту)`);
  console.log(`  Срок непрерывно: ${t.work_calendar_continuous} сут; с перерывами: ${t.total_days} сут`);

  if (DRY) {
    console.log('\n--dry: в базу ничего не пишем, файлы не генерируем.');
    return;
  }

  const { Client } = require(path.join(ROOT, 'node_modules/pg'));
  const fullKp = require(path.join(ROOT, 'src/services/tkp-full-kp'));

  const c = new Client({
    host: env.DB_HOST || '127.0.0.1',
    port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard',
    password: env.DB_PASSWORD,
    database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();

  const authorId = AUTHOR_ID || (await c.query(
    "SELECT id FROM users WHERE role IN ('ADMIN','DIRECTOR','TO') AND is_active = true ORDER BY id LIMIT 1"
  )).rows[0].id;

  // Существующее ТКП обновляем, а не плодим дубли: старая версия остаётся
  // в файлах (имя с меткой времени), строка в базе одна.
  const EXISTING = Number(process.env.AGPZ_TKP_ID || 0) || null;
  let tkpId;
  if (EXISTING) {
    const chk = await c.query('SELECT id FROM tkp WHERE id = $1', [EXISTING]);
    if (!chk.rows[0]) throw new Error(`ТКП ${EXISTING} не найдено`);
    await c.query(
      `UPDATE tkp SET subject=$1, customer_name=$2, customer_inn=$3, customer_address=$4,
              work_description=$5, items=$6::jsonb, total_sum=$7, final_sum=$8,
              deadline=$9, payment_terms=$10, kp_variant='full', source='agpz_avd_2026_11',
              updated_at=NOW()
        WHERE id=$11`,
      [subject, CUSTOMER_NAME, CUSTOMER_INN, CUSTOMER_ADDRESS, description,
       JSON.stringify(itemsPayload), subtotal, total, deadlineText, conditions.payment, EXISTING]
    );
    tkpId = EXISTING;
  } else {
    const ins = await c.query(
      `INSERT INTO tkp (
         subject, customer_name, customer_inn, customer_address, work_description,
         items, total_sum, final_sum, deadline, validity_days, payment_terms,
         author_id, source, status, kp_variant, link_type
       ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,30,$10,$11,'agpz_avd_2026_11','draft','full','standalone')
       RETURNING id`,
      [subject, CUSTOMER_NAME, CUSTOMER_INN, CUSTOMER_ADDRESS, description, JSON.stringify(itemsPayload),
       subtotal, total, deadlineText, conditions.payment, authorId]
    );
    tkpId = ins.rows[0].id;
  }

  const tkpRow = (await c.query('SELECT * FROM tkp WHERE id=$1', [tkpId])).rows[0];
  const company = await fullKp.resolveCompany();
  const docxBuf = fullKp.generateFullKpDocxBuffer(tkpRow, company, { variant: 'full', signature: true, stamp: true });
  const pdfBuf = await fullKp.generateFullKpPdfBuffer(tkpRow, { variant: 'full', signature: true, stamp: true });

  const uploadRoot = env.UPLOAD_DIR || path.join(ROOT, 'uploads');
  const dir = path.join(uploadRoot, 'tkp');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = Date.now();
  const pdfName = `tkp_${tkpId}_agpz_${stamp}.pdf`;
  const docxName = `tkp_${tkpId}_agpz_${stamp}.docx`;
  fs.writeFileSync(path.join(dir, pdfName), pdfBuf);
  fs.writeFileSync(path.join(dir, docxName), docxBuf);
  await c.query('UPDATE tkp SET pdf_path=$1, updated_at=NOW() WHERE id=$2', [`tkp/${pdfName}`, tkpId]);

  console.log(`\nТКП ${EXISTING ? 'обновлено' : 'создано'}: id=${tkpId}`);
  console.log(`  PDF:  uploads/tkp/${pdfName}`);
  console.log(`  DOCX: uploads/tkp/${docxName}`);
  await c.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
