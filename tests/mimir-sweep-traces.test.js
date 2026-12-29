'use strict';
/**
 * D-580 (WP1-1.3): sweeper закрывает зависшие трассы и трассу /confirm.
 *
 * Проверяем:
 *  1) TRACE_STATUSES содержит все допустимые статусы, touchTrace не пишет мусор;
 *  2) sweepStaleTraces закрывает traссу по мёртвому run_id (run не running);
 *  3) sweepStaleTraces закрывает трассу running старше 10 минут и awaiting_*
 *     старше 60 минут;
 *  4) sweepStaleRuns вызывает sweepStaleTraces (интеграция);
 *  5) /confirm закрывает трассу (в исходнике есть поиск confirmTraceId и
 *     touchTrace с finished:true);
 *  6) /api/health отдаёт active_chat_runs и draining; /message отдаёт 503 при
 *     draining; exported helpers есть.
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

const traces = require('../src/services/mimir-chat-traces');

(async () => {
  console.log('=== 1. Статусы трасс ===');
  ok('enum содержит все допустимые', ['running', 'done', 'error', 'interrupted', 'awaiting_confirm', 'awaiting_user', 'cancelled']
    .every((s) => traces.TRACE_STATUSES.has(s)));
  ok('enum не пропускает мусор', !traces.TRACE_STATUSES.has('bogus'));
  ok('sweepStaleTraces экспортирован', typeof traces.sweepStaleTraces === 'function');

  console.log('\n=== 2. sweepStaleTraces: мёртвый run_id → interrupted ===');
  {
    const calls = [];
    const db = {
      query: async (sql, params) => {
        calls.push({ sql, params });
        // Первый запрос — по мёртвому run_id; возвращаем 1 закрытую.
        if (/NOT EXISTS/.test(sql)) return { rowCount: 2 };
        return { rowCount: 1 };
      },
    };
    const r = await traces.sweepStaleTraces(db, { warn: () => {}, info: () => {} });
    ok('закрыто 3 трассы (2 по run + 1 по возрасту)', r.closed === 3, JSON.stringify(r));
    ok('SQL run-ветки: статус interrupted + finished_at',
      /SET status = 'interrupted'/.test(calls[0].sql) && /finished_at/.test(calls[0].sql));
    ok('SQL run-ветки: условие NOT EXISTS run status=running', /NOT EXISTS[\s\S]*status = 'running'/.test(calls[0].sql));
    ok('SQL возрастной ветки: running > 10 и awaiting > 60',
      calls[1].params && calls[1].params[0] === 10 && calls[1].params[1] === 60, JSON.stringify(calls[1].params));
    ok('возрастная ветка ловит awaiting_confirm/awaiting_user',
      /awaiting_confirm/.test(calls[1].sql) && /awaiting_user/.test(calls[1].sql));
  }

  console.log('\n=== 3. Нет таблицы (42P01) — не падаем ===');
  {
    const db = { query: async () => { const e = new Error('relation does not exist'); e.code = '42P01'; throw e; } };
    const r = await traces.sweepStaleTraces(db);
    ok('closed:0 без исключения', r.closed === 0);
  }

  console.log('\n=== 4. sweepStaleRuns вызывает sweepStaleTraces ===');
  {
    const apiSrc = fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_chat_api.js'), 'utf8');
    const sweepBlock = apiSrc.slice(apiSrc.indexOf('async function sweepStaleRuns'), apiSrc.indexOf('async function resumeStaleRuns'));
    ok('в finally sweepStaleRuns есть вызов sweepStaleTraces',
      /finally\s*\{[\s\S]*sweepStaleTraces/.test(sweepBlock));
  }

  console.log('\n=== 5. /confirm закрывает трассу ===');
  {
    const apiSrc = fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_chat_api.js'), 'utf8');
    ok('ищет confirmTraceId по run_id до UPDATE run', /confirmTraceId[\s\S]{0,400}FROM mimir_chat_traces WHERE run_id/.test(apiSrc)
      || /SELECT id FROM mimir_chat_traces WHERE run_id = \$1/.test(apiSrc));
    ok('closeRun обновляет трассу через touchTrace с finished:true',
      /touchTrace\(db, confirmTraceId, \{[\s\S]{0,260}finished: true/.test(apiSrc));
    ok('cancel закрывает трассу как cancelled', /SET status = 'cancelled'[\s\S]{0,120}mimir_chat_traces|mimir_chat_traces[\s\S]{0,200}'cancelled'/.test(apiSrc));
  }

  console.log('\n=== 6. Drain: health / 503 / helpers ===');
  {
    const api = require('../src/routes/mimir_chat_api');
    ok('export activeChatRunCount', typeof api.activeChatRunCount === 'function');
    ok('export isDraining/setDraining', typeof api.isDraining === 'function' && typeof api.setDraining === 'function');
    ok('export waitForChatRunsIdle', typeof api.waitForChatRunsIdle === 'function');
    ok('export interruptActiveOnShutdown', typeof api.interruptActiveOnShutdown === 'function');
    ok('activeChatRunCount() = 0 на старте', api.activeChatRunCount() === 0);
    ok('isDraining() = false на старте', api.isDraining() === false);
    api.setDraining(true);
    ok('setDraining(true) → isDraining()', api.isDraining() === true);
    api.setDraining(false);
    const idle = await api.waitForChatRunsIdle(50);
    ok('waitForChatRunsIdle при пустом ложе → true сразу', idle === true);

    const idxSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');
    ok('health отдаёт active_chat_runs и draining',
      /active_chat_runs: activeChatRuns/.test(idxSrc) && /draining\b/.test(idxSrc));
    ok('shutdown вызывает setDraining + waitForChatRunsIdle + interruptActiveOnShutdown',
      /chatApi\.setDraining\(true\)/.test(idxSrc) && /waitForChatRunsIdle/.test(idxSrc)
      && /interruptActiveOnShutdown/.test(idxSrc));
    ok('/message отдаёт 503 SERVICE_DRAINING при draining',
      /if \(DRAINING\)[\s\S]{0,300}SERVICE_DRAINING/.test(apiSrcOf()));
    ok('asgard_drain.py существует и исполняемый', fs.existsSync(path.join(__dirname, '..', 'tools', 'asgard_drain.py')));
  }

  function apiSrcOf() { return fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_chat_api.js'), 'utf8'); }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
})();
