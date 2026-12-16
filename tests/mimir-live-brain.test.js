#!/usr/bin/env node
'use strict';
/**
 * Тест мозга Мимир Live.
 *
 * Что проверяем (без сети и без БД — на заглушках):
 *   1. Голосовой промпт запрещает markdown и длинные ответы.
 *   2. Write-инструменты не исполняются: ответ «подтвердите в чате».
 *   3. show_preview отдаёт блок экрану и не считается write.
 *   4. Ответ чистится от разметки перед озвучкой.
 *   5. История голосового разговора читается и пишется.
 *
 * Запуск: node tests/mimir-live-brain.test.js
 */

const assert = require('assert');

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log('  OK   ' + name);
  } catch (e) {
    failed++;
    console.log('  FAIL ' + name + ' — ' + e.message);
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  OK   ' + name);
  } catch (e) {
    failed++;
    console.log('  FAIL ' + name + ' — ' + e.message);
  }
}

/** Заглушка БД: запоминает запросы и отдаёт пустые ответы. */
function fakeDb() {
  const calls = [];
  return {
    calls,
    calls_with: (frag) => calls.filter((c) => String(c.text || c).includes(frag)),
    query: async (text, params) => {
      calls.push({ text, params });
      if (/FROM mimir_messages/.test(text)) return { rows: [] };
      return { rows: [{ id: 1 }] };
    },
  };
}

/** Заглушка провайдера: отдаёт заранее заданные шаги по порядку. */
function fakeProvider(steps) {
  let i = 0;
  return {
    // Реальный stream() открывает ответ, parseStream() его читает.
    // Здесь связь не нужна: шаги выдаются в том порядке, в котором их зовут.
    async stream() { return {}; },
    parseStream() {
      const step = steps[Math.min(i, steps.length - 1)] || { text: '' };
      i += 1;
      return (async function* gen() {
        if (step.reasoning) yield { type: 'reasoning', content: step.reasoning };
        if (step.tools) yield { type: 'tool_calls', toolCalls: step.tools };
        if (step.text) yield { type: 'text', content: step.text };
        yield { type: 'done' };
      })();
    },
  };
}

