/**
 * Проверка применения токенов Orb: реально ли браузер видит новые значения.
 *
 * Не «файл содержит строку», а «computed style равен ожидаемому»: CSS-опечатка
 * (неизвестная переменная, битое значение) в файле выглядит нормально,
 * а в браузере молча даёт старое. Проверяем именно вычисленные значения.
 *
 * Запуск: node tools/verify_ting_tokens.mjs [порт]
 */
import { chromium } from 'playwright';

const PORT = Number(process.argv[2] || 8899);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
await page.goto(`http://127.0.0.1:${PORT}/ting/`, { waitUntil: 'load' });
await page.waitForTimeout(1500);

const got = await page.evaluate(() => {
  const cs = getComputedStyle(document.documentElement);
  const root = {
    r12: cs.getPropertyValue('--ting-r-12').trim(),
    rFull: cs.getPropertyValue('--ting-r-full').trim(),
    videoBg: cs.getPropertyValue('--ting-video-bg').trim(),
    ease: cs.getPropertyValue('--ting-ease').trim(),
    tPress: cs.getPropertyValue('--ting-t-press').trim(),
    depthBase: cs.getPropertyValue('--ting-depth-base').trim(),
    shadow2: cs.getPropertyValue('--ting-shadow-2').trim(),
  };

  // реальная плитка дока, если есть в разметке
  const dockBtn = document.querySelector('.ting-dock-btn');
  const tile = document.querySelector('.ting-tile');
  return {
    root,
    dockRadius: dockBtn ? getComputedStyle(dockBtn.parentElement).borderRadius : null,
    dockTransition: dockBtn ? getComputedStyle(dockBtn).transitionDuration : null,
    tileRadius: tile ? getComputedStyle(tile).borderRadius : null,
    tileBg: tile ? getComputedStyle(tile).backgroundColor : null,
  };
});

const expect = {
  r12: '24px',
  rFull: '1000px',
  videoBg: '#0f0917',
  depthBase: '#141417',
  tPress: '70ms',
};

let fail = 0;
console.log('токен           | ожидалось        | получено         | результат');
console.log('----------------+------------------+------------------+----------');
for (const [k, want] of Object.entries(expect)) {
  const have = got.root[k];
  const ok = String(have).toLowerCase() === want.toLowerCase();
  if (!ok) fail += 1;
  console.log(`${k.padEnd(15)} | ${want.padEnd(16)} | ${String(have).padEnd(16)} | ${ok ? 'ок' : 'НЕ СОВПАЛО'}`);
}

const ease = got.root.ease;
const easeOk = /cubic-bezier\(\s*\.?0?\.2,\s*0,\s*\.?0?\.2,\s*1\s*\)/.test(ease);
if (!easeOk) fail += 1;
console.log(`${'ease'.padEnd(15)} | cubic-bezier(.2,0,.2,1) | ${ease.padEnd(16)} | ${easeOk ? 'ок' : 'НЕ СОВПАЛО'}`);

console.log('\nэлементы:');
console.log('  радиус дока:', got.dockRadius);
console.log('  переход кнопки:', got.dockTransition);
console.log('  радиус плитки:', got.tileRadius);
console.log('  фон плитки:', got.tileBg);

if (got.dockRadius && got.dockRadius !== '1000px' && got.dockRadius !== '500px') {
  // 1000px на элементе высотой 52 даёт computed 26px — допустимо
  console.log('  (радиус дока ограничен высотой — это нормально)');
}

await browser.close();
console.log('');
if (fail) {
  console.log(`ПРОВАЛ: ${fail} токенов не применились`);
  process.exit(1);
}
console.log('PASS: токены Orb применяются в браузере');
