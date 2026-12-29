'use strict';
/**
 * mimir-subagents.js — субагенты чата Мимира (D-580, WP8).
 *
 * Слой с нуля; Conductor НЕ используется (мёртвый модуль).
 * Мимир спавнит 1–3 агентов-помощников с ИЗОЛИРОВАННЫМ контекстом, каждый
 * работает только read-инструментами от имени того же пользователя, с
 * проверкой прав на каждом шаге, возвращает JSON {summary, facts[], sources[],
 * gaps[]} + полный answer_text/prompt_sent для модалки (как в Cursor).
 *
 * Лимиты: ≤3 активных на ход, ≤2 параллельно (свой семафор), maxTurns 6–10,
 * таймаут 120–180 с, учитываются токены/стоимость. Вложенность запрещена.
 */
const crypto = require('crypto');
const aiProvider = require('./ai-provider');
const agentTools = require('./mimir-agent-tools');
const types = require('./mimir-subagent-types');

const MAX_ACTIVE_PER_TURN = 3;
const MAX_PARALLEL = 2;
const HARD_MAX_TURNS = 10;

/** Свой семафор (не Conductor): не больше MAX_PARALLEL агентов одновременно. */
const sem = { active: 0, queue: [] };
function acquireSlot() {
  if (sem.active < MAX_PARALLEL) { sem.active++; return Promise.resolve(); }
  return new Promise((resolve) => sem.queue.push(resolve));
}
function releaseSlot() {
  const next = sem.queue.shift();
  if (next) next(); else sem.active = Math.max(0, sem.active - 1);
}
function semState() { return { active: sem.active, queued: sem.queue.length, max: MAX_PARALLEL }; }

/** Живые агенты: id → {row, abort, listeners, promise, steerQueue}. */
const LIVE = new Map();

/** Слушатели SSE по conversationId: convId → Set<fn(event)> */
const LISTENERS = new Map();
function subscribe(conversationId, fn) {
  const id = Number(conversationId) || 0;
  if (!id) return () => {};
  if (!LISTENERS.has(id)) LISTENERS.set(id, new Set());
  LISTENERS.get(id).add(fn);
  return () => { const s = LISTENERS.get(id); if (s) s.delete(fn); };
}
function emit(conversationId, ev) {
  const id = Number(conversationId) || 0;
  const s = LISTENERS.get(id);
  if (!s) return;
  for (const fn of s) { try { fn(ev); } catch (_) {} }
}

/** Учёт токенов/стоимости (грубая оценка, та же логика что в ai-models). */
function estimateCost(inTok, outTok, model) {
  try {
    const m = require('./ai-models');
    if (m && typeof m.costFor === 'function') return Number(m.costFor(model, inTok, outTok)) || 0;
  } catch (_) {}
  return 0;
}

function buildPromptMandate(agentType, goal, context, instructions) {
  const t = agentType || {};
  return [
    t.prompt || 'Ты — агент-помощник Мимира. Только чтение данных.',
    '',
    'ПРАВИЛА:',
    '1. У тебя только read-инструменты. Никаких изменений данных.',
    '2. Ты не видишь историю чата — только этот запрос и context. Не выдумывай факты.',
    '3. Работай от имени пользователя; права проверяются на каждом вызове.',
    '4. Верни финалом СТРОГО JSON: {"summary":"...","facts":[{"text":"...","source":"..."}],"sources":[{"id":"...","name":"..."}],"gaps":["..."]}.',
    '   summary — сжатая выжимка (≤4000 символов), facts — конкретные факты с источником, gaps — что не нашлось.',
    '5. Не больше ' + (t.maxTurns || 7) + ' шагов. Если данных нет — честно скажи в gaps.',
    '',
    'ЗАДАЧА: ' + String(goal || '').slice(0, 2000),
    (context ? '\nКОНТЕКСТ ОТ МИМИРА:\n' + String(typeof context === 'string' ? context : JSON.stringify(context)).slice(0, 4000) : ''),
    (instructions ? '\nДОПОЛНИТЕЛЬНЫЕ ИНСТРУКЦИИ:\n' + String(instructions).slice(0, 2000) : ''),
  ].join('\n');
}

