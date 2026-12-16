/**
 * ASGARD OIL — векторная качалка, 6 ступеней.
 * Каждая ступень — ДРУГАЯ машина: от грубых брёвен до золотой легендарной вышки.
 * Плоская мультяшная заливка, один тон тени, единая чёрная обводка.
 * Движется по геометрии из core/kinematics.js.
 *
 * Арт-пространство: pivot (470,620), кривошип (560,940), земля 1040.
 */

const C = {
  ink: '#0D0D14',
  w1: '#C88A4E', w2: '#B07A3C', w3: '#8A5528', w4: '#6B4A2B', w5: '#4A3018',
  steel: '#2E3A59', steel2: '#3E4C6E', steel3: '#1E2740',
  silver: '#9AA3AD', silver2: '#C3CBD3', silver3: '#E3EAF0',
  gold: '#C8A84B', gold2: '#FFD873', gold3: '#8A6A18',
  cream: '#EFE3C8', cream2: '#D6C8A6',
  moss: '#4B6B3A', moss2: '#3A5430',
  hazard: '#E8622B', flame2: '#FFD23F',
  ice: '#BFD8EC', snow: '#EEF4FA',
  red: '#C0392B', red2: '#8E2A20',
  oil: '#0D0D14',
  rope: '#C9B48A',
};

const GROUND = 1040;
const PIVOT = { x: 470, y: 620 };
const CRANK = { x: 560, y: 940 };
const WELL_X = 168;
const WELL_TOP = 900;

/** Уровень детализации текущего кадра: 1 — полный, 0 — дальний план без мелочи. */
let DETAIL = 1;

function o(ctx, w = 7) {
  ctx.strokeStyle = C.ink;
  ctx.lineWidth = w;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
}

function fillStroke(ctx, fill, w = 7) {
  ctx.fillStyle = fill;
  ctx.fill();
  o(ctx, w);
  ctx.stroke();
}

function rect(ctx, x, y, w, h, fill, strokeW = 7, r = 0) {
  ctx.beginPath();
  if (r > 0) ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
  fillStroke(ctx, fill, strokeW);
}

function poly(ctx, pts, fill, strokeW = 7) {
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
  fillStroke(ctx, fill, strokeW);
}

function circle(ctx, x, y, r, fill, strokeW = 6) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  fillStroke(ctx, fill, strokeW);
}

function line(ctx, x1, y1, x2, y2, color, w = 5) {
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.strokeStyle = color;
  ctx.lineWidth = w;
  ctx.lineCap = 'round';
  ctx.stroke();
}

