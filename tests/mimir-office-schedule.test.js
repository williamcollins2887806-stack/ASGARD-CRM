#!/usr/bin/env node
'use strict';
/**
 * Тест инструмента get_office_schedule (26.12.2026).
 *
 * Зачем: Олав на «кто сегодня был в офисе» искал данные через
 * describe_schema → query_data, не укладывался в 12-секундный дедлайн и
 * отвечал «данных нет». Теперь один инструмент: статусы staff_plan + часы
 * office_hours_daily, дата по МСК, права через tableAllowedForRole (модуль
 * office_schedule). Тест фиксирует контракт и ловит регресс.
 *
 * Запуск: node tests/mimir-office-schedule.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const tools = require(path.join(__dirname, '..', 'src', 'services', 'mimir-agent-tools'));
const registry = require(path.join(__dirname, '..', 'src', 'services', 'mimir-tools-registry'));
const msk = require(path.join(__dirname, '..', 'src', 'lib', 'msk'));
const schema = require(path.join(__dirname, '..', 'src', 'services', 'mimir-schema'));

let pass = 0; let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass++; }
  catch (e) { fail++; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

/** Фейковая БД: отдаёт строки по признаку запроса. */
function fakeDb({ plan = [], hours = [], grants = ['office_schedule'], role = 'TO' } = {}) {
  return {
    async query(sql, params) {
      const s = String(sql);
      if (/FROM user_permissions/.test(s)) return { rows: [] };
      if (/FROM role_presets/.test(s)) {
        const keys = grants.map((k) => ({ module_key: k, can_read: true, can_write: false, can_delete: false }));
        return { rows: keys };
      }
      if (/FROM staff_plan sp/.test(s)) return { rows: plan };
      if (/FROM office_hours_daily oh/.test(s)) return { rows: hours };
      return { rows: [] };
    },
  };
}