/** Разобрать финальный JSON-ответ агента (with fallback summary). */
function parseAgentAnswer(text) {
  const s = String(text || '').trim();
  const out = { summary: s.slice(0, 4000), facts: [], sources: [], gaps: [] };
  if (!s) return out;
  try {
    const m = s.match(/\{[\s\S]*\}/);
    if (m) {
      const j = JSON.parse(m[0]);
      if (typeof j.summary === 'string' && j.summary.trim()) out.summary = j.summary.trim().slice(0, 4000);
      if (Array.isArray(j.facts)) out.facts = j.facts.slice(0, 50).map((f) => (typeof f === 'string' ? { text: f } : { text: String((f && f.text) || '').slice(0, 1000), source: f && f.source ? String(f.source).slice(0, 200) : undefined }));
      if (Array.isArray(j.sources)) out.sources = j.sources.slice(0, 50).map((x) => (typeof x === 'string' ? { name: x } : { id: x && x.id, name: x && (x.name || x.title || x.url), url: x && x.url }));
      if (Array.isArray(j.gaps)) out.gaps = j.gaps.slice(0, 20).map((g) => String(g).slice(0, 500));
    }
  } catch (_) { /* сырой текст уже в summary */ }
  return out;
}

/** Ждать завершения агента с таймаутом. */
function waitLive(id, timeoutMs) {
  const live = LIVE.get(Number(id));
  if (!live) return Promise.resolve(null);
  return Promise.race([
    live.promise,
    new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), Math.max(1000, Number(timeoutMs) || 30000))),
  ]);
}

/**
 * Запустить субагента (асинхронно).
 * @param {object} db
 * @param {object} user
 * @param {{type?:string, goal:string, instructions?:string, context?:any, model?:string, allowed_tools?:string[], turnId?:string}} args
 * @param {{conversationId?:number, runId?:number, contextRef?:object, log?:object, maxAgents?:number}} opts
 * @returns {Promise<{ok:boolean, id?:number, error?:string}>}
 */
async function spawn(db, user, args, opts) {
  const o = opts || {};
  const a = args || {};
  const goal = String(a.goal || '').trim();
  if (!goal) return { ok: false, error: 'нужен goal — задача субагенту' };
  const convId = Number(o.conversationId) || 0;
  const uid = Number(user && user.id) || 0;
  if (!uid) return { ok: false, error: 'не удалось определить пользователя' };
  // Лимит активных агентов на беседу (3).
  const activeOnConv = Array.from(LIVE.values()).filter((x) => x.row.parent_conversation_id === convId && ['pending', 'running'].includes(x.status)).length;
  if (activeOnConv >= (Number(o.maxAgents) || MAX_ACTIVE_PER_TURN)) {
    return { ok: false, error: 'лимит агентов на ход исчерпан (' + MAX_ACTIVE_PER_TURN + ')' };
  }
  const t = types.resolveType(a.type, a.allowed_tools, goal);
  // Запрещаем write-инструменты даже если модель попросила.
  const allowed = t.allowed_tools.filter((n) => !agentTools.WRITE_TOOLS.has(n));
  const promptSent = buildPromptMandate(t, goal, a.context, a.instructions);
  const runId = Number(o.runId) || null;
  let row = {
    parent_conversation_id: convId || null,
    parent_turn_id: a.turnId || null,
    run_id: runId,
    user_id: uid,
    type: t.id,
    goal: goal.slice(0, 2000),
    instructions: a.instructions ? String(a.instructions).slice(0, 2000) : null,
    status: 'running',
    prompt_sent: promptSent,
    answer_text: null,
    result_summary: null,
    facts: [], sources: [], gaps: [], tool_calls: [],
    tokens_in: 0, tokens_out: 0, cost_rub: 0,
    started_at: new Date().toISOString(),
  };
  try {
    const r = await db.query(
      `INSERT INTO mimir_chat_subagents
         (parent_conversation_id, parent_turn_id, run_id, user_id, type, goal, instructions,
          status, prompt_sent, started_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'running',$8,NOW())
       RETURNING id`,
      [row.parent_conversation_id, row.parent_turn_id, row.run_id, uid, row.type, row.goal,
        row.instructions, promptSent]
    );
    row.id = Number(r.rows[0].id);
  } catch (e) {
    if (String(e.code || '') === '42P01') return { ok: false, error: 'таблица субагентов не применена (V582)' };
    return { ok: false, error: e.message || 'ошибка создания субагента' };
  }

  const abort = { cancelled: false };
  const live = {
    row, abort, status: 'running',
    steerQueue: [], promise: null,
    parent_conversation_id: convId, user_id: uid,
  };
  LIVE.set(row.id, live);
  emit(convId, { type: 'subagent', id: row.id, subtype: row.type, status: 'running', goal: row.goal, label: t.label });

  live.promise = (async () => {
    await acquireSlot();
    try {
      const result = await runAgent({ db, user, agentType: t, allowed, promptSent, row, abort, live, model: a.model, log: o.log, contextRef: o.contextRef, conversationId: convId });
      live.status = 'done';
      emit(convId, { type: 'subagent', id: row.id, subtype: row.type, status: 'done', goal: row.goal, summary_preview: result.summary.slice(0, 300), facts_count: result.facts.length, ms: result.ms });
      return result;
    } catch (e) {
      const cancelled = abort.cancelled || (e && e.code === 'ABORT');
      const status = cancelled ? 'cancelled' : 'error';
      live.status = status;
      const errText = cancelled ? 'отменён' : (e && e.message ? e.message : 'ошибка субагента');
      try {
        await db.query(
          `UPDATE mimir_chat_subagents SET status = $2, error_text = $3, finished_at = NOW() WHERE id = $1`,
          [row.id, status, errText.slice(0, 1000)]
        );
      } catch (_) {}
      emit(convId, { type: 'subagent', id: row.id, subtype: row.type, status, goal: row.goal, error: errText.slice(0, 300) });
      return { error: errText, status };
    } finally {
      releaseSlot();
      setTimeout(() => { LIVE.delete(row.id); }, 60000);
    }
  })();

  return { ok: true, id: row.id, type: t.id, status: 'running' };
}

