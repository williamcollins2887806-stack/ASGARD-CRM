'use strict';

/**
 * API учёта часов офиса по СКУД.
 * Prefix: /api/office-attendance
 *
 * Чтение: ADMIN, DIRECTORS, OFFICE_MANAGER, HR, HR_MANAGER, HEAD_PM, HEAD_TO,
 *         BUH (нужен для начисления), плюс любой сотрудник по СЕБЕ (/me).
 * Запись: ADMIN, DIRECTORS, OFFICE_MANAGER.
 *
 * Ручная загрузка файла здесь — аварийный путь. Рабочий режим: письмо на ящик
 * CRM → src/services/skud-mail-intake.js, страховка — skud-mail-cron.js.
 */

const officeHours = require('../services/office-hours');
const skudImport = require('../services/skud-import');
const skudPeople = require('../services/skud-people');
const skudXls = require('../services/skud-xls');
const crmActivity = require('../services/crm-activity');
const { hhmmWallClock, wallClockStamp, isoFromWallClock } = require('../lib/msk');

const DIRECTOR_ROLES = ['DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
// «DIRECTOR» без суффикса — живая роль в проде (Андросов и др.). Без неё
// /month уходил в scope=self → сетка без чужих об/км из табеля (23.11.2026).
const READ_ROLES = [
  'ADMIN', 'DIRECTOR', ...DIRECTOR_ROLES, 'OFFICE_MANAGER',
  'HR', 'HR_MANAGER', 'HEAD_PM', 'HEAD_TO', 'BUH', 'CHIEF_ENGINEER'
];
const WRITE_ROLES = ['ADMIN', 'DIRECTOR', ...DIRECTOR_ROLES, 'OFFICE_MANAGER'];
const REPORTS_ROLES = ['ADMIN', 'DIRECTOR', ...DIRECTOR_ROLES, 'OFFICE_MANAGER', 'HR', 'HR_MANAGER', 'BUH'];
const VIEW_OTHERS_DAY_ROLES = [
  'ADMIN', 'DIRECTOR', ...DIRECTOR_ROLES, 'OFFICE_MANAGER', 'HR', 'HR_MANAGER',
  'HEAD_PM', 'HEAD_TO', 'BUH', 'CHIEF_ENGINEER'
];

/** Полный обзор чужих часов (дашборд компании). Остальные роли — только себя. */
function canReadAllHours(role) {
  return READ_ROLES.includes(role);
}

function pad2(n) { return String(n).padStart(2, '0'); }

/** Минуты → часы с одним знаком: 475 → 7.9. */
function h(minutes) {
  return Math.round((Number(minutes) || 0) / 6) / 10;
}

/** Минуты → «7:55». */
function hm(minutes) {
  const m = Math.max(0, Math.round(Number(minutes) || 0));
  return `${Math.floor(m / 60)}:${pad2(m % 60)}`;
}

module.exports = async function (fastify, options) {
  const db = fastify.db;

  // ───────────────────────────────────────────────────────────────────
  // POST /import — ручная (аварийная) загрузка файла отчёта
  // ───────────────────────────────────────────────────────────────────
  fastify.post('/import', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    let data;
    try {
      data = await request.file();
    } catch (e) {
      return reply.code(400).send({ error: 'file_required', message: 'Загрузите файл отчёта (.xls/.xlsx/.zip)' });
    }
    if (!data) {
      return reply.code(400).send({ error: 'file_required', message: 'Загрузите файл отчёта (.xls/.xlsx/.zip)' });
    }

    const allowOverlap = String(request.query.allow_overlap || '') === '1';
    let buffer;
    try {
      buffer = await data.toBuffer();
    } catch (e) {
      return reply.code(400).send({ error: 'file_too_large', message: 'Не удалось прочитать файл: ' + e.message });
    }

    try {
      const result = await skudImport.importSkudReport(db, {
        buffer,
        filename: data.filename,
        source: 'manual',
        importedBy: request.user.id,
        allowPeriodOverlap: allowOverlap
      });
      if (result.skipped) {
        return reply.code(409).send({
          error: result.skipped,
          message: result.message,
          import_id: result.importId,
          period: result.periodFrom ? { from: result.periodFrom, to: result.periodTo } : null,
          conflict_period: result.conflictPeriod || null
        });
      }
      return { ok: true, ...result };
    } catch (e) {
      if (e instanceof skudImport.ImportError) {
        return reply.code(e.statusCode || 400).send({ error: e.code, message: e.message });
      }
      request.log.error(e);
      return reply.code(500).send({ error: 'import_failed', message: e.message });
    }
  });

  // ───────────────────────────────────────────────────────────────────
  // GET /imports — история импортов
  // ───────────────────────────────────────────────────────────────────
  fastify.get('/imports', {
    preHandler: [fastify.requireRoles(READ_ROLES)]
  }, async (request) => {
    const limit = Math.min(200, Math.max(1, parseInt(request.query.limit || '50', 10) || 50));
    const { rows } = await db.query(
      `SELECT si.id, si.period_from::text AS period_from, si.period_to::text AS period_to,
              si.file_name, si.sha256, si.rows_total, si.rows_used,
              si.people_total, si.people_mapped, si.unmatched_json,
              si.source, si.email_id, si.imported_by,
              si.imported_at, si.deleted_at,
              u.name AS imported_by_name
         FROM skud_imports si
         LEFT JOIN users u ON u.id = si.imported_by
        ORDER BY si.id DESC LIMIT $1`,
      [limit]
    );
    return {
      ok: true,
      imports: rows.map((r) => ({
        ...r,
        unmatched: r.unmatched_json || [],
        unmatched_json: undefined
      }))
    };
  });

  // ───────────────────────────────────────────────────────────────────
  // DELETE /imports/:id — откат импорта
  // ───────────────────────────────────────────────────────────────────
  fastify.delete('/imports/:id', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'bad_id' });
    try {
      const res = await skudImport.revertImport(db, id, request.user.id);
      return { ok: true, ...res };
    } catch (e) {
      if (e instanceof skudImport.ImportError) {
        return reply.code(e.statusCode || 400).send({ error: e.code, message: e.message });
      }
      request.log.error(e);
      return reply.code(500).send({ error: 'revert_failed', message: e.message });
    }
  });

  // ───────────────────────────────────────────────────────────────────
  // GET /day?staff_id&date — раскрытие дня: проходы, интервалы, часы СРМ
  // РП/обычный сотрудник — только свой день; полный доступ — READ_ROLES.
  // ───────────────────────────────────────────────────────────────────
  fastify.get('/day', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const staffId = parseInt(request.query.staff_id, 10);
    const date = String(request.query.date || '').slice(0, 10);
    if (!Number.isFinite(staffId) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return reply.code(400).send({ error: 'staff_id и date обязательны' });
    }

    const settings = await officeHours.loadSettings(db);
    const { rows: st } = await db.query(
      `SELECT s.id AS staff_id, s.user_id, COALESCE(NULLIF(btrim(u.name),''), s.name) AS name,
              u.role, s.name AS staff_name
         FROM staff s LEFT JOIN users u ON u.id = s.user_id
        WHERE s.id = $1`,
      [staffId]
    );
    if (!st.length) return reply.code(404).send({ error: 'staff_not_found' });
    const staff = st[0];
    if (!canReadAllHours(request.user.role) && Number(staff.user_id) !== Number(request.user.id)) {
      return reply.code(403).send({
        error: 'forbidden',
        message: 'Смотреть чужие дни может только руководитель или офис-менеджер'
      });
    }

    const { rows: hoursRows } = await db.query(
      `SELECT office_minutes, open_ended, skud_missing, first_in, last_out, segments,
              manual_minutes, manual_reason, import_id
         FROM office_hours_daily WHERE staff_id = $1 AND date = $2::date`,
      [staffId, date]
    );
    const day = hoursRows[0] || null;

    const { rows: planRows } = await db.query(
      `SELECT status_code, note, updated_at FROM staff_plan
        WHERE staff_id = $1 AND date = $2::date ORDER BY id DESC LIMIT 1`,
      [staffId, date]
    );
    const plan = planRows[0] || null;

    const { rows: punches } = await db.query(
      `SELECT to_char(ts,'HH24:MI:SS') AS time, direction, event, device
         FROM skud_punches sp
         JOIN skud_imports si ON si.id = sp.import_id AND si.deleted_at IS NULL
        WHERE sp.raw_person IN (
                SELECT raw_name FROM skud_person_map WHERE staff_id = $1 AND matched_by <> 'skip'
              )
          AND sp.date = $2::date
        ORDER BY sp.ts`,
      [staffId, date]
    );

    const { rows: flags } = await db.query(
      `SELECT id, reason, prev_status, new_status, resolved_at, resolved_status,
              resolved_comment, created_at
         FROM office_presence_flags WHERE staff_id = $1 AND date = $2::date`,
      [staffId, date]
    );

    const crm = await officeHours.crmMinutesForDay(db, staff.user_id, date, settings);
    const calendar = await officeHours.loadCalendar(db, date, date);
    const norm = officeHours.dayNormMinutes(date, calendar, settings, staffId);

    const officeMinutes = day && day.manual_minutes != null
      ? Number(day.manual_minutes)
      : Number(day ? day.office_minutes : 0);
    let officeSegments = [];
    if (day && day.segments) {
      try {
        officeSegments = typeof day.segments === 'string' ? JSON.parse(day.segments) : day.segments;
      } catch (_) { officeSegments = []; }
    }

    const credit = officeHours.creditDay({
      date,
      statusCode: plan ? plan.status_code : null,
      officeMinutes,
      crmMinutes: crm.minutes,
      crmSessions: crm.sessions || [],
      officeSegments,
      crmHasData: crm.hasData,
      skudMissing: !day,
      crmActivitySince: settings.crm_activity_since,
      normMinutes: norm
    });

    return {
      ok: true,
      date,
      staff: {
        staff_id: staff.staff_id,
        user_id: staff.user_id,
        name: staff.name || staff.staff_name,
        role: staff.role || ''
      },
      status: plan ? plan.status_code : null,
      status_note: plan ? plan.note : null,
      norm_minutes: norm,
      norm_text: hm(norm),
      office_minutes: officeMinutes,
      office_text: hm(officeMinutes),
      manual: day && day.manual_minutes != null
        ? { minutes: day.manual_minutes, reason: day.manual_reason }
        : null,
      open_ended: !!(day && day.open_ended),
      skud_missing: !day,
      segments: day ? (day.segments || []) : [],
      punches: punches.map((p) => ({
        ...p,
        device_raw: p.device || '',
        device: skudXls.friendlyDeviceLabel(p.device)
      })),
      crm: { minutes: crm.minutes, text: hm(crm.minutes), sessions: crm.sessions, has_data: crm.hasData },
      credit,
      flags
    };
  });

  // ───────────────────────────────────────────────────────────────────
  // GET /month?year&month — дашборд графика офиса
  // Админ/директор/ОМ/HR… — вся компания.
  // РП и остальные — только СВОЯ строка + личный дашборд (scope=self).
  // Иначе РП получал 403 и в графике не было ни цифр, ни дашборда.
  // ───────────────────────────────────────────────────────────────────
  fastify.get('/month', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    // Месяц по умолчанию — из МОСКОВСКОЙ даты, а не из локальной зоны процесса.
    // Иначе в первые часы после смены месяца «неделя» уходила в чужой месяц
    // (верификатор 03.11.2026, P3-3).
    const todayIsoMsk = officeHours.isoOf(new Date());
    const year = parseInt(request.query.year || todayIsoMsk.slice(0, 4), 10);
    const month = parseInt(request.query.month || todayIsoMsk.slice(5, 7), 10);
    if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) {
      return reply.code(400).send({ error: 'bad_year_month' });
    }

    const fullAccess = canReadAllHours(request.user && request.user.role);
    const range = officeHours.monthRange(year, month);
    const settings = await officeHours.loadSettings(db);
    const calendar = await officeHours.loadCalendar(db, range.from, range.to);
    // Текущая дата (МСК) — объявлена ДО цикла: внутри people.map она нужна,
    // чтобы сегодняшний день не судился нормой. Раньше стояла ниже, и
    // summarizeDays(days, { currentIso: todayIso }) падал в TDZ
    // (ReferenceError: Cannot access 'todayIso' before initialization → 500).
    const todayIso = officeHours.isoOf(new Date());

    // Кто в графике офиса. «ТЕСТ ТЕСТ» и битые staff без users — наружу не пускаем
    // (регистр важен: LOWER('ТЕСТ…') = 'тест…', startsWith на фронте раньше не ловил).
    const { rows: staffAll } = await db.query(`
      SELECT s.id AS staff_id, s.user_id,
             COALESCE(NULLIF(btrim(u.name), ''), s.name) AS name,
             u.role
        FROM staff s
        LEFT JOIN users u ON u.id = s.user_id
       WHERE COALESCE(s.is_active, true) = true
         AND LOWER(COALESCE(NULLIF(btrim(u.name), ''), s.name, '')) NOT LIKE 'тест%'
         AND LOWER(COALESCE(NULLIF(btrim(u.name), ''), s.name, '')) NOT LIKE 'test%'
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
       ORDER BY COALESCE(NULLIF(btrim(u.name), ''), s.name)`);
    // Сетка графика офиса рисует ВСЕХ. Часы/СРМ — только себе (или всем при
    // fullAccess). Раньше при scope=self people[] содержал одного → чужие
    // day→об / travel→км из табеля не доезжали до ячеек (Трухин, 23.11.2026).
    const myUidEarly = Number(request.user && request.user.id);
    const hoursAllowedUids = new Set();
    if (fullAccess) {
      staffAll.forEach((s) => {
        if (s.user_id) hoursAllowedUids.add(Number(s.user_id));
      });
    } else if (Number.isFinite(myUidEarly)) {
      hoursAllowedUids.add(myUidEarly);
    }
    const staffRows = staffAll;

    const { rows: planRows } = await db.query(
      `SELECT DISTINCT ON (staff_id, date) staff_id, date::text AS date, status_code
         FROM staff_plan
        WHERE date >= $1::date AND date <= $2::date
          AND status_code IS NOT NULL AND btrim(status_code) <> ''
        ORDER BY staff_id, date, id DESC`,
      [range.from, range.to]
    );
    const planMap = new Map();
    planRows.forEach((r) => planMap.set(`${r.staff_id}|${String(r.date).slice(0, 10)}`, r.status_code));

    const { rows: hoursRows } = await db.query(
      `SELECT staff_id, date::text AS date, office_minutes, open_ended, skud_missing,
              manual_minutes, segments
         FROM office_hours_daily
        WHERE date >= $1::date AND date <= $2::date`,
      [range.from, range.to]
    );
    const hoursMap = new Map();
    hoursRows.forEach((r) => hoursMap.set(`${r.staff_id}|${String(r.date).slice(0, 10)}`, r));

    // Табель — для ВСЕХ в сетке (это не часы, а коды смен/дороги).
    const allUserIds = staffAll.map((s) => s.user_id).filter(Boolean);
    const tabelMap = await loadTabelMarks(db, allUserIds, range.from, range.to);

    // СРМ/часы — только тем, кому роль разрешает видеть минуты.
    const hoursUserIds = fullAccess
      ? allUserIds
      : allUserIds.filter((id) => hoursAllowedUids.has(Number(id)));
    const crmMap = await loadCrmMonth(db, hoursUserIds, range.from, range.to, settings);

    const { rows: flagRows } = await db.query(
      `SELECT staff_id, COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE resolved_at IS NULL)::int AS open
         FROM office_presence_flags
        WHERE date >= $1::date AND date <= $2::date
        GROUP BY staff_id`,
      [range.from, range.to]
    );
    const flagMap = new Map(flagRows.map((r) => [r.staff_id, { total: r.total, open: r.open }]));

    const people = staffRows.map((s) => {
      const allowHours = fullAccess || (s.user_id && hoursAllowedUids.has(Number(s.user_id)));
      const days = [];
      let iso = range.from;
      while (iso <= range.to) {
        const key = `${s.staff_id}|${iso}`;
        // График главнее табеля: табель подставляется только в ПУСТОЙ день.
        const planOwn = planMap.get(key) || null;
        const tabelCode = s.user_id ? (tabelMap.get(`${s.user_id}|${iso}`) || null) : null;
        const plan = planOwn || tabelCode;
        const planSource = planOwn ? 'schedule' : (tabelCode ? 'tabel' : null);

        if (!allowHours) {
          // Чужие минуты не отдаём. Статус (в т.ч. из табеля) — да: сетка без него пустая.
          days.push({
            date: iso,
            status: plan,
            status_source: planSource,
            norm_minutes: 0,
            office_minutes: 0,
            crm_minutes: 0,
            crm_remote_minutes: 0,
            baseline_minutes: 0,
            credited_minutes: 0,
            source: 'status_only',
            counts_in_norm: false,
            warn: null,
            open_ended: false,
            skud_missing: true,
            has_crm_data: false
          });
          iso = officeHours.addDays(iso, 1);
          continue;
        }

        const hr = hoursMap.get(key) || null;
        const crmDay = s.user_id
          ? (crmMap.get(`${s.user_id}|${iso}`) || { minutes: 0, hasData: false, sessions: [] })
          : { minutes: 0, hasData: false, sessions: [] };
        const officeMinutes = hr && hr.manual_minutes != null ? Number(hr.manual_minutes) : Number(hr ? hr.office_minutes : 0);
        const officeSegments = parseSegments(hr && hr.segments);
        const norm = officeHours.dayNormMinutes(iso, calendar, settings, s.staff_id);
        const credit = officeHours.creditDay({
          date: iso,
          statusCode: plan,
          officeMinutes,
          crmMinutes: crmDay.minutes,
          crmSessions: crmDay.sessions || [],
          officeSegments,
          crmHasData: crmDay.hasData,
          skudMissing: !hr,
          crmActivitySince: settings.crm_activity_since,
          normMinutes: norm
        });
        days.push({
          ...credit,
          open_ended: !!(hr && hr.open_ended),
          skud_missing: !hr,
          has_crm_data: crmDay.hasData,
          // Откуда взялся статус: свой в графике или подставлен из табеля.
          status_source: planSource
        });
        iso = officeHours.addDays(iso, 1);
      }
      const flags = allowHours
        ? (flagMap.get(s.staff_id) || { total: 0, open: 0 })
        : { total: 0, open: 0 };
      return {
        staff_id: s.staff_id,
        user_id: s.user_id,
        name: s.name,
        role: s.role || '',
        days,
        month: allowHours
          ? officeHours.summarizeDays(days, { currentIso: todayIso })
          : {
              norm_minutes: 0, credited_minutes: 0, office_minutes: 0,
              crm_minutes: 0, delta_minutes: 0
            },
        flags,
        hours_visible: allowHours
      };
    });

    // Итоги: при scope=self — только свои часы; при company — все с минутами.
    const peopleForTotals = people.filter((p) => p.hours_visible !== false);
    const company = peopleForTotals.reduce((acc, p) => {
      acc.norm_minutes += p.month.norm_minutes;
      acc.credited_minutes += p.month.credited_minutes;
      acc.office_minutes += p.month.office_minutes;
      acc.crm_minutes += p.month.crm_minutes;
      acc.delta_minutes += p.month.delta_minutes;
      acc.flags_total += p.flags.total;
      acc.flags_open += p.flags.open;
      return acc;
    }, {
      norm_minutes: 0, credited_minutes: 0, office_minutes: 0,
      crm_minutes: 0, delta_minutes: 0, flags_total: 0, flags_open: 0
    });

    // Текущая неделя — отдельным блоком (заказчик просил «за неделю»).
    const monday = officeHours.mondayOf(todayIso);
    const weekDays = [];
    for (let i = 0; i < 7; i++) {
      const iso = officeHours.addDays(monday, i);
      if (iso > range.to || iso < range.from) continue;
      weekDays.push(iso);
    }
    const week = peopleForTotals.reduce((acc, p) => {
      const wd = p.days.filter((d) => weekDays.includes(d.date));
      if (!wd.length) return acc;
      const s = officeHours.summarizeDays(wd, { currentIso: todayIso });
      acc.norm_minutes += s.norm_minutes;
      acc.credited_minutes += s.credited_minutes;
      acc.office_minutes += s.office_minutes;
      acc.crm_minutes += s.crm_minutes;
      acc.delta_minutes += s.delta_minutes;
      return acc;
    }, { norm_minutes: 0, credited_minutes: 0, office_minutes: 0, crm_minutes: 0, delta_minutes: 0 });

    // Личный блок — всегда, даже у админа/директора с полным обзором.
    // Иначе непонятно: цифры сверху — «по всем» или «по мне».
    const myUid = Number(request.user && request.user.id);
    let mePerson = people.find((p) => Number(p.user_id) === myUid) || null;
    if (!mePerson && fullAccess && Number.isFinite(myUid)) {
      // Админ часто исключён из staff-выборки (роль ADMIN) — ищем отдельно.
      const { rows: myStaff } = await db.query(
        `SELECT s.id AS staff_id, s.user_id,
                COALESCE(NULLIF(btrim(u.name), ''), s.name) AS name, u.role
           FROM staff s LEFT JOIN users u ON u.id = s.user_id
          WHERE s.user_id = $1
          ORDER BY s.id LIMIT 1`,
        [myUid]
      );
      if (myStaff.length) {
        const s = myStaff[0];
        const myCrm = s.user_id
          ? await loadCrmMonth(db, [s.user_id], range.from, range.to, settings)
          : new Map();
        const myTabel = s.user_id
          ? await loadTabelMarks(db, [s.user_id], range.from, range.to)
          : new Map();
        const days = [];
        let iso = range.from;
        while (iso <= range.to) {
          const key = `${s.staff_id}|${iso}`;
          // График главнее: табель подставляется только в пустой день.
          const planOwn = planMap.get(key) || null;
          const tabelCode = s.user_id ? (myTabel.get(`${s.user_id}|${iso}`) || null) : null;
          const plan = planOwn || tabelCode;
          const hr = hoursMap.get(key) || null;
          const crmDay = s.user_id
            ? (myCrm.get(`${s.user_id}|${iso}`) || { minutes: 0, hasData: false, sessions: [] })
            : { minutes: 0, hasData: false, sessions: [] };
          const officeMinutes = hr && hr.manual_minutes != null
            ? Number(hr.manual_minutes)
            : Number(hr ? hr.office_minutes : 0);
          const norm = officeHours.dayNormMinutes(iso, calendar, settings, s.staff_id);
          const credit = officeHours.creditDay({
            date: iso,
            statusCode: plan,
            officeMinutes,
            crmMinutes: crmDay.minutes,
            crmSessions: crmDay.sessions || [],
            officeSegments: parseSegments(hr && hr.segments),
            crmHasData: crmDay.hasData,
            skudMissing: !hr,
            crmActivitySince: settings.crm_activity_since,
            normMinutes: norm
          });
          days.push({
            ...credit,
            open_ended: !!(hr && hr.open_ended),
            skud_missing: !hr,
            has_crm_data: crmDay.hasData
          });
          iso = officeHours.addDays(iso, 1);
        }
        mePerson = {
          staff_id: s.staff_id,
          user_id: s.user_id,
          name: s.name,
          role: s.role || '',
          days,
          month: officeHours.summarizeDays(days, { currentIso: todayIso }),
          flags: flagMap.get(s.staff_id) || { total: 0, open: 0 }
        };
      }
    }
    const meMonth = mePerson ? mePerson.month : {
      norm_minutes: 0, credited_minutes: 0, office_minutes: 0, crm_minutes: 0, delta_minutes: 0
    };
    const meWeekDays = mePerson
      ? mePerson.days.filter((d) => weekDays.includes(d.date))
      : [];
    const meWeek = meWeekDays.length
      ? officeHours.summarizeDays(meWeekDays, { currentIso: todayIso })
      : { norm_minutes: 0, credited_minutes: 0, office_minutes: 0, crm_minutes: 0, delta_minutes: 0 };

    const packHours = (obj) => ({
      ...obj,
      norm_hours: h(obj.norm_minutes),
      credited_hours: h(obj.credited_minutes),
      delta_hours: h(obj.delta_minutes),
      office_hours: h(obj.office_minutes),
      crm_hours: h(obj.crm_minutes)
    });

    return {
      ok: true,
      // company = все, кого видит роль; self = только я (РП и др.)
      scope: fullAccess ? 'company' : 'self',
      year, month,
      period: range,
      settings: {
        norm_hours_per_day: settings.norm_hours_per_day,
        norm_hours_per_week: settings.norm_hours_per_week,
        crm_activity_since: settings.crm_activity_since,
        merge_gap_min: settings.merge_gap_min,
        crm_session_gap_min: settings.crm_session_gap_min
      },
      // Всегда личные цифры текущего пользователя
      me: {
        staff_id: mePerson ? mePerson.staff_id : null,
        name: mePerson ? mePerson.name : null,
        month: packHours(meMonth),
        week: {
          from: weekDays[0] || null,
          to: weekDays[weekDays.length - 1] || null,
          ...packHours(meWeek)
        },
        flags: mePerson ? mePerson.flags : { total: 0, open: 0 }
      },
      week: {
        from: weekDays[0] || null,
        to: weekDays[weekDays.length - 1] || null,
        ...packHours(week)
      },
      company: {
        ...company,
        ...packHours(company)
      },
      people,
      // ФИО из СКУД без сотрудника CRM (skip / непривязанные) — витрина «прочие».
      extras: fullAccess
        ? await skudPeople.loadExtrasMonth(db, range.from, range.to, settings.merge_gap_min)
        : [],
      // Покрытие СКУД: до какого числа есть отчёт и когда загружен.
      // Без этого «В офисе 33.5 ч» читается как «человек не был», хотя
      // отчёт просто кончился 09.11.
      skud: await (async () => {
        const { rows } = await db.query(
          `SELECT MAX(period_to)::text AS period_to,
                  MAX(imported_at)::text AS imported_at
             FROM skud_imports WHERE deleted_at IS NULL`
        );
        return rows[0] && rows[0].period_to
          ? { period_to: rows[0].period_to, imported_at: rows[0].imported_at }
          : null;
      })()
    };
  });

  // ───────────────────────────────────────────────────────────────────
  // GET /me?from&to[&staff_id] — личный отчёт сотрудника
  //   staff_id — только для офис-менеджера/директора: посмотреть день
  //   конкретного человека (иначе каждый видит лишь себя).
  // ───────────────────────────────────────────────────────────────────
  fastify.get('/me', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const userId = request.user && request.user.id;
    if (!userId) return reply.code(401).send({ error: 'no_user' });

    const settings = await officeHours.loadSettings(db);
    const todayIso = officeHours.isoOf(new Date());
    let from = String(request.query.from || '').slice(0, 10);
    let to = String(request.query.to || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) from = officeHours.mondayOf(todayIso);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) to = officeHours.addDays(from, 6);
    if (to < from) return reply.code(400).send({ error: 'bad_range' });

    // Чужой staff_id — только управленческим ролям.
    const requestedStaffId = parseInt(request.query.staff_id, 10);
    let staffId;
    if (Number.isFinite(requestedStaffId)) {
      const role = request.user.role;
      if (!VIEW_OTHERS_DAY_ROLES.includes(role)) {
        return reply.code(403).send({ error: 'forbidden', message: 'Смотреть чужие дни может только руководитель или офис-менеджер' });
      }
      const { rows: own } = await db.query(`SELECT id FROM staff WHERE id = $1`, [requestedStaffId]);
      if (!own.length) return reply.code(404).send({ error: 'staff_not_found' });
      staffId = requestedStaffId;
    } else {
      const { rows: st } = await db.query(
        `SELECT id AS staff_id FROM staff WHERE user_id = $1 ORDER BY id LIMIT 1`, [userId]
      );
      if (!st.length) {
        return reply.code(404).send({
          error: 'no_staff_row',
          message: 'Для вашего аккаунта нет строки в графике офиса'
        });
      }
      staffId = st[0].staff_id;
    }

    // Для /me нужен users.id владельца строки staff (часы СРМ лежат по нему).
    const { rows: owner } = await db.query(`SELECT user_id FROM staff WHERE id = $1`, [staffId]);
    const ownerUserId = (owner[0] && owner[0].user_id) || null;

    const calendar = await officeHours.loadCalendar(db, from, to);
    // Дубли staff_plan на один день (на проде бывает 2–3 отметки за день):
    // берём МАКСИМУМ часов, а не «последнюю строку» — иначе детализация
    // расходится со сводкой по человеку (DISTINCT ON ... ORDER BY id DESC).
    const { rows: planRows } = await db.query(
      `SELECT DISTINCT ON (date) date::text AS date, status_code FROM staff_plan
        WHERE staff_id = $1 AND date >= $2::date AND date <= $3::date
        ORDER BY date,
                 CASE lower(btrim(status_code))
                   WHEN 'оф' THEN 1 WHEN 'уд' THEN 2 WHEN 'об' THEN 3
                   WHEN 'км' THEN 4 WHEN 'пг' THEN 5 WHEN 'уч' THEN 6
                   WHEN 'ск' THEN 7 WHEN 'нп' THEN 8
                   WHEN 'бн' THEN 9 WHEN 'сс' THEN 10 WHEN 'вх' THEN 11
                   ELSE 12
                 END`,
      [staffId, from, to]
    );
    const planMap = new Map(planRows.map((r) => [String(r.date).slice(0, 10), r.status_code]));

    const { rows: hoursRows } = await db.query(
      `SELECT date::text AS date, office_minutes, open_ended, manual_minutes, segments
         FROM office_hours_daily
        WHERE staff_id = $1 AND date >= $2::date AND date <= $3::date`,
      [staffId, from, to]
    );
    const hoursMap = new Map(hoursRows.map((r) => [String(r.date).slice(0, 10), r]));

    const crmRange = await crmActivity.activityRange(db, ownerUserId, from, to);

    const { rows: flagRows } = await db.query(
      `SELECT date::text AS date, reason, resolved_at, resolved_status
         FROM office_presence_flags
        WHERE staff_id = $1 AND date >= $2::date AND date <= $3::date`,
      [staffId, from, to]
    );
    const flagMap = new Map(flagRows.map((r) => [String(r.date).slice(0, 10), r]));

    const days = [];
    let iso = from;
    while (iso <= to) {
      const plan = planMap.get(iso) || null;
      const hr = hoursMap.get(iso) || null;
      const crmDay = crmRange[iso] || { totalMinutes: 0, sessions: [] };
      const officeMinutes = hr && hr.manual_minutes != null ? Number(hr.manual_minutes) : Number(hr ? hr.office_minutes : 0);
      const norm = officeHours.dayNormMinutes(iso, calendar, settings, staffId);
      const credit = officeHours.creditDay({
        date: iso,
        statusCode: plan,
        officeMinutes,
        crmMinutes: crmDay.totalMinutes || 0,
        crmSessions: crmDay.sessions || [],
        officeSegments: parseSegments(hr && hr.segments),
        crmHasData: (crmDay.sessions || []).length > 0,
        skudMissing: !hr,
        crmActivitySince: settings.crm_activity_since,
        normMinutes: norm
      });
      days.push({
        ...credit,
        status_text: statusLabel(plan),
        office_text: hm(officeMinutes),
        crm_text: hm(crmDay.totalMinutes || 0),
        crm_remote_text: hm(credit.crm_remote_minutes || 0),
        norm_text: hm(norm),
        credited_text: hm(credit.credited_minutes),
        open_ended: !!(hr && hr.open_ended),
        flag: flagMap.get(iso) || null
      });
      iso = officeHours.addDays(iso, 1);
    }

    // Текущий день (МСК) не судим нормой: он ещё идёт. Факт показываем отдельно.
    const todayIsoForSum = officeHours.isoOf(new Date());
    const summary = officeHours.summarizeDays(days, { currentIso: todayIsoForSum });

    // Неделя и месяц отдельно: заказчик просил «за месяц столько, за неделю столько».
    const monthRange = officeHours.monthRange(
      parseInt(todayIso.slice(0, 4), 10),
      parseInt(todayIso.slice(5, 7), 10)
    );
    const monthSummary = await summarizeStaffPeriod(db, staffId, ownerUserId, monthRange.from, monthRange.to, settings, calendar, crmActivity);

    return {
      ok: true,
      staff_id: staffId,
      from, to,
      settings: {
        norm_hours_per_day: settings.norm_hours_per_day,
        norm_hours_per_week: settings.norm_hours_per_week,
        crm_activity_since: settings.crm_activity_since
      },
      summary,
      summary_text: shortfallText(summary),
      month: monthSummary,
      month_text: shortfallText(monthSummary),
      days
    };
  });

  // ───────────────────────────────────────────────────────────────────
  // GET /self-check?date — «сколько учтено сегодня и из чего»
  // ───────────────────────────────────────────────────────────────────
  fastify.get('/self-check', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const userId = request.user && request.user.id;
    if (!userId) return reply.code(401).send({ error: 'no_user' });
    const date = String(request.query.date || officeHours.isoOf(new Date())).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return reply.code(400).send({ error: 'bad_date' });

    const settings = await officeHours.loadSettings(db);
    const crm = await officeHours.crmMinutesForDay(db, userId, date, settings);
    const last = (crm.sessions || [])[crm.sessions.length - 1] || null;

    return {
      ok: true,
      date,
      crm_minutes: crm.minutes,
      crm_text: hm(crm.minutes),
      sessions: crm.sessions,
      has_data: crm.hasData,
      last_activity: last ? last.to : null,
      message: crm.hasData
        ? `Сегодня учтено ${hm(crm.minutes)} в ${crm.sessions.length} сессиях, последняя активность в ${last.to}`
        : 'Сегодня активности в СРМ ещё не было',
      since: settings.crm_activity_since
    };
  });

  // ───────────────────────────────────────────────────────────────────
  // GET /extra-day?raw_name&date — карточка дня «прочего» (ФИО из СКУД без CRM)
  //   В сетке часы таких людей не показываем; здесь — приход, уход, интервалы.
  //   Выход, которого не было, помечаем auto_closed (закрыла система).
  // ───────────────────────────────────────────────────────────────────
  fastify.get('/extra-day', {
    preHandler: [fastify.requireRoles(REPORTS_ROLES)]
  }, async (request, reply) => {
    const rawName = String(request.query.raw_name || '').trim();
    const date = String(request.query.date || '').slice(0, 10);
    if (!rawName || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return reply.code(400).send({ error: 'raw_name и date обязательны' });
    }

    const settings = await officeHours.loadSettings(db);
    const gap = Number(settings.merge_gap_min) || 60;
    const OPEN_CLOSE_AFTER_MIN = 6 * 60;

    const { rows } = await db.query(
      `SELECT to_char(sp.ts, 'HH24:MI:SS') AS time,
              to_char(sp.ts, 'YYYY-MM-DD HH24:MI:SS') AS ts_wall,
              LOWER(sp.direction) AS direction,
              sp.event, sp.device
         FROM skud_punches sp
         JOIN skud_imports si ON si.id = sp.import_id AND si.deleted_at IS NULL
        WHERE sp.raw_person = $1 AND sp.date = $2::date
        ORDER BY sp.ts`,
      [rawName, date]
    );

    const evs = [];
    for (const r of rows) {
      if (skudXls.TECHNICAL_EVENTS.has(String(r.event || '').trim().toLowerCase())) continue;
      const dir = r.direction === 'вход' || r.direction === 'выход' ? r.direction : null;
      if (!dir) continue;
      const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(r.ts_wall || ''));
      if (!m) continue;
      evs.push({
        ts: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]),
        direction: dir,
        time: `${m[4]}:${m[5]}:${m[6]}`,
        device: skudXls.friendlyDeviceLabel(r.device || '')
      });
    }

    // Ночной выход следующего дня — только если это календарный «завтра».
    const { rows: nextRows } = await db.query(
      `SELECT to_char(sp.ts, 'YYYY-MM-DD HH24:MI:SS') AS ts_wall, LOWER(sp.direction) AS direction
         FROM skud_punches sp
         JOIN skud_imports si ON si.id = sp.import_id AND si.deleted_at IS NULL
        WHERE sp.raw_person = $1 AND sp.date = $2::date + 1
        ORDER BY sp.ts`,
      [rawName, date]
    );
    const nextDayEarlyExits = nextRows
      .filter((r) => r.direction === 'выход')
      .map((r) => {
        const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(r.ts_wall || ''));
        if (!m) return null;
        return { ts: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]), direction: 'выход' };
      })
      .filter((x) => x && new Date(x.ts).getUTCHours() < skudXls.DEFAULT_NEXT_EARLY_EXIT_BEFORE_HOUR);

    const presence = skudXls.computeDayPresence(evs, {
      mergeGapMin: gap,
      dayIso: date,
      nextDayEarlyExits,
      openCloseAfterMin: OPEN_CLOSE_AFTER_MIN
    });

    const autoClosed = !!(presence.lastOut && presence.lastOut.assumed_close === 'auto_after_hours');
    const fmtTime = (ts) => {
      if (ts == null) return null;
      const d = new Date(ts);
      return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
    };

    return {
      ok: true,
      raw_name: rawName,
      date,
      office_minutes: presence.minutes,
      first_in: presence.firstIn ? fmtTime(presence.firstIn.ts) : null,
      last_out: presence.lastOut ? fmtTime(presence.lastOut.ts) : null,
      open_ended: !!presence.openEnded,
      auto_closed: autoClosed,
      auto_close_hours: OPEN_CLOSE_AFTER_MIN / 60,
      segments: (presence.segments || []).map((sg) => ({
        from: isoFromWallClock(sg.from),
        to: isoFromWallClock(sg.to),
        minutes: sg.minutes
      })),
      punches: evs.map((e) => ({
        time: e.time, direction: e.direction, device: e.device || ''
      }))
    };
  });

  // ───────────────────────────────────────────────────────────────────
  // GET /unmatched — ФИО из СКУД без привязки (простой список)
  // ───────────────────────────────────────────────────────────────────
  fastify.get('/unmatched', {
    preHandler: [fastify.requireRoles(REPORTS_ROLES)]
  }, async () => {
    const items = await skudPeople.pendingMappings(db);
    return { ok: true, count: items.length, items };
  });

  // ───────────────────────────────────────────────────────────────────
  // GET /pending-map — данные для баннера офис-менеджеру
  // ───────────────────────────────────────────────────────────────────
  fastify.get('/pending-map', {
    preHandler: [fastify.requireRoles(REPORTS_ROLES)]
  }, async () => {
    const items = await skudPeople.pendingMappings(db);
    return { ok: true, count: items.length, items };
  });

  // ───────────────────────────────────────────────────────────────────
  // POST /map — привязка ФИО к сотруднику (или «в CRM нет»)
  // ───────────────────────────────────────────────────────────────────
  fastify.post('/map', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    const body = request.body || {};
    const rawName = String(body.raw_name || '').trim();
    if (!rawName) return reply.code(400).send({ error: 'raw_name_required' });

    const skip = body.skip === true;
    let staffId = null;
    let userId = null;

    if (!skip) {
      staffId = parseInt(body.staff_id, 10);
      if (!Number.isFinite(staffId)) return reply.code(400).send({ error: 'staff_id_required' });
      const { rows } = await db.query(`SELECT id, user_id FROM staff WHERE id = $1`, [staffId]);
      if (!rows.length) return reply.code(404).send({ error: 'staff_not_found' });
      userId = rows[0].user_id || null;
    }

    await skudPeople.upsertMapping(db, {
      rawName,
      staffId,
      userId,
      matchedBy: skip ? 'skip' : 'manual',
      confidence: 1,
      createdBy: request.user.id
    });

    // Пересчёт: часы этого ФИО должны лечь на сотрудника за все периоды.
    const recount = skip ? { written: 0 } : await recountPerson(db, rawName, staffId);

    // ВАЖНО (верификатор 03.11.2026, P1-4): после привязки нужно заново
    // прогнать детектор ложных «оф». Иначе получалось абсурдное состояние:
    // часы человека пересчитаны и проходы есть, а день всё ещё «нп» и он
    // обязан отвечать на вопрос «где ты был». Порядок обязателен —
    // сначала часы, потом детектор, иначе тот снова увидит 0 минут.
    let reopened = 0;
    if (!skip) {
      reopened = await reopenUnconfirmedDays(db, staffId);
      await db.query(
        `UPDATE office_presence_flags
            SET resolved_at = NOW(),
                resolved_status = 'оф',
                resolved_comment = COALESCE(resolved_comment, 'авто: часы подтверждены после привязки ФИО СКУД')
          WHERE staff_id = $1 AND resolved_at IS NULL
            AND EXISTS (
              SELECT 1 FROM office_hours_daily oh
               WHERE oh.staff_id = office_presence_flags.staff_id
                 AND oh.date = office_presence_flags.date
                 AND COALESCE(oh.manual_minutes, oh.office_minutes) > 0
            )`,
        [staffId]
      );
    }

    return {
      ok: true, raw_name: rawName, staff_id: staffId, skipped: skip,
      recounted_days: recount.written, restored_days: reopened
    };
  });

  // ───────────────────────────────────────────────────────────────────
  // GET /reports-status?month — приходил ли отчёт за каждый день
  // ───────────────────────────────────────────────────────────────────
  fastify.get('/reports-status', {
    preHandler: [fastify.requireRoles(REPORTS_ROLES)]
  }, async (request, reply) => {
    const todayIsoMsk = officeHours.isoOf(new Date());
    const year = parseInt(request.query.year || todayIsoMsk.slice(0, 4), 10);
    const month = parseInt(request.query.month || todayIsoMsk.slice(5, 7), 10);
    if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) {
      return reply.code(400).send({ error: 'bad_year_month' });
    }
    const range = officeHours.monthRange(year, month);
    const settings = await officeHours.loadSettings(db);
    const calendar = await officeHours.loadCalendar(db, range.from, range.to);

    const { rows } = await db.query(
      `SELECT id, period_from::text AS period_from, period_to::text AS period_to,
              imported_at, source, file_name
         FROM skud_imports
        WHERE deleted_at IS NULL
          AND period_from <= $2::date AND period_to >= $1::date
        ORDER BY period_from`,
      [range.from, range.to]
    );

    const todayIso = officeHours.isoOf(new Date());
    const days = [];
    let iso = range.from;
    while (iso <= range.to) {
      const cover = rows.find((r) => r.period_from <= iso && r.period_to >= iso);
      const isFuture = iso > todayIso;
      const working = officeHours.isWorkingDay(iso, calendar);
      days.push({
        date: iso,
        is_working: working,
        is_future: isFuture,
        status: cover ? 'ok' : (isFuture ? 'future' : (working ? 'missing' : 'dayoff')),
        import_id: cover ? cover.id : null,
        imported_at: cover ? cover.imported_at : null,
        source: cover ? cover.source : null
      });
      iso = officeHours.addDays(iso, 1);
    }

    const missing = days.filter((d) => d.status === 'missing');
    return {
      ok: true,
      year, month, period: range,
      days,
      missing_count: missing.length,
      missing_dates: missing.map((d) => d.date),
      last_import_at: rows.length ? rows[rows.length - 1].imported_at : null,
      notify_roles: settings.notify_roles || ['OFFICE_MANAGER']
    };
  });

  // ───────────────────────────────────────────────────────────────────
  // GET /flags?year&month — снятые ложные «оф»
  // Полный доступ — все; остальные роли — только свои флаги (иначе 403
  // и модалка «Снятые отметки» у РП писала «Не удалось загрузить»).
  // ───────────────────────────────────────────────────────────────────
  fastify.get('/flags', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    // Никогда не 403 для аутентифицированного пользователя: self-scope вместо запрета.
    // Иначе РП видит Failed to load resource 403 в консоли и пустую модалку.
    const todayIsoMsk = officeHours.isoOf(new Date());
    const year = parseInt(request.query.year || todayIsoMsk.slice(0, 4), 10);
    const month = parseInt(request.query.month || todayIsoMsk.slice(5, 7), 10);
    const range = officeHours.monthRange(year, month);
    const onlyOpen = String(request.query.open || '') === '1';
    const fullAccess = canReadAllHours(request.user && request.user.role);

    const params = [range.from, range.to];
    let selfFilter = '';
    if (!fullAccess) {
      params.push(Number(request.user.id));
      selfFilter = `AND s.user_id = $${params.length}`;
    }

    try {
      const { rows } = await db.query(
        `SELECT f.id, f.staff_id, f.date::text AS date, f.reason,
                f.prev_status, f.new_status, f.resolved_at, f.resolved_status,
                f.resolved_comment, f.created_at,
                COALESCE(NULLIF(btrim(u.name), ''), s.name) AS name,
                u.role,
                (SELECT COUNT(*)::int FROM office_presence_flags f2
                  WHERE f2.staff_id = f.staff_id AND f2.resolved_at IS NULL) AS open_for_person
           FROM office_presence_flags f
           LEFT JOIN staff s ON s.id = f.staff_id
           LEFT JOIN users u ON u.id = s.user_id
          WHERE f.date >= $1::date AND f.date <= $2::date
            ${onlyOpen ? 'AND f.resolved_at IS NULL' : ''}
            ${selfFilter}
          ORDER BY f.date DESC, name`,
        params
      );

      return {
        ok: true,
        scope: fullAccess ? 'company' : 'self',
        year, month,
        count: rows.length,
        open_count: rows.filter((r) => !r.resolved_at).length,
        flags: rows
      };
    } catch (err) {
      request.log.error({ err }, '[office-attendance] GET /flags');
      // Таблица ещё не накатили / schema-drift — пустой ответ, не 403/500 в UI.
      return reply.code(200).send({
        ok: true,
        scope: fullAccess ? 'company' : 'self',
        year, month,
        count: 0,
        open_count: 0,
        flags: [],
        degraded: true,
        message: 'Список отметок временно недоступен'
      });
    }
  });

  // ───────────────────────────────────────────────────────────────────
  // PUT /adjust — ручная правка часов с обязательной причиной
  // ───────────────────────────────────────────────────────────────────
  fastify.put('/adjust', {
    preHandler: [fastify.requireRoles(WRITE_ROLES)]
  }, async (request, reply) => {
    const b = request.body || {};
    const staffId = parseInt(b.staff_id, 10);
    const date = String(b.date || '').slice(0, 10);
    if (!Number.isFinite(staffId) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return reply.code(400).send({ error: 'staff_id и date обязательны' });
    }
    const reason = String(b.reason || '').trim();
    if (reason.length < 5) {
      return reply.code(400).send({ error: 'reason_required', message: 'Причина обязательна (минимум 5 символов)' });
    }
    const clear = b.minutes === null || b.minutes === '';
    const minutes = clear ? null : Math.max(0, Math.round(Number(b.minutes)));
    if (!clear && !Number.isFinite(minutes)) {
      return reply.code(400).send({ error: 'bad_minutes' });
    }

    await db.query(
      `INSERT INTO office_hours_daily (staff_id, date, office_minutes, manual_minutes, manual_reason, updated_at)
       VALUES ($1, $2::date, $3, $4, $5, NOW())
       ON CONFLICT (staff_id, date) DO UPDATE SET
         -- Отмена правки возвращает часы из импорта СКУД, а не ноль: строка
         -- остаётся (на неё опираются segments/first_in/last_out), но
         -- office_minutes пересобирается из фактических проходов. Раньше
         -- «откат» оставлял часы правки навсегда — верификатор 05.11.2026.
         office_minutes = CASE WHEN $4::int IS NULL
           THEN COALESCE((
             SELECT SUM(GREATEST(0, COALESCE((seg->>'minutes')::int, 0)))
               FROM jsonb_array_elements(office_hours_daily.segments) seg
           ), 0)
           ELSE EXCLUDED.office_minutes END,
         manual_minutes = EXCLUDED.manual_minutes,
         manual_reason  = EXCLUDED.manual_reason,
         updated_at     = NOW()`,
      [staffId, date, clear ? 0 : minutes, minutes, reason]
    );

    // Аудит: правка часов — это изменение факта, должно быть видно.
    try {
      const { writeAudit } = require('../lib/crm-audit');
      await writeAudit(db, {
        actorUserId: request.user.id,
        entityType: 'office_hours_daily',
        entityId: staffId,
        action: 'manual_adjust',
        payload: { date, minutes, reason }
      });
    } catch (_) { /* аудит не должен валить правку */ }

    return { ok: true, staff_id: staffId, date, minutes, reason };
  });

  // ───────────────────────────────────────────────────────────────────
  // PUT /settings — белый список отправителя, пороги нормы
  // ───────────────────────────────────────────────────────────────────
  fastify.put('/settings', {
    preHandler: [fastify.requireRoles(['ADMIN', ...DIRECTOR_ROLES, 'OFFICE_MANAGER'])]
  }, async (request, reply) => {
    const b = request.body || {};
    const current = await officeHours.loadSettings(db);
    const next = { ...current };

    if (b.merge_gap_min != null) {
      const v = parseInt(b.merge_gap_min, 10);
      if (!Number.isFinite(v) || v < 0 || v > 480) return reply.code(400).send({ error: 'bad_merge_gap_min' });
      next.merge_gap_min = v;
    }
    if (b.norm_hours_per_day != null) {
      const v = Number(b.norm_hours_per_day);
      if (!Number.isFinite(v) || v <= 0 || v > 24) return reply.code(400).send({ error: 'bad_norm_hours_per_day' });
      next.norm_hours_per_day = v;
    }
    if (b.norm_hours_per_week != null) {
      const v = Number(b.norm_hours_per_week);
      if (!Number.isFinite(v) || v <= 0 || v > 168) return reply.code(400).send({ error: 'bad_norm_hours_per_week' });
      next.norm_hours_per_week = v;
    }
    if (b.crm_session_gap_min != null) {
      const v = parseInt(b.crm_session_gap_min, 10);
      if (!Number.isFinite(v) || v < 1 || v > 240) return reply.code(400).send({ error: 'bad_crm_session_gap_min' });
      next.crm_session_gap_min = v;
    }
    if (b.crm_max_day_minutes != null) {
      const v = parseInt(b.crm_max_day_minutes, 10);
      if (!Number.isFinite(v) || v < 60 || v > 24 * 60) return reply.code(400).send({ error: 'bad_crm_max_day_minutes' });
      next.crm_max_day_minutes = v;
    }
    if (b.mail_from != null) next.mail_from = String(b.mail_from).slice(0, 500);
    if (b.notify_roles != null && Array.isArray(b.notify_roles)) {
      next.notify_roles = b.notify_roles.map(String).slice(0, 10);
    }
    if (b.norm_overrides != null && typeof b.norm_overrides === 'object') {
      next.norm_overrides = b.norm_overrides;
    }

    await db.query(
      `INSERT INTO settings (key, value_json, updated_at) VALUES ('skud', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json = $1, updated_at = NOW()`,
      [JSON.stringify(next)]
    );

    return { ok: true, settings: next };
  });

  // ───────────────────────────────────────────────────────────────────
  // GET /settings — текущие настройки контура
  // ───────────────────────────────────────────────────────────────────
  fastify.get('/settings', {
    preHandler: [fastify.requireRoles(READ_ROLES)]
  }, async () => {
    const settings = await officeHours.loadSettings(db);
    return { ok: true, settings };
  });

  // ───────────────────────────────────────────────────────────────────
  // POST /mail-scan — «проверить почту сейчас» (страховочный cron вручную)
  // ───────────────────────────────────────────────────────────────────
  fastify.post('/mail-scan', {
    preHandler: [fastify.requireRoles(['ADMIN', ...DIRECTOR_ROLES, 'OFFICE_MANAGER'])]
  }, async (request, reply) => {
    try {
      const skudMailCron = require('../services/skud-mail-cron');
      const res = await skudMailCron.scanOnce(db, request.log, {
        lookbackDays: Math.min(90, Math.max(1, parseInt(request.query.days || '14', 10) || 14))
      });
      return { ok: true, ...res };
    } catch (e) {
      request.log.error(e);
      return reply.code(500).send({ error: 'scan_failed', message: e.message });
    }
  });
};

