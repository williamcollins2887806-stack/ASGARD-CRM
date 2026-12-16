#!/usr/bin/env node
/**
 * Замер шапки журнала НА РЕАЛЬНЫХ CSS-файлах с диска (file://).
 * Предыдущая версия теста была неверной: page.setContent не резолвит
 * относительные URL, поэтому стили не грузились вообще и замер шёл по
 * браузерным умолчаниям (отсюда width 104 при заданных 132).
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');

const ROOT = '/var/www/asgard-crm/public';
const appCss = fs.readFileSync(path.join(ROOT, 'assets/css/app.css'), 'utf8');
const telCss = fs.readFileSync(path.join(ROOT, 'assets/css/telephony-page.css'), 'utf8');

const COLS = [
  ['date', 'Дата/время'], ['dir', 'Направление'], ['client', 'Клиент/Номер'],
  ['dur', 'Длительность'], ['manager', 'Сотрудник'], ['summary', 'Резюме'],
  ['outcome', 'Куда ушло'], ['rating', 'Рейтинг'], ['process', 'Обработка'],
];
const CELLS = [
  ['date', '19.11.2026 17:30', ''], ['dir', 'Входящий', ''],
  ['client', 'Артур', ''], ['dur', '01:18', 'tel-cell-dur'],
  ['manager', 'Андросов Н.А. → Морозов И.', 'tel-cell-manager'],
  ['summary', 'Клиент Артур, утилизация отходов', ''],
  ['outcome', '5/10', ''], ['rating', '5', ''], ['process', 'Расшифрован', ''],
];

(async () => {
  const html = `<!DOCTYPE html><html data-theme="dark"><head><meta charset="utf-8">
<style>${appCss}</style>
<style>${telCss}</style>
<style>body{margin:0;background:#0d1117;padding:16px}</style>
</head><body>
<div class="telephony-page"><div id="logTableWrap">
<table class="call-log-table"><thead><tr>
${COLS.map(([k, t]) => `<th data-col="${k}">${t}</th>`).join('')}
</tr></thead><tbody><tr>
${CELLS.map(([k, t, c]) => `<td data-col="${k}"${c ? ` class="${c}"` : ''}>${t}</td>`).join('')}
</tr></tbody></table>
</div></div></body></html>`;

  const file = '/tmp/hdr_probe.html';
  fs.writeFileSync(file, html, 'utf8');

  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 400, deviceScaleFactor: 2 });
  await page.goto('file://' + file, { waitUntil: 'load' });

  const r = await page.evaluate(() => {
    const out = [];
    document.querySelectorAll('.call-log-table thead th').forEach((th) => {
      const cs = getComputedStyle(th);
      const rect = th.getBoundingClientRect();
      const span = document.createElement('span');
      span.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;font:' +
        cs.fontStyle + ' ' + cs.fontWeight + ' ' + cs.fontSize + '/' + cs.lineHeight + ' ' + cs.fontFamily +
        ';letter-spacing:' + cs.letterSpacing + ';text-transform:' + cs.textTransform;
      span.textContent = th.textContent;
      document.body.appendChild(span);
      const textW = span.getBoundingClientRect().width;
      span.remove();
      const padL = parseFloat(cs.paddingLeft), padR = parseFloat(cs.paddingRight);
      const contentW = rect.width - padL - padR;
      out.push({
        col: th.dataset.col,
        w: Math.round(rect.width),
        text: Math.round(textW),
        pad: Math.round(padL + padR),
        slack: Math.round(contentW - textW),
        clipped: th.scrollWidth > th.clientWidth + 1,
      });
    });
    return {
      cols: out,
      dur_computed_width: getComputedStyle(document.querySelector('th[data-col="dur"]')).width,
    };
  });

  console.log('computed width колонки dur:', r.dur_computed_width);
  console.log('\nколонка     ширина  текст  отступы  запас  обрезано');
  let bad = 0;
  r.cols.forEach((x) => {
    if (x.slack < 0 || x.clipped) bad++;
    console.log(
      String(x.col).padEnd(12) + String(x.w).padStart(6) + String(x.text).padStart(7) +
      String(x.pad).padStart(9) + String(x.slack).padStart(7) +
      '  ' + (x.slack < 0 || x.clipped ? 'ДА <-- НАЕЗД' : 'нет')
    );
  });
  console.log(bad === 0 ? '\nИТОГ: все заголовки помещаются, обрезки нет' : `\nИТОГ: ${bad} колонок с проблемой`);

  const el = await page.$('.call-log-table');
  await el.screenshot({ path: '/tmp/header_ok.png' });
  console.log('скриншот: /tmp/header_ok.png');
  await browser.close();
  process.exit(bad === 0 ? 0 : 1);
})();
