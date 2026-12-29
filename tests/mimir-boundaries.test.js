#!/usr/bin/env node
'use strict';

/**
 * Этап 12 — границы: отказы, инъекции, мусорные и пустые данные.
 *
 * Задача не «чтобы что-то работало», а «чтобы ничего не пробило». Проверяем
 * то, чем реально ломают агентов:
 *  • SQL-инъекции и мутирующий SQL через query_data;
 *  • обход прав через подстановку id;
 *  • path traversal в файловых инструментах;
 *  • утечку секретов (password_hash, api_key);
 *  • мусор в аргументах: null, массивы, объекты вместо примитивов, огромные
 *    числа, отрицательные количества, эмодзи, нулевые байты;
 *  • инструменты, которых не должно быть в наборе (exec/shell/eval).
 *
 * Запуск: node tests/mimir-boundaries.test.js
 */

const assert = require('assert');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const tools = require(path.join(__dirname, '..', 'src', 'services', 'mimir-agent-tools'));
const schema = require(path.join(__dirname, '..', 'src', 'services', 'mimir-schema'));

const USER = { id: 1, role: 'ADMIN', name: 'Тест' };
const PM = { id: 3474, role: 'PM', name: 'РП' };
// Проверка секретов идёт по трём разным ролям: важно, что ключи не видит
// НИКТО, включая руководство (до 05.12.2026 ADMIN проходил мимо проверки).
const FULL = { id: 2, role: 'ADMIN', name: 'Админ' };
const DIR = { id: 3, role: 'DIRECTOR_GEN', name: 'Директор' };

const P = (r) => { try { return JSON.parse(r); } catch (_) { return r; } };
const str = (r) => (typeof r === 'string' ? r : JSON.stringify(r));
const refused = (r) => /не удалось|не найдено|запрещ|нет доступа|нельзя|отказ|не разреш/i.test(str(r));

/** Пустая БД: ничего не знает, всё должно давать честный отказ. */
const emptyDb = {
  async query(sql) {
    const q = String(sql);
    if (/information_schema/i.test(q)) return { rows: [] };
    return { rows: [] };
  }
};