// ─────────────────────────────────────────────────────────────────────
// Вспомогательное
// ─────────────────────────────────────────────────────────────────────

const STATUS_LABELS = {
  'оф': 'В офисе', 'уд': 'Удалёнка', 'об': 'На объекте', 'км': 'Командировка',
  'пг': 'Встреча/переговоры', 'уч': 'Учёба', 'ск': 'Склад', 'бн': 'Больничный',
  'сс': 'За свой счёт', 'вх': 'Выходной', 'отп': 'Отпуск', 'нп': 'Не подтверждён',
  'мед': 'Медосмотр', 'ож': 'Ожидание'
};

function statusLabel(code) {
  return code ? (STATUS_LABELS[code] || code) : '—';
}

/** jsonb segments из office_hours_daily → массив окон (одна реализация на модуль). */
const parseSegments = officeHours.parseSegments;

/** Текст недоработки для личного отчёта. */
function shortfallText(summary) {
  const delta = summary.delta_minutes;
  if (!summary.norm_minutes) return 'Норма за период не начислялась.';
  const otHours = Number(summary.overtime_hours || 0);
  const otTxt = otHours > 0
    ? ` Факт ${summary.worked_hours} ч, из них ${otHours.toFixed(1)} ч сверх 8 ч/день в зачёт не идут.`
    : '';
  const todayTxt = Number(summary.in_progress_hours || 0) > 0
    ? ` Сегодня (${summary.in_progress_date || '—'}) ${Number(summary.in_progress_hours).toFixed(1)} ч — день ещё идёт, в норму не входит.`
    : '';
  if (delta >= 0) {
    return `Норма выполнена (зачёт ${summary.credited_hours} ч из ${summary.norm_hours} ч).${otTxt}${todayTxt}`;
  }
  const abs = Math.abs(delta / 60);
  const hh = Math.floor(abs);
  const mm = Math.round((abs - hh) * 60);
  return `Недоработка ${hh} ч ${mm ? mm + ' мин' : ''} (зачёт ${summary.credited_hours} ч из ${summary.norm_hours} ч).${otTxt}${todayTxt}`;
}

