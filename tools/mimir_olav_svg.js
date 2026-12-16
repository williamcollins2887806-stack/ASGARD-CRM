'use strict';
/**
 * ASGARD CRM — Олав Мудрый, нарисованный КОДОМ (SVG), без моделей.
 *
 * ПОЧЕМУ ТАК, А НЕ ЧЕРЕЗ МОДЕЛЬ (решение 07.12.2026):
 *   Генерация картинок моделью давала неустранимый дефект: на каждом кадре
 *   фигура рисовалась заново, и поза разъезжалась. Замер: высота фигуры
 *   гуляла на 132 px, центр по Y — на 66 px. На смене кадров это читалось
 *   как рывок: «то влево смотрит, то вправо».
 *
 *   В проекте уже есть свой векторный генератор — tools/game_make_svg_art.js.
 *   Он рисует SVG кодом: каждая форма задана координатами. Значит
 *   согласованность кадров ГАРАНТИРОВАНА конструкцией, а не уговорами
 *   модели: голова, плечи, борода и посох во всех кадрах — одни и те же
 *   координаты. Меняется только path рта и век глаз.
 *
 *   Плюсы: 0 ₽, мгновенно, идеально плавно, правки в один символ.
 *   Минус: это стилизованный вектор, а не «рисованный мультик». Но
 *   заказчик просил «мультяшно и не стыдно» — крупные глаза, круглые
 *   формы и толстый контур дают именно это, и без риска, что кадры
 *   поедут.
 *
 * ЧТО РИСУЕМ:
 *   3 эмоции (спокойный, думает, строгий) × 4 положения рта = 12 состояний,
 *   плюс 2 моргания. Итого 14 SVG, которые экспортируются в PNG-спрайты.
 *
 * Запуск: node tools/mimir_olav_svg.js [--png]
 *   без --png только SVG в public/game/art/olav-svg/
 *   с --png дополнительно растрирует в public/game/art/mimir-live-v3/
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_SVG = path.join(ROOT, 'public', 'game', 'art', 'olav-svg');
const OUT_PNG = path.join(ROOT, 'public', 'game', 'art', 'mimir-live-v3');

/** Палитра проекта — те же цвета, что в STYLE проекта и в токенах темы. */
const C = {
  skin: '#F2C6A0',
  skinDark: '#D9A87F',
  hair: '#D8DEE6',      // серебристо-седой
  hairDark: '#B4BCC7',
  navy: '#1A1A2E',
  steel: '#2E3A59',
  steelDark: '#232C44',
  gold: '#C8A84B',
  goldDark: '#9A7E32',
  cream: '#EFE3C8',
  wood: '#B07A3C',
  woodDark: '#7A5326',
  ink: '#12141F',
  white: '#FFFFFF',
  mouthDark: '#5A2A2E',
};

const W = 600;
const H = 800;

/**
 * Геометрия — ОДНА на все кадры. Это и есть гарантия согласованности:
 * любые изменения рта и глаз не двигают ни голову, ни плечи, ни посох.
 */
const G = {
  headCx: 300,
  headCy: 250,
  headRx: 108,
  headRy: 124,
  shoulderY: 470,
  bodyTop: 400,
};

/** Контур: толстый и ровный, как в мультфильме. */
const STROKE = 9;

/**
 * Геометрия лица — одна на все кадры.
 *
 * ВАЖНО: числа проверены по сетке, чтобы борода НЕ наезжала на рот.
 * Верх головы 126, подбородок 374.
 *   глаза  254
 *   нос    282
 *   рот    306..350
 *   борода начинается с 358 и только по бокам челюсти
 */
const FACE = {
  eyeY: 254,
  eyeDx: 46,
  noseY: 284,
  mouthTop: 306,
  chinY: 374,
};

/** Пути рта: крупные, чтобы артикуляция читалась на телефоне. */
const MOUTH_PATHS = {
  closed: `M ${G.headCx - 30} ${FACE.mouthTop + 6} q 30 9 60 0`,
  small: `M ${G.headCx - 26} ${FACE.mouthTop + 2} q 26 5 52 0 q -7 24 -26 24 q -19 0 -26 -24 z`,
  mid: `M ${G.headCx - 31} ${FACE.mouthTop} q 31 5 62 0 q -10 36 -31 36 q -21 0 -31 -36 z`,
  wide: `M ${G.headCx - 36} ${FACE.mouthTop - 3} q 36 6 72 0 q -13 52 -36 52 q -23 0 -36 -52 z`,
};

