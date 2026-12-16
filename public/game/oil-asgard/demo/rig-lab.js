/**
 * Локальный стенд качалки: 6 ступеней в работе.
 * Открывать в браузере для приёмки кадров.
 */
import { drawRigVector, RIG_ART_BOUNDS, RIG_ART_SIZE } from '../js/render/rigVector.js';
import { step, DEFAULT_GEOM } from '../js/core/kinematics.js';

const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');
let dpr = Math.min(2, window.devicePixelRatio || 1);

function resize() {
  dpr = Math.min(2, window.devicePixelRatio || 1);
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener('resize', resize);
resize();

let theta = 0;
let last = performance.now();

/**
 * Один кадр рендера — вызывается и из цикла, и снаружи (для приёмки по кадрам).
 * @param {number} thetaNow фаза кривошипа
 */
export function renderOnce(thetaNow) {
  theta = thetaNow;
  const W = canvas.clientWidth;
  const H = canvas.clientHeight;

  const sky = ctx.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, '#07203c');
  sky.addColorStop(0.5, '#13507a');
  sky.addColorStop(1, '#3d93ab');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H);

  const cols = W > 760 ? 3 : 2;
  const rows = Math.ceil(6 / cols);
  const cw = W / cols;
  const ch = H / rows;
  const scale = Math.min((cw * 0.94) / RIG_ART_SIZE.w, (ch * 0.80) / RIG_ART_SIZE.h);

  for (let i = 0; i < 6; i += 1) {
    const cx = (i % cols) * cw;
    const cy = Math.floor(i / cols) * ch;
    const st = step(thetaNow + i * 0.6, null, DEFAULT_GEOM);

    ctx.save();
    ctx.beginPath();
    ctx.rect(cx, cy, cw, ch);
    ctx.clip();

    ctx.translate(
      cx + cw / 2 - RIG_ART_BOUNDS.pivot.x * scale,
      cy + ch * 0.93 - RIG_ART_BOUNDS.ground * scale,
    );
    ctx.scale(scale, scale);

    // земля под качалкой
    ctx.fillStyle = '#2b4a3a';
    ctx.fillRect(-600, RIG_ART_BOUNDS.ground + 40, 2200, 900);
    ctx.fillStyle = '#3c7350';
    ctx.beginPath();
    ctx.ellipse(470, RIG_ART_BOUNDS.ground + 40, 430, 52, 0, 0, Math.PI * 2);
    ctx.fill();

    drawRigVector(ctx, { tier: i + 1, phi: st.phi, theta: thetaNow + i * 0.6, active: false });
    ctx.restore();

    ctx.fillStyle = '#FFD873';
    ctx.font = '900 15px Nunito, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(`Ступень ${i + 1}`, cx + 10, cy + 24);
    ctx.strokeStyle = 'rgba(200,168,75,0.35)';
    ctx.lineWidth = 1;
    ctx.strokeRect(cx + 1, cy + 1, cw - 2, ch - 2);
  }
}

window.__renderOnce = renderOnce;
window.__rigLab = true;

function frame(now) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  theta += (10 / 60) * Math.PI * 2 * dt;
  renderOnce(theta);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
renderOnce(0.35);