/**
 * Часы СРМ за месяц пачкой: один запрос на всех сотрудников.
 * Возвращает Map(`${userId}|${date}` → {minutes, hasData}).
 */
/**
 * Отметки общего табеля за период: `Map('userId|date' → статус графика)`.
 *
 * Зачем: выездные и монтажники отмечаются в табеле (`field_checkins` —
 * смены, `field_trip_stages` — этапы: дорога, паром, склад, медосмотр).
 * Офисный график об этом не знает, и дни выглядят пустыми.
 *
 * Перенос ОДНОСТОРОННИЙ и только в пустые дни: если в графике уже стоит
 * отметка (ручная или авто), табель её не трогает (решение 17.11.2026).
 *
 * Связь: employees.user_id = staff.user_id (ФИО не используем — опечатки).
 */
async function loadTabelMarks(db, userIds, fromIso, toIso) {
  const out = new Map();
  const ids = (userIds || []).filter((x) => Number.isFinite(Number(x)) && Number(x) > 0);
  if (!ids.length) return out;

  const { rows } = await db.query(
    `SELECT e.user_id, fc.date::text AS date, fc.shift AS mark
       FROM field_checkins fc
       JOIN employees e ON e.id = fc.employee_id
      WHERE e.user_id = ANY($1::int[])
        AND fc.date >= $2::date AND fc.date <= $3::date
        AND fc.status = 'completed'
     UNION ALL
     SELECT e.user_id, fts.date_from::text AS date, fts.stage_type AS mark
       FROM field_trip_stages fts
       JOIN employees e ON e.id = fts.employee_id
      WHERE e.user_id = ANY($1::int[])
        AND fts.date_from >= $2::date AND fts.date_from <= $3::date
        AND COALESCE(fts.status, 'active') NOT IN ('rejected', 'cancelled')
      ORDER BY 1, 2`,
    [ids, fromIso, toIso]
  );

  for (const r of rows) {
    const code = officeHours.tabelMarkToStatus(r.mark);
    if (!code) continue;                       // неизвестную отметку не угадываем
    const key = `${r.user_id}|${String(r.date).slice(0, 10)}`;
    if (!out.has(key)) out.set(key, code);     // первая отметка дня главнее
  }
  return out;
}

