/**
 * Playwright smoke «Вахта» на клоне :3100.
 * Пропуск, если сервер недоступен (exit 0 + SKIP).
 *
 *   $env:BASE='http://127.0.0.1:3100'; node tests/game/vahta-playwright.mjs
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
const OUT = path.resolve('tests/reports/vahta-screens');
const VIDEO = path.resolve('tests/reports/vahta-video');

async function mintFieldToken() {
  const pool = new pg.Pool({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: process.env.DB_NAME || 'asgard_crm_test',
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || process.env.PGPASSWORD || '123456789',
  });
  try {
    const pinHash = await bcrypt.hash('0000', 10);
    const eid = 900001;
    const exist = await pool.query(`SELECT id, user_id, fio FROM employees WHERE id = 900001`);
    async function ensureUser(uid) {
      if (uid) {
        await pool.query(`UPDATE users SET pin_hash = $2 WHERE id = $1`, [uid, pinHash]);
        return uid;
      }
      const u = await pool.query(
        `INSERT INTO users (login, name, role, pin_hash, password_hash)
         VALUES ($1, 'Вахта Тест', 'field', $2, $2) RETURNING id`,
        [`vahta_pw_${Date.now()}`, pinHash]
      );
      await pool.query(`UPDATE employees SET user_id = $2 WHERE id = $1`, [eid, u.rows[0].id]);
      return u.rows[0].id;
    }
    if (!exist.rows[0]) {
      const uid = await ensureUser(null);
      await pool.query(
        `INSERT INTO employees (id, fio, is_active, phone, user_id)
         VALUES (900001, 'Вахта Тест', TRUE, '79000000001', $1)
         ON CONFLICT (id) DO UPDATE SET user_id = COALESCE(employees.user_id, EXCLUDED.user_id), is_active = TRUE`,
        [uid]
      );
    } else {
      await ensureUser(exist.rows[0].user_id);
    }

    const secret = process.env.FIELD_JWT_SECRET || `${process.env.JWT_SECRET}_field`;
    if (!process.env.JWT_SECRET && !process.env.FIELD_JWT_SECRET) {
      throw new Error('JWT_SECRET missing — load .env');
    }
    const token = jwt.sign(
      { employee_id: eid, type: 'field' },
      secret,
      { expiresIn: '7d' }
    );
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    await pool.query(
      `INSERT INTO field_sessions (employee_id, token_hash, device_info, expires_at)
       VALUES ($1, $2, 'vahta-playwright', NOW() + INTERVAL '7 day')`,
      [eid, hash]
    );
    return {
      token,
      employee: { id: eid, fio: 'Вахта Тест' },
    };
  } finally {
    await pool.end();
  }
}

async function main() {
  let browser;
  try {
    const ping = await fetch(`${BASE}/m/`).catch(() => null);
    if (!ping || !ping.ok) {
      console.log('SKIP: server not up at', BASE);
      return;
    }
    const auth = await mintFieldToken();
    if (!auth) {
      console.log('SKIP: no employees in test DB');
      return;
    }

    fs.mkdirSync(OUT, { recursive: true });
    fs.mkdirSync(VIDEO, { recursive: true });
    for (const f of fs.readdirSync(OUT)) {
      if (f.endsWith('.png')) fs.unlinkSync(path.join(OUT, f));
    }
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      recordVideo: { dir: VIDEO, size: { width: 390, height: 844 } },
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const t = m.text();
      // 404 по отсутствующим SVG-fallback не считаем JS-ошибкой
      if (/Failed to load resource|404|favicon/i.test(t)) return;
      errors.push(t);
    });

    await page.addInitScript((payload) => {
      localStorage.setItem('field_auth_epoch', '6');
      localStorage.setItem('field_token', payload.token);
      localStorage.setItem('field_employee', JSON.stringify(payload.employee));
      localStorage.setItem('field_has_pin', '1');
    }, auth);

    const t0 = Date.now();
    await page.goto(`${BASE}/m/field/vahta`, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.locator('text=коснитесь').click({ timeout: 1500 }).catch(() => {});
    await page.getByRole('button', { name: /Понятно|OK|Закрыть/i }).click({ timeout: 2000 }).catch(() => {});
    await page.evaluate(() => {
      document.querySelectorAll('#modal-root, .cr-m-overlay, [class*="overlay"]').forEach((el) => {
        el.style.pointerEvents = 'none';
        el.style.display = 'none';
      });
    }).catch(() => {});
    await page.waitForSelector('.vahta-title, .vahta-btn', { timeout: 20000 });
    const firstPaintMs = Date.now() - t0;
    await page.screenshot({ path: path.join(OUT, '01-entry.png'), fullPage: false });

    const play = page.getByRole('button', { name: /Войти в смену|На сварку|В смену/i });
    await play.first().waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForTimeout(500); // ready=true в Entry
    if (await play.count()) {
      await play.first().click({ force: true });
      await page.waitForSelector('.vahta-weld-zone, .vahta-weld-canvas', { timeout: 12000 }).catch(() => {});
      await page.waitForTimeout(600);
      await page.screenshot({ path: path.join(OUT, '02-weld.png') });

      const zone = page.locator('.vahta-weld-zone');
      if (await zone.count()) {
        const box = await zone.boundingBox();
        if (box) {
          const y = box.y + box.height * 0.5;
          await page.mouse.move(box.x + box.width * 0.1, y);
          await page.mouse.down();
          for (let i = 1; i <= 14; i++) {
            await page.mouse.move(box.x + box.width * (0.1 + i * 0.06), y + Math.sin(i) * 3);
            await page.waitForTimeout(35);
          }
          await page.mouse.up();
          await page.waitForTimeout(250);
          await page.mouse.move(box.x + box.width * 0.55, y);
          await page.mouse.down();
          for (let i = 1; i <= 8; i++) {
            await page.mouse.move(box.x + box.width * (0.55 + i * 0.05), y);
            await page.waitForTimeout(30);
          }
          await page.mouse.up();
        }
      }
      await page.screenshot({ path: path.join(OUT, '03-weld-drawn.png') });
    } else {
      await page.screenshot({ path: path.join(OUT, '02-no-play.png') });
    }

    const fps = await page.evaluate(async () => {
      let frames = 0;
      const t0 = performance.now();
      await new Promise((resolve) => {
        const tick = (t) => {
          frames += 1;
          if (t - t0 < 1500) requestAnimationFrame(tick);
          else resolve();
        };
        requestAnimationFrame(tick);
      });
      return (frames * 1000) / 1500;
    });

    await page.screenshot({ path: path.join(OUT, '04-end.png') });
    await context.close();

    const shots = fs.readdirSync(OUT).filter((f) => f.endsWith('.png'));
    console.log('vahta-playwright:', {
      errors: errors.length,
      shots: shots.length,
      firstPaintMs,
      fps: Math.round(fps),
      video: fs.existsSync(VIDEO) ? fs.readdirSync(VIDEO).length : 0,
    });
    if (errors.length) {
      console.log(errors.slice(0, 8));
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
