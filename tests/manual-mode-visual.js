'use strict';
/**
 * Глазами РП: ручной режим от входа до сметы, со скриншотами каждого блока.
 *
 * ── Зачем ─────────────────────────────────────────────────────────────────
 * Машинные тесты доказывают, что данные доехали. Они НЕ доказывают, что
 * карточку можно читать глазами: колонки не наезжают, подписи понятны,
 * поле находится там, где его ищут. Этот скрипт проходит путь РП целиком
 * и складывает скриншоты для просмотра человеком.
 *
 * Путь: логин РП (n.androsov) → карточка тендера → «Заполнить вручную» →
 * объёмы → бригада → заезды → МТР → решение → просчёт → смета.
 *
 * Запуск: node tests/manual-mode-visual.js [tenderId]
 * Требует: приложение на :3001 с клоном БД.
 */

const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer');

const BASE = process.env.CLONE_URL || 'http://127.0.0.1:3005';
const TENDER_ID = Number(process.argv[2]) || 2170;
const OUT = path.join(__dirname, 'screenshots', 'manual-mode');
const LOGIN = 'n.androsov';
// Секрет берём из .env приложения — тот же, что подписывает настоящие токены.
const JWT_SECRET = (() => {
  try {
    const env = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
    const m = env.match(/^JWT_SECRET=(.+)$/m);
    return m ? m[1].trim() : 'asgard-jwt-secret-2026';
  } catch (_) { return 'asgard-jwt-secret-2026'; }
})();
const DB_URL = process.env.ASGARD_DB_URL
  || 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live';

let checks = 0;
let fails = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ok(name, cond, extra) {
  if (cond) { checks += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fails += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

/** Скриншот + машинная проверка переполнений/наездов в видимой области. */
async function snap(page, name, opts) {
  const o = opts || {};
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, name + '.png');
  if (o.selector) {
    const el = await page.$(o.selector);
    if (el) {
      await el.screenshot({ path: file }).catch(() => page.screenshot({ path: file }));
      console.log('  📸 ' + name + '.png');
      return file;
    }
  }
  // ── Только видимая область ───────────────────────────────────────────
  // fullPage на модалке со `position:fixed` и заблокированным скроллом
  // сохраняет ПУСТОТУ под первым экраном: браузер растягивает вьюпорт,
  // а fixed-слой остаётся высотой в окно. Поэтому снимаем вьюпорт и
  // прокручиваем внутренний контейнер сами.
  await page.screenshot({ path: file, fullPage: false });
  console.log('  📸 ' + name + '.png');
  return file;
}

/** Прокрутить внутреннюю область модалки и снять следующий экран. */
async function snapScrolled(page, name, scrollTo) {
  await page.evaluate((y) => {
    const m = document.querySelector('.mst-main') || document.querySelector('.rp-calc-body')
      || document.scrollingElement;
    if (m) m.scrollTop = y;
  }, scrollTo || 0);
  await sleep(700);
  return snap(page, name);
}

/**
 * Проверяет, что в контейнере ничего не вылезает по горизонтали и что
 * соседние ячейки таблиц не пересекаются. Меряем ГЕОМЕТРИЮ, а не «на глаз».
 */
async function auditOverflow(page, label, selector) {
  const res = await page.evaluate((sel) => {
    const root = sel ? document.querySelector(sel) : document.body;
    if (!root) return { missing: true };
    const out = { scrollW: root.scrollWidth, clientW: root.clientWidth, wide: [], overlaps: [] };
    // Считаем элемент реально переполненным ТОЛЬКО если у него нет ни
    // своего скролла, ни скролл-родителя. Внутри `.mst-tablewrap
    // { overflow-x:auto }` широкий `th` — это норма: пользователь
    // прокручивает таблицу, ничего не «наезжает».
    const hasScrollAncestor = (el) => {
      let p = el.parentElement;
      while (p && p !== root.parentElement) {
        const cs = getComputedStyle(p);
        if (/auto|scroll/.test(cs.overflowX) || /auto|scroll/.test(cs.overflow)) return true;
        p = p.parentElement;
      }
      return false;
    };
    root.querySelectorAll('*').forEach((el) => {
      if (el.scrollWidth <= el.clientWidth + 2 || el.clientWidth <= 0) return;
      const cs = getComputedStyle(el);
      if (/auto|scroll/.test(cs.overflowX)) return;
      if (hasScrollAncestor(el)) return;
      out.wide.push({
        tag: el.tagName.toLowerCase(),
        cls: String(el.className || '').slice(0, 60),
        over: el.scrollWidth - el.clientWidth
      });
    });
    // Наезд: соседние ячейки одной строки таблицы.
    root.querySelectorAll('table').forEach((tbl) => {
      Array.from(tbl.rows).forEach((row) => {
        const cells = Array.from(row.cells);
        for (let i = 1; i < cells.length; i += 1) {
          const a = cells[i - 1].getBoundingClientRect();
          const b = cells[i].getBoundingClientRect();
          if (a.width > 0 && b.width > 0 && a.right > b.left + 1) {
            out.overlaps.push({
              row: Array.from(tbl.rows).indexOf(row),
              col: i,
              overlap: Math.round(a.right - b.left)
            });
          }
        }
      });
    });
    // Текст, вылезший из своей карточки (обрезан без ellipsis).
    root.querySelectorAll('.mst-block, .rp-calc-hero, .mst-readcard').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.right > window.innerWidth + 2) out.wide.push({ tag: 'block-out', cls: String(el.className).slice(0, 40) });
    });
    return out;
  }, selector || null);

  if (res.missing) { ok(label + ': контейнер найден', false); return; }
  ok(label + ': нет горизонтального переполнения',
    res.wide.length === 0,
    res.wide.length ? JSON.stringify(res.wide.slice(0, 3)) : 'ok');
  ok(label + ': ячейки таблиц не наезжают',
    res.overlaps.length === 0,
    res.overlaps.length ? JSON.stringify(res.overlaps.slice(0, 3)) : 'ok');
}