async function loadCrmMonth(db, userIds, fromIso, toIso, settings) {  const out = new Map();
  if (!userIds.length) return out;

  const { rows } = await db.query(
    `SELECT user_id, (minute_ts::date)::text AS date, minute_ts, hits
       FROM crm_activity_token
      WHERE user_id = ANY($1::int[])
        AND minute_ts >= $2::date
        AND minute_ts <  $3::date + INTERVAL '1 day'
      ORDER BY user_id, minute_ts`,
    [userIds, fromIso, toIso]
  );

  const gap = Number(settings.crm_session_gap_min) || crmActivity.DEFAULT_SESSION_GAP_MIN;
  const cap = Number(settings.crm_max_day_minutes) || crmActivity.DEFAULT_MAX_DAY_MINUTES;

  const grouped = new Map();
  for (const r of rows) {
    const key = `${r.user_id}|${String(r.date).slice(0, 10)}`;
    if (!grouped.has(key)) grouped.set(key, []);
    // Локальные компоненты «наивного» timestamp-а, не UTC (см. lib/msk.js).
    const minute = hhmmWallClock(r.minute_ts);
    if (!minute) continue;
    grouped.get(key).push({ minute, hits: Number(r.hits || 0) });
  }
  for (const [key, minutes] of grouped) {
    const res = crmActivity.buildSessions(minutes, { gapMin: gap, maxDayMinutes: cap });
    out.set(key, {
      minutes: res.totalMinutes,
      hasData: res.sessions.length > 0,
      sessions: res.sessions || []
    });
  }
  return out;
}