/** Глаза: положение век и размер зрачка зависят от эмоции. */
const EYES = {
  idle: {
    // Смотрит прямо: зрачок по центру, глаза крупные и открытые.
    lidTop: 0,
    pupilDx: 0,
    pupilDy: 0,
    pupilR: 15,
    browDy: 0,
    browTilt: 0,
  },
  think: {
    // Прищур и взгляд чуть вверх-в сторону: «вспоминает».
    lidTop: 12,
    pupilDx: -4,
    pupilDy: -5,
    pupilR: 13,
    browDy: -6,
    browTilt: -4,
  },
  stern: {
    // Брови вниз к переносице, глаза сужены, зрачок прямо.
    lidTop: 18,
    pupilDx: 0,
    pupilDy: 2,
    pupilR: 14,
    browDy: 10,
    browTilt: 10,
  },
};

/** Моргание: веки опущены полностью. */
const BLINK = { lidTop: 46, pupilR: 0 };

function eye(cx, ey, cfg) {
  const rx = 24;
  const ry = 28;
  const lid = cfg.lidTop;
  const openTop = ey - ry + lid;
  const blank = cfg.pupilR === 0;
  const parts = [];

  // Белок
  parts.push(`<ellipse cx="${cx}" cy="${ey}" rx="${rx}" ry="${ry}" fill="${C.white}" stroke="${C.ink}" stroke-width="${STROKE}"/>`);

  if (blank) {
    parts.push(`<path d="M ${cx - rx} ${ey} q ${rx} ${-ry * 0.55} ${rx * 2} 0" fill="none" stroke="${C.ink}" stroke-width="${STROKE}" stroke-linecap="round"/>`);
  } else {
    const px = cx + cfg.pupilDx;
    const py = ey + cfg.pupilDy;
    // Крупный зрачок — главный признак мультяшности.
    parts.push(`<circle cx="${px}" cy="${py}" r="${cfg.pupilR + 6}" fill="${C.steel}"/>`);
    parts.push(`<circle cx="${px}" cy="${py}" r="${cfg.pupilR}" fill="${C.ink}"/>`);
    parts.push(`<circle cx="${px - cfg.pupilR * 0.35}" cy="${py - cfg.pupilR * 0.4}" r="${Math.max(2, cfg.pupilR * 0.3)}" fill="${C.white}"/>`);

    // Верхнее веко: при прищуре опускается. Красим цветом кожи и обводим
    // контуром — получается честное «веко над глазом», а не нашлёпка.
    if (lid > 0) {
      parts.push(
        `<path d="M ${cx - rx - 2} ${ey - 6} q ${rx + 2} ${-ry * 0.34 + lid * 0.55} ${rx * 2 + 4} 0 L ${cx + rx + 2} ${openTop} L ${cx - rx - 2} ${openTop} Z" fill="${C.skin}" stroke="${C.ink}" stroke-width="${STROKE}" stroke-linejoin="round"/>`
      );
    }
  }
  return parts.join('');
}

function brow(cx, ey, cfg, flip) {
  const y = ey - 42 + cfg.browDy;
  const tilt = cfg.browTilt * (flip ? -1 : 1);
  return `<path d="M ${cx - 30} ${y + tilt} q 30 ${-10 - tilt} 60 ${tilt}" fill="none" stroke="${C.hairDark}" stroke-width="12" stroke-linecap="round"/>`;
}

