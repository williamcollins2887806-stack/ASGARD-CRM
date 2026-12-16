/**
 * D-457 — HTTP-цепочки контура кассы на КЛОНЕ (:3100).
 *
 * Проверяем роуты (авторизация, валидация, коды ответов), а арифметику
 * хранилища — в tests/cash-contour-sentinel.js. Так видно и «ручка отвечает»,
 * и «в таблицы легло ровно то, что должно».
 *
 * ВАЖНО про `api()`: он берёт токен ТОЛЬКО из `opts.role`, поле `token`
 * игнорирует (см. tests/config.js). Иначе все запросы молча шли бы под ADMIN
 * и RBAC-кейсы падали бы ложно.
 *
 * Запуск: node tests/api/cash-spend-chains.test.js
 * (нужен клон: DB_NAME=asgard_crm_test PORT=3100 node src/index.js)
 */
'use strict';

const { api, getToken, BASE_URL } = require('../config');

const RUN = `D457-${Date.now()}`;
let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  [PASS] ${name}`);
  } else {
    fail++;
    failures.push(`${name}${detail ? ' — ' + detail : ''}`);
    console.log(`  [FAIL] ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function body(res) {
  return res && res.data ? res.data : {};
}

async function main() {
  console.log(`\n=== D-457 cash spend chains @ ${BASE_URL} ===\n`);

  try {
    await getToken('PM');
  } catch (e) {
    console.error('Клон не поднят или логин недоступен:', e.message);
    process.exit(2);
  }
  ok('клон доступен, токены получены', true);

  // ── 1. Единое списание: личная трата ──────────────────────────────
  {
    const res = await api('POST', '/api/cash/spend', {
      role: 'OFFICE_MANAGER',
      body: { kind: 'personal', amount: 500, description: `${RUN} курьеру за доставку` },
    });
    const b = body(res);
    ok('spend personal → 200 и debit_table=cash_expenses',
      res.status === 200 && b.debit_table === 'cash_expenses',
      `status=${res.status} table=${b.debit_table}`);
    ok('spend personal вернул баланс до/после и флаг «свои»',
      typeof b.balance_before === 'number' && typeof b.balance_after === 'number'
      && typeof b.spending_own === 'boolean',
      JSON.stringify({ before: b.balance_before, after: b.balance_after, own: b.spending_own }));
  }

  // ── 2. Валидация: без описания нельзя ─────────────────────────────
  {
    const res = await api('POST', '/api/cash/spend', {
      role: 'OFFICE_MANAGER',
      body: { kind: 'personal', amount: 100 },
    });
    ok('spend без описания → 400 description_required',
      res.status === 400 && body(res).error === 'description_required',
      `status=${res.status} error=${body(res).error}`);
  }

  // ── 3. Валидация: объектная трата без работы ──────────────────────
  {
    const res = await api('POST', '/api/cash/spend', {
      role: 'PM',
      body: { kind: 'work', amount: 1000, description: `${RUN} материалы` },
    });
    ok('spend work без work_id → 400 work_required',
      res.status === 400 && body(res).error === 'work_required',
      `status=${res.status} error=${body(res).error}`);
  }

  // ── 4. Объектная трата с работой ──────────────────────────────────
  let workId = null;
  {
    // /api/works отдаёт { works: [...] }. Берём под ADMIN: у свежего
    // тестового PM работ может не быть, а для проверки маршрутизации
    // «объектная трата → work_expenses» владелец не важен.
    const works = await api('GET', '/api/works?limit=5', { role: 'ADMIN' });
    const wd = works.data || {};
    const rows = Array.isArray(wd) ? wd : (wd.works || wd.rows || wd.items || []);
    workId = rows[0] && rows[0].id;
    ok('есть работа для теста', !!workId, `workId=${workId}`);

    if (workId) {
      const res = await api('POST', '/api/cash/spend', {
        role: 'PM',
        body: { kind: 'work', amount: 700, description: `${RUN} материалы на объект`, work_id: workId },
      });
      const b = body(res);
      ok('spend work → 200 и debit_table=work_expenses',
        res.status === 200 && b.debit_table === 'work_expenses',
        `status=${res.status} table=${b.debit_table}`);
      ok('spend work вернул работу в ответе', b.work && Number(b.work.id) === Number(workId));
    }
  }

  // ── 5. Суточные: сотрудник обязателен ─────────────────────────────
  {
    const res = await api('POST', '/api/cash/spend', {
      role: 'HEAD_TO',
      body: { kind: 'per_diem', amount: 1000, description: `${RUN} суточные` },
    });
    ok('spend per_diem без employee_id → 400 employee_required',
      res.status === 400 && body(res).error === 'employee_required',
      `status=${res.status} error=${body(res).error}`);
  }

  // ── 6. Личная корректировка: причина обязательна ──────────────────
  {
    const res = await api('POST', '/api/cash/my-balance/adjust', {
      role: 'PM',
      body: { amount: 5000 },
    });
    ok('adjust без причины → 400 reason_required',
      res.status === 400 && body(res).error === 'reason_required',
      `status=${res.status} error=${body(res).error}`);
  }

  // ── 7. Личная корректировка + и − ─────────────────────────────────
  {
    const plus = await api('POST', '/api/cash/my-balance/adjust', {
      role: 'PM',
      body: { amount: 12000, reason: `${RUN} остаток на руках на дату запуска` },
    });
    const bp = body(plus);
    ok('adjust +12 000 → 200, баланс вырос',
      plus.status === 200 && bp.ok === true && typeof bp.balance_after === 'number',
      `status=${plus.status} after=${bp.balance_after}`);

    const minus = await api('POST', '/api/cash/my-balance/adjust', {
      role: 'PM',
      body: { amount: -2000, reason: `${RUN} исправление записи` },
    });
    const bm = body(minus);
    ok('adjust −2 000 → 200, баланс уменьшился',
      minus.status === 200 && bm.ok === true
      && Number(bm.balance_after) < Number(bp.balance_after),
      `before=${bp.balance_after} after=${bm.balance_after}`);
  }

  // ── 8. Чужой баланс: PM не может, BUH может ───────────────────────
  {
    const asPm = await api('POST', '/api/cash/my-balance/adjust', {
      role: 'PM',
      body: { amount: 100, reason: `${RUN} попытка чужого`, user_id: 1 },
    });
    ok('PM не может править чужой баланс → 403',
      asPm.status === 403, `status=${asPm.status}`);

    const asBuh = await api('POST', '/api/cash/my-balance/adjust', {
      role: 'BUH',
      body: { amount: 100, reason: `${RUN} помощь при запуске`, user_id: 1 },
    });
    ok('BUH может править баланс сотрудника → 200',
      asBuh.status === 200, `status=${asBuh.status}`);
  }

  // ── 9. Выписка главной кассы ──────────────────────────────────────
  {
    const res = await api('GET', '/api/cash/balance/statement?from=2020-01-01&to=2099-12-31', {
      role: 'BUH',
    });
    const b = body(res);
    ok('balance/statement → 200, слой company_cashbox',
      res.status === 200 && b.layer === 'company_cashbox',
      `status=${res.status} layer=${b.layer}`);
    ok('balance/statement отдаёт итоги периода (не 20 строк)',
      b.summary && typeof b.summary.total_in === 'number'
      && typeof b.summary.total_out === 'number'
      && typeof b.summary.current_balance === 'number',
      JSON.stringify(b.summary));

    const noPeriod = await api('GET', '/api/cash/balance/statement?from=2099-01-01&to=2099-01-02', {
      role: 'BUH',
    });
    const nb = body(noPeriod);
    ok('balance/statement за пустой период → пустой список, но итоги есть',
      noPeriod.status === 200 && Array.isArray(nb.operations) && nb.operations.length === 0
      && !!nb.summary, `ops=${nb.operations && nb.operations.length}`);
  }

  // ── 10. Выписка по подотчётам: фильтры ────────────────────────────
  {
    const res = await api('GET', '/api/cash/company-statement?from=2020-01-01&to=2099-12-31&view=short', {
      role: 'BUH',
    });
    const b = body(res);
    ok('company-statement → 200, слой holder_imprest',
      res.status === 200 && b.layer === 'holder_imprest',
      `status=${res.status} layer=${b.layer}`);
    ok('company-statement отдаёт сводку по людям',
      b.summary && Array.isArray(b.summary.by_holder),
      `holders=${b.summary && b.summary.by_holder && b.summary.by_holder.length}`);

    const filtered = await api('GET',
      '/api/cash/company-statement?from=2020-01-01&to=2099-12-31&roles=OFFICE_MANAGER&view=short',
      { role: 'BUH' });
    const fb = body(filtered);
    const ops = fb.operations || [];
    const allOm = ops.length > 0 && ops.every((op) => op.holder_role === 'OFFICE_MANAGER');
    ok('company-statement фильтр по роли работает (и роль есть в кратком виде)',
      filtered.status === 200 && allOm,
      `ops=${ops.length} allOm=${allOm}`);

    const adj = await api('GET',
      '/api/cash/company-statement?from=2020-01-01&to=2099-12-31&kinds=holder_adjust&view=full',
      { role: 'BUH' });
    const ab = body(adj);
    const onlyAdj = (ab.operations || []).every((op) => op.source === 'holder_adjust');
    ok('company-statement видит личные корректировки (kinds=holder_adjust)',
      adj.status === 200 && onlyAdj && (ab.operations || []).length > 0,
      `ops=${(ab.operations || []).length}`);
  }

  // ── 11. RBAC: сотрудник не видит директорские выписки ─────────────
  {
    const noCashBox = await api('GET', '/api/cash/balance/statement', { role: 'PM' });
    ok('PM не видит выписку кассы компании → 403',
      noCashBox.status === 403, `status=${noCashBox.status}`);

    const noCompany = await api('GET', '/api/cash/company-statement', { role: 'PM' });
    ok('PM не видит выписку по всем подотчётам → 403',
      noCompany.status === 403, `status=${noCompany.status}`);
  }

  // ── 12. Карточка движения ─────────────────────────────────────────
  {
    const adj = await api('GET',
      '/api/cash/company-statement?from=2020-01-01&to=2099-12-31&kinds=holder_adjust&view=full',
      { role: 'BUH' });
    const op = (body(adj).operations || [])[0];
    if (op) {
      const det = await api('GET', `/api/cash/movement/${op.source}/${op.ref_id}`, { role: 'BUH' });
      const db = body(det);
      ok('карточка движения корректировки → 200 и причина на месте',
        det.status === 200 && db.adjustment && db.adjustment.reason,
        `status=${det.status}`);
    } else {
      ok('карточка движения: нет строки для проверки', false, 'operations пусто');
    }

    const bad = await api('GET', '/api/cash/movement/unknown/1', { role: 'BUH' });
    ok('карточка движения с неизвестным kind → 400',
      bad.status === 400, `status=${bad.status}`);
  }

  // ── 13. Корректировка кассы с атрибуцией ──────────────────────────
  {
    const res = await api('POST', '/api/cash/balance/adjust', {
      role: 'BUH',
      body: {
        amount: 5000,
        description: `${RUN} сдача выручки`,
        counterparty_name: 'ИВАНОВ СЕНТИНЕЛ',
      },
    });
    ok('balance/adjust с «кто принёс» → 200',
      res.status === 200 && body(res).success === true,
      `status=${res.status}`);

    const stmt = await api('GET',
      '/api/cash/balance/statement?from=2020-01-01&to=2099-12-31&type=income', { role: 'BUH' });
    const found = (body(stmt).operations || []).find(
      (op) => op.description && op.description.includes(`${RUN} сдача выручки`)
    );
    ok('движение сейфа видно в выписке кассы', !!found,
      found ? 'найдено' : 'не найдено в журнале');
  }

  // ── 14. Excel обеих выписок ───────────────────────────────────────
  {
    const { getToken: gt } = require('../config');
    const buhToken = await gt('BUH');

    const cb = await fetch(`${BASE_URL}/api/cash/balance/statement?from=2020-01-01&to=2099-12-31&format=xlsx`, {
      headers: { Authorization: 'Bearer ' + buhToken },
    });
    const cbBuf = Buffer.from(await cb.arrayBuffer());
    ok('Excel выписки кассы отдаётся (PK-сигнатура)',
      cb.status === 200 && cbBuf[0] === 0x50 && cbBuf[1] === 0x4B,
      `status=${cb.status}`);

    const hb = await fetch(`${BASE_URL}/api/cash/company-statement?from=2020-01-01&to=2099-12-31&format=xlsx`, {
      headers: { Authorization: 'Bearer ' + buhToken },
    });
    const hbBuf = Buffer.from(await hb.arrayBuffer());
    ok('Excel выписки подотчётов отдаётся (PK-сигнатура)',
      hb.status === 200 && hbBuf[0] === 0x50 && hbBuf[1] === 0x4B,
      `status=${hb.status}`);
  }

  // ── 15. Регресс: старые пути живы ─────────────────────────────────
  {
    const my = await api('GET', '/api/cash/my-balance', { role: 'PM' });
    ok('регресс: /cash/my-balance работает и отдаёт own_funds',
      my.status === 200 && typeof body(my).balance === 'number'
      && typeof body(my).own_funds === 'boolean',
      `status=${my.status} own=${body(my).own_funds}`);

    const list = await api('GET', '/api/cash/my', { role: 'PM' });
    ok('регресс: /cash/my работает', list.status === 200, `status=${list.status}`);

    const qe = await api('POST', '/api/cash/quick-expense', {
      role: 'TO',
      body: { expense_type: 'taxi', amount: 100, description: `${RUN} такси (regress)` },
    });
    ok('регресс: quick-expense без аванса больше НЕ падает no_open_request',
      qe.status === 200 && body(qe).ok === true,
      `status=${qe.status} error=${body(qe).error}`);

    const stmt = await api('GET', '/api/cash/statement?from=2020-01-01&to=2099-12-31', { role: 'PM' });
    ok('регресс: персональная выписка /cash/statement работает',
      stmt.status === 200 && !!body(stmt).summary,
      `status=${stmt.status}`);
  }

  console.log(`\n=== ИТОГО: ${pass}/${pass + fail} PASS, ${fail} FAIL ===\n`);
  if (fail) {
    console.log('FAILURES:');
    failures.forEach((f) => console.log(' - ' + f));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('CHAIN CRASH:', e);
  process.exit(2);
});
