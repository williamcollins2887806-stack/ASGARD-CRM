'use strict';
// Проверка: get_work отдаёт описание и заметки работы (чтобы Мимир объяснил, что делать).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'test';
const agentTools = require(path.resolve(__dirname, '../src/services/mimir-agent-tools'));

test('get_work отдаёт описание и заметки работы', async () => {
  const row = {
    id: 354, work_title: 'Восстановительный ремонт огневых подогревателей',
    description: 'Огневые подогреватели Mission OM, 30 МВт, 1220 труб Helix.',
    notes: 'Работаем по договору ГНШ-24/10000/00056/Р',
    work_status: 'В работе', object_name: 'МЛСП «Приразломная»', contract_value: 214985253.54,
    tender_id: 776, work_kind: 'main', pm_name: 'Яковлев Антон',
  };
  const db = { query: async (sql) => (/FROM works/i.test(sql) ? { rows: [row] } : { rows: [] }) };
  const user = { id: 3456, role: 'DIRECTOR_COMM', login: 'go' };
  const out = await agentTools.executeTool(db, user, 'get_work', { work_id: 354 });
  assert.match(out, /Описание: Огневые подогреватели Mission OM/);
  assert.match(out, /Заметки: Работаем по договору/);
});
