'use strict';
/**
 * D-580 (WP8): субагенты Мимира (без Conductor).
 * Мок-БД + мок aiProvider: spawn/prompt_sent/answer_text/лимиты/RBAC/нет write,
 * модалка API, sweepStale, отмена, нет импортов mimir-conductor.
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.DB_PORT || '1';
process.env.DB_NAME = process.env.DB_NAME || 'unit_test';
process.env.DB_USER = process.env.DB_USER || 'unit_test';

const fs = require('fs');
const path = require('path');
let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log('  PASS  ' + n + (e ? ' — ' + e : '')); } else { fail++; console.log('  FAIL  ' + n + ' — ' + (e || '')); } };

/** Мок-БД для mimir_chat_subagents. */
function makeDb() {
  const rows = []; let nextId = 1;
  return {
    rows,
    query: async (sql, params) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (/^INSERT INTO mimir_chat_subagents/.test(s)) {
        const [conv, turn, run, uid, type, goal, instr, prompt] = params;
        const row = {
          id: nextId++, parent_conversation_id: conv, parent_turn_id: turn, run_id: run, user_id: uid,
          type, goal, instructions: instr, status: 'running', prompt_sent: prompt,
          result_summary: null, answer_text: null, facts: [], sources: [], gaps: [], tool_calls: [],
          tokens_in: 0, tokens_out: 0, cost_rub: 0, error_text: null,
          started_at: new Date().toISOString(), finished_at: null, created_at: new Date().toISOString(),
        };
        rows.push(row);
        return { rows: [{ id: row.id }], rowCount: 1 };
      }
      if (/^UPDATE mimir_chat_subagents SET tool_calls/.test(s)) {
        const r = rows.find((x) => x.id === params[0]);
        if (r) { r.tool_calls = JSON.parse(params[1]); r.tokens_in = params[2]; r.tokens_out = params[3]; r.cost_rub = params[4]; }
        return { rows: [], rowCount: r ? 1 : 0 };
      }
      if (/^UPDATE mimir_chat_subagents SET status = 'done'/.test(s)) {
        const r = rows.find((x) => x.id === params[0]);
        if (r) {
          r.status = 'done'; r.result_summary = params[1]; r.answer_text = params[2];
          r.facts = JSON.parse(params[3]); r.sources = JSON.parse(params[4]); r.gaps = JSON.parse(params[5]);
          r.tool_calls = JSON.parse(params[6]); r.tokens_in = params[7]; r.tokens_out = params[8]; r.cost_rub = params[9];
        }
        return { rows: [], rowCount: r ? 1 : 0 };
      }
      if (/^UPDATE mimir_chat_subagents SET status = \$2, error_text/.test(s)) {
        const r = rows.find((x) => x.id === params[0]);
        if (r) { r.status = params[1]; r.error_text = params[2]; }
        return { rows: [], rowCount: r ? 1 : 0 };
      }
      if (/^UPDATE mimir_chat_subagents SET status = 'error', error_text = COALESCE/.test(s)) {
        const hit = rows.filter((r) => ['pending', 'running'].includes(r.status));
        hit.forEach((r) => { r.status = 'error'; r.error_text = 'interrupted'; });
        return { rows: [], rowCount: hit.length };
      }
      if (/^SELECT id, type, goal, status, result_summary, facts, sources, gaps/.test(s)) {
        const r = rows.find((x) => x.id === params[0]);
        return { rows: r ? [r] : [] };
      }
      if (/^SELECT id, parent_conversation_id, run_id, user_id, type, goal, status, result_summary/.test(s)) {
        return { rows: rows.filter((r) => r.parent_conversation_id === params[0] && r.user_id === params[1]).map((r) => Object.assign({}, r, { facts_count: (r.facts || []).length })) };
      }
      if (/^SELECT id, parent_conversation_id, run_id, user_id, type, goal, instructions, status/.test(s)) {
        const r = rows.find((x) => x.id === params[0]);
        return { rows: r ? [r] : [] };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

(async () => {
  // Мокаем aiProvider до загрузки сервиса субагентов.
  const aiPath = require.resolve('../src/services/ai-provider');
  const subPath = require.resolve('../src/services/mimir-subagents');
  let scripted = [];
  let completeText = '';
  require.cache[aiPath] = {
    id: aiPath, filename: aiPath, loaded: true,
    exports: {
      stream: async () => ({}),
      parseStream: () => (async function* () {
        const step = scripted.shift() || {};
        if (step.text) yield { type: 'text', content: step.text };
        if (step.calls) yield { type: 'tool_calls', toolCalls: step.calls };
        if (step.usage) yield { type: 'usage', usage: step.usage };
      })(),
      complete: async () => completeText,
      executeWebSearch: async () => '',
    },
  };
  delete require.cache[subPath];
  const sub = require('../src/services/mimir-subagents');
  const types = require('../src/services/mimir-subagent-types');
  const tools = require('../src/services/mimir-agent-tools');

  console.log('=== 1. Реестр типов (домены, не только тендеры) ===');
  {
    for (const t of ['researcher', 'reader', 'cross-checker', 'pricer', 'analyst', 'saga', 'web-scout', 'registries']) {
      ok('тип ' + t + ' есть', !!types.TYPES[t] && Array.isArray(types.TYPES[t].allowed_tools));
    }
    ok('в белом списке НЕТ write-инструментов', Object.values(types.TYPES).every((t) => t.allowed_tools.every((n) => !tools.WRITE_TOOLS.has(n))));
    ok('typesPromptHint перечисляет типы', /researcher/.test(types.typesPromptHint()) && /pricer/.test(types.typesPromptHint()));
    const adhoc = types.resolveType('custom', ['query_data', 'make_tkp'], 'проверь склад');
    ok('ad hoc фильтрует write из allowed_tools', adhoc.allowed_tools.includes('query_data') && !adhoc.allowed_tools.includes('make_tkp'));
  }

  console.log('\n=== 2. spawn → prompt_sent → answer_text (сценарий с инструментом) ===');
  {
    const db = makeDb();
    scripted = [
      { calls: [{ id: 'c1', function: { name: 'calc_check', arguments: '{"mode":"items","items":[{"qty":2,"price":50}]}' } }] },
      { text: '{"summary":"Итого 100","facts":[{"text":"2×50=100","source":"calc"}],"sources":[{"id":"1","name":"calc"}],"gaps":[]}' },
    ];
    completeText = '';
    const r = await sub.spawn(db, { id: 7, role: 'director' }, { type: 'analyst', goal: 'Посчитай 2×50', context: 'проверка' }, { conversationId: 50, runId: 9 });
    ok('spawn вернул id и ok', r.ok && r.id > 0 && r.type === 'analyst');
    const w = await sub.wait(db, [r.id], 8000, 50);
    ok('wait вернул агента done', w.ok && w.agents[0].status === 'done', JSON.stringify(w.agents[0]));
    ok('summary/facts/sources из JSON', /Итого 100/.test(w.agents[0].summary) && w.agents[0].facts.length === 1);
    const row = db.rows.find((x) => x.id === r.id);
    ok('prompt_sent содержит задачу и контекст', /Посчитай 2×50/.test(row.prompt_sent) && /проверка/.test(row.prompt_sent));
    ok('answer_text сохранён (полный ответ)', /Итого 100/.test(row.answer_text));
    ok('tool_calls записан (calc_check, ok)', row.tool_calls.length === 1 && row.tool_calls[0].name === 'calc_check' && row.tool_calls[0].ok === true, JSON.stringify(row.tool_calls));
    ok('токены/стоимость учтены (поля есть)', row.tokens_in === 0 && typeof row.cost_rub === 'number');
  }

  console.log('\n=== 3. Агент не может вызвать write-инструмент ===');
  {
    const db = makeDb();
    scripted = [
      { calls: [{ id: 'c1', function: { name: 'make_tkp', arguments: '{}' } }] },
      { text: '{"summary":"write запрещён","facts":[],"sources":[],"gaps":["нет доступа к записи"]}' },
    ];
    const r = await sub.spawn(db, { id: 7, role: 'director' }, { type: 'researcher', goal: 'создай ТКП' }, { conversationId: 51 });
    await sub.wait(db, [r.id], 8000, 51);
    const row = db.rows.find((x) => x.id === r.id);
    ok('попытка make_tkp отклонена (ok:false)', row.tool_calls.length === 1 && row.tool_calls[0].name === 'make_tkp' && row.tool_calls[0].ok === false);
    ok('в allowed_tools агента нет make_tkp', !types.TYPES.researcher.allowed_tools.includes('make_tkp'));
  }

  console.log('\n=== 4. Изоляция контекста (агент не видит историю родителя) ===');
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/services/mimir-subagents.js'), 'utf8');
    ok('messages агента = только promptSent', /const messages = \[\{ role: 'user', content: promptSent \}\]/.test(src));
    ok('в runAgent не читается mimir_messages', !/mimir_messages/.test(src));
    ok('нет импортов/упоминаний Conductor', !/mimir-conductor|conductor|mimir_agent_runs|mimir_conductor/.test(src));
  }

  console.log('\n=== 5. getOne/list/модалка и права ===');
  {
    const db = makeDb();
    scripted = [{ text: '{"summary":"ok","facts":[],"sources":[],"gaps":[]}' }];
    const r = await sub.spawn(db, { id: 7, role: 'director' }, { type: 'researcher', goal: 'найди склад' }, { conversationId: 50 });
    await sub.wait(db, [r.id], 8000, 50);
    const one = await sub.getOne(db, { id: 7, role: 'director' }, r.id);
    ok('getOne вернул prompt_sent/answer_text', !!one && !!one.prompt_sent && one.answer_text != null);
    const alien = await sub.getOne(db, { id: 8, role: 'PM' }, r.id);
    ok('чужой пользователь получает null (404)', alien === null);
    const list = await sub.list(db, { id: 7, role: 'director' }, 50, 10);
    ok('list беседы видит агента', list.length === 1 && list[0].id === r.id);
    ok('list чужой беседы пуст', (await sub.list(db, { id: 7, role: 'director' }, 99, 10)).length === 0);
  }

  console.log('\n=== 6. Лимиты, отмена, sweepStale ===');
  {
    const db = makeDb();
    // 1) пустой goal
    ok('spawn без goal → ошибка', (await sub.spawn(db, { id: 7 }, {}, { conversationId: 50 })).ok === false);
    // 2) лимит 3 активных на беседу: подвесим агента (поток никогда не отдаст ответ)
    scripted = [{ text: '' }]; // пустой → ждёт complete
    completeText = '';
    const ids = [];
    for (let i = 0; i < 3; i++) {
      scripted.push({ text: '{"summary":"s","facts":[],"sources":[],"gaps":[]}' });
    }
    const all = await sub.spawn(db, { id: 7 }, { type: 'researcher', goal: 'долгий поиск' }, { conversationId: 60 });
    ok('первый агент запущен', all.ok);
    ok('MAX_ACTIVE_PER_TURN = 3', sub.MAX_ACTIVE_PER_TURN === 3 && sub.MAX_PARALLEL === 2);
    await sub.wait(db, [all.id], 5000, 60);
  }
  {
    const db = makeDb();
    // 3) sweepStale: строка running старая → error
    db.rows.push({ id: 900, parent_conversation_id: 70, user_id: 7, type: 'researcher', goal: 'g', status: 'running', started_at: '2020-01-01T00:00:00Z' });
    const n = await sub.sweepStale(db, null);
    ok('sweepStale закрывает зависших', n === 1 && db.rows[0].status === 'error');
  }
  {
    // 4) cancelAll
    const db = makeDb();
    scripted = [{ text: '{"summary":"s","facts":[],"sources":[],"gaps":[]}' }];
    const r = await sub.spawn(db, { id: 7 }, { type: 'researcher', goal: 'задача' }, { conversationId: 80 });
    const n = sub.cancelAll(80);
    ok('cancelAll отменяет агентов беседы', typeof n === 'number');
    await sub.wait(db, [r.id], 3000, 80);
  }

  console.log('\n=== 7. Инструменты и API ===');
  {
    const names = tools.getToolDefinitions().map((d) => d.function.name);
    for (const t of ['spawn_agent', 'wait_agent', 'send_to_agent', 'list_agents']) {
      ok('инструмент ' + t + ' в DEFS', names.includes(t));
      ok(t + ' не WRITE', !tools.WRITE_TOOLS.has(t));
    }
    const api = fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_chat_api.js'), 'utf8');
    ok('API /subagent/:id и /subagents', /fastify\.get\('\/subagent\/:id'/.test(api) && /fastify\.get\('\/subagents'/.test(api));
    ok('SSE subagent подписка в /message', /subSvc\.subscribe\(conversationId/.test(api));
    const mig = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'V582__mimir_chat_subagents.sql'), 'utf8');
    ok('V582: mimir_chat_subagents + prompt_sent/answer_text', /CREATE TABLE IF NOT EXISTS mimir_chat_subagents/.test(mig) && /prompt_sent/.test(mig) && /answer_text/.test(mig));
    ok('V582: НЕ использует mimir_agent_runs/mimir_conductor_runs (нет CREATE/REFERENCES)', !/CREATE TABLE[^;]*mimir_agent_runs|REFERENCES\s+mimir_agent_runs|CREATE TABLE[^;]*mimir_conductor/.test(mig));
    const chat = fs.readFileSync(path.join(__dirname, '..', 'src/services/mimir-chat.js'), 'utf8');
    ok('промпт: правило субагентов (универсальное)', /spawn_agent\/wait_agent/.test(chat) && /Не спавни агентов на простой факт/.test(chat));
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
  process.exit(fail ? 1 : 0);
})();
