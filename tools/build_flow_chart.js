'use strict';
/**
 * Рисует блок-схему регламента: линейный поток 14 шагов.
 *
 * Почему линейно: шаги идут строго по порядку, а единственная развилка
 * («ведомости нет») уже зашита в шаг 3. Ветки на схеме давали наложения
 * подписей и читались хуже.
 *
 * Геометрия подобрана так, чтобы при вставке в A4 (ширина 700 px)
 * кегль оставался читаемым: ширина картинки 820 px → масштаб 0,85.
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const OUT = path.join(__dirname, '..', 'tmp', 'reg-flow.png');

const GREEN = '#0B3D2E';
const GREEN_DARK = '#06261C';
const GOLD = '#B08D3F';
const GREY = '#4A5663';

// Подписи короткие: подробности живут в таблице шагов, схема — для «куда идти».
const STEPS = [
  ['Открыть карточку и весь комплект документов', 'start'],
  ['Найти ведомость объёмов (ВД, ВОР)', 'step'],
  ['Нет ведомости → догрузить или вопрос', 'alt'],
  ['Найти сроки работ', 'step'],
  ['Кто даёт материалы', 'step'],
  ['Допуски и лицензии', 'step'],
  ['Заполнить объёмы', 'step'],
  ['Проставить часы', 'step'],
  ['Нет нормы → вписать вручную', 'alt'],
  ['Сроки и заезды', 'step'],
  ['Проверить бригаду', 'step'],
  ['Заполнить материалы', 'step'],
  ['Вывод и вопросы', 'step'],
  ['Самопроверка → закрыть анализ', 'end']
];

const W = 820;
const BX = 90;              // левый край плашек
const BW = 520;             // ширина плашки
const BH = 36;              // высота плашки
const GAP = 9;              // вертикальный зазор
const TOP = 50;             // место под заголовок
const NUM_CX = BX - 24;     // центр кружка с номером

const rows = [];
let y = TOP;
for (let i = 0; i < STEPS.length; i += 1) { rows.push(y); y += BH + GAP; }
const TOTAL_H = y - GAP + 18;

function box(yy, text, kind) {
  const fill = kind === 'start' ? GREEN_DARK
    : kind === 'end' ? '#F7F1DE'
      : kind === 'alt' ? '#FCFAF4' : '#FFFFFF';
  const stroke = kind === 'alt' ? GOLD : (kind === 'start' ? GREEN_DARK : '#C9D2CB');
  const dash = kind === 'alt' ? ' stroke-dasharray="5 3"' : '';
  const color = kind === 'start' ? '#FFFFFF' : GREEN_DARK;
  const weight = (kind === 'end' || kind === 'start') ? '700' : '400';
  return `<rect x="${BX}" y="${yy}" width="${BW}" height="${BH}" rx="4"`
    + ` fill="${fill}" stroke="${stroke}" stroke-width="${kind === 'alt' ? 1.5 : 1.2}"${dash}/>`
    + `<text x="${BX + BW / 2}" y="${yy + BH / 2 + 6}" font-size="18.5" font-weight="${weight}"`
    + ` fill="${color}" text-anchor="middle" font-family="'Times New Roman', serif">${text}</text>`;
}

function num(i, yy) {
  const cy = yy + BH / 2;
  return `<circle cx="${NUM_CX}" cy="${cy}" r="13" fill="${GREEN}"/>`
    + `<text x="${NUM_CX}" y="${cy + 5}" font-size="14" font-weight="700" fill="#ffffff"`
    + ` text-anchor="middle" font-family="'Times New Roman', serif">${i + 1}</text>`;
}

function arrow(y1, y2) {
  return `<line x1="${BX + BW / 2}" y1="${y1}" x2="${BX + BW / 2}" y2="${y2}"`
    + ` stroke="${GOLD}" stroke-width="1.6" marker-end="url(#head)"/>`;
}

const svg = [];
svg.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${TOTAL_H}"`
  + ` viewBox="0 0 ${W} ${TOTAL_H}">`);
svg.push(`<defs><marker id="head" viewBox="0 0 10 10" refX="8" refY="5"`
  + ` markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">`
  + `<path d="M 0 0 L 10 5 L 0 10 z" fill="${GOLD}"/></marker></defs>`);
svg.push(`<rect x="0" y="0" width="${W}" height="${TOTAL_H}" fill="#FFFFFF"/>`);

svg.push(`<text x="${BX}" y="28" font-size="15" font-weight="700" letter-spacing="1.8"`
  + ` fill="${GREEN}" font-family="'Times New Roman', serif">ПОРЯДОК РАБОТЫ</text>`);
svg.push(`<line x1="${BX}" y1="37" x2="${BX + BW}" y2="37" stroke="${GOLD}" stroke-width="1.2"/>`);

STEPS.forEach((step, i) => {
  const yy = rows[i];
  svg.push(box(yy, step[0], step[1]));
  svg.push(num(i, yy));
  if (i > 0) svg.push(arrow(rows[i - 1] + BH, yy));
});

// Пометки справа — привязаны к шагам, где чаще всего путают
const notes = [
  { step: 4, head: 'Дата закона', body: ['не срок работ. Срок там,', 'где «начало / окончание»'] },
  { step: 9, head: 'Нет данных', body: ['это не цифра, а вопрос', 'в поле «Вопросы»'] },
  { step: 13, head: 'Календарное окно', body: ['граница заказчика,', 'а не срок бригады'] }
];
const NX = BX + BW + 26;
for (const n of notes) {
  const yy = rows[n.step - 1];
  svg.push(`<line x1="${NX}" y1="${yy + 2}" x2="${NX}" y2="${yy + BH}"`
    + ` stroke="${GOLD}" stroke-width="2.2"/>`);
  svg.push(`<line x1="${BX + BW}" y1="${yy + BH / 2}" x2="${NX - 5}" y2="${yy + BH / 2}"`
    + ` stroke="#D8D2C4" stroke-width="1" stroke-dasharray="2 3"/>`);
  svg.push(`<text x="${NX + 9}" y="${yy + 11}" font-size="13.5" font-weight="700"`
    + ` fill="${GREEN}" font-family="'Times New Roman', serif">${n.head}</text>`);
  n.body.forEach((line, k) => {
    svg.push(`<text x="${NX + 9}" y="${yy + 27 + k * 13}" font-size="12"`
      + ` fill="${GREY}" font-family="'Times New Roman', serif">${line}</text>`);
  });
}

svg.push('</svg>');
const out = svg.join('\n');
fs.writeFileSync(path.join(__dirname, '..', 'tmp', 'reg-flow.svg'), out, 'utf8');

(async () => {
  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox'],
    protocolTimeout: 120000
  });
  const p = await b.newPage();
  await p.setViewport({ width: W, height: TOTAL_H, deviceScaleFactor: 3 });
  await p.setContent(`<html><body style="margin:0;background:#fff">${out}</body></html>`,
    { waitUntil: 'load' });
  await new Promise((r) => setTimeout(r, 300));
  await p.screenshot({ path: OUT, clip: { x: 0, y: 0, width: W, height: TOTAL_H } });
  await b.close();
  const st = fs.statSync(OUT);
  console.log('схема: ' + OUT + ' (' + W + 'x' + TOTAL_H + ', ' + Math.round(st.size / 1024) + ' КБ)');
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