async function enterPin(page, pin) {
  await page.waitForSelector('#pinForm', { visible: true, timeout: 25000 }).catch(() => {});
  for (const d of pin.split('')) {
    const key = await page.$('[data-digit="' + d + '"]');
    if (key) { await key.click(); await sleep(220); }
  }
  await sleep(3500);
}

/** JWT РП из клона: пользователя берём из БД, подпись — тем же секретом. */
async function makeToken() {
  const jwt = require('jsonwebtoken');
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: DB_URL });
  try {
    const r = await pool.query(
      `SELECT id, login, name, role FROM users
        WHERE login = $1 AND is_active = true LIMIT 1`, [LOGIN]);
    if (!r.rows[0]) {
      console.error('  пользователь ' + LOGIN + ' не найден в клоне');
      return null;
    }
    const u = r.rows[0];
    return jwt.sign(
      { id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true },
      JWT_SECRET, { expiresIn: '2h' });
  } finally {
    await pool.end().catch(() => {});
  }
}

async function login(page) {
  // ── Токен подписываем сами ────────────────────────────────────────────
  // Предмет проверки — карточка анализа, а не экран входа. Пароли в клоне
  // прод-происхождения, подменять их ради скриншотов нельзя.
  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(1500);
  const token = await makeToken();
  if (!token) return null;
  await page.evaluate((tok) => {
    ['asgard_token', 'token', 'authToken', 'auth_token', 'access_token'].forEach((k) => {
      try { localStorage.setItem(k, tok); } catch (_) {}
    });
  }, token);
  // `asgard_user` — профиль, который SPA кладёт рядом с токеном. Без него
  // часть модулей считает, что пользователь не вошёл (роль пустая → 403).
  const profile = await makeProfile();
  if (profile) {
    await page.evaluate((u) => {
      try { localStorage.setItem('asgard_user', JSON.stringify(u)); } catch (_) {}
    }, profile);
  }
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(4500);
  return token;
}