(async () => {
  console.log('=== 1. РЕГИСТРАЦИЯ ===');
  check('get_office_schedule есть в TOOL_NAMES', () => assert.ok(tools.TOOL_NAMES.includes('get_office_schedule')));
  check('get_office_schedule есть в DEFS (getToolDefinitions)', () => {
    const names = tools.getToolDefinitions().map((d) => d.function.name);
    assert.ok(names.includes('get_office_schedule'));
  });
  check('get_office_schedule есть в реестре mimir-tools-registry', () => {
    const reg = registry.TOOLS || registry.listTools ? (registry.TOOLS || []) : [];
    let list = reg;
    if (!list.length && typeof registry.listTools === 'function') list = registry.listTools();
    // реестр может не экспортировать TOOLS напрямую — читаем файл
    if (!list.length) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'mimir-tools-registry.js'), 'utf8');
      assert.ok(/name:\s*'get_office_schedule'/.test(src), 'нет записи в реестре');
      assert.ok(/office_hours_daily/.test(src) && /staff_plan/.test(src), 'нет таблиц в реестре');
      return;
    }
    const item = list.find((x) => x.name === 'get_office_schedule');
    assert.ok(item, 'нет записи get_office_schedule');
    assert.ok(item.tables.includes('office_hours_daily') && item.tables.includes('staff_plan'));
  });

  console.log('=== 2. ДЕФОЛТНАЯ ДАТА — СЕГОДНЯ МСК ===');
  check('mskNowLine возвращает формат с датой и «вчера»', () => {
    const line = msk.mskNowLine(Date.UTC(2026, 11, 26, 15, 20, 0)); // 26.12.2026 18:20 МСК
    assert.ok(/^Сейчас: 26\.12\.2026, 18:20 МСК \(суббота\)/.test(line), line);
    assert.ok(/2026-12-26/.test(line) && /вчера — 2026-12-25/.test(line), line);
  });
  check('mskNowLine на полуночи МСК: «сегодня» уже новое число', () => {
    // 25.12.2026 22:30 UTC = 26.12 01:30 МСК
    const line = msk.mskNowLine(Date.UTC(2026, 11, 25, 22, 30, 0));
    assert.ok(/26\.12\.2026, 01:30 МСК/.test(line), line);
    assert.ok(/2026-12-26/.test(line) && /вчера — 2026-12-25/.test(line), line);
  });

  console.log('=== 3. ВЫЗОВ ИНСТРУМЕНТА ===');
  const db = fakeDb({
    plan: [
      { name: 'Путков Вадим', role: 'PM', position: 'РП', status_code: 'оф', work_id: null, work_title: null },
      { name: 'Табельский Иван', role: 'TO', position: 'ТО', status_code: 'уд', work_id: null, work_title: null },
    ],
    hours: [
      { name: 'Путков Вадим', position: 'РП', minutes: 465, first_in: '08:45:00', last_out: '17:30:00', status_code: 'оф' },
    ],
  });
  const user = { id: 4707, role: 'TO' };
  const res = await tools.executeTool(db, user, 'get_office_schedule', { date: '2026-12-23' });
  check('возвращает дату, count и людей', () => {
    const j = JSON.parse(res);
    assert.strictEqual(j.date, '2026-12-23');
    assert.strictEqual(j.count, 2);
    assert.strictEqual(j.in_office, 1);
    assert.strictEqual(j.people.length, 2);
  });
  check('часы и статус сведены по ФИО', () => {
    const j = JSON.parse(res);
    const p = j.people.find((x) => x.name === 'Путков Вадим');
    assert.strictEqual(p.hours, 7.8);
    assert.strictEqual(p.status, 'в офисе');
    assert.strictEqual(p.in, '08:45');
  });
  check('текстовая выжимка содержит дату и число людей', () => {
    const j = JSON.parse(res);
    assert.ok(/2026-12-23/.test(j.text));
    assert.ok(/2 чел/.test(j.text));
  });

  // Дефект прода 27.12.2026: first_in/last_out — timestamp without time zone,
  // `pg` отдаёт Date, и String(Date).slice(0,5) давал «Wed D».
  const dbDate = fakeDb({
    plan: [],
    hours: [
      { name: 'Андросов Никита', position: '', minutes: 544, first_in: new Date(2026, 11, 23, 8, 45, 0), last_out: new Date(2026, 11, 23, 17, 30, 0), status_code: 'оф' },
    ],
  });
  const resDate = await tools.executeTool(dbDate, user, 'get_office_schedule', { date: '2026-12-23' });
  check('Date в first_in/last_out → HH:MM (не «Wed D»)', () => {
    const j = JSON.parse(resDate);
    const p = j.people[0];
    assert.strictEqual(p.in, '08:45', 'in=' + p.in);
    assert.strictEqual(p.out, '17:30', 'out=' + p.out);
    assert.ok(!/Wed|GMT|Sat|Mon/.test(p.in + p.out), 'попал Date.toString');
  });

  const empty = await tools.executeTool(fakeDb(), user, 'get_office_schedule', { date: '2026-12-25' });
  check('пустая дата — count 0 и дата в note', () => {
    const j = JSON.parse(empty);
    assert.strictEqual(j.count, 0);
    assert.ok(/2026-12-25/.test(j.note), j.note);
  });

  const noDate = await tools.executeTool(fakeDb(), user, 'get_office_schedule', {});
  check('без date — дата по умолчанию сегодня МСК', () => {
    const j = JSON.parse(noDate);
    assert.strictEqual(j.date, msk.mskDay());
  });

  console.log('=== 4. ПРАВА (МОДУЛЬ office_schedule) ===');
  const denied = await tools.executeTool(fakeDb({ grants: ['tasks'] }), user, 'get_office_schedule', {});
  check('без модуля office_schedule — честный NO_ACCESS', () => {
    assert.ok(/NO_ACCESS/.test(denied), denied);
    assert.ok(/нет доступа к графику офиса/.test(denied), denied);
  });
  // tableAllowedForRole: без базы (синхронный fallback) и с грантом модуля
  const withGrant = await schema.tableAllowedForRole(fakeDb({ grants: ['office_schedule'] }), { id: 4707, role: 'TO' }, 'office_hours_daily');
  check('tableAllowedForRole: грант office_schedule открывает office_hours_daily', () => assert.strictEqual(withGrant.ok, true));
  const withoutGrant = await schema.tableAllowedForRole(fakeDb({ grants: ['permits'] }), { id: 4707, role: 'TO' }, 'office_hours_daily');
  check('tableAllowedForRole: без office_schedule и без матрицы — отказ', () => assert.strictEqual(withoutGrant.ok, false));

  console.log('=== 5. МИГРАЦИЯ V586 ===');
  check('V586 существует и содержит все роли из READ_ROLES/BOARD_ROLES', () => {
    const p = path.join(__dirname, '..', 'migrations', 'V586__office_schedule_role_presets.sql');
    const sql = fs.readFileSync(p, 'utf8');
    for (const role of ['TO', 'HEAD_TO', 'HEAD_PM', 'BUH', 'HR', 'HR_MANAGER', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'ADMIN', 'OFFICE_MANAGER', 'CHIEF_ENGINEER']) {
      assert.ok(new RegExp("'" + role + "'").test(sql), 'нет роли ' + role);
    }
    assert.ok(/ON CONFLICT \(role, module_key\) DO UPDATE[\s\S]*OR EXCLUDED\.can_read/.test(sql), 'не идемпотентна/понижает права');
    assert.ok(/office_schedule/.test(sql));
  });

  console.log('=== 6. ГОЛОСОВОЙ ПРОМПТ ===');
  const brain = require(path.join(__dirname, '..', 'src', 'services', 'mimir-brain'));
  check('промпт мозга: нет правила 0в «источника в CRM нет»', () => {
    const p = brain.buildVoiceSystem({ userName: 'Никита', previewMode: true });
    assert.ok(!/источника в CRM нет/.test(p), 'противоречащее правило 0в осталось');
    assert.ok(!/данные об активности не ведутся/i.test(p), 'старая формулировка осталась');
  });
  check('промпт мозга: дата МСК есть', () => {
    const p = brain.buildVoiceSystem({ userName: 'Никита', previewMode: true });
    assert.ok(/Сейчас: \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2} МСК/.test(p), 'нет строки Сейчас');
    assert.ok(/вчера — \d{4}-\d{2}-\d{2}/.test(p), 'нет «вчера»');
  });
  check('промпт мозга: про график — get_office_schedule', () => {
    const p = brain.buildVoiceSystem({ userName: 'Никита', previewMode: true });
    assert.ok(/get_office_schedule/.test(p));
  });
  check('TOOL_STAGE содержит get_office_schedule', () => assert.strictEqual(brain.TOOL_STAGE.get_office_schedule, 'график офиса'));
  check('дедлайн-ответ не «данных нет»', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'mimir-brain.js'), 'utf8');
    assert.ok(/Не успел заглянуть/.test(src), 'нет честного сообщения о дедлайне');
  });
  check('live-промпт buildInstructions содержит дату МСК', () => {
    const live = require(path.join(__dirname, '..', 'src', 'services', 'mimir-live'));
    const p = live.buildInstructions({ user: { id: 1, role: 'ADMIN', name: 'Тест' } });
    assert.ok(/Сейчас: \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2} МСК/.test(p), 'нет даты в LIVE-промпте');
    assert.ok(/Не бери «вчера» из последней даты/.test(p));
  });
  check('чат-промпт содержит блок ## СЕЙЧАС с датой', () => {
    const chat = require(path.join(__dirname, '..', 'src', 'services', 'mimir-chat'));
    const p = chat.buildSystemPrompt({});
    assert.ok(/## СЕЙЧАС/.test(p));
    assert.ok(/Сейчас: \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2} МСК/.test(p));
  });

  console.log('\nИТОГ: ' + pass + ' PASS, ' + fail + ' FAIL');
  if (fail) { console.log(bad.join('\n')); process.exit(1); }
})();
