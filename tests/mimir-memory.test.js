'use strict';
/**
 * D-580 (WP7): личная память Мимира между чатами.
 * Мок-БД (in-memory), изоляция пользователей, лимиты, секреты, scope,
 * инструкции, экспорт/импорт.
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

function makeDb() {
  const mem = []; let nextId = 1;
  const instr = new Map();
  const audit = [];
  return {
    mem, instr, audit,
    query: async (sql, params) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (/^SELECT instructions, memory_enabled FROM mimir_user_instructions WHERE user_id = \$1/.test(s)) {
        const r = instr.get(params[0]);
        return { rows: r ? [r] : [] };
      }
      if (/^INSERT INTO mimir_user_instructions \(user_id, instructions/.test(s)) {
        const cur = instr.get(params[0]) || { memory_enabled: true };
        instr.set(params[0], { instructions: params[1], memory_enabled: cur.memory_enabled !== false });
        return { rows: [], rowCount: 1 };
      }
      if (/^INSERT INTO mimir_user_instructions \(user_id, memory_enabled/.test(s)) {
        const cur = instr.get(params[0]) || { instructions: '' };
        instr.set(params[0], { instructions: cur.instructions || '', memory_enabled: !!params[1] });
        return { rows: [], rowCount: 1 };
      }
      if (/^SELECT count\(\*\)::int AS n FROM mimir_user_memory WHERE user_id = \$1 AND archived_at IS NULL/.test(s)) {
        return { rows: [{ n: mem.filter((r) => r.user_id === params[0] && !r.archived_at).length }] };
      }
      if (/^SELECT id, text FROM mimir_user_memory WHERE user_id = \$1 AND scope_key = \$2 AND archived_at IS NULL/.test(s)) {
        return { rows: mem.filter((r) => r.user_id === params[0] && r.scope_key === params[1] && !r.archived_at) };
      }
      if (/^INSERT INTO mimir_user_memory/.test(s)) {
        const [uid, scope, kind, text, conf, pinned, src] = params;
        const row = { id: nextId++, user_id: uid, scope_key: scope, kind, text, confidence: conf, pinned, source_message_id: src, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_used_at: null, archived_at: null, tags: [] };
        mem.push(row);
        return { rows: [{ id: row.id }], rowCount: 1 };
      }
      if (/^SELECT id, scope_key, kind, text, tags, confidence, pinned/.test(s)) {
        const uid = params[0];
        const activeOnly = /archived_at IS NULL/.test(s);
        return { rows: mem.filter((r) => r.user_id === uid && (!activeOnly || !r.archived_at)).sort((a, b) => (b.pinned - a.pinned) || (b.id - a.id)) };
      }
      if (/^UPDATE mimir_user_memory SET updated_at = NOW\(\), last_used_at = NOW\(\), confidence = GREATEST/.test(s)) {
        const r = mem.find((x) => x.id === params[0] && x.user_id === params[1]);
        if (r) { r.updated_at = new Date().toISOString(); r.last_used_at = new Date().toISOString(); }
        return { rows: [], rowCount: r ? 1 : 0 };
      }
      if (/^UPDATE mimir_user_memory SET archived_at = NOW\(\) WHERE id IN/.test(s)) {
        const uid = params[0]; const lim = params[1];
        const cand = mem.filter((r) => r.user_id === uid && !r.archived_at && !r.pinned).sort((a, b) => a.id - b.id).slice(0, lim);
        cand.forEach((r) => { r.archived_at = new Date().toISOString(); });
        return { rows: [], rowCount: cand.length };
      }
      if (/^UPDATE mimir_user_memory SET last_used_at = NOW\(\) WHERE id = ANY/.test(s)) {
        return { rows: [], rowCount: 0 };
      }
      if (/^SELECT id, text FROM mimir_user_memory WHERE id = \$1 AND user_id = \$2/.test(s)) {
        const r = mem.find((x) => x.id === params[0] && x.user_id === params[1]);
        return { rows: r ? [r] : [] };
      }
      if (/^SELECT id, text, kind, pinned, confidence FROM mimir_user_memory WHERE id = \$1 AND user_id = \$2/.test(s)) {
        const r = mem.find((x) => x.id === params[0] && x.user_id === params[1]);
        return { rows: r ? [r] : [] };
      }
      if (/^UPDATE mimir_user_memory SET /.test(s)) {
        const id = params[params.length - 2]; const uid = params[params.length - 1];
        const r = mem.find((x) => x.id === id && x.user_id === uid);
        if (r) { if (/text = \$/.test(s)) r.text = params[0]; if (/kind = \$/.test(s)) r.kind = params[1]; }
        return { rows: [], rowCount: r ? 1 : 0 };
      }
      if (/^UPDATE mimir_user_memory SET archived_at = NOW\(\) WHERE id IN/.test(s)) {
        const uid = params[0]; const lim = params[1];
        const cand = mem.filter((r) => r.user_id === uid && !r.archived_at && !r.pinned).sort((a, b) => a.id - b.id).slice(0, lim);
        cand.forEach((r) => { r.archived_at = new Date().toISOString(); });
        return { rows: [], rowCount: cand.length };
      }
      if (/^DELETE FROM mimir_user_memory WHERE id = \$1 AND user_id = \$2/.test(s)) {
        const i = mem.findIndex((x) => x.id === params[0] && x.user_id === params[1]);
        if (i >= 0) { mem.splice(i, 1); return { rows: [], rowCount: 1 }; }
        return { rows: [], rowCount: 0 };
      }
      if (/^DELETE FROM mimir_user_memory WHERE user_id = \$1/.test(s)) {
        const before = mem.length; for (let i = mem.length - 1; i >= 0; i--) if (mem[i].user_id === params[0]) mem.splice(i, 1);
        return { rows: [], rowCount: before - mem.length };
      }
      if (/^UPDATE mimir_user_memory SET archived_at = NOW\(\) WHERE user_id = \$1 AND archived_at IS NULL AND pinned = false/.test(s)) {
        return { rows: [], rowCount: 0 };
      }
      if (/^INSERT INTO mimir_memory_audit/.test(s)) { audit.push(params); return { rows: [], rowCount: 1 }; }
      if (/^SELECT id, action, memory_id, before, after, at FROM mimir_memory_audit/.test(s)) return { rows: audit.slice().reverse() };
      return { rows: [], rowCount: 0 };
    },
  };
}

(async () => {
  const mem = require('../src/services/mimir-memory');

  console.log('=== 1. Изоляция пользователей ===');
  {
    const db = makeDb();
    const a = await mem.remember(db, 1, { text: 'Всегда указывать НДС отдельно' });
    ok('пользователь A сохранил факт', a.ok && a.id > 0);
    const bList = await mem.list(db, 2);
    ok('пользователь B не видит память A', bList.length === 0);
    const aBlock = await mem.loadMemoryBlock(db, 1, {});
    const bBlock = await mem.loadMemoryBlock(db, 2, {});
    ok('блок A содержит факт', /НДС отдельно/.test(aBlock));
    ok('блок B пуст', bBlock === '');
  }

  console.log('\n=== 2. remember / recall / forget ===');
  {
    const db = makeDb();
    const r1 = await mem.remember(db, 1, { text: 'Отвечай кратко и без предисловий', kind: 'preference' });
    const r2 = await mem.remember(db, 1, { text: 'Подписывает документы как Кудряшов О.С.', kind: 'fact' });
    const dup = await mem.remember(db, 1, { text: 'отвечай кратко и без предисловий!' });
    ok('дубль не плодится', dup.ok && dup.duplicate === true && dup.id === r1.id);
    ok('всего записей 2', (await mem.list(db, 1)).length === 2);
    const hit = await mem.recall(db, 1, 'кратко');
    ok('recall находит по слову', hit.length === 1 && /кратко/.test(hit[0].text));
    ok('forget удаляет', (await mem.forget(db, 1, r2.id)).ok === true && (await mem.list(db, 1)).length === 1);
    ok('forget чужой записи → notFound', (await mem.forget(db, 2, r1.id)).notFound === true);
  }

  console.log('\n=== 3. Секреты и разовые данные не сохраняются ===');
  {
    const db = makeDb();
    ok('пароль не сохраняется', (await mem.remember(db, 1, { text: 'мой пароль от почты password=123' })).ok === false);
    ok('токен не сохраняется', (await mem.remember(db, 1, { text: 'токен sk-abcdefghijklmnop' })).ok === false);
    ok('паспорт не сохраняется', (await mem.remember(db, 1, { text: 'паспорт серия 1234 номер 567890' })).ok === false);
    ok('разовые цифры тендера не в личную память', (await mem.remember(db, 1, { text: 'тендер 2280 сумма 15 000 000 ₽' })).ok === false);
    ok('устойчивое предпочтение сохраняется', (await mem.remember(db, 1, { text: 'Всегда указывать НДС отдельно', kind: 'rule' })).ok === true);
  }

  console.log('\n=== 4. Лимит 60 фактов → архив старых ===');
  {
    const db = makeDb();
    for (let i = 0; i < 62; i++) await mem.remember(db, 1, { text: 'Устойчивое правило номер ' + i + ' для проверки лимита' });
    const active = await mem.list(db, 1);
    ok('активных не больше 60', active.length <= 60, String(active.length));
    ok('часть ушла в архив (не удалена)', db.mem.length === 62 && db.mem.some((r) => r.archived_at));
  }

  console.log('\n=== 5. scope: object не попадает в личный чат другого объекта ===');
  {
    const db = makeDb();
    await mem.remember(db, 1, { text: 'По тендеру 2272 заказчик любит таблицы', scopeKey: 'object:tender-2272' });
    const block2272 = await mem.loadMemoryBlock(db, 1, { objectKey: 'tender-2272' });
    const block2280 = await mem.loadMemoryBlock(db, 1, { objectKey: 'tender-2280' });
    const blockGeneral = await mem.loadMemoryBlock(db, 1, {});
    ok('объектная заметка видна своему объекту', /2272/.test(block2272));
    ok('не видна другому объекту', !/2272/.test(block2280));
    ok('не видна личному чату (general)', !/2272/.test(blockGeneral));
  }

  console.log('\n=== 6. memory_enabled=false отключает блок и запись ===');
  {
    const db = makeDb();
    await mem.remember(db, 1, { text: 'Всегда указывать НДС отдельно' });
    await mem.setEnabled(db, 1, false);
    ok('блок пуст при memory_enabled=false', (await mem.loadMemoryBlock(db, 1, {})) === '');
    ok('remember отказывает при выключенной памяти', (await mem.remember(db, 1, { text: 'новое правило для проверки' })).ok === false);
    await mem.setEnabled(db, 1, true);
    ok('после включения блок снова с фактом', /НДС отдельно/.test(await mem.loadMemoryBlock(db, 1, {})));
  }

  console.log('\n=== 7. instructions приоритетнее фактов ===');
  {
    const db = makeDb();
    await mem.setInstructions(db, 1, 'Отвечай только таблицами');
    await mem.remember(db, 1, { text: 'Отвечай кратко' });
    const block = await mem.loadMemoryBlock(db, 1, {});
    ok('блок содержит инструкции и факты', /Личные инструкции/.test(block) && /Отвечай только таблицами/.test(block) && /Отвечай кратко/.test(block));
    ok('инструкции идут раньше фактов', block.indexOf('Отвечай только таблицами') < block.indexOf('Отвечай кратко'));
    ok('бюджет блока ≤ 2000 символов', block.length <= 2000 + 200, String(block.length));
  }

  console.log('\n=== 8. Экспорт / импорт / очистка ===');
  {
    const db = makeDb();
    await mem.remember(db, 1, { text: 'Всегда указывать НДС отдельно' });
    await mem.setInstructions(db, 1, 'Кратко');
    const ex = await mem.exportAll(db, 1);
    ok('export: version, settings, memories', ex.version === 1 && ex.memories.length === 1 && ex.settings.instructions === 'Кратко');
    const db2 = makeDb();
    const imp = await mem.importAll(db2, 1, ex);
    ok('import: added 1', imp.ok && imp.added === 1 && (await mem.list(db2, 1)).length === 1);
    ok('import восстановил инструкции', (await mem.getSettings(db2, 1)).instructions === 'Кратко');
    const del = await mem.forgetAll(db, 1);
    ok('forgetAll удаляет всю память', del.ok && del.deleted === 1 && (await mem.list(db, 1)).length === 0);
  }

  console.log('\n=== 9. Инструменты, промпт, API, миграция ===');
  {
    const tools = require('../src/services/mimir-agent-tools');
    const names = tools.getToolDefinitions().map((d) => d.function.name);
    ok('remember/recall_memory/forget в DEFS', ['remember', 'recall_memory', 'forget'].every((n) => names.includes(n)));
    ok('они не WRITE_TOOLS', !['remember', 'recall_memory', 'forget'].some((n) => tools.WRITE_TOOLS.has(n)));
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_chat_api.js'), 'utf8');
    ok('промпт: loadMemoryBlock подмешивается', /loadMemoryBlock\(db, request\.user\.id/.test(src));
    ok('memory:false уважается', /if \(b\.memory !== false\)/.test(src));
    ok('фон. извлечение после хода', /extractFactsAfterTurn\(db, \{/.test(src));
    ok('SSE memory при remember', /type: 'memory', action: 'saved'/.test(src));
    const mig = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'V581__mimir_user_memory.sql'), 'utf8');
    ok('V581: 3 таблицы', /CREATE TABLE IF NOT EXISTS mimir_user_memory/.test(mig)
      && /CREATE TABLE IF NOT EXISTS mimir_user_instructions/.test(mig) && /CREATE TABLE IF NOT EXISTS mimir_memory_audit/.test(mig));
    const api = fs.readFileSync(path.join(__dirname, '..', 'src/routes/mimir_memory_api.js'), 'utf8');
    ok('API /api/mimir/memory: GET/PUT/DELETE/export/import/audit', /fastify\.get\('\/'/.test(api) && /fastify\.put\('\/instructions'/.test(api)
      && /fastify\.delete\('\/:id'/.test(api) && /fastify\.get\('\/export'/.test(api) && /fastify\.post\('\/import'/.test(api) && /fastify\.get\('\/audit'/.test(api));
    const idx = fs.readFileSync(path.join(__dirname, '..', 'src/index.js'), 'utf8');
    ok('роут смонтирован /api/mimir/memory', /mimir_memory_api.*\/api\/mimir\/memory/.test(idx));
  }

  console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
  if (fail) process.exitCode = 1;
})();