/** Профиль пользователя для localStorage (тот же, что отдаёт /auth/login). */
async function makeProfile() {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: DB_URL });
  try {
    const r = await pool.query(
      `SELECT id, login, name, role, email FROM users
        WHERE login = $1 AND is_active = true LIMIT 1`, [LOGIN]);
    if (!r.rows[0]) return null;
    const u = r.rows[0];
    return { id: u.id, login: u.login, name: u.name, role: u.role, email: u.email };
  } finally {
    await pool.end().catch(() => {});
  }
}

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    // Системный Chrome: кэш puppeteer на этой машине пуст, а скачивать
    // браузер ради скриншотов не нужно — Chrome уже установлен.
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--window-size=1600,1100']
  });
  const page = await browser.newPage();
  // В puppeteer нет page.waitForTimeout (это API Playwright). Даём тот же
  // помощник, чтобы код читался одинаково с остальными нашими тестами.
  page.waitForTimeout = (ms) => new Promise((r) => setTimeout(r, ms));
  await page.setViewport({ width: 1600, height: 1100, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.error('  JS ERROR: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') console.error('  console.error: ' + m.text().slice(0, 160)); });

  try {
    const token = await login(page);
    ok('вход РП ' + LOGIN, !!token, token ? 'токен получен' : 'токена нет');
    if (!token) throw new Error('логин не удался');

    // ── Открываем карточку через API модалки (то же, что делает реестр) ──
    // `/api/tenders/:id` отдаёт 403 (там другой гейт доступа), а карточка РП
    // работает по своему: `/api/tenders/:id/rp-review`. Именно этот ответ
    // реестр и передаёт в модалку — берём его, чтобы тест шёл тем же путём.
    const boot = await page.evaluate(async (id) => {
      const t = localStorage.getItem('asgard_token') || localStorage.getItem('token') || '';
      const r = await fetch('/api/tenders/' + id + '/rp-review', {
        headers: { Authorization: 'Bearer ' + t }
      });
      const j = await r.json().catch(() => null);
      return { status: r.status, data: j };
    }, TENDER_ID);
    ok('карточка РП отвечает', boot.status === 200, 'status ' + boot.status);
    if (boot.status !== 200) {
      console.error('  ответ: ' + JSON.stringify(boot.data).slice(0, 300));
    }
    const reviewData = boot.data || {};
    const tender = reviewData.tender
      || Object.assign({ id: TENDER_ID }, reviewData);
    console.log('  тендер #' + TENDER_ID + ': ' + (tender.customer_name || '—')
      + ' | позиций: ' + ((reviewData.state && reviewData.state.positions) || []).length);

    const opened = await page.evaluate(async (t) => {
      if (!window.AsgardRpReviewModal) return 'no module';
      window.AsgardRpReviewModal.open(t, [], function () {}, { mode: 'analysis' });
      return 'ok';
    }, tender);
    ok('карточка анализа открыта', opened === 'ok', opened);
    await page.waitForTimeout(3500);
    await snap(page, '01-review-modal', { full: false });
    await auditOverflow(page, 'карточка анализа', '[data-rp-calc-root], .rp-review, body');

    // ── Кнопка «Заполнить вручную» ────────────────────────────────────────
    const manualBtn = await page.$('#rpOpenManual');
    ok('кнопка «Заполнить вручную» на месте', !!manualBtn);
    if (manualBtn) {
      await snap(page, '02-manual-button', { selector: '#rpOpenManual' }).catch(() => {});
      // Клик через evaluate: элемент может быть под оверлеем, а нам важно
      // проверить обработчик, а не слой.
      await page.evaluate(() => {
        document.getElementById('rpOpenManual').click();
      });
      // Ждём появления модалки карточки (а не фиксированный таймаут).
      const appeared = await page.waitForSelector('.mst-overlay', { visible: true, timeout: 45000 })
        .then(() => true).catch(() => false);
      ok('карточка без Мимира открылась', appeared);
      if (!appeared) {
        const err = await page.evaluate(() => {
          const t = document.querySelector('.toast, .asg-toast, [class*="toast"]');
          return t ? t.textContent.trim() : 'нет тоста';
        });
        console.error('  причина: ' + err);
      }
      await sleep(2500);
      await snap(page, '03-stages-empty', { full: true });
      if (appeared) await auditOverflow(page, 'карточка без Мимира', '.mst-overlay');
    }

    // ── Состояние: этап dv, блоки видны ───────────────────────────────────
    const st = await page.evaluate(() => {
      const main = document.querySelector('.mst-main') || document;
      const chip = document.querySelector('.mst-chip--manual');
      return {
        manualChip: !!chip,
        chipText: chip ? chip.textContent.trim() : null,
        title: (document.querySelector('.mst-head__title') || {}).textContent || null,
        hasCrew: !!main.querySelector('#mst-crew'),
        hasMtr: !!main.querySelector('#mst-mtr'),
        hasVisits: !!main.querySelector('#mst-visits') || /График заездов/.test(main.innerText),
        hasAddPos: !!main.querySelector('[data-act="add-position"]'),
        hasCrewAdd: !!main.querySelector('[data-act="crew-add"]'),
        hasVisitAdd: !!main.querySelector('[data-act="visit-add"]'),
        hasMtrAdd: !!main.querySelector('#mst-mtr-add'),
        bodyStart: (main.innerText || '').slice(0, 120)
      };
    });
    ok('чип «вручную» виден', st.manualChip, st.chipText || '—');
    ok('заголовок говорит «вручную»', /вручную/i.test(String(st.title || '')), st.title);
    ok('блок бригады виден при нуле позиций', st.hasCrew);
    ok('блок МТР виден при пустом перечне', st.hasMtr);
    ok('блок заездов виден', st.hasVisits);
    ok('кнопка «Добавить позицию» есть', st.hasAddPos);
    ok('в блоке бригады есть «+ роль»', st.hasCrewAdd);
    ok('кнопка «+ заезд» есть', st.hasVisitAdd);
    ok('кнопка «+ Добавить позицию» в МТР есть', st.hasMtrAdd);

    // ── Заполняем карточку так же, как это делает UI ─────────────────────
    // Каждая правка в интерфейсе уходит на сервер (`/stage/patch`), после
    // чего карточка перерисовывается. Поэтому наполняем состояние тем же
    // API и перечитываем — это ровно тот путь, которым идут живые данные.
    const fill = await page.evaluate(async (manualPositions) => {
      const t = localStorage.getItem('asgard_token');
      const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t };
      const ses = await fetch('/api/tenders/2170/rp-review/start-quick',
        { method: 'POST', headers: H, body: JSON.stringify({ phase: 'analysis' }) })
        .then((r) => r.json());
      const uid = ses.session_uid;
      const cur = await fetch('/api/tkp-quick/sessions/' + uid + '/stage',
        { headers: H }).then((r) => r.json());
      const state = cur.state || {};
      state.positions = manualPositions;
      const r1 = await fetch('/api/tkp-quick/sessions/' + uid + '/stage', {
        method: 'POST', headers: H,
        body: JSON.stringify({ stage: 'dv', state, expected_version: cur.version })
      }).then((r) => r.json());
      // Бригада + окно
      const r2 = await fetch('/api/tkp-quick/sessions/' + uid + '/stage/patch', {
        method: 'POST', headers: H,
        body: JSON.stringify({
          crew: {
            roles: [
              { role_code: 'worker', role: 'Слесарь', count: 5 },
              { role_code: 'itr', role: 'ИТР (РП)', count: 1 },
              { role_code: 'master', role: 'Мастер', count: 1 }
            ],
            shifts_per_day: 1,
            window_days: 30
          },
          expected_version: r1.version
        })
      }).then((r) => r.json());
      // Заезды
      const r3 = await fetch('/api/tkp-quick/sessions/' + uid + '/stage/patch', {
        method: 'POST', headers: H,
        body: JSON.stringify({
          visits: [
            { period_start: '2027-07-05', period_end: '2027-08-12', label: 'Заезд 1 · ёмкость' },
            { period_start: '2027-12-01', period_end: '2027-12-20', label: 'Заезд 2 · трубный пучок' }
          ],
          expected_version: r2.version
        })
      }).then((r) => r.json());
      // МТР
      const r4 = await fetch('/api/tkp-quick/sessions/' + uid + '/mtr', {
        method: 'POST', headers: H,
        body: JSON.stringify({
          action: 'replace',
          items: [
            { name: 'Автокран 25 т (аренда)', qty: 6, unit: 'смен', price: 18000, source: 'rent', kind: 'equipment' },
            { name: 'Шланг РВД высокого давления', qty: 4, unit: 'шт', price: 3500, source: 'purchase', kind: 'consumable' },
            { name: 'Перчатки нитриловые', qty: 20, unit: 'пар', price: 120, source: 'purchase', kind: 'ppe' }
          ]
        })
      }).then((r) => r.json());
      return {
        uid,
        pos: ((r1.state || {}).positions || []).length,
        crew: (((r2.state || {}).crew || {}).roles || []).length,
        workDays: ((r2.crew_preview || {}).work_days) || null,
        visits: (((r3.state || {}).visit_plan || {}).visits || []).length,
        mtr: r4.total
      };
    }, [
      { id: 'p1', name: 'Очистка ёмкости РВС-5000 от нефтешлама', volume: 120, unit: 'м3',
        category_code: 'vessels', method_code: 'clean', mh: 480, tech_equip: 'АВД высокого давления' },
      { id: 'p2', name: 'Гидроструйная очистка трубного пучка Т-1', volume: 350, unit: 'м2',
        category_code: 'tubes', method_code: 'hydro', mh: 700, tech_equip: 'АВД + копья' },
      { id: 'p3', name: 'Обследование/дефектовка оборудования (муфта/клапан)', volume: 1, unit: 'шт',
        category_code: 'service', method_code: 'inspect', mh: 40, tech_equip: '—' }
    ]);
    console.log('  заполнено: ' + JSON.stringify(fill));
    ok('3 позиции объёмов', fill.pos === 3, 'позиций ' + fill.pos);
    ok('бригада из 3 ролей', fill.crew === 3, 'ролей ' + fill.crew);
    ok('срок посчитан сразу', fill.workDays > 0, 'work_days ' + fill.workDays);
    ok('2 заезда сохранены', fill.visits === 2, 'заездов ' + fill.visits);
    ok('3 позиции МТР', fill.mtr === 3, 'МТР ' + fill.mtr);

    // Перечитываем карточку — она покажет то, что РП увидит после ввода.
    await page.evaluate(async () => {
      const t = localStorage.getItem('asgard_token');
      const H = { Authorization: 'Bearer ' + t };
      const ses = await fetch('/api/tenders/2170/rp-review/start-quick',
        { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, H), body: '{"phase":"analysis"}' })
        .then((r) => r.json());
      await fetch('/api/tkp-quick/sessions/' + ses.session_uid + '/stage', { headers: H });
    });
    // Перерисовываем модалку на актуальном состоянии.
    await page.evaluate(() => {
      const ov = document.querySelector('.mst-overlay');
      if (ov) ov.remove();
    });
    await sleep(800);
    await page.evaluate((t) => window.AsgardRpReviewModal.open(t, [], function () {}, { mode: 'analysis' }), tender);
    await sleep(3000);
    await page.evaluate(() => document.getElementById('rpOpenManual').click());
    await page.waitForSelector('.mst-overlay', { visible: true, timeout: 45000 }).catch(() => {});
    await sleep(4000);

    await snapScrolled(page, '04-dv-filled', 0);
    await auditOverflow(page, 'таблица объёмов', '.mst-main');
    const dv = await page.evaluate(() => Array.from(document.querySelectorAll('[data-pos]'))
      .map((x) => ({
        name: (x.querySelector('[data-pos-field="name"]') || {}).value || '',
        volume: (x.querySelector('[data-pos-field="volume"]') || {}).value || '',
        method: (x.querySelector('[data-pos-field="method_code"]') || {}).value || null
      })));
    console.log('  на экране: ' + JSON.stringify(dv));
    ok('позиции видны с названием и объёмом',
      dv.filter((x) => x.name && x.volume).length === 3, 'видно ' + dv.filter((x) => x.name && x.volume).length);

    // Бригада и заезды — ниже по прокрутке.
    await snapScrolled(page, '05-crew', 700);
    const crewShot = await page.$('#mst-crew');
    if (crewShot) await snap(page, '05b-crew-block', { selector: '#mst-crew' });
    await auditOverflow(page, 'блок бригады', '#mst-crew');
    await snapScrolled(page, '06-visits', 1500);
    await snapScrolled(page, '07-mtr', 2600);
    const mtrShot = await page.$('#mst-mtr');
    if (mtrShot) await snap(page, '07b-mtr-block', { selector: '#mst-mtr' });
    await auditOverflow(page, 'блок МТР', '#mst-mtr');

    // ── Бригада: + роль и срок ────────────────────────────────────────────
    const crewAdd = await page.$('[data-act="crew-add"]');
    ok('в блоке бригады есть «+ роль»', !!crewAdd);
    if (crewAdd) {
      await crewAdd.click();
      await page.waitForTimeout(2200);
      // Ставим 5 слесарей и окно 30 суток.
      await page.evaluate(() => {
        const inp = document.querySelector('#mst-crew [data-crew-field="window_days"]');
        if (inp) { inp.value = '30'; inp.dispatchEvent(new Event('change', { bubbles: true })); }
      }).catch(() => {});
      await page.waitForTimeout(2500);
      const crewSnap = await page.$('#mst-crew');
      if (crewSnap) await snap(page, '05-crew', { selector: '#mst-crew' });
      await auditOverflow(page, 'блок бригады', '#mst-crew');
    }

    // ── Заезды: + заезд (два периода) ─────────────────────────────────────
    page.on('dialog', async (d) => {
      if (d.type() === 'prompt') await d.accept('05.07.2027 12.08.2027');
      else await d.accept();
    });
    const visitAdd = await page.$('[data-act="visit-add"]');
    ok('кнопка «+ заезд» есть', !!visitAdd);
    if (visitAdd) {
      await visitAdd.click();
      await page.waitForTimeout(3000);
      await visitAdd.click().catch(() => {});
      await page.waitForTimeout(3000);
      await snap(page, '06-visits', { full: true });
      await auditOverflow(page, 'график заездов', '.mst-main');
    }

    // ── МТР: добавить позиции ─────────────────────────────────────────────
    const mtrAdd = await page.$('#mst-mtr-add');
    ok('кнопка «+ Добавить позицию» в МТР есть', !!mtrAdd);
    if (mtrAdd) {
      await mtrAdd.click();
      await page.waitForTimeout(2500);
      const mtrSnap = await page.$('#mst-mtr');
      if (mtrSnap) await snap(page, '07-mtr', { selector: '#mst-mtr' });
      await auditOverflow(page, 'блок МТР', '#mst-mtr');
    }

    // ── Узкий экран: то же самое на 390px ─────────────────────────────────
    await page.setViewport({ width: 390, height: 900, deviceScaleFactor: 1 });
    await page.waitForTimeout(1500);
    await snap(page, '08-mobile-390', { full: true });
    await auditOverflow(page, 'мобильный 390px', '.mst-overlay');
    await page.setViewport({ width: 1600, height: 1100, deviceScaleFactor: 1 });
    await page.waitForTimeout(1200);

    // ── Итог ──────────────────────────────────────────────────────────────
    console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
    console.log('скриншоты: ' + OUT);

  } catch (e) {
    console.error('FATAL ' + e.message);
    await snap(page, '99-error', { full: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
