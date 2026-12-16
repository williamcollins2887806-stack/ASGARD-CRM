#!/usr/bin/env node
'use strict';

/**
 * Этап 8 — план бригады и МТР: edit_plan / edit_mtr / remove_mtr.
 *
 * Дефект 24.11.2026: `edit_mtr` и `remove_mtr` искали строку только в
 * `state.mtr` → `state.mtr_suggestions`. Просчёт кладёт перечень в
 * `asgard_smeta.mtr`, поэтому на реальной сессии инструменты отвечали
 * «строки МТР нет», хотя строка есть. Тот же класс, что `make_excel('mtr')`.
 *
 * Доказываем:
 *  1. edit_plan: все 4 поля (max_crews, period_days, shifts_per_day, date_window).
 *  2. edit_plan: русские синонимы.
 *  3. edit_plan: отказы (неизвестное поле, отрицательное число, бригад < 1).
 *  4. МТР-резолвер находит строку в asgard_smeta.mtr.
 *  5. МТР-резолвер находит строку в mtr_suggestions.
 *  6. Нет строки → отказ со списком имеющихся.
 *  7. remove_mtr помечает, а не удаляет физически.
 *
 * Запуск: node tests/mimir-plan-mtr.test.js
 * БД не нужна: подставляем фейковый db с loadStage/saveStage.
 */

const assert = require('assert');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const tools = require(path.join(__dirname, '..', 'src', 'services', 'mimir-agent-tools'));
const stageSvc = require(path.join(__dirname, '..', 'src', 'services', 'mimir-tender-stages'));

const USER = { id: 1, role: 'HEAD_TO', name: 'Тест' };

/** Фейковая БД: держит одно состояние сессии в памяти. */
function makeDb(initialState) {
  const store = { state: JSON.parse(JSON.stringify(initialState)), version: 1 };
  return {
    store,
    async query(sql, params) {
      const q = String(sql);

      // ── UPDATE (saveStage) ──────────────────────────────────────────────
      // `saveStage` делает UPDATE ... RETURNING и читает rows[0]. Без этой
      // ветки rows[0] === undefined и всё падает на «reading 'stage'».
      // Параметры: [sessionUid, nextStage, nextStateJson].
      if (/^\s*UPDATE\s+tkp_quick_sessions/i.test(q)) {
        const nextStage = params && params[1];
        let nextState = store.state;
        try {
          if (params && params[2]) nextState = JSON.parse(params[2]);
        } catch (_) { /* оставляем как было */ }
        store.state = nextState;
        store.version += 1;
        return {
          rows: [{ stage: nextStage, stage_state: nextState, stage_version: store.version }]
        };
      }

      // ── SELECT loadStage (без author_id и estimate_draft) ───────────────
      if (/FROM tkp_quick_sessions/.test(q) && /SELECT session_uid, tender_id, stage/.test(q)) {
        return {
          rows: [{
            session_uid: 'test-session',
            tender_id: null,
            stage: store.state.stage || 'calc_plan',
            stage_version: store.version,
            stage_state: store.state
          }]
        };
      }

      // ── SELECT проверки владельца (author_id) ──────────────────────────
      if (/FROM tkp_quick_sessions/.test(q)) {
        return {
          rows: [{
            session_uid: 'test-session',
            author_id: 1,
            tender_id: null,
            stage: store.state.stage || 'calc_plan',
            stage_version: store.version,
            stage_state: store.state
          }]
        };
      }
      return { rows: [] };
    }
  };
}

const BASE = {
  stage: 'calc_plan',
  v: 1,
  positions: [{ id: 'p1', name: 'Работа', volume: 1, unit: 'шт' }],
  calc_plan: { max_crews: 2, period_days: 5, shifts_per_day: 1, date_window: 'март 2027' },
  asgard_smeta: {
    mtr: [
      { id: 'm1', name: 'АВД 500', qty: 2, unit: 'шт', price: 100000, total: 200000 },
      { id: 'm2', name: 'Насос Яртек', qty: 1, unit: 'шт', price: 50000, total: 50000 }
    ]
  }
};

let pass = 0;
let fail = 0;
const bad = [];

