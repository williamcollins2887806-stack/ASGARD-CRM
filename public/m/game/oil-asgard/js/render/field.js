/**
 * ASGARD OIL — камера и мир поля.
 * Качалки стоят по X, при покупке мир расширяется, камера отъезжает.
 * Параллакс по слоям фона. Hit-test по качалкам и бригадиру.
 */

export class Camera {
  constructor() {
    this.x = 0;
    this.y = 0;
    this.zoom = 1;
    this.targetX = 0;
    this.targetY = 0;
    this.targetZoom = 1;
    this.ease = 0.12;
  }

  /** Отъезд при росте числа качалок: 1 → 1, 6 → около 0.55. */
  fitTo(rigCount, worldWidth) {
    const n = Math.max(1, rigCount);
    this.targetZoom = 1 / (1 + 0.15 * (n - 1));
    this.targetX = Math.max(0, (worldWidth * this.targetZoom - worldWidth) / 2);
  }

  focusRig(worldX, worldWidth, viewWidth) {
    const half = viewWidth / (2 * this.targetZoom);
    this.targetX = Math.min(worldWidth - half, Math.max(half, worldX));
  }

  update(dt) {
    const k = 1 - Math.pow(1 - this.ease, dt * 60);
    this.x += (this.targetX - this.x) * k;
    this.y += (this.targetY - this.y) * k;
    this.zoom += (this.targetZoom - this.zoom) * k;
  }

  /** Мировые координаты → экранные. */
  project(wx, wy, viewW, viewH) {
    const z = this.zoom;
    return {
      x: (wx - this.x) * z + viewW / 2,
      y: (wy - this.y) * z + viewH / 2,
    };
  }

  /** Экранные → мировые, для hit-test. */
  unproject(sx, sy, viewW, viewH) {
    const z = this.zoom;
    return {
      x: (sx - viewW / 2) / z + this.x,
      y: (sy - viewH / 2) / z + this.y,
    };
  }
}

/** Раскладка качалок в мире: интервал растёт, чтобы новые уходили на задний план. */
export function layoutRigs(count) {
  const out = [];
  const spacing = 320;
  for (let i = 0; i < count; i += 1) {
    out.push({
      x: (i - (count - 1) / 2) * spacing,
      y: 40 + i * 26,
      depth: 1 - i * 0.06,
    });
  }
  return out;
}

export function worldWidth(count) {
  const n = Math.max(1, count);
  return 640 + (n - 1) * 320;
}

/**
 * Параллакс: слой двигается медленнее мира.
 * factor 0 — стоит в экране, 1 — прибит к земле.
 */
export function drawParallaxLayer(ctx, img, factor, cam, viewW, viewH, opts = {}) {
  if (!img?.complete || !img.naturalWidth) return;
  const zoom = 1 + (cam.zoom - 1) * factor;
  const w = viewW / zoom;
  const h = viewH / zoom;
  const offsetX = -cam.x * factor * cam.zoom;
  const offsetY = -cam.y * factor * cam.zoom;

  // тайлим по горизонтали, чтобы при отъезде не было дыр
  const ih = Math.max(h, (img.naturalHeight / img.naturalWidth) * w);
  const iw = Math.max(w, ih * (img.naturalWidth / img.naturalHeight));
  const start = ((offsetX % iw) + iw) % iw - iw;
  ctx.save();
  if (opts.alpha != null) ctx.globalAlpha = opts.alpha;
  for (let x = start; x < viewW + iw; x += iw) {
    ctx.drawImage(img, x, viewH - ih + offsetY * 0.2, iw, ih);
  }
  ctx.restore();
}

/** Простая система частиц: капли нефти, искры, пыль. */
export class Particles {
  constructor(max = 120) {
    this.items = [];
    this.max = max;
  }

  spawn(x, y, kind, opts = {}) {
    if (this.items.length >= this.max) this.items.shift();
    this.items.push({
      x, y, kind,
      vx: opts.vx ?? (Math.random() * 2 - 1) * 40,
      vy: opts.vy ?? -(60 + Math.random() * 90),
      life: opts.life ?? 1,
      age: 0,
      size: opts.size ?? 6,
      gravity: opts.gravity ?? 380,
    });
  }

  burst(x, y, kind, n = 6, opts = {}) {
    for (let i = 0; i < n; i += 1) {
      this.spawn(x, y, kind, {
        ...opts,
        vx: (Math.random() * 2 - 1) * (opts.spread ?? 90),
        vy: -(40 + Math.random() * (opts.lift ?? 110)),
      });
    }
  }

  update(dt) {
    for (const p of this.items) {
      p.age += dt;
      p.vy += p.gravity * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
    }
    this.items = this.items.filter((p) => p.age < p.life);
  }

  draw(ctx, img) {
    for (const p of this.items) {
      const t = p.age / p.life;
      const alpha = 1 - t * t;
      const s = p.size * (1 - t * 0.35);
      ctx.save();
      ctx.globalAlpha = Math.max(0, alpha);
      if (img?.complete && img.naturalWidth) {
        ctx.drawImage(img, p.x - s / 2, p.y - s / 2, s, s);
      } else {
        ctx.fillStyle = p.kind === 'oil' ? '#0D0D14' : p.kind === 'spark' ? '#FFD23F' : '#EFE3C8';
        ctx.beginPath();
        ctx.arc(p.x, p.y, s / 2, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }
}
