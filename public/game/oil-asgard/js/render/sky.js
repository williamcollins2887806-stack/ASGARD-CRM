/**
 * ASGARD OIL — фон сцены: небо, солнце, облака, горы и луга.
 *
 * Раньше горы рисовались треугольными зубцами по всей линии горизонта —
 * в кадре это читалось как забор. Здесь все силуэты округлые: сглаженные
 * гребни, клубы облаков, кроны деревьев кругами.
 *
 * Всё детерминировано: расположение зависит только от W/H и seed,
 * поэтому трава и облака не мерцают между кадрами.
 */

/** Псевдослучайное, но стабильное число 0..1. */
function hash01(n) {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

/**
 * Сглаженная линия по точкам: квадратичные кривые через середины отрезков.
 * Нужна, чтобы гребни гор были округлыми, а не пилой.
 */
function smoothPath(ctx, pts) {
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length - 1; i += 1) {
    const mx = (pts[i].x + pts[i + 1].x) / 2;
    const my = (pts[i].y + pts[i + 1].y) / 2;
    ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last.x, last.y);
}

/**
 * Гребень горы или холма: плавная волна, закрытая вниз до земли.
 * @param {CanvasRenderingContext2D} ctx
 * @param {object} o { W, baseY, amp, seed, color, steps, fill }
 */
function ridge(ctx, o) {
  const { W, baseY, amp, seed, color } = o;
  const steps = o.steps ?? 26;
  const pts = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const x = -W * 0.05 + W * 1.1 * t;
    // сумма двух волн разной частоты — рельеф без одинаковых горбов
    const wave = 0.62 + 0.26 * Math.sin(seed + t * 4.7) + 0.12 * Math.sin(seed * 1.9 + t * 9.3);
    pts.push({ x, y: baseY - amp * wave });
  }
  ctx.beginPath();
  smoothPath(ctx, pts);
  ctx.lineTo(W * 1.05, baseY + amp * 3);
  ctx.lineTo(-W * 0.05, baseY + amp * 3);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  return pts;
}

