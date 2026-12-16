#!/usr/bin/env node
'use strict';
/**
 * Геометрия кропа портрета: рамка по лицу, апскейл, пропорции.
 *
 * Без сети и БД — только чистые функции. Кейсы взяты из реальных проблем
 * сканов: голова у верхней кромки, лицо в углу, две фотоврезки на странице,
 * мелкая фотоврезка 3×4 см.
 *
 * Запуск: node tests/employee-avatar.test.js
 */
const {
  cropRectFromBbox, needsUpscale, TARGET_W, TARGET_H, BIOMETRIC_MIN_FACE_PX,
} = require('../src/services/employee-avatar');

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; return; }
  fail++;
  console.log(`FAIL  ${name}\n      ожидалось: ${JSON.stringify(expected)}\n      получено:  ${JSON.stringify(actual)}`);
}
function checkRange(name, value, min, max) {
  const ok = value >= min && value <= max;
  if (ok) { pass++; return; }
  fail++;
  console.log(`FAIL  ${name}: ${value} вне диапазона [${min}, ${max}]`);
}

const RATIO = TARGET_W / TARGET_H; // 0.8

/* ─── Пропорция результата ───────────────────────────────────────────────── */

{
  const rect = cropRectFromBbox({ x: 0.4, y: 0.3, w: 0.2, h: 0.2 }, 1000, 1400);
  checkRange('пропорция 5:6 (отклонение < 2%)', Math.abs((rect.w / rect.h) - RATIO), 0, 0.02);
}

/* ─── Лицо в центре кадра ────────────────────────────────────────────────── */

{
  // Лицо 200×220 px в центре кадра 1000×1400.
  const rect = cropRectFromBbox({ x: 0.4, y: 0.35, w: 0.2, h: 0.157 }, 1000, 1400);
  check('центр: внутри кадра', rect.x >= 0 && rect.y >= 0 && rect.x + rect.w <= 1000 && rect.y + rect.h <= 1400, true);
  check('центр: лицо не обрезано', rect.clipped, false);
  checkRange('центр: лицо занимает разумную долю ширины', rect.w / 1000, 0.25, 0.75);
}

/* ─── Голова у верхней кромки (типичный скан) ────────────────────────────── */

{
  // Лицо частично выходит за верх: y отрицательный, как бывает на сканах.
  const rect = cropRectFromBbox({ x: 0.35, y: -0.05, w: 0.3, h: 0.25 }, 800, 1100);
  check('кромка сверху: рамка не уходит в минус', rect.y >= 0, true);
  check('кромка сверху: кадр не вылезает за низ', rect.y + rect.h <= 1100, true);
  check('кромка сверху: помечено как обрезанное', rect.clipped, true);
}

/* ─── Лицо в углу ────────────────────────────────────────────────────────── */

{
  const rect = cropRectFromBbox({ x: 0.02, y: 0.02, w: 0.2, h: 0.15 }, 900, 1200);
  check('угол: рамка в пределах кадра', rect.x >= 0 && rect.y >= 0 && rect.x + rect.w <= 900 && rect.y + rect.h <= 1200, true);
}

/* ─── Мелкая фотоврезка 3×4 см ───────────────────────────────────────────── */

{
  // Скан 300 dpi, фотоврезка ~110 px — сильно меньше порога биометрии.
  const rect = cropRectFromBbox({ x: 0.05, y: 0.1, w: 0.09, h: 0.07 }, 1200, 1700);
  check('мелкое лицо: facePx определён', rect.facePx > 0, true);
  checkRange('мелкое лицо: facePx около 85–110', rect.facePx, 80, 115);
  check('мелкое лицо: нужен апскейл', needsUpscale(rect.facePx), true);
  check('мелкое лицо: НЕ годится для биометрии', rect.facePx >= BIOMETRIC_MIN_FACE_PX, false);
}

/* ─── Крупное лицо ───────────────────────────────────────────────────────── */

