/**
 * Пул частиц сварки (Float32Array), бюджет по тиру.
 * Поля на частицу: x y vx vy life age size rot kind
 */
const STRIDE = 8;
const KIND_SPARK = 0;
const KIND_CONF = 1;
const KIND_SMOKE = 2;

export function createWeldParticles(tier = 'B') {
  const cap = tier === 'A' ? 220 : tier === 'C' ? 48 : 110;
  const buf = new Float32Array(cap * STRIDE);
  let count = 0;
  let spawnBudget = 24;

  function alloc() {
    if (count >= cap) return -1;
    const i = count++;
    return i * STRIDE;
  }

  function kill(i) {
    const last = (count - 1) * STRIDE;
    if (i !== last) buf.copyWithin(i, last, last + STRIDE);
    count -= 1;
  }

  function spawnSpark(x, y, n = 6) {
    const m = Math.min(n, spawnBudget, 12);
    spawnBudget -= m;
    for (let k = 0; k < m; k++) {
      const o = alloc();
      if (o < 0) break;
      const a = Math.random() * Math.PI * 2;
      const sp = 40 + Math.random() * 90;
      buf[o] = x;
      buf[o + 1] = y;
      buf[o + 2] = Math.cos(a) * sp;
      buf[o + 3] = Math.sin(a) * sp - 30;
      buf[o + 4] = 0.22 + Math.random() * 0.1;
      buf[o + 5] = 0;
      buf[o + 6] = 2 + Math.random() * 2;
      buf[o + 7] = KIND_SPARK;
    }
  }

  function spawnConfetti(cx, cy, n = 28) {
    const m = Math.min(n, spawnBudget);
    spawnBudget -= m;
    for (let k = 0; k < m; k++) {
      const o = alloc();
      if (o < 0) break;
      const a = -Math.PI / 2 + (Math.random() - 0.5) * 2.2;
      const sp = 80 + Math.random() * 140;
      buf[o] = cx;
      buf[o + 1] = cy;
      buf[o + 2] = Math.cos(a) * sp;
      buf[o + 3] = Math.sin(a) * sp;
      buf[o + 4] = 1.0 + Math.random() * 0.3;
      buf[o + 5] = 0;
      buf[o + 6] = 3 + Math.random() * 3;
      buf[o + 7] = KIND_CONF;
    }
  }

  function spawnSmoke(x, y) {
    if (spawnBudget < 1) return;
    spawnBudget -= 1;
    const o = alloc();
    if (o < 0) return;
    buf[o] = x; buf[o + 1] = y;
    buf[o + 2] = (Math.random() - 0.5) * 10;
    buf[o + 3] = -20 - Math.random() * 20;
    buf[o + 4] = 0.8; buf[o + 5] = 0;
    buf[o + 6] = 10 + Math.random() * 8;
    buf[o + 7] = KIND_SMOKE;
  }

  function update(dt, frameDtMs) {
    if (frameDtMs > 40) spawnBudget = 0;
    else spawnBudget = Math.min(24, spawnBudget + 8);

    for (let i = count - 1; i >= 0; i--) {
      const o = i * STRIDE;
      const kind = buf[o + 7];
      buf[o + 5] += dt;
      if (buf[o + 5] >= buf[o + 4]) { kill(o); continue; }
      if (kind === KIND_SPARK) {
        buf[o + 2] *= 0.92;
        buf[o + 3] *= 0.92;
      } else if (kind === KIND_CONF) {
        buf[o + 3] += 600 * dt;
      } else {
        buf[o + 6] *= 1 + 0.8 * dt;
      }
      buf[o] += buf[o + 2] * dt;
      buf[o + 1] += buf[o + 3] * dt;
    }
  }

  let atlas = null; // HTMLImageElement 3×3
  function setAtlas(img) { atlas = img || null; }

  function draw(ctx) {
    for (let i = 0; i < count; i++) {
      const o = i * STRIDE;
      const life = 1 - buf[o + 5] / buf[o + 4];
      const kind = buf[o + 7];
      const x = buf[o];
      const y = buf[o + 1];
      const s = buf[o + 6];
      if (kind === KIND_SPARK) {
        ctx.globalCompositeOperation = 'lighter';
        ctx.globalAlpha = 0.9 * life;
        // procedural dots — atlas часто приезжает с чёрными/кремовыми ячейками
        const grd = ctx.createRadialGradient(x, y, 0, x, y, s * 1.8);
        grd.addColorStop(0, '#FFF6C8');
        grd.addColorStop(0.45, '#FFD23F');
        grd.addColorStop(1, 'rgba(232,98,43,0)');
        ctx.fillStyle = grd;
        ctx.beginPath();
        ctx.arc(x, y, s * 1.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      } else if (kind === KIND_CONF) {
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillStyle = life > 0.5 ? '#C8A84B' : '#E8622B';
        ctx.beginPath();
        ctx.arc(x, y, Math.max(1.5, s * 0.55), 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillStyle = `rgba(154,163,173,${0.25 * life})`;
        ctx.beginPath();
        ctx.arc(x, y, s, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  function clear() { count = 0; }

  return { spawnSpark, spawnConfetti, spawnSmoke, update, draw, clear, setAtlas, get count() { return count; } };
}
