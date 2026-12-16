'use strict';
/**
 * ЖИВОЙ прогон: ручные данные анализа доезжают до ПРОСЧЁТА.
 *
 * РП спрашивал: «и как просчёт это потом увидит... он же не увидит это и будет
 * считать произвольно». Проверяем на клоне прод-базы:
 *   1. Ставим число заездов, даты и бригаду на заезд руками в карточке.
 *   2. Открываем просчёт и смотрим его состояние: trips, visits_work[].crew.
 *   3. Считаем смету и убеждаемся, что ФОТ считается по составу заезда,
 *      а не по общей бригаде за весь срок.
 *
 * Запуск: node tests/visits-to-calc-live-clone.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3100';
const OUT = 'C:\\Users\\Nikita-ASGARD\\ASGARD-CRM\\tests\\screenshots\\visits-clone';
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' });
  fs.mkdirSync(OUT, { recursive: true });
  const snapFile = path.join(__dirname, 'fixtures', 'visits-clone-baseline.json');
  const snaps = JSON.parse(fs.readFileSync(snapFile, 'utf8'));

  const user = (await pool.query('SELECT id, login, name, role FROM users WHERE id = 3474')).rows[0];
  const token = jwt.sign({ id: user.id, login: user.login, name: user.name, role: user.role, pinVerified: true }, SECRET, { expiresIn: '2h' });

  // ── Готовим карточку: 2 заезда с разным составом, как делает РП ───────
  const base = JSON.parse(snaps['2199']);
  base.visit_plan = {
    mode: 'visits',
    trip_count: 2,
    confirmed_by: 'rp',
    unconfirmed: false,
    source: 'rp',
    visits: [
      { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
      { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' }
    ]
  };
  base.trip_count = 2;
  base.analysis_crew = {
    source: 'rp',
    locked_by_rp: true,
    roles: [{ role_code: 'worker', role: 'Слесарь', count: 2 }],
    visits: [
      { id: 'v1', label: 'март', locked_by_rp: true,
        roles: [{ role_code: 'worker', role: 'Слесарь', count: 3 }] },
      { id: 'v2', label: 'апрель', locked_by_rp: true,
        roles: [{ role_code: 'worker', role: 'Слесарь', count: 7 }] }
    ],
    work_days: 40,
    shifts_per_day: 1,
    shift_hours: 12
  };
  base.tech_json = Object.assign({}, base.tech_json || {}, {
    schedule: { start_plan: '2027-03-01', work_days: 40, trip_count: 2, shift_mode: 1, shift_hours: 12 },
    crew: base.analysis_crew.roles
  });
  // ── Чистое состояние перед прогоном (02.12.2026) ──────────────────────
  // Предыдущий тест мог оставить 5 выездов: карточка честно достраивает
  // строки до заявленного числа, и тогда здесь оказывается лишний заезд.
  // Это не дефект продукта, а загрязнение между тестами — сбрасываем явно.
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = $1', [2199]);
  await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2',
    [JSON.stringify(base), 2199]);

  const b = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', userDataDir: path.join(os.tmpdir(), 'pptr-calc-' + Date.now()), args: ['--no-sandbox'] });
  const p = await b.newPage();
  await p.setViewport({ width: 1680, height: 1200 });
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  await p.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1200);
  await p.evaluate((t, u) => { localStorage.setItem('asgard_token', t); localStorage.setItem('asgard_user', JSON.stringify(u)); }, token,
    { id: user.id, login: user.login, name: user.name, role: user.role });
  await p.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await p.waitForFunction(() => !!(window.AsgardRpReviewModal && window.AsgardRpCalcModal), { timeout: 60000 });
  await sleep(1200);

  const d = await p.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });

  // ── 1. Просчёт: что он видит в состоянии ──────────────────────────────
  await p.evaluate((x) => window.AsgardRpCalcModal.open(
    Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'calc' }), d);
  await sleep(5200);

  const calc = await p.evaluate(() => {
    const root = document.querySelector('.rp-calc');
    const card = document.querySelector('.rp-calc-visits');
    return {
      hasRoot: !!root,
      visitsText: card ? (card.innerText || '').replace(/\s+/g, ' ').slice(0, 300) : null,
      tripsField: (() => {
        const el = document.querySelector('[data-rp-trips]');
        return el ? el.value : null;
      })()
    };
  });
  ok('просчёт открылся', !!calc.visitsText, calc.visitsText ? 'карточка заездов есть' : 'нет');
  ok('в просчёте видно 2 выезда (число из карточки)', calc.tripsField === '2',
    'поле: ' + calc.tripsField);
  ok('в просчёте есть разбивка по заездам', !!calc.visitsText,
    calc.visitsText ? calc.visitsText.slice(0, 160) : 'нет карточки заездов');

  // ── 2. Нажимаем «рассчитать» и смотрим параметры сметы ────────────────
  const started = await p.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button'))
      .filter((b) => /рассчитать|собрать смету|пересчитать/i.test(b.textContent || ''));
    if (!btns.length) return null;
    btns[0].click();
    return btns[0].textContent.trim();
  });
  await sleep(7000);

  const est = await p.evaluate(() => {
    const app = window.AsgardRpCalcModal;
    const st = app && app.__stateForTest ? app.__stateForTest() : null;
    return st ? {
      trips: st.estimate && st.estimate.params ? st.estimate.params.trip_count : null,
      visitsWork: (st.estimate && Array.isArray(st.estimate.visits_work))
        ? st.estimate.visits_work.map((v) => ({
          id: v.id, people: v.people, days: v.work_days, src: v.crew_source,
          crew: Array.isArray(v.crew) ? v.crew.map((c) => c.role_code + ':' + c.count).join(',') : null
        })) : null
    } : { noHook: true };
  });
  console.log('  просчёт: ' + JSON.stringify(est).slice(0, 400));
  if (est && est.visitsWork) {
    ok('просчёт получил разрез по заездам из карточки', est.visitsWork.length === 2,
      'заездов: ' + est.visitsWork.length);
    const v1 = est.visitsWork.find((v) => v.id === 'v1');
    const v2 = est.visitsWork.find((v) => v.id === 'v2');
    ok('состав заезда 1 (3 слесаря) доехал до просчёта', !!v1 && /worker:3/.test(v1.crew || ''),
      v1 ? v1.crew : 'нет v1');
    ok('состав заезда 2 (7 слесарей) доехал до просчёта', !!v2 && /worker:7/.test(v2.crew || ''),
      v2 ? v2.crew : 'нет v2');
    ok('люди в заездах разные, а не «все везде»', !!v1 && !!v2 && v1.people !== v2.people,
      (v1 && v1.people) + ' vs ' + (v2 && v2.people));
  } else {
    ok('просчёт получил разрез по заездам из карточки', false, 'тест-хук недоступен');
  }

  // ── 3. Смета на клиенте: тот же движок, что кнопка «Рассчитать» ───────
  // /rp-review/estimate на сервере — это загрузка ФАЙЛА сметы (multipart),
  // а не пересчёт. Считает клиент через AsgardSmeta.recalcAsgardSmeta, ровно
  // как в открытом просчёте. Проверяем тем же путём, что у пользователя.
  const calcTotals = await p.evaluate(() => {
    const st = window.AsgardRpCalcModal.__stateForTest();
    const sm = window.AsgardSmeta;
    if (!st || !sm || typeof sm.recalcAsgardSmeta !== 'function') return null;
    const est = JSON.parse(JSON.stringify(st.estimate || {}));
    const out = sm.recalcAsgardSmeta(est);
    return {
      fot: out.totals ? out.totals.fot : null,
      personShifts: out.totals ? out.totals.person_shifts : null,
      rows: (out.rows || []).length,
      trips: out.params ? out.params.trip_count : null
    };
  });
  console.log('  смета (клиент): ' + JSON.stringify(calcTotals));
  ok('смета считается движком и даёт ФОТ', !!calcTotals && calcTotals.fot > 0,
    calcTotals ? 'ФОТ ' + calcTotals.fot + ' · чел-смен ' + calcTotals.personShifts : 'нет результата');
  ok('в смете то же число выездов, что в карточке', !calcTotals || calcTotals.trips === 2,
    calcTotals ? String(calcTotals.trips) : '—');

  // ── 4. ФОТ по заездам ≠ ФОТ по общей бригаде ──────────────────────────
  // Если бы состав заездов не доехал, смета посчитала бы 2 слесаря за 40 суток
  // = 80 чел-смен. С составом заездов — 3×20 + 7×20 = 200. Разница видна
  // числом, а не на словах.
  ok('ФОТ считается по составу заездов, а не по общей бригаде',
    !calcTotals || (calcTotals.personShifts > 80),
    calcTotals ? 'чел-смен ' + calcTotals.personShifts + ' (общая бригада дала бы 80)' : '—');

  const shotEl = await p.$('.rp-calc-visits');
  if (shotEl) await shotEl.screenshot({ path: path.join(OUT, 'shot-calc-visits.png') });

  ok('нет JS-ошибок', errs.filter((e) => !/favicon|manifest|sw\.js|net::ERR_|401|Failed to load resource/i.test(e)).length === 0,
    errs.slice(0, 2).join(' | '));

  // ── Вернуть клон ──────────────────────────────────────────────────────
  await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = 2199', [snaps['2199']]);
  for (const [id, json] of Object.entries(snaps)) {
    await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2', [json, Number(id)]);
  }
  await b.close();
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message + '\n' + String(e.stack).split('\n').slice(1, 4).join('\n')); process.exit(1); });