/**
 * Мини-цикл LLM + read-инструменты. Изолированный контекст (только promptSent).
 */
async function runAgent({ db, user, agentType, allowed, promptSent, row, abort, live, model, log, contextRef, conversationId }) {
  const startedAt = Date.now();
  const deadline = startedAt + (Number(agentType.timeoutMs) || 120000);
  const maxTurns = Math.min(HARD_MAX_TURNS, Math.max(2, Number(agentType.maxTurns) || 7));
  const tools = agentTools.getToolDefinitions().filter((d) => allowed.includes(d.function.name));
  const messages = [{ role: 'user', content: promptSent }];
  const toolCalls = [];
  let tokensIn = 0; let tokensOut = 0; let lastAnswer = '';
  const useModel = String(model || process.env.MIMIR_SUBAGENT_MODEL || '').trim() || undefined;

  for (let iter = 0; iter < maxTurns; iter++) {
    if (abort.cancelled) throw Object.assign(new Error('cancelled'), { code: 'ABORT' });
    if (Date.now() > deadline) break;
    // Steer-сообщения от родителя (send_to_agent) — вклиниваем перед шагом.
    if (live && live.steerQueue.length) {
      const extra = live.steerQueue.splice(0);
      messages.push({ role: 'user', content: '[Уточнение от Мимира]: ' + extra.join('\n') });
    }
    let textOut = ''; let calls = null;
    const stream = await aiProvider.stream({
      system: 'Ты — субагент Мимира. Только чтение. Верни JSON {summary, facts, sources, gaps}.',
      messages,
      tools,
      maxTokens: 2500,
      temperature: 0.2,
      model: useModel,
      reasoning: { enabled: false },
    });
    for await (const chunk of aiProvider.parseStream(stream)) {
      if (chunk.type === 'text' && chunk.content) textOut += chunk.content;
      else if (chunk.type === 'tool_calls' && Array.isArray(chunk.toolCalls)) calls = chunk.toolCalls;
      else if (chunk.type === 'usage' && chunk.usage) {
        tokensIn += Number(chunk.usage.inputTokens) || 0;
        tokensOut += Number(chunk.usage.outputTokens) || 0;
      }
    }
    if (textOut) lastAnswer = textOut;
    if (!calls || !calls.length) break;
    messages.push({ role: 'assistant', content: textOut || null, tool_calls: calls });
    for (const tc of calls) {
      if (abort.cancelled) throw Object.assign(new Error('cancelled'), { code: 'ABORT' });
      const name = tc.function && tc.function.name;
      let args = {};
      try { args = JSON.parse((tc.function && tc.function.arguments) || '{}'); } catch (_) { args = {}; }
      const t0 = Date.now();
      let res = ''; let ok = true;
      if (agentTools.WRITE_TOOLS.has(name) || !allowed.includes(name)) {
        res = 'нельзя: субагенту разрешено только чтение и только белый список инструментов';
        ok = false;
      } else {
        try {
          const out = await agentTools.executeTool(db, user, name, args, {
            contextRef: contextRef || null, conversationId,
          });
          res = String(out == null ? '' : out);
          ok = !/^не удалось/.test(res) && !/\[NO_ACCESS\]|\[NOT_FOUND\]/.test(res) && !/^нельзя/.test(res);
        } catch (e) {
          ok = false; res = 'ошибка инструмента: ' + (e.message || '');
        }
      }
      const ms = Date.now() - t0;
      toolCalls.push({ name, ok, ms, chars: res.length, error: ok ? undefined : res.slice(0, 200) });
      messages.push({ role: 'tool', tool_call_id: tc.id, content: String(res).slice(0, 8000) });
    }
    // Периодически сохраняем прогресс (для модалки/наблюдаемости).
    try {
      await db.query(
        `UPDATE mimir_chat_subagents SET tool_calls = $2::jsonb, tokens_in = $3, tokens_out = $4, cost_rub = $5 WHERE id = $1`,
        [row.id, JSON.stringify(toolCalls.slice(-40)), tokensIn, tokensOut, estimateCost(tokensIn, tokensOut, useModel)]
      );
    } catch (_) {}
  }

  // Если модель так и не дала текста — один финальный проход без инструментов.
  if (!String(lastAnswer || '').trim() && !abort.cancelled) {
    try {
      const fin = await aiProvider.complete({
        system: 'Верни финальный JSON {"summary","facts","sources","gaps"} по уже собранным данным.',
        messages,
        maxTokens: 1500, temperature: 0.1,
        model: useModel,
      });
      lastAnswer = (typeof fin === 'string') ? fin : (fin && (fin.text || fin.content)) || '';
    } catch (_) {}
  }
  const parsed = parseAgentAnswer(lastAnswer);
  const answerText = String(lastAnswer || parsed.summary || '').trim().slice(0, 12000);
  const ms = Date.now() - startedAt;
  const cost = estimateCost(tokensIn, tokensOut, useModel);
  try {
    await db.query(
      `UPDATE mimir_chat_subagents
          SET status = 'done', result_summary = $2, answer_text = $3, facts = $4::jsonb,
              sources = $5::jsonb, gaps = $6::jsonb, tool_calls = $7::jsonb,
              tokens_in = $8, tokens_out = $9, cost_rub = $10, finished_at = NOW(),
              error_text = NULL
        WHERE id = $1`,
      [row.id, parsed.summary.slice(0, 4000), answerText, JSON.stringify(parsed.facts),
        JSON.stringify(parsed.sources), JSON.stringify(parsed.gaps), JSON.stringify(toolCalls.slice(-60)),
        tokensIn, tokensOut, cost]
    );
  } catch (_) {}
  return {
    summary: parsed.summary, facts: parsed.facts, sources: parsed.sources, gaps: parsed.gaps,
    answer_text: answerText, tool_calls: toolCalls, tokens_in: tokensIn, tokens_out: tokensOut, cost_rub: cost, ms,
  };
}

