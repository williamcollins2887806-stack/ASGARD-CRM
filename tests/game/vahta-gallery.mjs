/**
 * Галерея скринов Вахты для глазомера.
 * $env:BASE='http://127.0.0.1:3100'; node tests/game/vahta-gallery.mjs
 */
import { chromium } from 'playwright';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';

dotenv.config();

const BASE = process.env.BASE || 'http://127.0.0.1:3100';
const OUT = path.resolve('tests/reports/vahta-gallery');

async function mintFieldToken() {
  const pool = new pg.Pool({
    host: process.env.DB_HOST || 'localhost',
    database: process.env.DB_NAME || 'asgard_crm_test',
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
  });
  try {
    const pinHash = await bcrypt.hash('0000', 10);
    const eid = 900001;
    const exist = await pool.query(`SELECT id, user_id FROM employees WHERE id = 900001`);
    if (!exist.rows[0]) {
      const u = await pool.query(
        `INSERT INTO users (login, name, role, pin_hash, password_hash)
         VALUES ($1,'Вахта Тест','field',$2,$2) RETURNING id`,
        [`vahta_gal_${Date.now()}`, pinHash]
      );
      await pool.query(
        `INSERT INTO employees (id, fio, is_active, phone, user_id)
         VALUES (900001,'Вахта Тест',TRUE,'79000000001',$1)`,
        [u.rows[0].id]
      );
    } else if (exist.rows[0].user_id) {
      await pool.query(`UPDATE users SET pin_hash=$2 WHERE id=$1`, [exist.rows[0].user_id, pinHash]);
    } else {
      const u = await pool.query(
        `INSERT INTO users (login, name, role, pin_hash, password_hash)
         VALUES ($1,'Вахта Тест','field',$2,$2) RETURNING id`,
        [`vahta_gal_${Date.now()}`, pinHash]
      );
      await pool.query(`UPDATE employees SET user_id=$2 WHERE id=$1`, [eid, u.rows[0].id]);
    }
  } finally {
    await pool.end();
  }
  // Токен только через живой pin-login — иначе секрет/сессия клона расходятся
  const res = await fetch(`${BASE}/api/field/auth/pin-login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employee_id: 900001, pin: '0000' }),
  });
  const data = await res.json();
  if (!res.ok || !data.token) throw new Error(`pin-login failed: ${JSON.stringify(data).slice(0, 160)}`);
  return { token: data.token, employee: data.employee || { id: 900001, fio: 'Вахта Тест' } };
}

async function shot(page, name) {
  const p = path.join(OUT, name);
  await page.screenshot({ path: p, fullPage: false });
  console.log('shot', name);
}

async function dismiss(page) {
  await page.locator('text=коснитесь').click({ timeout: 1200 }).catch(() => {});
  for (let i = 0; i < 3; i++) {
    const btn = page.getByRole('button', { name: /Понятно|OK|Закрыть|Ясно/i });
    if (await btn.count()) {
      await btn.first().click({ timeout: 1200 }).catch(() => {});
      await page.waitForTimeout(200);
    }
  }
  await page.evaluate(() => {
    document.querySelectorAll('#modal-root, .cr-m-overlay, [class*="whats-new"], [class*="WhatsNew"]').forEach((el) => {
      el.style.display = 'none';
      el.style.pointerEvents = 'none';
    });
  }).catch(() => {});
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  for (const f of fs.readdirSync(OUT)) {
    if (f.endsWith('.png')) fs.unlinkSync(path.join(OUT, f));
  }

  const auth = await mintFieldToken();
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.addInitScript((payload) => {
    localStorage.setItem('field_auth_epoch', '6');
    localStorage.setItem('field_token', payload.token);
    localStorage.setItem('field_employee', JSON.stringify(payload.employee));
    localStorage.setItem('field_has_pin', '1');
  }, auth);

  await page.goto(`${BASE}/m/field/vahta`, { waitUntil: 'domcontentloaded', timeout: 25000 });
  await dismiss(page);
  await page.waitForSelector('.vahta-title, .vahta-btn', { timeout: 20000 });
  await page.waitForTimeout(700);
  await shot(page, '01-entry.png');

  // отдельный кадр HUD: переключить звук — должен отличаться от splash
  const sound = page.getByRole('button', { name: /Звук|Mute|🔊|🔇/i });
  if (await sound.count()) {
    await sound.first().click({ force: true });
    await page.waitForTimeout(350);
  } else {
    await page.locator('button').filter({ hasText: /Звук/i }).first().click({ force: true }).catch(() => {});
    await page.waitForTimeout(350);
  }
  await shot(page, '02-entry-hud.png');

  const play = page.getByRole('button', { name: /Войти в смену/i });
  await play.first().click({ force: true });
  await page.waitForSelector('.vahta-weld-zone', { timeout: 12000 });
  await page.waitForTimeout(800);
  await shot(page, '03-weld-root.png');

  // вертикальный стык: снизу вверх по центру
  const zone = page.locator('.vahta-weld-zone');
  const box = await zone.boundingBox();
  if (box) {
    const x = box.x + box.width * 0.5;
    await page.mouse.move(x, box.y + box.height * 0.85);
    await page.mouse.down();
    for (let i = 1; i <= 18; i++) {
      const p = i / 18;
      await page.mouse.move(x + Math.sin(i / 2) * 4, box.y + box.height * (0.85 - p * 0.7));
      await page.waitForTimeout(28);
    }
    await page.mouse.up();
  }
  await page.waitForTimeout(300);
  await shot(page, '04-weld-drawn.png');

  // продолжение вверх
  if (box) {
    const x = box.x + box.width * 0.5;
    await page.mouse.move(x, box.y + box.height * 0.45);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) {
      const p = i / 12;
      await page.mouse.move(x, box.y + box.height * (0.45 - p * 0.28));
      await page.waitForTimeout(25);
    }
    await page.mouse.up();
  }
  await shot(page, '05-weld-resume.png');

  // next pass
  const next = page.getByRole('button', { name: /Следующий проход/i });
  if (await next.count()) {
    await next.first().click({ force: true });
    await page.waitForTimeout(700);
    await shot(page, '06-weld-fill.png');
  }

  if (box) {
    const x = box.x + box.width * 0.5;
    await page.mouse.move(x, box.y + box.height * 0.85);
    await page.mouse.down();
    for (let i = 1; i <= 16; i++) {
      const p = i / 16;
      await page.mouse.move(x, box.y + box.height * (0.85 - p * 0.7));
      await page.waitForTimeout(25);
    }
    await page.mouse.up();
  }
  await shot(page, '07-weld-fill-drawn.png');

  if (await next.count()) {
    await next.first().click({ force: true });
    await page.waitForTimeout(700);
    await shot(page, '08-weld-cap.png');
  }

  const beat = page.getByRole('button', { name: /Чешуйка/i });
  if (await beat.count() && box) {
    const x = box.x + box.width * 0.5;
    await page.mouse.move(x, box.y + box.height * 0.85);
    await page.mouse.down();
    for (let i = 1; i <= 14; i++) {
      const p = i / 14;
      await page.mouse.move(x, box.y + box.height * (0.85 - p * 0.7));
      if (i % 2 === 0) await beat.first().click({ force: true }).catch(() => {});
      await page.waitForTimeout(30);
    }
    await page.mouse.up();
  }
  await shot(page, '09-weld-cap-drawn.png');

  // добить кап-проход: ≥8 samples обязательно
  if (box) {
    const x = box.x + box.width * 0.5;
    await page.mouse.move(x, box.y + box.height * 0.88);
    await page.mouse.down();
    for (let i = 1; i <= 24; i++) {
      const p = i / 24;
      await page.mouse.move(x + Math.sin(i) * 3, box.y + box.height * (0.88 - p * 0.72));
      await page.waitForTimeout(35);
    }
    await page.mouse.up();
    await page.waitForTimeout(200);
  }

  const finish = page.getByRole('button', { name: /Сдать шов/i });
  if (await finish.count()) {
    await finish.first().click({ force: true });
  }
  try {
    await page.waitForSelector('.vahta-celebration, .vahta-stars', { timeout: 8000 });
  } catch (_) {
    const forced = await page.evaluate(async () => {
      if (!window.__VAHTA_WELD__?.forceFinish) return { ok: false, reason: 'no-hook' };
      try {
        await window.__VAHTA_WELD__.forceFinish();
        return { ok: true, tracks: window.__VAHTA_WELD__.trackCount?.() };
      } catch (e) {
        return { ok: false, reason: String(e && e.message || e) };
      }
    }).catch((e) => ({ ok: false, reason: String(e) }));
    console.log('forceFinish', JSON.stringify(forced));
    await page.waitForSelector('.vahta-celebration, .vahta-stars', { timeout: 15000 }).catch(() => {});
  }
  // полный celebration: ждать кнопку «Дальше» (btnIn ~1.4с)
  await page.waitForSelector('.vahta-celebration button, button:has-text(\"Дальше\")', { timeout: 6000 }).catch(() => {});
  await page.waitForTimeout(400);
  // 10 = закрытый сундук
  await page.evaluate(() => {
    document.querySelector('.vahta-chest')?.classList.remove('open');
    const img = document.querySelector('.vahta-chest img');
    if (img) img.src = `/game/art/ui/chest.webp?closed=${Date.now()}`;
  }).catch(() => {});
  await page.waitForFunction(() => {
    const img = document.querySelector('.vahta-chest img');
    return !!(img && img.complete && img.naturalWidth > 40 && /chest\.webp/.test(img.src) && !/chest-open/.test(img.src));
  }, { timeout: 5000 }).catch(() => {});
  await shot(page, '10-result.png');
  // 11 = открытый сундук
  await page.evaluate(() => {
    document.querySelector('.vahta-chest')?.classList.add('open');
    const img = document.querySelector('.vahta-chest img');
    if (img) img.src = `/game/art/ui/chest-open.webp?open=${Date.now()}`;
  }).catch(() => {});
  await page.waitForFunction(() => {
    const img = document.querySelector('.vahta-chest img');
    return !!(img && img.complete && img.naturalWidth > 40 && /chest-open/.test(img.src));
  }, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(300);
  await shot(page, '11-result-later.png');

  const cont = page.getByRole('button', { name: /Дальше/i });
  if (await cont.count()) {
    await cont.first().click({ force: true });
    await page.waitForTimeout(900);
    // позывной после первого win
    if (await page.locator('.vahta-callsign, input.vahta-input').count()) {
      await shot(page, '12-callsign.png');
    } else {
      await shot(page, '12-after-result.png');
    }
  }

  // map via CTA if present
  const mapBtn = page.getByRole('button', { name: /На сварку|В поле/i });
  if (await page.locator('.vahta-map-wrap').count()) {
    await shot(page, '13-map.png');
    const marker = page.locator('.vahta-marker').first();
    if (await marker.count()) {
      await marker.click({ force: true });
      await page.waitForTimeout(500);
      await shot(page, '14-map-selected.png');
    }
  } else if (await mapBtn.count()) {
    await shot(page, '13-post-flow.png');
  }

  // art assets as pages
  const arts = [
    'characters/mimir-neutral.webp',
    'characters/mimir-proud.webp',
    'characters/mimir-stern.webp',
    'characters/mimir-worried.webp',
    'characters/volund-weld.webp',
    'entry/hero.webp',
    'jobs/weld-pipe.webp',
    'jobs/weld-bg.webp',
    'ui/ghost-hand.webp',
  ];
  let i = 15;
  for (const a of arts) {
    await page.goto(`${BASE}/game/art/${a}`, { waitUntil: 'commit', timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(200);
    await shot(page, `${String(i).padStart(2, '0')}-art-${a.replace(/\//g, '_')}.png`);
    i += 1;
  }

  await browser.close();
  console.log('gallery done', fs.readdirSync(OUT).filter((f) => f.endsWith('.png')).length);
}

main().catch((e) => { console.error(e); process.exit(1); });
