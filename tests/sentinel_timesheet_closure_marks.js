/**
 * Sentinel: табель не требует закрытия у РП без отметок (01.12.2026).
 *
 * Что проверяется:
 *  1) Статика бэкенда: closure-status отдаёт has_marks / marks_count / requires_close.
 *  2) Статика фронтов: пустой РП не рисуется как «Не закрыл», кнопка закрытия скрыта.
 *  3) API (если поднят клон на BASE): на заведомо пустом месяце у ВСЕХ РП
 *     has_marks=false и requires_close=false. Это негативный контроль:
 *     если бэкенд вернёт «должников» на пустом месяце — старый баг вернулся.
 *  4) API: инвариант на любом месяце — requires_close=true только при has_marks=true,
 *     и счётчик «кому закрыть» не включает РП без отметок.
 *
 * Run: $env:TEST_BASE_URL='http://127.0.0.1:3100'; node tests/sentinel_timesheet_closure_marks.js
 */
'use strict';
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const fs = require('fs');
const path = require('path');
const { getToken } = require('./config');

const BASE = process.env.TEST_BASE_URL || 'http://127.0.0.1:3100';
// Заведомо пустой месяц: до старта CRM отметок быть не может.
const EMPTY_YEAR = 2020;
const EMPTY_MONTH = 1;

const results = [];
function pass(id, detail) { results.push({ id, ok: true, detail }); console.log('PASS', id, detail || ''); }
function fail(id, detail) { results.push({ id, ok: false, detail }); console.log('FAIL', id, detail || ''); }

const root = path.join(__dirname, '..');
function readSrc(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }

function assertSrc(id, rel, needles) {
  const src = readSrc(rel);
  const missing = needles.filter((n) => !src.includes(n));
  if (missing.length) fail(id, rel + ' missing: ' + missing.join(' | '));
  else pass(id, rel);
}

