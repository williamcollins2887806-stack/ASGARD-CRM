'use strict';

/**
 * Контакты Асгарда — единый справочник для вкладки «Контакты» в доке Хугинн.
 * Префикс: /api/contacts (регистрация в src/index.js).
 *
 * ТРИ РАЗДЕЛА, ТРИ ИСТОЧНИКА (существующие таблицы, новых сущностей не вводим):
 *   office     → staff ⨝ users      (name, position, department, phone, email)
 *   crew       → employees          (fio, position, role_tag, phone, email, city)
 *   contractor → customers.contacts[] (JSONB) + suppliers ⨝ supplier_contacts
 *
 * Дополнительные номера («добавить ещё один номер») живут в contact_phones (V504):
 *   kind='office'     ref_id = users.id
 *   kind='crew'       ref_id = employees.id
 *   kind='contractor' ref_id = customers.inn | suppliers.id, source = customers|suppliers
 * Первичный номер по-прежнему в phone-колонке исходной таблицы — здесь только добавленные.
 *
 * ПРАВА (решение заказчика 17.11.2026):
 *   добавление и правка — все авторизованные;
 *   удаление            — только OFFICE_MANAGER / ADMIN / DIRECTOR_*;
 *   офисную карточку (должность, отдел) правит админ и директора — вкладка её только читает.
 */

const { logError } = require('../lib/log-error');
const { toDigitsRu } = require('../lib/phone');

