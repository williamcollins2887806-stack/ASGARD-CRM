'use strict';
/**
 * ЖИВОЙ прогон графика заездов на клоне прод-базы (asgard_crm_clone).
 *
 * Проверяем то, что делает человек руками, а не то, что удобно тесту:
 *   1. Открыть карточку #2199 (5 выездов, 1 строка без дат) — можно ли
 *      достроить график кнопкой, без потери числа выездов.
 *   2. Задать даты заезду прямо в строке и увидеть, что они ушли в базу.
 *   3. Раскрыть бригаду заезда, выбрать роль и количество — уходит в
 *      analysis_crew.visits.
 *   4. Добавить заезд кнопкой и удалить его.
 *   5. Поставить «Заездов = 3» в блоке сроков — появились 3 строки.
 *   6. Открыть #2215 и #2219 — ничего не сломано, число и строки согласованы.
 *
 * Требует: приложение на :3100 с DB=asgard_crm_clone, Chrome.
 * Запуск: node tests/visits-manual-live-clone.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3100';
const DB = 'asgard_crm_clone';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const SHOTS = path.join(__dirname, 'screenshots', 'visits-clone');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8')
  .match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();

(async () => {
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: DB });
  fs.mkdirSync(SHOTS, { recursive: true });

  // ── Эталон карточек ───────────────────────────────────────────────────
  // Снимок держим в файле: иначе повторный прогон возьмёт снимок уже
  // изменённой карточки и будет проверять собственный след, а не продукт.
  const SNAP_FILE = path.join(__dirname, 'fixtures', 'visits-clone-baseline.json');
  fs.mkdirSync(path.dirname(SNAP_FILE), { recursive: true });
  const snapshots = {};
  if (fs.existsSync(SNAP_FILE)) {
    Object.assign(snapshots, JSON.parse(fs.readFileSync(SNAP_FILE, 'utf8')));
  } else {
    const pre = await pool.query(
      "SELECT tender_id, report_json FROM tender_rp_reviews WHERE tender_id IN (2199, 2215, 2219)");
    pre.rows.forEach((r) => { snapshots[r.tender_id] = JSON.stringify(r.report_json); });
    fs.writeFileSync(SNAP_FILE, JSON.stringify(snapshots, null, 2), 'utf8');
    console.log('  эталон клона сохранён: ' + SNAP_FILE);
  }

  // ── Владелец карточек ─────────────────────────────────────────────────
  // Тест идёт от ХОЗЯИНА отчёта. Иначе `saveBlocksSilently` уводит правки в
  // черновик привлечённого РП — это корректное поведение продукта, но тест
  // читал бы общий report_json, куда черновик не пишется.
  const ownerRow = await pool.query(
    'SELECT id, login, name, role FROM users WHERE id = '
    + '(SELECT analysis_owner_user_id FROM tender_rp_reviews WHERE tender_id = 2199 '
    + 'AND analysis_owner_user_id IS NOT NULL UNION ALL '
    + 'SELECT started_by_user_id FROM tender_rp_reviews WHERE tender_id = 2199 LIMIT 1)');
  const user = ownerRow.rows[0]
    || (await pool.query("SELECT id, login, name, role FROM users WHERE role = 'PM' ORDER BY id LIMIT 1")).rows[0];
  ok('есть владелец карточки в клоне', !!user, user && (user.login + ' #' + user.id));
  if (!user) { await pool.end(); return; }

  const token = jwt.sign(
    { id: user.id, login: user.login, name: user.name, role: user.role, pinVerified: true },
    SECRET, { expiresIn: '2h' });

  const browser = await puppeteer.launch({
    headless: 'new', executablePath: CHROME,
    userDataDir: path.join(os.tmpdir(), 'pptr-clone-' + Date.now()),
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1680, height: 1500 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 160)); });

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1200);
  await page.evaluate((t, p) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(p));
  }, token, { id: user.id, login: user.login, name: user.name, role: user.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 60000 });
  await sleep(1200);

  // ── Закрыть карточку так, как закрывает человек ───────────────────────
  // Кнопка называется `#rpExit`. Раньше здесь стоял несуществующий
  // `.rp-review-close`: клик не срабатывал, модалка оставалась в DOM, и
  // следующее открытие добавляло ВТОРУЮ — тест считал строки двух карточек
  // сразу (7 вместо 3). Продукт был исправен, ошибалась проверка.
  const closeCard = async () => {
    await page.evaluate(() => {
      const b = document.getElementById('rpExit');
      if (b) b.click();
      else if (window.AsgardUI && window.AsgardUI.hideModal) window.AsgardUI.hideModal();
    });
    await sleep(900);
  };

  const openCard = async (id) => {
    // Каждая карточка начинается с ИЗВЕСТНОГО состояния.
    if (snapshots[id]) {
      await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2',
        [snapshots[id], id]);
    }
    const d = await page.evaluate(async (tid) => {
      const t = localStorage.getItem('asgard_token');
      const r = await fetch('/api/tenders/' + tid + '/rp-review', { headers: { Authorization: 'Bearer ' + t } });
      return await r.json();
    }, id);
    if (!d || !d.tender) throw new Error('не открылась карточка #' + id + ': ' + JSON.stringify(d).slice(0, 200));
    await page.evaluate((x) => window.AsgardRpReviewModal.open(
      Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
    await sleep(4200);
    return d;
  };
  const readState = async (id) => {
    const r = await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id = $1', [id]);
    return r.rows[0] ? r.rows[0].report_json : null;
  };
  // Снимок видимой области модалки: fullPage даёт пустой кадр, потому что
  // модалка позиционирована и вне потока документа.
  const shot = async (name) => {
    const box = await page.evaluate(() => {
      const m = document.querySelector('.rp-review-modal') || document.querySelector('[class*="rp-review"]');
      if (!m) return null;
      const r = m.getBoundingClientRect();
      return { x: Math.max(0, r.x), y: Math.max(0, r.y), w: Math.min(1680, r.width), h: Math.min(1500, r.height) };
    });
    if (box && box.w > 200) {
      await page.screenshot({ path: path.join(SHOTS, name),
        clip: { x: box.x, y: box.y, width: box.w, height: box.h } });
    } else {
      await page.screenshot({ path: path.join(SHOTS, name) });
    }
  };

  // ══ #2199: 5 выездов, 1 строка без дат ═════════════════════════════════
  console.log('\n── #2199 (анализ дал 5 выездов и одну строку без дат) ──');
  await openCard(2199);

  const head = await page.evaluate(() => {
    const root = document.querySelector('[data-rp-visit-root]');
    if (!root) return null;
    return {
      text: (root.innerText || '').replace(/\s+/g, ' ').slice(0, 320),
      rows: root.querySelectorAll('[data-rp-visit-idx]').length,
      addBtn: !!root.querySelector('[data-rp-visit-add]'),
      splitBtn: root.querySelector('[data-rp-visit-split]')
        ? root.querySelector('[data-rp-visit-split]').getAttribute('data-rp-visit-split') : null,
      startInputs: root.querySelectorAll('[data-rp-visit-start]').length,
      crewBtns: root.querySelectorAll('[data-rp-visit-crew]').length,
      delBtns: root.querySelectorAll('[data-rp-visit-del]').length
    };
  });
  ok('блок графика отрисован', !!head, head && head.rows + ' строк');
  ok('кнопка «Добавить заезд» есть (раньше пропадала)', !!head && head.addBtn);
  ok('видно число выездов (подпись в шапке)', !!head && /выезд/.test(head.text),
    head ? head.text.slice(0, 140) : '');
  ok('поля дат в строке заезда есть', !!head && head.startInputs >= 1, head && String(head.startInputs));
  await shot('2199-before.png');

  // 1. Ручная правка дат первого заезда.
  await page.evaluate(() => {
    const s = document.querySelector('[data-rp-visit-start="0"]');
    const e = document.querySelector('[data-rp-visit-end="0"]');
    if (s) { s.value = '2027-03-01'; s.dispatchEvent(new Event('change', { bubbles: true })); }
    if (e) { e.value = '2027-03-20'; e.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(1400);
  await page.evaluate(() => {
    const b = document.querySelector('[data-rp-visit-split]');
    if (b) b.click();
  });
  await sleep(2600);

  const afterSplit = await readState(2199);
  const vp1 = (afterSplit && afterSplit.visit_plan) || {};
  ok('«Разложить на 5 заездов» создало 5 строк', (vp1.visits || []).length === 5,
    'строк: ' + (vp1.visits || []).length);
  ok('число выездов не уменьшилось', Number(vp1.trip_count) === 5, 'trip_count=' + vp1.trip_count);
  ok('первый заезд сохранил даты', (vp1.visits && vp1.visits[0] && vp1.visits[0].period_start) === '2027-03-01',
    vp1.visits && vp1.visits[0] && vp1.visits[0].period_start);

  // 2. Бригада конкретного заезда — через селект, а не prompt.
  const crewOpen = await page.evaluate(() => {
    const btn = document.querySelector('[data-rp-visit-crew="1"]');
    if (!btn) return false;
    btn.click();
    return true;
  });
  await sleep(900);
  const crewBox = await page.evaluate(() => {
    const box = document.querySelector('[data-rp-visit-crew-box="1"]');
    if (!box || box.hasAttribute('hidden')) return null;
    return {
      rows: box.querySelectorAll('[data-rp-visit-crew-row]').length,
      selects: box.querySelectorAll('[data-rp-visit-crew-role]').length,
      addBtn: !!box.querySelector('[data-rp-visit-crew-add]')
    };
  });
  ok('редактор бригады заезда раскрылся', !!crewOpen && !!crewBox,
    crewBox ? 'строк ' + crewBox.rows : 'не открылся');
  ok('в редакторе есть селекты ролей и «+ роль»',
    !!crewBox && crewBox.selects >= 1 && crewBox.addBtn);

  // Выбираем «Слесарь 4» во втором заезде.
  await page.evaluate(() => {
    const box = document.querySelector('[data-rp-visit-crew-box="1"]');
    if (!box) return;
    const add = box.querySelector('[data-rp-visit-crew-add]');
    if (add) add.click();
  });
  await sleep(600);
  await page.evaluate(() => {
    const box = document.querySelector('[data-rp-visit-crew-box="1"]');
    if (!box) return;
    const row = box.querySelectorAll('[data-rp-visit-crew-row]')[0];
    if (!row) return;
    const sel = row.querySelector('[data-rp-visit-crew-role]');
    const cnt = row.querySelector('[data-rp-visit-crew-count]');
    if (sel) { sel.value = 'worker'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    if (cnt) { cnt.value = '4'; cnt.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(2600);
  const afterCrew = await readState(2199);
  const crewVisits = (afterCrew && afterCrew.analysis_crew && afterCrew.analysis_crew.visits) || [];
  const v2crew = crewVisits.find((m) => String(m.id) === 'v2');
  ok('бригада заезда 2 записалась в analysis_crew.visits',
    !!v2crew && Array.isArray(v2crew.roles) && v2crew.roles[0] && v2crew.roles[0].count === 4,
    v2crew ? JSON.stringify(v2crew.roles) : 'нет записи');

  // 3. Добавить заезд кнопкой и удалить.
  const rowsBefore = await page.evaluate(() =>
    document.querySelectorAll('[data-rp-visit-root] [data-rp-visit-idx]').length);
  await page.evaluate(() => {
    const b = document.querySelector('[data-rp-visit-add]');
    if (b) b.click();
  });
  await sleep(2400);
  const rowsAfterAdd = await page.evaluate(() =>
    document.querySelectorAll('[data-rp-visit-root] [data-rp-visit-idx]').length);
  ok('«+ Добавить заезд» добавил строку', rowsAfterAdd === rowsBefore + 1,
    rowsBefore + ' → ' + rowsAfterAdd);

  await page.evaluate((i) => {
    const b = document.querySelector('[data-rp-visit-del="' + i + '"]');
    if (b) b.click();
  }, rowsAfterAdd - 1);
  await sleep(2400);
  const rowsAfterDel = await page.evaluate(() =>
    document.querySelectorAll('[data-rp-visit-root] [data-rp-visit-idx]').length);
  ok('«×» удалил заезд', rowsAfterDel === rowsAfterAdd - 1, rowsAfterAdd + ' → ' + rowsAfterDel);

  // 4. Поле «Заездов» = 3 → три строки.
  await page.evaluate(() => {
    const el = document.querySelector('[data-tech="schedule.trip_count"]');
    if (el) { el.value = '3'; el.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(2800);
  const afterTrip = await readState(2199);
  const vp3 = (afterTrip && afterTrip.visit_plan) || {};
  ok('поле «Заездов = 3» дало 3 строки графика', (vp3.visits || []).length === 3,
    'строк: ' + (vp3.visits || []).length + ', trip_count=' + vp3.trip_count);
  await shot('2199-after.png');

  // ══ #2215: 5 выездов и 3 строки с цитатными датами ════════════════════
  console.log('\n── #2215 (5 выездов, 3 строки) ──');
  await closeCard();
  await openCard(2215);
  const head2215 = await page.evaluate(() => {
    const root = document.querySelector('[data-rp-visit-root]');
    return root ? { rows: root.querySelectorAll('[data-rp-visit-idx]').length,
      text: (root.innerText || '').replace(/\s+/g, ' ').slice(0, 260) } : null;
  });
  ok('#2215 показывает 3 строки заездов', !!head2215 && head2215.rows === 3,
    head2215 ? String(head2215.rows) : 'нет блока');
  ok('#2215 объясняет, что даты из документов отброшены',
    !!head2215 && /не из срока работ/.test(head2215.text),
    head2215 ? head2215.text.slice(0, 160) : '');
  await shot('2215.png');

  // ══ #2219: подтверждённый вручную режим — не ломаем ═══════════════════
  console.log('\n── #2219 (4 заезда, подтверждено РП) ──');
  await closeCard();
  await openCard(2219);
  const head2219 = await page.evaluate(() => {
    const root = document.querySelector('[data-rp-visit-root]');
    return root ? { rows: root.querySelectorAll('[data-rp-visit-idx]').length,
      text: (root.innerText || '').replace(/\s+/g, ' ').slice(0, 200) } : null;
  });
  ok('#2219 показывает 4 строки заездов', !!head2219 && head2219.rows === 4,
    head2219 ? String(head2219.rows) : 'нет блока');
  await shot('2219.png');

  const stateAfter = await readState(2219);
  const vp2219 = (stateAfter && stateAfter.visit_plan) || {};
  const trips2219 = Number(vp2219.trip_count) || (Array.isArray(vp2219.visits) ? vp2219.visits.length : 0);
  ok('#2219 число выездов не разошлось со строками после открытия',
    trips2219 === (vp2219.visits || []).length,
    'trip_count=' + vp2219.trip_count + ', visits=' + (vp2219.visits || []).length);

  // ── JS-ошибки ─────────────────────────────────────────────────────────
  const realErrs = errs.filter((e) => !/favicon|manifest|sw\.js|ServiceWorker|net::ERR_|status of 401|Failed to load resource/i.test(e));
  ok('нет JS-ошибок в консоли', realErrs.length === 0, realErrs.slice(0, 3).join(' | '));

  // ── Вернуть клон в исходное состояние ─────────────────────────────────
  for (const [id, json] of Object.entries(snapshots)) {
    await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2', [json, Number(id)]);
  }
  console.log('\nклон восстановлен в исходное состояние');

  await browser.close();
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch(async (e) => {
  console.error('FATAL ' + e.message + '\n' + String(e.stack).split('\n').slice(1, 4).join('\n'));
  process.exit(1);
});
