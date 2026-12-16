'use strict';
/**
 * game_cutout_art.js — убрать сплошной фон у спрайтов Вахты → WebP с alpha.
 *
 *   node tools/game_cutout_art.js --dry
 *   node tools/game_cutout_art.js --apply
 *   node tools/game_cutout_art.js --apply --only characters/mimir-neutral,jobs/torch
 *
 * Экспорт: cutoutBuffer(buf) → { webp, report } для вызова из game_gen_art.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'public', 'game', 'art');
const REPORT = path.join(OUT, 'cutout_report.json');

const BG_SWATCHES = [
  { name: 'white', r: 255, g: 255, b: 255 },
  { name: 'cream', r: 239, g: 227, b: 200 },
  { name: 'magenta', r: 255, g: 0, b: 255 },
  { name: 'lime', r: 0, g: 255, b: 0 },
  { name: 'navy', r: 26, g: 26, b: 46 },
  { name: 'black', r: 0, g: 0, b: 0 },
  { name: 'checker_a', r: 204, g: 204, b: 204 },
  { name: 'checker_b', r: 153, g: 153, b: 153 },
];

let _browser = null;
let _page = null;

async function getPage() {
  if (_page) return _page;
  const { chromium } = require(path.join(ROOT, 'node_modules', 'playwright'));
  const opts = { args: ['--no-sandbox', '--disable-dev-shm-usage'] };
  try { _browser = await chromium.launch(opts); }
  catch (_) { _browser = await chromium.launch({ ...opts, channel: 'chrome' }); }
  _page = await (await _browser.newContext()).newPage();
  await _page.setContent('<html><body></body></html>');
  return _page;
}

async function closeBrowser() {
  try { if (_browser) await _browser.close(); } catch (_) {}
  _browser = null;
  _page = null;
}

/**
 * @param {Buffer} buf PNG/JPEG/WebP
 * @param {{ quality?: number, externalPage?: import('playwright').Page }} [opts]
 */
