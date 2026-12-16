'use strict';

/**
 * МЛСП · пропуска и транспорт
 * Prefix: /api/mlsp-passes
 */

const { evaluateApplication, registrySignal, ymd, addDays, fmtRu } = require('../services/mlsp-passes-rules');
const {
  buildApplicationExcel,
  buildPreviewDocument,
  filenameFor,
  formatPassSubjectLine,
  resolvePassSubjectText
} = require('../services/mlsp-passes-excel');
const {
  buildApplicationsDocx,
  filenameForApplications
} = require('../services/mlsp-passes-docx');
const dadata = require('../services/dadata');

const VIEW_ROLES = [
  'ADMIN', 'HR', 'HR_MANAGER', 'OFFICE_MANAGER', 'PM', 'HEAD_PM',
  'TO', 'HEAD_TO', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'
];
const WRITE_ROLES = VIEW_ROLES;

/** Канон ЕГРЮЛ (проверено): ГНШ 7725610285, Снабжение 5501072608, Аврора 5190087937 */
const GNSH_NAME = 'ООО «Газпром нефть шельф»';
const GNSH_INN = '7725610285';
const SUPPLY_NAME = 'ООО «Газпромнефть-Снабжение»';
const SUPPLY_INN = '5501072608';
const AURORA_NAME = 'АО «Аврора Логистика»';
const AURORA_INN = '5190087937';

function parseIds(body) {
  const raw = body?.employee_ids || body?.people_ids || [];
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0);
}

/** Тип заявки → код допуска в Дружине (permit_types.code) */
function permitCodeForApp(appType) {
  if (appType === 'pass_mlsp') return 'MLSP_PASS';
  if (appType === 'pass_fsb') return 'FSB';
  return null; // 35СРЗ / ММРП — отдельные бланки, в каталоге Дружины отдельных кодов нет
}

const APP_STATUS_LABEL = {
  draft: 'Черновик',
  exported: 'Скачан бланк',
  sent: 'Отправлено',
  received: 'Пропуск получен',
  cancelled: 'Отменена'
};

const APP_TYPE_LABEL = {
  flight: 'Перелёт',
  ship: 'Корабль',
  pass_35srz: 'Пропуск 35 СРЗ',
  pass_mmrp: 'Пропуск ММРП',
  pass_mlsp: 'Пропуск МЛСП',
  pass_fsb: 'Пропуск ФСБ'
};

function isAppCreator(row, viewer) {
  const uid = Number(viewer?.id);
  return Number.isFinite(uid) && uid > 0 && Number(row?.created_by) === uid;
}

function enrichApp(row, viewer) {
  if (!row) return row;
  const people = Array.isArray(row.people) ? row.people : [];
  const cancelled = row.status === 'cancelled';
  const isCreator = isAppCreator(row, viewer);
  const isAdmin = String(viewer?.role || '') === 'ADMIN';
  return {
    ...row,
    status_label: APP_STATUS_LABEL[row.status] || row.status,
    app_type_label: APP_TYPE_LABEL[row.app_type] || row.app_type,
    people_count: people.length,
    next_hint: ({
      draft: 'Скачайте бланк — один Excel = один лист под печать',
      exported: 'Отметьте «Отправлено», когда письмо ушло заказчику',
      sent: 'Когда пропуск выдали — «Пропуск получен» (запись в Дружину)',
      received: 'Допуск в карточке сотрудника Дружины',
      cancelled: 'Заявка отменена'
    })[row.status] || '',
    can_mark_sent: ['draft', 'exported'].includes(row.status),
    can_mark_received: ['exported', 'sent'].includes(row.status),
    can_edit: !cancelled,
    can_delete: !cancelled && (isCreator || isAdmin),
    is_mine: isCreator,
    writes_druzhina: !!permitCodeForApp(row.app_type)
  };
}

function peopleSnapshot(people, body, meta) {
  return people.map((p) => ({
    id: p.id,
    fio: p.fio,
    phone: p.phone,
    position: p.position,
    birth_date: ymd(p.birth_date),
    birth_place: p.birth_place,
    passport_series: p.passport_series,
    passport_number: p.passport_number,
    passport_date: ymd(p.passport_date),
    passport_issued: p.passport_issued,
    registration_address: p.registration_address,
    department: p.department,
    order_number: p.order_number,
    order_date: ymd(p.order_date),
    labor_term: p.labor_term,
    org: p.org,
    mvz: body.mvz || meta?.mvz || null,
    curator: body.curator || meta?.curator || null,
    contract_number: body.contract_number || meta?.contract_number,
    fsb_doc: p.fsb_doc,
    permits_text: p.permits_text,
    mode: p.mode,
    vehicle: p.vehicle,
    leg_direction: p.leg_direction
  }));
}

async function issuePermitsFromApplication(db, app, opts = {}) {
  const code = permitCodeForApp(app.app_type);
  if (!code) {
    return { issued: [], skipped: 'no_permit_type', code: null };
  }
  const { rows: types } = await db.query(
    `SELECT id, code, name, category FROM permit_types WHERE code = $1 AND COALESCE(is_active, true) = true LIMIT 1`,
    [code]
  );
  if (!types[0]) return { issued: [], skipped: 'permit_type_missing', code };

  const people = Array.isArray(app.people) ? app.people : [];
  const issueDate = ymd(opts.issue_date) || ymd(new Date());
  const expiryDate = ymd(opts.expiry_date) || ymd(app.date_to) || null;
  const docNumber = opts.doc_number || app.outgoing_number || null;
  const note = opts.notes || `МЛСП · заявка #${app.id} · ${APP_STATUS_LABEL.received}`;
  const issued = [];
  const errors = [];

  for (const p of people) {
    const empId = Number(p.id || p.employee_id);
    if (!Number.isFinite(empId) || empId <= 0) {
      errors.push({ fio: p.fio, error: 'нет employee_id' });
      continue;
    }
    try {
      const { rows: existing } = await db.query(
        `SELECT id FROM employee_permits
          WHERE employee_id = $1 AND type_id = $2 AND COALESCE(is_active, true) = true
          ORDER BY id DESC LIMIT 1`,
        [empId, types[0].id]
      );
      if (existing[0]) {
        const { rows: upd } = await db.query(
          `UPDATE employee_permits
              SET doc_number = COALESCE($1, doc_number),
                  permit_number = COALESCE($1, permit_number),
                  issue_date = COALESCE($2::date, issue_date),
                  expiry_date = COALESCE($3::date, expiry_date),
                  notes = COALESCE($4, notes),
                  status = 'active',
                  is_active = true,
                  updated_at = NOW()
            WHERE id = $5
            RETURNING id, employee_id`,
          [docNumber, issueDate, expiryDate, note, existing[0].id]
        );
        issued.push({ employee_id: empId, fio: p.fio, permit_id: upd[0].id, action: 'updated' });
      } else {
        const { rows: ins } = await db.query(
          `INSERT INTO employee_permits
             (employee_id, type_id, category, doc_number, permit_number, issue_date, expiry_date,
              notes, status, is_active, created_by, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$4,$5::date,$6::date,$7,'active',true,$8,NOW(),NOW())
           RETURNING id, employee_id`,
          [
            empId, types[0].id, types[0].category || 'offshore',
            docNumber, issueDate, expiryDate, note, opts.user_id || null
          ]
        );
        issued.push({ employee_id: empId, fio: p.fio, permit_id: ins[0].id, action: 'created' });
      }
    } catch (e) {
      console.warn('[mlsp] issue permit', empId, e.message);
      errors.push({ fio: p.fio, employee_id: empId, error: e.message });
    }
  }
  return { issued, errors, code, type_id: types[0].id, type_name: types[0].name };
}

