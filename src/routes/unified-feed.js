'use strict';
/**
 * unified-feed.js — «Все заявки и тендеры» (read-only лента для всех ролей).
 *
 * Зачем: диспетчеру на телефоне нужно быстро понять, на кого перевести звонок
 * и в каком состоянии заявка. Раньше единого места не было: тендеры — в хабе
 * ТО, заявки — в почте/канбане, задачи — в /tasks.
 *
 * GET /api/unified-feed?q=&type=&status=&responsible=&period=&mine=1&unassigned=1&limit=&offset=
 *
 * Источники (UNION ALL, единые колонки):
 *   tenders, pre_tender_requests, inbox_applications, call_history (целевые),
 *   tasks, works, procurement_requests, pass_requests, staff_requests,
 *   hr_requests, training_applications, office_vacations (если таблица есть).
 *   tmc_requests — НЕ источник: это VIEW поверх procurement_requests (дубль).
 *
 * Поиск: серверный, по словам (AND), регистр и ё/е не важны.
 *   - «МНПЗ» → «АО «Газпромнефть-МНПЗ»» и «Московский нефтеперерабатывающий завод»
 *     (словарь search-synonyms + автоматический аббревиатурный паттерн м%н%п%з%);
 *   - фамилия → все, где человек автор / ответственный / упомянут в тексте;
 *   - город → регион, место работ, адрес/объект, площадка (sites.name).
 *
 * Права: только authenticate (любая роль). Деньги, ИНН, текст звонков
 * отдаются только ролям, у которых эти данные есть в их разделах; остальным —
 * NULL (проверка на сервере, не на клиенте). Мутаций нет.
 *
 * Схема: клоны/стенды могут отставать от прода (нет assigned_pm_id, position_name
 * и т.п.), поэтому колонки берутся через getSchema/col с NULL-заглушкой.
 */

const { expandWord } = require('../services/search-synonyms');

// Кэш колонок схемы (dev-клоны могут отставать от прода: V223/V235 и т.п.).
// Ключ — пул/объект db: один процесс может открывать разные БД (тест-харнесс).
const SCHEMA_TTL_MS = 60 * 1000;
const _schemaCaches = new WeakMap();