async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log('PASS ' + name);
  } catch (e) {
    fail += 1;
    bad.push(name + ' — ' + e.message);
    console.log('FAIL ' + name + ' — ' + e.message);
  }
}

function parse(r) { try { return JSON.parse(r); } catch (_) { return r; } }

(async () => {
  console.log('=== 1. EDIT_PLAN: ВСЕ 4 ПОЛЯ ===');

  const planCases = [
    ['max_crews', 5],
    ['period_days', 12],
    ['shifts_per_day', 3],
    ['date_window', 'апрель 2027']
  ];
  for (const [field, value] of planCases) {
    await check('edit_plan: ' + field + ' = ' + JSON.stringify(value), async () => {
      const db = makeDb(BASE);
      const r = await tools.executeTool(db, USER, 'edit_plan', {
        session_uid: 'test-session', patch: { [field]: value }
      });
      const p = parse(r);
      assert.ok(p && p.ok, 'не ok: ' + String(r).slice(0, 100));
      const plan = db.store.state.calc_plan;
      const got = plan[field];
      const same = (typeof value === 'number') ? Number(got) === value : String(got) === String(value);
      assert.ok(same, 'поле не применилось: ' + JSON.stringify(got));
    });
  }

  console.log('\n=== 2. EDIT_PLAN: РУССКИЕ СИНОНИМЫ ===');
  const aliasCases = [
    ['бригады', 4, 'max_crews'],
    ['срок', 9, 'period_days'],
    ['смены', 2, 'shifts_per_day'],
    ['даты', 'май 2027', 'date_window']
  ];
  for (const [alias, value, field] of aliasCases) {
    await check('edit_plan: «' + alias + '» → ' + field, async () => {
      const db = makeDb(BASE);
      const r = await tools.executeTool(db, USER, 'edit_plan', {
        session_uid: 'test-session', patch: { [alias]: value }
      });
      const p = parse(r);
      assert.ok(p && p.ok, 'не ok: ' + String(r).slice(0, 100));
      const got = db.store.state.calc_plan[field];
      const same = (typeof value === 'number') ? Number(got) === value : String(got) === String(value);
      assert.ok(same, alias + ' не перевёлся: ' + JSON.stringify(got));
    });
  }

  console.log('\n=== 3. EDIT_PLAN: ОТКАЗЫ ===');
  await check('неизвестное поле → отказ со списком', async () => {
    const db = makeDb(BASE);
    const r = await tools.executeTool(db, USER, 'edit_plan', {
      session_uid: 'test-session', patch: { чушь: 1 }
    });
    assert.ok(typeof r === 'string' && /не удалось/.test(r), String(r).slice(0, 90));
    assert.ok(/можно:/i.test(r), 'нет списка допустимых: ' + r);
  });

  await check('пустой патч → отказ', async () => {
    const db = makeDb(BASE);
    const r = await tools.executeTool(db, USER, 'edit_plan', { session_uid: 'test-session', patch: {} });
    assert.ok(typeof r === 'string' && /пустой/.test(r), String(r).slice(0, 90));
  });

  await check('бригад < 1 → отказ', async () => {
    const db = makeDb(BASE);
    const r = await tools.executeTool(db, USER, 'edit_plan', {
      session_uid: 'test-session', patch: { max_crews: 0 }
    });
    assert.ok(typeof r === 'string' && /минимум 1/.test(r), String(r).slice(0, 90));
  });

  console.log('\n=== 4. EDIT_MTR: СТРОКА В asgard_smeta.mtr (регресс) ===');
  await check('находит строку в asgard_smeta.mtr', async () => {
    const db = makeDb(BASE);
    const r = await tools.executeTool(db, USER, 'edit_mtr', {
      session_uid: 'test-session', mtr_id: 'm1', patch: { qty: 5 }
    });
    const p = parse(r);
    assert.ok(p && p.ok, 'не нашёл строку: ' + String(r).slice(0, 120));
    const row = db.store.state.asgard_smeta.mtr.find((x) => x.id === 'm1');
    assert.strictEqual(Number(row.qty), 5, 'qty не применился');
    assert.strictEqual(Number(row.total), 500000, 'сумма не пересчиталась: ' + row.total);
  });

  await check('правит цену и пересчитывает сумму', async () => {
    const db = makeDb(BASE);
    const r = await tools.executeTool(db, USER, 'edit_mtr', {
      session_uid: 'test-session', mtr_id: 'm2', patch: { price: 75000 }
    });
    const p = parse(r);
    assert.ok(p && p.ok, String(r).slice(0, 100));
    const row = db.store.state.asgard_smeta.mtr.find((x) => x.id === 'm2');
    assert.strictEqual(Number(row.price), 75000);
    assert.strictEqual(Number(row.total), 75000, 'сумма = ' + row.total);
  });

  await check('русские ключи патча МТР', async () => {
    const db = makeDb(BASE);
    const r = await tools.executeTool(db, USER, 'edit_mtr', {
      session_uid: 'test-session', mtr_id: 'm1', patch: { количество: 3, цена: 1000 }
    });
    const p = parse(r);
    assert.ok(p && p.ok, String(r).slice(0, 100));
    const row = db.store.state.asgard_smeta.mtr.find((x) => x.id === 'm1');
    assert.strictEqual(Number(row.qty), 3);
    assert.strictEqual(Number(row.price), 1000);
  });

  console.log('\n=== 5. EDIT_MTR: СТРОКА В mtr_suggestions ===');
  await check('находит строку в mtr_suggestions', async () => {
    const st = JSON.parse(JSON.stringify(BASE));
    delete st.asgard_smeta;
    st.mtr_suggestions = [{ id: 's1', name: 'Шланг', qty: 1, unit: 'компл', price: 10000 }];
    const db = makeDb(st);
    const r = await tools.executeTool(db, USER, 'edit_mtr', {
      session_uid: 'test-session', mtr_id: 's1', patch: { qty: 4 }
    });
    const p = parse(r);
    assert.ok(p && p.ok, String(r).slice(0, 120));
  });

  console.log('\n=== 6. ОТКАЗЫ ПО МТР ===');
  await check('нет строки → отказ со списком имеющихся', async () => {
    const db = makeDb(BASE);
    const r = await tools.executeTool(db, USER, 'edit_mtr', {
      session_uid: 'test-session', mtr_id: 'нет-такой', patch: { qty: 1 }
    });
    assert.ok(typeof r === 'string' && /нет/.test(r), String(r).slice(0, 90));
    assert.ok(/Есть:/.test(r), 'нет списка имеющихся: ' + r);
  });

  await check('отрицательное количество → отказ', async () => {
    const db = makeDb(BASE);
    const r = await tools.executeTool(db, USER, 'edit_mtr', {
      session_uid: 'test-session', mtr_id: 'm1', patch: { qty: -5 }
    });
    assert.ok(typeof r === 'string' && /количество/.test(r), String(r).slice(0, 90));
  });

  console.log('\n=== 7. REMOVE_MTR: ПОМЕЧАЕТ, А НЕ УДАЛЯЕТ ===');
  await check('remove_mtr ставит removed_by_rp', async () => {
    const db = makeDb(BASE);
    const r = await tools.executeTool(db, USER, 'remove_mtr', {
      session_uid: 'test-session', mtr_id: 'm1'
    });
    const p = parse(r);
    assert.ok(p && p.ok, String(r).slice(0, 120));
    const row = db.store.state.asgard_smeta.mtr.find((x) => x.id === 'm1');
    assert.ok(row, 'строка физически удалена — история потеряна');
    assert.strictEqual(row.removed_by_rp, true, 'нет пометки removed_by_rp');
    assert.ok(row.removed_at, 'нет removed_at');
  });

  await check('remove_mtr: строки нет → отказ', async () => {
    const db = makeDb(BASE);
    const r = await tools.executeTool(db, USER, 'remove_mtr', {
      session_uid: 'test-session', mtr_id: 'нет'
    });
    assert.ok(typeof r === 'string' && /нет/.test(r), String(r).slice(0, 90));
  });

  console.log('\nИТОГО: ' + pass + ' PASS / ' + fail + ' FAIL');
  if (fail) {
    console.log('Провалы:');
    bad.forEach((b) => console.log(' - ' + b));
    process.exit(1);
  }
  console.log('OK');
})();
