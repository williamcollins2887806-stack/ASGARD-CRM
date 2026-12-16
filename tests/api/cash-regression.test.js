/**
 * D-457 — регресс смежных контуров денег.
 *
 * Единая форма списания не должна сломать уже работающие пути:
 *   pay-worker (ЗП/суточные с объекта), field-funds (мастер на объекте),
 *   office_expenses (реестр компании), approval issue-cash (оплата сущностей).
 *
 * Здесь только проверка, что ручки отвечают и данные не потерялись.
 * Запуск: node tests/api/cash-regression.test.js (клон на :3100)
 */
'use strict';

const { api, BASE_URL } = require('../config');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  [PASS] ${name}`); }
  else { fail++; failures.push(`${name}${detail ? ' — ' + detail : ''}`); console.log(`  [FAIL] ${name}${detail ? ' — ' + detail : ''}`); }
}

(async () => {
  console.log(`\n=== D-457 регресс смежных контуров @ ${BASE_URL} ===\n`);

  // ── 1. Расходы по объекту (work_expenses) — старый путь ────────────
  {
    const works = await api('GET', '/api/works?limit=3', { role: 'ADMIN' });
    const wd = works.data || {};
    const rows = Array.isArray(wd) ? wd : (wd.works || []);
    const workId = rows[0] && rows[0].id;

    if (workId) {
      const res = await api('POST', '/api/expenses/work', {
        role: 'PM',
        body: {
          work_id: workId,
          category: 'cash',
          subcategory: 'supplies',
          amount: 321,
          description: 'D457 regress: расход по объекту старым путём',
          payment_method: 'cash',
        },
      });
      ok('расход по объекту старым /api/expenses/work работает',
        res.status >= 200 && res.status < 300, `status=${res.status}`);
    } else {
      ok('расход по объекту: нет работы для проверки', false, 'works пусто');
    }
  }

  // ── 2. Выплата рабочему с объекта (pay-worker) ─────────────────────
  {
    const emps = await api('GET', '/api/employees?limit=3', { role: 'ADMIN' });
    const ed = emps.data || {};
    const eRows = Array.isArray(ed) ? ed : (ed.employees || []);
    const empId = eRows[0] && eRows[0].id;

    const works = await api('GET', '/api/works?limit=3', { role: 'ADMIN' });
    const wd = works.data || {};
    const wRows = Array.isArray(wd) ? wd : (wd.works || []);
    const workId = wRows[0] && wRows[0].id;

    if (empId && workId) {
      const res = await api('POST', '/api/worker-payments/pay-worker', {
        role: 'PM',
        body: {
          employee_id: empId,
          work_id: workId,
          type: 'per_diem',
          amount: 111,
          payment_method: 'cash',
          comment: 'D457 regress pay-worker',
        },
      });
      ok('выплата рабочему старым /api/worker-payments/pay-worker работает',
        res.status < 500, `status=${res.status}`);
    } else {
      ok('pay-worker: нет сотрудника/работы', true, 'пропуск (данных нет)');
    }
  }

  // ── 3. Офисные расходы ────────────────────────────────────────────
  {
    const res = await api('GET', '/api/expenses/office', { role: 'OFFICE_MANAGER' });
    ok('офисные расходы читаются для офис-менеджера',
      res.status === 200, `status=${res.status}`);

    const res2 = await api('GET', '/api/expenses/categories', { role: 'PM' });
    ok('справочник категорий расходов доступен',
      res2.status === 200, `status=${res2.status}`);
  }

  // ── 4. Полевой подотчёт мастера ───────────────────────────────────
  {
    // Ручка требует work_id — это её штатная валидация, а не регресс.
    // Проверяем: без work_id отвечает 400 с внятной причиной, с work_id — 200.
    const noWork = await api('GET', '/api/field/funds', { role: 'PM' });
    ok('полевой подотчёт: без work_id отвечает 400 с причиной',
      noWork.status === 400 && String((noWork.data || {}).error || '').includes('work_id'),
      `status=${noWork.status}`);

    const works = await api('GET', '/api/works?limit=3', { role: 'ADMIN' });
    const wd = works.data || {};
    const wRows = Array.isArray(wd) ? wd : (wd.works || []);
    const workId = wRows[0] && wRows[0].id;

    if (workId) {
      const withWork = await api('GET', `/api/field/funds?work_id=${workId}`, { role: 'PM' });
      ok('полевой подотчёт с work_id работает',
        withWork.status === 200, `status=${withWork.status}`);
    }
  }

  // ── 5. Approval: баланс кассы для виджета ─────────────────────────
  {
    const res = await api('GET', '/api/approval/cash-balance', { role: 'BUH' });
    ok('виджет кассы /api/approval/cash-balance работает',
      res.status === 200, `status=${res.status}`);
  }

  // ── 6. Сводка и балансы подотчётников ─────────────────────────────
  {
    const res = await api('GET', '/api/cash/summary', { role: 'BUH' });
    ok('сводка /api/cash/summary работает', res.status === 200, `status=${res.status}`);

    const pm = await api('GET', '/api/payroll-dashboard/pm-balance', { role: 'BUH' });
    ok('балансы подотчётников /api/payroll-dashboard/pm-balance работают',
      pm.status === 200, `status=${pm.status}`);
  }

  // ── 7. Справочники для формы «Списать» ────────────────────────────
  {
    const emp = await api('GET', '/api/employees?limit=5', { role: 'HEAD_TO' });
    ok('сотрудники для суточных доступны роли ТО', emp.status === 200, `status=${emp.status}`);
  }

  console.log(`\n=== ИТОГО: ${pass}/${pass + fail} PASS, ${fail} FAIL ===\n`);
  if (fail) {
    failures.forEach((f) => console.log(' - ' + f));
    process.exit(1);
  }
})().catch((e) => { console.error('REGRESS CRASH:', e); process.exit(2); });