/** Дождаться одного/нескольких агентов и вернуть их результаты. */
async function wait(db, ids, timeoutMs, conversationId) {
  const list = (Array.isArray(ids) ? ids : [ids]).map((x) => Number(x)).filter(Boolean);
  if (!list.length) return { ok: false, error: 'нужен ids' };
  const results = [];
  await Promise.all(list.map(async (id) => {
    const live = LIVE.get(id);
    if (live) {
      const r = await waitLive(id, timeoutMs);
      if (r && r.timeout) {
        results.push({ id, status: live.status, timeout: true });
        return;
      }
    }
    // Читаем актуальную строку из БД (агент мог завершиться/умереть).
    let row = null;
    try {
      row = (await db.query(
        `SELECT id, type, goal, status, result_summary, facts, sources, gaps, error_text, tokens_in, tokens_out, cost_rub, started_at, finished_at
           FROM mimir_chat_subagents WHERE id = $1`, [id]
      )).rows[0];
    } catch (_) {}
    if (!row) { results.push({ id, status: 'not_found' }); return; }
    results.push({
      id: Number(row.id), type: row.type, goal: row.goal, status: row.status,
      summary: row.result_summary || '', facts: row.facts || [], sources: row.sources || [],
      gaps: row.gaps || [], error: row.error_text || null,
      tokens_in: row.tokens_in, tokens_out: row.tokens_out, cost_rub: Number(row.cost_rub) || 0,
    });
  }));
  void conversationId;
  return { ok: true, agents: results };
}

