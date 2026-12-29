'use strict';
/**
 * D-580 (WP2-2.1 / WP2-2.2): классификатор «кратко/что такое», Unicode-границы,
 * изоляция заметок L3 по object_key, evidence/auto в чек-листе.
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'unit-test-no-connection';
const assert = require('assert');
const path = require('path');
const research = require(path.join(__dirname, '..', 'src', 'services', 'mimir-research'));

let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log('  PASS  ' + n + (e ? ' — ' + e : '')); } else { fail++; console.log('  FAIL  ' + n + ' — ' + (e || '')); } };

(async () => {
  console.log('=== 1. classifyLevel: кратко/определение → L1, объект → L2 ===');
  const cases = [
    ['проанализируй кратко: что такое тендерный разбор', {}, 'L1'],
    ['что такое тендерный разбор', {}, 'L1'],
    ['коротко объясни, как работает просчёт', {}, 'L1'],
    ['что такое тендер 2280', {}, 'L2'],
    ['кратко по тендеру №2272', {}, 'L2'],
    ['проанализируй тендер КАО Азот', {}, 'L3'],
    ['сравни наши цены с рынком за год', {}, 'L3'],
    ['изучи историю за 2026 год', {}, 'L3'],
    ['сравни объект и работы заказчика', {}, 'L3'],
    ['кто ответственный по тендеру 2138', {}, 'L1'],
    ['короткий факт', {}, 'L1'],
    ['сделай анализ роботов пылесосов', {}, 'L3'],
    ['подбери пылесос для офиса', {}, 'L3'],
    ['оцени варианты', {}, 'L3'],
    ['что лучше взять', {}, 'L3'],
  ];
  for (const [text, opts, exp] of cases) {
    const got = research.classifyLevel(text, opts);
    ok(JSON.stringify(text).slice(0, 64) + ' → ' + exp, got === exp, 'получили ' + got);
  }

  console.log('\n=== 2. Unicode-границы: кириллица не ломает классификатор ===');
  ok('«тендер» в составе слова не считается сущностью (кириллица без \\b)',
    research.classifyLevel('предтендерный разбор слова', {}) === 'L1');
  ok('«сравни» ловится (без \\b-ловит-только-латиницу)',
    research.classifyLevel('сравни два тендера', {}) === 'L3');

  console.log('\n=== 3. objectKeyOf ===');
  ok('без ключа → general', research.objectKeyOf({}) === 'general');
  ok('tender-2272 сохраняется', research.objectKeyOf({ objectKey: 'tender-2272' }) === 'tender-2272');

  console.log('\n=== 4. Изоляция заметок по object_key (мок БД с V579) ===');
  {
    const rows = new Map(); // key = convId|objectKey
    const db = {
      query: async (sql, params) => {
        if (/SELECT conversation_id, object_key/.test(sql) || /RETURNING conversation_id, object_key/.test(sql)) {
          if (/^\s*INSERT/.test(sql)) {
            const [cid, okk, level, goal, checklist, notes, findings, status] = params;
            const key = cid + '|' + okk;
            const prev = rows.get(key) || {};
            const row = {
              conversation_id: cid, object_key: okk, level,
              goal: goal != null ? goal : prev.goal,
              checklist: JSON.parse(checklist), notes: JSON.parse(notes),
              findings: JSON.parse(findings), status: status || 'running',
            };
            rows.set(key, row);
            return { rows: [row], rowCount: 1 };
          }
          const key = params[0] + '|' + params[1];
          return { rows: rows.has(key) ? [rows.get(key)] : [] };
        }
        if (/UPDATE|DELETE|FROM mimir_research_state WHERE conversation_id = \$1\s*$/.test(sql)) return { rows: [] };
        return { rows: [] };
      },
    };
    const p2272 = await research.ensurePlan(db, 50, { level: 'L3', goal: 'разбор 2272', objectKey: 'tender-2272' });
    await research.addNote(db, 50, { text: 'заметка 2272', source: 'docs' }, { objectKey: 'tender-2272' });
    await research.addNote(db, 50, { text: 'заметка 2280', source: 'docs' }, { objectKey: 'tender-2280' });
    ok('план 2272 создан', !!p2272 && p2272.object_key === 'tender-2272');
    const st2272 = await research.loadState(db, 50, { objectKey: 'tender-2272' });
    const st2280 = await research.loadState(db, 50, { objectKey: 'tender-2280' });
    ok('2272 видит свои заметки', (st2272.notes || []).length === 1 && /2272/.test(st2272.notes[0].text));
    ok('2280 видит только свои', (st2280.notes || []).length === 1 && /2280/.test(st2280.notes[0].text));
    ok('general не видит чужих заметок', (await research.loadState(db, 50, { objectKey: 'general' })) === null);
    ok('заметка не перетекает между объектами',
      !JSON.stringify(st2272.notes).includes('2280') && !JSON.stringify(st2280.notes).includes('2272'));
  }

  console.log('\n=== 5. evidence/auto в чек-листе (WP2-2.2) ===');
  {
    const store = {};
    const db = {
      query: async (sql, params) => {
        if (/^\s*INSERT/.test(sql)) {
          const [cid, okk, level, goal, checklist, notes, findings, status] = params;
          store[cid + '|' + okk] = {
            conversation_id: cid, object_key: okk, level, goal,
            checklist: JSON.parse(checklist), notes: JSON.parse(notes),
            findings: JSON.parse(findings), status,
          };
          return { rows: [store[cid + '|' + okk]] };
        }
        if (/SELECT conversation_id, object_key/.test(sql)) {
          const key = params[0] + '|' + params[1];
          return { rows: store[key] ? [store[key]] : [] };
        }
        return { rows: [] };
      },
    };
    await research.ensurePlan(db, 77, { level: 'L3', goal: 'тест', objectKey: 'tender-1' }, { objectKey: 'tender-1' });
    await research.markChecklist(db, 77, 'docs', {
      done: true, auto: true, evidence: { tool: 'read_file', auto: true }, note: 'проверено вызовом read_file',
    }, { objectKey: 'tender-1' });
    let st = await research.loadState(db, 77, { objectKey: 'tender-1' });
    const docs = st.checklist.find((x) => x.id === 'docs');
    ok('авто-закрытие ставит evidence.auto=true и tool', docs.evidence && docs.evidence.auto === true && docs.evidence.tool === 'read_file');
    ok('авто-закрытие пишет note', /проверено вызовом read_file/.test(docs.note || ''));
    const statusTxt = research.formatStatusText(st);
    ok('formatStatusText НЕ пишет «готово» для авто без ручной заметки (или «вызвано»)', /вызвано|вывод не записан/.test(statusTxt),
      statusTxt.split('\n').find((l) => /docs|Документы/.test(l)) || '');
  }

  console.log('\n=== 6. Ручной research_note переводит пункт в «готово» ===');
  {
    // markChecklist без auto (ручной вывод) → evidence.auto=false.
    const store = { '77|tender-1': { conversation_id: 77, object_key: 'tender-1', level: 'L3', goal: 'тест',
      checklist: research.defaultChecklist('L3').map((x) => x.id === 'docs' ? { ...x, done: true, evidence: { tool: 'read_file', auto: true }, note: 'проверено вызовом read_file' } : x),
      notes: [], findings: {}, status: 'running' } };
    const db = {
      query: async (sql, params) => {
        if (/^\s*INSERT/.test(sql)) {
          const [cid, okk, level, goal, checklist, notes, findings, status] = params;
          store[cid + '|' + okk] = { conversation_id: cid, object_key: okk, level, goal,
            checklist: JSON.parse(checklist), notes: JSON.parse(notes), findings: JSON.parse(findings), status };
          return { rows: [store[cid + '|' + okk]] };
        }
        if (/SELECT conversation_id, object_key/.test(sql)) {
          const key = params[0] + '|' + params[1];
          return { rows: store[key] ? [store[key]] : [] };
        }
        return { rows: [] };
      },
    };
    await research.markChecklist(db, 77, 'docs', { done: true, auto: false, evidence: { tool: '', auto: false }, note: 'объёмы: 1200 м², ТЗ проверил' }, { objectKey: 'tender-1' });
    const st = await research.loadState(db, 77, { objectKey: 'tender-1' });
    const docs = st.checklist.find((x) => x.id === 'docs');
    ok('ручное закрытие: evidence.auto=false', docs.evidence && docs.evidence.auto === false);
    ok('ручное закрытие пишет вывод в note', /1200 м²/.test(docs.note || ''));
    const statusTxt = research.formatStatusText(st);
    ok('formatStatusText пишет «готово» для ручного вывода', /\[готово\]/.test(statusTxt.split('\n').find((l) => /Документы/.test(l)) || ''));
  }

  console.log('\n=== 7. Миграция V579 на месте ===');
  {
    const fs = require('fs');
    const m = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'V579__mimir_research_object_key.sql'), 'utf8');
    ok('V579 добавляет object_key IF NOT EXISTS', /ADD COLUMN IF NOT EXISTS object_key TEXT NOT NULL DEFAULT 'general'/.test(m));
    ok('V579: уникальный индекс (conversation_id, object_key)', /uq_mimir_research_conv_object[\s\S]*?\(conversation_id, object_key\)/.test(m));
    ok('V579: PK пересобирается идемпотентно (DO-блок)', /DO \$\$/.test(m) && /PRIMARY KEY \(conversation_id, object_key\)/.test(m));
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
})();