const DIRECTOR_ROLES = ['DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
const DELETE_ROLES = ['OFFICE_MANAGER', 'ADMIN', ...DIRECTOR_ROLES];

const KINDS = new Set(['office', 'crew', 'contractor']);
const CONTRACTOR_SOURCES = new Set(['customers', 'suppliers']);

/** Максимальная длина списка за раз: справочник не должен выгружаться целиком. */
const MAX_LIMIT = 500;

module.exports = async function contactsRoutes(fastify) {
  const db = fastify.db || fastify.pg;

  function bad(reply, msg, code = 400) { return reply.code(code).send({ error: msg }); }

  /**
   * Телефоны из contact_phones для набора карточек одного вида.
   * Возвращает Map<'ref_id|source', Array<{id, phone, label, is_primary}>>.
   * @param {'office'|'crew'|'contractor'} kind
   * @param {string[]} refIds
   */
  async function loadExtraPhones(kind, refIds) {
    const map = new Map();
    if (!refIds.length) return map;
    const { rows } = await db.query(
      `SELECT id, ref_id, COALESCE(source, '') AS source, phone, label, is_primary
         FROM contact_phones
        WHERE kind = $1 AND ref_id = ANY($2::text[])
        ORDER BY is_primary DESC, id`,
      [kind, refIds.map(String)]
    );
    for (const r of rows) {
      const key = `${r.ref_id}|${r.source}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push({
        id: r.id,
        phone: r.phone,
        label: r.label || null,
        is_primary: r.is_primary === true
      });
    }
    return map;
  }

  /**
   * Телефон в показ: первичные из исходной таблицы + добавленные, без дублей.
   * Сравнение по последним 10 цифрам — как в остальном проекте.
   * @param {string|string[]|null} primary один номер или массив (phone + phone2)
   * @param {Array|null} extra строки из contact_phones
   */
  function buildPhones(primary, extra) {
    const seen = new Set();
    const out = [];
    const push = (phone, label, id, src) => {
      const raw = String(phone || '').trim();
      if (!raw) return;
      const key = toDigitsRu(raw).slice(-10) || raw;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ id: id || null, phone: raw, label: label || null, source: src });
    };
    const primaries = Array.isArray(primary) ? primary : [primary];
    for (const p of primaries) push(p, null, null, 'card');
    for (const p of extra || []) push(p.phone, p.label, p.id, 'extra');
    return out;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // СПИСОК  GET /api/contacts?kind=office|crew|contractor&q=&limit=
  // ═══════════════════════════════════════════════════════════════════════
  fastify.get('/', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const kind = String(request.query.kind || 'office').trim();
    if (!KINDS.has(kind)) return bad(reply, 'kind: ожидается office, crew или contractor');

    const q = String(request.query.q || '').trim().toLowerCase();
    const limit = Math.min(parseInt(request.query.limit, 10) || MAX_LIMIT, MAX_LIMIT);

    try {
      if (kind === 'office') return await listOffice(q, limit);
      if (kind === 'crew') return await listCrew(q, limit);
      return await listContractors(q, limit);
    } catch (e) {
      logError(fastify, 'contacts list error', e, request);
      return bad(reply, 'Не удалось загрузить контакты', 500);
    }
  });

  /**
   * Офис: staff ⨝ users.
   * Активные пользователи без строки staff тоже попадают в справочник — это
   * те, кто ещё не заведён в графике офиса, но писать ему уже можно.
   */
  /**
   * Офис: РОВНО те, кто есть в графике офиса (страница /office-schedule).
   * Правило взято из src/routes/office-attendance.js (тот же SQL) — иначе
   * справочник показывал 93 человека вместо 26: сюда попадали полевые
   * рабочие (FIELD_WORKER), у которых есть аккаунт, и служебные записи.
   *
   * Заказчик 19.11.2026: «офисных у нас не более 30, те кто в графике офиса».
   * Единственный источник правды — staff ⨝ users с фильтром графика.
   */
  async function listOffice(q, limit) {
    const params = [limit];
    let qFilter = '';
    if (q) {
      params.push('%' + q + '%');
      qFilter = ` AND (
        COALESCE(NULLIF(BTRIM(u.name), ''), s.name) ILIKE $2
        OR COALESCE(s.position, '') ILIKE $2
        OR COALESCE(s.department, '') ILIKE $2
        OR COALESCE(u.phone, '') ILIKE $2
        OR COALESCE(u.email, '') ILIKE $2
      )`;
    }

    const { rows } = await db.query(
      `SELECT s.id AS staff_id,
              u.id  AS user_id,
              COALESCE(NULLIF(BTRIM(u.name), ''), s.name) AS name,
              COALESCE(NULLIF(BTRIM(s.position), ''), NULLIF(BTRIM(u.role), '')) AS position,
              NULLIF(BTRIM(s.department), '') AS department,
              COALESCE(NULLIF(BTRIM(u.phone), ''), NULLIF(BTRIM(s.phone), '')) AS phone,
              COALESCE(NULLIF(BTRIM(u.email), ''), NULLIF(BTRIM(s.email), '')) AS email,
              u.avatar_url,
              u.last_seen_at,
              (u.last_seen_at IS NOT NULL AND u.last_seen_at > NOW() - INTERVAL '2 minutes') AS online
         FROM staff s
         LEFT JOIN users u ON u.id = s.user_id
        WHERE COALESCE(s.is_active, true) = true
          AND LOWER(COALESCE(NULLIF(BTRIM(u.name), ''), s.name, '')) NOT LIKE 'тест%'
          AND LOWER(COALESCE(NULLIF(BTRIM(u.name), ''), s.name, '')) NOT LIKE 'test%'
          AND LOWER(COALESCE(u.login, '')) NOT LIKE 'test_%'
          AND (
                u.id IS NULL
                OR (
                  COALESCE(u.is_active, true) = true
                  AND (
                    COALESCE(u.role, '') NOT IN ('BOT', 'ADMIN', 'FIELD_WORKER')
                    -- IT/офис вручную: role_tag=office (Манаков / бывший «Айти Константин»)
                    OR lower(COALESCE(s.role_tag, '')) = 'office'
                  )
                )
              )
          AND NOT (s.user_id IS NOT NULL AND u.id IS NULL)
          ${qFilter}
        ORDER BY COALESCE(NULLIF(BTRIM(u.name), ''), s.name)
        LIMIT $1`,
      params
    );

    // Доп. номера привязаны к users.id: у строки staff без аккаунта их быть не может.
    const userRefIds = rows.map((r) => r.user_id).filter(Boolean).map(String);
    const extra = await loadExtraPhones('office', userRefIds);

    const items = rows.map((r) => {
        const hasAccount = !!r.user_id;
        const refId = hasAccount ? String(r.user_id) : 'staff:' + r.staff_id;
        return {
          id: 'office:' + refId,
          kind: 'office',
          ref_id: refId,
          user_id: r.user_id || null,
          staff_id: r.staff_id || null,
          name: r.name || 'Без имени',
          position: r.position || '',
          organization: r.department || 'Офис',
          email: r.email || '',
          avatar_url: r.avatar_url || null,
          online: r.online === true,
          last_seen_at: r.last_seen_at || null,
          phones: buildPhones(r.phone, hasAccount ? extra.get(String(r.user_id) + '|') : null),
          fields: [],
          // Строка staff без users.id — только просмотр: править phone некуда.
          can_edit: hasAccount,
          can_delete: false
        };
      });

    return { kind: 'office', count: items.length, items };
  }

  /** Рабочие: employees. Колонка city есть не на всех базах — проверяем живьём. */
  async function listCrew(q, limit) {
    const { rows: colRows } = await db.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'employees' AND column_name = 'city'`
    );
    const hasCity = colRows.length > 0;
    const citySel = hasCity ? 'e.city' : 'NULL::varchar AS city';
    const cityFilter = hasCity
      ? ` AND (e.city ILIKE $2 OR e.position ILIKE $2 OR e.role_tag ILIKE $2)`
      : ` AND (e.position ILIKE $2 OR e.role_tag ILIKE $2)`;

    // Поиск делаем в SQL, а не после LIMIT: иначе строка вне первых limit
    // не находится (проверяли — «поиск по фамилии» возвращал 0).
    const params = [limit];
    let nameFilter = '';
    if (q) {
      params.push('%' + q + '%');
      nameFilter = ` AND (
        COALESCE(e.fio, e.full_name, '') ILIKE $2
        OR COALESCE(e.phone, '') ILIKE $2
        OR COALESCE(e.email, '') ILIKE $2
        ${cityFilter}
      )`;
    }

    const { rows } = await db.query(
      `SELECT e.id, e.fio, e.full_name, e.position, e.role_tag, e.phone, e.email,
              ${citySel}, e.readiness_status, e.rating_avg
         FROM employees e
        WHERE COALESCE(e.is_active, true) = true
          AND COALESCE(e.is_se_payee, false) = false
          AND TRIM(COALESCE(e.fio, e.full_name, '')) <> ''
          AND LOWER(COALESCE(e.fio, e.full_name, '')) NOT LIKE '%тест%'
          AND LOWER(COALESCE(e.fio, e.full_name, '')) NOT LIKE '%test%'
          ${nameFilter}
        ORDER BY COALESCE(NULLIF(BTRIM(e.fio), ''), e.full_name)
        LIMIT $1`,
      params
    );

    const extra = await loadExtraPhones('crew', rows.map((r) => String(r.id)));

    const items = rows.map((r) => ({
      id: 'crew:' + r.id,
      kind: 'crew',
      ref_id: String(r.id),
      name: r.fio || r.full_name || 'Без имени',
      position: r.position || r.role_tag || '',
      organization: r.city || '',
      email: r.email || '',
      avatar_url: null,
      online: false,
      last_seen_at: null,
      phones: buildPhones(r.phone, extra.get(r.id + '|')),
      fields: [
        r.role_tag ? ['Специальность', r.role_tag] : null,
        r.city ? ['Город', r.city] : null,
        r.readiness_status ? ['Готовность', r.readiness_status] : null,
        r.rating_avg ? ['Рейтинг', String(r.rating_avg)] : null
      ].filter(Boolean),
      can_edit: true,
      can_delete: false
    }));

    return { kind: 'crew', count: items.length, items };
  }

  /** Колонка с массивом контактов у customers: contacts | contacts_json | null. */
  async function customersContactsCol() {
    const { rows } = await db.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'customers' AND column_name IN ('contacts', 'contacts_json')`
    );
    const cols = new Set(rows.map((r) => r.column_name));
    return cols.has('contacts') ? 'contacts' : (cols.has('contacts_json') ? 'contacts_json' : null);
  }

  /**
   * Контрагенты: customers.contacts[] + supplier_contacts.
   */
  async function listContractors(q, limit) {
    const items = [];

    // ── Покупатели / заказчики: контакты массивом JSONB в customers ──
    // Устойчивость к дрейфу схемы: на части баз колонка называется contacts_json
    // (так делает vanilla customers.js) или отсутствует вовсе. Определяем живьём,
    // иначе один select роняет весь раздел в 500.
    const contactsCol = await customersContactsCol();

    const contactsExpr = contactsCol
      ? contactsCol === 'contacts'
        ? `CASE WHEN jsonb_typeof(c.contacts) = 'array' THEN c.contacts ELSE '[]'::jsonb END`
        : `CASE
             WHEN c.contacts_json IS NULL OR BTRIM(c.contacts_json::text) = '' THEN '[]'::jsonb
             WHEN jsonb_typeof(c.contacts_json::jsonb) = 'array' THEN c.contacts_json::jsonb
             ELSE '[]'::jsonb
           END`
      : `'[]'::jsonb`;

    const contactsFilter = contactsCol
      ? `AND (jsonb_array_length(${contactsExpr}) > 0 OR COALESCE(NULLIF(BTRIM(c.contact_person), ''), NULL) IS NOT NULL)`
      : `AND COALESCE(NULLIF(BTRIM(c.contact_person), ''), NULL) IS NOT NULL`;

    const { rows: custRows } = await db.query(
      `SELECT c.inn, c.name, ${contactsExpr} AS contacts, c.contact_person, c.phone, c.email
         FROM customers c
        WHERE TRUE
          ${contactsFilter}
        ORDER BY c.name
        LIMIT $1`,
      [limit]
    );

    const custInns = custRows.map((r) => String(r.inn));
    const custExtra = await loadExtraPhones('contractor', custInns);

    for (const r of custRows) {
      const list = Array.isArray(r.contacts) ? r.contacts : [];
      const contacts = list.length
        ? list
        : (r.contact_person
          ? [{ name: r.contact_person, phone: r.phone, email: r.email, is_primary: true }]
          : []);

      contacts.forEach((c, idx) => {
        const name = String(c?.name || '').trim();
        if (!name && !c?.phone && !c?.email) return;
        const refId = String(r.inn);
        // Доп. номера привязываем к контакту внутри карточки: inn + индекс.
        const extraKey = refId + '|customers';
        const extras = idx === 0 ? custExtra.get(extraKey) : null;
        items.push({
          id: `contractor:customers:${r.inn}:${idx}`,
          kind: 'contractor',
          ref_id: refId,
          source: 'customers',
          contact_index: idx,
          name: name || r.name || 'Без имени',
          position: String(c?.position || c?.role || '').trim(),
          organization: r.name || '',
          inn: r.inn || '',
          email: String(c?.email || '').trim(),
          avatar_url: null,
          online: false,
          last_seen_at: null,
          phones: buildPhones([c?.phone, c?.phone2].filter(Boolean), extras),
          fields: [
            r.inn ? ['ИНН', r.inn] : null,
            c?.is_primary ? ['Контакт', 'Основной'] : null
          ].filter(Boolean),
          can_edit: true,
          can_delete: false
        });
      });
    }

    // ── Поставщики: supplier_contacts ──
    const { rows: supRows } = await db.query(
      `SELECT sc.id AS contact_id, sc.supplier_id, sc.full_name, sc.role, sc.phone, sc.email,
              sc.is_primary, s.name AS supplier_name, s.inn AS supplier_inn
         FROM supplier_contacts sc
         JOIN suppliers s ON s.id = sc.supplier_id
        WHERE s.deleted_at IS NULL AND COALESCE(s.is_active, true) = true
        ORDER BY s.name, sc.is_primary DESC, sc.full_name
        LIMIT $1`,
      [limit]
    );

    const supIds = [...new Set(supRows.map((r) => String(r.supplier_id)))];
    const supExtra = await loadExtraPhones('contractor', supIds);

    for (const r of supRows) {
      const refId = String(r.supplier_id);
      items.push({
        id: 'contractor:suppliers:' + r.contact_id,
        kind: 'contractor',
        ref_id: refId,
        source: 'suppliers',
        contact_id: r.contact_id,
        name: r.full_name || 'Без имени',
        position: r.role || '',
        organization: r.supplier_name || '',
        inn: r.supplier_inn || '',
        email: r.email || '',
        avatar_url: null,
        online: false,
        last_seen_at: null,
        phones: buildPhones(r.phone, supExtra.get(refId + '|suppliers')),
        fields: [
          r.supplier_inn ? ['ИНН', r.supplier_inn] : null,
          r.is_primary ? ['Контакт', 'Основной'] : null
        ].filter(Boolean),
        can_edit: true,
        can_delete: false
      });
    }

    const filtered = q
      ? items.filter((it) =>
        [it.name, it.position, it.organization, it.inn, it.email, ...(it.phones || []).map((p) => p.phone)]
          .join(' ').toLowerCase().includes(q))
      : items;

    filtered.sort((a, b) => String(a.name).localeCompare(String(b.name), 'ru'));
    const limited = filtered.slice(0, limit);
    return { kind: 'contractor', count: limited.length, items: limited };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // ДОБАВИТЬ НОМЕР  POST /api/contacts/:kind/:refId/phones
  // ═══════════════════════════════════════════════════════════════════════
  fastify.post('/:kind/:refId/phones', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const kind = String(request.params.kind || '');
    const refId = String(request.params.refId || '').trim();
    if (!KINDS.has(kind)) return bad(reply, 'Неизвестный раздел');
    if (!refId) return bad(reply, 'Не указан контакт');

    const body = request.body || {};
    const rawPhone = String(body.phone || '').trim();
    if (!rawPhone) return bad(reply, 'Укажите номер');
    if (!toDigitsRu(rawPhone) && rawPhone.replace(/\D/g, '').length < 5) {
      return bad(reply, 'Номер слишком короткий');
    }

    const source = kind === 'contractor'
      ? String(body.source || '').trim()
      : null;
    if (kind === 'contractor' && !CONTRACTOR_SOURCES.has(source)) {
      return bad(reply, 'source: ожидается customers или suppliers');
    }

    // Нормализуем к канону проекта, но не портим городские/нестандартные номера.
    const canonical = toDigitsRu(rawPhone) || rawPhone;
    const label = body.label ? String(body.label).slice(0, 64) : null;

    try {
      const { rows } = await db.query(
        `INSERT INTO contact_phones (kind, ref_id, source, phone, label, is_primary, created_by)
         VALUES ($1, $2, $3, $4, $5, false, $6)
         RETURNING id, phone, label, is_primary`,
        [kind, refId, source, canonical, label, request.user.id]
      );
      return { ok: true, phone: rows[0] };
    } catch (e) {
      // 23505 = unique_violation: такой номер уже есть у этой карточки.
      if (e && e.code === '23505') {
        return reply.code(409).send({ error: 'Такой номер уже добавлен' });
      }
      logError(fastify, 'contact phone add error', e, request);
      return bad(reply, 'Не удалось добавить номер', 500);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // УДАЛИТЬ НОМЕР  DELETE /api/contacts/phones/:id
  // Только офис-менеджер, админ и директора — решение заказчика.
  // ═══════════════════════════════════════════════════════════════════════
  fastify.delete('/phones/:id', { preHandler: [fastify.requireRoles(DELETE_ROLES)] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    if (isNaN(id)) return bad(reply, 'Неверный ID');
    const { rows } = await db.query('DELETE FROM contact_phones WHERE id = $1 RETURNING id', [id]);
    if (!rows.length) return bad(reply, 'Номер не найден', 404);
    return { ok: true, id };
  });

  // ═══════════════════════════════════════════════════════════════════════
  // НОВЫЙ РАБОЧИЙ  POST /api/contacts/crew
  // Только контактные поля: паспорт, ставки и is_se_payee не принимаем.
  // ═══════════════════════════════════════════════════════════════════════
  fastify.post('/crew', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const b = request.body || {};
    const fio = String(b.name || b.fio || '').trim();
    if (fio.length < 2) return bad(reply, 'Укажите ФИО');

    const position = String(b.position || '').trim() || null;
    const city = String(b.city || '').trim() || null;
    const email = String(b.email || '').trim() || null;
    const phoneRaw = String(b.phone || '').trim();
    const phone = phoneRaw ? (toDigitsRu(phoneRaw) || phoneRaw) : null;

    // Дедуп по цифрам телефона: второй раз то же лицо не заводим.
    if (phone) {
      const digits = phone.replace(/\D/g, '').slice(-10);
      if (digits.length === 10) {
        const { rows: dup } = await db.query(
          `SELECT id, fio, full_name, phone FROM employees
            WHERE COALESCE(is_active, true) = true
              AND RIGHT(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $1
            LIMIT 1`,
          [digits]
        );
        if (dup.length) {
          return reply.code(409).send({
            error: 'Рабочий с таким телефоном уже есть',
            existing: { ref_id: String(dup[0].id), name: dup[0].fio || dup[0].full_name || '' }
          });
        }
      }
    }

    try {
      const { rows } = await db.query(
        `INSERT INTO employees (fio, position, city, phone, email, is_active)
         VALUES ($1, $2, $3, $4, $5, true)
         RETURNING id, fio, position, city, phone, email`,
        [fio, position, city, phone, email]
      );
      const row = rows[0];
      return {
        ok: true,
        item: {
          id: 'crew:' + row.id,
          kind: 'crew',
          ref_id: String(row.id),
          name: row.fio,
          position: row.position || '',
          organization: row.city || '',
          email: row.email || '',
          phones: buildPhones(row.phone, null),
          fields: [],
          can_edit: true,
          can_delete: false
        }
      };
    } catch (e) {
      logError(fastify, 'contacts crew create error', e, request);
      return bad(reply, 'Не удалось добавить рабочего', 500);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // НОВЫЙ КОНТАКТ КОНТРАГЕНТА  POST /api/contacts/contractor
  // target: 'customers' (append в JSONB по ИНН) | 'suppliers' (supplier_contacts)
  // ═══════════════════════════════════════════════════════════════════════
  fastify.post('/contractor', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const b = request.body || {};
    const target = String(b.target || 'customers').trim();
    if (!CONTRACTOR_SOURCES.has(target)) return bad(reply, 'target: ожидается customers или suppliers');

    const name = String(b.name || '').trim();
    if (name.length < 2) return bad(reply, 'Укажите ФИО контакта');
    const position = String(b.position || '').trim() || null;
    const email = String(b.email || '').trim() || null;
    const phoneRaw = String(b.phone || '').trim();
    const phone = phoneRaw ? (toDigitsRu(phoneRaw) || phoneRaw) : null;

    if (target === 'customers') {
      const inn = String(b.inn || '').replace(/\D/g, '');
      if (!inn) return bad(reply, 'Укажите ИНН организации');
      const contactsCol = await customersContactsCol();
      if (!contactsCol) return bad(reply, 'На этой БД нет поля контактов у контрагента', 400);

      const { rows: found } = await db.query(
        `SELECT inn, name, ${contactsCol} AS contacts FROM customers WHERE inn = $1`, [inn]
      );
      if (!found.length) return bad(reply, 'Контрагент с таким ИНН не найден', 404);

      const existing = Array.isArray(found[0].contacts) ? found[0].contacts : [];
      const contact = {
        name,
        position: position || '',
        phone: phone || '',
        phone2: '',
        email: email || '',
        is_primary: existing.length === 0
      };
      const { rows } = await db.query(
        `UPDATE customers
            SET ${contactsCol} = COALESCE(${contactsCol}, '[]'::jsonb) || $2::jsonb,
                updated_at = NOW()
          WHERE inn = $1
          RETURNING inn, name, ${contactsCol} AS contacts`,
        [inn, JSON.stringify([contact])]
      );
      const idx = (Array.isArray(rows[0].contacts) ? rows[0].contacts.length : 1) - 1;
      return {
        ok: true,
        item: {
          id: `contractor:customers:${inn}:${idx}`,
          kind: 'contractor',
          ref_id: inn,
          source: 'customers',
          contact_index: idx,
          name,
          position: position || '',
          organization: rows[0].name || '',
          inn,
          email: email || '',
          phones: buildPhones(phone, null),
          fields: [['ИНН', inn]],
          can_edit: true,
          can_delete: false
        }
      };
    }

    // suppliers: новый контакт существующего поставщика
    const supplierId = parseInt(b.supplier_id, 10);
    if (isNaN(supplierId)) return bad(reply, 'Укажите supplier_id');
    const { rows: sup } = await db.query(
      'SELECT id, name, inn FROM suppliers WHERE id = $1 AND deleted_at IS NULL', [supplierId]
    );
    if (!sup.length) return bad(reply, 'Поставщик не найден', 404);

    try {
      const { rows } = await db.query(
        `INSERT INTO supplier_contacts (supplier_id, full_name, role, phone, email, is_primary)
         VALUES ($1, $2, $3, $4, $5, false)
         RETURNING id, full_name, role, phone, email`,
        [supplierId, name, position, phone, email]
      );
      const row = rows[0];
      return {
        ok: true,
        item: {
          id: 'contractor:suppliers:' + row.id,
          kind: 'contractor',
          ref_id: String(supplierId),
          source: 'suppliers',
          contact_id: row.id,
          name: row.full_name,
          position: row.role || '',
          organization: sup[0].name || '',
          inn: sup[0].inn || '',
          email: row.email || '',
          phones: buildPhones(row.phone, null),
          fields: sup[0].inn ? [['ИНН', sup[0].inn]] : [],
          can_edit: true,
          can_delete: false
        }
      };
    } catch (e) {
      logError(fastify, 'contacts contractor create error', e, request);
      return bad(reply, 'Не удалось добавить контакт', 500);
    }
  });
};
