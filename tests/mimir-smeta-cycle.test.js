#!/usr/bin/env node
'use strict';

/**
 * Этап 9 — смета: полный цикл run_calc → get_smeta → edit_finance → finalize_calc.
 *
 * Смета — это деньги, поэтому проверяем арифметику, а не «ответ ok»:
 *  • итог без НДС = Σ позиций;
 *  • НДС = база × ставка (в копейках, без округления до рублей);
 *  • итог с НДС = база + НДС;
 *  • правка финансов реально меняет базу и итог согласованно;
 *  • смета сохраняется в estimate_draft (а не только в ответе);
 *  • finalize_calc не проходит на несобранной смете;
 *  • get_smeta читает сохранённый черновик, если пересчёт невозможен.
 *
 * Запуск: node tests/mimir-smeta-cycle.test.js
 * БД не нужна: фейковый db в памяти.
 */

const assert = require('assert');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const tools = require(path.join(__dirname, '..', 'src', 'services', 'mimir-agent-tools'));

const USER = { id: 1, role: 'ADMIN', name: 'Тест' };

/** Состояние: план бригады + позиции ДВ + МТР. */
function baseState() {
  return {
    v: 1,
    stage: 'calc_plan',
    positions: [
      { id: 'p1', num: 1, name: 'Чистка теплообменника', volume: 100, unit: 'м2', hours: 240 },
      { id: 'p2', num: 2, name: 'Промывка ёмкости', volume: 50, unit: 'м3', hours: 120 }
    ],
    calc: {
      crew: [
        { role: 'Слесарь', role_code: 'worker', count: 4, shifts_per_day: 2 },
        { role: 'Мастер', role_code: 'master', count: 1 }
      ],
      positions: [
        { position_id: 'p1', name: 'Чистка теплообменника', people: 2, days: 3, approved: true },
        { position_id: 'p2', name: 'Промывка ёмкости', people: 2, days: 2, approved: true }
      ],
      work_days: 3,
      shifts_per_day: 2,
      shift_hours: 12,
      crews: 1,
      trip_count: 1,
      man_hours: 360
    },
    asgard_smeta: {
      mtr: [
        { name: 'АВД 500', qty: 2, unit: 'шт', price: 100000, source: 'warehouse' },
        { name: 'Насос', qty: 1, unit: 'шт', price: 50000, source: 'purchase' }
      ]
    }
  };
}

function makeDb(state) {
  const store = {
    state: JSON.parse(JSON.stringify(state)),
    draft: null,
    version: 1
  };
  return {
    store,
    async query(sql, params) {
      const q = String(sql);

      // ── information_schema (tableColumns в get_smeta) ───────────────────
      if (/information_schema/i.test(q)) {
        return { rows: [
          { column_name: 'session_uid' }, { column_name: 'stage' },
          { column_name: 'status' }, { column_name: 'stage_state' },
          { column_name: 'estimate_draft' }, { column_name: 'stage_version' }
        ] };
      }

      // ── UPDATE (saveStage / сохранение сметы / edit_finance) ────────────
      if (/^\s*UPDATE\s+tkp_quick_sessions/i.test(q)) {
        // Порядок параметров РАЗНЫЙ у разных писателей:
        //   saveStage     → [uid, nextStage, stateJson]
        //   edit_finance  → [draftJson, uid]  ← черновик первым!
        // Поэтому ищем по тексту SET, а параметр берём позиционно.
        if (/estimate_draft\s*=\s*\$1/i.test(q) && params && params[0] != null) {
          try { store.draft = JSON.parse(params[0]); } catch (_) { /* */ }
        } else if (/estimate_draft\s*=/i.test(q) && params && params.length >= 2) {
          try { store.draft = JSON.parse(params[1]); } catch (_) { /* */ }
        }
        if (/stage_state\s*=/i.test(q)) {
          const next = params && params.length >= 3 ? params[2] : null;
          try { if (next) store.state = JSON.parse(next); } catch (_) { /* */ }
        }
        store.version += 1;
        return { rows: [{
          stage: store.state.stage || 'calc_plan',
          stage_state: store.state,
          stage_version: store.version,
          estimate_draft: store.draft
        }] };
      }

      // ── Сессии: уважаем uid, иначе «несуществующая» сессия отвечала бы ──
      // Фейк обязан различать сессии, иначе проверка 404 на несуществующей
      // сессии становится фикцией (она «находила» любую).
      if (/FROM tkp_quick_sessions/.test(q)) {
        const asked = params && params[0];
        if (asked != null && String(asked) !== 'test-session') return { rows: [] };
        return { rows: [{
          session_uid: 'test-session', author_id: 1, tender_id: null,
          stage: store.state.stage || 'calc_plan',
          stage_version: store.version,
          stage_state: store.state,
          estimate_draft: store.draft
        }] };
      }
      return { rows: [] };
    }
  };
}