/**
 * Вернуть «оф» дням, которые были сняты как ложные, но после привязки ФИО
 * получили реальные часы СКУД.
 *
 * Зачем отдельная функция: статус «нп» ставится детектором, и после привязки
 * ФИО он бы остался навсегда — человек отвечал бы на вопрос по дню, где
 * проходы на самом деле есть (верификатор 03.11.2026, P1-4).
 */
async function reopenUnconfirmedDays(db, staffId) {
  const { rows } = await db.query(
    `SELECT sp.id, sp.date::text AS date
       FROM staff_plan sp
       JOIN office_hours_daily oh
         ON oh.staff_id = sp.staff_id
        AND oh.date = sp.date
        AND COALESCE(oh.manual_minutes, oh.office_minutes) > 0
      WHERE sp.staff_id = $1
        AND sp.status_code = 'нп'
        AND NOT EXISTS (
          SELECT 1 FROM office_presence_flags f
           WHERE f.staff_id = sp.staff_id AND f.date = sp.date AND f.resolved_at IS NOT NULL
        )`,
    [staffId]
  );
  for (const r of rows) {
    await db.query(
      `UPDATE staff_plan SET status_code = 'оф', updated_at = NOW() WHERE id = $1`,
      [r.id]
    );
  }
  return rows.length;
}

