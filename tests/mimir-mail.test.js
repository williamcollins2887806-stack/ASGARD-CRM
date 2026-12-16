#!/usr/bin/env node
'use strict';

/**
 * Этап 21 — почта СРМ из чата: честный отказ или реальное письмо.
 *
 * Проверяем не «кнопка есть», а две вещи:
 *   1. при ненастроенной почте инструмент НЕ говорит «отправлено» — он
 *      возвращает понятный отказ с кодом (это и был дефект: РП видел
 *      успех там, где письмо осталось черновиком);
 *   2. `send_letter` в режиме черновика создаёт запись со сквозным номером
 *      Исх. и файлом, а отправку НЕ делает без явного `send_email: true`.
 *
 * Живой прогон идёт на клоне: `DB_NAME` из .env. Если базы нет — проверки,
 * требующие данных, помечаются SKIP, а не «зелёными».
 *
 * Запуск: node tests/mimir-mail.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const ROOT = path.join(__dirname, '..');
const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));

let pass = 0;
let fail = 0;
let skip = 0;
const bad = [];

async function check(name, fn) {
  try { await fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) {
    if (e && e.skip) { skip += 1; console.log('SKIP ' + name + ' — ' + e.message); return; }
    fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message);
  }
}

console.log('=== 1. ОТКАЗ ЧЕСТНЫЙ, БЕЗ ЛОЖНОГО «ОТПРАВЛЕНО» ===');

const emptyDb = { async query() { return { rows: [] }; } };

(async () => {
await check('send_letter без адресата отказывает кодом NO_ARG', async () => {
  const r = await tools.executeTool(emptyDb, { id: 1, role: 'ADMIN' }, 'send_letter', {
    subject: 'Проверка'
  });
  const s = String(r);
  assert.ok(/NO_ARG/.test(s), 'нет машинного кода: ' + s.slice(0, 140));
  assert.ok(/адресат|to_email|tender_id|pre_tender_id/i.test(s),
    'отказ без подсказки, что указать: ' + s.slice(0, 140));
  assert.ok(!/отправлено/i.test(s), 'ложное «отправлено»: ' + s.slice(0, 140));
});

await check('send_tkp без tkp_id отказывает, а не «отправлено»', async () => {
  const r = await tools.executeTool(emptyDb, { id: 1, role: 'ADMIN' }, 'send_tkp', {});
  const s = String(r);
  assert.ok(!/отправлено/i.test(s), 'ложное «отправлено»: ' + s.slice(0, 140));
  assert.ok(/не удалось|не найдено|NO_ARG/i.test(s), 'не отказал: ' + s.slice(0, 140));
});

console.log('\n=== 2. КОДЫ ОТКАЗА МАШИННЫЕ (этап 24) ===');

await check('в отказе есть код в квадратных скобках', async () => {
  const r = await tools.executeTool(emptyDb, { id: 1, role: 'ADMIN' }, 'make_obs_letter', {});
  const s = String(r);
  // Формат: «не удалось [NO_ARG]: …». Код нужен, чтобы журнал и клиент
  // различали виды отказа, а не читали прозу.
  assert.ok(/\[[A-Z_]+\]/.test(s), 'нет кода отказа: ' + s.slice(0, 140));
});

await check('отказ не выдаёт выдуманных сумм', async () => {
  const r = await tools.executeTool(emptyDb, { id: 1, role: 'ADMIN' }, 'make_report_any', {});
  const s = String(r);
  // Ложный успех выглядел бы как готовый отчёт с числами.
  assert.ok(!/Итого|Всего|₽/.test(s), 'в отказе появились цифры: ' + s.slice(0, 140));
});

console.log('\n=== 3. ЖИВОЙ ПРОГОН: ЧЕРНОВИК ПИСЬМА ===');

let db = null;
try {
  const { Pool } = require('pg');
  db = new Pool({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432,
    database: process.env.DB_NAME, user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, max: 2,
    connectionTimeoutMillis: 4000
  });
  await db.query('SELECT 1');
} catch (e) {
  db = null;
  console.log('(база недоступна: ' + e.message.slice(0, 80) + ')');
}

await check('send_letter создаёт черновик со номером Исх.', async () => {
  if (!db) throw Object.assign(new Error('нет базы'), { skip: true });

  // ── Schema drift — это не дефект кода ─────────────────────────────────
  // Локальная `asgard_crm_dev` отстаёт от прода: колонок, которые создаёт
  // V252 (body_html, letter_kind, doc_title), в ней нет. На проде они есть
  // (проверено information_schema), поэтому «письмо не создано» здесь
  // означало бы «база не туда собрана», а не «инструмент сломан».
  // Отделно предупреждаем, чтобы дрейф не выглядел зелёным.
  const cols = new Set((await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'correspondence'`)).rows.map((r) => r.column_name));
  const need = ['body_html', 'letter_kind', 'doc_title'];
  const missing = need.filter((c) => !cols.has(c));
  if (missing.length) {
    console.log('     (в базе ' + process.env.DB_NAME + ' нет колонок: '
      + missing.join(', ') + ' — миграция V252 не применена)');
    throw Object.assign(
      new Error('schema drift: нет ' + missing.join(', ')),
      { skip: true }
    );
  }

  const user = (await db.query(
    `SELECT id, role FROM users WHERE is_active IS NOT false
      AND role IN ('PM','ADMIN','TO') ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  if (!user) throw Object.assign(new Error('нет пользователя'), { skip: true });

  const tender = (await db.query(
    'SELECT id FROM tenders WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1')).rows[0];
  if (!tender) throw Object.assign(new Error('нет тендера'), { skip: true });

  const r = await tools.executeTool(db, user, 'send_letter', {
    tender_id: tender.id,
    subject: 'Проверка почты из чата',
    body: 'Тело письма для проверки этапа 21.'
  }, {});
  const s = String(r);

  // Без явного send_email письмо остаётся черновиком — так и должно быть.
  assert.ok(/черновик|Исх|номер|letter/i.test(s),
    'не создал черновик: ' + s.slice(0, 200));
  assert.ok(!/отправлено на/i.test(s), 'отправил без явного согласия: ' + s.slice(0, 200));

  // Проверяем, что запись действительно есть в базе.
  const row = (await db.query(
    `SELECT id, number FROM correspondence
      WHERE subject LIKE '%Проверка почты из чата%' ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.ok(row, 'письма нет в correspondence');
  assert.ok(row.number, 'нет номера Исх.: ' + JSON.stringify(row));
  // Убираем тестовую запись, чтобы не мусорить в базе.
  await db.query('DELETE FROM correspondence WHERE id = $1', [row.id]);
});

await check('send_email: true без настроенной почты даёт понятный отказ', async () => {
  if (!db) throw Object.assign(new Error('нет базы'), { skip: true });
  const user = (await db.query(
    `SELECT id, role FROM users WHERE is_active IS NOT false
      AND role IN ('PM','ADMIN','TO') ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  const tender = (await db.query(
    'SELECT id FROM tenders WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1')).rows[0];
  if (!user || !tender) throw Object.assign(new Error('нет данных'), { skip: true });

  const r = await tools.executeTool(db, user, 'send_letter', {
    tender_id: tender.id,
    subject: 'Проверка отправки из чата',
    body: 'Тело.',
    send_email: true,
    to_email: 'test@example.invalid'
  }, {});
  const s = String(r);
  // Либо отправил (почта настроена), либо честно объяснил почему нет.
  // Ложного «отправлено» без записи быть не должно.
  if (/отправлено/i.test(s)) {
  const row = (await db.query(
    `SELECT id, number FROM correspondence
      WHERE subject LIKE '%Проверка отправки из чата%' ORDER BY id DESC LIMIT 1`)).rows[0];
    assert.ok(row, 'сказал «отправлено», но письма нет в базе');
    if (row) await db.query('DELETE FROM correspondence WHERE id = $1', [row.id]);
  } else {
    assert.ok(/не удалось|не настро|error|нет/i.test(s),
      'непонятный ответ: ' + s.slice(0, 200));
  }
});

console.log('\n=== 4. ИСТОЧНИК ПРАВ: ЧУЖОЙ ТЕНДЕР НЕ ОТПРАВЛЯЕТ ===');

await check('чужой тендер — отказ NO_ACCESS, а не тихое письмо', async () => {
  const r = await tools.executeTool(emptyDb, { id: 999999, role: 'PM' }, 'send_letter', {
    tender_id: 2195, subject: 'Чужой', to_email: 'x@example.invalid'
  });
  const s = String(r);
  assert.ok(/NO_ACCESS|нет доступа|не найдено|не удалось/i.test(s),
    'не отказал: ' + s.slice(0, 160));
});

console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL / ' + skip + ' SKIP');
if (db) { try { await db.end(); } catch (_) { /* уже закрыт */ } }
if (fail) {
  console.log('Провалы:');
  bad.forEach((b) => console.log(' - ' + b));
  process.exit(1);
}
console.log('OK');
})();
