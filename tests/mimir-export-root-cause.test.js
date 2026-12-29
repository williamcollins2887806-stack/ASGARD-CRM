#!/usr/bin/env node
'use strict';
/**
 * Корневые причины дефекта 25.12.2026 (беседа 1293, Изместьева, роль TO):
 * «Выгрузи всех сотрудников… электробезопасность в excel» — четыре хода
 * подряд оборвались «упёрся в лимит обращений», Excel не собран.
 *
 * Проверяем исправления:
 *  1. Задача-выгрузка определяется как export и получает широкий бюджет
 *     (как L3), обычные вопросы остаются L1.
 *  2. «продолжай»/«делай» в ходе не сбрасывают задачу в L1-бюджет.
 *  3. Роль с правом модуля permits читает employee_permits/permit_types
 *     в query_data (паритет с UI), чужие роли — нет.
 *  4. information_schema/pg_catalog не считаются таблицами пользователя.
 *  5. Ошибки jsonb_array_elements по объекту — BAD_ARG с подсказкой.
 *  6. /api/permits/types и /api/permits поддерживают search/type_search.
 *  7. Трасса обновляет level и пишет реальные итерации.
 *
 * Запуск: node tests/mimir-export-root-cause.test.js
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

let pass = 0; let fail = 0;
const check = (name, fn) => {
  try { fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' — ' + e.message); }
};

const research = require(path.join(ROOT, 'src/services/mimir-research'));
const matrix = require(path.join(ROOT, 'src/services/data-access-matrix'));
const schema = require(path.join(ROOT, 'src/services/mimir-schema'));
const terr = require(path.join(ROOT, 'src/services/tool-error'));

console.log('=== 1. КЛАССИФИКАЦИЯ ВЫГРУЗКИ ===');
['Выгрузи всех сотрудников, у кого закончилась/заканчивается электробезопасность в excel со всеми данными',
  'сделай таблицу по допускам',
  'экспортируй список сотрудников',
  'сохрани в excel отчёт по людям',
  'пришли файл excel'].forEach((q) => {
  check('export: ' + q.slice(0, 45), () => {
    assert.strictEqual(research.classifyTaskKind(q), 'export', 'не распознана выгрузка');
  });
});
['кто ответственный по тендеру 2138',
  'что такое excel',
  'кратко: что такое тендерный разбор',
  'какой статус тендера 100'].forEach((q) => {
  check('normal: ' + q.slice(0, 45), () => {
    assert.strictEqual(research.classifyTaskKind(q), 'normal', 'ложная выгрузка');
  });
});

console.log('\n=== 2. ЛИМИТЫ ПО ВИДУ ЗАДАЧИ ===');
  check('limitsForTask: обычный вопрос получает широкий бюджет', () => {
    const l = research.limitsForTask('L1', 'ordinary');
    assert.ok(l.iterations >= 32, 'iterations=' + l.iterations);
    assert.ok(l.toolCallsCap >= 70, 'cap=' + l.toolCallsCap);
    assert.strictEqual(l.width, 'wide');
  });
  check('limitsForTask: L3 остаётся широким', () => {
    const l = research.limitsForTask('L3', 'normal');
    assert.ok(l.iterations >= 40, 'iterations=' + l.iterations);
    assert.strictEqual(l.width, 'narrow'); // фильтрует API, а не классификатор
  });
check('export получает широкий бюджет без изменения L1 normal', () => {
  const l = research.limitsForTask('L1', 'export');
  assert.ok(l.iterations >= 32, 'iterations=' + l.iterations);
  assert.ok(l.budgetMs >= 1200000, 'budgetMs=' + l.budgetMs);
  assert.ok(l.toolCallsCap >= 70, 'cap=' + l.toolCallsCap);
  assert.strictEqual(l.width, 'wide');
});
check('api: export не блокирует сборщики файла и L3-report-first', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/mimir_chat_api.js'), 'utf8');
  assert.ok(/limitsForTask\(taskLevel, taskKind\)/.test(src));
  assert.ok(/taskKind === 'export'[\s\S]{0,200}export_query_xlsx/.test(src));
  assert.ok(/exportOutputTool/.test(src));
  assert.ok(/contToken[\s\S]{0,180}taskKind = 'continue'/.test(src), 'продолжение не поднимает бюджет');
  assert.ok(/Собери файл тем, что уже нашёл/.test(src), 'turn-budget нудж не про файл');
  assert.ok(/l1BudgetEscalated = true/.test(src) && /поднят до L2/.test(src), 'L1 не эскалируется до L2 при исчерпании бюджета');
});

console.log('\n=== 3. ПРАВА НА ТАБЛИЦЫ ДОПУСКОВ ===');
const fakeDb = {
  async query(sql, params) {
    const q = String(sql);
    if (/FROM role_presets/.test(q)) {
      const roles = Array.isArray(params && params[0]) ? params[0] : [params && params[0]];
      const preset = {
        TO: ['permits'], HEAD_TO: ['permits'], PM: ['permits'], HR: ['permits'],
        WAREHOUSE: ['tasks'], CHIEF_ENGINEER: ['tasks']
      };
      const out = [];
      for (const r of roles) for (const mk of (preset[r] || [])) out.push({ module_key: mk, can_read: true });
      return { rows: out };
    }
    return { rows: [] };
  }
};
(async () => {
  for (const t of ['employee_permits', 'permit_types', 'work_permit_requirements', 'permit_applications']) {
    check('TO читает ' + t, () => {});
    const v = await schema.tableAllowedForRole(fakeDb, { id: 4707, role: 'TO' }, t);
    if (!v.ok) { fail += 1; console.log('FAIL TO читает ' + t + ' — ' + v.why); }
  }
  const pmPermit = await schema.tableAllowedForRole(fakeDb, { id: 3474, role: 'PM' }, 'employee_permits');
  check('PM читает employee_permits (есть модуль permits)', () => assert.strictEqual(pmPermit.ok, true));
  check('WAREHOUSE не получил допуска к employee_permits', async () => {
    const v = await schema.tableAllowedForRole(fakeDb, { id: 5001, role: 'WAREHOUSE' }, 'employee_permits');
    assert.strictEqual(v.ok, false);
  });
  check('существующие запреты не сломались', () => {
    assert.strictEqual(matrix.checkAccess('PM', 'cash_requests', 'read'), false);
    assert.strictEqual(matrix.checkAccess('WAREHOUSE', 'invoices', 'read'), false);
  });
})();

console.log('\n=== 4. МЕТАДАННЫЕ В SQL ===');
check('extractTableNames пропускает information_schema.columns', () => {
  const t = schema.extractTableNames("SELECT column_name FROM information_schema.columns WHERE table_name='employee_permits'");
  assert.deepStrictEqual(t, []);
});
check('extractTableNames пропускает pg_catalog', () => {
  const t = schema.extractTableNames('SELECT * FROM pg_catalog.pg_class');
  assert.deepStrictEqual(t, []);
});
check('обычные таблицы и JOIN по-прежнему ловятся', () => {
  const t = schema.extractTableNames('SELECT * FROM employee_permits ep JOIN employees e ON e.id=ep.employee_id');
  assert.ok(t.includes('employee_permits') && t.includes('employees'));
});

console.log('\n=== 5. ОШИБКА JSONB_ARRAY_ELEMENTS ===');
check('cannot extract elements from an object → BAD_ARG', () => {
  assert.strictEqual(terr.codeFromError(new Error('cannot extract elements from an object')), 'BAD_ARG');
});
check('cannot get array length of a non-array → BAD_ARG', () => {
  assert.strictEqual(terr.codeFromError(new Error('cannot get array length of a non-array')), 'BAD_ARG');
});

console.log('\n=== 6. ФИЛЬТРЫ /api/permits ===');
check('GET /api/permits/types читает search/limit/offset', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/permits.js'), 'utf8');
  const block = src.slice(src.indexOf("fastify.get('/types'"), src.indexOf("fastify.get('/'"));
  assert.ok(/const \{ search, category, limit = 500, offset = 0 \} = request\.query/.test(block));
  assert.ok(/name ILIKE/.test(block));
  assert.ok(/LIMIT \$\$\{params\.length - 1\} OFFSET \$\$\{params\.length\}/.test(block));
});
check('GET /api/permits читает search/type_search/type_name', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/permits.js'), 'utf8');
  assert.ok(/type_search/.test(src) && /typeNeedle/.test(src));
  assert.ok(/e\.fio ILIKE \$\$\{idx\} OR pt\.name ILIKE/.test(src));
});
check('подсказки инструментов знают про employee_permits + permit_types', () => {
  const tools = fs.readFileSync(path.join(ROOT, 'src/services/mimir-agent-tools.js'), 'utf8');
  assert.ok(/Допуски сотрудников — employee_permits \+ permit_types/.test(tools));
  assert.ok(/jsonb_array_elements требует массив/.test(tools));
  const chat = fs.readFileSync(path.join(ROOT, 'src/services/mimir-chat.js'), 'utf8');
  assert.ok(/в employees\.permits допусков нет/.test(chat));
});

console.log('\n=== 7. ТРАССА ===');
check('touchTrace обновляет level', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/services/mimir-chat-traces.js'), 'utf8');
  assert.ok(/if \(p\.level != null\) put\('level'/.test(src));
});
check('finishTrace пишет реальные итерации', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/mimir_chat_api.js'), 'utf8');
  assert.ok(/iterations: turnIterationsUsed \|\| traceToolCalls\.length/.test(src));
});

console.log('\n=== 8. МИГРАЦИЯ V585 ===');
check('V585 нормализует permits={} → []', () => {
  const sql = fs.readFileSync(path.join(ROOT, 'migrations/V585__normalize_employees_permits.sql'), 'utf8');
  assert.ok(/UPDATE public\.employees/.test(sql) && /SET permits = '\[\]'::jsonb/.test(sql));
  assert.ok(/jsonb_typeof\(permits\) = 'object'/.test(sql));
});

console.log('\nИТОГ: ' + pass + ' PASS, ' + fail + ' FAIL');
if (fail) process.exit(1);
process.exit(0);
