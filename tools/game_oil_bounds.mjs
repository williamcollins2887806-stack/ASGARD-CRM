import { chromium } from 'playwright';

const b = await chromium.launch({ args: ['--no-sandbox'] });
const p = await b.newPage();
await p.setViewportSize({ width: 1400, height: 1200 });
await p.goto('http://127.0.0.1:8777/demo/rig-lab.html', { waitUntil: 'load' });

const out = await p.evaluate(async () => {
  const { drawRigVector } = await import('/js/render/rigVector.js');
  const { step, DEFAULT_GEOM } = await import('/js/core/kinematics.js');
  const res = {};
  for (let tier = 1; tier <= 6; tier += 1) {
    const S = 1200;
    const cv = document.createElement('canvas');
    cv.width = S; cv.height = S;
    const ctx = cv.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, S, S);
    // сдвигаем арт в центр
    ctx.translate(-40, -380);
    for (const th of [0, 1.3, 2.6, 3.9, 5.2]) {
      const st = step(th, null, DEFAULT_GEOM);
      drawRigVector(ctx, { tier, phi: st.phi, theta: th, active: false });
    }
    const d = ctx.getImageData(0, 0, S, S).data;
    let x0 = S, y0 = S, x1 = 0, y1 = 0;
    for (let y = 0; y < S; y += 1) {
      for (let x = 0; x < S; x += 1) {
        if (d[(y * S + x) * 4 + 3] > 8) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    res[tier] = { left: x0 + 40, right: x1 + 40, top: y0 + 380, bottom: y1 + 380 };
  }
  return res;
});

console.log(JSON.stringify(out, null, 1));
await b.close();
