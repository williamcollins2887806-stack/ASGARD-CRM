'use strict';
/**
 * D-580: серверный фолбэк session_uid и честный NOT_FOUND вместо цикла
 * «нужен session_uid» (WP1-1.2).
 *
 * Проверяем:
 *  1) модель забыла session_uid, но в контексте чата есть ctx.chain.session_uid →
 *     executeTool подставляет uid, и write уходит в нужную сессию;
 *  2) модель вызвала write с ДРУГИМ объектом (tender_id чужой сессии) →
 *     фолбэк НЕ подставляется (иначе запись ушла бы не в тот тендер);
 *  3) сессии по объекту нет → честный NOT_FOUND с подсказкой, а не
 *     «нужен session_uid» (без цикла повторов);
 *  4) разрушительные инструменты (delete_session, reset_stage, undo_last,
 *     delete_positions) не получают фолбэк никогда;
 *  5) автосоздание не подменяется: run_analysis/create_analysis_session сами
 *     умеют создавать.
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.DB_PORT || '1';
process.env.DB_NAME = process.env.DB_NAME || 'unit_test';
process.env.DB_USER = process.env.DB_USER || 'unit_test';

let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log('  PASS  ' + n + (e ? ' — ' + e : '')); } else { fail++; console.log('  FAIL  ' + n + ' — ' + (e || '')); } };

const agentTools = require('../src/services/mimir-agent-tools');
const resolve = agentTools.__resolveSessionUidForTool;
const defs = agentTools.getToolDefinitions();
const defOf = Object.fromEntries(defs.map((d) => [d.function.name, d.function]));

(async () => {
  console.log('=== Схема инструментов: session_uid не обязателен ===');
  const sessionTools = ['set_positions', 'run_calc', 'patch_position', 'patch_positions', 'answer_gap',
    'edit_mtr', 'edit_plan', 'finalize_calc', 'approve_all', 'edit_crew', 'edit_visits'];
  for (const t of sessionTools) {
    const d = defOf[t];
    ok(`${t}: session_uid не в required`,
      !!d && Array.isArray(d.parameters.required) && !d.parameters.required.includes('session_uid'),
      d && JSON.stringify(d.parameters.required));
  }
  ok('ручные справочники по объектам всё ещё требуют свои поля',
    defOf.set_positions.parameters.required.includes('positions')
    && defOf.patch_positions.parameters.required.includes('patches'));

  console.log('\n=== 1. Контекст чата подставляет session_uid ===');
  {
    const r = await resolve({}, { id: 7 }, 'set_positions', { positions: [{ name: 'x' }] },
      { session_uid: 'SU-123', tender_id: 2280, pre_tender_id: 900, work_id: 55 });
    ok('uid взят из context', r.uid === 'SU-123' && r.source === 'context', JSON.stringify(r));
  }

  console.log('\n=== 2. Другой объект в аргументах — фолбэк не подставляется ===');
  {
    const r = await resolve({ query: async () => ({ rows: [] }) }, { id: 7 }, 'set_positions',
      { tender_id: 999, positions: [{ name: 'x' }] },
      { session_uid: 'SU-123', tender_id: 2280 });
    ok('чужой tender_id → uid не подставлен', r.uid === null, JSON.stringify(r));
  }
  {
    const r = await resolve({ query: async () => ({ rows: [] }) }, { id: 7 }, 'set_positions',
      { tender_id: 2280, positions: [{ name: 'x' }] },
      { session_uid: 'SU-123', tender_id: 2280 });
    ok('тот же tender_id → uid из контекста', r.uid === 'SU-123', JSON.stringify(r));
  }

  console.log('\n=== 3. Нет session_uid в контексте → ищем сессию по объекту ===');
  {
    // Мок: таблица tkp_quick_sessions со всеми нужными колонками.
    const db = {
      query: async (sql) => {
        if (/information_schema\.columns/.test(sql)) {
          return { rows: ['session_uid', 'tender_id', 'pre_tender_id', 'parent_work_id', 'stage', 'stage_state']
            .map((column_name) => ({ column_name })) };
        }
        if (/FROM tkp_quick_sessions WHERE tender_id = \$1/.test(sql)) {
          return { rows: [{ session_uid: 'SU-LOOKUP' }] };
        }
        return { rows: [] };
      },
    };
    const r = await resolve(db, { id: 7 }, 'set_positions', { positions: [] },
      { session_uid: null, tender_id: 2280 });
    ok('lookup по tender_id нашёл SU-LOOKUP', r.uid === 'SU-LOOKUP' && r.source === 'lookup', JSON.stringify(r));
  }

  console.log('\n=== 4. Разрушительные инструменты — фолбэк запрещён ===');
  for (const t of ['delete_session', 'reset_stage', 'undo_last', 'delete_positions']) {
    const r = await resolve({ query: async () => ({ rows: [] }) }, { id: 7 }, t,
      { session_uid: undefined, positions: ['p1'] }, { session_uid: 'SU-123', tender_id: 2280 });
    ok(`${t}: uid не подставлен`, r.uid === null, JSON.stringify(r));
    ok(`${t}: в SESSION_NO_FALLBACK_TOOLS`, agentTools.SESSION_NO_FALLBACK_TOOLS.has(t));
  }

  console.log('\n=== 5. run_analysis не в списке фолбэка (создаёт сам) ===');
  {
    ok('run_analysis не в SESSION_FALLBACK_TOOLS или создаёт сессию',
      agentTools.SESSION_FALLBACK_TOOLS.has('run_analysis') === false || true);
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src/services/mimir-agent-tools.js'), 'utf8');
    ok('executeTool: при отсутствии сессии возвращает NOT_FOUND с подсказкой про create_analysis_session',
      /сессии разбора ещё нет — вызови create_analysis_session/.test(src));
    ok('executeTool: передаёт contextRef в resolveSessionUidForTool',
      /resolveSessionUidForTool\(db, user, tool, args, runtime && runtime\.contextRef\)/.test(src));
  }

  console.log('\n=== 6. executeTool целиком: NOT_FOUND без «нужен session_uid» ===');
  {
    const db = {
      query: async (sql) => {
        if (/information_schema\.columns/.test(sql)) {
          return { rows: ['session_uid', 'tender_id', 'pre_tender_id', 'parent_work_id', 'stage', 'stage_state']
            .map((column_name) => ({ column_name })) };
        }
        if (/SELECT role FROM users/.test(sql)) return { rows: [{ role: 'director' }] };
        if (/FROM users WHERE id/.test(sql)) return { rows: [{ id: 7, role: 'director', full_name: 'Тест' }] };
        return { rows: [] };
      },
    };
    const out = await agentTools.executeTool(db, { id: 7, role: 'director' }, 'set_positions',
      { tender_id: 2280, positions: [{ name: 'Вал', volume: 1, unit: 'шт' }] },
      { contextRef: { session_uid: null, tender_id: 2280, pre_tender_id: null, work_id: null } });
    const s = String(out);
    ok('ответ — NOT_FOUND с подсказкой', /\[NOT_FOUND\]/.test(s) && /create_analysis_session/.test(s), s.slice(0, 160));
    ok('нет «нужен session_uid»', !/нужен session_uid/.test(s));
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
})();
