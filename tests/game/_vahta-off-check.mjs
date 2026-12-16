import { chromium } from 'playwright';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';
dotenv.config();

const BASE = process.env.BASE || 'http://127.0.0.1:3100';

const pool = new pg.Pool({
  host: 'localhost', database: 'asgard_crm_test', user: 'asgard', password: '123456789',
});
const pinHash = await bcrypt.hash('0000', 10);
const ex = await pool.query('SELECT user_id FROM employees WHERE id=900001');
if (ex.rows[0]?.user_id) {
  await pool.query('UPDATE users SET pin_hash=$1 WHERE id=$2', [pinHash, ex.rows[0].user_id]);
}
await pool.end();

const login = await (await fetch(`${BASE}/api/field/auth/pin-login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ employee_id: 900001, pin: '0000' }),
})).json();
if (!login.token) throw new Error('login failed');

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const page = await ctx.newPage();
await page.addInitScript((p) => {
  localStorage.setItem('field_auth_epoch', '6');
  localStorage.setItem('field_token', p.token);
  localStorage.setItem('field_employee', JSON.stringify(p.employee));
  localStorage.setItem('field_has_pin', '1');
}, login);

// 1. прямой заход на /m/field/vahta — должен увести на /field
await page.goto(`${BASE}/m/field/vahta`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3000);
console.log('URL after visiting /m/field/vahta:', page.url());
const hasVahtaRoot = await page.locator('.vahta-root').count();
console.log('vahta-root elements on page:', hasVahtaRoot);

// 2. главная поля: плитки «Вахта» быть не должно
await page.goto(`${BASE}/m/field`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
const bodyText = await page.locator('body').innerText();
console.log('has Вахта on /m/field:', /Вахта/.test(bodyText));

await browser.close();
console.log('DONE');
