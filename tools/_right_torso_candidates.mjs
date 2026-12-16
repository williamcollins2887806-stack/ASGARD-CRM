/**
 * Кандидаты на залитый правый торс.
 *
 * Почему нужна перерисовка: в user-group-outline-md правый торс нарисован
 * ОДНОЙ дугой (линией по краю), а не замкнутой фигурой. У такой геометрии
 * заливать нечего — fill красит саму линию. Поэтому рисуем новый путь:
 * замкнутую область плеча второго человека, по габаритам и пропорциям
 * исходной дуги (x 15.4..23, y 14..20.2).
 *
 * Левая фигура и обе головы уже залиты — их не трогаем.
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'tests', 'reports', 'ting_desktop_clean');
const full = JSON.parse(readFileSync(join(dir, '_solid_final.json'), 'utf8'));

const headL = full.people[0];
const bodyL = full.people[2];
const headR = full.people[5];

/* Кандидаты. Габарит исходной дуги: x 15.36..23, y 14..20.
   Правый человек меньше левого (голова r 3.22 против 4.25), поэтому и
   плечо уже. Форму держим «капсульной», как у левого тела. */
const candidates = {
  /* A. Капсула со скруглением: ровный силуэт, скруглённые торцы. */
  A: 'M19.2 14 h0.8 a3.1 3.1 0 0 1 0 6.2 h-0.8 a3.1 3.1 0 0 1 0 -6.2 z',

  /* B. «D»: сверху идёт от левого края, справа дуга, снизу возврат.
     Левая сторона прямая — она примыкает к левому телу. */
  B: 'M16 14 h4 a3.1 3.1 0 0 1 0 6.2 h-4 z',

  /* C. Плечо как у левого тела: плоский верх, скруглённый правый край,
     низ чуть выше — читается «второй человек позади». */
  C: 'M16 14.4 h2.6 c1.9 0 3.4 1.5 3.4 3.4 0 1.6 -1.1 2.6 -2.9 2.9 -1.1 0.2 -2.4 0.3 -3.1 0.3 z',
};

const F = (d) => `<path fill="currentColor" d="${d}"/>`;
const wrap = (inner) => `<svg viewBox="0 0 24 24" width="240" height="240" xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;

const base = F(headL) + F(bodyL) + F(headR);

let cells = `<div class="c"><div class="b">${wrap(base)}</div><div class="cap">без правого торса</div></div>`;
for (const [k, d] of Object.entries(candidates)) {
  cells += `<div class="c"><div class="b">${wrap(base + F(d))}</div><div class="cap">вариант ${k}</div></div>`;
}

const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><style>
 body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 12px system-ui}
 .wrap{display:flex;gap:12px;padding:16px}
 .c{width:250px;text-align:center}
 .b{width:240px;height:240px;background:rgba(255,255,255,.06);border-radius:12px;
    display:grid;place-items:center;color:#F4F6F8}
 .cap{margin-top:6px;color:rgba(244,246,248,.62);font-size:11px}
</style></head><body><div class="wrap">${cells}</div></body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1080, height: 300 } });
const f = join(dir, '_right_torso.html');
writeFileSync(f, html, 'utf8');
await page.goto('file:///' + f.replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.screenshot({ path: join(dir, 'right-torso-candidates.png'), fullPage: true });
console.log('скриншот: right-torso-candidates.png');
await browser.close();