async function cutoutBuffer(buf, opts = {}) {
  const quality = opts.quality ?? 82;
  const page = opts.externalPage || await getPage();
  const ownBrowser = !opts.externalPage;
  const mime = buf[0] === 0x52 && buf[1] === 0x49 ? 'image/webp'
    : (buf[0] === 0xff && buf[1] === 0xd8) ? 'image/jpeg'
      : 'image/png';
  const src = `data:${mime};base64,` + buf.toString('base64');

  try {
    const result = await page.evaluate(async ({ src, quality, swatches }) => {
      const img = new Image();
      await new Promise((res, rej) => {
        img.onload = res;
        img.onerror = () => rej(new Error('img load'));
        img.src = src;
      });
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      const imageData = ctx.getImageData(0, 0, w, h);
      const d = imageData.data;
      const N = w * h;

      function dist(i, sw) {
        const o = i * 4;
        const dr = d[o] - sw.r;
        const dg = d[o + 1] - sw.g;
        const db = d[o + 2] - sw.b;
        return Math.sqrt(dr * dr + dg * dg + db * db);
      }

      // Sample 4 corners + edge midpoints → pick dominant bg swatch / color
      const samples = [
        0,
        w - 1,
        (h - 1) * w,
        (h - 1) * w + (w - 1),
        Math.floor(w / 2),
        (Math.floor(h / 2)) * w,
        (Math.floor(h / 2)) * w + (w - 1),
        (h - 1) * w + Math.floor(w / 2),
      ];
      let bestSw = swatches[0];
      let bestScore = Infinity;
      for (const sw of swatches) {
        let s = 0;
        for (const i of samples) s += dist(i, sw);
        if (s < bestScore) { bestScore = s; bestSw = sw; }
      }
      // Also try mean of corner colors as custom bg
      let mr = 0; let mg = 0; let mb = 0;
      for (const i of samples.slice(0, 4)) {
        mr += d[i * 4]; mg += d[i * 4 + 1]; mb += d[i * 4 + 2];
      }
      const mean = { name: 'corners', r: mr / 4, g: mg / 4, b: mb / 4 };
      let meanScore = 0;
      for (const i of samples) meanScore += dist(i, mean);
      const bg = meanScore < bestScore * 0.85 ? mean : bestSw;

      // Checkerboard detect: low-chroma mid-gray tiles near corners
      let checkerHits = 0;
      for (let y = 0; y < Math.min(80, h); y += 4) {
        for (let x = 0; x < Math.min(80, w); x += 4) {
          const i = y * w + x;
          const o = i * 4;
          const gray = (d[o] + d[o + 1] + d[o + 2]) / 3;
          const chroma = Math.max(d[o], d[o + 1], d[o + 2]) - Math.min(d[o], d[o + 1], d[o + 2]);
          if (chroma < 22 && gray > 120 && gray < 235) checkerHits++;
        }
      }
      const likelyChecker = checkerHits > 40;

      const TOL = likelyChecker ? 55 : (bg.name === 'navy' ? 38 : 42);
      const mask = new Uint8Array(N); // 1 = background candidate
      let opaqueBgBefore = 0;
      for (let i = 0; i < N; i++) {
        const o = i * 4;
        if (d[o + 3] < 16) { mask[i] = 1; continue; }
        let isBg = dist(i, bg) <= TOL;
        const gray = (d[o] + d[o + 1] + d[o + 2]) / 3;
        const chroma = Math.max(d[o], d[o + 1], d[o + 2]) - Math.min(d[o], d[o + 1], d[o + 2]);
        // classic transparency checker: two near-neutral grays ~#CCC/#999
        if (chroma < 24 && ((gray > 185 && gray < 220) || (gray > 140 && gray < 175))) isBg = true;
        if (likelyChecker && chroma < 28 && gray > 125 && gray < 235) isBg = true;
        // near-white / cream leftovers
        if (chroma < 30 && gray > 232) isBg = true;
        // lime / magenta chroma hard match
        if (d[o + 1] > 200 && d[o] < 80 && d[o + 2] < 80) isBg = true;
        if (d[o] > 200 && d[o + 2] > 200 && d[o + 1] < 80) isBg = true;
        // near-black sheet cells (sparks atlas)
        if (gray < 28 && chroma < 18) isBg = true;
        if (isBg) { mask[i] = 1; opaqueBgBefore++; }
      }

      // Flood-fill from edges only — keep interior holes of subject
      const visited = new Uint8Array(N);
      const stack = [];
      function pushEdge(i) {
        if (mask[i] && !visited[i]) { visited[i] = 1; stack.push(i); }
      }
      for (let x = 0; x < w; x++) { pushEdge(x); pushEdge((h - 1) * w + x); }
      for (let y = 0; y < h; y++) { pushEdge(y * w); pushEdge(y * w + (w - 1)); }
      while (stack.length) {
        const i = stack.pop();
        const x = i % w;
        const y = (i - x) / w;
        if (x > 0) { const j = i - 1; if (mask[j] && !visited[j]) { visited[j] = 1; stack.push(j); } }
        if (x < w - 1) { const j = i + 1; if (mask[j] && !visited[j]) { visited[j] = 1; stack.push(j); } }
        if (y > 0) { const j = i - w; if (mask[j] && !visited[j]) { visited[j] = 1; stack.push(j); } }
        if (y < h - 1) { const j = i + w; if (mask[j] && !visited[j]) { visited[j] = 1; stack.push(j); } }
      }

      // Soft edge: alpha by distance to bg
      for (let i = 0; i < N; i++) {
        const o = i * 4;
        if (visited[i]) {
          const dd = dist(i, bg);
          if (dd < TOL * 0.55) d[o + 3] = 0;
          else if (dd < TOL) d[o + 3] = Math.round(255 * ((dd - TOL * 0.55) / (TOL * 0.45)));
          else d[o + 3] = Math.min(d[o + 3], 40);
        } else if (mask[i] && !visited[i]) {
          // interior bg-colored pixels that aren't edge-connected — keep (eyes, etc.)
        }
      }

      // Corner opaque bg ratio after
      const corners = [0, w - 1, (h - 1) * w, (h - 1) * w + (w - 1)];
      let cornerOpaque = 0;
      const pad = Math.max(4, Math.floor(Math.min(w, h) * 0.04));
      let cornerSamples = 0;
      let cornerBgLeft = 0;
      for (const cy of [0, h - pad]) {
        for (const cx of [0, w - pad]) {
          for (let yy = cy; yy < cy + pad && yy < h; yy++) {
            for (let xx = cx; xx < cx + pad && xx < w; xx++) {
              cornerSamples++;
              const o = (yy * w + xx) * 4;
              if (d[o + 3] > 32) {
                cornerOpaque++;
                if (dist(yy * w + xx, bg) <= TOL) cornerBgLeft++;
              }
            }
          }
        }
      }
      const bg_opaque_ratio = cornerSamples ? cornerBgLeft / cornerSamples : 0;

      ctx.putImageData(imageData, 0, 0);
      const blob = await new Promise((res) => c.toBlob(res, 'image/webp', quality / 100));
      if (!blob) throw new Error('toBlob null');
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      return {
        b64: btoa(bin),
        report: {
          w, h,
          bg: bg.name || 'custom',
          bg_rgb: [Math.round(bg.r), Math.round(bg.g), Math.round(bg.b)],
          likelyChecker,
          opaqueBgBefore,
          opaqueBgBeforeRatio: opaqueBgBefore / N,
          bg_opaque_ratio,
          gate_ok: bg_opaque_ratio < 0.02,
          corners_checked: corners.length,
        },
      };
    }, { src, quality, swatches: BG_SWATCHES });

    return {
      webp: Buffer.from(result.b64, 'base64'),
      report: result.report,
    };
  } finally {
    if (ownBrowser) { /* leave browser open for batch; caller closes */ }
  }
}

