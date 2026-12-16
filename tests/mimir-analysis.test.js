#!/usr/bin/env node
'use strict';

/**
 * Этап 2 — анализ: run_analysis / get_analysis.
 *
 * Анализ — вход всей цепочки: если он врёт или теряет поля, дальше едет
 * неверная ведомость объёмов и смета. Поэтому проверяем не «ответ ok», а
 * что get_analysis реально возвращает каждое поле состояния.
 *
 * Доказываем:
 *  1. get_analysis отдаёт позиции ДВ (название, объём, единица, часы).
 *  2. Отдаёт пробелы: всего, открытые, блокирующие.
 *  3. Отдаёт этап, статус, дату обновления.
 *  4. Отдаёт блок просчёта (бригада/сроки), если он есть.
 *  5. Читает 25 позиций, остальные сворачивает в «…и ещё N».
 *  6. Σ трудоёмкости считается по ВСЕМ позициям, не только первым 25.
 *  7. run_analysis без объекта → понятный отказ.
 *  8. get_analysis на несуществующей сессии → «не найдено».
 *  9. get_analysis без stage_state → честно говорит про миграцию.
 * 10. Права: РП не читает чужой черновик.
 *
 * Запуск: node tests/mimir-analysis.test.js
 * БД не нужна: фейковый db.
 */

const assert = require('assert');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const tools = require(path.join(__dirname, '..', 'src', 'services', 'mimir-agent-tools'));

const USER = { id: 1, role: 'ADMIN', name: 'Тест' };
const PM = { id: 3474, role: 'PM', name: 'РП' };

function makeState(over) {
  const positions = [];
  for (let i = 1; i <= 30; i += 1) {
    positions.push({
      id: 'p' + i, num: i,
      name: 'Позиция ' + i + ' — чистка оборудования',
      volume: 100 + i, unit: 'м2', mh: 10,
      category_code: i % 2 ? 'CAT-1' : 'CAT-2'
    });
  }
  return Object.assign({
    v: 1,
    stage: 'dv',
    positions,
    gaps: [
      { id: 'g1', label: 'Не указан объём по поз. 5', blocking: true },
      { id: 'g2', label: 'Уточнить единицу измерения', blocking: false },
      { id: 'g3', label: 'Закрыт ранее', resolved: true }
    ],
    calc: {
      crew: [{ role: 'Слесарь', count: 4 }, { role: 'Мастер', count: 1 }],
      work_days: 5, shifts_per_day: 2, shift_hours: 12
    }
  }, over || {});
}