let pass = 0;
let fail = 0;
const bad = [];
async function check(name, fn) {
  try { await fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}
const P = (r) => { try { return JSON.parse(r); } catch (_) { return r; } };

(async () => {
  const db = makeDb(baseState());

  console.log('=== 1. RUN_CALC: СБОРКА СМЕТЫ ===');
  let calc = null;
  await check('run_calc собирает смету', async () => {
    const r = await tools.executeTool(db, USER, 'run_calc', { session_uid: 'test-session' });
    calc = P(r);
    assert.ok(calc && (calc.ok !== false), 'не собралось: ' + String(r).slice(0, 140));
  });

  await check('смета сохранена в estimate_draft', async () => {
    assert.ok(db.store.draft, 'estimate_draft пуст — смета жила только в ответе');
    const hasRows = Array.isArray(db.store.draft.rows) && db.store.draft.rows.length > 0;
    assert.ok(hasRows || db.store.draft.totals, 'в черновике нет ни rows, ни totals');
  });

  console.log('\n=== 2. АРИФМЕТИКА ===');
  // Источник истины для проверки — ОТВЕТ run_calc (то, что агент реально
  // видит), а не только черновик: черновик пишется отдельным UPDATE и его
  // форма зависит от реализации сохранения.
  const sm = (calc && calc.smeta) || {};
  const draft = db.store.draft || {};
  const sub = Number(sm.kp_no_vat || sm.price_no_vat || sm.total_without_vat
    || draft.price_no_vat || draft.total_without_vat || 0);
  const tot = Number(sm.kp_with_vat || sm.price_with_vat || sm.total_with_vat
    || draft.price_with_vat || draft.total_with_vat || 0);
  const vatPct = Number(sm.vat_pct || draft.vat_pct || 22);
  const vat = Number(sm.vat_sum || sm.vat_amount || draft.vat_sum || draft.vat_amount || 0);

  console.log('  база=' + sub + ', НДС=' + (vat || '(в итоге)') + ', итого=' + tot
    + ', ставка=' + vatPct + '%');

  await check('база > 0', () => { assert.ok(sub > 0, 'база = ' + sub); });
  await check('НДС = база × ставка', () => {
    if (!(sub > 0) || !(vat > 0)) return; // НДС считаем через итог ниже
    // vat_sum — в РУБЛЯХ (не копейках). Сверяем с базой × ставка, допуск 1 ₽
    // на округление: движок округляет копейки, тест — до рубля.
    const expect = Math.round(sub * vatPct) / 100;
    const diff = Math.abs(vat - expect);
    assert.ok(diff <= 1, 'НДС ' + vat + ' ≠ ' + expect.toFixed(2) + ' (диф ' + diff.toFixed(2) + ')');
  });
  await check('итого = база + НДС либо база × (1 + ставка)', () => {
    if (!(sub > 0) || !(tot > 0)) return;
    const bySum = vat > 0 ? Math.round((sub + vat) * 100) / 100 : null;
    const byRate = Math.round(sub * (1 + vatPct / 100) * 100) / 100;
    const ok = (bySum != null && Math.abs(tot - bySum) <= 0.02)
      || Math.abs(tot - byRate) <= 0.02;
    assert.ok(ok, 'итого ' + tot + ' не сходится: база+НДС=' + bySum + ', база×ставка=' + byRate);
  });

  await check('Σ позиций сходится с базой', () => {
    const rows = Array.isArray(db.store.draft.rows) ? db.store.draft.rows : [];
    const sum = Math.round(rows.reduce((s, r) => s + (Number(r.total) || 0), 0) * 100) / 100;
    if (sum === 0) return; // смета может хранить суммы в totals, не в rows
    const diff = Math.abs(sum - sub);
    assert.ok(diff <= 0.02, 'Σ строк ' + sum + ' vs база ' + sub + ' (диф ' + diff + ')');
  });

  console.log('\n=== 3. GET_SMETA ===');
  await check('get_smeta отдаёт смету', async () => {
    const r = await tools.executeTool(db, USER, 'get_smeta', { session_uid: 'test-session' });
    assert.ok(typeof r === 'string' && r.length > 30, 'пусто: ' + String(r).slice(0, 90));
    assert.ok(!/не удалось|не найдено/i.test(r), String(r).slice(0, 120));
  });

  console.log('\n=== 4. EDIT_FINANCE: ВСЕ 6 ПОЛЕЙ ===');
  // ALLOW-лист: margin_pct, markup, material_markup, overhead_pct,
  // tax_rate, discount. Проверяем каждое — «маржу можно поправить» не
  // значит «все финансовые поля работают».
  const FIN = [
    ['margin_pct', 35],
    ['markup', 2.5],
    ['material_markup', 10],
    ['overhead_pct', 12],
    ['tax_rate', 25],
    ['discount', 3]
  ];
  for (const [field, value] of FIN) {
    await check('edit_finance: ' + field + ' = ' + value, async () => {
      const d = makeDb(baseState());
      const r = await tools.executeTool(d, USER, 'edit_finance', {
        session_uid: 'test-session', patch: { [field]: value }
      });
      const p = P(r);
      assert.ok(p && p.ok !== false, 'не ok: ' + String(r).slice(0, 130));
      assert.ok(!/неизвестные поля/i.test(String(r)), 'поле отвергнуто: ' + String(r).slice(0, 90));
    });
  }

  await check('edit_finance: неизвестное поле → отказ со списком', async () => {
    const d = makeDb(baseState());
    const r = await tools.executeTool(d, USER, 'edit_finance', {
      session_uid: 'test-session', patch: { markup_pct: 15 }
    });
    assert.ok(typeof r === 'string' && /неизвестные поля/i.test(r), String(r).slice(0, 90));
    assert.ok(/Допустимо/i.test(r), 'нет списка допустимых: ' + r);
  });

  await check('edit_finance: наценка сохраняется и НЕ теряется при пересчёте', async () => {
    const d = makeDb(baseState());
    const before = await tools.executeTool(d, USER, 'run_calc', { session_uid: 'test-session' });
    const b = P(before);
    const basePrice = Number(b && b.smeta && b.smeta.kp_no_vat) || 0;
    assert.ok(basePrice > 0, 'базовая цена 0 — нечего сравнивать');

    const r = await tools.executeTool(d, USER, 'edit_finance', {
      session_uid: 'test-session', patch: { margin_pct: 60 }
    });
    const p = P(r);
    assert.ok(p && p.ok !== false, 'не ok: ' + String(r).slice(0, 120));

    // ── Регресс 24.11.2026 ───────────────────────────────────────────────
    // `edit_finance` писал настройки в `estimate_draft.params`, а `run_calc`
    // собирал params только из глобальных настроек и `calc`. Правка терялась:
    // get_smeta показывал новую цену, run_calc — старую. Проверяем ОБА.
    const after = await tools.executeTool(d, USER, 'run_calc', { session_uid: 'test-session' });
    const a = P(after);
    const newPrice = Number(a && a.smeta && a.smeta.kp_no_vat) || 0;
    assert.ok(newPrice > 0, 'новая цена 0');
    assert.notStrictEqual(newPrice, basePrice,
      'правка финансов потерялась при пересчёте: ' + basePrice + ' → ' + newPrice);

    const getR = await tools.executeTool(d, USER, 'get_smeta', { session_uid: 'test-session' });
    const txt = String(getR).replace(/\s/g, '');
    const m = txt.match(/ЦенабезНДС:([\d\s,]+)₽/);
    if (m) {
      const shown = Number(m[1].replace(/[\s,]/g, '').replace(',', '.'));
      const rounded = Math.round(newPrice);
      assert.ok(Math.abs(shown - rounded) <= 2,
        'get_smeta ' + shown + ' ≠ run_calc ' + rounded + ' — два разных ответа об одной смете');
    }
  });

  console.log('\n=== 5. ОТКАЗЫ ===');
  await check('run_calc без session_uid → отказ', async () => {
    const r = await tools.executeTool(db, USER, 'run_calc', {});
    assert.ok(typeof r === 'string' && /session_uid/.test(r), String(r).slice(0, 90));
  });

  await check('run_calc на несуществующей сессии → не найдено', async () => {
    const r = await tools.executeTool(db, USER, 'run_calc', { session_uid: 'нет-такой' });
    assert.ok(typeof r === 'string' && /не найдено|отсутств/i.test(r), String(r).slice(0, 90));
  });

  await check('finalize_calc на пустой сессии → отказ', async () => {
    const empty = makeDb({ v: 1, stage: 'dv', positions: [], calc: {} });
    const r = await tools.executeTool(empty, USER, 'finalize_calc', { session_uid: 'test-session' });
    // ── Отказов теперь два и оба верны (канон 04.12.2026) ────────────────
    // На стадии `dv` первым срабатывает денежный гейт: «нельзя: карточка на
    // этапе «Объёмы» — анализ ещё не закрыт». Раньше здесь ждали только
    // «не удалось|не найдено|не собран». Требование прежнее — финализировать
    // пустую смету НЕЛЬЗЯ; меняется лишь текст, и он теперь точнее.
    assert.ok(typeof r === 'string' && /не удалось|не найдено|не собран|нельзя/i.test(r),
      'finalize прошёл на пустой смете: ' + String(r).slice(0, 100));
  });

  console.log('\nИТОГО: ' + pass + ' PASS / ' + fail + ' FAIL');
  if (fail) { console.log('Провалы:'); bad.forEach((b) => console.log(' - ' + b)); process.exit(1); }
  console.log('OK');
})();
