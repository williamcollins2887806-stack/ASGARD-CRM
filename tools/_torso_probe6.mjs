/**
 * Правый торс: честный диагноз и попытка синтеза.
 *
 * Что известно из замеров: подпуть торса — ОДНА дуга (M + q + c + a), у него
 * нет второй половины контура. Это «плечо в перспективе»: линия начинается у
 * шеи, идёт по верху плеча и обрывается. Такой форме заливка даёт серп, а
 * stroke только утолщает линию — силуэта не будет никогда.
 *
 * Вариант, который реально закрашивает область: ДОПОЛНИТЬ дугу хордой,
 * проходящей через низ (там, где у левой фигуры основание тела), и залить.
 * Строим замыкание по bbox: от конца дуги вниз-влево к началу.
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'tests', 'reports', 'ting_desktop_clean');
const stroke = JSON.parse(readFileSync(join(dir, '_solid_stroke.json'), 'utf8'));
const torso = stroke.torso;

/* Замыкаем вниз: после дуги идём в нижнюю точку бокса и возвращаемся к началу.
   Координаты подобраны по bbox торса (x 15.36..23, y 14..20): низ тела ~20.2. */
const closedLow = torso + ' L23 20.4 L16.4 20.4 Z';

const F = (d) => `<path fill="currentColor" d="${d}"/>`;
const cell = (inner, label) => `<div class="c"><div class="b">`
  + `<svg viewBox="0 0 24 24" width="200" height="200">${inner}</svg>`
  + `</div><div class="cap">${label}</div></div>`;

const cells =
  cell(F(torso), 'исходная дуга + fill')
  + cell(F(closedLow), 'замкнуть низом + fill')
  + cell(`<path fill="currentColor" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round" d="${closedLow}"/>`, 'замкнуть низом + stroke 1.1');

const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><style>
 body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 12px system-ui}
 .wrap{display:flex;gap:12px;padding:16px}
 .c{width:210px;text-align:center}
 .b{width:200px;height:200px;background:rgba(255,255,255,.06);border-radius:12px;
    display:grid;place-items:center;color:#F4F6F8}
 .cap{margin-top:6px;color:rgba(244,246,248,.62);font-size:11px}
</style></head><body><div class="wrap">${cells}</div></body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 690, height: 260 } });
const f = join(dir, '_torso6.html');
writeFileSync(f, html, 'utf8');
await page.goto('file:///' + f.replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.screenshot({ path: join(dir, 'icon-torso6.png'), fullPage: true });
console.log('скриншот: icon-torso6.png');
console.log('замкнутый путь:', closedLow.slice(-60));
await browser.close();