function bolts(ctx, cx, cy, r, n, size = 5, color = C.gold) {
  if (DETAIL < 1) return;
  for (let i = 0; i < n; i += 1) {
    const a = (i / n) * Math.PI * 2;
    ctx.beginPath();
    ctx.arc(cx + Math.cos(a) * r, cy + Math.sin(a) * r, size, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = C.ink;
    ctx.lineWidth = 2.4;
    ctx.stroke();
  }
}

function rivets(ctx, x, y, w, h, step = 18) {
  if (DETAIL < 1) return;
  for (let i = x + 6; i < x + w - 4; i += step) {
    for (const yy of [y + 5, y + h - 5]) {
      ctx.beginPath();
      ctx.arc(i, yy, 2.4, 0, Math.PI * 2);
      ctx.fillStyle = C.silver2;
      ctx.fill();
    }
  }
}

function planks(ctx, x, y, w, h, step = 24) {
  if (DETAIL < 1) {
    // дальний план: одна заливка вместо волокон — силуэт читается, шум уходит
    return;
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  for (let i = x + step; i < x + w; i += step) line(ctx, i, y, i, y + h, C.w5, 3);
  for (let i = x + 7; i < x + w; i += step) line(ctx, i, y + 12, i, y + h - 8, C.w1, 2);
  ctx.restore();
}

/** Дуга свечения рун — только 5-я и 6-я ступени. */
function glowRunes(ctx, x, y, w, color, alpha = 0.55) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  for (let i = 0; i < 5; i += 1) {
    const cx = x + i * (w / 5) + w / 10;
    ctx.beginPath();
    ctx.moveTo(cx, y - 6);
    ctx.lineTo(cx + 5, y);
    ctx.lineTo(cx, y + 6);
    ctx.lineTo(cx - 5, y);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

// ── фундаменты ──────────────────────────────────────────────────────────────

function foundationWood(ctx) {
  ctx.save();
  ctx.globalAlpha = 0.3;
  ctx.fillStyle = '#000';
  ctx.beginPath();
  ctx.ellipse(PIVOT.x, GROUND + 14, 190, 26, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  // три кривых бревна вместо плиты
  for (let i = 0; i < 3; i += 1) {
    const y = GROUND + i * 14;
    const w = 260 - i * 16;
    rect(ctx, PIVOT.x - w / 2 + i * 6, y, w, 13, i === 1 ? C.w3 : C.w4, 6, 6);
    line(ctx, PIVOT.x - w / 2 + 14 + i * 6, y + 6, PIVOT.x + w / 2 - 12, y + 6, C.w2, 2);
  }
}

function foundationConcrete(ctx, wide = 0) {
  ctx.save();
  ctx.globalAlpha = 0.34;
  ctx.fillStyle = '#000';
  ctx.beginPath();
  ctx.ellipse(PIVOT.x, GROUND + 20, 230 + wide, 32, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  const hw = 160 + wide;
  poly(ctx, [
    [PIVOT.x - hw, GROUND + 4], [PIVOT.x + hw, GROUND + 4],
    [PIVOT.x + hw + 24, GROUND + 56], [PIVOT.x - hw - 24, GROUND + 56],
  ], C.silver, 8);
  line(ctx, PIVOT.x - hw + 30, GROUND + 22, PIVOT.x - hw + 68, GROUND + 48, C.steel, 3);
  line(ctx, PIVOT.x + 40, GROUND + 14, PIVOT.x + 92, GROUND + 50, C.steel, 3);
}

function foundationHeavy(ctx) {
  foundationConcrete(ctx, 46);
  // стальная обвязка по краю
  rect(ctx, PIVOT.x - 196, GROUND + 48, 392, 20, C.steel, 7, 5);
  rivets(ctx, PIVOT.x - 190, GROUND + 50, 380, 16, 24);
  // анкерные болты
  for (const dx of [-180, -120, 120, 180]) {
    rect(ctx, PIVOT.x + dx - 9, GROUND + 4, 18, 46, C.gold, 5, 4);
  }
}

// ── опоры ───────────────────────────────────────────────────────────────────

function legsWood(ctx) {
  // грубая A-рама из двух брёвен, чуть криво
  const L = { x1: 356, y1: GROUND + 10, x2: 452, y2: PIVOT.y + 4 };
  const R = { x1: 588, y1: GROUND + 10, x2: 488, y2: PIVOT.y + 4 };
  line(ctx, L.x1, L.y1, L.x2, L.y2, C.ink, 44);
  line(ctx, L.x1, L.y1, L.x2, L.y2, C.w2, 34);
  line(ctx, R.x1, R.y1, R.x2, R.y2, C.ink, 44);
  line(ctx, R.x1, R.y1, R.x2, R.y2, C.w2, 34);
  // волокна
  line(ctx, L.x1 + 4, L.y1 - 16, L.x2 + 4, L.y2 + 16, C.w1, 4);
  line(ctx, R.x1 - 4, R.y1 - 16, R.x2 - 4, R.y2 + 16, C.w1, 4);
  // одна верёвочная стяжка крест-накрест
  line(ctx, 380, 900, 566, 800, C.rope, 7);
  line(ctx, 566, 900, 380, 800, C.rope, 7);
  // деревянная площадка
  rect(ctx, 400, PIVOT.y + 52, 148, 20, C.w3, 7, 5);
}

function legsTimber(ctx) {
  // четыре ноги + стальные накладки
  const legs = [
    { x1: 368, y1: GROUND + 8, x2: 448, y2: PIVOT.y + 6, col: C.w4, w: 26 },
    { x1: 576, y1: GROUND + 8, x2: 492, y2: PIVOT.y + 6, col: C.w4, w: 26 },
    { x1: 336, y1: GROUND + 8, x2: 438, y2: PIVOT.y + 10, col: C.w2, w: 30 },
    { x1: 608, y1: GROUND + 8, x2: 502, y2: PIVOT.y + 10, col: C.w2, w: 30 },
  ];
  for (const l of legs) line(ctx, l.x1, l.y1, l.x2, l.y2, C.ink, l.w + 8);
  for (const l of legs) line(ctx, l.x1, l.y1, l.x2, l.y2, l.col, l.w);
  // поперечины
  for (const [y1, y2] of [[960, 960], [860, 860], [760, 760]]) {
    line(ctx, 350, y1, 594, y2, C.ink, 22);
    line(ctx, 350, y1, 594, y2, C.w3, 13);
  }
  // железные накладки на стыках
  for (const [x, y] of [[352, 950], [590, 950], [368, 848], [576, 848]]) {
    rect(ctx, x - 12, y - 14, 24, 28, C.silver, 4, 4);
  }
  rect(ctx, 396, PIVOT.y + 50, 156, 22, C.silver, 7, 5);
}

function legsLattice(ctx, tall = 0) {
  const baseHalf = 168;
  const topHalf = 46;
  const topY = PIVOT.y + 4 - tall;
  // четыре пояса
  const belts = [
    { bx: -baseHalf, tx: -topHalf, col: C.steel2 },
    { bx: -baseHalf * 0.55, tx: -topHalf * 0.4, col: C.steel },
    { bx: baseHalf * 0.55, tx: topHalf * 0.4, col: C.steel },
    { bx: baseHalf, tx: topHalf, col: C.steel2 },
  ];
  for (const b of belts) {
    line(ctx, PIVOT.x + b.bx, GROUND + 8, PIVOT.x + b.tx, topY, C.ink, 26);
    line(ctx, PIVOT.x + b.bx, GROUND + 8, PIVOT.x + b.tx, topY, b.col, 16);
  }
  // X-раскосы между передними поясами
  const levels = [980, 890, 800, 710, 640];
  for (let i = 0; i < levels.length - 1; i += 1) {
    const y1 = levels[i];
    const y2 = levels[i + 1];
    const half1 = baseHalf - (baseHalf - topHalf) * ((GROUND - y1) / (GROUND - topY));
    const half2 = baseHalf - (baseHalf - topHalf) * ((GROUND - y2) / (GROUND - topY));
    line(ctx, PIVOT.x - half1 * 0.55, y1, PIVOT.x + half2 * 0.55, y2, C.ink, 12);
    line(ctx, PIVOT.x - half1 * 0.55, y1, PIVOT.x + half2 * 0.55, y2, C.silver, 5);
    line(ctx, PIVOT.x + half1 * 0.55, y1, PIVOT.x - half2 * 0.55, y2, C.ink, 12);
    line(ctx, PIVOT.x + half1 * 0.55, y1, PIVOT.x - half2 * 0.55, y2, C.silver, 5);
    // горизонтальная связь
    line(ctx, PIVOT.x - half2 * 0.62, y2, PIVOT.x + half2 * 0.62, y2, C.ink, 11);
    line(ctx, PIVOT.x - half2 * 0.62, y2, PIVOT.x + half2 * 0.62, y2, C.steel2, 5);
  }
  // площадка у пивота
  rect(ctx, PIVOT.x - 96, topY + 40, 192, 22, C.silver, 7, 5);
  rivets(ctx, PIVOT.x - 90, topY + 42, 180, 18, 20);
  // лестница с обручем
  line(ctx, 300, 700, 312, GROUND + 10, C.ink, 11);
  line(ctx, 340, 700, 352, GROUND + 10, C.ink, 11);
  line(ctx, 300, 700, 312, GROUND + 10, C.silver, 4);
  line(ctx, 340, 700, 352, GROUND + 10, C.silver, 4);
  for (let y = 720; y < GROUND; y += 34) line(ctx, 302, y, 348, y, C.ink, 7);
}

// ── редуктор ────────────────────────────────────────────────────────────────

function handCrank(ctx) {
  // деревянная лебёдка вместо редуктора
  rect(ctx, 636, 820, 78, 200, C.w3, 8, 8);
  planks(ctx, 640, 824, 70, 192, 22);
  circle(ctx, 676, 862, 26, C.w2, 7);
  circle(ctx, 676, 862, 10, C.w5, 5);
  // рукоять
  line(ctx, 676, 862, 676, 830, C.ink, 9);
  line(ctx, 676, 862, 676, 830, C.w1, 5);
  circle(ctx, 676, 826, 8, C.w1, 5);
}

function reducerBox(ctx, level = 1) {
  const w = level >= 3 ? 142 : 124;
  const h = level >= 3 ? 142 : 124;
  const x = 496;
  const y = 846;
  rect(ctx, x, y, w, h, level >= 4 ? C.steel2 : C.steel, 8, 12);
  // рёбра
  for (let i = 0; i < 4; i += 1) line(ctx, x + 10, y + 24 + i * 24, x + w - 10, y + 24 + i * 24, C.steel3, 6);
  // крышка
  rect(ctx, x - 8, y - 18, w + 16, 24, level >= 5 ? C.gold : C.silver, 7, 6);
  rivets(ctx, x - 4, y - 16, w + 8, 20, 18);
  // люк
  circle(ctx, x + w / 2, y + h * 0.58, 32, level >= 5 ? C.gold2 : C.silver2, 7);
  circle(ctx, x + w / 2, y + h * 0.58, 19, C.steel, 5);
  bolts(ctx, x + w / 2, y + h * 0.58, 32, 8, 4.4);

  if (level >= 2) {
    circle(ctx, x + 24, y + 24, 14, C.cream, 4);
    line(ctx, x + 24, y + 24, x + 30, y + 16, C.red, 3);
  }
  if (level >= 3) {
    rect(ctx, x + w - 52, y + 14, 40, 24, C.gold, 4, 4);
    ctx.fillStyle = C.gold3;
    ctx.font = '900 15px Nunito, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('ᚨ', x + w - 32, y + 27);
    // смотровое стекло уровня масла
    rect(ctx, x + 16, y + h - 46, 16, 30, C.flame2, 4, 4);
    line(ctx, x + 16, y + h - 30, x + 32, y + h - 30, C.hazard, 4);
  }
  if (level >= 4) {
    circle(ctx, x + w - 26, y + h - 28, 16, C.hazard, 5);
    for (let i = 0; i < 4; i += 1) {
      const a = (i / 4) * Math.PI * 2 + 0.4;
      line(ctx, x + w - 26, y + h - 28, x + w - 26 + Math.cos(a) * 16, y + h - 28 + Math.sin(a) * 16, C.ink, 4);
    }
  }
  if (level >= 5) {
    // золотые рунные полосы
    for (let i = 0; i < 3; i += 1) {
      rect(ctx, x + 8, y + 34 + i * 26, w - 16, 6, C.gold, 2, 3);
    }
    glowRunes(ctx, x + 12, y + h + 16, w - 24, C.gold2, 0.7);
  }
}

// ── маховики ────────────────────────────────────────────────────────────────

function flywheelWood(ctx, theta) {
  ctx.save();
  ctx.translate(CRANK.x, CRANK.y);
  ctx.rotate(theta);
  circle(ctx, 0, 0, 40, C.w2, 8);
  circle(ctx, 0, 0, 32, C.w3, 5);
  for (let i = 0; i < 4; i += 1) {
    const a = (i / 4) * Math.PI * 2 + 0.4;
    line(ctx, 0, 0, Math.cos(a) * 32, Math.sin(a) * 32, C.ink, 10);
    line(ctx, 0, 0, Math.cos(a) * 32, Math.sin(a) * 32, C.w1, 5);
  }
  circle(ctx, 0, 0, 11, C.w5, 5);
  circle(ctx, 24, 0, 9, C.silver, 5);   // палец ближе к центру у грубой вышки
  ctx.restore();
}

function flywheelSteel(ctx, theta, big = false) {
  const R = big ? 66 : 54;
  ctx.save();
  ctx.translate(CRANK.x, CRANK.y);
  ctx.rotate(theta);
  circle(ctx, 0, 0, R, C.steel, 8);
  circle(ctx, 0, 0, R - 10, C.steel2, 5);
  for (let i = 0; i < 4; i += 1) {
    const a = (i / 4) * Math.PI * 2;
    line(ctx, 0, 0, Math.cos(a) * (R - 10), Math.sin(a) * (R - 10), C.ink, 15);
    line(ctx, 0, 0, Math.cos(a) * (R - 10), Math.sin(a) * (R - 10), C.silver, 8);
  }
  ctx.beginPath();
  ctx.arc(0, 0, R, Math.PI * 0.88, Math.PI * 1.5);
  ctx.strokeStyle = C.silver3;
  ctx.lineWidth = 5;
  ctx.stroke();
  bolts(ctx, 0, 0, R - 16, 6, 3.4, C.silver2);
  circle(ctx, 0, 0, big ? 18 : 15, C.gold, 6);
  circle(ctx, 0, 0, 7, C.gold3, 4);
  circle(ctx, 28, 0, big ? 15 : 13, C.silver2, 6);
  circle(ctx, 28, 0, 7, C.steel, 4);
  ctx.restore();
}

function flywheelGold(ctx, theta) {
  const R = 74;
  ctx.save();
  ctx.translate(CRANK.x, CRANK.y);
  ctx.rotate(theta);
  circle(ctx, 0, 0, R, C.gold, 8);
  circle(ctx, 0, 0, R - 12, C.steel, 5);
  for (let i = 0; i < 6; i += 1) {
    const a = (i / 6) * Math.PI * 2;
    line(ctx, 0, 0, Math.cos(a) * (R - 12), Math.sin(a) * (R - 12), C.ink, 13);
    line(ctx, 0, 0, Math.cos(a) * (R - 12), Math.sin(a) * (R - 12), C.gold2, 6);
  }
  bolts(ctx, 0, 0, R - 20, 10, 3.4, C.gold2);
  circle(ctx, 0, 0, 20, C.gold2, 6);
  circle(ctx, 0, 0, 9, C.gold3, 4);
  circle(ctx, 30, 0, 16, C.silver3, 6);
  circle(ctx, 30, 0, 7, C.steel, 4);
  // второй маховик (двойной) — только 5-6 ступени
  ctx.save();
  ctx.translate(-18, 0);
  circle(ctx, 0, 0, R * 0.55, C.steel, 6);
  circle(ctx, 0, 0, R * 0.55 - 9, C.steel2, 4);
  ctx.restore();
  ctx.restore();
}

// ── балансир ────────────────────────────────────────────────────────────────

function beamWood(ctx, phi) {
  ctx.save();
  ctx.translate(PIVOT.x, PIVOT.y);
  ctx.rotate(phi);
  const L = -300;
  const R = 150;
  // проушина
  rect(ctx, L + 2, -9, 24, 18, C.w5, 5, 4);
  circle(ctx, L + 8, 0, 14, C.rope, 6);
  circle(ctx, L + 8, 0, 5, C.ink, 3);
  // голова-конь из грубого бревна
  poly(ctx, [
    [L + 8, -12], [L + 46, -34], [L + 84, -40], [L + 92, -22],
    [L + 66, -2], [L + 90, 18], [L + 78, 34], [L + 42, 24], [L + 10, 12],
  ], C.w2, 7);
  line(ctx, L + 30, -20, L + 70, -26, C.w4, 3);
  circle(ctx, L + 44, -16, 5, C.snow, 3);
  ctx.beginPath(); ctx.arc(L + 44, -16, 2.2, 0, Math.PI * 2); ctx.fillStyle = C.ink; ctx.fill();
  line(ctx, L + 24, 6, L + 58, 2, C.w4, 4);
  // балка-бревно
  rect(ctx, L + 20, -16, R - L - 16, 32, C.w2, 7, 8);
  planks(ctx, L + 22, -16, R - L - 20, 32, 30);
  // обвязка верёвкой
  for (const bx of [L + 120, L + 190, 40]) {
    rect(ctx, bx, -19, 13, 38, C.rope, 4, 3);
  }
  // камень-противовес на верёвке
  line(ctx, R - 6, 0, R + 18, 18, C.rope, 6);
  poly(ctx, [[R + 2, 12], [R + 52, 6], [R + 58, 48], [R + 8, 54]], C.silver, 7);
  line(ctx, R + 14, 24, R + 36, 40, C.steel, 3);
  // пивот
  circle(ctx, 0, 0, 22, C.w5, 7);
  circle(ctx, 0, 0, 9, C.silver, 4);
  ctx.restore();
}

function beamTimber(ctx, phi) {
  ctx.save();
  ctx.translate(PIVOT.x, PIVOT.y);
  ctx.rotate(phi);
  const L = -300;
  const R = 164;
  rect(ctx, L + 2, -10, 26, 20, C.silver, 6, 4);
  circle(ctx, L + 8, 0, 15, C.silver2, 6);
  circle(ctx, L + 8, 0, 6, C.ink, 4);
  // голова
  poly(ctx, [
    [L + 8, -12], [L + 50, -32], [L + 86, -42], [L + 96, -26],
    [L + 70, -4], [L + 94, 18], [L + 82, 34], [L + 46, 24], [L + 10, 12],
  ], C.w2, 7);
  poly(ctx, [[L + 54, -30], [L + 88, -44], [L + 82, -26], [L + 60, -18]], C.w4, 5);
  circle(ctx, L + 42, -14, 6, C.snow, 3.5);
  ctx.beginPath(); ctx.arc(L + 42, -14, 2.6, 0, Math.PI * 2); ctx.fillStyle = C.ink; ctx.fill();
  // стальная балка поверх дерева
  rect(ctx, L + 22, -15, R - L - 18, 30, C.w2, 7, 8);
  planks(ctx, L + 24, -15, R - L - 22, 30, 34);
  for (const bx of [L + 110, L + 178, 56]) {
    rect(ctx, bx, -18, 15, 36, C.silver, 5, 4);
    bolts(ctx, bx + 7, 0, 11, 4, 2.5, C.gold);
  }
  // противовес стальной
  circle(ctx, R, 0, 54, C.steel, 8);
  ctx.beginPath(); ctx.arc(R, 0, 45, Math.PI * 0.55, Math.PI * 1.55); ctx.closePath();
  ctx.fillStyle = C.steel2; ctx.fill();
  bolts(ctx, R, 0, 38, 10, 4, C.silver);
  circle(ctx, R, 0, 15, C.silver, 6);
  // пивот
  circle(ctx, 0, 0, 25, C.gold, 8);
  circle(ctx, 0, 0, 10, C.gold3, 5);
  bolts(ctx, 0, 0, 19, 6, 3, C.silver2);
  ctx.restore();
}

function beamAdvanced(ctx, phi, level) {
  ctx.save();
  ctx.translate(PIVOT.x, PIVOT.y);
  ctx.rotate(phi);
  const L = -300;
  const R = level >= 5 ? 180 : 172;
  const gold = level >= 5;
  const body = gold ? C.gold : C.silver;
  const body2 = gold ? C.gold2 : C.silver2;

  // усиленная проушина
  poly(ctx, [[L + 2, -14], [L + 30, -22], [L + 30, 22], [L + 2, 14]], gold ? C.gold : C.steel2, 6);
  circle(ctx, L + 10, 0, 17, body2, 7);
  circle(ctx, L + 10, 0, 7, C.ink, 4);

  // голова-конь, уже стальная, с рунами
  poly(ctx, [
    [L + 10, -14], [L + 52, -34], [L + 90, -46], [L + 102, -28],
    [L + 74, -4], [L + 98, 20], [L + 86, 36], [L + 48, 26], [L + 12, 14],
  ], gold ? C.gold : C.steel2, 7);
  poly(ctx, [[L + 56, -32], [L + 92, -48], [L + 86, -28], [L + 62, -20]], C.steel, 5);
  // глаз светится
  circle(ctx, L + 44, -16, 7, C.ink, 3);
  circle(ctx, L + 44, -16, 4, gold ? C.gold2 : C.flame2, 0);
  ctx.beginPath(); ctx.arc(L + 44, -16, 4, 0, Math.PI * 2); ctx.fillStyle = gold ? C.gold2 : C.flame2; ctx.fill();
  circle(ctx, L + 96, -22, 4, C.ink, 0);

  // балка: стальная коробка с рёбрами
  rect(ctx, L + 24, -17, R - L - 20, 34, gold ? C.gold : C.steel2, 7, 9);
  ctx.save();
  ctx.beginPath(); ctx.rect(L + 26, -15, R - L - 24, 30); ctx.clip();
  for (let i = 0; i < 7; i += 1) {
    line(ctx, L + 40 + i * 46, -17, L + 40 + i * 46, 17, gold ? C.gold3 : C.steel3, 4);
  }
  ctx.restore();
  // заклёпки по кромке
  rivets(ctx, L + 30, -17, R - L - 34, 34, 26);

  // руны вдоль балки
  if (level >= 3) {
    ctx.fillStyle = gold ? C.snow : C.gold2;
    ctx.font = `900 ${level >= 5 ? 22 : 18}px Nunito, sans-serif`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(level >= 5 ? 'ᚨᛊᚷᚨᚱᛞᛟᛚ' : 'ᚨᛊᚷᚨ', L + 150, 0);
  }

  // противовес: тяжёлый, с ободом и рунами
  circle(ctx, R, 0, 58, gold ? C.gold : C.steel, 8);
  ctx.beginPath(); ctx.arc(R, 0, 48, Math.PI * 0.5, Math.PI * 1.5); ctx.closePath();
  ctx.fillStyle = gold ? C.gold2 : C.steel2; ctx.fill();
  bolts(ctx, R, 0, 42, 12, 4, gold ? C.gold3 : C.silver);
  circle(ctx, R, 0, 17, gold ? C.gold3 : C.silver, 6);
  if (level >= 4) {
    // гидроцилиндр на противовесе
    rect(ctx, R - 96, -12, 54, 24, C.steel, 5, 6);
    line(ctx, R - 42, 0, R - 10, 0, C.silver3, 7);
  }

  // центральный пивот: большой, с болтами
  circle(ctx, 0, 0, 29, gold ? C.gold2 : C.gold, 8);
  circle(ctx, 0, 0, 12, C.gold3, 5);
  bolts(ctx, 0, 0, 22, 8, 3.2, gold ? C.snow : C.silver2);
  if (level >= 5) {
    ctx.save();
    ctx.globalAlpha = 0.5;
    ctx.beginPath(); ctx.arc(0, 0, 40, 0, Math.PI * 2);
    ctx.strokeStyle = C.gold2; ctx.lineWidth = 5; ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}

// ── шатун ───────────────────────────────────────────────────────────────────

function pitmanRod(ctx, phi, theta, style) {
  const ax = PIVOT.x + 140 * Math.cos(phi);
  const ay = PIVOT.y + 140 * Math.sin(phi);
  const px = CRANK.x + 28 * Math.cos(theta);
  const py = CRANK.y + 28 * Math.sin(theta);

  if (style === 'rope') {
    line(ctx, ax, ay, px, py, C.ink, 14);
    line(ctx, ax, ay, px, py, C.rope, 8);
    // узлы
    for (let i = 1; i < 4; i += 1) {
      const t = i / 4;
      circle(ctx, ax + (px - ax) * t, ay + (py - ay) * t, 6, C.rope, 3);
    }
  } else {
    const thick = style === 'gold' ? 28 : 25;
    line(ctx, ax, ay, px, py, C.ink, thick);
    line(ctx, ax, ay, px, py, style === 'gold' ? C.gold : C.steel2, thick - 8);
    line(ctx, ax, ay, px, py, style === 'gold' ? C.gold2 : C.silver, 7);
  }
  circle(ctx, ax, ay, 15, style === 'gold' ? C.gold2 : C.silver2, 6);
  circle(ctx, ax, ay, 6, C.ink, 3);
  circle(ctx, px, py, 15, style === 'gold' ? C.gold2 : C.silver2, 6);
  circle(ctx, px, py, 6, C.ink, 3);
}

// ── устье ───────────────────────────────────────────────────────────────────

function wellhead(ctx, level) {
  if (level === 1) {
    // деревянный короб
    rect(ctx, WELL_X - 28, WELL_TOP + 10, 56, 100, C.w3, 8, 6);
    planks(ctx, WELL_X - 26, WELL_TOP + 12, 52, 96, 18);
    rect(ctx, WELL_X - 38, WELL_TOP, 76, 18, C.w2, 6, 5);
    line(ctx, WELL_X - 30, WELL_TOP + 60, WELL_X + 30, WELL_TOP + 60, C.w5, 4);
  } else {
    rect(ctx, WELL_X - 32, WELL_TOP + 8, 64, 104, level >= 4 ? C.steel2 : C.steel, 8, 8);
    rect(ctx, WELL_X - 46, WELL_TOP - 4, 92, 22, level >= 5 ? C.gold : C.silver, 7, 7);
    bolts(ctx, WELL_X, WELL_TOP + 62, 27, 6, 4, C.silver2);
    rivets(ctx, WELL_X - 26, WELL_TOP + 14, 52, 92, 22);
    // вентиль
    circle(ctx, WELL_X + 44, WELL_TOP + 50, 14, C.hazard, 5);
    for (let i = 0; i < 4; i += 1) {
      const a = (i / 4) * Math.PI * 2 + 0.4;
      line(ctx, WELL_X + 44, WELL_TOP + 50,
        WELL_X + 44 + Math.cos(a) * 14, WELL_TOP + 50 + Math.sin(a) * 14, C.ink, 3.5);
    }
  }
  if (level >= 4) {
    // второй отвод трубы
    line(ctx, WELL_X - 34, WELL_TOP + 78, WELL_X - 90, WELL_TOP + 78, C.ink, 24);
    line(ctx, WELL_X - 34, WELL_TOP + 78, WELL_X - 90, WELL_TOP + 78, C.silver, 14);
  }
  // лужа нефти
  ctx.beginPath();
  ctx.ellipse(WELL_X + 4, WELL_TOP + 122, 54, 16, 0, 0, Math.PI * 2);
  ctx.fillStyle = C.oil;
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(WELL_X - 14, WELL_TOP + 118, 18, 6, 0, 0, Math.PI * 2);
  ctx.fillStyle = '#2A2A36';
  ctx.fill();
  if (level >= 3) {
    // блеск на луже
    ctx.save();
    ctx.globalAlpha = 0.35;
    ctx.beginPath();
    ctx.ellipse(WELL_X + 16, WELL_TOP + 118, 20, 5, -0.2, 0, Math.PI * 2);
    ctx.fillStyle = C.ice;
    ctx.fill();
    ctx.restore();
  }
}
function rod(ctx, hole, level) {
  const top = hole.y;
  const bottom = WELL_TOP + 12;
  if (level === 1) {
    line(ctx, hole.x, top, hole.x, bottom, C.ink, 12);
    line(ctx, hole.x, top, hole.x, bottom, C.rope, 7);
    // зажим из верёвки
    for (let i = 0; i < 3; i += 1) circle(ctx, hole.x, top + 20 + i * 9, 8, C.rope, 3);
  } else {
    line(ctx, hole.x, top, hole.x, bottom, C.ink, 24);
    line(ctx, hole.x, top, hole.x, bottom, level >= 4 ? C.silver3 : C.silver, 15);
    line(ctx, hole.x - 3, top + 8, hole.x - 3, bottom - 8, C.snow, 4);
    rect(ctx, hole.x - 17, top + 14, 34, 20, level >= 5 ? C.gold2 : C.gold, 5, 5);
    if (level >= 4) {
      // второй шток (полированный) рядом
      line(ctx, hole.x + 22, top + 30, hole.x + 22, bottom, C.ink, 14);
      line(ctx, hole.x + 22, top + 30, hole.x + 22, bottom, C.silver2, 8);
    }
  }
}

// ── декор по ступеням ───────────────────────────────────────────────────────

function decorTier3(ctx) {
  // вторая голова: вторая качалка-двойник подключена тягой
  rect(ctx, 700, GROUND - 86, 86, 86, C.steel, 8, 10);
  rect(ctx, 692, GROUND - 100, 102, 20, C.silver, 6, 6);
  rivets(ctx, 704, GROUND - 80, 78, 74, 18);
  circle(ctx, 743, GROUND - 43, 20, C.gold, 6);
  circle(ctx, 743, GROUND - 43, 8, C.gold3, 4);
  // труба к баку
  line(ctx, 236, GROUND - 30, 320, GROUND - 30, C.ink, 30);
  line(ctx, 236, GROUND - 30, 320, GROUND - 30, C.silver, 18);
  line(ctx, 236, GROUND - 34, 320, GROUND - 34, C.snow, 4);
  // бак
  rect(ctx, 132, GROUND - 112, 104, 112, C.steel2, 8, 10);
  rect(ctx, 125, GROUND - 126, 118, 20, C.silver, 6, 6);
  rivets(ctx, 138, GROUND - 106, 92, 98, 20);
  circle(ctx, 184, GROUND - 58, 15, C.cream, 5);
  line(ctx, 184, GROUND - 58, 190, GROUND - 66, C.red, 3);
}

function decorTier4(ctx) {
  decorTier3(ctx);
  // факел
  rect(ctx, 664, 806, 22, 236, C.silver, 6, 5);
  rect(ctx, 656, 786, 38, 24, C.steel, 6, 5);
  ctx.beginPath();
  ctx.moveTo(675, 786);
  ctx.quadraticCurveTo(648, 742, 674, 700);
  ctx.quadraticCurveTo(702, 744, 675, 786);
  ctx.fillStyle = C.hazard;
  ctx.fill();
  o(ctx, 5);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(675, 780);
  ctx.quadraticCurveTo(661, 752, 674, 728);
  ctx.quadraticCurveTo(689, 754, 675, 780);
  ctx.fillStyle = C.flame2;
  ctx.fill();
  // ограждение площадки
  for (let i = 0; i < 4; i += 1) line(ctx, 408 + i * 42, PIVOT.y + 32, 408 + i * 42, PIVOT.y + 72, C.ink, 7);
  line(ctx, 406, PIVOT.y + 34, 534, PIVOT.y + 34, C.hazard, 6);
  // кабельный лоток вдоль земли
  line(ctx, 330, GROUND - 6, 700, GROUND - 6, C.steel3, 12);
  for (let x = 348; x < 700; x += 38) line(ctx, x, GROUND - 14, x, GROUND + 2, C.steel, 4);
}

function decorTier5(ctx) {
  decorTier4(ctx);
  // знамёна на башне
  for (const bx of [356, 604]) {
    line(ctx, bx, PIVOT.y + 60, bx, PIVOT.y - 40, C.ink, 8);
    line(ctx, bx, PIVOT.y + 60, bx, PIVOT.y - 40, C.gold, 4);
    ctx.beginPath();
    ctx.moveTo(bx + 2, PIVOT.y - 36);
    ctx.lineTo(bx + (bx < PIVOT.x ? 76 : -76), PIVOT.y - 20);
    ctx.lineTo(bx + 2, PIVOT.y + 8);
    ctx.closePath();
    fillStroke(ctx, C.red, 5);
    ctx.fillStyle = C.gold2;
    ctx.font = '900 18px Nunito, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('ᚨ', bx + (bx < PIVOT.x ? 40 : -40), PIVOT.y - 14);
  }
  // щиты на станине
  for (const [sx, sy] of [[420, 900], [516, 900]]) {
    circle(ctx, sx, sy, 26, C.steel, 6);
    circle(ctx, sx, sy, 19, C.gold, 4);
    circle(ctx, sx, sy, 8, C.steel, 3);
  }
  // фонари
  for (const [lx, ly] of [[332, 780], [640, 780]]) {
    ctx.save();
    ctx.globalAlpha = 0.22;
    ctx.beginPath();
    ctx.arc(lx, ly, 48, 0, Math.PI * 2);
    ctx.fillStyle = C.gold2;
    ctx.fill();
    ctx.restore();
    rect(ctx, lx - 14, ly - 18, 28, 34, C.gold2, 5, 5);
    line(ctx, lx - 14, ly - 2, lx + 14, ly - 2, C.gold3, 3);
    line(ctx, lx, ly - 26, lx, ly - 18, C.ink, 4);
  }
  // золотая окантовка фундамента
  line(ctx, PIVOT.x - 184, GROUND + 46, PIVOT.x + 184, GROUND + 46, C.gold, 6);
}

function decorTier6(ctx) {
  // всё из 5-й плюс легендарные слои
  decorTier5(ctx);

  // парящие рунные камни вокруг башни
  const stones = [[310, 700, 18, -0.2], [636, 668, 21, 0.15], [672, 764, 14, -0.1], [286, 806, 13, 0.25]];
  for (const [sx, sy, s, rot] of stones) {
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(rot);
    poly(ctx, [[0, -s], [s * 0.72, 0], [0, s], [-s * 0.72, 0]], C.ice, 5);
    poly(ctx, [[0, -s + 6], [s * 0.3, 0], [0, s - 6]], C.snow, 3);
    ctx.save();
    ctx.globalAlpha = 0.5;
    ctx.beginPath(); ctx.arc(0, 0, s * 1.9, 0, Math.PI * 2);
    ctx.fillStyle = C.ice; ctx.fill();
    ctx.restore();
    ctx.restore();
  }

  // паровые струи из редуктора
  ctx.save();
  ctx.globalAlpha = 0.42;
  for (let i = 0; i < 4; i += 1) {
    ctx.beginPath();
    ctx.ellipse(560 + i * 26, 690 - i * 30, 30 - i * 5, 18, 0, 0, Math.PI * 2);
    ctx.fillStyle = C.snow;
    ctx.fill();
  }
  ctx.restore();

  // золотая арка над машиной
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(330, PIVOT.y + 26);
  ctx.quadraticCurveTo(PIVOT.x, PIVOT.y - 118, 610, PIVOT.y + 26);
  ctx.strokeStyle = C.ink;
  ctx.lineWidth = 18;
  ctx.stroke();
  ctx.strokeStyle = C.gold;
  ctx.lineWidth = 11;
  ctx.stroke();
  ctx.strokeStyle = C.gold2;
  ctx.lineWidth = 3.5;
  ctx.stroke();
  ctx.restore();

  // корона на пивоте
  poly(ctx, [[PIVOT.x - 34, PIVOT.y - 62], [PIVOT.x - 18, PIVOT.y - 96],
    [PIVOT.x, PIVOT.y - 70], [PIVOT.x + 18, PIVOT.y - 96],
    [PIVOT.x + 34, PIVOT.y - 62], [PIVOT.x, PIVOT.y - 48]], C.gold2, 6);
  circle(ctx, PIVOT.x, PIVOT.y - 76, 6, C.red, 4);

  // светящиеся руны по всей станине
  glowRunes(ctx, 360, GROUND - 6, 220, C.gold2, 0.6);

  // молнии между камнями и балкой
  ctx.save();
  ctx.strokeStyle = C.gold2;
  ctx.lineWidth = 3;
  ctx.globalAlpha = 0.75;
  ctx.beginPath();
  ctx.moveTo(296, 690);
  ctx.lineTo(330, 660);
  ctx.lineTo(312, 636);
  ctx.lineTo(352, 612);
  ctx.stroke();
  ctx.restore();

  // золотые накладки на ногах
  for (const [gx, gy] of [[352, 960], [588, 960], [372, 856], [568, 856]]) {
    rect(ctx, gx - 16, gy - 8, 32, 16, C.gold, 4, 3);
  }
}

// ── сборка ──────────────────────────────────────────────────────────────────

/**
 * @param {CanvasRenderingContext2D} ctx
 * @param {object} p { tier, phi, theta, active, lod }
 */
export function drawRigVector(ctx, p) {
  const tier = Math.min(6, Math.max(1, p.tier || 1));
  const { phi, theta } = p;
  DETAIL = p.lod === false ? 0 : 1;

  // фундамент и опоры
  if (tier === 1) {
    foundationWood(ctx);
    legsWood(ctx);
  } else if (tier === 2) {
    foundationConcrete(ctx, 0);
    legsTimber(ctx);
  } else if (tier === 3) {
    foundationConcrete(ctx, 26);
    legsLattice(ctx, 0);
    decorTier3(ctx);
  } else if (tier === 4) {
    foundationHeavy(ctx);
    legsLattice(ctx, 18);
    decorTier4(ctx);
  } else if (tier === 5) {
    foundationHeavy(ctx);
    legsLattice(ctx, 30);
    decorTier5(ctx);
  } else {
    foundationHeavy(ctx);
    legsLattice(ctx, 54);
    decorTier6(ctx);
  }

  // привод
  if (tier === 1) {
    handCrank(ctx);
    flywheelWood(ctx, theta);
  } else if (tier === 2) {
    reducerBox(ctx, 1);
    flywheelSteel(ctx, theta, false);
  } else if (tier === 3) {
    reducerBox(ctx, 2);
    flywheelSteel(ctx, theta, false);
  } else if (tier === 4) {
    reducerBox(ctx, 3);
    flywheelSteel(ctx, theta, true);
  } else {
    reducerBox(ctx, tier === 6 ? 6 : 5);
    flywheelGold(ctx, theta);
  }

  // устье и шток
  wellhead(ctx, tier);
  const holeX = PIVOT.x - 300 * Math.cos(phi) + 7 * Math.sin(phi);
  const holeY = PIVOT.y - 300 * Math.sin(phi) - 7 * Math.cos(phi);
  rod(ctx, { x: holeX, y: holeY }, tier);

  // шатун
  pitmanRod(ctx, phi, theta, tier === 1 ? 'rope' : tier >= 5 ? 'gold' : 'steel');

  // балансир
  if (tier === 1) beamWood(ctx, phi);
  else if (tier === 2) beamTimber(ctx, phi);
  else beamAdvanced(ctx, phi, tier);

  // активная качалка — золотая подсветка основания
  if (p.active) {
    ctx.save();
    ctx.globalAlpha = 0.4;
    ctx.strokeStyle = C.gold2;
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.ellipse(PIVOT.x, GROUND + 24, 290, 42, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}

/** Границы арта — по ним игра подгоняет масштаб (замер по факту рендера). */
export const RIG_ART_BOUNDS = Object.freeze({
  pivot: PIVOT,
  ground: GROUND,
  wellX: WELL_X,
  left: 58,
  right: 884,
  top: 486,
  bottom: 1122,
});

/** Ширина/высота арта — для расчёта вписывания. */
export const RIG_ART_SIZE = Object.freeze({
  w: RIG_ART_BOUNDS.right - RIG_ART_BOUNDS.left,
  h: RIG_ART_BOUNDS.bottom - RIG_ART_BOUNDS.top,
});

/**
 * Фактические границы каждой ступени (замер tools/game_oil_bounds.mjs).
 * Ступень 1 — компактная деревянная, 3–6 заметно шире: их и надо сжимать,
 * чтобы влезли, а не подгонять всю сцену под самую широкую.
 */
export const RIG_BOUNDS_BY_TIER = Object.freeze([
  null,
  { left: 118, right: 717, top: 551, bottom: 1083 },
  { left: 118, right: 699, top: 506, bottom: 1099 },
  { left: 109, right: 870, top: 500, bottom: 1099 },
  { left: 66, right: 870, top: 500, bottom: 1111 },
  { left: 66, right: 870, top: 497, bottom: 1111 },
  { left: 66, right: 870, top: 497, bottom: 1111 },
]);

/**
 * Габариты для вписывания конкретной ступени.
 * Ступень 1 получает полный масштаб, крупные ступени — сжимаются под тот же слот.
 * @param {number} tier 1..6
 */
/**
 * Доля ширины поля, которую занимает качалка ступени t.
 * Машина при апгрейде реально растёт: деревянная мельче, асгардская — во весь экран.
 * Без этой кривой все шесть ступеней выходили одного экранного размера.
 */
export function tierScreenShare(tier) {
  const t = Math.max(1, Math.min(6, Number(tier) || 1));
  return [0.68, 0.745, 0.80, 0.855, 0.915, 0.98][t - 1];
}

/** Во сколько раз ступень мощнее первой визуально — для подписи и теста. */
export function tierGrowth(tier) {
  return tierScreenShare(tier) / tierScreenShare(1);
}

/**
 * Габариты для вписывания конкретной ступени.
 * Возвращает границы арта — сам масштаб считает сцена, с учётом ряда и камеры.
 * @param {number} tier 1..6
 */
export function rigFitFor(tier) {
  const t = Math.max(1, Math.min(6, Number(tier) || 1));
  const b = RIG_BOUNDS_BY_TIER[t] || RIG_BOUNDS_BY_TIER[1];
  return {
    left: b.left,
    right: b.right,
    top: b.top,
    bottom: b.bottom,
    w: b.right - b.left,
    h: b.bottom - b.top,
    pivot: PIVOT,
    ground: GROUND,
    wellX: WELL_X,
    wellTop: WELL_TOP,
    tier: t,
    screenShare: tierScreenShare(t),
  };
}