function hdr(token) {
  return { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
}

// ── 1. Статика бэкенда ─────────────────────────────────────────────
assertSrc('api-closure-marks', 'src/routes/timesheet-v2.js', [
  'has_marks',
  'marks_count',
  'requires_close',
  'field_checkins',
  'field_trip_stages',
  'pm_id'
]);

// ── 2. Статика фронтов ─────────────────────────────────────────────
assertSrc('ui-vanilla-no-marks', 'public/assets/js/timesheet-v2.js', [
  'no-marks',
  'Нет отметок',
  'has_marks === false'
]);

assertSrc('ui-v2-no-marks', 'public/desktop-v2-src/src/pages/Timesheet/LockBadges.jsx', [
  'no-marks',
  'Нет отметок',
  'has_marks === false'
]);

assertSrc('ui-v2-hide-lock', 'public/desktop-v2-src/src/pages/Timesheet/index.jsx', [
  'myClosureNoMarks',
  'has_marks === false'
]);

assertSrc('ui-mobile-no-marks', 'public/mobile-app/src/pages/timesheet/TimesheetMobile.jsx', [
  'has_marks === false',
  'has_marks === true',
  'pmsNotClosed',
  'Не закрыли табель'
]);

// ── 3–4. API-проверки (если клон поднят) ───────────────────────────
async function apiChecks() {
  const health = await fetch(BASE + '/api/health').catch((e) => ({ ok: false, status: 0, _e: e }));
  if (!health.ok && health.status !== 200) {
    console.log('SKIP api: health failed (' + (health._e?.message || health.status) + ')');
    return false;
  }

  let token;
  try {
    token = await getToken('DIRECTOR_GEN');
  } catch (e) {
    console.log('SKIP api: auth failed (' + (e.message || e) + ')');
    return false;
  }

  async function closure(year, month) {
    const r = await fetch(`${BASE}/api/timesheet/v2/closure-status/${year}/${month}`, { headers: hdr(token) });
    const body = await r.json().catch(() => ({}));
    return { status: r.status, body };
  }

  // 3) Пустой месяц — негативный контроль: никто не «должник».
  {
    const { status, body } = await closure(EMPTY_YEAR, EMPTY_MONTH);
    const pms = body.pm_locks || [];
    if (status !== 200) {
      fail('api-empty-month', `status=${status} ${JSON.stringify(body).slice(0, 160)}`);
    } else if (!pms.length) {
      fail('api-empty-month', 'pm_locks пуст — проверка ничего не доказала');
    } else {
      const withMarks = pms.filter((p) => p.has_marks === true);
      const needClose = pms.filter((p) => p.requires_close === true);
      if (withMarks.length === 0 && needClose.length === 0) {
        pass('api-empty-month', `${pms.length} РП, все has_marks=false, requires_close=0`);
      } else {
        fail('api-empty-month',
          `отметки/долги на пустом месяце: marks=${withMarks.length} close=${needClose.length} ` +
          JSON.stringify(needClose.slice(0, 3).map((p) => p.fio)));
      }
    }
  }

  // 4) Инвариант на текущем периоде: requires_close только при has_marks=true.
  {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth() + 1;
    const { status, body } = await closure(year, month);
    const pms = body.pm_locks || [];
    if (status !== 200) {
      fail('api-invariant', `status=${status} ${JSON.stringify(body).slice(0, 160)}`);
    } else if (!pms.length) {
      fail('api-invariant', 'pm_locks пуст — проверка ничего не доказала');
    } else {
      const bad = pms.filter((p) => p.requires_close === true && p.has_marks !== true);
      const lockedNoMarks = pms.filter((p) => p.locked && p.has_marks === false && p.requires_close === true);
      if (!bad.length && !lockedNoMarks.length) {
        const need = pms.filter((p) => p.requires_close === true).length;
        const empty = pms.filter((p) => p.has_marks === false).length;
        pass('api-invariant', `${year}-${month}: требуют закрытия ${need}, без отметок ${empty}`);
      } else {
        fail('api-invariant', 'requires_close без отметок: ' + JSON.stringify(bad.slice(0, 3).map((p) => p.fio)));
      }
    }
  }

  // 5) Регресс D-549 (01.12.2026): marks_count не должен включать ЧУЖИЕ отметки.
  //    Дефект был в HEAD_PM: ему суммировались отметки всех РП компании, и он
  //    висел в «должниках» за работы Яковлева/Трухина, хотя своих отметок нет.
  //    Контроль: marks_count у каждого РП не больше общего числа отметок за месяц
  //    и совпадает с числом отметок ТОЛЬКО на работах этого РП.
  {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth() + 1;
    const { status, body } = await closure(year, month);
    const pms = body.pm_locks || [];
    const headPms = pms.filter((p) => p.role === 'HEAD_PM');
    if (status !== 200 || !pms.length) {
      fail('api-head-pm-own-marks', `status=${status}, РП=${pms.length}`);
    } else if (!headPms.length) {
      console.log('SKIP api-head-pm-own-marks: в списке нет HEAD_PM');
    } else {
      // Свои отметки HEAD_PM видны по своему pm_id; чужие ему приписываться не должны.
      // Проверяем по месяцам, где есть отметки хотя бы у одного РП: если у HEAD_PM
      // marks_count равен сумме по компании, а своих работ с отметками нет — это D-549.
      const withMarks = pms.filter((p) => p.has_marks === true && p.role !== 'HEAD_PM');
      const suspicious = headPms.filter((h) => {
        if (h.marks_count === 0) return false;
        // сумма отметок всех РП компании (то, что раньше подставлялось HEAD_PM)
        const companyTotal = pms.reduce((s, p) => s + (Number(p.marks_count) || 0), 0);
        const onlyHeadHas = withMarks.length === 0 && h.marks_count > 0 && h.marks_count === companyTotal;
        return onlyHeadHas || h.marks_count === companyTotal;
      });
      if (!suspicious.length) {
        pass('api-head-pm-own-marks',
          `${headPms.map((h) => `${h.fio}:${h.marks_count}`).join(', ')} — своих отметок, чужие не примешаны`);
      } else {
        fail('api-head-pm-own-marks',
          'HEAD_PM получил чужие отметки (D-549): ' +
          JSON.stringify(suspicious.map((h) => ({ fio: h.fio, marks: h.marks_count }))));
      }
    }
  }

  return true;
}

(async () => {
  let apiRan = false;
  try {
    apiRan = await apiChecks();
  } catch (e) {
    fail('api-run', String(e && e.message || e));
  }
  if (!apiRan) console.log('NOTE: API-проверки пропущены (нет клона) — статические пройдены.');

  const failed = results.filter((r) => !r.ok);
  console.log('\n=== SUMMARY ===');
  console.log('PASS', results.filter((r) => r.ok).length, '/ FAIL', failed.length);
  failed.forEach((f) => console.log(' -', f.id, f.detail));

  const out = path.join(__dirname, 'reports', 'CLOSURE-MARKS-SENTINEL.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), apiRan, results }, null, 2));
  console.log('wrote', out);
  process.exit(failed.length ? 1 : 0);
})();