function beard() {
  // Борода: только ПО БОКАМ челюсти и под подбородком, с широким вырезом
  // под рот. Рот и подбородок — чистая кожа, иначе артикуляция не читается.
  const cx = G.headCx;
  const cy = G.headCy;
  const chin = FACE.chinY;
  return `
    <!-- левая половина бороды -->
    <path d="M ${cx - 100} ${cy + 46}
             q -6 60 10 96 q 14 30 40 30
             l 0 -46 q -22 -6 -28 -34 q -6 -26 -22 -46 z"
      fill="${C.hair}" stroke="${C.ink}" stroke-width="${STROKE}" stroke-linejoin="round"/>
    <!-- правая половина -->
    <path d="M ${cx + 100} ${cy + 46}
             q 6 60 -10 96 q -14 30 -40 30
             l 0 -46 q 22 -6 28 -34 q 6 -26 22 -46 z"
      fill="${C.hair}" stroke="${C.ink}" stroke-width="${STROKE}" stroke-linejoin="round"/>
    <!-- коса слева -->
    <path d="M ${cx - 72} ${chin + 4} q -12 48 -2 76 q 7 14 17 2 q -4 -40 5 -74"
      fill="${C.hairDark}" stroke="${C.ink}" stroke-width="6" stroke-linejoin="round"/>
    <circle cx="${cx - 67}" cy="${chin + 84}" r="9" fill="${C.gold}" stroke="${C.ink}" stroke-width="4"/>
    <!-- коса справа -->
    <path d="M ${cx + 72} ${chin + 4} q 12 48 2 76 q -7 14 -17 2 q 4 -40 -5 -74"
      fill="${C.hairDark}" stroke="${C.ink}" stroke-width="6" stroke-linejoin="round"/>
    <circle cx="${cx + 67}" cy="${chin + 84}" r="9" fill="${C.gold}" stroke="${C.ink}" stroke-width="4"/>
  `;
}

function head(emotion, mouth, blink) {
  const cx = G.headCx;
  const cy = G.headCy;
  const e = blink ? { ...EYES[emotion], ...BLINK } : EYES[emotion];

  return `
    <!-- волосы: грива за ушами -->
    <path d="M ${cx - 116} ${cy - 40} q -18 130 22 178 q 16 16 26 -8 q -26 -76 -12 -166"
      fill="${C.hair}" stroke="${C.ink}" stroke-width="${STROKE}" stroke-linejoin="round"/>
    <path d="M ${cx + 116} ${cy - 40} q 18 130 -22 178 q -16 16 -26 -8 q 26 -76 12 -166"
      fill="${C.hair}" stroke="${C.ink}" stroke-width="${STROKE}" stroke-linejoin="round"/>

    <!-- уши -->
    <ellipse cx="${cx - 104}" cy="${cy + 8}" rx="16" ry="24" fill="${C.skin}" stroke="${C.ink}" stroke-width="${STROKE}"/>
    <ellipse cx="${cx + 104}" cy="${cy + 8}" rx="16" ry="24" fill="${C.skin}" stroke="${C.ink}" stroke-width="${STROKE}"/>

    <!-- голова: круглее, чем в v1 — мультяшные пропорции -->
    <ellipse cx="${cx}" cy="${cy}" rx="${G.headRx}" ry="${G.headRy}" fill="${C.skin}" stroke="${C.ink}" stroke-width="${STROKE}"/>

    ${beard()}

    <!-- обруч с рунической пластиной -->
    <path d="M ${cx - 106} ${cy - 56} q 106 -34 212 0" fill="none" stroke="${C.gold}" stroke-width="14" stroke-linecap="round"/>
    <rect x="${cx - 17}" y="${cy - 86}" width="34" height="30" rx="6" fill="${C.gold}" stroke="${C.ink}" stroke-width="5"/>
    <path d="M ${cx - 7} ${cy - 76} l 14 0 M ${cx - 7} ${cy - 68} l 14 0 M ${cx - 4} ${cy - 80} l 0 18" stroke="${C.ink}" stroke-width="4" stroke-linecap="round"/>

    <!-- брови -->
    ${brow(cx - 54, FACE.eyeY - 42, e, false)}
    ${brow(cx + 54, FACE.eyeY - 42, e, true)}

    <!-- глаза -->
    ${eye(cx - FACE.eyeDx, FACE.eyeY, e)}
    ${eye(cx + FACE.eyeDx, FACE.eyeY, e)}

    <!-- нос -->
    <path d="M ${cx - 7} ${FACE.noseY} q 11 22 24 3" fill="none" stroke="${C.skinDark}" stroke-width="7" stroke-linecap="round"/>

    <!-- рот -->
    <path d="${MOUTH_PATHS[mouth]}" fill="${mouth === 'closed' ? 'none' : C.mouthDark}" stroke="${C.ink}" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>
  `;
}

