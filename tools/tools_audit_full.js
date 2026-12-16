'use strict';
/**
 * Полный аудит: каждый инструмент вызывается с ПРАВИЛЬНЫМИ аргументами.
 *
 * Проблема предыдущего аудита: 46 инструментов получили `{}` и честно
 * ответили `NO_ARG`. Это не проверка. Здесь аргументы собираются из схемы
 * инструмента (`required` в DEFS) и подставляются реальные id из базы.
 *
 * Классификация результата:
 *   DATA   — вернул данные: строки, числа, id, файл, JSON с ok:true
 *   EMPTY  — дошёл до логики, но по объекту действительно нет данных
 *   DENIED — отказ прав (нужен субъект с доступом) или неизвестный аргумент
 *   FAIL   — исключение, ошибка схемы БД, пустой ответ
 */
require('dotenv').config();
const fs = require('fs');
const { Pool } = require('pg');

const db = new Pool({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, max: 2
});

const tools = require('../src/services/mimir-agent-tools');

(async () => {
  const admin = (await db.query(
    `SELECT id, role FROM users WHERE role IN ('ADMIN','DIRECTOR_GEN','HEAD_TO')
      AND is_active IS NOT false ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  if (!admin) { console.error('нет админа'); process.exit(1); }

  // ── Реальные объекты ──────────────────────────────────────────────────
  const one = async (sql, p) => {
    try { return (await db.query(sql, p || [])).rows[0] || null; } catch (_) { return null; }
  };

  const tender = await one(
    `SELECT id FROM tenders WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1`);
  const tenderOwn = await one(
    `SELECT id FROM tenders WHERE deleted_at IS NULL AND created_by = $1
      ORDER BY id DESC LIMIT 1`, [admin.id]);
  const work = await one(
    `SELECT id, tender_id FROM works WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1`);
  const pre = await one(
    `SELECT id FROM pre_tender_requests ORDER BY id DESC LIMIT 1`);
  const sess = await one(
    `SELECT session_uid FROM tkp_quick_sessions
      WHERE jsonb_array_length(COALESCE(stage_state->'positions', '[]'::jsonb)) > 0
      ORDER BY id DESC LIMIT 1`)
    || await one(`SELECT session_uid FROM tkp_quick_sessions ORDER BY id DESC LIMIT 1`);
  const tkpRow = await one('SELECT id FROM tkp ORDER BY id DESC LIMIT 1');
  const docRow = await one('SELECT id FROM doc_registry ORDER BY id DESC LIMIT 1');
  const prodRow = await one('SELECT id FROM products ORDER BY id DESC LIMIT 1');
  const empRow = await one('SELECT id FROM employees ORDER BY id DESC LIMIT 1');
  const invRow = await one(
    `SELECT id FROM doc_registry WHERE doc_type ILIKE '%счёт%' OR doc_type ILIKE '%invoice%'
      ORDER BY id DESC LIMIT 1`);
  const custRow = await one(
    `SELECT inn, name FROM counterparties WHERE inn IS NOT NULL ORDER BY id DESC LIMIT 1`);

  console.log('пользователь: #' + admin.id + ' ' + admin.role);
  console.log('тендер:', tender && tender.id, '| работа:', work && work.id,
    '| заявка:', pre && pre.id, '| сессия:', sess && sess.session_uid);

  const T = (tenderOwn || tender || {}).id || null;
  const W = (work || {}).id || null;
  const P = (pre || {}).id || null;
  const S = (sess || {}).session_uid || null;

  // ── Подстановка по имени поля ─────────────────────────────────────────
  // Значения подбираем по смыслу поля, а не «первое что попалось»: иначе
  // инструмент дойдёт до логики и откажет по данным, что мы и увидели.
  const byName = {
    tender_id: T,
    pre_tender_id: P,
    work_id: W,
    session_uid: S,
    tkp_id: (tkpRow || {}).id || null,
    document_id: (docRow || {}).id || null,
    doc_registry_id: (docRow || {}).id || null,
    invoice_doc_id: (invRow || docRow || {}).id || null,
    product_id: (prodRow || {}).id || null,
    employee_id: (empRow || {}).id || null,
    customer_inn: (custRow || {}).inn || null,
    inn: (custRow || {}).inn || null,
    position_id: 'p1',
    mtr_id: 'нет',
    path: 'аудит_проверка.txt',
    name: 'аудит_проверка.txt',
    query: 'перчатки',
    q: 'перчатки',
    text: 'аудит: текст для проверки инструмента',
    message: 'аудит: уточнение',
    prompt: 'викинг в шлеме, простой рисунок',
    title: 'Аудит: отчёт по инструментам',
    subject: 'Аудит инструментов Мимира',
    body: 'Текст письма для аудита инструментов.',
    stage: 'analysis',
    kind: 'comment',
    pattern: '*.md',
    sql: 'SELECT count(*)::int AS n FROM tenders',
    reason: 'аудит инструментов',
    table_like: 'tender',
    from: 'аудит_проверка.txt',
    to: 'аудит_перенос.txt'
  };

  // Значения по типу — когда имени нет в словаре.
  const byType = (t) => {
    if (t === 'integer' || t === 'number') return 1;
    if (t === 'boolean') return true;
    if (t === 'array') return [];
    if (t === 'object') return {};
    return 'аудит';
  };

  // ── Точные аргументы для инструментов со сложными полями ───────────────
  // Автогенератор по схеме даёт `patch: {}` и `columns: []` — инструмент
  // честно отвечает «нечего менять». Это не проверка. Здесь задаём
  // осмысленные значения: реальную позицию, реальные колонки отчёта,
  // настоящий текст. Тогда видно, работает ли инструмент, а не валидация.
  const SAFE_POS = (await (async () => {
    if (!S) return null;
    try {
      const r = (await db.query(
        `SELECT stage_state->'positions'->0->>'id' AS id
           FROM tkp_quick_sessions WHERE session_uid = $1`, [S])).rows[0];
      return r && r.id ? r.id : 'p1';
    } catch (_) { return 'p1'; }
  })());

  // МТР реальной сессии: без него `edit_mtr` отказывает «mtr_id нужен».
  const MTR_ID = (await (async () => {
    if (!S) return 'нет';
    try {
      const r = (await db.query(
        `SELECT stage_state->'mtr'->0->>'id' AS id
           FROM tkp_quick_sessions WHERE session_uid = $1`, [S])).rows[0];
      return r && r.id ? r.id : 'нет';
    } catch (_) { return 'нет'; }
  })());

  const EXACT = {
    patch_position: {
      session_uid: S, position_id: SAFE_POS,
      patch: { volume: 2, unit: 'м3', technology: 'химическая промывка' }
    },
    patch_positions: {
      session_uid: S,
      patches: [{ position_id: SAFE_POS, patch: { volume: 2, unit: 'м3' } }]
    },
    patch_fields: { session_uid: S, fields: { customer_name: 'Аудит' } },
    edit_plan: { session_uid: S, patch: { max_crews: 2, period_days: 5, shifts_per_day: 1 } },
    edit_mtr: { session_uid: S, mtr_id: MTR_ID, patch: { qty: 1, price: 1000 } },
    edit_finance: { session_uid: S, patch: { margin_pct: 15, markup: 1.15 } },
    edit_estimate: { session_uid: S, action: 'patch', row_id: 'r1', patch: { price: 1000 } },
    add_position: {
      session_uid: S, name: 'Аудит: позиция', volume: 1, unit: 'шт',
      category_code: 'boilers', method_code: 'chem'
    },
    delete_position: { session_uid: S, position_id: SAFE_POS },
    answer_gap: { session_uid: S, gap_id: 'gap1', answer: 'аудит: ответ' },
    refine_file: { session_uid: S, message: 'аудит: уточнение по объёму' },
    save_to_card: { session_uid: S, kind: 'comment', comment: 'аудит: заметка' },
    request_docs: { session_uid: S, items: ['ведомость объёмов'] },
    write_agent_file: {
      path: 'аудит_проверка.txt', content: 'аудит ' + Date.now(), overwrite: true
    },
    edit_agent_file: {
      path: 'аудит_проверка.txt', find: 'аудит', replace: 'аудит2'
    },
    attach_to_card: {
      tender_id: T, file_name: 'аудит_проверка.txt'
    },
    get_customer: { inn: (custRow || {}).inn || '7700000000' },
    get_history: { tender_id: T },
    enrich_customer: { text: 'ООО Аудит, ИНН 7700000000, тел +7 900 000-00-00' },
    make_report_any: {
      title: 'Аудит: сводка инструментов',
      columns: [
        { key: 'n', label: 'Количество' }
      ],
      rows: [{ n: 1 }],
      totals: ['Количество']
    },
    ask_options: {
      question: 'Аудит: какой вариант?',
      options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]
    },
    fill_form: { tender_id: T, document_id: (docRow || {}).id || null }
  };

  const defs = tools.getToolDefinitions();
  const schemaOf = {};
  for (const d of defs) {
    if (d && d.function && d.function.name) schemaOf[d.function.name] = d.function.parameters || {};
  }

  /** Собрать аргументы: точные, если заданы, иначе по схеме. */
  function buildArgs(name) {
    if (EXACT[name]) return Object.assign({}, EXACT[name]);
    const params = schemaOf[name] || {};
    const props = params.properties || {};
    const required = Array.isArray(params.required) ? params.required : [];
    const args = {};
    for (const key of Object.keys(props)) {
      const spec = props[key] || {};
      // Подставляем только обязательные или «указатели на объект».
      const isRef = /(_id|_uid|id)$/.test(key);
      if (!required.includes(key) && !(isRef && byName[key] != null)) continue;
      let v = byName[key];
      if (v === undefined || v === null) v = byType(spec.type);
      if (spec.type === 'array' && !Array.isArray(v)) v = [];
      if (spec.type === 'object' && (typeof v !== 'object' || v === null)) v = {};
      if (spec.type === 'integer' && !Number.isInteger(v)) {
        const n = Number(v);
        v = Number.isFinite(n) ? Math.trunc(n) : 1;
      }
      args[key] = v;
    }
    return args;
  }

  const DENY = /NO_ACCESS|нет доступа|нельзя \[|NO_ARG|нет таблицы|не хватает прав/i;
  const SCHEMA = /DB_SCHEMA|does not exist|TypeError|Cannot read|is not defined|is not a function/i;
  const DATA = /"ok":\s*true|#\d+|найдено \d|Всего строк|Итого|₽|\d+\s*(шт|м2|м3|чел|ч\b)/i;

  const rows = [];
  for (const name of tools.TOOL_NAMES.slice().sort()) {
    const args = buildArgs(name);
    let out = '';
    let threw = null;
    try { out = await tools.executeTool(db, admin, name, args, {}); }
    catch (e) { threw = e; }
    const s = String(out == null ? '' : out);

    let verdict;
    let why = '';
    if (threw) { verdict = 'FAIL'; why = 'исключение: ' + threw.message.slice(0, 80); }
    else if (!s.trim()) { verdict = 'FAIL'; why = 'пустой ответ'; }
    else if (SCHEMA.test(s)) { verdict = 'FAIL'; why = s.replace(/\s+/g, ' ').slice(0, 100); }
    else if (DENY.test(s)) { verdict = 'DENIED'; why = s.replace(/\s+/g, ' ').slice(0, 90); }
    else if (/NOT_FOUND|не найдено/i.test(s) && !DATA.test(s)) {
      verdict = 'EMPTY'; why = s.replace(/\s+/g, ' ').slice(0, 90);
    } else if (DATA.test(s)) { verdict = 'DATA'; why = s.replace(/\s+/g, ' ').slice(0, 90); }
    else { verdict = 'EMPTY'; why = s.replace(/\s+/g, ' ').slice(0, 90); }

    rows.push({ name, verdict, why, args: Object.keys(args).join(','), chars: s.length });
  }

  const by = { DATA: 0, EMPTY: 0, DENIED: 0, FAIL: 0 };
  for (const r of rows) by[r.verdict] += 1;

  for (const v of ['FAIL', 'DENIED', 'EMPTY', 'DATA']) {
    const list = rows.filter((r) => r.verdict === v);
    console.log('\n=== ' + v + ' (' + list.length + ') ===');
    for (const r of list) console.log('  ' + r.name.padEnd(24) + r.why);
  }

  console.log('\n=== ИТОГ ===');
  console.log('вернули ДАННЫЕ:      ' + by.DATA + ' / ' + rows.length);
  console.log('дошли, данных нет:   ' + by.EMPTY);
  console.log('отказ по правам/арг: ' + by.DENIED);
  console.log('поломки:             ' + by.FAIL);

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