/** Плоское клубящееся облако: широкие низкие мазки, без «бобов». */
function cloud(ctx, x, y, w, h, alpha) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.ellipse(x, y, w * 0.50, h * 0.42, 0, 0, Math.PI * 2);
  ctx.ellipse(x - w * 0.30, y + h * 0.16, w * 0.30, h * 0.30, 0, 0, Math.PI * 2);
  ctx.ellipse(x + w * 0.32, y + h * 0.14, w * 0.28, h * 0.28, 0, 0, Math.PI * 2);
  ctx.fill();
  // нижняя тень клуба — объём без градиента
  ctx.globalAlpha = alpha * 0.30;
  ctx.fillStyle = '#CFE4F2';
  ctx.beginPath();
  ctx.ellipse(x + w * 0.02, y + h * 0.26, w * 0.34, h * 0.14, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** Лиственное дерево: ствол и неровная крона из кругов, без острых углов. */
function tree(ctx, x, baseY, h, tone) {
  ctx.save();
  // ствол с небольшим наклоном и веткой
  ctx.fillStyle = '#5A4030';
  ctx.beginPath();
  ctx.moveTo(x - h * 0.050, baseY);
  ctx.lineTo(x - h * 0.030, baseY - h * 0.54);
  ctx.lineTo(x + h * 0.026, baseY - h * 0.56);
  ctx.lineTo(x + h * 0.046, baseY);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#5A4030';
  ctx.lineWidth = Math.max(1.5, h * 0.012);
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x + h * 0.01, baseY - h * 0.44);
  ctx.quadraticCurveTo(x + h * 0.16, baseY - h * 0.56, x + h * 0.20, baseY - h * 0.68);
  ctx.stroke();

  // крона: крупный центр и смещённые вбок шапки разного размера
  ctx.fillStyle = tone;
  const cy = baseY - h * 0.70;
  const r = h * 0.28;
  ctx.beginPath();
  ctx.ellipse(x, cy, r * 1.10, r * 0.92, 0, 0, Math.PI * 2);
  ctx.ellipse(x - r * 0.86, cy + r * 0.36, r * 0.70, r * 0.62, 0, 0, Math.PI * 2);
  ctx.ellipse(x + r * 0.90, cy + r * 0.20, r * 0.64, r * 0.58, 0, 0, Math.PI * 2);
  ctx.ellipse(x + r * 0.22, cy - r * 0.70, r * 0.60, r * 0.54, 0, 0, Math.PI * 2);
  ctx.ellipse(x - r * 0.46, cy - r * 0.52, r * 0.52, r * 0.48, 0, 0, Math.PI * 2);
  ctx.fill();

  // свет сверху слева
  ctx.globalAlpha = 0.30;
  ctx.fillStyle = '#B8E39A';
  ctx.beginPath();
  ctx.ellipse(x - r * 0.34, cy - r * 0.44, r * 0.52, r * 0.38, -0.3, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/**
 * Полный фон. Рисуется до качалок, поэтому всё, что ниже горизонта,
 * читается как земля под механизмами.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} W ширина вида
 * @param {number} H высота вида
 * @param {number} horizon линия горизонта, px
 * @param {number} tSec время, сек — для медленного дрейфа облаков
 */
export function drawBackdrop(ctx, W, H, horizon, tSec = 0) {
  // ── небо ────────────────────────────────────────────────────────────────
  const sky = ctx.createLinearGradient(0, 0, 0, horizon + 4);
  sky.addColorStop(0, '#3E9BDD');
  sky.addColorStop(0.45, '#79C4EE');
  sky.addColorStop(0.78, '#B6E2F4');
  sky.addColorStop(1, '#E4F4F6');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, horizon + 6);

  // солнце: мягкое свечение + диск
  const sunX = W * 0.74;
  const sunY = horizon * 0.36;
  const sunR = Math.max(16, W * 0.055);
  const glow = ctx.createRadialGradient(sunX, sunY, sunR * 0.4, sunX, sunY, sunR * 4.2);
  glow.addColorStop(0, 'rgba(255,246,205,0.85)');
  glow.addColorStop(0.45, 'rgba(255,236,175,0.28)');
  glow.addColorStop(1, 'rgba(255,232,160,0)');
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(sunX, sunY, sunR * 4.2, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#FFF6CE';
  ctx.beginPath();
  ctx.arc(sunX, sunY, sunR, 0, Math.PI * 2);
  ctx.fill();

  // облака: медленный дрейф, каждый слой со своей скоростью
  const clouds = [
    { x: 0.18, y: 0.22, w: 0.42, h: 0.075, sp: 0.006, a: 0.90 },
    { x: 0.62, y: 0.34, w: 0.32, h: 0.055, sp: 0.011, a: 0.72 },
    { x: 0.34, y: 0.56, w: 0.36, h: 0.06, sp: 0.017, a: 0.55 },
    { x: 0.88, y: 0.15, w: 0.28, h: 0.05, sp: 0.009, a: 0.82 },
    { x: 0.05, y: 0.66, w: 0.30, h: 0.045, sp: 0.02, a: 0.45 },
  ];
  for (const c of clouds) {
    const span = W * 1.35;
    const drift = ((c.sp * tSec) % 1) * W * 0.5;
    let x = W * c.x + drift;
    if (x > span) x -= span;
    cloud(ctx, x, horizon * c.y, W * c.w, Math.max(14, H * c.h), c.a);
  }

  // ── горы: два округлых гребня в дымке ───────────────────────────────────
  ridge(ctx, { W, baseY: horizon + 2, amp: H * 0.115, seed: 1.7, color: '#9CC0D8' });
  ridge(ctx, { W, baseY: horizon + 6, amp: H * 0.075, seed: 4.1, color: '#8FB4CE' });

  // ── луга: три плана зелени от дымки к сочной траве ───────────────────────
  ridge(ctx, { W, baseY: horizon + 10, amp: H * 0.05, seed: 2.9, color: '#8CCB86' });
  ridge(ctx, { W, baseY: horizon + 26, amp: H * 0.032, seed: 6.3, color: '#76BC72' });

  const meadow = ctx.createLinearGradient(0, horizon + 12, 0, H);
  meadow.addColorStop(0, '#7CC47A');
  meadow.addColorStop(0.35, '#62B266');
  meadow.addColorStop(0.7, '#4E9E58');
  meadow.addColorStop(1, '#3D8449');
  ctx.fillStyle = meadow;
  ctx.fillRect(0, horizon + 14, W, H - horizon - 14);

  // деревья у кромки поля — по краям, чтобы не заслонять качалки
  const treeScale = H / 844;
  for (const [fx, hh, tone] of [
    [0.06, 96, '#2F7A45'],
    [0.14, 74, '#358A4C'],
    [0.93, 88, '#2F7A45'],
    [0.85, 66, '#3A9152'],
  ]) {
    tree(ctx, W * fx, horizon + 20, hh * treeScale, tone);
  }

  // ── трава: мягкие пятна света и тени, без резких полос ──────────────────
  ctx.save();
  const bandTop = horizon + 26;
  const bandH = H - bandTop;

  // большие мягкие пятна: читаются как неровный луг, а не как газон в полоску
  const patches = [
    { x: 0.22, y: 0.22, rx: 0.42, ry: 0.10, c: '#8FD98A', a: 0.22 },
    { x: 0.78, y: 0.40, rx: 0.46, ry: 0.12, c: '#2F7440', a: 0.16 },
    { x: 0.44, y: 0.62, rx: 0.52, ry: 0.14, c: '#8FD98A', a: 0.18 },
    { x: 0.10, y: 0.80, rx: 0.38, ry: 0.12, c: '#2F7440', a: 0.14 },
  ];
  for (const p of patches) {
    const grd = ctx.createRadialGradient(
      W * p.x, bandTop + bandH * p.y, 0,
      W * p.x, bandTop + bandH * p.y, W * p.rx,
    );
    grd.addColorStop(0, p.c);
    grd.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.globalAlpha = p.a;
    ctx.fillStyle = grd;
    ctx.beginPath();
    ctx.ellipse(W * p.x, bandTop + bandH * p.y, W * p.rx, bandH * p.ry, 0, 0, Math.PI * 2);
    ctx.fill();
  }

  // кустики травы: короткие штрихи, распределены хешем
  ctx.globalAlpha = 0.45;
  ctx.strokeStyle = '#356F3F';
  ctx.lineWidth = Math.max(1, W / 320);
  ctx.lineCap = 'round';
  for (let i = 0; i < 110; i += 1) {
    const fx = hash01(i * 3.1);
    const depth = 0.12 + hash01(i * 7.7) * 0.88;
    const x = fx * W;
    const y = bandTop + bandH * depth;
    const len = (7 + hash01(i * 2.3) * 10) * (0.55 + depth);
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + len * 0.3, y - len * 0.7, x + len * 0.1, y - len);
    ctx.stroke();
  }
  ctx.restore();
}

export { hash01 };