/**
 * Пересчёт часов одного ФИО после ручной привязки.
 * Берём все импортированные прохождения этого ФИО и переписываем office_hours_daily.
 */
async function recountPerson(db, rawName, staffId) {
  const { rows } = await db.query(
    `SELECT sp.date::text AS date,
            to_char(sp.ts, 'YYYY-MM-DD HH24:MI:SS') AS ts_wall,
            LOWER(sp.direction) AS direction,
            sp.event
       FROM skud_punches sp
       JOIN skud_imports si ON si.id = sp.import_id AND si.deleted_at IS NULL
      WHERE sp.raw_person = $1
      ORDER BY sp.date, sp.ts`,
    [rawName]
  );
  if (!rows.length) return { written: 0 };

  const settings = await officeHours.loadSettings(db);
  const gap = Number(settings.merge_gap_min) || 60;
  const byDate = new Map();
  for (const r of rows) {
    const date = String(r.date).slice(0, 10);
    if (!byDate.has(date)) byDate.set(date, []);
    const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(r.ts_wall || ''));
    if (!m) continue;
    const dir = r.direction === 'вход' || r.direction === 'выход' ? r.direction : null;
    if (!dir) continue;
    if (skudXls.TECHNICAL_EVENTS.has(String(r.event || '').trim().toLowerCase())) continue;
    byDate.get(date).push({
      ts: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]),
      direction: dir,
      time: `${m[4]}:${m[5]}:${m[6]}`
    });
  }

  const dates = [...byDate.keys()].sort();
  const skipTs = new Set();
  let written = 0;
  for (let i = 0; i < dates.length; i++) {
    const date = dates[i];
    const evs = (byDate.get(date) || [])
      .filter((e) => !skipTs.has(e.ts))
      .sort((a, b) => a.ts - b.ts);
    const nextIso = dates[i + 1] || null;
    const nextIsCalendar = skudXls.isNextCalendarDay(date, nextIso);
    const nextDayEarlyExits = nextIsCalendar
      ? (byDate.get(nextIso) || []).filter((e) =>
        e.direction === 'выход'
        && new Date(e.ts).getUTCHours() < skudXls.DEFAULT_NEXT_EARLY_EXIT_BEFORE_HOUR)
      : [];
    const presence = skudXls.computeDayPresence(evs, {
      mergeGapMin: gap,
      dayIso: date,
      nextDayEarlyExits
    });
    if (presence.consumedNextEarly && presence.consumedNextEarly.ts != null) {
      skipTs.add(presence.consumedNextEarly.ts);
    }
    if (!presence.minutes && !presence.openEnded && !presence.segments.length) continue;

    // segments парсера уже в naive-UTC ms; в JSON — ISO wall-clock (P1-5).
    const segments = (presence.segments || []).map((sg) => ({
      from: isoFromWallClock(sg.from),
      to: isoFromWallClock(sg.to),
      minutes: sg.minutes
    }));
    const firstIn = presence.firstIn ? presence.firstIn.ts : null;
    const lastOut = presence.lastOut ? presence.lastOut.ts : null;

    await db.query(
      `INSERT INTO office_hours_daily
         (staff_id, date, office_minutes, open_ended, first_in, last_out, segments, skud_missing, updated_at)
       VALUES ($1, $2::date, $3, $4, $5::timestamp, $6::timestamp, $7::jsonb, false, NOW())
       ON CONFLICT (staff_id, date) DO UPDATE SET
         office_minutes = EXCLUDED.office_minutes,
         open_ended     = EXCLUDED.open_ended,
         first_in       = EXCLUDED.first_in,
         last_out       = EXCLUDED.last_out,
         segments       = EXCLUDED.segments,
         skud_missing   = false,
         updated_at     = NOW()`,
      [
        staffId, date, presence.minutes, !!presence.openEnded,
        firstIn != null ? wallClockStamp(firstIn) : null,
        lastOut != null ? wallClockStamp(lastOut) : null,
        JSON.stringify(segments)
      ]
    );
    written += 1;
  }
  return { written };
}

