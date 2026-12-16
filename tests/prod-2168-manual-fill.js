'use strict';
/**
 * РџР РћР” #2168 вЂ” СЂСѓС‡РЅРѕРµ Р·Р°РїРѕР»РЅРµРЅРёРµ РєР°СЂС‚РѕС‡РєРё РѕС‚ Р»РёС†Р° Р Рџ РђРЅРґСЂРѕСЃРѕРІР°.
 *
 * Р’СЃС‘ РґРµР»Р°РµС‚СЃСЏ РљР›РРљРђРњР Рё Р’Р’РћР”РћРњ РІ Р±СЂР°СѓР·РµСЂРµ, РєР°Рє Р¶РёРІРѕР№ Р Рџ:
 *  1. СѓРґР°Р»РёС‚СЊ С‚РµСЃС‚РѕРІСѓСЋ СЃС‚СЂРѕРєСѓ РїРѕР»СЊР·РѕРІР°С‚РµР»СЏ (РєСЂРµСЃС‚РёРє);
 *  2. В«+ Р”РѕР±Р°РІРёС‚СЊ СЃС‚СЂРѕРєСѓВ» Г— 5, Р·Р°РїРѕР»РЅРёС‚СЊ РІРёРґ СЂР°Р±РѕС‚ / СЃРїРѕСЃРѕР± / РѕР±СЉС‘Рј / РµРґРёРЅРёС†Сѓ;
 *  3. РґРѕР¶РґР°С‚СЊСЃСЏ С‡Р°СЃРѕРІ РёР· СЃРїСЂР°РІРѕС‡РЅРёРєР° РЅРѕСЂРј;
 *  4. Р±СЂРёРіР°РґР° (СЂРѕР»Рё), СЃСЂРѕРєРё, Р·Р°РµР·РґС‹;
 *  5. РњРўР  вЂ” В«+ РїРѕР·РёС†РёСЏВ»;
 *  6. РїРµСЂРµР·Р°РіСЂСѓР·РёС‚СЊ СЃС‚СЂР°РЅРёС†Сѓ Рё РїСЂРѕРІРµСЂРёС‚СЊ, С‡С‚Рѕ РІСЃС‘ СЃРѕС…СЂР°РЅРёР»РѕСЃСЊ.
 *
 * РќРёРєР°РєРѕРіРѕ РњРёРјРёСЂР°: РЅРё РєРЅРѕРїРєРё В«Р Р°Р·РѕР±СЂР°С‚СЊ СЃ РњРёРјРёСЂРѕРјВ», РЅРё API Р°РЅР°Р»РёР·Р°.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const puppeteer = require('puppeteer');

const BASE = 'https://asgard-crm.ru';
const SECRET = 'asgard-jwt-secret-2026';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'screenshots', 'e2e-2168');

// Р’РµРґРѕРјРѕСЃС‚СЊ РёР· РўР— в„–РЎР¤760, СЂР°Р·РґРµР» 4 (СЃС‚СЂ. 5).
const DV = [
  { name: 'Р”РµРјРѕРЅС‚Р°Р¶ РјРµС‚Р°Р»Р»РёС‡РµСЃРєРёС… РєРѕРЅСЃС‚СЂСѓРєС†РёР№ Р»РµСЃС‚РЅРёС†, РїР»РѕС‰Р°РґРѕРє РѕРіСЂР°Р¶РґРµРЅРёР№',
    cat: 'mount', meth: 'dismount', volume: 103, unit: 'С‚' },
  { name: 'РџРѕРіСЂСѓР·РєР° РґРµРјРѕРЅС‚РёСЂРѕРІР°РЅРЅС‹С… РјРµС‚Р°Р»Р»РѕРєРѕРЅСЃС‚СЂСѓРєС†РёР№ СЃ РїРµСЂРµРІРѕР·РєРѕР№ РЅР° СЃРєР»Р°Рґ Р—Р°РєР°Р·С‡РёРєР° (РґРѕ 2 РєРј)',
    cat: 'mount', meth: 'dismount', volume: 103, unit: 'С‚' },
  { name: 'РћС‚РєР°С‡РєР° РІРѕРґРѕРјР°СЃР»СЏРЅРѕР№ СЌРјСѓР»СЊСЃРёРё РёР· С€Р°С…С‚С‹ РЅР°СЃРѕСЃР°РјРё РІ РіРµСЂРјРµС‚РёС‡РЅС‹Рµ С‘РјРєРѕСЃС‚Рё',
    cat: 'vessels', meth: 'clean', volume: 39, unit: 'Рј3' },
  { name: 'РћС‚РєР°С‡РєР° РЅРµС„С‚РµС€Р»Р°РјР° СЃРѕ СЃРєР»Р°РґРёСЂРѕРІР°РЅРёРµРј РІ РєРѕРЅС‚РµР№РЅРµСЂС‹',
    cat: 'vessels', meth: 'clean', volume: 620, unit: 'Рј3' },
  { name: 'РџРµСЂРµРІРѕР·РєР° РЅР° РїРѕР»РёРіРѕРЅ СЃ СѓС‚РёР»РёР·Р°С†РёРµР№ РІРѕРґРѕРјР°СЃР»СЏРЅРѕР№ СЌРјСѓР»СЊСЃРёРё Рё РЅРµС„С‚РµС€Р»Р°РјР°',
    cat: 'vessels', meth: 'clean', volume: 659, unit: 'Рј3' }
];

let checks = 0; let fails = 0;
function ok(n, c, e) {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' вЂ” ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' вЂ” ' + e : '')); }
}

async function openCard(page) {
  await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('.pm-duty-row'));
    const row = rows.find((r) => /2168/.test(r.textContent || ''));
    const btn = row && Array.from(row.querySelectorAll('button')).find((x) => /РћС‚С‡С‘С‚/i.test(x.textContent || ''));
    if (btn) btn.click();
  });
  await sleep(7000);
  return page.evaluate(() => !!document.querySelector('.rp-review-modal'));
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const tok = jwt.sign({ id: 3474, login: 'n.androsov', name: 'РђРЅРґСЂРѕСЃРѕРІ РќРёРєРёС‚Р° РђРЅРґСЂРµРµРІРёС‡', role: 'PM', pinVerified: true },
    SECRET, { expiresIn: '4h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'asgard-manual-' + Date.now()),
    args: ['--no-sandbox', '--ignore-certificate-errors']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1400 });
  const errs = [];
  const api = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('response', (r) => {
    const u = r.url();
    if (/\/api\//.test(u) && r.status() >= 400) api.push(r.status() + ' ' + u.split('/api/')[1].slice(0, 70));
    if (/norm-preview|crew-suggest/.test(u) && r.status() === 200) api.push('200 ' + u.split('/api/')[1].slice(0, 60));
  });

  await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.evaluate((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({ id: 3474, login: 'n.androsov', name: 'РђРЅРґСЂРѕСЃРѕРІ РќРёРєРёС‚Р° РђРЅРґСЂРµРµРІРёС‡', role: 'PM' }));
  }, tok);
  await page.goto(BASE + '/#/pm-duty', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(9000);

  ok('РєР°СЂС‚РѕС‡РєР° #2168 РѕС‚РєСЂС‹Р»Р°СЃСЊ', await openCard(page));
  await page.screenshot({ path: path.join(OUT, 'm01-open.png'), fullPage: true });

  // в”Ђв”Ђ 1. РЈРґР°Р»СЏРµРј С‚РµСЃС‚РѕРІСѓСЋ СЃС‚СЂРѕРєСѓ РїРѕР»СЊР·РѕРІР°С‚РµР»СЏ (РєСЂРµСЃС‚РёРє) в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  const before = await page.evaluate(() => document.querySelectorAll('.rp-dv-row').length);
  console.log('СЃС‚СЂРѕРє РІ РєР°СЂС‚РѕС‡РєРµ РґРѕ С‡РёСЃС‚РєРё:', before);
  for (let i = 0; i < 10; i += 1) {
    const removed = await page.evaluate(() => {
      const row = document.querySelector('.rp-dv-row');
      if (!row) return false;
      const del = row.querySelector('[data-rp-dv-act="del"], .rp-dv-del, button[title*="РЈРґР°Р»"]');
      if (del) { del.click(); return 'btn'; }
      return false;
    });
    if (!removed) break;
    await sleep(1800);
  }
  const afterClean = await page.evaluate(() => document.querySelectorAll('.rp-dv-row').length);
  ok('РєР°СЂС‚РѕС‡РєР° РѕС‡РёС‰РµРЅР° РѕС‚ С‚РµСЃС‚РѕРІРѕР№ РїРѕР·РёС†РёРё', afterClean === 0, 'СЃС‚СЂРѕРє: ' + afterClean);

  // в”Ђв”Ђ 2. Р”РѕР±Р°РІР»СЏРµРј 5 РїРѕР·РёС†РёР№ Рё Р·Р°РїРѕР»РЅСЏРµРј РїРѕР»СЏ в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  for (let i = 0; i < DV.length; i += 1) {
    const p = DV[i];
    await page.evaluate(() => {
      const add = document.querySelector('[data-rp-dv-act="add"]');
      if (add) add.click();
    });
    await sleep(1600);

    // РРјСЏ + РѕР±СЉС‘Рј + РµРґРёРЅРёС†Р°.
    await page.evaluate((idx, data) => {
      const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
      if (!row) return;
      const set = (f, v, ev) => {
        const el = row.querySelector('[data-rp-dv-field="' + f + '"]');
        if (!el) return;
        el.value = v;
        el.dispatchEvent(new Event(ev || 'change', { bubbles: true }));
      };
      set('name', data.name);
      set('volume', String(data.volume));
      set('unit', data.unit);
    }, i, p);
    await sleep(1400);

    // Р’РёРґ СЂР°Р±РѕС‚ вЂ” РІС‹Р±РѕСЂ РёР· СЃРїСЂР°РІРѕС‡РЅРёРєР° (РєР°Рє С‡РµР»РѕРІРµРє РІ СЃРµР»РµРєС‚Рµ).
    await page.evaluate((idx, cat) => {
      const s = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"] [data-rp-dv-field="category_code"]');
      if (s) { s.value = cat; s.dispatchEvent(new Event('change', { bubbles: true })); }
    }, i, p.cat);
    await sleep(2500);

    // РЎРїРѕСЃРѕР±.
    await page.evaluate((idx, meth) => {
      const s = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"] [data-rp-dv-field="method_code"]');
      if (s) { s.value = meth; s.dispatchEvent(new Event('change', { bubbles: true })); }
    }, i, p.meth);
    await sleep(4000);

    const row = await page.evaluate((idx) => {
      const r = document.querySelector('.rp-dv-row[data-rp-dv-idx="' + idx + '"]');
      if (!r) return null;
      return {
        mh: (r.querySelector('[data-rp-dv-field="mh"]') || {}).value || '',
        hint: (r.querySelector('[data-rp-dv-norm-hint]') || {}).textContent || ''
      };
    }, i);
    console.log('  РїРѕР·РёС†РёСЏ ' + (i + 1) + ': С‡Р°СЃРѕРІ=' + (row && row.mh ? row.mh : 'вЂ”') +
      ' | ' + (row && row.hint ? row.hint.slice(0, 60) : 'РЅРµС‚ РїРѕРґСЃРєР°Р·РєРё'));
  }

  await sleep(3000);
  const filled = await page.evaluate(() => ({
    rows: document.querySelectorAll('.rp-dv-row').length,
    mhTotal: Array.from(document.querySelectorAll('[data-rp-dv-field="mh"]'))
      .reduce((s, el) => s + (Number(el.value) || 0), 0)
  }));
  ok('РІРЅРµСЃРµРЅРѕ 5 РїРѕР·РёС†РёР№', filled.rows === 5, 'СЃС‚СЂРѕРє: ' + filled.rows);
  ok('С‡Р°СЃС‹ РїРѕ РЅРѕСЂРјР°Рј РїРѕРґСЃС‚Р°РІРёР»РёСЃСЊ', filled.mhTotal > 0, 'СЃСѓРјРјР° С‡РµР»В·С‡: ' + filled.mhTotal);

  await page.screenshot({ path: path.join(OUT, 'm02-dv-filled.png'), fullPage: true });
  await sleep(3000);

  // в”Ђв”Ђ 3. Р‘СЂРёРіР°РґР° РїРѕСЏРІР»СЏРµС‚СЃСЏ Р°РІС‚РѕРјР°С‚РёС‡РµСЃРєРё, РїСЂР°РІРёРј СЃСЂРѕРєРё в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  const crewAuto = await page.evaluate(() => {
    const host = document.getElementById('rpReviewTechHost');
    if (!host) return null;
    const rows = Array.from(host.querySelectorAll('[data-crew-row]')).map((tr) => ({
      role: (tr.querySelector('select') || {}).value || '',
      count: (Array.from(tr.querySelectorAll('input'))[0] || {}).value || ''
    }));
    return { rows, total: (host.querySelector('[data-tech-manhours]') || {}).textContent || '' };
  });
  ok('Р±СЂРёРіР°РґР° РїРѕРґРѕР±СЂР°Р»Р°СЃСЊ Р°РІС‚РѕРјР°С‚РёС‡РµСЃРєРё', !!crewAuto && crewAuto.rows.length > 0,
    crewAuto ? crewAuto.rows.map((r) => r.role + 'Г—' + r.count).join(', ') : 'РЅРµС‚');
  ok('РёС‚РѕРі С‡Р°СЃРѕРІ РїРѕРєР°Р·Р°РЅ', !!crewAuto && crewAuto.total !== 'вЂ”', crewAuto && crewAuto.total);

  // РЎСЂРѕРєРё Рё Р·Р°РµР·РґС‹ вЂ” РєР°Рє СЂРµС€РёР» Р±С‹ Р Рџ: СЃС‚Р°СЂС‚ 24.11.2026, 2 Р·Р°РµР·РґР°.
  await page.evaluate(() => {
    const setT = (k, v) => {
      const e = document.querySelector('[data-tech="schedule.' + k + '"]');
      if (e) { e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); }
    };
    setT('start_plan', '2026-11-24');
    setT('shift_mode', '2');
    setT('shift_hours', '12');
    setT('trip_count', '2');
  });
  await sleep(3500);

  // в”Ђв”Ђ 4. РњРўР : СЃРІРѕСЏ С‚РµС…РЅРёРєР° Рё СЂР°СЃС…РѕРґРЅРёРєРё (СЂР°Р·РґРµР» 5 РўР—) в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  const mtrItems = [
    { name: 'РќР°СЃРѕСЃ РґР»СЏ РѕС‚РєР°С‡РєРё СЌРјСѓР»СЊСЃРёРё', qty: '2', unit: 'С€С‚', source: 'own', price: '0' },
    { name: 'Р“РµСЂРјРµС‚РёС‡РЅС‹Рµ С‘РјРєРѕСЃС‚Рё РґР»СЏ СЌРјСѓР»СЊСЃРёРё', qty: '4', unit: 'С€С‚', source: 'own', price: '0' },
    { name: 'РљСЂСѓРіРё РѕС‚СЂРµР·РЅС‹Рµ РїРѕ РјРµС‚Р°Р»Р»Сѓ', qty: '120', unit: 'С€С‚', source: 'purchase', price: '180' }
  ];
  for (let i = 0; i < mtrItems.length; i += 1) {
    await page.evaluate(() => {
      const add = document.querySelector('[data-tech-add="mtr"]');
      if (add) add.click();
    });
    await sleep(1500);
    await page.evaluate((idx, m) => {
      const row = document.querySelector('[data-mtr-row="' + idx + '"]');
      if (!row) return;
      const ins = row.querySelectorAll('input,select');
      const names = ['name', 'inventory_number', 'qty', 'unit', 'source', 'price', 'sharePct', 'note'];
      const set = (key, val) => {
        const el = row.querySelector('[data-mtr="' + idx + '.' + key + '"]');
        if (!el) return;
        el.value = val;
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      set('name', m.name);
      set('qty', m.qty);
      set('unit', m.unit);
      set('source', m.source);
      set('price', m.price);
    }, i, mtrItems[i]);
    await sleep(1200);
  }
  const mtrCount = await page.evaluate(() => document.querySelectorAll('[data-mtr-row]').length);
  ok('РњРўР  РІРЅРµСЃС‘РЅ', mtrCount >= 3, 'РїРѕР·РёС†РёР№: ' + mtrCount);

  await page.screenshot({ path: path.join(OUT, 'm03-crew-mtr.png'), fullPage: true });
  await sleep(4000);

  // в”Ђв”Ђ 5. РџРµСЂРµР·Р°РіСЂСѓР·РєР°: РґР°РЅРЅС‹Рµ РґРѕР»Р¶РЅС‹ РѕСЃС‚Р°С‚СЊСЃСЏ в”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђв”Ђ
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(9000);
  const reopened = await openCard(page);
  ok('РєР°СЂС‚РѕС‡РєР° РѕС‚РєСЂС‹Р»Р°СЃСЊ РїРѕСЃР»Рµ РїРµСЂРµР·Р°РіСЂСѓР·РєРё', reopened);
  await sleep(3000);

  const afterReload = await page.evaluate(() => ({
    rows: document.querySelectorAll('.rp-dv-row').length,
    mhTotal: Array.from(document.querySelectorAll('[data-rp-dv-field="mh"]'))
      .reduce((s, el) => s + (Number(el.value) || 0), 0),
    crew: document.querySelectorAll('[data-crew-row]').length,
    mtr: document.querySelectorAll('[data-mtr-row]').length,
    days: (document.querySelector('[data-tech="schedule.work_days"]') || {}).value || '',
    start: (document.querySelector('[data-tech="schedule.start_plan"]') || {}).value || ''
  }));
  console.log('  РїРѕСЃР»Рµ РїРµСЂРµР·Р°РіСЂСѓР·РєРё:', JSON.stringify(afterReload));
  ok('РїРѕР·РёС†РёРё СЃРѕС…СЂР°РЅРёР»РёСЃСЊ РїРѕСЃР»Рµ РїРµСЂРµР·Р°РіСЂСѓР·РєРё', afterReload.rows === 5, 'СЃС‚СЂРѕРє: ' + afterReload.rows);
  ok('С‡Р°СЃС‹ СЃРѕС…СЂР°РЅРёР»РёСЃСЊ', afterReload.mhTotal > 0, 'С‡РµР»В·С‡: ' + afterReload.mhTotal);
  ok('Р±СЂРёРіР°РґР° СЃРѕС…СЂР°РЅРёР»Р°СЃСЊ', afterReload.crew > 0, 'СЂРѕР»РµР№: ' + afterReload.crew);
  ok('РњРўР  СЃРѕС…СЂР°РЅРёР»СЃСЏ', afterReload.mtr >= 3, 'РїРѕР·РёС†РёР№: ' + afterReload.mtr);
  ok('СЃСЂРѕРєРё СЃРѕС…СЂР°РЅРёР»РёСЃСЊ', !!afterReload.start, 'СЃС‚Р°СЂС‚: ' + afterReload.start + ', РґРЅРµР№: ' + afterReload.days);

  await page.screenshot({ path: path.join(OUT, 'm04-after-reload.png'), fullPage: true });

  console.log('\n  JS-РѕС€РёР±РєРё:', errs.slice(0, 4).join(' | ') || 'РЅРµС‚');
  console.log('  API:', api.slice(0, 10).join(' | ') || 'РЅРµС‚');
  await b.close();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' РїСЂРѕРІРµСЂРѕРє, РїСЂРѕРІР°Р»РѕРІ ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
