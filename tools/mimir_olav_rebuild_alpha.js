'use strict';
/**
 * ASGARD CRM — пересборка альфы кадров Олава.
 *
 * ПРОБЛЕМА (06.12.2026, замечание заказчика «Олав просвечивается»):
 *   Автокроп в game_cutout_art.js определяет фон по «зелёности» и заливает
 *   альфу от края изображения. На кадрах Олава он ошибся: руки и нижняя
 *   часть плаща оказались в зоне полупрозрачности (альфа 32–95). Замер
 *   показал 16.3% пикселей с такой альфой — сквозь тело видно фон, и на
 *   светлой теме фигура выглядит грязным пятном.
 *
 * ЧТО ДЕЛАЕМ:
 *   Берём ИСХОДНИК (.orig.webp, с хромакеем) и заново строим альфу по
 *   цвету, а не по связности:
 *     • пиксель зелёный (хромакей) → альфа 0, зелёный снимаем;
 *     • пиксель не зелёный → альфа 255, зелёный подрезаем только если он
 *       выше соседей (шлейф по контуру).
 *   Порог подобран по замеру: чистый фон #00FF00 даёт G>200 при R,B<80;
 *   в переходной полосе G выше соседей на 25–60. Всё, что ниже — это уже
 *   персонаж (кожа #F2C6A0, плащ #2E3A59, золото #C8A84B, крем #EFE3C8),
 *   у них зелёный НЕ доминирует.
 *
 *   Ключевое отличие от автокропа: НЕТ заливки от края. Полупрозрачных
 *   пикселей внутри фигуры быть не может — либо фон, либо тело.
 *
 * Запуск: node tools/mimir_olav_rebuild_alpha.js [--apply]
 */

const fs = require('fs');
const path = require('path');
const { getPage, closeBrowser } = require('./game_cutout_art');

const DIR = path.join(__dirname, '..', 'public', 'game', 'art', 'mimir-live');
const apply = process.argv.includes('--apply');

async function rebuild(page, abs) {
  const src = 'data:image/webp;base64,' + fs.readFileSync(abs).toString('base64');
  return page.evaluate(async (src) => {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('img')); img.src = src; });

    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);

    const id = ctx.getImageData(0, 0, c.width, c.height);
    const d = id.data;
    const total = c.width * c.height;
    let bg = 0;
    let fg = 0;
    let fringed = 0;

    for (let i = 0; i < d.length; i += 4) {
      const R = d[i], G = d[i + 1], B = d[i + 2];
      const A = d[i + 3];

      // ── 1. Фон: либо уже прозрачный, либо хромакей ───────────────────────
      // Автокроп оставил по краю пиксели с альфой 20–90 и зелёным шлейфом.
      // Это фон, а не тело: у тела альфа 255 и зелёный не доминирует.
      const exGreen = G - Math.max(R, B);
      const isBg = A < 40 || (exGreen > 90 && G > 140);

      if (isBg) {
        d[i] = 0; d[i + 1] = 0; d[i + 2] = 0; d[i + 3] = 0;
        bg++;
        continue;
      }

      // ── 2. Персонаж: ВСЕГДА 255 ────────────────────────────────────────
      // Раньше здесь оставалось 16% пикселей с альфой 32–95, и сквозь плащ
      // и руки просвечивал фон. Тело не бывает полупрозрачным.
      d[i + 3] = 255;
      fg++;

      // ── 3. Шлейф по контуру: подрезаем зелёный до соседей ──────────────
      if (exGreen > 18) {
        d[i + 1] = Math.round((R + B) / 2 + Math.min(exGreen, 24) * 0.25);
        fringed++;
      }
    }

    ctx.putImageData(id, 0, 0);
    return {
      out: c.toDataURL('image/webp', 0.94).split(',')[1],
      stats: {
        bgPct: +((bg / total) * 100).toFixed(1),
        fgPct: +((fg / total) * 100).toFixed(1),
        fringedPct: +((fringed / total) * 100).toFixed(2),
      },
    };
  }, src);
}

(async () => {
  const origs = fs.readdirSync(DIR).filter((f) => /^olav-.*\.orig\.webp$/.test(f)).sort();
  if (!origs.length) { console.error('нет исходников .orig.webp'); process.exit(1); }

  const page = await getPage();
  let n = 0;

  for (const o of origs) {
    const target = o.replace(/\.orig\.webp$/, '.webp');
    const abs = path.join(DIR, o);
    const { out, stats } = await rebuild(page, abs);
    const buf = Buffer.from(out, 'base64');
    console.log(
      `${target.padEnd(34)} фон=${String(stats.bgPct).padStart(5)}%  ` +
      `тело=${String(stats.fgPct).padStart(5)}%  шлейф=${String(stats.fringedPct).padStart(5)}%  ` +
      `${(buf.length / 1024).toFixed(0)} КБ`
    );
    if (apply) fs.writeFileSync(path.join(DIR, target), buf);
    n++;
  }

  await closeBrowser();
  console.log(`\nкадров пересобрано: ${n}`);
  if (!apply) console.log('сухой прогон. Добавьте --apply.');
})().catch(async (e) => { console.error(e.message); await closeBrowser(); process.exit(1); });