/**
 * Свод по сотруднику за произвольный период (для блока «месяц» в личном отчёте).
 */
async function summarizeStaffPeriod(db, staffId, userId, fromIso, toIso, settings, _calendar, crmActivitySvc) {
  const calendar = await officeHours.loadCalendar(db, fromIso, toIso);
  const { rows: planRows } = await db.query(
    `SELECT DISTINCT ON (date) date::text AS date, status_code FROM staff_plan
      WHERE staff_id = $1 AND date >= $2::date AND date <= $3::date
      ORDER BY date, id DESC`,
    [staffId, fromIso, toIso]
  );
  const planMap = new Map(planRows.map((r) => [String(r.date).slice(0, 10), r.status_code]));

  const { rows: hoursRows } = await db.query(
    `SELECT date::text AS date, office_minutes, manual_minutes, segments FROM office_hours_daily
      WHERE staff_id = $1 AND date >= $2::date AND date <= $3::date`,
    [staffId, fromIso, toIso]
  );
  const hoursMap = new Map(hoursRows.map((r) => [String(r.date).slice(0, 10), r]));

  const crmRange = await crmActivitySvc.activityRange(db, userId, fromIso, toIso);

  const days = [];
  let iso = fromIso;
  while (iso <= toIso) {
    const plan = planMap.get(iso) || null;
    const hr = hoursMap.get(iso) || null;
    const crmDay = crmRange[iso] || { totalMinutes: 0, sessions: [] };
    const officeMinutes = hr && hr.manual_minutes != null ? Number(hr.manual_minutes) : Number(hr ? hr.office_minutes : 0);
    days.push(officeHours.creditDay({
      date: iso,
      statusCode: plan,
      officeMinutes,
      crmMinutes: crmDay.totalMinutes || 0,
      crmSessions: crmDay.sessions || [],
      officeSegments: parseSegments(hr && hr.segments),
      crmHasData: (crmDay.sessions || []).length > 0,
      skudMissing: !hr,
      crmActivitySince: settings.crm_activity_since,
      normMinutes: officeHours.dayNormMinutes(iso, calendar, settings, staffId)
    }));
    iso = officeHours.addDays(iso, 1);
  }
  return { ...officeHours.summarizeDays(days, { currentIso: officeHours.isoOf(new Date()) }), from: fromIso, to: toIso };
}

module.exports.STATUS_LABELS = STATUS_LABELS;
module.exports._hm = hm;
module.exports._h = h;
module.exports._shortfallText = shortfallText;
