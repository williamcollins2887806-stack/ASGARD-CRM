#!/usr/bin/env node
'use strict';

/**
 * Этап 19 (вторая половина) — живой прогон с настоящим `session_uid`.
 *
 * Зачем отдельно от `tools_matrix.js`: тот прогон с пустой базой честно
 * получает `NO_ARG` на 56 инструментах, и «нужен аргумент» маскирует
 * настоящую поломку. Здесь мы берём РЕАЛЬНЫЕ id из базы клона: пользователя,
 * тендер, заявку, работу, сессию разбора, ТКП, документ — и вызываем
 * инструменты так, как их позвала бы модель.
 *
 * Дефектом считается: исключение, `DB_SCHEMA`, `TypeError`, пустой ответ.
 * Отказ по бизнес-правилу (нет прав, нет данных, нечего считать) — норма:
 * важно, что инструмент ДОШЁЛ до логики, а не упал на схеме.
 *
 * Запуск: node tools/tools_matrix_live.js [--json путь] [--limit N]
 */

const fs = require('fs');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const ROOT = path.join(__dirname, '..');
const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));

const argOf = (flag, def) => {
  const i = process.argv.indexOf(flag);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
};

const BAD = [
  [/Cannot read propert/i, 'TypeError на аргументах'],
  [/is not a function/i, 'вызов несуществующей функции'],
  [/column .* does not exist/i, 'DB_SCHEMA: нет такой колонки'],
  [/relation .* does not exist/i, 'DB_SCHEMA: нет такой таблицы'],
  [/TypeError/i, 'TypeError'],
  [/ReferenceError/i, 'ReferenceError']
];

