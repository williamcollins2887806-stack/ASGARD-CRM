'use strict';
/**
 * Доп. инструменты батча Мимира (what-if, xlsx-diff, permits, звонки, склад WRITE).
 * Подключаются из mimir-agent-tools.js (DEFS + HANDLERS + WRITE).
 */

const path = require('path');

function fail(code, msg) {
  return 'не удалось [' + code + ']: ' + msg;
}

/** Схема инструментов для DEFS. */
const EXTRA_DEFS = [
  {
    type: 'function',
    function: {
      name: 'preview_calc',
      description: 'What-if просчёта БЕЗ записи: маржа/бригады/срок → итоги «было/стало». Confirm не нужен. Для применения зови run_calc/edit_finance.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string' },
          tender_id: { type: 'integer' },
          crews: { type: 'number', description: 'Число звеньев' },
          work_days: { type: 'number' },
          shifts_per_day: { type: 'number' },
          margin_pct: { type: 'number', description: 'Маржа %' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'diff_customer_xlsx',
      description: 'Сверка xlsx/csv заказчика с ДВ сессии: лишнее / не хватает / единица / объём. Без выдуманных строк.',
      parameters: {
        type: 'object',
        properties: {
          session_uid: { type: 'string' },
          tender_id: { type: 'integer' },
          path: { type: 'string', description: 'Путь файла агента или имя документа' },
          document_id: { type: 'integer' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_permits',
      description: 'Допуски сотрудников / требования по работе. Звать перед выездом бригады.',
      parameters: {
        type: 'object',
        properties: {
          work_id: { type: 'integer' },
          employee_id: { type: 'integer' },
          limit: { type: 'integer' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'check_crew_ready',
      description: 'Готовность бригады работы: кто без нужных допусков.',
      parameters: {
        type: 'object',
        properties: {
          work_id: { type: 'integer', description: 'ID работы' }
        },
        required: ['work_id']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_call_summary',
      description: 'Саммари звонков по ИНН или объекту: что обещали клиенту.',
      parameters: {
        type: 'object',
        properties: {
          inn: { type: 'string' },
          tender_id: { type: 'integer' },
          work_id: { type: 'integer' },
          limit: { type: 'integer' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'reserve_stock',
      description: 'Резерв МТР со склада на работу. Требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          work_id: { type: 'integer' },
          product_id: { type: 'integer' },
          qty: { type: 'number' },
          note: { type: 'string' }
        },
        required: ['work_id', 'product_id', 'qty']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'issue_stock',
      description: 'Выдача МТР со склада на работу. Требует подтверждения РП.',
      parameters: {
        type: 'object',
        properties: {
          work_id: { type: 'integer' },
          product_id: { type: 'integer' },
          qty: { type: 'number' },
          note: { type: 'string' }
        },
        required: ['work_id', 'product_id', 'qty']
      }
    }
  }
];

const EXTRA_WRITE = ['reserve_stock', 'issue_stock'];

const EXTRA_REGISTRY = [
  {
    name: 'preview_calc',
    description: 'What-if просчёта без записи',
    tables: ['tkp_quick_sessions', 'estimates'],
    since: '2026-12-03'
  },
  {
    name: 'diff_customer_xlsx',
    description: 'Сверка xlsx заказчика с ДВ',
    tables: ['tkp_quick_sessions', 'documents'],
    since: '2026-12-03'
  },
  {
    name: 'get_permits',
    description: 'Допуски сотрудников',
    tables: ['employee_permits', 'permit_types', 'work_permit_requirements'],
    since: '2026-12-03'
  },
  {
    name: 'check_crew_ready',
    description: 'Готовность бригады по допускам',
    tables: ['employee_permits', 'work_permit_requirements', 'works'],
    since: '2026-12-03'
  },
  {
    name: 'get_call_summary',
    description: 'Саммари звонков',
    tables: ['call_history'],
    since: '2026-12-03'
  },
  {
    name: 'reserve_stock',
    description: 'Резерв склада на работу',
    tables: ['stock', 'stock_movements', 'products', 'works'],
    since: '2026-12-03'
  },
  {
    name: 'issue_stock',
    description: 'Выдача склада на работу',
    tables: ['stock', 'stock_movements', 'products', 'works'],
    since: '2026-12-03'
  }
];

async function resolveSession(db, args, sessionForArgs) {
  if (typeof sessionForArgs === 'function') {
    return sessionForArgs(db, args || {});
  }
  const uid = String((args && args.session_uid) || '').trim();
  if (uid) {
    const r = await db.query(
      `SELECT * FROM tkp_quick_sessions WHERE session_uid = $1 LIMIT 1`, [uid]
    );
    if (r.rows[0]) return { ok: true, sess: r.rows[0] };
  }
  const tid = Number(args && args.tender_id) || 0;
  if (tid) {
    const r = await db.query(
      `SELECT * FROM tkp_quick_sessions WHERE tender_id = $1
        ORDER BY updated_at DESC NULLS LAST, id DESC LIMIT 1`, [tid]
    );
    if (r.rows[0]) return { ok: true, sess: r.rows[0] };
  }
  return { ok: false, error: 'сессия не найдена' };
}

const HANDLERS = {
  async preview_calc(db, user, args, helpers) {
    const found = await resolveSession(db, args, helpers && helpers.sessionForArgs);
    if (!found.ok) return fail('NOT_FOUND', found.error || 'сессия не найдена');
    const sess = found.sess;
    const st = (sess.stage_state && typeof sess.stage_state === 'object') ? sess.stage_state : {};
    const calc = Object.assign({}, (st.calc && typeof st.calc === 'object') ? st.calc : {});
    const base = {
      crews: Number(calc.crews) || 1,
      work_days: Number(calc.work_days || calc.period_days) || 0,
      shifts_per_day: Number(calc.shifts_per_day) || 1,
      margin_pct: Number(calc.margin_pct != null ? calc.margin_pct : (st.finance && st.finance.margin_pct)) || 0
    };
    const a = args || {};
    const preview = {
      crews: a.crews != null ? Number(a.crews) : base.crews,
      work_days: a.work_days != null ? Number(a.work_days) : base.work_days,
      shifts_per_day: a.shifts_per_day != null ? Number(a.shifts_per_day) : base.shifts_per_day,
      margin_pct: a.margin_pct != null ? Number(a.margin_pct) : base.margin_pct
    };
    let baseTotal = Number(calc.total_no_vat || calc.price_no_vat || (st.finance && st.finance.total_no_vat)) || 0;
    if (!baseTotal && Array.isArray(st.positions)) {
      baseTotal = st.positions.reduce((s, p) => s + (Number(p.mh) || 0) * 1000, 0);
    }
    const crewRatio = (Number(preview.crews) || 1) / (Number(base.crews) || 1);
    const dayRatio = (Number(base.work_days) > 0 && Number(preview.work_days) > 0)
      ? (Number(preview.work_days) / Number(base.work_days)) : 1;
    const shiftRatio = (Number(preview.shifts_per_day) || 1) / (Number(base.shifts_per_day) || 1);
    let previewTotal = baseTotal * dayRatio * shiftRatio;
    if (Number(preview.margin_pct) !== Number(base.margin_pct) && Number(base.margin_pct) !== -100) {
      const baseMul = 1 + Number(base.margin_pct) / 100;
      const prevMul = 1 + Number(preview.margin_pct) / 100;
      if (baseMul) previewTotal = (previewTotal / baseMul) * prevMul;
    }
    // Больше звеньев при том же объёме — срок короче, деньги работ ≈ те же;
    // отражаем crew как ускорение (справочно), не умножая итог.
    const table = {
      type: 'table',
      columns: [
        { key: 'param', label: 'Параметр' },
        { key: 'base', label: 'Сейчас' },
        { key: 'preview', label: 'What-if' }
      ],
      rows: [
        { param: 'Звеньев', base: base.crews, preview: preview.crews },
        { param: 'Суток', base: base.work_days, preview: preview.work_days },
        { param: 'Смен/сутки', base: base.shifts_per_day, preview: preview.shifts_per_day },
        { param: 'Маржа %', base: base.margin_pct, preview: preview.margin_pct },
        { param: 'Итого без НДС (оценка)', base: Math.round(baseTotal), preview: Math.round(previewTotal) },
        { param: 'Отношение бригад (срок)', base: 1, preview: Math.round(crewRatio * 100) / 100 }
      ]
    };
    return JSON.stringify({
      ok: true,
      written: false,
      baseline: base,
      preview,
      totals: { base_no_vat: Math.round(baseTotal), preview_no_vat: Math.round(previewTotal) },
      table,
      message: 'What-if посчитан без записи. Чтобы применить — run_calc / edit_finance с подтверждением.'
    });
  },

  async diff_customer_xlsx(db, user, args, helpers) {
    const a = args || {};
    const found = await resolveSession(db, a, helpers && helpers.sessionForArgs);
    if (!found.ok) return fail('NOT_FOUND', found.error || 'сессия не найдена');
    const st = (found.sess.stage_state && typeof found.sess.stage_state === 'object')
      ? found.sess.stage_state : {};
    const positions = Array.isArray(st.positions) ? st.positions : [];
    if (!positions.length) {
      return fail('NOT_FOUND', 'в сессии нет ДВ — сначала run_analysis');
    }

    let buffer = null;
    let fname = String(a.path || '').trim();
    if (a.document_id) {
      const dr = await db.query(
        `SELECT original_name, stored_path, file_path FROM documents WHERE id = $1`,
        [Number(a.document_id)]
      );
      const d = dr.rows[0];
      if (!d) return fail('NOT_FOUND', 'документ #' + a.document_id + ' не найден');
      const p = d.stored_path || d.file_path;
      if (!p) return fail('FILE_IO', 'у документа нет файла на диске');
      try {
        buffer = await require('fs').promises.readFile(p);
        fname = d.original_name || path.basename(p);
      } catch (e) {
        return fail('FILE_IO', e.message || 'не прочитать документ');
      }
    } else if (fname) {
      const af = require('./agent-files');
      const uid = Number(user && user.id) || 0;
      try {
        const sp = af.safePath(uid, fname);
        buffer = await require('fs').promises.readFile(sp);
      } catch (e) {
        return fail('FILE_IO', e.message || 'файл агента не найден');
      }
    } else {
      return fail('NO_ARG', 'нужен path или document_id');
    }

    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    const ext = path.extname(fname).toLowerCase();
    try {
      if (ext === '.csv') {
        const text = buffer.toString('utf8');
        const ws = wb.addWorksheet('CSV');
        text.split(/\r?\n/).forEach((line, i) => {
          if (!line.trim()) return;
          ws.addRow(line.split(/;|,|\t/));
        });
      } else {
        await wb.xlsx.load(buffer);
      }
    } catch (e) {
      return fail('CONVERTER', 'не разобрать файл: ' + (e.message || 'ошибка'));
    }

    const cust = [];
    wb.eachSheet((ws) => {
      ws.eachRow((row, rn) => {
        if (rn === 1) return;
        const name = String(row.getCell(1).text || row.getCell(2).text || '').trim();
        if (!name || /наименов|работ|№/i.test(name)) return;
        const qtyCell = row.getCell(3).value != null ? row.getCell(3) : row.getCell(4);
        const unitCell = row.getCell(4).value != null ? row.getCell(4) : row.getCell(5);
        const qty = Number(qtyCell && (qtyCell.result != null ? qtyCell.result : qtyCell.value)) || 0;
        const unit = String((unitCell && unitCell.text) || '').trim();
        cust.push({ name, qty, unit });
      });
    });

    function norm(s) {
      return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    }
    const ourBy = new Map();
    positions.forEach((p) => {
      ourBy.set(norm(p.name), p);
    });
    const custBy = new Map();
    cust.forEach((c) => {
      const k = norm(c.name);
      if (!custBy.has(k)) custBy.set(k, c);
    });

    const rows = [];
    for (const [k, c] of custBy) {
      const o = ourBy.get(k);
      if (!o) {
        rows.push({
          status: 'extra', name: c.name, customer_qty: c.qty, our_qty: '',
          unit_customer: c.unit, unit_ours: ''
        });
        continue;
      }
      const ourQty = Number(o.volume) || 0;
      const ourUnit = String(o.unit || '');
      let status = 'ok';
      if (ourUnit && c.unit && norm(ourUnit) !== norm(c.unit)) status = 'unit_mismatch';
      else if (Math.abs(ourQty - c.qty) > 0.01) status = 'volume_mismatch';
      rows.push({
        status, name: c.name, customer_qty: c.qty, our_qty: ourQty,
        unit_customer: c.unit, unit_ours: ourUnit
      });
      ourBy.delete(k);
    }
    for (const [, o] of ourBy) {
      rows.push({
        status: 'missing', name: o.name, customer_qty: '', our_qty: Number(o.volume) || 0,
        unit_customer: '', unit_ours: o.unit || ''
      });
    }

    return JSON.stringify({
      ok: true,
      file: fname,
      compared: rows.length,
      table: {
        type: 'table',
        columns: [
          { key: 'status', label: 'Статус' },
          { key: 'name', label: 'Наименование' },
          { key: 'customer_qty', label: 'У заказчика' },
          { key: 'our_qty', label: 'В ДВ' },
          { key: 'unit_customer', label: 'Ед. заказчика' },
          { key: 'unit_ours', label: 'Ед. ДВ' }
        ],
        rows
      },
      message: 'Сверка: ' + rows.length + ' строк (extra/missing/mismatch/ok)'
    });
  },

  async get_permits(db, user, args) {
    const a = args || {};
    const limit = Math.min(50, Math.max(1, Number(a.limit) || 30));
    const params = [];
    let sql = `
      SELECT ep.id, ep.employee_id, u.full_name, pt.name AS permit_type,
             ep.number, ep.issued_at, ep.expires_at, ep.status
        FROM employee_permits ep
        LEFT JOIN users u ON u.id = ep.employee_id
        LEFT JOIN permit_types pt ON pt.id = ep.type_id
       WHERE 1=1`;
    if (a.employee_id) {
      params.push(Number(a.employee_id));
      sql += ` AND ep.employee_id = $${params.length}`;
    }
    if (a.work_id) {
      params.push(Number(a.work_id));
      sql += ` AND ep.type_id IN (
        SELECT permit_type_id FROM work_permit_requirements WHERE work_id = $${params.length})`;
    }
    params.push(limit);
    sql += ` ORDER BY ep.expires_at NULLS LAST LIMIT $${params.length}`;
    try {
      const r = await db.query(sql, params);
      const rows = r.rows || [];
      return JSON.stringify({
        ok: true,
        count: rows.length,
        table: {
          type: 'table',
          columns: [
            { key: 'full_name', label: 'Сотрудник' },
            { key: 'permit_type', label: 'Допуск' },
            { key: 'number', label: '№' },
            { key: 'expires_at', label: 'До' },
            { key: 'status', label: 'Статус' }
          ],
          rows: rows.map((x) => ({
            full_name: x.full_name || ('#' + x.employee_id),
            permit_type: x.permit_type || '—',
            number: x.number || '—',
            expires_at: x.expires_at ? String(x.expires_at).slice(0, 10) : '—',
            status: x.status || '—'
          }))
        },
        message: rows.length ? ('Найдено допусков: ' + rows.length) : 'Допусков по фильтру нет'
      });
    } catch (e) {
      return fail('DB_QUERY', e.message || 'не прочитать допуски');
    }
  },

  async check_crew_ready(db, user, args) {
    const workId = Number(args && args.work_id) || 0;
    if (!workId) return fail('NO_ARG', 'нужен work_id');
    try {
      const req = await db.query(
        `SELECT wpr.permit_type_id, pt.name
           FROM work_permit_requirements wpr
           LEFT JOIN permit_types pt ON pt.id = wpr.permit_type_id
          WHERE wpr.work_id = $1`, [workId]
      );
      const needed = req.rows || [];
      if (!needed.length) {
        return JSON.stringify({
          ok: true, ready: true, work_id: workId,
          message: 'Для работы нет требований по допускам в work_permit_requirements'
        });
      }
      const crew = await db.query(
        `SELECT DISTINCT we.employee_id, u.full_name
           FROM work_employees we
           LEFT JOIN users u ON u.id = we.employee_id
          WHERE we.work_id = $1`, [workId]
      ).catch(() => ({ rows: [] }));
      let people = crew.rows || [];
      if (!people.length) {
        const alt = await db.query(
          `SELECT id AS employee_id, full_name FROM users WHERE id IN (
             SELECT DISTINCT employee_id FROM timesheet_entries WHERE work_id = $1 LIMIT 50
           )`, [workId]
        ).catch(() => ({ rows: [] }));
        people = alt.rows || [];
      }
      const gaps = [];
      for (const p of people) {
        for (const n of needed) {
          const ok = await db.query(
            `SELECT 1 FROM employee_permits
              WHERE employee_id = $1 AND type_id = $2
                AND (expires_at IS NULL OR expires_at >= CURRENT_DATE)
                AND COALESCE(status,'active') NOT IN ('revoked','expired')
              LIMIT 1`,
            [p.employee_id, n.permit_type_id]
          );
          if (!ok.rows.length) {
            gaps.push({
              employee: p.full_name || ('#' + p.employee_id),
              missing: n.name || ('type ' + n.permit_type_id)
            });
          }
        }
      }
      return JSON.stringify({
        ok: true,
        ready: gaps.length === 0,
        work_id: workId,
        required: needed.map((n) => n.name || n.permit_type_id),
        crew_size: people.length,
        gaps,
        table: {
          type: 'table',
          columns: [
            { key: 'employee', label: 'Сотрудник' },
            { key: 'missing', label: 'Нет допуска' }
          ],
          rows: gaps
        },
        message: gaps.length
          ? ('Не готовы: ' + gaps.length + ' пробелов по допускам')
          : 'Бригада закрывает все требуемые допуски'
      });
    } catch (e) {
      return fail('DB_QUERY', e.message || 'не проверить готовность');
    }
  },

  async get_call_summary(db, user, args) {
    const a = args || {};
    let inn = String(a.inn || '').replace(/\D/g, '');
    if (!inn && a.tender_id) {
      const t = await db.query(
        `SELECT c.inn FROM tenders t
           LEFT JOIN customers c ON c.id = t.customer_id
          WHERE t.id = $1`, [Number(a.tender_id)]
      );
      inn = String((t.rows[0] && t.rows[0].inn) || '').replace(/\D/g, '');
    }
    if (!inn && a.work_id) {
      const w = await db.query(
        `SELECT c.inn FROM works w
           LEFT JOIN customers c ON c.id = w.customer_id
          WHERE w.id = $1`, [Number(a.work_id)]
      );
      inn = String((w.rows[0] && w.rows[0].inn) || '').replace(/\D/g, '');
    }
    if (!inn) return fail('NO_ARG', 'нужен inn или tender_id/work_id с заказчиком');
    const limit = Math.min(40, Math.max(1, Number(a.limit) || 15));
    try {
      const r = await db.query(
        `SELECT id, call_date, direction, duration_sec, transcript, summary, phone
           FROM call_history
          WHERE client_inn = $1
          ORDER BY call_date DESC NULLS LAST
          LIMIT $2`,
        [inn, limit]
      );
      const rows = r.rows || [];
      const tableRows = rows.map((c) => ({
        date: c.call_date ? String(c.call_date).slice(0, 16) : '—',
        direction: c.direction || '—',
        duration: c.duration_sec != null ? String(c.duration_sec) + ' с' : '—',
        summary: String(c.summary || c.transcript || '').replace(/\s+/g, ' ').slice(0, 160)
      }));
      return JSON.stringify({
        ok: true,
        inn,
        count: rows.length,
        table: {
          type: 'table',
          columns: [
            { key: 'date', label: 'Дата' },
            { key: 'direction', label: 'Напр.' },
            { key: 'duration', label: 'Длит.' },
            { key: 'summary', label: 'Суть' }
          ],
          rows: tableRows
        },
        message: rows.length
          ? ('Звонков по ИНН ' + inn + ': ' + rows.length)
          : ('Звонков по ИНН ' + inn + ' не найдено')
      });
    } catch (e) {
      return fail('DB_QUERY', e.message || 'не прочитать call_history');
    }
  },

  async reserve_stock(db, user, args) {
    return stockMove(db, user, args, 'reserve');
  },
  async issue_stock(db, user, args) {
    return stockMove(db, user, args, 'issue');
  }
};

async function stockMove(db, user, args, kind) {
  const a = args || {};
  const workId = Number(a.work_id) || 0;
  const productId = Number(a.product_id) || 0;
  const qty = Number(a.qty);
  if (!workId) return fail('NO_ARG', 'нужен work_id');
  if (!productId) return fail('NO_ARG', 'нужен product_id');
  if (!Number.isFinite(qty) || qty <= 0) return fail('NO_ARG', 'qty должно быть > 0');

  try {
    const w = await db.query(`SELECT id FROM works WHERE id = $1`, [workId]);
    if (!w.rows[0]) return fail('NOT_FOUND', 'работа #' + workId + ' не найдена');
    const p = await db.query(`SELECT id, name, unit FROM products WHERE id = $1`, [productId]);
    if (!p.rows[0]) return fail('NOT_FOUND', 'товар #' + productId + ' не найден');

    const stock = await db.query(
      `SELECT COALESCE(SUM(qty),0)::float AS qty FROM stock WHERE product_id = $1`,
      [productId]
    );
    const have = Number(stock.rows[0] && stock.rows[0].qty) || 0;
    if (kind === 'issue' && have < qty) {
      return fail('CONFLICT', 'на складе ' + have + ', нужно ' + qty);
    }

    // Движение: пробуем stock_movements; если схемы нет — честный отказ.
    const note = String(a.note || (kind === 'reserve' ? 'резерв Мимир' : 'выдача Мимир')).slice(0, 200);
    try {
      await db.query(
        `INSERT INTO stock_movements (product_id, work_id, qty, movement_type, note, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,NOW())`,
        [productId, workId, qty, kind, note, Number(user && user.id) || null]
      );
    } catch (e1) {
      // Упрощённый fallback без created_by
      try {
        await db.query(
          `INSERT INTO stock_movements (product_id, work_id, qty, type, comment, created_at)
           VALUES ($1,$2,$3,$4,$5,NOW())`,
          [productId, workId, qty, kind, note]
        );
      } catch (e2) {
        return fail('DB_SCHEMA', 'stock_movements: ' + (e2.message || e1.message));
      }
    }

    if (kind === 'issue') {
      try {
        await db.query(
          `UPDATE stock SET qty = qty - $1 WHERE product_id = $2 AND qty >= $1`,
          [qty, productId]
        );
      } catch (_) { /* остаток может жить в другом контуре */ }
    }

    return JSON.stringify({
      ok: true,
      action: kind,
      work_id: workId,
      product_id: productId,
      product: p.rows[0].name,
      qty,
      unit: p.rows[0].unit || '',
      message: (kind === 'reserve' ? 'Резерв' : 'Выдача')
        + ': ' + qty + ' «' + p.rows[0].name + '» на работу #' + workId
    });
  } catch (e) {
    return fail('DB_QUERY', e.message || 'склад недоступен');
  }
}

module.exports = {
  EXTRA_DEFS,
  EXTRA_WRITE,
  EXTRA_REGISTRY,
  HANDLERS
};