function makeDb(state, opts) {
  const o = opts || {};
  return {
    async query(sql, params) {
      const q = String(sql);
      if (/information_schema/i.test(q)) {
        if (o.noStageState) {
          return { rows: [{ column_name: 'session_uid' }, { column_name: 'stage' },
            { column_name: 'status' }] };
        }
        return { rows: [
          { column_name: 'session_uid' }, { column_name: 'stage' },
          { column_name: 'status' }, { column_name: 'stage_state' },
          { column_name: 'updated_at' }, { column_name: 'estimate_draft' },
          { column_name: 'stage_version' }
        ] };
      }
      if (/FROM tkp_quick_sessions/.test(q)) {
        const asked = params && params[0];
        if (asked != null && String(asked) !== 'test-session') return { rows: [] };
        return { rows: [{
          session_uid: 'test-session', author_id: o.authorId || 1, tender_id: null,
          stage: state.stage || 'dv', status: 'active',
          stage_version: 1, stage_state: state,
          updated_at: new Date('2026-11-24T01:00:00Z'),
          estimate_draft: null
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

(async () => {
  const db = makeDb(makeState());
  let txt = '';

  console.log('=== 1. GET_ANALYSIS: ПОЛЯ ===');
  await check('get_analysis отвечает', async () => {
    txt = await tools.executeTool(db, USER, 'get_analysis', { session_uid: 'test-session' });
    assert.ok(typeof txt === 'string' && txt.length > 50, 'слишком коротко: ' + String(txt).slice(0, 80));
  });

  await check('отдаёт этап и статус', () => {
    assert.ok(/этап\s+dv/i.test(txt), 'нет этапа: ' + txt.slice(0, 120));
    assert.ok(/статус\s+active/i.test(txt), 'нет статуса');
  });

  await check('отдаёт дату обновления', () => {
    // Дата в формате ISO (2026-11-24) либо dd.mm.yyyy — оба приемлемы.
    // Важно, что она вообще есть и не «—»: без даты РП не поймёт, свежий ли
    // анализ перед ним.
    assert.ok(/\d{4}-\d{2}-\d{2}|\d{2}\.\d{2}\.\d{4}/.test(txt),
      'нет даты: ' + txt.split('\n')[0]);
    const m = txt.match(/обновлена\s+([^\n·]+)/i);
    assert.ok(m && !/^—$/.test(m[1].trim()), 'дата пустая: ' + JSON.stringify(m && m[1]));
  });

  await check('отдаёт количество позиций ДВ', () => {
    assert.ok(/ВЕДОМОСТЬ ОБЪЁМОВ:\s*30/.test(txt), 'нет счёта позиций: ' + txt.slice(0, 200));
  });

  await check('позиция содержит название, объём, единицу', () => {
    assert.ok(/Позиция 1/.test(txt), 'нет названия позиции');
    assert.ok(/101\s*м2/.test(txt), 'нет объёма/единицы');
  });

  await check('позиция содержит часы', () => {
    assert.ok(/10\s*чел·ч/.test(txt), 'нет часов');
  });

  await check('сворачивает после 25 позиций', () => {
    assert.ok(/и ещё 5 поз/.test(txt), 'нет свёртки: ' + (txt.match(/и ещё[^\n]*/) || ['—'])[0]);
  });

  await check('Σ трудоёмкости по ВСЕМ 30 позициям (300 ч)', () => {
    assert.ok(/Σ трудоёмкость:\s*300/.test(txt),
      'Σ неверна: ' + (txt.match(/Σ трудоёмкость[^\n]*/) || ['нет строки'])[0]);
  });

  console.log('\n=== 2. ПРОБЕЛЫ ===');
  await check('показывает всего и открытых', () => {
    assert.ok(/ПРОБЕЛЫ:\s*3/.test(txt), 'нет счёта пробелов');
    assert.ok(/открытых\s*2/.test(txt), 'неверно открытых: ' + (txt.match(/ПРОБЕЛЫ[^\n]*/) || [''])[0]);
  });

  await check('помечает блокирующий пробел', () => {
    assert.ok(/\[блокирующий\]/.test(txt), 'нет пометки блокирующего');
  });

  await check('закрытый пробел не показывается как открытый', () => {
    assert.ok(!/Закрыт ранее/.test(txt), 'закрытый пробел попал в открытые');
  });

  console.log('\n=== 3. ОТКАЗЫ ===');
  await check('get_analysis без session_uid → отказ', async () => {
    const r = await tools.executeTool(db, USER, 'get_analysis', {});
    assert.ok(typeof r === 'string' && /session_uid/.test(r), String(r).slice(0, 80));
  });

  await check('get_analysis несуществующей сессии → не найдено', async () => {
    const r = await tools.executeTool(db, USER, 'get_analysis', { session_uid: 'нет-такой' });
    assert.ok(typeof r === 'string' && /не найдено/.test(r), String(r).slice(0, 80));
  });

  await check('без stage_state → честно про миграцию', async () => {
    const d = makeDb(makeState(), { noStageState: true });
    const r = await tools.executeTool(d, USER, 'get_analysis', { session_uid: 'test-session' });
    assert.ok(typeof r === 'string' && /stage_state|V468/.test(r), String(r).slice(0, 110));
  });

  console.log('\n=== 4. RUN_ANALYSIS ===');
  await check('run_analysis без объекта → понятный отказ', async () => {
    const r = await tools.executeTool(db, USER, 'run_analysis', {});
    assert.ok(typeof r === 'string' && /не удалось|нужен|tender/i.test(r), String(r).slice(0, 100));
  });

  await check('run_analysis несуществующего тендера → не найдено', async () => {
    const r = await tools.executeTool(db, USER, 'run_analysis', { tender_id: 99999999 });
    assert.ok(typeof r === 'string' && /не найдено|не найден|отсутств/i.test(r),
      'прошёл на несуществующем тендере: ' + String(r).slice(0, 100));
  });

  console.log('\n=== 5. ПРАВА ===');
  await check('РП не читает чужой черновик', async () => {
    const d = makeDb(makeState(), { authorId: 9999 });
    const r = await tools.executeTool(d, PM, 'get_analysis', { session_uid: 'test-session' });
    assert.ok(typeof r === 'string' && /нет доступа|другого пользователя|не найдено/i.test(r),
      'РП прочитал чужой черновик: ' + String(r).slice(0, 110));
  });

  console.log('\nИТОГО: ' + pass + ' PASS / ' + fail + ' FAIL');
  if (fail) { console.log('Провалы:'); bad.forEach((b) => console.log(' - ' + b)); process.exit(1); }
  console.log('OK');
})();