(async () => {
  const { Pool } = require('pg');
  const db = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 5432,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    max: 2
  });

  const one = async (sql, params) => {
    try { return (await db.query(sql, params || [])).rows[0] || null; }
    catch (e) { console.log('  (пропуск поиска id: ' + e.message.slice(0, 80) + ')'); return null; }
  };

  console.log('=== ЖИВОЙ ПРОГОН ИНСТРУМЕНТОВ ===\n');

  // ── Реальные id: без них прогон бессмыслен ────────────────────────────
  const user = await one(
    `SELECT id, role, name FROM users
      WHERE is_active IS NOT false AND role IN ('PM','ADMIN','TO','DIRECTOR_GEN')
      ORDER BY (role='PM') DESC, id LIMIT 1`);
  if (!user) { console.error('нет подходящего пользователя — прогон невозможен'); process.exit(1); }
  console.log('пользователь: #' + user.id + ' ' + user.role + ' ' + (user.name || ''));

  const tender = await one(
    `SELECT id FROM tenders WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1`);
  const work = await one(
    `SELECT id, tender_id FROM works WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1`);
  const pre = await one(
    `SELECT id FROM pre_tender_requests ORDER BY id DESC LIMIT 1`);
  const sess = await one(
    `SELECT session_uid FROM tkp_quick_sessions ORDER BY id DESC LIMIT 1`);
  const tkp = await one(
    `SELECT id FROM tkp ORDER BY id DESC LIMIT 1`);
  const doc = await one(
    `SELECT id, registry_no FROM doc_registry ORDER BY id DESC LIMIT 1`);
  const prod = await one(
    `SELECT id FROM products ORDER BY id DESC LIMIT 1`);

  console.log('тендер: ' + (tender ? '#' + tender.id : '—')
    + ' | заявка: ' + (pre ? '#' + pre.id : '—')
    + ' | работа: ' + (work ? '#' + work.id : '—'));
  console.log('сессия: ' + (sess ? sess.session_uid : '—')
    + ' | ТКП: ' + (tkp ? '#' + tkp.id : '—')
    + ' | документ: ' + (doc ? '#' + doc.id : '—')
    + ' | товар: ' + (prod ? '#' + prod.id : '—') + '\n');

  const T = tender ? tender.id : null;
  const P = pre ? pre.id : null;
  const W = work ? work.id : null;
  const S = sess ? sess.session_uid : null;

  // Аргументы как их позвала бы модель: настоящие id вместо единиц.
  const ARGS = {
    get_analysis: { tender_id: T },
    run_analysis: { tender_id: T },
    get_smeta: { tender_id: T },
    get_dv: { tender_id: T },
    get_mtr: { tender_id: T },
    get_finance: { tender_id: T },
    get_work: { work_id: W },
    get_tender: { tender_id: T },
    get_tkp: { tender_id: T },
    get_invoices: { tender_id: T },
    get_letters: { tender_id: T },
    get_correspondence: { tender_id: T },
    list_documents: { tender_id: T },
    list_forms: { tender_id: T },
    list_tkp: { tender_id: T },
    preview_tkp: { tender_id: T },
    make_tkp: { tender_id: T, subject: 'Проверка матрицы' },
    make_report: { tender_id: T },
    make_excel: { tender_id: T },
    get_analysis_state: { tender_id: T },
    patch_position: { session_uid: S, position_id: 'p1', patch: { name: 'тест' } },
    patch_positions: { session_uid: S, patches: [] },
    patch_fields: { session_uid: S, fields: {} },
    refine_file: { session_uid: S, name: 'ТЗ.txt', text: 'тест' },
    remove_mtr: { session_uid: S, name: 'нет-такого' },
    reset_stage: { session_uid: S, stage: 'analysis' },
    run_calc: { session_uid: S },
    save_to_card: { session_uid: S },
    request_docs: { session_uid: S },
    read_file: doc ? { document_id: doc.id } : {},
    send_letter: { tandem: true, subject: 'Проверка', tender_id: T },
    send_tkp: { tkp_id: tkp ? tkp.id : null },
    open_tkp: { tkp_id: tkp ? tkp.id : null },
    edit_tkp: { tkp_id: tkp ? tkp.id : null },
    make_obs_letter: { invoice_doc_id: doc ? doc.id : null },
    get_product: { product_id: prod ? prod.id : null },
    get_price_history: { product_id: prod ? prod.id : null },
    compare_prices: { product_id: prod ? prod.id : null },
    get_stock: { query: 'перчатки' },
    search_products: { query: 'перчатки' },
    describe_schema: {},
    query_data: { sql: 'SELECT 1 AS x', reason: 'матрица' },
    web_search: { query: 'нормы ЕНиР уборка' },
    glob: { pattern: '*.md' },
    grep: { pattern: 'тендер', path: '.' },
    list_dir: { path: '.' },
    read_agent_file: { path: 'нет-такого.txt' },
    write_agent_file: { path: 'матрица.txt', content: 'проверка' },
    ask_options: {
      question: 'Матрица: какой вариант?',
      options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]
    }
  };
  if (P) {
    ARGS.get_analysis = { pre_tender_id: P };
    ARGS.list_documents = { pre_tender_id: P };
  }
  if (W) {
    ARGS.make_report = { work_id: W };
    ARGS.make_excel = { work_id: W };
  }

  const rows = [];
  let hard = 0;
  const names = tools.TOOL_NAMES.slice().sort();
  const limit = Number(argOf('--limit', '0')) || names.length;

  for (const name of names.slice(0, limit)) {
    const args = ARGS[name] || {};
    const t0 = Date.now();
    let out = '';
    let threw = null;
    try {
      out = await tools.executeTool(db, user, name, args, {});
    } catch (e) { threw = e; }
    const ms = Date.now() - t0;
    const s = String(out == null ? '' : out);

    let verdict = 'ok';
    let note = '';
    if (threw) {
      verdict = 'FAIL';
      note = 'исключение: ' + (threw.message || String(threw)).slice(0, 150);
      hard += 1;
    } else if (!s.trim()) {
      verdict = 'FAIL'; note = 'пустой ответ'; hard += 1;
    } else {
      for (const [re, label] of BAD) {
        if (re.test(s)) { verdict = 'FAIL'; note = label + ': ' + s.slice(0, 130); break; }
      }
      if (verdict === 'FAIL') hard += 1;
      else note = s.replace(/\s+/g, ' ').slice(0, 110);
    }

    rows.push({ tool: name, verdict, ms, note });
    const mark = verdict === 'ok' ? 'OK  ' : 'FAIL';
    console.log(mark + ' ' + name.padEnd(24) + String(ms).padStart(6) + ' мс  ' + note);
  }

  const ok = rows.filter((r) => r.verdict === 'ok').length;
  const fail = rows.filter((r) => r.verdict === 'FAIL').length;
  console.log('\n=== ИТОГ ЖИВОГО ПРОГОНА ===');
  console.log('проверено: ' + rows.length + ' | дошли до логики: ' + ok
    + ' | поломок: ' + fail);

  const jsonAt = process.argv.indexOf('--json');
  if (jsonAt > -1 && process.argv[jsonAt + 1]) {
    const dest = path.join(ROOT, process.argv[jsonAt + 1]);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, JSON.stringify({
      generated_at: new Date().toISOString(),
      user: { id: user.id, role: user.role },
      refs: { tender_id: T, pre_tender_id: P, work_id: W, session_uid: S },
      total: rows.length, ok, fail, rows
    }, null, 2), 'utf8');
    console.log('таблица: ' + path.relative(ROOT, dest));
  }

  await db.end();
  process.exit(hard ? 1 : 0);
})().catch((e) => {
  console.error('прогон упал: ' + e.message);
  process.exit(1);
});