async function getSchema(db) {
  const now = Date.now();
  const cached = _schemaCaches.get(db);
  if (cached && now - cached.at < SCHEMA_TTL_MS) return cached.tables;
  const tables = new Map();
  try {
    const r = await db.query(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`
    );
    for (const row of r.rows) {
      if (!tables.has(row.table_name)) tables.set(row.table_name, new Set());
      tables.get(row.table_name).add(row.column_name);
    }
  } catch (_) { /* пустая карта — все поля через fallback */ }
  _schemaCaches.set(db, { at: now, tables });
  return tables;
}

const DIRECTOR_ROLES = ['DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
// Роли, которым в ленте можно показывать суммы/ИНН (как в их разделах).
const MONEY_ROLES = new Set(['ADMIN', ...DIRECTOR_ROLES, 'BUH', 'HEAD_PM', 'HEAD_TO', 'TO', 'PROC', 'PM', 'OFFICE_MANAGER']);
// Роли, которым можно показывать текст звонков (телефония).
const CALL_TEXT_ROLES = new Set(['ADMIN', ...DIRECTOR_ROLES, 'TO', 'HEAD_TO', 'PM', 'HEAD_PM', 'OFFICE_MANAGER']);

const KINDS = ['tender', 'application', 'call', 'task', 'work', 'procurement', 'pass', 'staff', 'hr', 'training', 'vacation'];

const STATUS_LABELS = {
  tender: `t.tender_status`,
  pre_tender: `CASE pt.status
    WHEN 'new' THEN 'Новая заявка' WHEN 'in_review' THEN 'На рассмотрении'
    WHEN 'need_docs' THEN 'Запрошены документы' WHEN 'pending_approval' THEN 'Ждёт согласования'
    WHEN 'approved' THEN 'Согласована' WHEN 'accepted' THEN 'Принята' WHEN 'rejected' THEN 'Отклонена'
    WHEN 'pending_payment' THEN 'Ждёт оплаты' WHEN 'paid' THEN 'Оплачена' ELSE pt.status END`,
  inbox: `CASE ia.status
    WHEN 'new' THEN 'Новая' WHEN 'ai_processed' THEN 'AI обработана' WHEN 'under_review' THEN 'На проверке'
    WHEN 'assigned' THEN 'Назначена' WHEN 'accepted' THEN 'Принята' WHEN 'rejected' THEN 'Отклонена'
    WHEN 'archived' THEN 'Архив' ELSE ia.status END`,
  call: `'Целевой звонок'`,
  task: `CASE t.status
    WHEN 'new' THEN 'Новая' WHEN 'accepted' THEN 'Принята' WHEN 'in_progress' THEN 'В работе'
    WHEN 'done' THEN 'Выполнена' WHEN 'overdue' THEN 'Просрочена' WHEN 'declined' THEN 'Отклонена'
    WHEN 'cancelled' THEN 'Отменена' ELSE t.status END`,
  work: `COALESCE(w.work_status, 'Новая')`,
  procurement: `CASE pr.status
    WHEN 'draft' THEN 'Черновик' WHEN 'sent_to_proc' THEN 'У закупщика' WHEN 'proc_responded' THEN 'Закупщик ответил'
    WHEN 'pm_approved' THEN 'Согласована РП' WHEN 'dir_approved' THEN 'Одобрена директором'
    WHEN 'paid' THEN 'Оплачена' WHEN 'partially_delivered' THEN 'Частично доставлена'
    WHEN 'delivered' THEN 'Доставлена' WHEN 'closed' THEN 'Закрыта' WHEN 'dir_rejected' THEN 'Отклонена'
    ELSE pr.status END`,
  pass: `CASE p.status
    WHEN 'draft' THEN 'Черновик' WHEN 'submitted' THEN 'Подана' WHEN 'approved' THEN 'Одобрена'
    WHEN 'rejected' THEN 'Отклонена' WHEN 'issued' THEN 'Выдан' WHEN 'expired' THEN 'Просрочен'
    ELSE p.status END`,
  staff: `CASE sr.status_v2
    WHEN 'draft' THEN 'Черновик' WHEN 'new' THEN 'Новая' WHEN 'in_progress' THEN 'В работе HR'
    WHEN 'sent_to_pm' THEN 'На просмотре РП' WHEN 'approved' THEN 'Утверждена'
    WHEN 'rework' THEN 'На доработке' WHEN 'rejected' THEN 'Отклонена' ELSE COALESCE(sr.status_v2, sr.status) END`,
  hr: `CASE h.status
    WHEN 'pending' THEN 'На рассмотрении' WHEN 'approved' THEN 'Одобрена'
    WHEN 'rejected' THEN 'Отклонена' ELSE h.status END`,
  training: `CASE tr.status
    WHEN 'draft' THEN 'Черновик' WHEN 'pending' THEN 'На рассмотрении' WHEN 'approved' THEN 'Одобрена'
    WHEN 'rejected' THEN 'Отклонена' WHEN 'paid' THEN 'Оплачена' ELSE tr.status END`,
  vacation: `CASE v.status
    WHEN 'draft' THEN 'Черновик' WHEN 'pending' THEN 'Ждёт согласования' WHEN 'approved' THEN 'Согласован'
    WHEN 'rejected' THEN 'Отклонён' WHEN 'cancelled' THEN 'Отменён' ELSE v.status END`,
};

function escLike(s) {
  return String(s).replace(/[\\%_]/g, (m) => '\\' + m);
}

function normalizeQuery(raw) {
  const s = String(raw || '').slice(0, 200).replace(/\0/g, '').trim().replace(/ё/g, 'е').replace(/Ё/g, 'Е');
  if (!s) return [];
  const rawWords = s.split(/\s+/).filter(Boolean).slice(0, 8);
  return rawWords.map((w) => expandWord(w)).filter((w) => w.term.length > 0);
}

/**
 * Условие поиска по одному слову для выражения-«стога» (SQL text expr).
 * OR по: прямое вхождение, синонимы, аббревиатура (м%н%п%з%).
 */
function wordCondition(stemExpr, word, params) {
  const parts = [];
  const addIlike = (pattern) => {
    params.push(pattern);
    parts.push(`${stemExpr} ILIKE $${params.length}`);
  };
  addIlike(`%${escLike(word.term)}%`);
  for (const syn of word.synonyms) {
    addIlike(`%${escLike(syn.toLowerCase())}%`);
  }
  if (word.abbrevPattern) {
    addIlike(word.abbrevPattern);
  }
  return '(' + parts.join(' OR ') + ')';
}

function buildSearchSql(stemExpr, words, params) {
  if (!words.length) return null;
  return words.map((w) => wordCondition(stemExpr, w, params)).join(' AND ');
}

async function routes(fastify) {
  const db = fastify.db;

  fastify.get('/', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const user = request.user || {};
    const role = user.role || '';
    const canMoney = MONEY_ROLES.has(role) || role === 'ADMIN';
    const canCallText = CALL_TEXT_ROLES.has(role) || role === 'ADMIN';

    const q = request.query || {};
    const rawQ = String(q.q || '').trim();
    const type = String(q.type || 'all').toLowerCase();
    const status = String(q.status || '').trim().slice(0, 80);
    const period = String(q.period || 'all').toLowerCase();
    const mine = String(q.mine || '') === '1';
    const unassigned = String(q.unassigned || '') === '1';
    let respId = null;
    if (String(q.responsible || '') === 'me') respId = user.id;
    else if (q.responsible && /^\d+$/.test(String(q.responsible))) respId = parseInt(q.responsible, 10);
    const limit = Math.max(1, Math.min(100, parseInt(q.limit, 10) || 30));
    const offset = Math.max(0, parseInt(q.offset, 10) || 0);

    const words = normalizeQuery(rawQ);
    // Короткий запрос (1 символ) — поиск не запускаем, отдаём последние
    // и помечаем short_query: фронт покажет подсказку «введите ещё символ».
    const shortQuery = rawQ.length === 1 && words.length > 0;
    const activeWords = shortQuery ? [] : words;

    const schema = await getSchema(db);
    const hasVac = schema.has('office_vacations');
    const col = (table, name, fallback = 'NULL') => {
      const set = schema.get(table);
      return (set && set.has(name)) ? name : fallback;
    };

    const params = [];
    const p = (v) => { params.push(v); return '$' + params.length; };

    let periodInterval = null;
    if (period === 'week') periodInterval = '7 days';
    else if (period === 'month') periodInterval = '30 days';
    else if (period === 'quarter') periodInterval = '90 days';

    const parts = []; // { kind, sql }

    const want = (k) => type === 'all' || type === k || (type === 'application' && (k === 'pre_tender' || k === 'inbox'));

    const moneyCol = (expr) => canMoney ? expr : `NULL::numeric`;
    const textCol = (expr, allowed) => allowed ? `${expr}::text` : `NULL::text`;
    const strCol = (expr) => `(${expr})::text`;

    // ── 1. tenders ──────────────────────────────────────────────────────
    if (want('tender')) {
      const where = ['t.deleted_at IS NULL'];
      if (periodInterval) where.push(`t.created_at >= NOW() - INTERVAL '${periodInterval}'`);
      if (status) where.push(`t.tender_status = ${p(status)}`);
      if (respId) where.push(`(t.responsible_pm_id = ${p(respId)} OR t.work_assigned_pm_id = ${p(respId)})`);
      if (mine) where.push(`(t.responsible_pm_id = ${p(user.id)} OR t.work_assigned_pm_id = ${p(user.id)} OR t.created_by_user_id = ${p(user.id)} OR t.calculator_user_id = ${p(user.id)})`);
      if (unassigned) where.push(`t.responsible_pm_id IS NULL AND t.work_assigned_pm_id IS NULL`);
      const tContact = col('tenders', 'contact_person', 'NULL::text');
      const tCity = col('tenders', 'customer_city', 'NULL::text');
      const tAddr = col('tenders', 'customer_address', 'NULL::text');
      const stem = `concat_ws(' ',
        t.tender_title, t.tender_number, t.customer_name, t.customer_inn, t.tender_region,
        ${tContact}, ${tCity}, ${tAddr}, t.comment_to, t.comment_dir, t.tender_status,
        cu.name, ru.name, wu.name, cal.name, COALESCE(st.name, '')
      )`;
      const searchSql = buildSearchSql(stem, activeWords, params);
      if (searchSql) where.push(searchSql);
      parts.push({ kind: 'tender', sql: `
        SELECT 'tender'::text AS kind,
          t.id::int AS id,
          COALESCE(NULLIF(t.tender_title, ''), t.tender_number, 'Тендер #' || t.id)::text AS title,
          t.customer_name::text AS customer_name,
          ${moneyCol('t.customer_inn::text')}::text AS customer_inn,
          t.tender_status::text AS status_label,
          t.tender_status::text AS status_key,
          t.created_at::timestamp AS created_at,
          COALESCE(t.updated_at, t.created_at)::timestamp AS event_at,
          COALESCE(cu.name, ru.name, '—')::text AS author_name,
          COALESCE(ru.name, wu.name, cal.name)::text AS responsible_name,
          COALESCE(ru.id, wu.id, cal.id)::int AS responsible_id,
          ${moneyCol('t.tender_price')} AS amount,
          ${textCol(`concat_ws(' · ', NULLIF(t.tender_region, ''), NULLIF(COALESCE(st.name, ${tCity}, ''), ''))`, true)} AS place,
          'tenders?open=' || t.id::text AS link,
          'Тендер'::text AS type_label,
          ${textCol('t.tender_description', true)} AS description
        FROM tenders t
        LEFT JOIN users cu ON cu.id = COALESCE(t.created_by_user_id, t.created_by)
        LEFT JOIN users ru ON ru.id = t.responsible_pm_id
        LEFT JOIN users wu ON wu.id = t.work_assigned_pm_id
        LEFT JOIN users cal ON cal.id = t.calculator_user_id
        LEFT JOIN sites st ON st.id = t.site_id
        WHERE ${where.join(' AND ')}` });
    }

    // ── 2. pre_tender_requests ──────────────────────────────────────────
    if (want('pre_tender')) {
      const where = [`pt.status <> 'expired'`];
      if (periodInterval) where.push(`pt.created_at >= NOW() - INTERVAL '${periodInterval}'`);
      if (status) where.push(`pt.status = ${p(status)}`);
      if (respId) where.push(`pt.assigned_to = ${p(respId)}`);
      if (mine) where.push(`(pt.assigned_to = ${p(user.id)} OR pt.created_by = ${p(user.id)})`);
      if (unassigned) where.push(`pt.assigned_to IS NULL`);
      const ptTitle = col('pre_tender_requests', 'work_title', 'NULL::text');
      const ptType = col('pre_tender_requests', 'ai_work_type', 'NULL::text');
      const stem = `concat_ws(' ', pt.customer_name, pt.customer_inn, pt.work_description, ${ptTitle}, ${ptType}, pt.work_location,
        pt.contact_person, pt.contact_phone, pt.ai_summary, pt.status,
        cu.name, au.name)`;
      const searchSql = buildSearchSql(stem, activeWords, params);
      if (searchSql) where.push(searchSql);
      parts.push({ kind: 'application', sql: `
        SELECT 'application'::text AS kind,
          pt.id::int AS id,
          COALESCE(NULLIF(${ptTitle}, ''), NULLIF(pt.customer_name, ''), 'Заявка #' || pt.id)::text AS title,
          pt.customer_name::text AS customer_name,
          ${moneyCol('pt.customer_inn::text')}::text AS customer_inn,
          ${STATUS_LABELS.pre_tender}::text AS status_label,
          pt.status::text AS status_key,
          pt.created_at::timestamp AS created_at,
          COALESCE(pt.updated_at, pt.created_at)::timestamp AS event_at,
          COALESCE(cu.name, '—')::text AS author_name,
          au.name::text AS responsible_name,
          au.id::int AS responsible_id,
          ${moneyCol('pt.estimated_sum')} AS amount,
          pt.work_location::text AS place,
          'director-inbox?app=' || pt.id::text AS link,
          'Заявка на просчёт'::text AS type_label,
          LEFT(COALESCE(${ptTitle}, pt.work_description, pt.ai_summary, ''), 300)::text AS description
        FROM pre_tender_requests pt
        LEFT JOIN users cu ON cu.id = pt.created_by
        LEFT JOIN users au ON au.id = pt.assigned_to
        WHERE ${where.join(' AND ')}` });
    }

    // ── 3. inbox_applications ───────────────────────────────────────────
    if (want('inbox')) {
      const iOrig = col('inbox_applications', 'original_sender_name', 'NULL::text');
      const iOrigEmail = col('inbox_applications', 'original_sender_email', 'NULL::text');
      const iCity = col('inbox_applications', 'customer_city', 'NULL::text');
      const iAddr = col('inbox_applications', 'customer_address', 'NULL::text');
      const iContact = col('inbox_applications', 'contact_person', 'NULL::text');
      const iAssigned = col('inbox_applications', 'assigned_pm_id', 'NULL::int');
      const iInn = col('inbox_applications', 'customer_inn', 'NULL::text');
      const iCust = col('inbox_applications', 'customer_name', 'NULL::text');
      const iExtCust = col('inbox_applications', 'extracted_customer_name', 'NULL::text');
      const iExtInn = col('inbox_applications', 'extracted_customer_inn', 'NULL::text');
      const iExtAddr = col('inbox_applications', 'extracted_customer_address', 'NULL::text');
      const where = [`ia.status <> 'archived'`, `ia.status NOT IN ('converted','rejected')`];
      if (periodInterval) where.push(`ia.created_at >= NOW() - INTERVAL '${periodInterval}'`);
      if (status) where.push(`ia.status = ${p(status)}`);
      if (respId) where.push(`${iAssigned} = ${p(respId)}`);
      if (mine) where.push(`(${iAssigned} = ${p(user.id)} OR ia.created_by = ${p(user.id)})`);
      if (unassigned) where.push(`${iAssigned} IS NULL`);
      const stem = `concat_ws(' ', ia.subject, ${iCust}, ${iExtCust}, ${iInn}, ${iExtInn}, ${iCity}, ${iAddr}, ${iExtAddr},
        ia.source_email, ia.source_name, ${iOrig}, ${iOrigEmail}, ia.ai_summary,
        ia.ai_work_type, ${iContact}, ia.status, cu.name, au.name)`;
      const searchSql = buildSearchSql(stem, activeWords, params);
      if (searchSql) where.push(searchSql);
      parts.push({ kind: 'application', sql: `
        SELECT 'application'::text AS kind,
          ia.id::int AS id,
          COALESCE(NULLIF(ia.subject, ''), 'Письмо #' || ia.id)::text AS title,
          COALESCE(NULLIF(${iCust}, ''), NULLIF(${iExtCust}, ''), NULLIF(${iOrig}, ''), NULLIF(ia.source_name, ''), ia.source_email)::text AS customer_name,
          ${moneyCol(`NULLIF(COALESCE(NULLIF(${iInn}, ''), ${iExtInn}), '')`)}::text AS customer_inn,
          ${STATUS_LABELS.inbox}::text AS status_label,
          ia.status::text AS status_key,
          ia.created_at::timestamp AS created_at,
          COALESCE(ia.updated_at, ia.created_at)::timestamp AS event_at,
          COALESCE(cu.name, ia.source_name, '—')::text AS author_name,
          au.name::text AS responsible_name,
          au.id::int AS responsible_id,
          NULL::numeric AS amount,
          COALESCE(${iCity}, ${iAddr}, ${iExtAddr})::text AS place,
          'director-inbox?app=' || ia.id::text AS link,
          'Входящая заявка'::text AS type_label,
          LEFT(COALESCE(ia.ai_summary, ia.body_preview, ''), 300)::text AS description
        FROM inbox_applications ia
        LEFT JOIN users cu ON cu.id = ia.created_by
        LEFT JOIN users au ON au.id = ${iAssigned}
        WHERE ${where.join(' AND ')}` });
    }

    // ── 4. call_history (целевые звонки) ────────────────────────────────
    if (want('call')) {
      const where = ['ch.ai_is_target = true', 'ch.lead_id IS NULL'];
      if (periodInterval) where.push(`ch.created_at >= NOW() - INTERVAL '${periodInterval}'`);
      if (respId) where.push(`ch.user_id = ${p(respId)}`);
      if (mine) where.push(`ch.user_id = ${p(user.id)}`);
      if (unassigned) where.push('1 = 0');
      // Текст резюме звонка в поиске — только тем, кому он доступен в разделе.
      const callTextSearch = canCallText ? 'ch.ai_summary' : `''`;
      const stem = `concat_ws(' ', ${callTextSearch}, ch.from_number, ch.to_number,
        ch.client_inn, COALESCE(c.name, ''), u.name, 'звонок')`;
      const searchSql = buildSearchSql(stem, activeWords, params);
      if (searchSql) where.push(searchSql);
      parts.push({ kind: 'call', sql: `
        SELECT 'call'::text AS kind,
          ch.id::int AS id,
          COALESCE(NULLIF(LEFT(${textCol('ch.ai_summary', canCallText)}, 120), ''), 'Звонок ' || COALESCE(ch.from_number, ch.to_number, ''))::text AS title,
          COALESCE(c.name, ch.from_number)::text AS customer_name,
          ${moneyCol('ch.client_inn::text')}::text AS customer_inn,
          'Целевой звонок'::text AS status_label,
          'target'::text AS status_key,
          ch.created_at::timestamp AS created_at,
          ch.created_at::timestamp AS event_at,
          COALESCE(u.name, '—')::text AS author_name,
          COALESCE(u.name, '—')::text AS responsible_name,
          u.id::int AS responsible_id,
          NULL::numeric AS amount,
          NULL::text AS place,
          'telephony?id=' || ch.id::text AS link,
          'Звонок'::text AS type_label,
          ${textCol('LEFT(ch.ai_summary, 300)', canCallText)} AS description
        FROM call_history ch
        LEFT JOIN customers c ON c.inn = ch.client_inn
        LEFT JOIN users u ON u.id = ch.user_id
        WHERE ${where.join(' AND ')}` });
    }

    // ── 5. tasks ────────────────────────────────────────────────────────
    if (want('task')) {
      const where = ['t.archived_at IS NULL'];
      if (periodInterval) where.push(`t.created_at >= NOW() - INTERVAL '${periodInterval}'`);
      if (status) where.push(`t.status = ${p(status)}`);
      if (respId) where.push(`t.assignee_id = ${p(respId)}`);
      if (mine) where.push(`(t.assignee_id = ${p(user.id)} OR t.creator_id = ${p(user.id)})`);
      if (unassigned) where.push(`t.assignee_id IS NULL`);
      const stem = `concat_ws(' ', t.title, t.description, t.priority, t.status, t.creator_comment, t.assignee_comment,
        cu.name, au.name, 'задача')`;
      const searchSql = buildSearchSql(stem, activeWords, params);
      if (searchSql) where.push(searchSql);
      parts.push({ kind: 'task', sql: `
        SELECT 'task'::text AS kind,
          t.id::int AS id,
          COALESCE(NULLIF(t.title, ''), 'Задача #' || t.id)::text AS title,
          NULL::text AS customer_name,
          NULL::text AS customer_inn,
          ${STATUS_LABELS.task}::text AS status_label,
          t.status::text AS status_key,
          t.created_at::timestamp AS created_at,
          COALESCE(t.updated_at, t.created_at)::timestamp AS event_at,
          COALESCE(cu.name, '—')::text AS author_name,
          au.name::text AS responsible_name,
          au.id::int AS responsible_id,
          NULL::numeric AS amount,
          NULL::text AS place,
          'tasks?id=' || t.id::text AS link,
          'Задача'::text AS type_label,
          LEFT(COALESCE(t.description, ''), 300)::text AS description
        FROM tasks t
        LEFT JOIN users cu ON cu.id = t.creator_id
        LEFT JOIN users au ON au.id = t.assignee_id
        WHERE ${where.join(' AND ')}` });
    }

    // ── 6. works ────────────────────────────────────────────────────────
    if (want('work')) {
      const where = ['w.deleted_at IS NULL'];
      if (periodInterval) where.push(`w.created_at >= NOW() - INTERVAL '${periodInterval}'`);
      if (status) where.push(`w.work_status = ${p(status)}`);
      if (respId) where.push(`w.pm_id = ${p(respId)}`);
      if (mine) where.push(`(w.pm_id = ${p(user.id)} OR w.created_by = ${p(user.id)})`);
      if (unassigned) where.push(`w.pm_id IS NULL`);
      const stem = `concat_ws(' ', w.work_title, w.work_number, w.customer_name, w.customer_inn, w.city, w.address,
        w.object_name, w.object_address, w.contact_person, w.description, w.notes, w.work_status, u.name, st.name)`;
      const searchSql = buildSearchSql(stem, activeWords, params);
      if (searchSql) where.push(searchSql);
      const wVal = col('works', 'contract_value', 'NULL::numeric');
      const wSum = col('works', 'contract_sum', 'NULL::numeric');
      parts.push({ kind: 'work', sql: `
        SELECT 'work'::text AS kind,
          w.id::int AS id,
          COALESCE(NULLIF(w.work_title, ''), w.work_number, 'Работа #' || w.id)::text AS title,
          COALESCE(NULLIF(w.customer_name, ''), w.object_name)::text AS customer_name,
          ${moneyCol('w.customer_inn::text')}::text AS customer_inn,
          ${STATUS_LABELS.work}::text AS status_label,
          COALESCE(w.work_status, '')::text AS status_key,
          w.created_at::timestamp AS created_at,
          COALESCE(w.updated_at, w.created_at)::timestamp AS event_at,
          COALESCE(cu.name, '—')::text AS author_name,
          u.name::text AS responsible_name,
          u.id::int AS responsible_id,
          ${moneyCol(`COALESCE(${wVal}, ${wSum})`)} AS amount,
          COALESCE(w.city, w.object_address, st.name)::text AS place,
          'pm-works?work_id=' || w.id::text AS link,
          'Работа'::text AS type_label,
          LEFT(COALESCE(w.description, w.notes, ''), 300)::text AS description
        FROM works w
        LEFT JOIN users u ON u.id = w.pm_id
        LEFT JOIN users cu ON cu.id = w.created_by
        LEFT JOIN sites st ON st.id = w.site_id
        WHERE ${where.join(' AND ')}` });
    }

    // ── 7. procurement_requests ─────────────────────────────────────────
    if (want('procurement')) {
      const where = ['1 = 1'];
      if (periodInterval) where.push(`pr.created_at >= NOW() - INTERVAL '${periodInterval}'`);
      if (status) where.push(`pr.status = ${p(status)}`);
      if (respId) where.push(`pr.pm_id = ${p(respId)}`);
      if (mine) where.push(`(pr.pm_id = ${p(user.id)} OR pr.author_id = ${p(user.id)})`);
      if (unassigned) where.push(`pr.pm_id IS NULL`);
      const stem = `concat_ws(' ', pr.title, pr.notes, pr.supplier, pr.status, pr.pm_comment, pr.proc_comment,
        u.name, cu.name, w.work_title)`;
      const searchSql = buildSearchSql(stem, activeWords, params);
      if (searchSql) where.push(searchSql);
      parts.push({ kind: 'procurement', sql: `
        SELECT 'procurement'::text AS kind,
          pr.id::int AS id,
          COALESCE(NULLIF(pr.title, ''), 'Закупка #' || pr.id)::text AS title,
          w.work_title::text AS customer_name,
          NULL::text AS customer_inn,
          ${STATUS_LABELS.procurement}::text AS status_label,
          pr.status::text AS status_key,
          pr.created_at::timestamp AS created_at,
          COALESCE(pr.updated_at, pr.created_at)::timestamp AS event_at,
          COALESCE(cu.name, '—')::text AS author_name,
          u.name::text AS responsible_name,
          u.id::int AS responsible_id,
          ${moneyCol('pr.total_sum')} AS amount,
          NULL::text AS place,
          'procurement?id=' || pr.id::text AS link,
          'Закупка'::text AS type_label,
          LEFT(COALESCE(pr.notes, ''), 300)::text AS description
        FROM procurement_requests pr
        LEFT JOIN users u ON u.id = pr.pm_id
        LEFT JOIN users cu ON cu.id = pr.author_id
        LEFT JOIN works w ON w.id = pr.work_id
        WHERE ${where.join(' AND ')}` });
    }

    // ── 8. pass_requests ────────────────────────────────────────────────
    if (want('pass')) {
      const where = ['1 = 1'];
      if (periodInterval) where.push(`p.created_at >= NOW() - INTERVAL '${periodInterval}'`);
      if (status) where.push(`p.status = ${p(status)}`);
      if (respId) where.push(`p.author_id = ${p(respId)}`);
      if (mine) where.push(`p.author_id = ${p(user.id)}`);
      if (unassigned) where.push('1 = 0');
      const stem = `concat_ws(' ', p.object_name, p.object_address, p.notes, p.contact_person, p.contact_phone, p.status,
        au.name, w.work_title, 'пропуск')`;
      const searchSql = buildSearchSql(stem, activeWords, params);
      if (searchSql) where.push(searchSql);
      parts.push({ kind: 'pass', sql: `
        SELECT 'pass'::text AS kind,
          p.id::int AS id,
          COALESCE(NULLIF(p.object_name, ''), 'Пропуск #' || p.id)::text AS title,
          w.work_title::text AS customer_name,
          NULL::text AS customer_inn,
          ${STATUS_LABELS.pass}::text AS status_label,
          p.status::text AS status_key,
          p.created_at::timestamp AS created_at,
          COALESCE(p.updated_at, p.created_at)::timestamp AS event_at,
          COALESCE(au.name, '—')::text AS author_name,
          au.name::text AS responsible_name,
          au.id::int AS responsible_id,
          NULL::numeric AS amount,
          p.object_address::text AS place,
          'pass-requests' AS link,
          'Пропуск'::text AS type_label,
          LEFT(COALESCE(p.notes, ''), 300)::text AS description
        FROM pass_requests p
        LEFT JOIN users au ON au.id = p.author_id
        LEFT JOIN works w ON w.id = p.work_id
        WHERE ${where.join(' AND ')}` });
    }

    // ── 9. staff_requests ───────────────────────────────────────────────
    if (want('staff')) {
      const srPos = col('staff_requests', 'position_name', 'NULL::text');
      const srReq = col('staff_requests', 'requester_id', 'NULL::int');
      const srCreated = col('staff_requests', 'created_by', 'NULL::int');
      const srStatus2 = col('staff_requests', 'status_v2', 'NULL::text');
      const srHr = col('staff_requests', 'hr_user_id', 'NULL::int');
      const where = ['1 = 1'];
      if (periodInterval) where.push(`sr.created_at >= NOW() - INTERVAL '${periodInterval}'`);
      if (status) where.push(`COALESCE(${srStatus2}, sr.status) = ${p(status)}`);
      if (respId) where.push(`(sr.pm_id = ${p(respId)} OR ${srHr} = ${p(respId)})`);
      if (mine) where.push(`(sr.pm_id = ${p(user.id)} OR ${srHr} = ${p(user.id)} OR COALESCE(${srCreated}, ${srReq}) = ${p(user.id)})`);
      if (unassigned) where.push(`sr.pm_id IS NULL AND ${srHr} IS NULL`);
      const stem = `concat_ws(' ', sr.work_description, ${srPos}, sr.work_conditions, sr.comments, sr.pm_comment,
        sr.hr_comment, ${srStatus2}, pm.name, hr.name, w.work_title, 'заявка персонал')`;
      const searchSql = buildSearchSql(stem, activeWords, params);
      if (searchSql) where.push(searchSql);
      parts.push({ kind: 'staff', sql: `
        SELECT 'staff'::text AS kind,
          sr.id::int AS id,
          COALESCE(NULLIF(sr.work_description, ''), NULLIF(${srPos}, ''), 'Заявка на персонал #' || sr.id)::text AS title,
          w.work_title::text AS customer_name,
          NULL::text AS customer_inn,
          ${STATUS_LABELS.staff}::text AS status_label,
          COALESCE(${srStatus2}, sr.status, '')::text AS status_key,
          sr.created_at::timestamp AS created_at,
          COALESCE(sr.updated_at, sr.created_at)::timestamp AS event_at,
          COALESCE(cu.name, '—')::text AS author_name,
          COALESCE(pm.name, hr.name)::text AS responsible_name,
          COALESCE(pm.id, ${srHr})::int AS responsible_id,
          NULL::numeric AS amount,
          NULL::text AS place,
          'hr-requests' AS link,
          'Заявка на персонал'::text AS type_label,
          LEFT(COALESCE(sr.comments, ''), 300)::text AS description
        FROM staff_requests sr
        LEFT JOIN users pm ON pm.id = sr.pm_id
        LEFT JOIN users hr ON hr.id = ${srHr}
        LEFT JOIN users cu ON cu.id = COALESCE(${srCreated}, ${srReq})
        LEFT JOIN works w ON w.id = sr.work_id
        WHERE ${where.join(' AND ')}` });
    }

    // ── 10. hr_requests ─────────────────────────────────────────────────
    if (want('hr')) {
      const where = ['1 = 1'];
      if (periodInterval) where.push(`h.created_at >= NOW() - INTERVAL '${periodInterval}'`);
      if (status) where.push(`h.status = ${p(status)}`);
      if (respId) where.push(`h.user_id = ${p(respId)}`);
      if (mine) where.push(`h.user_id = ${p(user.id)}`);
      if (unassigned) where.push('1 = 0');
      const stem = `concat_ws(' ', h.type, h.comment, COALESCE(h.request_json::text, ''), h.status, u.name, 'HR заявка')`;
      const searchSql = buildSearchSql(stem, activeWords, params);
      if (searchSql) where.push(searchSql);
      parts.push({ kind: 'hr', sql: `
        SELECT 'hr'::text AS kind,
          h.id::int AS id,
          COALESCE(NULLIF(h.type, ''), 'HR-заявка #' || h.id)::text AS title,
          u.name::text AS customer_name,
          NULL::text AS customer_inn,
          ${STATUS_LABELS.hr}::text AS status_label,
          h.status::text AS status_key,
          h.created_at::timestamp AS created_at,
          COALESCE(h.updated_at, h.created_at)::timestamp AS event_at,
          COALESCE(u.name, '—')::text AS author_name,
          du.name::text AS responsible_name,
          du.id::int AS responsible_id,
          NULL::numeric AS amount,
          NULL::text AS place,
          'hr-requests' AS link,
          'HR-заявка'::text AS type_label,
          LEFT(COALESCE(h.comment, ''), 300)::text AS description
        FROM hr_requests h
        LEFT JOIN users u ON u.id = h.user_id
        LEFT JOIN users du ON du.id = h.decided_by_user_id
        WHERE ${where.join(' AND ')}` });
    }

    // ── 11. training_applications ───────────────────────────────────────
    if (want('training')) {
      const where = ['1 = 1'];
      if (periodInterval) where.push(`tr.created_at >= NOW() - INTERVAL '${periodInterval}'`);
      if (status) where.push(`tr.status = ${p(status)}`);
      if (respId) where.push(`tr.user_id = ${p(respId)}`);
      if (mine) where.push(`tr.user_id = ${p(user.id)}`);
      if (unassigned) where.push('1 = 0');
      const stem = `concat_ws(' ', tr.course_name, tr.provider, tr.justification, tr.status, u.name, 'обучение')`;
      const searchSql = buildSearchSql(stem, activeWords, params);
      if (searchSql) where.push(searchSql);
      parts.push({ kind: 'training', sql: `
        SELECT 'training'::text AS kind,
          tr.id::int AS id,
          COALESCE(NULLIF(tr.course_name, ''), 'Обучение #' || tr.id)::text AS title,
          u.name::text AS customer_name,
          NULL::text AS customer_inn,
          ${STATUS_LABELS.training}::text AS status_label,
          tr.status::text AS status_key,
          tr.created_at::timestamp AS created_at,
          COALESCE(tr.updated_at, tr.created_at)::timestamp AS event_at,
          COALESCE(u.name, '—')::text AS author_name,
          NULL::text AS responsible_name,
          NULL::int AS responsible_id,
          ${moneyCol('tr.cost')} AS amount,
          tr.provider::text AS place,
          'training' AS link,
          'Обучение'::text AS type_label,
          LEFT(COALESCE(tr.justification, ''), 300)::text AS description
        FROM training_applications tr
        LEFT JOIN users u ON u.id = tr.user_id
        WHERE ${where.join(' AND ')}` });
    }

    // ── 12. office_vacations (если таблица есть) ────────────────────────
    if (hasVac && want('vacation')) {
      const sName = col('staff', 'fio', 'NULL::text');
      const sNameAlt = col('staff', 'name', 'NULL::text');
      const vNameExpr = `COALESCE(${sName.startsWith('NULL') ? 'NULL::text' : 's.' + sName}, ${sNameAlt.startsWith('NULL') ? 'NULL::text' : 's.' + sNameAlt}, u.name, '—')`;
      const where = ['1 = 1'];
      if (periodInterval) where.push(`v.created_at >= NOW() - INTERVAL '${periodInterval}'`);
      if (status) where.push(`v.status = ${p(status)}`);
      if (respId) where.push(`v.user_id = ${p(respId)}`);
      if (mine) where.push(`v.user_id = ${p(user.id)}`);
      if (unassigned) where.push('1 = 0');
      const stem = `concat_ws(' ', v.reason, v.status, v.kind, u.name, ${vNameExpr}, 'отпуск')`;
      const searchSql = buildSearchSql(stem, activeWords, params);
      if (searchSql) where.push(searchSql);
      parts.push({ kind: 'vacation', sql: `
        SELECT 'vacation'::text AS kind,
          v.id::int AS id,
          ('Отпуск: ' || ${vNameExpr})::text AS title,
          ${vNameExpr}::text AS customer_name,
          NULL::text AS customer_inn,
          ${STATUS_LABELS.vacation}::text AS status_label,
          v.status::text AS status_key,
          v.created_at::timestamp AS created_at,
          COALESCE(v.updated_at, v.created_at)::timestamp AS event_at,
          COALESCE(u.name, '—')::text AS author_name,
          du.name::text AS responsible_name,
          du.id::int AS responsible_id,
          NULL::numeric AS amount,
          NULL::text AS place,
          'office-schedule' AS link,
          'Отпуск'::text AS type_label,
          (COALESCE(v.date_from::text, '') || ' — ' || COALESCE(v.date_to::text, ''))::text AS description
        FROM office_vacations v
        LEFT JOIN users u ON u.id = v.user_id
        LEFT JOIN staff s ON s.id = v.employee_id
        LEFT JOIN users du ON du.id = v.decided_by
        WHERE ${where.join(' AND ')}` });
    }

    const kindCounts = {};
    for (const k of KINDS) kindCounts[k] = 0;
    if (!parts.length) {
      return { items: [], total: 0, counts: kindCounts, all_count: 0, limit, offset, short_query: shortQuery };
    }

    const inner = parts.map((x) => x.sql).join('\nUNION ALL\n');

    let rows = [];
    let total = 0;
    try {
      const countRes = await db.query(
        `SELECT kind, COUNT(*)::int AS cnt FROM (${inner}) AS feed GROUP BY kind`,
        params.slice()
      );
      for (const r of countRes.rows) {
        kindCounts[r.kind] = (kindCounts[r.kind] || 0) + parseInt(r.cnt, 10);
        total += parseInt(r.cnt, 10);
      }

      const dataParams = params.slice();
      dataParams.push(limit, offset);
      const dataRes = await db.query(
        `SELECT * FROM (${inner}) AS feed
         ORDER BY event_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
         LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
        dataParams
      );
      rows = dataRes.rows;
    } catch (e) {
      request.log.error({ err: e }, '[unified-feed] query failed');
      return reply.code(500).send({ error: 'feed_query_failed', message: e.message });
    }

    const allCount = type === 'all'
      ? Object.values(kindCounts).reduce((a, b) => a + b, 0)
      : (kindCounts[type] || 0);

    return {
      items: rows,
      total: type === 'all' ? allCount : total,
      counts: kindCounts,
      all_count: allCount,
      limit,
      offset,
      short_query: shortQuery,
    };
  });
}

module.exports = routes;
