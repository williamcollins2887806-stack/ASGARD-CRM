#!/usr/bin/env node
/** Скриншот диалога выбора канала исходящего звонка + проверка наездов. */
const fs = require('fs');
const puppeteer = require('puppeteer-core');

const ROOT = '/var/www/asgard-crm/public';

(async () => {
  const appCss = fs.readFileSync(ROOT + '/assets/css/app.css', 'utf8');
  const dtCss = fs.readFileSync(ROOT + '/assets/css/design-tokens.css', 'utf8');
  const qmCss = fs.readFileSync(ROOT + '/assets/css/questionnaire.css', 'utf8');
  const obcCss = fs.readFileSync(ROOT + '/assets/css/outbound-choice.css', 'utf8');

  const html = `<!DOCTYPE html><html data-theme="dark"><head><meta charset="utf-8">
<style>${appCss}</style><style>${dtCss}</style><style>${qmCss}</style><style>${obcCss}</style>
</head><body style="margin:0;background:#0d1117">
<div class="qm-backdrop"><div class="qm-shell" style="width:min(400px,100%);max-height:none" role="dialog">
 <div class="qm-head"><div class="qm-head__top">
   <div style="flex:1;min-width:0"><h2 class="qm-title">Позвонить</h2>
   <div class="qm-sub">+7 (495) 666-56-42 · заявка № 1022</div></div>
   <button type="button" class="qm-close">×</button></div></div>
 <div style="padding:6px 0">
  <label class="obc-opt"><input type="radio" name="obcVia" value="webrtc">
    <span class="obc-opt__body"><span class="obc-opt__title">Говорить в браузере</span>
    <span class="obc-opt__hint">Нужны микрофон и наушники на компьютере</span></span></label>
  <label class="obc-opt is-on"><input type="radio" name="obcVia" value="mobile" checked>
    <span class="obc-opt__body"><span class="obc-opt__title">Сначала позвонить мне</span>
    <span class="obc-opt__hint">Возьму трубку — система соединит с клиентом</span></span></label>
 </div>
 <div class="qm-foot"><span class="qm-foot__hint">Запись разговора включена в обоих случаях</span>
   <span class="qm-foot__spacer"></span>
   <button type="button" class="qm-btn qm-btn--primary">Позвонить</button></div>
</div></div></body></html>`;

  fs.writeFileSync('/tmp/obc_probe.html', html, 'utf8');

  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/google-chrome',
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 900, height: 700, deviceScaleFactor: 2 });
  await page.goto('file:///tmp/obc_probe.html', { waitUntil: 'load' });
  await new Promise((r) => setTimeout(r, 300));

  const diag = await page.evaluate(() => {
    const shell = document.querySelector('.qm-shell');
    const sr = shell.getBoundingClientRect();
    const over = [];
    document.querySelectorAll('.obc-opt__title, .obc-opt__hint, .qm-foot__hint').forEach((el) => {
      if (el.scrollWidth > el.clientWidth + 2) over.push(el.textContent.trim().slice(0, 40));
    });
    return {
      w: Math.round(sr.width), h: Math.round(sr.height),
      over, outOfBounds: sr.left < -1 || sr.right > innerWidth + 1,
      options: document.querySelectorAll('.obc-opt').length,
    };
  });
  console.log(JSON.stringify(diag, null, 1));
  const el = await page.$('.qm-shell');
  await el.screenshot({ path: '/tmp/obc.png' });
  console.log('скриншот: /tmp/obc.png');
  await browser.close();
  process.exit(diag.over.length === 0 && !diag.outOfBounds ? 0 : 1);
})();