/** Доуточнить работающего агента (Steer): вклинится на следующем шаге. */
async function send(db, user, id, message) {
  const aid = Number(id) || 0;
  const msg = String(message || '').trim();
  if (!aid || !msg) return { ok: false, error: 'нужны id и message' };
  const live = LIVE.get(aid);
  if (!live) {
    // Агент уже завершён — запускаем новый с тем же типом и уточнением.
    return { ok: false, error: 'агент уже завершён — создай нового с уточнением' };
  }
  if (live.status !== 'running' && live.status !== 'pending') return { ok: false, error: 'агент уже завершён' };
  live.steerQueue.push(msg.slice(0, 2000));
  return { ok: true, id: aid, queued: true };
}

/** Список активных/последних агентов беседы. */
async function list(db, user, conversationId, limit) {
  const convId = Number(conversationId) || 0;
  const uid = Number(user && user.id) || 0;
  if (!convId) return [];
  try {
    const r = await db.query(
      `SELECT id, parent_conversation_id, run_id, user_id, type, goal, status, result_summary,
              jsonb_array_length(COALESCE(facts,'[]'::jsonb)) AS facts_count,
              tokens_in, tokens_out, cost_rub, error_text, started_at, finished_at, created_at
         FROM mimir_chat_subagents
        WHERE parent_conversation_id = $1 AND user_id = $2
        ORDER BY id DESC LIMIT $3`,
      [convId, uid, Math.min(50, Number(limit) || 20)]
    );
    return r.rows || [];
  } catch (e) {
    if (String(e.code || '') === '42P01') return [];
    throw e;
  }
}

/** Полная запись агента для модалки (prompt_sent/answer_text/tool_calls). */
async function getOne(db, user, id) {
  const aid = Number(id) || 0;
  if (!aid) return null;
  try {
    const row = (await db.query(
      `SELECT id, parent_conversation_id, run_id, user_id, type, goal, instructions, status,
              result_summary, answer_text, prompt_sent, facts, sources, gaps, tool_calls,
              tokens_in, tokens_out, cost_rub, error_text, started_at, finished_at, created_at
         FROM mimir_chat_subagents WHERE id = $1`, [aid]
    )).rows[0];
    if (!row) return null;
    const uid = Number(user && user.id) || 0;
    const isAdmin = String((user && user.role) || '') === 'ADMIN';
    if (Number(row.user_id) !== uid && !isAdmin) return null;
    // Если это личная беседа другого пользователя — уже отсечено выше.
    return row;
  } catch (e) {
    if (String(e.code || '') === '42P01') return null;
    throw e;
  }
}

/** Отменить всех агентов беседы (отмена хода/закрытие). */
function cancelAll(conversationId) {
  const convId = Number(conversationId) || 0;
  let n = 0;
  for (const live of LIVE.values()) {
    if (convId && live.row.parent_conversation_id !== convId) continue;
    if (live.status === 'running' || live.status === 'pending') {
      live.abort.cancelled = true;
      n++;
    }
  }
  return n;
}

/** Sweeper: пометить зависших running старше 10 минут как interrupted/error. */
async function sweepStale(db, log) {
  try {
    const r = await db.query(
      `UPDATE mimir_chat_subagents
          SET status = 'error', error_text = COALESCE(error_text, 'interrupted: агент завис/рестарт сервиса'),
              finished_at = COALESCE(finished_at, NOW())
        WHERE status IN ('pending','running') AND started_at < NOW() - INTERVAL '10 minutes'`
    );
    if ((r.rowCount || 0) > 0 && log) log.warn('[mimir-subagents] закрыто зависших агентов: ' + r.rowCount);
    return r.rowCount || 0;
  } catch (e) {
    if (String(e.code || '') !== '42P01' && log) log.warn({ err: e.message }, '[mimir-subagents] sweepStale');
    return 0;
  }
}

module.exports = {
  MAX_ACTIVE_PER_TURN, MAX_PARALLEL, HARD_MAX_TURNS,
  spawn, wait, send, list, getOne, cancelAll, sweepStale,
  subscribe, emit, parseAgentAnswer, buildPromptMandate,
  semState, __live: LIVE,
};
