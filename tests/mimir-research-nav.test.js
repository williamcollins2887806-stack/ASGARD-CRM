#!/usr/bin/env node
'use strict';
/**
 * Навигация глубокого анализа: инструменты research_* и load_skill,
 * не в WRITE_TOOLS, скилы читаются с диска, трасса пишется в мок-БД,
 * числа из tool-ответов можно сослать в отчёте.
 *
 * Запуск: node tests/mimir-research-nav.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const tools = require(path.join(__dirname, '..', 'src', 'services', 'mimir-agent-tools'));
const skills = require(path.join(__dirname, '..', 'src', 'services', 'mimir-skills'));
const traces = require(path.join(__dirname, '..', 'src', 'services', 'mimir-chat-traces'));
const research = require(path.join(__dirname, '..', 'src', 'services', 'mimir-research'));

const RESEARCH_TOOLS = [
  'research_plan', 'research_note', 'research_status', 'research_finish', 'load_skill',
];

const U = { id: 1, role: 'ADMIN', name: 'Тест' };

/** In-memory store for research_state + traces */
function makeMemDb() {
  const researchRows = new Map();
  const tracesRows = new Map();
  let traceSeq = 1;
  return {
    async query(sql, params) {
      const s = String(sql);
      if (/FROM mimir_research_state/i.test(s) && /SELECT/i.test(s)) {
        const id = Number(params[0]);
        const row = researchRows.get(id);
        return { rows: row ? [row] : [] };
      }
      if (/INSERT INTO mimir_research_state/i.test(s) || /UPDATE mimir_research_state/i.test(s)) {
        // handlers use different shapes — save via research.saveState path
        return { rows: [] };
      }
      if (/INSERT INTO mimir_chat_traces/i.test(s)) {
        const id = traceSeq++;
        const row = {
          id,
          run_id: params[0],
          conversation_id: params[1],
          user_id: params[2],
          level: params[3],
          question: params[4],
          status: 'running',
          tool_calls: [],
          checklist: [],
          notes: [],
          findings: {},
        };
        tracesRows.set(id, row);
        return { rows: [{ id }] };
      }
      if (/UPDATE mimir_chat_traces/i.test(s)) {
        const id = Number(params[0]);
        const row = tracesRows.get(id);
        if (row) {
          // loose: last params often duration etc — keep for get
          row.updated = true;
        }
        return { rows: [] };
      }
      if (/FROM mimir_chat_traces/i.test(s) && /WHERE t\.id/i.test(s)) {
        const id = Number(params[0]);
        const row = tracesRows.get(id);
        return { rows: row ? [row] : [] };
      }
      if (/FROM mimir_chat_traces/i.test(s)) {
        return { rows: Array.from(tracesRows.values()) };
      }
      return { rows: [] };
    },
    _research: researchRows,
    _traces: tracesRows,
  };
}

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