{
  const rect = cropRectFromBbox({ x: 0.25, y: 0.2, w: 0.45, h: 0.36 }, 1000, 1400);
  check('крупное лицо: апскейл не нужен', needsUpscale(rect.facePx), false);
  check('крупное лицо: годится для биометрии', rect.facePx >= BIOMETRIC_MIN_FACE_PX, true);
}

/* ─── bbox в пикселях вместо долей ───────────────────────────────────────── */

{
  const rect = cropRectFromBbox({ x: 400, y: 350, w: 200, h: 157 }, 1000, 1400);
  check('пиксельный bbox: facePx', rect.facePx, 157);
  check('пиксельный bbox: внутри кадра', rect.x >= 0 && rect.y >= 0 && rect.x + rect.w <= 1000, true);
}

/* ─── Вырожденные входы не должны падать ─────────────────────────────────── */

{
  const rect = cropRectFromBbox({ x: 0, y: 0, w: 0.001, h: 0.001 }, 100, 100);
  check('крошечный bbox: ширина > 0', rect.w > 0, true);
  check('крошечный bbox: высота > 0', rect.h > 0, true);
}
{
  const rect = cropRectFromBbox({ x: 0.4, y: 0.4, w: 0.2, h: 0.2 }, 0, 0);
  check('нулевой кадр: ширина > 0', rect.w > 0, true);
}

/* ─── Апскейл: границы ───────────────────────────────────────────────────── */

// Порог апскейла — АБСОЛЮТНЫЙ (300 px), не доля от ширины портрета.
// Раньше было targetW * 0.33: при переходе с 512 на 1024 порог удвоился,
// и апскейл включался даже для нормального лица — картинка зря раздувалась.
check('апскейл: 350 px не нужен', needsUpscale(350), false);
check('апскейл: 290 px нужен', needsUpscale(290), true);
check('апскейл: 210 px нужен (мельче порога)', needsUpscale(210), true);
check('апскейл: 120 px нужен', needsUpscale(120), true);
check('апскейл: 0 px — не нужен (нечего увеличивать)', needsUpscale(0), false);

/* ─── Регрессия 01.12.2026: лицо не должно занимать почти весь кадр ────────
   На реальном фото Андросова Н.А. (768×1024) при узких отступах лицо занимало
   71% ширины портрета, и SCRFD перестал находить лицо вообще: «лицо не найдено»
   при живом лице в кадре. Enroll падал. Лечится не косметикой кадрирования,
   а долей кадра: детектор теряет слишком крупное лицо. */
{
  const bbox = { x: 0.23191, y: 0.31214, w: 0.63154, h: 0.50406 };
  const W = 768, H = 1024;
  const rect = cropRectFromBbox(bbox, W, H);
  const faceW = bbox.w * W;
  const share = faceW / rect.w;

  checkRange('регрессия: лицо занимает не больше MAX_FACE_SHARE', share, 0, 0.67);
  check('регрессия: рамка шире лица с запасом', rect.w > faceW * 1.4, true);
  // Рамка не должна вылезать за кадр: киношный «воздух» ценой обрезки не нужен.
  check('регрессия: рамка внутри кадра', rect.x >= 0 && rect.x + rect.w <= W, true);
  checkRange('регрессия: пропорция сохранена', Math.abs(rect.w / rect.h - RATIO), 0, 0.02);
}

/* ─── Лицо на весь кадр (селфи вплотную) ────────────────────────────────────
   Физически расширять некуда: кадр уже занят лицом. Главное — не обрезать
   голову и сохранить пропорцию; доля лица здесь неизбежно высокая, и это
   честный случай «для биометрии нужно фото с воздухом вокруг». */
{
  const bbox = { x: 0.05, y: 0.05, w: 0.9, h: 0.85 };
  const rect = cropRectFromBbox(bbox, 1000, 1200);
  checkRange('лицо во весь кадр: пропорция сохранена', Math.abs(rect.w / rect.h - RATIO), 0, 0.02);
  check('лицо во весь кадр: рамка в кадре', rect.x >= 0 && rect.y >= 0, true);
  check('лицо во весь кадр: рамка не больше кадра',
    rect.x + rect.w <= 1000.5 && rect.y + rect.h <= 1200.5, true);
}

