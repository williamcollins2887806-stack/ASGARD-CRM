/**
 * ASGARD OIL — рендер качалки из слоёв.
 * Композит: body (статичен) + beam (поворот) + flywheel (поворот) + rod (сдвиг).
 * Всё позиционируется из геометрии kinematics.js, а не «на глаз».
 */

import { DEFAULT_GEOM, step, crankPin } from '../core/kinematics.js';

/**
 * Пропорции спрайтов относительно геометрии. Значения — множители,
 * подобранные так, чтобы арт садился на расчётные точки.
 */
export const SPRITE_FIT = Object.freeze({
  body: { w: 760, h: 760, anchorX: 0.5, anchorY: 1 },   // ставим низом на землю, центр под пивотом
  beam: { w: 900, h: 220, pivotX: 0.5, pivotY: 0.5 },  // пивот в центре спрайта
  flywheel: { w: 240, h: 240, cx: 0.5, cy: 0.5 },
  rod: { w: 40, h: 400 },
});

export class RigRenderer {
  /**
   * @param {object} opts
   * @param {CanvasRenderingContext2D} opts.ctx
   * @param {object} opts.images  { body, beam, flywheel, rod } — HTMLImageElement
   * @param {object} [opts.geom]  геометрия (по умолчанию DEFAULT_GEOM)
   */
  constructor({ ctx, images, geom = DEFAULT_GEOM }) {
    this.ctx = ctx;
    this.images = images;
    this.geom = geom;
  }

  /**
   * Рисует одну качалку.
   * @param {object} rig   состояние качалки (tier, phase)
   * @param {object} frame { theta, prevPhi } — текущая фаза механизма
   * @param {object} opts  { scale, x, y, active, shout }
   */
  draw(rig, frame, opts = {}) {
    const { ctx, geom } = this;
    const scale = opts.scale ?? 1;
    const ox = opts.x ?? 0;
    const oy = opts.y ?? 0;

    const st = step(frame.theta, frame.prevPhi ?? null, geom);
    const deg = (st.phi * 180) / Math.PI;

    ctx.save();
    ctx.translate(ox, oy);
    ctx.scale(scale, scale);

    // подсветка активной качалки
    if (opts.active) {
      ctx.save();
      ctx.globalAlpha = 0.28;
      ctx.fillStyle = '#C8A84B';
      ctx.beginPath();
      ctx.ellipse(geom.pivot.x, geom.crank.y + 60, 250, 70, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // тело: низ на земле, пивот по центру
    const body = this.images.body;
    if (body?.complete && body.naturalWidth) {
      const fit = SPRITE_FIT.body;
      const w = fit.w;
      const h = fit.h;
      ctx.drawImage(body, geom.pivot.x - w / 2, geom.crank.y + 110 - h, w, h);
    }

    // балансир: поворот вокруг пивота
    const beam = this.images.beam;
    if (beam?.complete && beam.naturalWidth) {
      const fit = SPRITE_FIT.beam;
      ctx.save();
      ctx.translate(geom.pivot.x, geom.pivot.y);
      ctx.rotate(st.phi);
      ctx.drawImage(beam, -fit.w * fit.pivotX, -fit.h * fit.pivotY, fit.w, fit.h);
      ctx.restore();
    }

    // маховик: поворот вокруг центра кривошипа, палец уже нарисован в спрайте
    const fly = this.images.flywheel;
    if (fly?.complete && fly.naturalWidth) {
      const fit = SPRITE_FIT.flywheel;
      ctx.save();
      ctx.translate(geom.crank.x, geom.crank.y);
      ctx.rotate(frame.theta);
      ctx.drawImage(fly, -fit.w * fit.cx, -fit.h * fit.cy, fit.w, fit.h);
      ctx.restore();
    }

    // шатун: рисуется кодом, потому что его длина и углы вычисляются
    const pin = crankPin(frame.theta, geom);
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#0D0D14';
    ctx.lineWidth = 18;
    ctx.beginPath();
    ctx.moveTo(st.arm.x, st.arm.y);
    ctx.lineTo(pin.x, pin.y);
    ctx.stroke();
    ctx.strokeStyle = '#9AA3AD';
    ctx.lineWidth = 11;
    ctx.beginPath();
    ctx.moveTo(st.arm.x, st.arm.y);
    ctx.lineTo(pin.x, pin.y);
    ctx.stroke();
    ctx.restore();

    // шток: от отверстия серьги вниз к устью
    const rod = this.images.rod;
    const rodTop = st.hole.y;
    const rodBottom = geom.crank.y + 60;
    if (rod?.complete && rod.naturalWidth) {
      const fit = SPRITE_FIT.rod;
      const h = rodBottom - rodTop;
      ctx.drawImage(rod, st.hole.x - fit.w / 2, rodTop, fit.w, h);
    } else {
      ctx.save();
      ctx.strokeStyle = '#D5DEE6';
      ctx.lineWidth = 12;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(st.hole.x, rodTop);
      ctx.lineTo(st.hole.x, rodBottom);
      ctx.stroke();
      ctx.restore();
    }

    // нефть из устья на ходе вверх
    if (st.upstroke) {
      ctx.save();
      ctx.globalAlpha = 0.85;
      ctx.fillStyle = '#0D0D14';
      ctx.beginPath();
      ctx.ellipse(st.hole.x, rodBottom - 6, 26, 10, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    ctx.restore();
    return st;
  }
}
