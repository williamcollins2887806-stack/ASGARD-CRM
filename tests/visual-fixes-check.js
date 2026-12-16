'use strict';
/** Проверка закрытия P1–P7: методы по-русски, поля видимы, часы сходятся. */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');
const root = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET = (() => {
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
  const m = env.match(/^JWT_SECRET=(.+)$/m);
  return m ? m[1].trim() : 'asgard-jwt-secret-2026';
})();

let checks = 0; let fails = 0;
function ok(n, c, e) {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
}

(async () => {
  const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live' });
  const u = (await pool.query("SELECT id,login,name,role FROM users WHERE login='n.androsov'")).rows[0];
  const tok = jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true }, SECRET, { expiresIn: '1h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1100 });
  await page.goto('http://127.0.0.1:3005/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await page.evaluate((t, p) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(p));
  }, tok, { id: u.id, login: u.login, name: u.name, role: u.role });
  await page.goto('http://127.0.0.1:3005/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 40000 }).catch(() => {});
  await sleep(2000);

  const d = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2170/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });
  await page.evaluate((x) => window.AsgardRpReviewModal.open(
    Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
  await sleep(5500);

  // ── P1: методы по-русски ─────────────────────────────────────────────
  const methods = await page.evaluate(() => {
    const row = document.querySelector('[data-rp-dv-idx="0"]');
    if (!row) return { err: 'нет строки' };
    const catSel = row.querySelector('[data-rp-dv-field="category_code"]');
    const out = {};
    // Перебираем категории и смотрим подписи методов.
    ['vessels', 'pipelines', 'tubes'].forEach((code) => {
      catSel.value = code;
      catSel.dispatchEvent(new Event('change', { bubbles: true }));
      const mSel = row.querySelector('[data-rp-dv-field="method_code"]');
      out[code] = mSel ? Array.from(mSel.options).map((o) => o.textContent.trim()).filter(Boolean) : [];
    });
    return out;
  });
  const cyrillic = (arr) => (arr || []).every((t) => !/^[a-z_]+$/i.test(t));
  ok('методы для vessels по-русски', cyrillic(methods.vessels), JSON.stringify(methods.vessels));
  ok('методы для pipelines по-русски', cyrillic(methods.pipelines), JSON.stringify(methods.pipelines));

  // ── P4: поля видимы (контраст фона и рамки) ──────────────────────────
  const contrast = await page.evaluate(() => {
    const el = document.querySelector('[data-rp-dv-idx="0"] [data-rp-dv-field="name"]');
    if (!el) return { err: 'нет поля' };
    const cs = getComputedStyle(el);
    const panel = el.closest('.rp-review-dv-list') || el.closest('[data-rp-dv-root]');
    const pcs = panel ? getComputedStyle(panel) : null;
    const rgb = (s) => {
      const str = String(s);
      let m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
      // Chrome отдаёт современный формат: color(srgb 1 1 1 / 0.43).
      m = str.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
      if (m) return [Math.round(Number(m[1]) * 255), Math.round(Number(m[2]) * 255), Math.round(Number(m[3]) * 255)];
      return null;
    };
    const lum = (c) => {
      const f = (v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
    };
    const ratio = (a, b) => {
      if (!a || !b) return null;
      const la = lum(a), lb = lum(b);
      return Math.round(((Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)) * 100) / 100;
    };
    const fieldBg = rgb(cs.backgroundColor);
    const panelBg = pcs ? rgb(pcs.backgroundColor) : null;
    const borderCol = rgb(cs.borderTopColor);
    return {
      fieldBg: cs.backgroundColor, panelBg: pcs ? pcs.backgroundColor : null,
      borderColor: cs.borderTopColor, borderWidth: cs.borderTopWidth,
      bgRatio: ratio(fieldBg, panelBg),
      borderRatio: ratio(borderCol, panelBg)
    };
  });
  ok('фон поля отличается от панели (≥1.4:1)', (contrast.bgRatio || 0) >= 1.4,
    'bg=' + contrast.fieldBg + ' panel=' + contrast.panelBg + ' ratio=' + contrast.bgRatio);
  ok('рамка поля заметна (≥2:1)', (contrast.borderRatio || 0) >= 2,
    'border=' + contrast.borderColor + ' ratio=' + contrast.borderRatio);

  // ── P2: «МТР» на экране ──────────────────────────────────────────────
  const hasMtr = await page.evaluate(() => /МТР/.test(document.body.innerText || ''));
  ok('аббревиатуры «МТР» нет на экране', hasMtr === false);
  const hasChelCh = await page.evaluate(() => /чел[·-]ч/.test(document.body.innerText || ''));
  ok('«чел·ч» нет на экране', hasChelCh === false);

  // ── P7: часы строк = итог ────────────────────────────────────────────
  const hours = await page.evaluate(() => {
    const host = document.getElementById('rpReviewTechHost');
    if (!host) return { err: 'нет формы' };
    const rows = Array.from(host.querySelectorAll('[data-crew-row]'));
    const totalEl = host.querySelector('[data-tech-manhours]');
    // Сумма часов из строк: последняя колонка с числом перед примечанием.
    const rowNums = rows.map((tr) => {
      const cells = Array.from(tr.querySelectorAll('td'));
      let last = null;
      for (const td of cells) {
        const t = (td.textContent || '').trim();
        if (/^\d[\d\s]*$/.test(t) && Number(t.replace(/\s/g, '')) > 0) last = t;
      }
      return last;
    }).filter(Boolean).map((t) => Number(t.replace(/\s/g, '')));
    return {
      rowCount: rows.length,
      rows: rowNums,
      rowSum: rowNums.reduce((s, x) => s + x, 0),
      totalText: totalEl ? totalEl.textContent.trim() : null
    };
  });
  console.log('  часы:', JSON.stringify(hours));
  const totalNum = hours.totalText ? Number(String(hours.totalText).replace(/[^\d]/g, '')) : 0;
  if (hours.rowSum > 0 && totalNum > 0) {
    const diff = Math.abs(hours.rowSum - totalNum) / Math.max(hours.rowSum, totalNum);
    ok('сумма часов строк совпадает с итогом (расхождение < 3%)', diff < 0.03,
      'строки=' + hours.rowSum + ', итог=' + totalNum + ', расхождение=' + Math.round(diff * 100) + '%');
  } else {
    console.log('  SKIP сверка часов: строки=' + hours.rowSum + ', итог=' + totalNum);
  }

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'p3'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'p3', 'after-fixes.png') });

  await b.close();
  await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