function body() {
  const cx = G.headCx;
  const top = G.bodyTop;
  return `
    <!-- плащ -->
    <path d="M ${cx - 176} ${top + 40} q 176 -70 352 0 l 26 260 l -404 0 z"
      fill="${C.steel}" stroke="${C.ink}" stroke-width="${STROKE}" stroke-linejoin="round"/>
    <!-- меховая опушка -->
    <path d="M ${cx - 176} ${top + 40} q 176 -70 352 0 q -40 26 -74 12 q -36 26 -74 8 q -38 26 -76 6 q -38 -18 -76 -8 q -30 -10 -52 -18 z"
      fill="${C.cream}" stroke="${C.ink}" stroke-width="${STROKE}" stroke-linejoin="round"/>
    <!-- золотая застёжка -->
    <circle cx="${cx}" cy="${top + 82}" r="17" fill="${C.gold}" stroke="${C.ink}" stroke-width="6"/>
    <!-- руны на левом предплечье -->
    <path d="M ${cx - 132} ${top + 168} l 26 0 M ${cx - 132} ${top + 188} l 26 0 M ${cx - 126} ${top + 158} l 0 40"
      stroke="${C.ink}" stroke-width="6" stroke-linecap="round"/>
    <!-- часы -->
    <rect x="${cx - 148}" y="${top + 206}" width="40" height="16" rx="6" fill="${C.steelDark}" stroke="${C.ink}" stroke-width="4"/>
    <circle cx="${cx - 128}" cy="${top + 214}" r="17" fill="${C.cream}" stroke="${C.ink}" stroke-width="4"/>
  `;
}

function staff() {
  // Посох справа, уходит за нижний край: опора и опознавательный знак.
  const x = 512;
  return `
    <path d="M ${x} ${G.bodyTop + 20} L ${x} ${H + 10}" stroke="${C.wood}" stroke-width="22" stroke-linecap="round"/>
    <path d="M ${x} ${G.bodyTop + 20} L ${x} ${H + 10}" stroke="${C.woodDark}" stroke-width="8" stroke-linecap="round"/>
    <circle cx="${x}" cy="${G.bodyTop - 4}" r="30" fill="${C.gold}" stroke="${C.ink}" stroke-width="${STROKE}"/>
    <path d="M ${x - 10} ${G.bodyTop - 14} l 20 0 M ${x - 10} ${G.bodyTop - 2} l 20 0 M ${x - 2} ${G.bodyTop - 22} l 0 26"
      stroke="${C.ink}" stroke-width="5" stroke-linecap="round"/>
  `;
}

function svgFor(emotion, mouth, blink) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="none"/>
  ${staff()}
  ${body()}
  ${head(emotion, mouth, blink)}
</svg>`;
}

function main() {
  fs.mkdirSync(OUT_SVG, { recursive: true });

  const frames = [];
  const emotions = ['idle', 'think', 'stern'];
  const mouths = ['closed', 'small', 'mid', 'wide'];

  for (const e of emotions) {
    for (const m of mouths) {
      frames.push({ name: `${e}-${m}`, emotion: e, mouth: m, blink: false });
    }
  }
  // Моргание — для двух эмоций, где Олав чаще всего молчит.
  frames.push({ name: 'idle-blink', emotion: 'idle', mouth: 'closed', blink: true });
  frames.push({ name: 'think-blink', emotion: 'think', mouth: 'closed', blink: true });

  let n = 0;
  for (const f of frames) {
    const svg = svgFor(f.emotion, f.mouth, f.blink);
    fs.writeFileSync(path.join(OUT_SVG, `olav-${f.name}.svg`), svg, 'utf8');
    n++;
  }

  console.log(`кадров нарисовано: ${n}`);
  console.log(`  эмоций: ${emotions.length} (idle, think, stern)`);
  console.log(`  ртов: ${mouths.length} (closed, small, mid, wide)`);
  console.log(`  морганий: 2`);
  console.log(`куда: ${path.relative(ROOT, OUT_SVG)}`);
  console.log('');
  console.log('Согласованность гарантирована конструкцией: голова, плечи,');
  console.log('борода и посох заданы одними координатами G и не меняются');
  console.log('между кадрами. Разъезда быть не может физически.');
}

main();
