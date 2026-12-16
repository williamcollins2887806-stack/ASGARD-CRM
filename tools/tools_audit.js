'use strict';
/**
 * Аудит: каждый инструмент реально ДОШЁЛ до данных или отказал по делу?
 *
 * Отличие от tools_matrix_live.js: тот считал «не упало» успехом. Здесь
 * строгая классификация результата:
 *   DATA   — вернул реальные данные (строки, числа, файл, id)
 *   EMPTY  — дошёл до логики, но данных нет (честный ноль)
 *   DENIED — отказ по правам/валидации (значит логика дошла, но проверить
 *            полезность нельзя — нужен субъект с правами)
 *   FAIL   — исключение, схема, пустой ответ
 *
 * Считаем, сколько инструментов реально вернули данные, а не отказ.
 */
require('dotenv').config();
const { Pool } = require('pg');

const db = new Pool({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, max: 2
});

const tools = require('../src/services/mimir-agent-tools');

(async () => {
  // Берём пользователя с максимальными правами и его реальные объекты.
  const admin = (await db.query(
    `SELECT id, role FROM users WHERE role IN ('ADMIN','DIRECTOR_GEN','HEAD_TO')
      AND is_active IS NOT false ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  if (!admin) { console.error('нет админа'); process.exit(1); }

  // Объекты, которыми владеет этот пользователь или к которым есть доступ.
  const tender = (await db.query(
    `SELECT id FROM tenders WHERE deleted_at IS NULL
      ORDER BY (created_by = $1) DESC, id DESC LIMIT 1`, [admin.id])).rows[0];
  const work = (await db.query(
    `SELECT id FROM works WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1`)).rows[0];
  const pre = (await db.query(
    `SELECT id FROM pre_tender_requests ORDER BY id DESC LIMIT 1`)).rows[0];
  const sess = (await db.query(
    `SELECT session_uid FROM tkp_quick_sessions ORDER BY id DESC LIMIT 1`)).rows[0];
  const tkp = (await db.query('SELECT id FROM tkp ORDER BY id DESC LIMIT 1')).rows[0];
  const doc = (await db.query('SELECT id FROM doc_registry ORDER BY id DESC LIMIT 1')).rows[0];
  const prod = (await db.query('SELECT id FROM products ORDER BY id DESC LIMIT 1')).rows[0];
  const emp = (await db.query('SELECT id FROM employees ORDER BY id DESC LIMIT 1')).rows[0];

  console.log('пользователь: #' + admin.id + ' ' + admin.role);
  console.log('тендер: ' + (tender && tender.id) + ' | работа: ' + (work && work.id)
    + ' | заявка: ' + (pre && pre.id) + ' | сессия: ' + (sess && sess.session_uid));
  console.log('ТКП: ' + (tkp && tkp.id) + ' | документ: ' + (doc && doc.id)
    + ' | товар: ' + (prod && prod.id) + ' | сотрудник: ' + (emp && emp.id) + '\n');

  const T = tender ? tender.id : null;
  const W = work ? work.id : null;
  const P = pre ? pre.id : null;
  const S = sess ? sess.session_uid : null;

  // Аргументы как у реального запроса РП.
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
    list_documents: { tender_id: T },
    list_forms: { tender_id: T },
    list_tkp: { tender_id: T },
    preview_tkp: { tender_id: T },
    make_report: { work_id: W },
    make_excel: { work_id: W },
    get_invoices: { tender_id: T },
    get_letters: { tender_id: T },
    get_correspondence: { tender_id: T },
    open_tkp: { tkp_id: tkp && tkp.id },
    edit_tkp: { tkp_id: tkp && tkp.id },
    send_tkp: { tkp_id: tkp && tkp.id },
    make_tkp: { tender_id: T, subject: 'Аудит инструментов' },
    read_file: doc ? { document_id: doc.id } : {},
    patch_position: { session_uid: S, position_id: 'p1', patch: { name: 'аудит' } },
    patch_positions: { session_uid: S, patches: [] },
    patch_fields: { session_uid: S, fields: {} },
    refine_file: { session_uid: S, name: 'аудит.txt', text: 'аудит' },
    remove_mtr: { session_uid: S, name: 'нет-такого' },
    reset_stage: { session_uid: S, stage: 'analysis' },
    run_calc: { session_uid: S },
    save_to_card: { session_uid: S },
    request_docs: { session_uid: S },
    get_product: { product_id: prod && prod.id },
    get_price_history: { product_id: prod && prod.id },
    compare_prices: { product_id: prod && prod.id },
    get_stock: { query: 'перчатки' },
    search_products: { query: 'перчатки' },
    describe_schema: {},
    query_data: { sql: 'SELECT count(*)::int AS n FROM tenders', reason: 'аудит' },
    web_search: { query: 'нормы ЕНиР' },
    glob: { pattern: '*.md' },
    grep: { pattern: 'тендер', path: '.' },
    list_dir: { path: '.' },
    write_agent_file: { path: 'аудит_проверка.txt', content: 'аудит ' + Date.now(), overwrite: true },
    read_agent_file: { path: 'аудит_проверка.txt' },
    ask_options: {
      question: 'Аудит: какой вариант?',
      options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]
    }
  };

  // Признаки отказа: дошёл до прав/валидации, но полезность не проверена.
  const DENY = /NO_ACCESS|нет доступа|нельзя|не найдено \[NOT_FOUND\]|NO_ARG|нет таблицы/i;
  // Признаки реальных данных.
  const DATA = /(\d{4}-\d{2}-\d{2})|(\d+[.,]?\d*\s*(₽|руб|м2|м3|шт|чел|ч))|"ok":\s*true|#\d+|найдено \d|Всего строк|Итого/i;

  const rows = [];
  for (const name of tools.TOOL_NAMES.slice().sort()) {
    const args = ARGS[name] || {};
    let out = '';
    let threw = null;
    try { out = await tools.executeTool(db, admin, name, args, {}); }
    catch (e) { threw = e; }
    const s = String(out == null ? '' : out);

    let verdict;
    if (threw) verdict = 'FAIL';
    else if (!s.trim()) verdict = 'FAIL';
    else if (/DB_SCHEMA|TypeError|Cannot read|is not defined|is not a function/i.test(s)) verdict = 'FAIL';
    else if (DENY.test(s)) verdict = 'DENIED';
    else if (DATA.test(s)) verdict = 'DATA';
    else verdict = 'EMPTY';

    rows.push({ name, verdict, chars: s.length, head: s.replace(/\s+/g, ' ').slice(0, 90) });
  }

  const by = { DATA: 0, EMPTY: 0, DENIED: 0, FAIL: 0 };
  for (const r of rows) by[r.verdict] += 1;

  console.log('=== РЕЗУЛЬТАТ ===');
  for (const v of ['DATA', 'EMPTY', 'DENIED', 'FAIL']) {
    const list = rows.filter((r) => r.verdict === v);
    console.log('\n' + v + ' (' + list.length + '):');
    for (const r of list) console.log('  ' + r.name.padEnd(24) + r.head);
  }

  console.log('\n=== ИТОГ ===');
  console.log('вернули ДАННЫЕ:     ' + by.DATA + ' / ' + rows.length);
  console.log('дошли, но пусто:    ' + by.EMPTY);
  console.log('отказ по правам/арг:' + by.DENIED);
  console.log('поломки:            ' + by.FAIL);

  const fs = require('fs');
  fs.mkdirSync('tests/reports', { recursive: true });
  fs.writeFileSync('tests/reports/MIMIR-TOOLS-AUDIT.json', JSON.stringify({
    generated_at: new Date().toISOString(),
    user: { id: admin.id, role: admin.role },
    refs: { tender_id: T, work_id: W, pre_tender_id: P, session_uid: S },
    totals: by, rows
  }, null, 2), 'utf8');
  console.log('\nотчёт: tests/reports/MIMIR-TOOLS-AUDIT.json');

  await db.end();
  process.exit(by.FAIL ? 1 : 0);
})().catch(async (e) => {
  console.error('аудит упал: ' + e.message);
  try { await db.end(); } catch (_) {}
  process.exit(1);
});