/* ─── Регрессия 01.12.2026: решение по ГОТОВОМУ портрету, а не по исходнику ─
   Смазанный телефонный кадр дал резкость 34.2 (<45 — «смазано»). После кропа
   и unsharp готовый портрет имел 69.1. Прежняя проверка смотрела на вход и
   ставила biometricReady=false, хотя результат обработки порог проходил —
   то есть обработка была, а признания её результата не было.

   Тест проверяет саму функцию перепроверки на двух крайних случаях и то, что
   недоступность сервиса не превращается в «плохо». */
(async () => {
  const { evaluatePortrait } = require('../src/services/employee-avatar');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  // Подменяем faceRequest: качества исходника и портрета отличаются.
  const corePath = require.resolve('../src/services/attendance/core');
  const realCore = require('../src/services/attendance/core');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-q-'));

  const jpeg = Buffer.from(
    'ffd8ffe000104a46494600010100000100010000ffdb004300ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffc00011080001000103012200021101031101ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc400b5100002010303020403050504040000017d01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9faffda0008010100003f00fefffd9',
    'hex'
  );

  try {
    // Случай 1: портрет прошёл качество (в отличие от исходника).
    require.cache[corePath] = {
      id: corePath, filename: corePath, loaded: true,
      exports: { ...realCore, faceRequest: async () => ({
        detected: true, quality: { ok: true, reasons: [], metrics: { sharpness: 69.1, brightness: 140, det_score: 0.8, face_px: 300 } },
      }) },
    };
    let r = await evaluatePortrait(jpeg, tmpDir);
    check('перепроверка: портрет прошёл', r.ok, true);
    check('перепроверка: резкость портрета', r.metrics.sharpness, 69.1);

    // Случай 2: портрет не прошёл (лицо не найдено).
    require.cache[corePath] = {
      id: corePath, filename: corePath, loaded: true,
      exports: { ...realCore, faceRequest: async () => ({ detected: false, quality: { ok: false, reasons: ['Лицо не найдено'] } }) },
    };
    r = await evaluatePortrait(jpeg, tmpDir);
    check('перепроверка: лицо не найдено → ok=false', r.ok, false);
    check('перепроверка: причина записана', (r.reasons || []).length > 0, true);

    // Случай 3: сервис недоступен — это НЕ «плохо», это «не проверили».
    require.cache[corePath] = {
      id: corePath, filename: corePath, loaded: true,
      exports: { ...realCore, faceRequest: async () => { throw new Error('ECONNREFUSED'); } },
    };
    r = await evaluatePortrait(jpeg, tmpDir);
    check('перепроверка: сервис недоступен → ok=null (не приговор)', r.ok, null);
    check('перепроверка: причина service_unavailable', (r.reasons || []).includes('service_unavailable'), true);
  } finally {
    delete require.cache[corePath];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})();

/* ─── Главное требование: лицо одного размера при любом исходнике ──────────
   Раньше рамка была «лицо + проценты», поэтому портрет крупного лица выглядел
   крупнее. Теперь рамка выводится из целевой доли (TARGET_FACE_SHARE), и лицо
   на всех портретах занимает одинаковую часть кадра. */
{
  const cases = [
    ['лицо 20% кадра (снято издалека)', 0.2, 1600, 2000],
    ['лицо 40% кадра', 0.4, 1200, 1600],
    ['лицо 60% кадра (крупный план)', 0.6, 800, 1000],
  ];
  const shares = [];
  for (const [, wFrac, W, H] of cases) {
    const bw = wFrac * W;
    const bh = bw * 1.25;
    const bbox = { x: (W - bw) / 2 / W, y: (H - bh) / 2 / H, w: bw / W, h: bh / H };
    const r = cropRectFromBbox(bbox, W, H);
    shares.push(bw / r.w);
  }
  // Все доли должны совпасть между собой — это и есть «один размер лица».
  const spread = Math.max(...shares) - Math.min(...shares);
  checkRange('единый размер: разброс доли лица < 0.05', spread, 0, 0.05);
  for (const s of shares) checkRange('доля лица в целевом диапазоне', s, 0.45, 0.67);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