async function loadPack(db) {
  const { rows } = await db.query(
    `SELECT code, label, severity, sort_order, is_active
       FROM mlsp_requirement_pack
      WHERE is_active = true
      ORDER BY sort_order, code`
  );
  return rows;
}

async function loadEmployeesRich(db, ids) {
  if (!ids.length) return [];
  const { rows: emps } = await db.query(
    `SELECT e.id, e.fio, e.phone, e.position, e.birth_date, e.birth_place,
            e.passport_series, e.passport_number, e.passport_date, e.passport_issued,
            e.registration_address, e.department
       FROM employees e
      WHERE e.id = ANY($1::int[])`,
    [ids]
  );

  let permits = [];
  try {
    const r = await db.query(
      `SELECT ep.employee_id, ep.expiry_date, ep.issue_date,
              COALESCE(ep.doc_number, ep.permit_number) AS document_number,
              pt.code, pt.name
         FROM employee_permits ep
         JOIN permit_types pt ON pt.id = ep.type_id
        WHERE ep.employee_id = ANY($1::int[])
          AND COALESCE(ep.is_active, true) = true`,
      [ids]
    );
    permits = r.rows;
  } catch (e) {
    console.warn('[mlsp-passes] permits query:', e.message);
  }

  let stays = [];
  try {
    const r = await db.query(
      `SELECT s.*
         FROM mlsp_stays s
        WHERE s.employee_id = ANY($1::int[])
          AND s.actual_departed_at IS NULL
        ORDER BY s.arrived_at DESC`,
      [ids]
    );
    stays = r.rows;
  } catch (e) {
    console.warn('[mlsp-passes] stays query:', e.message);
  }

  const stayByEmp = {};
  for (const s of stays) {
    if (!stayByEmp[s.employee_id]) {
      stayByEmp[s.employee_id] = {
        ...s,
        is_open: true,
        days_on_platform: s.arrived_at
          ? Math.max(0, Math.round((Date.now() - new Date(s.arrived_at)) / 86400000))
          : null
      };
    }
  }

  const permByEmp = {};
  for (const p of permits) {
    (permByEmp[p.employee_id] || (permByEmp[p.employee_id] = [])).push(p);
  }

  /** Как в базе Хосе: «34/И №31526-01\n01.12.2026 - 30.11.2027» */
  function formatFsbDoc(fsb) {
    if (!fsb) return '';
    const num = String(fsb.document_number || '').trim();
    const from = fsb.issue_date ? fmtRu(fsb.issue_date) : '';
    const to = fsb.expiry_date ? fmtRu(fsb.expiry_date) : '';
    let period = '';
    if (from && to) period = `${from} - ${to}`;
    else if (to) period = to;
    else if (from) period = `с ${from}`;
    if (num && period) return `${num}\n${period}`;
    return num || period;
  }

  const byId = Object.fromEntries(emps.map((e) => [e.id, e]));
  return ids.map((id) => {
    const e = byId[id];
    if (!e) return null;
    const plist = permByEmp[id] || [];
    // если несколько ФСБ — берём с самым поздним окончанием
    const fsbList = plist.filter((p) => String(p.code).toUpperCase() === 'FSB');
    const fsb = fsbList.slice().sort((a, b) => {
      const ae = String(a.expiry_date || '');
      const be = String(b.expiry_date || '');
      return ae < be ? 1 : ae > be ? -1 : 0;
    })[0] || null;
    return {
      ...e,
      org: 'ООО «АСГАРД-Сервис»',
      permits: plist,
      mlsp_stay: stayByEmp[id] || null,
      fsb_doc: formatFsbDoc(fsb),
      fsb_from: fsb?.issue_date ? fmtRu(fsb.issue_date) : '',
      fsb_to: fsb?.expiry_date ? fmtRu(fsb.expiry_date) : '',
      permits_text: fsb ? 'пропуск ФСБ' : ''
    };
  }).filter(Boolean);
}

async function nextOutgoing(db, client) {
  const q = client || db;
  const { rows } = await q.query(
    `SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq
       FROM mlsp_outgoing_registry
      WHERE series = '141603'`
  );
  const seq = Number(rows[0].next_seq) || 1;
  const number = `141603/${String(seq).padStart(2, '0')}`;
  return { series: '141603', seq, number };
}

async function lookupContractRow(db, contractNumber) {
  if (!contractNumber) return null;
  try {
    const exact = await db.query(
      `SELECT id, number, counterparty_name, customer_name, customer_inn, end_date, start_date, subject
         FROM contracts
        WHERE number = $1
        LIMIT 1`,
      [contractNumber]
    );
    if (exact.rows[0]) return exact.rows[0];
    // Иногда в CRM номер без хвоста «от ДД.ММ.ГГ»
    const prefix = String(contractNumber).split(/\s+от\s+/i)[0].trim();
    if (prefix && prefix !== contractNumber) {
      const soft = await db.query(
        `SELECT id, number, counterparty_name, customer_name, customer_inn, end_date, start_date, subject
           FROM contracts
          WHERE number = $1
             OR number ILIKE $2
          ORDER BY CASE WHEN number = $1 THEN 0 ELSE 1 END, length(number) DESC
          LIMIT 1`,
        [prefix, prefix + '%']
      );
      if (soft.rows[0]) return soft.rows[0];
    }
  } catch (e) {
    console.warn('[mlsp-passes] contracts lookup:', e.message);
  }
  return null;
}

async function loadContractMeta(db, contractNumber) {
  if (!contractNumber) return null;
  const { rows } = await db.query(
    `SELECT * FROM mlsp_contract_meta WHERE contract_number = $1`,
    [contractNumber]
  );
  const crm = await lookupContractRow(db, contractNumber);
  if (rows[0]) {
    return {
      ...rows[0],
      contract_id: rows[0].contract_id || crm?.id || null,
      end_date: rows[0].end_date || crm?.end_date || null,
      // предмет услуги: meta.subject (если появится) → contracts.subject
      subject: rows[0].subject || crm?.subject || null,
      counterparty_name: rows[0].counterparty_name || crm?.counterparty_name || crm?.customer_name || null
    };
  }
  if (!crm) return { contract_number: contractNumber };
  return {
    contract_id: crm.id,
    contract_number: crm.number,
    counterparty_name: crm.counterparty_name || crm.customer_name,
    end_date: crm.end_date,
    subject: crm.subject
  };
}

function subjectTextFromMeta(bodySubject, meta) {
  const direct = String(bodySubject || '').trim();
  if (direct) return direct;
  return formatPassSubjectLine(meta?.subject) || '';
}

function enrichRegistryRow(row) {
  const sig = registrySignal(row);
  const planned = ymd(row.planned_ready) || (ymd(row.request_date) ? addDays(ymd(row.request_date), 45) : null);
  return {
    ...row,
    request_date: ymd(row.request_date),
    planned_ready: planned,
    curator_confirm_date: ymd(row.curator_confirm_date),
    issued_date: ymd(row.issued_date),
    signal: sig.signal,
    signal_label: sig.label,
    overdue_days: sig.overdue_days
  };
}