(async () => {
  console.log('Мимир Live — тест мозга\n');

  const brain = require('../src/services/mimir-brain');

  // ── 1. Промпт ────────────────────────────────────────────────────────────
  check('промпт запрещает markdown и ограничивает длину', () => {
    const p = brain.buildVoiceSystem({ userName: 'Никита', previewMode: true });
    assert.ok(/60 слов/.test(p), 'нет ограничения длины');
    assert.ok(/Без markdown/.test(p), 'нет запрета markdown');
    assert.ok(/Не выдумывай/.test(p), 'нет запрета выдумывать');
    assert.ok(/show_preview/.test(p), 'нет указания на предпросмотр');
  });

  check('без previewMode промпт короче', () => {
    const withP = brain.buildVoiceSystem({ userName: 'X', previewMode: true });
    const withoutP = brain.buildVoiceSystem({ userName: 'X', previewMode: false });
    assert.ok(withP.length > withoutP.length, 'подсказка о превью не влияет');
  });

  // ── 2. Write-инструменты заблокированы ───────────────────────────────────
  check('необратимые инструменты в списке запрета', () => {
    for (const name of ['send_letter', 'finalize_calc', 'delete_position', 'approve_all']) {
      assert.ok(brain.VOICE_BLOCKED_WRITE.includes(name), name + ' не заблокирован');
    }
  });

  /**
   * Регрессия на дефект 06.12.2026: ручной список из 12 имён при 44
   * write-инструментах оставлял 32 исполняемыми голосом (run_calc,
   * patch_position, edit_finance...). Теперь источник истины — WRITE_TOOLS,
   * и этот тест ловит любое расхождение, включая будущие инструменты.
   */
  check('ВСЕ write-инструменты заблокированы голосом (не только 12)', () => {
    const tools = require('../src/services/mimir-agent-tools');
    const missing = [...tools.WRITE_TOOLS].filter((n) => !brain.VOICE_BLOCKED_WRITE.includes(n));
    assert.deepStrictEqual(missing, [], 'исполняются голосом: ' + missing.join(', '));
    assert.ok(brain.VOICE_BLOCKED_WRITE.length >= tools.WRITE_TOOLS.size,
      'заблокировано ' + brain.VOICE_BLOCKED_WRITE.length + ' из ' + tools.WRITE_TOOLS.size);
  });

  // ── 3. Один оборот без инструментов ──────────────────────────────────────
  const agentTools = require('../src/services/mimir-agent-tools');
  const origGetDefs = agentTools.getToolDefinitions;
  const origExec = agentTools.executeTool;
  const aiProvider = require('../src/services/ai-provider');
  const origStream = aiProvider.stream;
  const origParse = aiProvider.parseStream;

  try {
    agentTools.getToolDefinitions = () => [];
    agentTools.executeTool = async () => JSON.stringify({ ok: true });

    aiProvider.stream = fakeProvider([{ text: 'Тендер 412 стоит 1 200 000 рублей.' }]).stream;
    aiProvider.parseStream = fakeProvider([{ text: 'Тендер 412 стоит 1 200 000 рублей.' }]).parseStream;

    const db = fakeDb();
    const res = await brain.runVoiceTurn({
      db,
      user: { id: 1, role: 'DIRECTOR_GEN', full_name: 'Никита' },
      conversationId: 5,
      question: 'Сколько стоит тендер 412?',
    });
    check('ответ без инструментов возвращается', () => {
      assert.ok(/1 200 000/.test(res.answer), 'ответ потерян: ' + res.answer);
      assert.strictEqual(res.preview, null);
    });

    check('вопрос и ответ записаны в историю', () => {
      const ins = db.calls.filter((c) => /INSERT INTO mimir_messages/.test(c.text));
      assert.ok(ins.length >= 2, 'в историю ушло ' + ins.length + ' записей, ждали 2');
    });

    // ── 4. show_preview отдаёт блок ───────────────────────────────────────
    aiProvider.stream = fakeProvider([
      { tools: [{ id: 't1', type: 'function', function: { name: 'show_preview', arguments: '{"kind":"table","title":"Смета","block":{"type":"table","columns":["Позиция","Сумма"],"rows":[["Монтаж","1000"]]}}' } }] },
      { text: 'Показываю смету.' },
    ]).stream;
    aiProvider.parseStream = (() => {
      let n = 0;
      const steps = [
        { tools: [{ id: 't1', type: 'function', function: { name: 'show_preview', arguments: '{"kind":"table","title":"Смета","block":{"type":"table","columns":["Позиция","Сумма"],"rows":[["Монтаж","1000"]]}}' } }] },
        { text: 'Показываю смету.' },
      ];
      return () => (async function* gen() {
        const step = steps[Math.min(n++, steps.length - 1)];
        if (step.tools) yield { type: 'tool_calls', toolCalls: step.tools };
        if (step.text) yield { type: 'text', content: step.text };
        yield { type: 'done' };
      })();
    })();

    const res2 = await brain.runVoiceTurn({
      db: fakeDb(),
      user: { id: 1, role: 'DIRECTOR_GEN' },
      conversationId: 6,
      question: 'Покажи смету',
    });
    check('show_preview отдаёт блок на экран', () => {
      assert.ok(res2.preview, 'превью не пришло');
      assert.strictEqual(res2.preview.kind, 'table');
      assert.strictEqual(res2.preview.title, 'Смета');
    });

    // ── 5. Write-инструмент не выполняется ───────────────────────────────
    let executed = false;
    agentTools.executeTool = async (db2, user2, name) => {
      executed = true;
      return JSON.stringify({ ok: true, name });
    };
    aiProvider.parseStream = (() => {
      let n = 0;
      const steps = [
        { tools: [{ id: 't2', type: 'function', function: { name: 'send_letter', arguments: '{}' } }] },
        { text: 'Подготовил.' },
      ];
      return () => (async function* gen() {
        const step = steps[Math.min(n++, steps.length - 1)];
        if (step.tools) yield { type: 'tool_calls', toolCalls: step.tools };
        if (step.text) yield { type: 'text', content: step.text };
        yield { type: 'done' };
      })();
    })();

    const res3 = await brain.runVoiceTurn({
      db: fakeDb(),
      user: { id: 1, role: 'DIRECTOR_GEN' },
      conversationId: 7,
      question: 'Отправь письмо клиенту',
    });
    check('письмо голосом не отправляется', () => {
      assert.strictEqual(executed, false, 'write-инструмент всё-таки выполнился');
      assert.ok(/подтверждени/i.test(res3.answer), 'нет просьбы подтвердить в чате: ' + res3.answer);
    });

    // ── 6. Чистка markdown ───────────────────────────────────────────────
    aiProvider.parseStream = (() => () => (async function* gen() {
      yield { type: 'text', content: '## Заголовок\n**Тендер** `412` — _готов_' };
      yield { type: 'done' };
    })())();

    const res4 = await brain.runVoiceTurn({
      db: fakeDb(),
      user: { id: 1, role: 'DIRECTOR_GEN' },
      conversationId: 8,
      question: 'Что по 412?',
    });
    check('markdown вычищен перед озвучкой', () => {
      assert.ok(!/[#*`_]/.test(res4.answer), 'разметка осталась: ' + res4.answer);
      assert.ok(/Тендер/.test(res4.answer), 'текст потерян');
    });

    // ── 7. Пустой вопрос ─────────────────────────────────────────────────
    const res5 = await brain.runVoiceTurn({
      db: fakeDb(),
      user: { id: 1, role: 'DIRECTOR_GEN' },
      conversationId: 9,
      question: '',
    });
    check('без вопроса — честный отказ, без вызова модели', () => {
      assert.ok(/Не расслышал|повторите/i.test(res5.answer), 'ответ: ' + res5.answer);
    });

    // ── 8. Вехи прогресса для Олава ──────────────────────────────────────
    // Олав должен «видеть», что Мимир делает: brain_start, tool_start,
    // tool_done, brain_done. Без вех он молчит на долгих размышлениях.
    agentTools.getToolDefinitions = () => ([
      { type: 'function', function: { name: 'get_tender', description: 'тендер' } },
    ]);
    agentTools.executeTool = async () => 'тендер 412, статус: рассмотрение';
    aiProvider.stream = async () => ({});
    aiProvider.parseStream = (() => {
      let n = 0;
      return () => (async function* gen() {
        n += 1;
        if (n === 1) {
          yield { type: 'tool_calls', toolCalls: [
            { id: 'c1', function: { name: 'get_tender', arguments: '{"id":412}' } },
          ] };
        } else {
          yield { type: 'text', content: 'Тендер 412 на рассмотрении.' };
        }
        yield { type: 'done' };
      })();
    })();

    const events = [];
    const res6 = await brain.runVoiceTurn({
      db: fakeDb(),
      user: { id: 1, role: 'DIRECTOR_GEN' },
      conversationId: 11,
      question: 'Что с тендером 412?',
      onProgress: (ev) => events.push(ev),
    });
    check('вехи Мимира отдаются Олаву', () => {
      const kinds = events.map((e) => e.kind);
      assert.ok(kinds.includes('brain_start'), 'нет brain_start');
      assert.ok(kinds.includes('tool_start'), 'нет tool_start');
      assert.ok(kinds.includes('tool_done'), 'нет tool_done');
      assert.ok(kinds.includes('brain_done'), 'нет brain_done');
      const tool = events.find((e) => e.kind === 'tool_start');
      assert.ok(/тендер/i.test(tool.stage || ''), 'этап не человеческий: ' + tool.stage);
      // В вехах не должно быть имени инструмента как текста для Олава
      assert.ok(!JSON.stringify(events).includes('get_tender'), 'в вехах сырое имя инструмента');
    });
    check('ответ после инструментов не теряется', () => {
      assert.ok(/412/.test(res6.answer), 'ответ: ' + res6.answer);
    });
  } finally {
    agentTools.getToolDefinitions = origGetDefs;
    agentTools.executeTool = origExec;
    aiProvider.stream = origStream;
    aiProvider.parseStream = origParse;
  }

  console.log('\n─────────');
  console.log(`пройдено: ${passed}, провалено: ${failed}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('тест упал:', e);
  process.exit(1);
});