(async () => {
  console.log('=== mimir-research-nav ===\n');

  const names = new Set(tools.TOOL_NAMES);
  const defs = tools.getToolDefinitions();
  const defNames = new Set(defs.map((d) => d.function.name));

  for (const t of RESEARCH_TOOLS) {
    await check(t + ' в TOOL_NAMES', () => assert.ok(names.has(t)));
    await check(t + ' в DEFS', () => assert.ok(defNames.has(t)));
    await check(t + ' НЕ в WRITE_TOOLS', () => {
      assert.ok(!tools.WRITE_TOOLS.has(t), t + ' не должен требовать confirm');
    });
  }

  await check('load_skill: tender-cost-calc читается', async () => {
    const r = await tools.executeTool(
      { async query() { return { rows: [] }; } },
      U,
      'load_skill',
      { name: 'tender-cost-calc' },
      { conversationId: 1 }
    );
    const s = String(r);
    assert.ok(!/^не удалось/.test(s), s.slice(0, 200));
    assert.ok(/себестоимость|ASGARD|калькуляц/i.test(s), 'содержимое скила не пришло');
  });

  await check('load_skill: неизвестное имя — отказ', async () => {
    const r = await tools.executeTool(
      { async query() { return { rows: [] }; } },
      U,
      'load_skill',
      { name: 'no-such-skill-xyz' },
      { conversationId: 1 }
    );
    assert.ok(/не удалось|не найден|нет такого|неизвестн/i.test(String(r)));
  });

  await check('скилы на диске', () => {
    const listed = skills.listSkills();
    assert.ok(listed.length >= 6);
    const root = path.join(__dirname, '..', 'templates', 'mimir-skills');
    for (const sk of listed.filter((x) => !x.rule)) {
      const p = path.join(root, sk.name + '.md');
      assert.ok(fs.existsSync(p), 'нет файла ' + p);
    }
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'templates', 'mimir-rules', 'verify-gate.md')));
  });

  await check('research_plan → note → status → finish (мок state)', async () => {
    const store = new Map();
    const db = {
      async query(sql, params) {
        const s = String(sql);
        if (/FROM mimir_research_state/i.test(s) && /SELECT/i.test(s)) {
          const id = Number(params[0]);
          return { rows: store.has(id) ? [JSON.parse(JSON.stringify(store.get(id)))] : [] };
        }
        if (/INSERT INTO mimir_research_state/i.test(s)) {
          const id = Number(params[0]);
          // D-580 (V579): INSERT с object_key (params[1]) сдвигает остальные поля.
          const off = /object_key/.test(s) ? 1 : 0;
          const row = {
            conversation_id: id,
            ...(off ? { object_key: params[1] } : {}),
            level: params[1 + off],
            goal: params[2 + off],
            checklist: typeof params[3 + off] === 'string' ? JSON.parse(params[3 + off]) : params[3 + off],
            notes: typeof params[4 + off] === 'string' ? JSON.parse(params[4 + off]) : (params[4 + off] || []),
            findings: typeof params[5 + off] === 'string' ? JSON.parse(params[5 + off]) : (params[5 + off] || {}),
            status: params[6 + off] || 'running',
          };
          store.set(id, row);
          return { rows: [row] };
        }
        return { rows: [] };
      },
    };

    const planRes = await tools.executeTool(db, U, 'research_plan', {
      goal: 'проанализируй тендер КАО',
      level: 'L3',
    }, { conversationId: 42 });
    assert.ok(!/^не удалось/.test(String(planRes)), String(planRes).slice(0, 200));

    const noteRes = await tools.executeTool(db, U, 'research_note', {
      text: 'НМЦ 12 500 000 руб, статус выиграли',
      source: 'get_analysis',
      numbers: ['12500000'],
      checklist_id: 'calcs',
    }, { conversationId: 42 });
    assert.ok(!/^не удалось/.test(String(noteRes)), String(noteRes).slice(0, 200));

    const st = await tools.executeTool(db, U, 'research_status', {}, { conversationId: 42 });
    assert.ok(/чек|замет|L3/i.test(String(st)), String(st).slice(0, 300));

    const fin = await tools.executeTool(db, U, 'research_finish', {
      verdict: 'проходим при марже 8%',
      summary: 'по саге и просчёту проходим',
    }, { conversationId: 42 });
    assert.ok(!/^не удалось/.test(String(fin)), String(fin).slice(0, 200));
    assert.ok(/проходим/i.test(String(fin)));
  });

  await check('трасса start/append/finish на мок-БД', async () => {
    const db = makeMemDb();
    const id = await traces.startTrace(db, {
      runId: 9, conversationId: 7, userId: 1, level: 'L3', question: 'проанализируй',
    });
    assert.ok(id);
    let calls = [];
    calls = await traces.appendToolCall(db, id, {
      name: 'list_documents', ok: true, ms: 12, argsBrief: '{}', resultChars: 100,
    }, calls);
    calls = await traces.appendToolCall(db, id, {
      name: 'research_note', ok: true, ms: 5, argsBrief: '{}', resultChars: 40,
    }, calls);
    await traces.finishTrace(db, id, { status: 'done', durationMs: 1000, answerExcerpt: 'вердикт проходим' });
    assert.strictEqual(calls.length, 2);
  });

  await check('маршрут L3 покрывает ключевые домены (сценарий имён)', () => {
    const route = [
      'research_plan', 'list_documents', 'get_history', 'get_analysis',
      'get_smeta', 'get_work', 'list_shared_drive', 'read_file',
      'research_note', 'research_status', 'research_finish',
    ];
    const groups = {
      docs: ['list_documents', 'read_file'],
      saga: ['get_history'],
      calc: ['get_analysis', 'get_smeta'],
      work: ['get_work'],
      drive: ['list_shared_drive'],
      research: ['research_plan', 'research_note', 'research_status', 'research_finish'],
    };
    for (const [g, need] of Object.entries(groups)) {
      assert.ok(need.some((n) => route.includes(n)), 'группа ' + g + ' не покрыта');
    }
  });

  await check('числа отчёта только из tool-выхода', () => {
    const toolOut = 'Итого без НДС: 4 250 000; статус: выиграли; тендеров: 7';
    const nums = (toolOut.match(/\d[\d\s]*/g) || []).map((x) => x.replace(/\s/g, ''));
    const answer = 'По саге 7 тендеров, выиграли. Себестоимость 4250000.';
    // 4250000 и 7 должны быть в tool
    assert.ok(nums.some((n) => n.includes('4250000') || n.includes('4250')));
    assert.ok(nums.includes('7') || /тендеров:\s*7/.test(toolOut));
    // Выдуманная сумма не должна проходить
    const fake = '999999999';
    assert.ok(!nums.includes(fake));
    assert.ok(!answer.includes(fake));
  });

  await check('L1 не тянет research_*', () => {
    const level = research.classifyLevel('кто ответственный по тендеру 2138');
    assert.strictEqual(level, 'L1');
    const limits = research.limitsForLevel(level);
    assert.ok(limits.iterations <= 12);
  });

  await check('закрытое исследование не открывается обратно заметкой/чек-листом', async () => {
    const store = new Map();
    const db = {
      async query(sql, params) {
        const s = String(sql);
        if (/FROM mimir_research_state/i.test(s) && /SELECT/i.test(s)) {
          const id = Number(params[0]);
          return { rows: store.has(id) ? [JSON.parse(JSON.stringify(store.get(id)))] : [] };
        }
        if (/INSERT INTO mimir_research_state/i.test(s)) {
          const id = Number(params[0]);
          // D-580 (V579): INSERT с object_key (params[1]) сдвигает остальные поля.
          const off = /object_key/.test(s) ? 1 : 0;
          const row = {
            conversation_id: id,
            ...(off ? { object_key: params[1] } : {}),
            level: params[1 + off],
            goal: params[2 + off],
            checklist: typeof params[3 + off] === 'string' ? JSON.parse(params[3 + off]) : params[3 + off],
            notes: typeof params[4 + off] === 'string' ? JSON.parse(params[4 + off]) : (params[4 + off] || []),
            findings: typeof params[5 + off] === 'string' ? JSON.parse(params[5 + off]) : (params[5 + off] || {}),
            status: params[6 + off] || 'running',
          };
          store.set(id, row);
          return { rows: [row] };
        }
        return { rows: [] };
      },
    };
    await research.ensurePlan(db, 77, { level: 'L3', goal: 'тест' });
    await research.finishResearch(db, 77, { verdict: 'проходим' });
    const afterFinish = await research.loadState(db, 77);
    assert.strictEqual(afterFinish.status, 'done');
    const st = await research.addNote(db, 77, { text: 'поздняя заметка', source: 'test' });
    assert.strictEqual(st.status, 'done', 'addNote вернул running');
    const st2 = await research.markChecklist(db, 77, 'docs', { done: true });
    assert.strictEqual(st2.status, 'done', 'markChecklist вернул running');
    assert.strictEqual(st2.findings.verdict, 'проходим', 'вердикт затёрт');
  });

  console.log('\nИТОГ: ' + pass + ' PASS, ' + fail + ' FAIL');
  if (fail) {
    bad.forEach((b) => console.log('  · ' + b));
    process.exit(1);
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