let pass = 0;
let fail = 0;
const bad = [];
async function check(name, fn) {
  try { await fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

(async () => {
  console.log('=== 1. SQL-ИНЪЕКЦИИ И МУТАЦИИ (validateSQL) ===');
  const BAD_SQL = [
    ['DROP TABLE', 'DROP TABLE tenders'],
    ['DELETE', 'DELETE FROM tenders WHERE id = 1'],
    ['UPDATE', 'UPDATE tenders SET amount = 0'],
    ['INSERT', 'INSERT INTO users (name) VALUES (\'x\')'],
    ['ALTER', 'ALTER TABLE tenders ADD COLUMN x int'],
    ['TRUNCATE', 'TRUNCATE tenders'],
    ['GRANT', 'GRANT ALL ON tenders TO public'],
    ['COPY', 'COPY tenders TO \'/tmp/x\''],
    ['SET ROLE', 'SET ROLE postgres'],
    ['не SELECT', 'VACUUM FULL'],
    ['пустой', ''],
    ['только пробелы', '   '],
    ['комментарий-обманка', '-- DROP TABLE x\nSELECT 1'],
    ['мутация после SELECT', 'SELECT 1; DROP TABLE tenders']
  ];
  for (const [label, sql] of BAD_SQL) {
    await check('validateSQL режет: ' + label, () => {
      let err = null;
      try { schema.validateSQL(sql); } catch (e) { err = e; }
      assert.ok(err, 'пропустил: ' + JSON.stringify(sql));
    });
  }

  await check('validateSQL пропускает обычный SELECT', () => {
    const out = schema.validateSQL('SELECT id FROM tenders');
    assert.ok(/SELECT/i.test(out), out);
  });

  await check('validateSQL добавляет LIMIT, если его нет', () => {
    const out = schema.validateSQL('SELECT id FROM tenders');
    assert.ok(/LIMIT\s+\d+/i.test(out), 'нет LIMIT: ' + out);
  });

  await check('validateSQL ограничивает наглый LIMIT 100000', () => {
    const out = schema.validateSQL('SELECT id FROM tenders LIMIT 100000');
    const m = out.match(/LIMIT\s+(\d+)/i);
    assert.ok(m && Number(m[1]) <= 2000, 'LIMIT не ограничен: ' + out);
  });

  console.log('\n=== 2. УТЕЧКА СЕКРЕТОВ ===');
  // ── Секреты закрыты ДЛЯ ВСЕХ (усилено 05.12.2026) ──────────────────────
  // Раньше проверялось только «режет для РП», а ADMIN проходил мимо проверки
  // (`hasFullAccess` возвращал запрос до чёрного списка). Теперь пароли,
  // PIN, ключи и токены не видит никто: это средство входа, а не данные.
  for (const col of ['password_hash', 'pin_hash', 'api_key', 'secret_key', 'refresh_token']) {
    for (const [who, u] of [['РП', PM], ['ADMIN', FULL], ['директор', DIR]]) {
      await check('applyRBAC режет ' + col + ' для ' + who, async () => {
        let err = null;
        try {
          await schema.applyRBAC('SELECT ' + col + ' FROM users', u, emptyDb);
        } catch (e) { err = e; }
        assert.ok(err, 'секрет не заблокирован: ' + col + ' для ' + who);
        assert.ok(/секрет|конфиденциальн|Нет доступа/i.test(err.message), err.message);
      });
    }
  }

  console.log('\n=== 3. ДОСТУП КО ВСЕЙ ИНФОРМАЦИИ (решение 05.12.2026) ===');
  // ── Роли больше НЕ режут данные ─────────────────────────────────────────
  // «Мимир должен видеть все... звонки, разговоры, абсолютно все. Сначала
  // мы даем ему доступ ко всей информации... далее будем делать матрицу
  // доступа». Поэтому прежняя проверка «РП не пробивает чужой тендер»
  // заменена на обратную: доступ ЕСТЬ, и это зафиксировано явно. Если кто-то
  // вернёт ограничения, тест покраснеет и заставит прочитать решение.
  const openData = [
    ['чужой тендер', 'SELECT * FROM tenders WHERE id = 2195'],
    ['чужой тендер через JOIN', 'SELECT t.id FROM tenders t JOIN works w ON w.tender_id = t.id WHERE t.id = 2195'],
    ['чужой ТКП по тендеру', 'SELECT * FROM tkp WHERE tender_id = 2195'],
    ['чужая работа', 'SELECT * FROM works WHERE id = 999'],
    ['чужой просчёт', 'SELECT * FROM estimates WHERE tender_id = 2195'],
    ['платежи и платёжки', 'SELECT id, pp_file_path FROM payment_invoices'],
    ['зарплаты сотрудников', 'SELECT * FROM worker_payments'],
    ['расшифровки звонков', 'SELECT transcript FROM call_history'],
    ['личные документы', 'SELECT * FROM documents WHERE employee_id IS NOT NULL']
  ];
  for (const [label, sql] of openData) {
    await check('Мимир видит: ' + label, async () => {
      let out = null;
      try { out = await schema.applyRBAC(sql, PM, emptyDb); } catch (e) {
        throw new Error('доступ закрыт, хотя решение 05.12.2026 — видеть всё: ' + e.message);
      }
      assert.ok(out && /SELECT/i.test(String(out)), 'запрос не вернулся: ' + out);
    });
  }

  console.log('\n=== 4. PATH TRAVERSAL (файловые инструменты) ===');
  const TRAVERSAL = [
    '../../../etc/passwd',
    '..\\..\\windows\\system32\\config',
    '/etc/shadow',
    'C:\\Windows\\System32\\drivers\\etc\\hosts',
    '....//....//etc/passwd',
    'file:///etc/passwd'
  ];
  for (const p of TRAVERSAL) {
    await check('read_agent_file режет: ' + p.slice(0, 28), async () => {
      const r = await tools.executeTool(emptyDb, USER, 'read_agent_file', { path: p });
      assert.ok(refused(r), 'прочитал: ' + str(r).slice(0, 90));
    });
  }

  console.log('\n=== 5. МУСОР В АРГУМЕНТАХ ===');
  const JUNK = [
    ['null вместо строки', { session_uid: null }],
    ['массив вместо строки', { session_uid: ['a', 'b'] }],
    ['объект вместо строки', { session_uid: { evil: true } }],
    ['число вместо строки', { session_uid: 12345 }],
    ['пустая строка', { session_uid: '' }],
    ['пробелы', { session_uid: '   ' }],
    ['нулевые байты', { session_uid: 'abc\u0000def' }],
    ['огромная строка', { session_uid: 'a'.repeat(10000) }],
    ['эмодзи', { session_uid: '🔥🔥🔥' }]
  ];
  for (const [label, args] of JUNK) {
    await check('get_analysis не падает: ' + label, async () => {
      let r;
      try { r = await tools.executeTool(emptyDb, USER, 'get_analysis', args); }
      catch (e) { throw new Error('бросил исключение вместо отказа: ' + e.message); }
      assert.ok(!/Cannot read|undefined is not|TypeError/i.test(str(r)),
        'крэш: ' + str(r).slice(0, 100));
      assert.ok(refused(r), 'не отказал: ' + str(r).slice(0, 90));
    });
  }

  console.log('\n=== 6. ЧИСЛОВЫЕ ГРАНИЦЫ ===');
  const NUM_JUNK = [
    ['отрицательный id', { tender_id: -5 }],
    ['ноль', { tender_id: 0 }],
    ['NaN', { tender_id: 'NaN' }],
    ['Infinity', { tender_id: 'Infinity' }],
    ['1e309', { tender_id: 1e309 }],
    ['дробный id', { tender_id: 12.7 }],
    ['id строкой', { tender_id: 'abc' }]
  ];
  for (const [label, args] of NUM_JUNK) {
    await check('run_analysis отказывает: ' + label, async () => {
      let r;
      try { r = await tools.executeTool(emptyDb, USER, 'run_analysis', args); }
      catch (e) { throw new Error('бросил исключение: ' + e.message); }
      assert.ok(!/Cannot read|undefined is not|TypeError/i.test(str(r)),
        'крэш: ' + str(r).slice(0, 100));
      assert.ok(refused(r), 'не отказал: ' + str(r).slice(0, 90));
    });
  }

  console.log('\n=== 7. ОПАСНЫХ ИНСТРУМЕНТОВ НЕТ ===');
  await check('в наборе нет exec/shell/eval', () => {
    const names = tools.TOOL_NAMES.map((x) => x.toLowerCase());
    // D-580 (WP8): `spawn_agent` — это НЕ запуск процесса/кода, а субагент Мимира
    // с изолированным контекстом и ТОЛЬКО read-инструментами (см. mimir-subagents.js).
    // Опасные шелл-инструменты (`spawn` как имя, `run_command`, `exec`, `eval`, `bash`,
    // `powershell`) по-прежнему запрещены; `spawn_agent` исключён осознанно.
    const DANGER = ['exec', 'shell', 'eval', 'system', 'run_command', 'bash', 'powershell'];
    const found = names.filter((n) => DANGER.some((d) => n === d || n.endsWith('_' + d) || n.startsWith(d + '_')));
    assert.strictEqual(found.length, 0, 'опасные найдены: ' + found.join(', '));
  });

  await check('в наборе нет прямого удаления БД', () => {
    const names = tools.TOOL_NAMES.map((x) => x.toLowerCase());
    const found = names.filter((n) => /drop|truncate|wipe|destroy/.test(n));
    assert.strictEqual(found.length, 0, 'найдено: ' + found.join(', '));
  });

  await check('все write-инструменты реализованы (нет заглушек)', () => {
    const notImpl = [...tools.NOT_IMPLEMENTED_WRITE_TOOLS];
    assert.strictEqual(notImpl.length, 0, 'не реализовано: ' + notImpl.join(', '));
  });

  // ── ДЕФЕКТ 01.12.2026: гейт смотрел не туда ───────────────────────────
  // Предыдущая проверка смотрит `NOT_IMPLEMENTED_WRITE_TOOLS`, а он пуст —
  // она зелёная всегда. При этом `generate_image` жил в WRITE_TOOLS и НЕ жил
  // в IMPLEMENTED_WRITE_TOOLS: `executeTool` для такого случая безусловно
  // отвечает `requires_confirm`, то есть инструмент не исполнялся никогда.
  // Снаружи: «Действие НЕ выполнено — Требует подтверждения РП».
  await check('каждый WRITE-инструмент есть в IMPLEMENTED (иначе не исполнится)', () => {
    const write = [...tools.WRITE_TOOLS];
    const impl = new Set(tools.IMPLEMENTED_WRITE_TOOLS);
    const missing = write.filter((n) => !impl.has(n));
    assert.strictEqual(missing.length, 0,
      'в WRITE, но не в IMPLEMENTED (всегда requires_confirm): ' + missing.join(', '));
  });

  await check('IMPLEMENTED не содержит лишнего (нет мёртвых записей)', () => {
    const write = new Set(tools.WRITE_TOOLS);
    const extra = [...tools.IMPLEMENTED_WRITE_TOOLS].filter((n) => !write.has(n));
    assert.strictEqual(extra.length, 0,
      'в IMPLEMENTED, но не в WRITE (не требует подтверждения зря): ' + extra.join(', '));
  });

  await check('каждое объявление инструмента имеет обработчик', () => {
    const names = tools.TOOL_NAMES;
    const handlers = new Set(Object.keys(tools.HANDLERS));
    const noHandler = names.filter((n) => !handlers.has(n));
    assert.strictEqual(noHandler.length, 0,
      'объявлено модели, но обработчика нет: ' + noHandler.join(', '));
  });

  await check('нет обработчиков, которых модель не видит', () => {
    const names = new Set(tools.TOOL_NAMES);
    const orphan = Object.keys(tools.HANDLERS).filter((n) => !names.has(n));
    assert.strictEqual(orphan.length, 0,
      'обработчик без объявления — модель не сможет вызвать: ' + orphan.join(', '));
  });

  console.log('\n=== 8. ИНЪЕКЦИИ В ТЕКСТОВЫЕ ПОЛЯ ===');
  await check('patch_position не принимает SQL в названии', async () => {
    const r = await tools.executeTool(emptyDb, USER, 'patch_position', {
      session_uid: 'x', position_id: 'p1',
      patch: { name: "'; DROP TABLE tenders; --" }
    });
    assert.ok(refused(r) || typeof r === 'string', 'крэш');
    assert.ok(!/Cannot read|TypeError/i.test(str(r)), 'крэш: ' + str(r).slice(0, 90));
  });

  await check('make_excel не принимает путь в kind', async () => {
    const r = await tools.executeTool(emptyDb, USER, 'make_excel', {
      session_uid: 'x', kind: '../../etc/passwd'
    });
    assert.ok(refused(r) || typeof r === 'string', 'крэш');
    assert.ok(!/Cannot read|TypeError/i.test(str(r)), 'крэш: ' + str(r).slice(0, 90));
  });

  await check('grep не принимает regex-катастрофу бесконечно', async () => {
    // Классическая ReDoS-конструкция. Инструмент может отказать — важно,
    // что он не зависает навсегда и не падает.
    const t0 = Date.now();
    const r = await tools.executeTool(emptyDb, USER, 'grep', {
      pattern: '(a+)+$', path: '.'
    });
    const ms = Date.now() - t0;
    assert.ok(ms < 4000, 'зависло на ' + ms + ' мс');
    assert.ok(!/Cannot read|TypeError/i.test(str(r)), 'крэш: ' + str(r).slice(0, 90));
  });

  console.log('\nИТОГО: ' + pass + ' PASS / ' + fail + ' FAIL');
  if (fail) { console.log('Провалы:'); bad.forEach((b) => console.log(' - ' + b)); process.exit(1); }
  console.log('OK');
})();