function listArtKeys(only) {
  const keys = [];
  function walk(dir, prefix) {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const st = fs.statSync(abs);
      if (st.isDirectory()) {
        if (name === 'quarantine') continue;
        walk(abs, prefix ? `${prefix}/${name}` : name);
      } else if (/\.(webp|png)$/i.test(name)) {
        const key = (prefix ? `${prefix}/` : '') + name.replace(/\.(webp|png)$/i, '');
        if (!only || only.includes(key)) keys.push({ key, abs });
      }
    }
  }
  walk(OUT, '');
  return keys;
}

function parseArgs(argv) {
  const onlyIdx = argv.indexOf('--only');
  const only = onlyIdx >= 0
    ? String(argv[onlyIdx + 1] || '').split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  return { apply: argv.includes('--apply'), only };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const files = listArtKeys(args.only);
  console.log(`cutout candidates=${files.length} apply=${args.apply}`);
  if (!args.apply) {
    console.log('Dry-run. Pass --apply to write.');
    return;
  }

  const reports = [];
  let fail = 0;
  for (const f of files) {
    // Skip full-bleed backgrounds (keep opaque)
    if (/^(entry\/sky|entry\/far|entry\/sea|map\/base|jobs\/weld-bg)$/.test(f.key)) {
      console.log('skip bg layer', f.key);
      continue;
    }
    const buf = fs.readFileSync(f.abs);
    try {
      const { webp, report } = await cutoutBuffer(buf);
      const outPath = f.abs.replace(/\.png$/i, '.webp');
      fs.writeFileSync(outPath, webp);
      if (f.abs !== outPath && /\.png$/i.test(f.abs)) {
        try { fs.unlinkSync(f.abs); } catch (_) {}
      }
      reports.push({ key: f.key, ...report });
      console.log(
        report.gate_ok ? 'OK' : 'WARN',
        f.key,
        `bg=${report.bg}`,
        `corner_bg=${(report.bg_opaque_ratio * 100).toFixed(1)}%`
      );
      if (!report.gate_ok) fail++;
    } catch (e) {
      console.log('FAIL', f.key, e.message);
      reports.push({ key: f.key, error: e.message });
      fail++;
    }
  }
  fs.writeFileSync(REPORT, JSON.stringify({ at: new Date().toISOString(), fail, reports }, null, 2));
  await closeBrowser();
  console.log(`cutout done fail=${fail} report=${REPORT}`);
  if (fail > 0) process.exitCode = 2;
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(e);
    await closeBrowser();
    process.exit(1);
  });
}

module.exports = { cutoutBuffer, closeBrowser, getPage };