async function routes(fastify) {
  const db = fastify.db;

  // ── Dashboard pulse ──────────────────────────────────────────
  fastify.get('/pulse', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async () => {
    const reg = await db.query(`SELECT * FROM mlsp_pass_registry`);
    const items = reg.rows.map(enrichRegistryRow);
    const next = await nextOutgoing(db);
    let legs = { rows: [{ n: 0 }] };
    try {
      legs = await db.query(
        `SELECT COUNT(*)::int AS n FROM mlsp_transport_legs
          WHERE leg_date BETWEEN CURRENT_DATE AND CURRENT_DATE + 7`
      );
    } catch (e) {
      console.warn('[mlsp-passes] legs pulse:', e.message);
    }
    return {
      registry: {
        total: items.length,
        breach: items.filter((i) => i.signal === 'breach').length,
        no_confirm: items.filter((i) => i.signal === 'no_confirm').length,
        due_soon: items.filter((i) => i.signal === 'due_soon').length,
        in_work: items.filter((i) => ['Подана', 'Подтверждена', 'В работе'].includes(i.status)).length
      },
      next_outgoing: next.number,
      legs_next_7d: legs.rows[0]?.n || 0
    };
  });

  // ── Contracts meta + CRM contracts for GNSH ──────────────────
  fastify.get('/contracts', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async (request) => {
    const meta = await db.query(`SELECT * FROM mlsp_contract_meta ORDER BY contract_number`);
    const crm = await db.query(
      `SELECT id, number, counterparty_name, customer_name, customer_inn, subject,
              start_date, end_date, status, amount
         FROM contracts
        WHERE number ILIKE 'ГНШ-%'
           OR counterparty_name ILIKE '%шельф%'
           OR customer_name ILIKE '%шельф%'
        ORDER BY number`
    ).catch((e) => {
      request.log.warn(e, 'contracts GNSH list');
      return { rows: [] };
    });
    const byNumber = Object.fromEntries((crm.rows || []).map((c) => [c.number, c]));
    const enriched = [];
    for (const m of meta.rows) {
      const linked = (m.contract_id && (crm.rows || []).find((c) => c.id === m.contract_id))
        || byNumber[m.contract_number]
        || await lookupContractRow(db, m.contract_number);
      enriched.push({
        ...m,
        subject: m.subject || linked?.subject || null,
        subject_line: formatPassSubjectLine(m.subject || linked?.subject || '') || null
      });
    }
    return { meta: enriched, contracts: crm.rows };
  });

  // Правка meta договора ГНШ (окончание, МВЗ, кураторы) — для Хосе / ТО / директоров
  fastify.patch('/contracts/meta/:id', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (request, reply) => {
    const body = request.body || {};
    const fields = [];
    const params = [];
    const map = {
      end_date: 'end_date',
      mvz: 'mvz',
      curator: 'curator',
      ship_curator: 'ship_curator',
      contract_number: 'contract_number',
      counterparty_inn: 'counterparty_inn',
      counterparty_name: 'counterparty_name'
      // subject храним в contracts.subject — см. ниже
    };
    for (const [k, col] of Object.entries(map)) {
      if (body[k] !== undefined) {
        params.push(body[k] === '' ? null : body[k]);
        fields.push(`${col} = $${params.length}`);
      }
    }
    const wantSubject = body.subject !== undefined;
    if (!fields.length && !wantSubject) return reply.code(400).send({ error: 'Нет полей' });

    let row;
    if (fields.length) {
      params.push(request.params.id);
      const { rows } = await db.query(
        `UPDATE mlsp_contract_meta
            SET ${fields.join(', ')}, updated_at = NOW()
          WHERE id = $${params.length}
          RETURNING *`,
        params
      );
      row = rows[0];
    } else {
      const { rows } = await db.query(`SELECT * FROM mlsp_contract_meta WHERE id = $1`, [request.params.id]);
      row = rows[0];
    }
    if (!row) return reply.code(404).send({ error: 'Не найдено' });

    let subject = null;
    if (wantSubject) {
      subject = body.subject === '' || body.subject == null ? null : String(body.subject).trim();
      const crm = await lookupContractRow(db, row.contract_number);
      if (crm?.id) {
        await db.query(
          `UPDATE contracts SET subject = $1 WHERE id = $2`,
          [subject, crm.id]
        );
      } else if (row.contract_id) {
        await db.query(
          `UPDATE contracts SET subject = $1 WHERE id = $2`,
          [subject, row.contract_id]
        );
      }
    } else {
      const crm = await lookupContractRow(db, row.contract_number);
      subject = crm?.subject || null;
    }

    return {
      item: {
        ...row,
        subject,
        subject_line: formatPassSubjectLine(subject) || null
      }
    };
  });

  // Ensure counterparties + GNSH contracts exist in CRM
  fastify.post('/ensure-counterparties', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (request) => {
    const created = { customers: [], contracts: [] };

    async function upsertCustomer(inn, name) {
      let existing;
      try {
        existing = await db.query(
          `SELECT inn, name FROM customers
            WHERE inn = $1 OR name ILIKE $2
            LIMIT 1`,
          [inn, '%' + name.replace(/[«»"]/g, '') + '%']
        );
      } catch (e) {
        request.log.warn(e, 'customers lookup ' + inn);
        existing = { rows: [] };
      }
      if (existing.rows[0]) return existing.rows[0];
      // customers.inn может быть без UNIQUE — select→insert без ON CONFLICT
      try {
        const ins = await db.query(
          `INSERT INTO customers (inn, name, full_name)
           VALUES ($1, $2, $2)
           RETURNING inn, name`,
          [inn, name]
        );
        created.customers.push(ins.rows[0]);
        return ins.rows[0];
      } catch (e) {
        request.log.warn(e, 'customers insert');
        const again = await db.query(
          `SELECT inn, name FROM customers WHERE inn = $1 LIMIT 1`,
          [inn]
        ).catch(() => ({ rows: [] }));
        if (again.rows[0]) return again.rows[0];
        return { inn, name, skipped: true };
      }
    }

    // DaData — уточняем названия по ИНН, если токен есть
    const parties = [
      { inn: GNSH_INN, fallback: GNSH_NAME },
      { inn: SUPPLY_INN, fallback: SUPPLY_NAME },
      { inn: AURORA_INN, fallback: AURORA_NAME }
    ];
    for (const p of parties) {
      let name = p.fallback;
      try {
        const hit = await dadata.resolveByInn(p.inn);
        if (hit?.name) name = hit.name;
      } catch (e) {
        request.log.warn({ err: e.message, inn: p.inn }, 'dadata resolve');
      }
      await upsertCustomer(p.inn, name);
    }

    const { rows: meta } = await db.query(`SELECT * FROM mlsp_contract_meta`);
    for (const m of meta) {
      let exists;
      try {
        exists = await db.query(
          `SELECT id, number FROM contracts WHERE number = $1 LIMIT 1`,
          [m.contract_number]
        );
      } catch (e) {
        request.log.warn(e, 'contract exists ' + m.contract_number);
        exists = { rows: [] };
      }
      if (exists.rows[0]) {
        try {
          await db.query(
            `UPDATE mlsp_contract_meta SET contract_id = $1, updated_at = NOW() WHERE id = $2`,
            [exists.rows[0].id, m.id]
          );
        } catch (e) {
          request.log.warn(e, 'meta link ' + m.contract_number);
        }
        continue;
      }
      const ins = await db.query(
        `INSERT INTO contracts (
           number, type, counterparty_id, counterparty_name, customer_inn, customer_name,
           subject, end_date, status, comment, created_at
         ) VALUES (
           $1, 'customer', $2, $3, $2, $3,
           $4, $5, 'active',
           'Создан из модуля МЛСП · пропуска (договоры ГНШ)',
           NOW()
         ) RETURNING id, number`,
        [
          m.contract_number,
          GNSH_INN,
          GNSH_NAME,
          'Работы / услуги на МЛСП «Приразломная»',
          m.end_date || null
        ]
      ).catch((e) => {
        request.log.warn(e, 'contract insert ' + m.contract_number);
        return { rows: [] };
      });
      if (ins.rows[0]) {
        created.contracts.push(ins.rows[0]);
        await db.query(
          `UPDATE mlsp_contract_meta SET contract_id = $1, counterparty_inn = $2, updated_at = NOW() WHERE id = $3`,
          [ins.rows[0].id, GNSH_INN, m.id]
        );
      }
    }
    return { ok: true, created };
  });

  // ── People search (Дружина) with permit chips ────────────────
  fastify.get('/people', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async (request) => {
    const q = String(request.query.q || '').trim();
    const limit = Math.min(Number(request.query.limit) || 40, 100);
    const params = [];
    // Ищем ВСЕХ: и архив, и уволенных. Раньше архив отсекался фильтром
    // readiness_status <> 'archive' — из-за этого «пропадали» действующие люди
    // (напр. Токунов В.Н., id 10232/10234). Архив теперь помечается чипом.
    let sql = `
      WITH ranked AS (
        SELECT e.id, e.fio, e.phone, e.position, e.birth_date, e.passport_date,
               e.passport_series, e.passport_number, e.registration_address,
               e.department, e.readiness_status, e.is_active, e.dismissal_date,
               ROW_NUMBER() OVER (
                 PARTITION BY lower(regexp_replace(trim(e.fio), '\\s+', ' ', 'g')),
                              COALESCE(e.birth_date::text, 'row:' || e.id)
                 ORDER BY (e.readiness_status = 'archive') ASC,
                          COALESCE(e.is_active, true) DESC,
                          (NULLIF(trim(COALESCE(e.phone, '')), '') IS NULL) ASC,
                          (NULLIF(trim(COALESCE(e.passport_number, '')), '') IS NULL) ASC,
                          e.id DESC
               ) AS rn
          FROM employees e
         WHERE COALESCE(trim(e.fio), '') <> ''`;
    if (q) {
      // Слова ФИО в любом порядке (ё=е), плюс телефон/паспорт.
      // «Токунов Владимир» = «Владимир Токунов»; «7 980 650-95-50» находит 79806509550.
      const words = q.split(/\s+/).filter(Boolean).slice(0, 5);
      const digits = q.replace(/\D/g, '');
      const fioConds = [];
      for (const w of words) {
        params.push('%' + w + '%');
        const n = params.length;
        fioConds.push(`translate(lower(e.fio), 'ё', 'е') ILIKE translate(lower($${n}), 'ё', 'е')`);
      }
      const ors = [`(${fioConds.join(' AND ')})`];
      if (digits.length >= 4) {
        params.push('%' + digits + '%');
        const nDigits = params.length;
        ors.push(`regexp_replace(COALESCE(e.phone, ''), '\\D', '', 'g') LIKE $${nDigits}`);
        ors.push(`regexp_replace(COALESCE(e.phone2, ''), '\\D', '', 'g') LIKE $${nDigits}`);
        ors.push(`regexp_replace(COALESCE(e.passport_number, ''), '\\D', '', 'g') LIKE $${nDigits}`);
      }
      sql += ' AND (' + ors.join(' OR ') + ')';
    }
    sql += `
      )
      SELECT * FROM ranked
       WHERE rn = 1
       ORDER BY (readiness_status = 'archive') ASC,
                COALESCE(is_active, true) DESC,
                fio`;
    params.push(limit);
    sql += ` LIMIT $${params.length}`;
    const { rows } = await db.query(sql, params);
    const ids = rows.map((r) => r.id);
    const rich = ids.length ? await loadEmployeesRich(db, ids) : [];
    const map = Object.fromEntries(rich.map((r) => [r.id, r]));
    const pack = await loadPack(db);
    return {
      items: rows.map((r) => {
        const full = map[r.id] || r;
        const evalOne = evaluateApplication({
          appType: 'flight',
          people: [full],
          dateFrom: ymd(new Date()),
          pack
        });
        const archived = String(r.readiness_status || '') === 'archive';
        return {
          ...full,
          is_archived: archived,
          is_dismissed: r.is_active === false,
          archived_label: archived
            ? (r.dismissal_date ? 'архив · уволен' : 'архив')
            : (r.is_active === false ? 'уволен' : ''),
          chip_blocks: evalOne.blocks.length,
          chip_warnings: evalOne.warnings.length,
          blocks: evalOne.blocks,
          warnings: evalOne.warnings.filter((w) => ['FSB', 'MLSP_PASS', 'passport_soon'].includes(w.code))
        };
      })
    };
  });

  // ── Validate selection ───────────────────────────────────────
  fastify.post('/validate', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async (request) => {
    const body = request.body || {};
    const ids = parseIds(body);
    const people = await loadEmployeesRich(db, ids);
    // allow inline people snapshots
    if (Array.isArray(body.people) && body.people.length && !ids.length) {
      people.push(...body.people);
    }
    const meta = await loadContractMeta(db, body.contract_number);
    const pack = await loadPack(db);
    const openReg = await db.query(
      `SELECT * FROM mlsp_pass_registry
        WHERE status NOT IN ('Готова', 'Сорвана')`
    );
    let legs = { rows: [] };
    if (ids.length) {
      try {
        legs = await db.query(
          `SELECT * FROM mlsp_transport_legs
            WHERE employee_id = ANY($1::int[])
              AND leg_date BETWEEN $2::date - 2 AND $3::date + 2`,
          [ids, body.date_from || new Date(), body.date_to || body.date_from || new Date()]
        );
      } catch (e) {
        console.warn('[mlsp-passes] validate legs:', e.message);
      }
    }

    const result = evaluateApplication({
      appType: body.app_type || body.type || 'flight',
      people,
      dateFrom: body.date_from,
      dateTo: body.date_to,
      direction: body.direction,
      pack,
      openRegistry: openReg.rows,
      otherLegs: legs.rows,
      contractMeta: meta || {},
      contractNumber: body.contract_number,
      mvz: body.mvz || meta?.mvz
    });
    return { ...result, people, contract: meta };
  });

  // ── Applications CRUD ────────────────────────────────────────
  fastify.get('/applications', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async (request) => {
    const type = request.query.type || null;
    const params = [];
    let sql = `SELECT * FROM mlsp_applications WHERE status <> 'cancelled'`;
    if (type) {
      params.push(type);
      sql += ` AND app_type = $${params.length}`;
    }
    sql += ` ORDER BY created_at DESC LIMIT 200`;
    const { rows } = await db.query(sql, params);
    return {
      items: rows.map((r) => enrichApp(r, request.user)),
      workflow: [
        { id: 'draft', label: 'Собрать' },
        { id: 'exported', label: 'Скачать бланк' },
        { id: 'sent', label: 'Отправлено' },
        { id: 'received', label: 'Пропуск получен' }
      ],
      note: 'Каждое скачивание — один файл с одним листом бланка (не пачка заявок).'
    };
  });

  // Выгрузка списка заявок в Word. ?details=1 — с составом каждой заявки.
  fastify.get('/applications.docx', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async (request, reply) => {
    const type = request.query.type || null;
    const includeCancelled = String(request.query.cancelled || '') === '1';
    const details = String(request.query.details || '') === '1';
    const params = [];
    let sql = `SELECT * FROM mlsp_applications WHERE 1 = 1`;
    if (!includeCancelled) sql += ` AND status <> 'cancelled'`;
    if (type) {
      params.push(type);
      sql += ` AND app_type = $${params.length}`;
    }
    sql += ` ORDER BY date_from DESC NULLS LAST, created_at DESC`;
    const { rows } = await db.query(sql, params);

    const apps = rows.map((r) => enrichApp(r, request.user));
    const buf = await buildApplicationsDocx({ apps, details });
    const d = ymd(new Date());
    reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
      .header('Content-Disposition', `attachment; filename="${filenameForApplications(d)}"`)
      .send(buf);
  });

  fastify.get('/applications/:id', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async (request, reply) => {
    const { rows } = await db.query(`SELECT * FROM mlsp_applications WHERE id = $1`, [request.params.id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    return enrichApp(rows[0], request.user);
  });

  fastify.post('/applications', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (request, reply) => {
    const body = request.body || {};
    const appType = body.app_type || body.type;
    if (!appType) return reply.code(400).send({ error: 'Нужен app_type' });

    const ids = parseIds(body);
    const people = await loadEmployeesRich(db, ids);
    const meta = await loadContractMeta(db, body.contract_number);
    const pack = await loadPack(db);
    const openReg = await db.query(`SELECT * FROM mlsp_pass_registry WHERE status NOT IN ('Готова','Сорвана')`);
    const validation = evaluateApplication({
      appType,
      people,
      dateFrom: body.date_from,
      dateTo: body.date_to,
      direction: body.direction,
      pack,
      openRegistry: openReg.rows,
      contractMeta: meta || {},
      contractNumber: body.contract_number,
      mvz: body.mvz || meta?.mvz
    });

    const force = !!body.force;
    if (!validation.ok && !force) {
      return reply.code(422).send({
        error: 'Есть блокирующие замечания',
        ...validation
      });
    }
    if (validation.warnings.length && !body.accept_warnings && !force) {
      // warnings alone don't block create — only export; allow draft
    }

    let outgoing = body.outgoing_number || null;
    if (appType === 'pass_mlsp' && !outgoing) {
      const n = await nextOutgoing(db);
      outgoing = n.number;
    }

    const peopleSnap = peopleSnapshot(people, body, meta);

    const { rows } = await db.query(
      `INSERT INTO mlsp_applications (
         app_type, status, contract_id, contract_number, curator, ship_curator, mvz,
         route_text, date_from, date_to, direction, transport, outgoing_number,
         subject_text, purpose_text, pass_kind, payload, people, warnings, blocks, created_by
       ) VALUES (
         $1,'draft',$2,$3,$4,$5,$6,
         $7,$8,$9,$10,$11,$12,
         $13,$14,$15,$16::jsonb,$17::jsonb,$18::jsonb,$19::jsonb,$20
       ) RETURNING *`,
      [
        appType,
        meta?.contract_id || body.contract_id || null,
        body.contract_number || meta?.contract_number || null,
        body.curator || meta?.curator || null,
        body.ship_curator || meta?.ship_curator || null,
        body.mvz || meta?.mvz || null,
        body.route_text || null,
        body.date_from || null,
        body.date_to || null,
        body.direction || null,
        body.transport || (appType === 'ship' ? 'ship' : appType === 'flight' ? 'plane' : null),
        outgoing,
        subjectTextFromMeta(body.subject_text, meta) || null,
        body.purpose_text || null,
        body.pass_kind || null,
        JSON.stringify(body.payload || {}),
        JSON.stringify(peopleSnap),
        JSON.stringify(validation.warnings),
        JSON.stringify(validation.blocks),
        request.user?.id || null
      ]
    );
    return { item: enrichApp(rows[0], request.user), validation };
  });

  // Правка заявки — любой с WRITE; статус workflow не трогаем
  fastify.patch('/applications/:id', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (request, reply) => {
    const { rows } = await db.query(`SELECT * FROM mlsp_applications WHERE id = $1`, [request.params.id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    const app = rows[0];
    if (app.status === 'cancelled') {
      return reply.code(400).send({ error: 'Заявка удалена — править нельзя' });
    }

    const body = request.body || {};
    const appType = body.app_type || body.type || app.app_type;
    const ids = parseIds(body);
    if (!ids.length) return reply.code(400).send({ error: 'Нужен хотя бы один человек' });

    const people = await loadEmployeesRich(db, ids);
    const meta = await loadContractMeta(db, body.contract_number || app.contract_number);
    const pack = await loadPack(db);
    const openReg = await db.query(`SELECT * FROM mlsp_pass_registry WHERE status NOT IN ('Готова','Сорвана')`);
    const validation = evaluateApplication({
      appType,
      people,
      dateFrom: body.date_from ?? app.date_from,
      dateTo: body.date_to !== undefined ? body.date_to : app.date_to,
      direction: body.direction ?? app.direction,
      pack,
      openRegistry: openReg.rows,
      contractMeta: meta || {},
      contractNumber: body.contract_number || app.contract_number,
      mvz: body.mvz || meta?.mvz || app.mvz
    });

    const force = !!body.force;
    if (!validation.ok && !force) {
      return reply.code(422).send({
        error: 'Есть блокирующие замечания',
        ...validation
      });
    }

    const peopleSnap = peopleSnapshot(people, {
      ...body,
      contract_number: body.contract_number || app.contract_number,
      curator: body.curator !== undefined ? body.curator : app.curator,
      mvz: body.mvz !== undefined ? body.mvz : app.mvz
    }, meta);

    const { rows: upd } = await db.query(
      `UPDATE mlsp_applications SET
         app_type = $1,
         contract_id = $2,
         contract_number = $3,
         curator = $4,
         ship_curator = $5,
         mvz = $6,
         route_text = $7,
         date_from = $8,
         date_to = $9,
         direction = $10,
         transport = $11,
         subject_text = $12,
         purpose_text = $13,
         pass_kind = $14,
         payload = $15::jsonb,
         people = $16::jsonb,
         warnings = $17::jsonb,
         blocks = $18::jsonb,
         updated_at = NOW()
       WHERE id = $19
       RETURNING *`,
      [
        appType,
        meta?.contract_id || body.contract_id || app.contract_id || null,
        body.contract_number !== undefined ? (body.contract_number || null) : app.contract_number,
        body.curator !== undefined ? body.curator : app.curator,
        body.ship_curator !== undefined ? body.ship_curator : app.ship_curator,
        body.mvz !== undefined ? body.mvz : (meta?.mvz || app.mvz),
        body.route_text !== undefined ? body.route_text : app.route_text,
        body.date_from !== undefined ? body.date_from : app.date_from,
        body.date_to !== undefined ? body.date_to : app.date_to,
        body.direction !== undefined ? body.direction : app.direction,
        body.transport !== undefined
          ? body.transport
          : (app.transport || (appType === 'ship' ? 'ship' : appType === 'flight' ? 'plane' : null)),
        body.subject_text !== undefined
          ? (subjectTextFromMeta(body.subject_text, meta) || null)
          : (app.subject_text || subjectTextFromMeta('', meta) || null),
        body.purpose_text !== undefined ? body.purpose_text : app.purpose_text,
        body.pass_kind !== undefined ? body.pass_kind : app.pass_kind,
        JSON.stringify(body.payload || app.payload || {}),
        JSON.stringify(peopleSnap),
        JSON.stringify(validation.warnings),
        JSON.stringify(validation.blocks),
        app.id
      ]
    );
    return { item: enrichApp(upd[0], request.user), validation };
  });

  // Удаление (мягкое) — только автор или ADMIN
  fastify.delete('/applications/:id', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (request, reply) => {
    const { rows } = await db.query(`SELECT * FROM mlsp_applications WHERE id = $1`, [request.params.id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    const app = rows[0];
    if (app.status === 'cancelled') {
      return { ok: true, already: true, application: enrichApp(app, request.user) };
    }
    const isAdmin = String(request.user?.role || '') === 'ADMIN';
    if (!isAppCreator(app, request.user) && !isAdmin) {
      return reply.code(403).send({
        error: 'Удалить заявку может только тот, кто её создал',
        code: 'mlsp_delete_forbidden'
      });
    }
    const { rows: upd } = await db.query(
      `UPDATE mlsp_applications
          SET status = 'cancelled', updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [app.id]
    );
    return {
      ok: true,
      application: enrichApp(upd[0], request.user),
      next_hint: 'Заявка удалена из списка'
    };
  });

  // ── Export excel ─────────────────────────────────────────────
  fastify.get('/applications/:id/excel', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async (request, reply) => {
    const { rows } = await db.query(`SELECT * FROM mlsp_applications WHERE id = $1`, [request.params.id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    const app = rows[0];
    // BLOCK по допускам отключён (V479) — Excel отдаём всегда; force оставлен для совместимости
    void request.query.force;
    // Свежие ФСБ (период с–по) из Дружины, иначе в снимке заявки мог остаться только «до»
    const snap = Array.isArray(app.people) ? app.people : [];
    const ids = snap.map((p) => Number(p.id)).filter((n) => Number.isFinite(n) && n > 0);
    const rich = ids.length ? await loadEmployeesRich(db, ids) : [];
    const byId = Object.fromEntries(rich.map((p) => [p.id, p]));
    const people = snap.map((p) => {
      const live = byId[p.id];
      if (!live) return p;
      return { ...p, ...live, leg_direction: p.leg_direction, mode: p.mode, vehicle: p.vehicle };
    });
    const meta = await loadContractMeta(db, app.contract_number);
    const buf = await buildApplicationExcel({
      ...app,
      people,
      contract_end: meta?.end_date,
      subject_text: resolvePassSubjectText({
        subject_text: app.subject_text,
        contract_subject: meta?.subject
      })
    });
    await db.query(
      `UPDATE mlsp_applications
          SET status = CASE WHEN status = 'draft' THEN 'exported' ELSE status END,
              exported_at = COALESCE(exported_at, NOW()),
              updated_at = NOW()
        WHERE id = $1`,
      [app.id]
    );
    reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="${filenameFor(app)}"`)
      .send(buf);
  });

  // Preview: матрица листа как после выгрузки (паритет с Excel)
  fastify.get('/applications/:id/preview', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async (request, reply) => {
    const { rows } = await db.query(`SELECT * FROM mlsp_applications WHERE id = $1`, [request.params.id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    const app = rows[0];
    const meta = await loadContractMeta(db, app.contract_number);
    const snap = Array.isArray(app.people) ? app.people : [];
    const ids = snap.map((p) => Number(p.id)).filter((n) => Number.isFinite(n) && n > 0);
    const rich = ids.length ? await loadEmployeesRich(db, ids) : [];
    const byId = Object.fromEntries(rich.map((p) => [p.id, p]));
    const people = snap.map((p) => {
      const live = byId[p.id];
      if (!live) return p;
      return { ...p, ...live, leg_direction: p.leg_direction, mode: p.mode, vehicle: p.vehicle };
    });
    const sheet = await buildPreviewDocument({
      ...app,
      people,
      contract_end: meta?.end_date,
      subject_text: resolvePassSubjectText({
        subject_text: app.subject_text,
        contract_subject: meta?.subject
      })
    });
    return {
      app_type: app.app_type,
      outgoing_number: app.outgoing_number,
      contract_number: app.contract_number,
      date_from: ymd(app.date_from),
      date_to: ymd(app.date_to),
      route_text: app.route_text,
      people,
      blocks: app.blocks,
      warnings: app.warnings,
      sheet
    };
  });

  // Preview без сохранения заявки (черновик генератора)
  fastify.post('/preview-draft', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async (request, reply) => {
    const body = request.body || {};
    const ids = parseIds(body);
    const people = await loadEmployeesRich(db, ids);
    const missing = ids.filter((id) => !people.find((p) => p && p.id === id));
    if (missing.length) return reply.code(400).send({ error: 'Сотрудники не найдены', missing });
    const meta = await loadContractMeta(db, body.contract_number);
    const subjectText = subjectTextFromMeta(body.subject_text, meta);
    const app = {
      app_type: body.app_type,
      contract_number: body.contract_number || '',
      curator: body.curator || meta?.curator || '',
      ship_curator: body.ship_curator || meta?.ship_curator || body.curator || '',
      mvz: body.mvz || meta?.mvz || '',
      date_from: body.date_from,
      date_to: body.date_to || null,
      direction: body.direction || 'inbound',
      transport: body.transport || 'plane',
      route_text: body.route_text || '',
      purpose_text: body.purpose_text || '',
      subject_text: subjectText,
      contract_subject: meta?.subject || null,
      pass_kind: body.pass_kind || '',
      outgoing_number: body.outgoing_number || null,
      contract_end: meta?.end_date || null,
      people: people.map((p) => ({
        ...p,
        curator: body.curator || meta?.curator || '',
        contract_number: body.contract_number || '',
        mvz: body.mvz || meta?.mvz || p.mvz || ''
      })),
      payload: body.payload || {}
    };
    const sheet = await buildPreviewDocument(app);
    return { sheet, people_count: people.length, subject_text: subjectText };
  });

  // Finalize MLSP pass → outgoing registry + pass registry row
  fastify.post('/applications/:id/register-pass', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (request, reply) => {
    const { rows } = await db.query(`SELECT * FROM mlsp_applications WHERE id = $1`, [request.params.id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    const app = rows[0];
    if (app.app_type !== 'pass_mlsp') return reply.code(400).send({ error: 'Только для pass_mlsp' });

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      let number = app.outgoing_number;
      let seq = null;
      if (!number) {
        const n = await nextOutgoing(db, client);
        number = n.number;
        seq = n.seq;
      } else {
        const m = /\/(\d+)$/.exec(number);
        seq = m ? Number(m[1]) : null;
      }
      if (seq != null) {
        await client.query(
          `INSERT INTO mlsp_outgoing_registry (series, seq, number, issued_at, contract_number, note, application_id, created_by)
           VALUES ('141603', $1, $2, COALESCE($3::date, CURRENT_DATE), $4, $5, $6, $7)
           ON CONFLICT (number) DO NOTHING`,
          [seq, number, app.date_from, app.contract_number, request.body?.note || null, app.id, request.user?.id || null]
        );
      }
      const reqDate = ymd(request.body?.request_date) || ymd(app.date_from) || ymd(new Date());
      const { rows: reg } = await client.query(
        `INSERT INTO mlsp_pass_registry (
           responsible_name, contract_number, request_no, request_date, planned_ready,
           curator, status, application_id, outgoing_number, people_count, comment, created_by
         ) VALUES (
           $1,$2,$3,$4::date,($4::date + 45),$5,'Подана',$6,$7,$8,$9,$10
         ) RETURNING *`,
        [
          request.body?.responsible_name || request.user?.name || 'Хосе',
          app.contract_number,
          request.body?.request_no || null,
          reqDate,
          app.curator,
          app.id,
          number,
          Array.isArray(app.people) ? app.people.length : 0,
          request.body?.comment || null,
          request.user?.id || null
        ]
      );
      await client.query(
        `UPDATE mlsp_applications
            SET outgoing_number = $1,
                status = 'sent',
                sent_at = COALESCE(sent_at, NOW()),
                updated_at = NOW()
          WHERE id = $2`,
        [number, app.id]
      );
      await client.query('COMMIT');
      const { rows: fresh } = await db.query(`SELECT * FROM mlsp_applications WHERE id = $1`, [app.id]);
      return {
        outgoing: number,
        registry: enrichRegistryRow(reg[0]),
        application: enrichApp(fresh[0]),
        next_hint: 'Когда пропуск выдадут — откройте заявку и нажмите «Пропуск получен». Для МЛСП/ФСБ допуск сразу попадёт в Дружину.'
      };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  // Отметить: бланк ушёл заказчику
  fastify.post('/applications/:id/mark-sent', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (request, reply) => {
    const { rows } = await db.query(`SELECT * FROM mlsp_applications WHERE id = $1`, [request.params.id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    const app = rows[0];
    if (app.status === 'cancelled') return reply.code(400).send({ error: 'Заявка отменена' });
    if (app.status === 'received') {
      return { application: enrichApp(app), already: true };
    }
    const body = request.body || {};
    const outgoing = body.outgoing_number || app.outgoing_number || null;
    const { rows: upd } = await db.query(
      `UPDATE mlsp_applications
          SET status = 'sent',
              sent_at = COALESCE(sent_at, NOW()),
              outgoing_number = COALESCE($1, outgoing_number),
              updated_at = NOW()
        WHERE id = $2
        RETURNING *`,
      [outgoing, app.id]
    );
    return {
      application: enrichApp(upd[0]),
      next_hint: upd[0].app_type === 'pass_mlsp' || upd[0].app_type === 'pass_fsb'
        ? 'Ждите выдачи. Потом «Пропуск получен» — допуск появится в карточке сотрудника в Дружине.'
        : 'Ждите выдачи. Потом «Пропуск получен» — статус заявки закроется.'
    };
  });

  // Пропуск получен → допуски в Дружину (MLSP_PASS / FSB)
  fastify.post('/applications/:id/mark-received', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (request, reply) => {
    const { rows } = await db.query(`SELECT * FROM mlsp_applications WHERE id = $1`, [request.params.id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    const app = rows[0];
    if (app.status === 'cancelled') return reply.code(400).send({ error: 'Заявка отменена' });
    const body = request.body || {};

    const permits = await issuePermitsFromApplication(db, app, {
      issue_date: body.issue_date,
      expiry_date: body.expiry_date,
      doc_number: body.doc_number || app.outgoing_number,
      user_id: request.user?.id || null
    });

    const { rows: upd } = await db.query(
      `UPDATE mlsp_applications
          SET status = 'received',
              received_at = COALESCE(received_at, NOW()),
              sent_at = COALESCE(sent_at, NOW()),
              updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [app.id]
    );

    // синхрон реестра МЛСП, если строка уже есть
    if (app.app_type === 'pass_mlsp') {
      await db.query(
        `UPDATE mlsp_pass_registry
            SET status = 'Готова',
                issued_date = COALESCE(issued_date, COALESCE($1::date, CURRENT_DATE)),
                updated_at = NOW()
          WHERE application_id = $2
            AND status <> 'Сорвана'`,
        [body.issue_date || null, app.id]
      );
    }

    return {
      application: enrichApp(upd[0]),
      permits,
      next_hint: permits.skipped === 'no_permit_type'
        ? 'Статус «Пропуск получен». Для этого бланка отдельный тип допуска в Дружине не заведён — при необходимости добавьте вручную в карточке.'
        : `В Дружине обновлено допусков: ${permits.issued.length}` +
          (permits.errors?.length ? ` · ошибок: ${permits.errors.length}` : '')
    };
  });

  // After transport export — write legs for summary / plaques
  fastify.post('/applications/:id/publish-legs', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (request, reply) => {
    const { rows } = await db.query(`SELECT * FROM mlsp_applications WHERE id = $1`, [request.params.id]);
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    const app = rows[0];
    if (!['flight', 'ship'].includes(app.app_type)) {
      return reply.code(400).send({ error: 'Только flight/ship' });
    }
    const transport = app.transport || (app.app_type === 'ship' ? 'ship' : 'plane');
    const people = app.people || [];
    let n = 0;
    for (const p of people) {
      const dir = p.leg_direction || (app.direction === 'outbound' ? 'outbound' : 'inbound');
      const legDate = ymd(app.date_from) || ymd(new Date());
      await db.query(
        `INSERT INTO mlsp_transport_legs (
           application_id, employee_id, fio, leg_date, direction, transport,
           route_text, contract_number, curator, position, source
         ) VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,'app')`,
        [
          app.id, p.id || null, p.fio, legDate, dir, transport,
          app.route_text, app.contract_number, app.curator || p.curator, p.position
        ]
      );
      n += 1;
    }
    return { ok: true, inserted: n };
  });

  // ── Pass registry ────────────────────────────────────────────
  fastify.get('/registry', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async () => {
    const { rows } = await db.query(`SELECT * FROM mlsp_pass_registry ORDER BY request_date DESC NULLS LAST, id DESC`);
    return { items: rows.map(enrichRegistryRow) };
  });

  fastify.patch('/registry/:id', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (request, reply) => {
    const body = request.body || {};
    const fields = [];
    const params = [];
    const map = {
      responsible_name: 'responsible_name',
      contract_number: 'contract_number',
      request_no: 'request_no',
      request_date: 'request_date',
      curator: 'curator',
      curator_confirm_date: 'curator_confirm_date',
      status: 'status',
      issued_date: 'issued_date',
      comment: 'comment',
      people_count: 'people_count',
      outgoing_number: 'outgoing_number'
    };
    for (const [k, col] of Object.entries(map)) {
      if (body[k] !== undefined) {
        params.push(body[k]);
        fields.push(`${col} = $${params.length}`);
      }
    }
    if (body.request_date !== undefined) {
      params.push(body.request_date);
      fields.push(`planned_ready = ($${params.length}::date + 45)`);
    }
    if (!fields.length) return reply.code(400).send({ error: 'Нет полей' });
    params.push(request.params.id);
    const { rows } = await db.query(
      `UPDATE mlsp_pass_registry SET ${fields.join(', ')}, updated_at = NOW()
        WHERE id = $${params.length} RETURNING *`,
      params
    );
    if (!rows[0]) return reply.code(404).send({ error: 'Не найдено' });

    let permits = null;
    let application = null;
    // «Готова» в реестре = пропуск получен → запись в Дружину по связанной заявке
    if (body.status === 'Готова' && rows[0].application_id) {
      const { rows: apps } = await db.query(
        `SELECT * FROM mlsp_applications WHERE id = $1`,
        [rows[0].application_id]
      );
      if (apps[0]) {
        permits = await issuePermitsFromApplication(db, apps[0], {
          issue_date: body.issued_date || rows[0].issued_date,
          doc_number: rows[0].outgoing_number || apps[0].outgoing_number,
          user_id: request.user?.id || null
        });
        const { rows: updApp } = await db.query(
          `UPDATE mlsp_applications
              SET status = 'received',
                  received_at = COALESCE(received_at, NOW()),
                  sent_at = COALESCE(sent_at, NOW()),
                  updated_at = NOW()
            WHERE id = $1
            RETURNING *`,
          [apps[0].id]
        );
        application = enrichApp(updApp[0]);
      }
    }

    return {
      ...enrichRegistryRow(rows[0]),
      permits,
      application,
      next_hint: body.status === 'Готова'
        ? (permits?.issued?.length
          ? `Пропуск получен · в Дружине: ${permits.issued.length} чел.`
          : 'Статус «Готова». Если заявка привязана — допуски МЛСП/ФСБ уходят в Дружину.')
        : undefined
    };
  });

  fastify.post('/registry', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (request) => {
    const b = request.body || {};
    const reqDate = ymd(b.request_date) || ymd(new Date());
    const { rows } = await db.query(
      `INSERT INTO mlsp_pass_registry (
         responsible_name, contract_number, request_no, request_date, planned_ready,
         curator, curator_confirm_date, status, comment, people_count, outgoing_number, created_by
       ) VALUES ($1,$2,$3,$4::date,($4::date+45),$5,$6,COALESCE($7,'Подана'),$8,$9,$10,$11)
       RETURNING *`,
      [
        b.responsible_name || 'Хосе', b.contract_number, b.request_no, reqDate,
        b.curator, b.curator_confirm_date || null, b.status || 'Подана',
        b.comment || null, b.people_count || null, b.outgoing_number || null,
        request.user?.id || null
      ]
    );
    return enrichRegistryRow(rows[0]);
  });

  // ── Transport board ──────────────────────────────────────────
  fastify.get('/board', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async (request) => {
    const from = ymd(request.query.from) || ymd(new Date());
    const to = ymd(request.query.to) || addDays(from, 30);
    const { rows } = await db.query(
      `SELECT l.*, e.id AS emp_id
         FROM mlsp_transport_legs l
         LEFT JOIN employees e ON e.id = l.employee_id
        WHERE l.leg_date BETWEEN $1::date AND $2::date
        ORDER BY l.leg_date ASC, l.fio`,
      [from, to]
    );
    const today = ymd(new Date());
    const groups = { today: [], week: [], later: [] };
    for (const r of rows) {
      const d = ymd(r.leg_date);
      const item = {
        ...r,
        leg_date: d,
        direction_label: r.direction === 'outbound' ? 'съезжает' : 'заезжает',
        transport_label: r.transport === 'ship' ? 'корабль' : (r.transport === 'helicopter' ? 'вертолёт' : 'самолёт')
      };
      if (d === today) groups.today.push(item);
      else if (d <= addDays(today, 7)) groups.week.push(item);
      else groups.later.push(item);
    }
    return { from, to, groups, items: rows };
  });

  // Upcoming legs for employee card plaque
  fastify.get('/upcoming/:employeeId', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async (request) => {
    const days = Math.min(Number(request.query.days) || 14, 60);
    const { rows } = await db.query(
      `SELECT * FROM mlsp_transport_legs
        WHERE employee_id = $1
          AND leg_date BETWEEN CURRENT_DATE AND CURRENT_DATE + $2::int
        ORDER BY leg_date ASC
        LIMIT 5`,
      [request.params.employeeId, days]
    );
    return {
      items: rows.map((r) => ({
        ...r,
        leg_date: ymd(r.leg_date),
        direction_label: r.direction === 'outbound' ? 'Съезжает' : 'Заезжает',
        transport_label: r.transport === 'ship' ? 'корабль' : (r.transport === 'helicopter' ? 'вертолёт' : 'самолёт')
      }))
    };
  });

  // History search
  fastify.get('/history', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async (request) => {
    const q = String(request.query.q || '').trim();
    const params = [];
    let sql = `SELECT * FROM mlsp_transport_legs WHERE 1=1`;
    if (q) {
      params.push('%' + q + '%');
      sql += ` AND (fio ILIKE $${params.length} OR route_text ILIKE $${params.length} OR contract_number ILIKE $${params.length})`;
    }
    if (request.query.direction) {
      params.push(request.query.direction);
      sql += ` AND direction = $${params.length}`;
    }
    sql += ` ORDER BY leg_date DESC LIMIT 500`;
    const { rows } = await db.query(sql, params);
    return { items: rows.map((r) => ({ ...r, leg_date: ymd(r.leg_date) })) };
  });

  async function importFlightItems(items) {
    let n = 0;
    for (const it of items) {
      const fio = it.fio;
      if (!fio) continue;
      const dir = /с млсп/i.test(it.direction || '') ? 'outbound' : 'inbound';
      const legDate = ymd(it.date) || ymd(new Date());
      await db.query(
        `INSERT INTO mlsp_transport_legs (
           fio, leg_date, direction, transport, route_text, contract_number, curator, position, source
         ) VALUES ($1,$2::date,$3,'plane',$4,$5,$6,$7,'history_import')`,
        [fio, legDate, dir, it.route || null, it.contract || null, it.curator || null, it.position || null]
      );
      n += 1;
    }
    return n;
  }

  // Import flight history from JSON body (one-shot from Excel extract)
  fastify.post('/history/import', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (request) => {
    const items = Array.isArray(request.body?.items) ? request.body.items : [];
    const n = await importFlightItems(items);
    return { ok: true, inserted: n };
  });

  // Import 219 flights from seed file on disk (deployed with module)
  fastify.post('/history/import-seed', { preHandler: [fastify.requireRoles(WRITE_ROLES)] }, async (request, reply) => {
    const fs = require('fs');
    const path = require('path');
    const candidates = [
      path.join(__dirname, '../../.deploy/mlsp-plan-extract/flights_seed.json'),
      path.join(__dirname, '../../templates/mlsp/flights_seed.json')
    ];
    let items = null;
    let used = null;
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        items = JSON.parse(fs.readFileSync(p, 'utf8'));
        used = p;
        break;
      }
    }
    if (!Array.isArray(items)) {
      return reply.code(404).send({ error: 'Файл flights_seed.json не найден на сервере' });
    }
    // не дублируем, если уже импортировали
    const { rows: cnt } = await db.query(
      `SELECT COUNT(*)::int AS n FROM mlsp_transport_legs WHERE source = 'history_import'`
    );
    if (cnt[0].n >= items.length) {
      return { ok: true, inserted: 0, skipped: true, existing: cnt[0].n, file: used };
    }
    const n = await importFlightItems(items);
    return { ok: true, inserted: n, file: used };
  });

  // Outgoing next
  fastify.get('/outgoing/next', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async () => nextOutgoing(db));

  fastify.get('/pack', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async () => {
    const rows = await loadPack(db);
    return { items: rows };
  });

  // Reglament text for UI
  fastify.get('/reglament', { preHandler: [fastify.requireRoles(VIEW_ROLES)] }, async () => ({
    title: 'Регламент отправки заявок на пропуска (МЛСП)',
    workflow: [
      'Собрать людей из Дружины и проверить блоки.',
      'Скачать бланк: один файл = один лист под печать (не пачка из пяти заявок).',
      'Отправить заказчику и нажать «Отправлено» (для МЛСП — запись в реестр + исходящий 141603/NN).',
      'Когда пропуск выдали — «Пропуск получен» или статус реестра «Готова»: для МЛСП и ФСБ допуск сразу появится в карточке сотрудника в Дружине.'
    ],
    steps: [
      'В письме вместе с заявкой: «Прошу подтвердить получение заявки и сообщить дату её направления на проверку».',
      'Нет ответа на следующий день — звонок куратору + повторный письменный запрос.',
      'Нет подтверждения через 3 рабочих дня — письменное обращение в ГНШ напрямую.',
      'Кто подал заявку — тот и ведёт её до выдачи пропуска. В реестр — в день отправки.',
      'Плановая готовность = дата заявки + 45 дней.',
      'Контроль: 30-й день — статус-чек; 42–45-й — фиксация срыва.'
    ],
    statuses: ['Подана', 'Подтверждена', 'В работе', 'Готова', 'Сорвана'],
    app_statuses: Object.entries(APP_STATUS_LABEL).map(([id, label]) => ({ id, label })),
    signals: [
      { code: 'issued', label: 'выдан' },
      { code: 'breach', label: 'срыв N дн.' },
      { code: 'due_soon', label: 'до срока ≤7 дн.' },
      { code: 'no_confirm', label: 'нет подтв. куратора' },
      { code: 'ok', label: 'в норме' }
    ]
  }));
}

module.exports = routes;
