'use strict';

/**
 * ASGARD CRM — Быстрое ТКП через Мимира
 * prefix: /api/tkp-quick
 *
 * POST   /sessions                 — создать сессию
 * GET    /sessions                 — список моих активных сессий
 * GET    /sessions/:uid            — состояние сессии
 * PUT    /sessions/:uid            — обновить поля (до calculate)
 * POST   /sessions/:uid/upload     — загрузить файлы ТЗ (multipart), OCR
 * POST   /sessions/:uid/dadata     — резолвнуть ИНН через Dadata
 * POST   /sessions/:uid/calculate  — SSE: запустить Мимира → estimate_draft
 * POST   /sessions/:uid/chat       — SSE: диалог-правки → обновить estimate_draft
 * POST   /sessions/:uid/finalize   — создать ТКП (+ ДС если parent_work_id)
 * DELETE /sessions/:uid            — отказаться от сессии
 */

const crypto  = require('crypto');
const path    = require('path');
const fs      = require('fs');
const os      = require('os');

const ROLES = ['ADMIN', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];

async function routes(fastify, options) {
  const db = fastify.db;
  const { createNotification } = require('../services/notify');
  const mimirTkpQuick = require('../services/mimir-tkp-quick');
  const UPLOAD_DIR = process.env.UPLOAD_DIR || './uploads';
  // Сколько символов OCR отдаём в промпт Quick (DeepSeek держит большой контекст)
  const ATTACH_CHARS_CAP = Math.max(
    80000,
    parseInt(process.env.MIMIR_QUICK_ATTACH_CHARS || '400000', 10) || 400000
  );
  const TENDER_CACHE_MIN_CHARS = 30000;
  const TENDER_CACHE_MIN_DOCS = 5;
  const STALE_CALCULATING_MIN = Math.max(
    2,
    parseInt(process.env.TKP_QUICK_STALE_CALC_MIN || '3', 10) || 3
  );

  function docPriorityName(name) {
    const n = String(name || '').toLowerCase();
    if (/техническ|тех.?зада|тз\b|задан/.test(n)) return 0;
    if (/ведомост/.test(n)) return 1;
    if (/объем|объём|ам-|трубк/.test(n)) return 2;
    return 3;
  }

  /** Готовый OCR-кэш документов тендера (фон-воркер) → текст для Quick */
  async function loadTenderOcrCache(tenderId, maxChars = ATTACH_CHARS_CAP, preTenderId = null) {
    if (!tenderId && !preTenderId) return { count: 0, chars: 0, text: '', docs: [] };
    // ── Документы ЗАЯВКИ (дефект 15.11.2026) ─────────────────────────────
    // Раньше функция принимала только `tender_id`, а у заявки канбана есть
    // только `pre_tender_id`. В итоге анализ заявок шёл БЕЗ ДОКУМЕНТОВ:
    // ДВ строилась по короткому тексту описания, объёмов и часов не было.
    //
    // Документы заявки лежат в `documents` с `correspondence_id` = email_id
    // заявки (вложения письма), а также могут быть привязаны по tender_id,
    // если заявка уже стала тендером. Читаем оба источника.
    let ocrDocs = [];
    if (tenderId) {
      ({ rows: ocrDocs } = await db.query(
        `SELECT original_name, ocr_text
         FROM documents
         WHERE tender_id = $1
           AND ocr_status = 'done'
           AND ocr_text IS NOT NULL
           AND length(trim(ocr_text)) > 20
           AND ocr_text NOT ILIKE '%[Demo]%'
           AND ocr_text NOT ILIKE '%демо-режим%'
           AND ocr_text NOT ILIKE '%[ошибка OCR%'
         ORDER BY
           CASE
             WHEN original_name ~* 'техническ|тех.?зада|тз|задан' THEN 0
             WHEN original_name ~* 'ведомост' THEN 1
             WHEN original_name ~* 'объем|объём|ам-|трубк' THEN 2
             ELSE 3
           END,
           id`,
        [tenderId]
      ));
    }

    if (preTenderId) {
      // 1) Прямая привязка документа к заявке (если появится колонка).
      let direct = [];
      try {
        ({ rows: direct } = await db.query(
          `SELECT original_name, ocr_text FROM documents
            WHERE pre_tender_id = $1
              AND ocr_status = 'done' AND ocr_text IS NOT NULL
              AND length(trim(ocr_text)) > 20
              AND ocr_text NOT ILIKE '%[Demo]%'
              AND ocr_text NOT ILIKE '%[ошибка OCR%'
            ORDER BY id`, [preTenderId]
        ));
      } catch (_) { direct = []; }

      // 2) Вложения письма-источника заявки.
      let viaEmail = [];
      try {
        ({ rows: viaEmail } = await db.query(
          `SELECT d.original_name, d.ocr_text
             FROM pre_tender_requests p
             JOIN documents d ON d.correspondence_id = p.email_id
            WHERE p.id = $1
              AND d.ocr_status = 'done' AND d.ocr_text IS NOT NULL
              AND length(trim(d.ocr_text)) > 20
              AND d.ocr_text NOT ILIKE '%[Demo]%'
              AND d.ocr_text NOT ILIKE '%[ошибка OCR%'
            ORDER BY
              CASE
                WHEN d.original_name ~* 'техническ|тех.?зада|тз|задан' THEN 0
                WHEN d.original_name ~* 'ведомост' THEN 1
                ELSE 2
              END, d.id`, [preTenderId]
        ));
      } catch (_) { viaEmail = []; }

      // 3) Вложения из email_attachments (файл мог не попасть в documents).
      let viaAtt = [];
      try {
        ({ rows: viaAtt } = await db.query(
              `SELECT a.filename AS original_name, a.ai_extracted_text AS ocr_text
             FROM pre_tender_requests p
             JOIN email_attachments a ON a.email_id = p.email_id
            WHERE p.id = $1
              AND a.ai_extracted_text IS NOT NULL
              AND length(trim(a.ai_extracted_text)) > 20
              AND a.filename !~* '\\.(zip|rar|7z|jpg|jpeg|png)$'
            ORDER BY a.id`, [preTenderId]
        ));
      } catch (_) { viaAtt = []; }

      const seen = new Set(ocrDocs.map((d) => String(d.original_name || '')));
      for (const d of [...direct, ...viaEmail, ...viaAtt]) {
        const k = String(d.original_name || '');
        if (k && seen.has(k)) continue;
        seen.add(k);
        ocrDocs.push(d);
      }
    }
    let text = '';
    let used = 0;
    for (const d of ocrDocs) {
      const prio = docPriorityName(d.original_name);
      const perCap = prio <= 1 ? 45000 : (prio === 2 ? 20000 : 12000);
      const block = `[${d.original_name}]\n${String(d.ocr_text).slice(0, perCap)}`;
      const sep = text ? '\n\n---\n\n' : '';
      if (text.length + sep.length + block.length > maxChars) {
        const room = maxChars - text.length - sep.length;
        if (room > 800) {
          text += sep + block.slice(0, room);
          used += 1;
        }
        break;
      }
      text += sep + block;
      used += 1;
    }
    return { count: used, chars: text.length, text, docs: ocrDocs };
  }

  /**
   * Зависший calculating после рестарта/обрыва SSE → draft, чтобы можно было пересчитать.
   *
   * D-389 (инцидент 28.10.2026, сессия 895c144b): признаком «жив» был только
   * `updated_at`, а его двигал heartbeat внутри процесса. Любой рестарт
   * (а в тот день их было 10) означал: расчёт мёртв физически, но запись
   * выглядит живой до истечения окна — а после — «Расчёт прерван», хотя
   * человек видел 41% и работал. Хуже: если расчёт УСПЕЛ закончиться до
   * истечения окна, reclaim его не тронет, но и человек не узнает, что
   * результат лежит в БД — он ждёт SSE, которого уже нет.
   *
   * Теперь у записи есть `calc_owner_pid` — PID процесса, который её ведёт.
   * Если PID не совпадает с текущим и процесс мёртв, запись освобождается
   * СРАЗУ, без ожидания окна: сервер точно знает, что расчёт умер.
   * Окно по времени остаётся запасным случаем (зависание без падения).
   *
   * Возвращает true, если сессия была освобождена.
   */
  async function reclaimStaleCalculating(sessionUid, authorId) {
    const { rows } = await db.query(
      `UPDATE tkp_quick_sessions
       SET status = 'draft',
           error_text = COALESCE(error_text, 'Расчёт прерван — можно запустить снова'),
           calc_owner_pid = NULL,
           updated_at = NOW()
       WHERE session_uid = $1
         AND author_id = $2
         AND status = 'calculating'
         AND (
           -- процесс-владелец умер: сервер перезапускался, расчёт не жив
           (calc_owner_pid IS NOT NULL AND calc_owner_pid <> $4)
           -- запасной случай: завис без падения процесса
           OR updated_at < NOW() - make_interval(mins => $3::int)
         )
       RETURNING session_uid`,
      [sessionUid, authorId, STALE_CALCULATING_MIN, process.pid]
    );
    return rows.length > 0;
  }

  /**
   * D-389: кто имеет право работать с сессией просчёта.
   *
   * Инцидент 28.10.2026: пользователь открыл чужой просчёт, и каждый запрос
   * возвращал 404 — снаружи «выкинуло из просчёта», а затем «нельзя запустить».
   * Причина: ВСЕ операции фильтровались по `author_id`.
   *
   * Правило: черновик без объекта — личный (там автор единственный владелец,
   * иначе чужие наброски ТЗ были бы видны всем). Просчёт по ОБЪЕКТУ — общий:
   * его видит автор и те, кому доступен объект. Директора и бухгалтерия видят
   * всё — как в матрице реестра документов.
   *
   * @param {object} db
   * @param {{id:number, role:string}} user
   * @param {object} session — строка tkp_quick_sessions
   * @returns {Promise<boolean>}
   */
  async function canSeeSession(db, user, session) {
    if (!session) return false;
    const role = String(user.role || '').toUpperCase();
    if (role === 'ADMIN') return true;
    if (Number(session.author_id) === Number(user.id)) return true;

    const workId = Number(session.parent_work_id) || null;
    const tenderId = Number(session.tender_id) || null;
    // Чужой черновик без объекта — не показываем: личные наброски ТЗ.
    if (!workId && !tenderId) return false;

    const FULL = ['BUH', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'DIRECTOR',
      'OFFICE_MANAGER', 'HEAD_PM'];
    if (FULL.includes(role)) return true;

    // Объект доступен, если человек по нему ответственный (РП) либо уже имеет
    // видимые документы по этому объекту — та же матрица, что у реестра.
    try {
      if (workId) {
        const own = await db.query(
          `SELECT 1 FROM works w
            WHERE w.id = $1 AND (w.pm_id = $2 OR w.manager_id = $2) LIMIT 1`,
          [workId, user.id]).catch(() => ({ rows: [] }));
        if (own.rows.length) return true;

        const { visibilitySql } = require('../lib/doc-visibility');
        return await (async () => {
          const params = [workId];
          const vis = visibilitySql(params, role, user.id, { scope: 'all' });
          const viaDocs = await db.query(
            `SELECT 1 FROM doc_registry d
              WHERE d.work_id = $1 AND d.deleted_at IS NULL${vis} LIMIT 1`, params);
          return viaDocs.rows.length > 0;
        })();
      }
      // Тендер: автор тендера или его РП.
      const r = await db.query(
        `SELECT 1 FROM pre_tenders pt
          WHERE pt.id = $1 AND (pt.created_by = $2 OR pt.pm_id = $2) LIMIT 1`,
        [tenderId, user.id]).catch(() => ({ rows: [] }));
      return r.rows.length > 0;
    } catch (e) {
      console.warn('[tkp_quick] canSeeSession: ' + (e && e.message));
      return false;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // POST /sessions — Создать сессию
  // ─────────────────────────────────────────────────────────────────────────
  fastify.post('/sessions', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const {
      customer_inn, customer_name, tz_text,
      pre_tender_id, tender_id, parent_work_id,
      reuse_existing
    } = request.body || {};

    // Если пришёл только tender_id (после «ручного разбора» / ensure-tender),
    // подтягиваем связанную заявку — иначе сессия не видит manual_documents
    // и вложения письма, UI пишет «Документов нет».
    let resolvedPreTenderId = pre_tender_id ? Number(pre_tender_id) : null;
    const resolvedTenderId = tender_id ? Number(tender_id) : null;
    if (resolvedTenderId && !resolvedPreTenderId) {
      try {
        const { rows: [link] } = await db.query(
          `SELECT COALESCE(
             (SELECT source_pre_tender_id FROM tenders WHERE id = $1),
             (SELECT id FROM pre_tender_requests WHERE created_tender_id = $1 LIMIT 1)
           ) AS pt_id`,
          [resolvedTenderId]
        );
        if (link && link.pt_id) resolvedPreTenderId = Number(link.pt_id);
      } catch (_) { /* связь необязательна */ }
    }

    // Повторный анализ того же тендера НЕ должен плодить сессии.
    // Дефект 07.11 (тендер 2138): каждый прогон создавал новую сессию,
    // у тендера накопилось 18 сессий. Последняя случайно дала 5 позиций
    // вместо 271 — и именно её видит РП, а прежний полный разбор потерян.
    // Теперь при reuse_existing (и по умолчанию для тендера с готовым
    // состоянием) отдаём существующую сессию — анализ обновит её же.
    if (resolvedTenderId) {
      try {
        const { rows: [exist] } = await db.query(
          `SELECT session_uid, stage, stage_state, pre_tender_id
             FROM tkp_quick_sessions
            WHERE tender_id = $1
              AND stage_state IS NOT NULL
              AND jsonb_array_length(COALESCE(stage_state->'positions', '[]'::jsonb)) > 0
            ORDER BY id DESC LIMIT 1`,
          [resolvedTenderId]
        );
        if (exist && exist.session_uid) {
          let ptOnSession = exist.pre_tender_id ? Number(exist.pre_tender_id) : null;
          if (resolvedPreTenderId && !ptOnSession) {
            await db.query(
              `UPDATE tkp_quick_sessions
                  SET pre_tender_id = $2, updated_at = NOW()
                WHERE session_uid = $1 AND pre_tender_id IS NULL`,
              [exist.session_uid, resolvedPreTenderId]
            ).catch(() => {});
            ptOnSession = resolvedPreTenderId;
          }
          return {
            ok: true,
            reused: true,
            session: {
              session_uid: exist.session_uid,
              tender_id: resolvedTenderId,
              pre_tender_id: ptOnSession || resolvedPreTenderId || null,
              stage: exist.stage || 'intake',
              state: require('../services/mimir-tender-stages').normalizeState(exist.stage_state),
              version: 0
            }
          };
        }
      } catch (e) {
        // Не критично: если не нашли — создадим новую как раньше.
        request.log.warn({ err: e }, 'reuse existing session failed');
      }
    }

    const sessionUid = crypto.randomUUID();

    // Текст вложений: НЕ ждём в запросе. Распаковка 7z/PDF на event loop
    // вешала весь CRM (23.11, очередь :3000=292). Грев в фоне; этап
    // подхватит ai_extracted_text при следующем GET /stage.
    if (resolvedPreTenderId) {
      setImmediate(() => {
        try {
          const attText = require('../services/attachment-text');
          Promise.resolve(attText.extractForPreTenders(db, [resolvedPreTenderId]))
            .catch((e) => request.log.warn({ err: e }, '[tkp_quick] extractForPreTenders bg failed'));
        } catch (e) {
          request.log.warn({ err: e }, '[tkp_quick] extractForPreTenders schedule failed');
        }
      });
    }

    // Предзаполнение из pre_tender_id если передан
    let prefill = {};
    if (resolvedPreTenderId) {
      const { rows: [pt] } = await db.query(
        'SELECT customer_inn, customer_name, work_description FROM pre_tender_requests WHERE id = $1',
        [resolvedPreTenderId]
      );
      if (pt) prefill = { customer_inn: pt.customer_inn, customer_name: pt.customer_name, tz_text: pt.work_description };
    } else if (resolvedTenderId) {
      const { rows: [t] } = await db.query(
        'SELECT customer_inn, customer_name FROM tenders WHERE id = $1 AND deleted_at IS NULL',
        [resolvedTenderId]
      );
      if (t) prefill = { customer_inn: t.customer_inn, customer_name: t.customer_name };
    }

    const { rows: [session] } = await db.query(`
      INSERT INTO tkp_quick_sessions (
        session_uid, author_id,
        customer_inn, customer_name,
        pre_tender_id, tender_id, parent_work_id,
        tz_text, status, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'draft',NOW(),NOW())
      RETURNING *
    `, [
      sessionUid,
      request.user.id,
      customer_inn || prefill.customer_inn || null,
      customer_name || prefill.customer_name || null,
      resolvedPreTenderId || null,
      resolvedTenderId || null,
      parent_work_id || null,
      tz_text || prefill.tz_text || null
    ]);

    return { session };
  });

  // 22.06.2026: единый источник финансов для карты заявки/тендера.
  // Приоритеты: 1) последняя finalized смета из tkp_quick_sessions, 2) последний ТКП.
  // Возвращает {source, totals:{cost,kp_no_vat,kp_with_vat,markup_multiplier,vat_pct}, ref_id}.
  fastify.get('/finance-source', {
    preHandler: [fastify.authenticate]
  }, async (request) => {
    const { pre_tender_id, tender_id } = request.query;
    const ptId = pre_tender_id ? Number(pre_tender_id) : null;
    const tdId = tender_id ? Number(tender_id) : null;
    if (!ptId && !tdId) return { source: 'none', totals: null };

    // 1) Смета из любой последней сессии tkp_quick_sessions (по updated_at).
    //    Не ограничиваемся status='finalized' — РП может перейти в kp_prep с draft-сметой.
    try {
      const r = await db.query(
        `SELECT id, status, estimate_draft, finalized_at, updated_at
           FROM tkp_quick_sessions
          WHERE ((pre_tender_id IS NOT NULL AND pre_tender_id=$1)
              OR (tender_id     IS NOT NULL AND tender_id    =$2))
            AND estimate_draft IS NOT NULL
          ORDER BY COALESCE(finalized_at, updated_at) DESC NULLS LAST, id DESC LIMIT 1`,
        [ptId, tdId]);
      const row0 = r.rows[0];
      const ed0 = row0?.estimate_draft;
      if (ed0) {
        const ed = typeof ed0 === 'string' ? JSON.parse(ed0) : ed0;
        // Поддерживаем 2 схемы:
        // (A) ed.totals = {cost, kp_no_vat, kp_with_vat, markup_multiplier, vat_pct}
        // (B) корневой уровень: ed.subtotal / ed.total_with_vat / ed.total_without_vat / ed.vat_pct + ed.items[].cost
        const totalsBlock = ed?.totals || ed?.analysis?.totals || ed?.ai_meta?.estimate?.totals || null;
        const vatPct = Number(totalsBlock?.vat_pct ?? ed.vat_pct ?? ed.ai_meta?.estimate?.vat_pct) || 20;
        let kpNoVat = Number(totalsBlock?.kp_no_vat) || Number(ed.total_without_vat) || Number(ed.subtotal) || null;
        let kpWithVat = Number(totalsBlock?.kp_with_vat) || Number(ed.total_with_vat) || (kpNoVat ? kpNoVat * (1 + vatPct/100) : null);
        // markup — берём из явного поля (поддерживаем 3 пути)
        let markup = Number(totalsBlock?.markup_multiplier) || Number(ed.markup_multiplier) || Number(ed.ai_meta?.estimate?.markup_multiplier) || null;
        // cost = kp_no_vat / markup (стандартная формула)
        let cost = Number(totalsBlock?.cost) || Number(ed.cost_total) || Number(ed.ai_meta?.estimate?.cost) || null;
        if (!cost && kpNoVat && markup && markup > 0) {
          cost = kpNoVat / markup;
        }
        // если cost так и не нашли — пробуем сумму items
        if (!cost && Array.isArray(ed.items) && ed.items.length) {
          const sum = ed.items.reduce((acc, it) => {
            const c = Number(it.cost) || Number(it.cost_total) || Number(it.cost_planned) || 0;
            return acc + c;
          }, 0);
          if (sum > 0) cost = sum;
        }
        // Обратная: markup из cost/kp если не было
        if (!markup && cost && kpNoVat && cost > 0) markup = kpNoVat / cost;
        const margin = (cost && kpNoVat && kpNoVat > 0) ? ((kpNoVat - cost) / kpNoVat * 100) : null;
        if (kpNoVat || cost) {
          return {
            source: 'estimate',
            ref_id: row0.id,
            status: row0.status,
            totals: { cost, kp_no_vat: kpNoVat, kp_with_vat: kpWithVat, markup_multiplier: markup, margin_pct: margin, vat_pct: vatPct }
          };
        }
      }
    } catch (_) { /* fallback на tkp */ }

    // 2) Fallback: max(total_sum) из tkp
    try {
      const r = await db.query(
        `SELECT id, total_sum, vat_pct FROM tkp
          WHERE ((pre_tender_id IS NOT NULL AND pre_tender_id=$1)
              OR (tender_id     IS NOT NULL AND tender_id    =$2))
            AND total_sum > 0
          ORDER BY total_sum DESC LIMIT 1`,
        [ptId, tdId]);
      if (r.rows[0]) {
        const kp = Number(r.rows[0].total_sum) || 0;
        const vatPct = Number(r.rows[0].vat_pct) || 20;
        return {
          source: 'tkp',
          ref_id: r.rows[0].id,
          totals: { cost: null, kp_no_vat: kp, kp_with_vat: kp * (1 + vatPct/100), markup_multiplier: null, margin_pct: null, vat_pct: vatPct }
        };
      }
    } catch (_) {}

    return { source: 'none', totals: null };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // GET /sessions — Список активных сессий текущего пользователя
  // ─────────────────────────────────────────────────────────────────────────
  fastify.get('/sessions', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request) => {
    // ── Фильтр по объекту (дефект 17.11.2026, карточка 87) ────────────────
    // Параметр `pre_tender_id` (и `tender_id`) приходил, но ИГНОРИРОВАЛСЯ:
    // отдавались все сессии автора подряд. Фронт заявки искал сессию по
    // заявке, получал чужую/никакую и не открывал анализ — РП нажимал
    // «Запустить анализ», и «ничего не происходило» (сессия для 1022 так
    // и не создавалась). Теперь фильтруем, если параметр передан.
    const preId = request.query.pre_tender_id ? Number(request.query.pre_tender_id) : null;
    const tenderId = request.query.tender_id ? Number(request.query.tender_id) : null;
    const params = [request.user.id];
    let where = `author_id = $1 AND status NOT IN ('finalized','abandoned')`;
    if (preId) {
      params.push(preId);
      where += ` AND pre_tender_id = $${params.length}`;
    } else if (tenderId) {
      params.push(tenderId);
      where += ` AND tender_id = $${params.length}`;
    }
    const { rows } = await db.query(`
      SELECT id, session_uid, customer_inn, customer_name, tz_text,
             status, created_at, updated_at, tkp_id, stage,
             pre_tender_id, tender_id,
             -- ── Заполненность сессии (дефект 07.12.2026) ──────────────
             -- Раньше сортировали ТОЛЬКО по created_at. У тендера часто две
             -- сессии: пустая (создана раньше, «приём») и заполненная
             -- (работа РП). Фронт брал rows[0] — пустую — и карточка
             -- выглядела пустой при полной базе. Ровно это видел Денис на
             -- тендере 2230: 44 позиции в базе, пусто на экране.
             jsonb_array_length(COALESCE(stage_state->'positions', '[]'::jsonb)) AS positions_count
      FROM tkp_quick_sessions
      WHERE ${where}
      ORDER BY
        jsonb_array_length(COALESCE(stage_state->'positions', '[]'::jsonb)) DESC,
        created_at DESC
      LIMIT 50
    `, params);
    return { sessions: rows, session: rows[0] || null };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // GET /sessions/:uid
  // ─────────────────────────────────────────────────────────────────────────
  fastify.get('/sessions/:uid', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    await reclaimStaleCalculating(request.params.uid, request.user.id);
    // D-389: читать сессию может не только автор — но и тот, кому доступен
    // объект просчёта (см. canSeeSession). Иначе коллега получал 404.
    const { rows: [session] } = await db.query(
      'SELECT * FROM tkp_quick_sessions WHERE session_uid = $1',
      [request.params.uid]
    );
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }
    return { session };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Этапы Мимира: GET /sessions/:uid/stage, POST /stage, /stage/answer, /stage/patch
  // ─────────────────────────────────────────────────────────────────────────
  const stageSvc = require('../services/mimir-tender-stages');

  async function loadSessionForStages(uid) {
    const { rows: [session] } = await db.query(
      'SELECT * FROM tkp_quick_sessions WHERE session_uid = $1', [uid]
    );
    return session || null;
  }

  fastify.get('/sessions/:uid/stage', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }
    const s = await stageSvc.loadStage(db, request.params.uid);
    // Категории и методы — для выпадающего списка в таблице объёмов.
    let categories = [];
    try {
      // ── Схема входов нужна карточке, а не только серверу (23.11.2026) ──
      // Без `input_schema_json` карточка знала только «вид работ + способ +
      // объём» и не могла спросить то, без чего норма отказывается считать:
      // Ду трубы, число стыков, объём контура, циклы, площадь пластин.
      // Итог: 13 услуг из 42 были недостижимы из ведомости — норма отвечала
      // «Укажите Ду, мм», а поля для Ду не существовало нигде в UI.
      categories = (await db.query(
        `SELECT code, title, methods_json, input_schema_json
           FROM work_norm_categories WHERE is_active ORDER BY sort_order`
      )).rows;
    } catch (_) { /* справочник необязателен для отрисовки */ }

    // ── Документы в шапке этапа (дефект 17.11.2026, тендер 2172) ──────────
    // Раньше отдавались только `tz_attachments` — файлы, загруженные ЧЕРЕЗ
    // МОДАЛКУ. У тендера, пришедшего из реестра, их нет (у 2172 — 0), хотя
    // в `documents` лежат 7 файлов, 6 из них с распознанным текстом на
    // 37 580 символов. UI рисовал пустой список, а если и рисовал — писал
    // «нет текста», потому что поля не совпадали. Теперь отдаём реальные
    // документы тендера с длиной текста.
    let documents = [];
    let docsForQuestions = [];
    try {
      // ── Заявка: manual_documents + вложения письма (дефект 17.11.2026) ──
      // Раньше ветка была только для тендера, и на заявке список документов
      // всегда пуст: РП загрузил ТЗ в карточку, а модалка писала «Документов
      // нет». Теперь для pre_tender_id собираем ручные документы (файлы
      // uploads/pre_tenders/<id>/) и вложения письма-источника.
      // Важно: грузим и когда у сессии УЖЕ есть tender_id (ensure-tender /
      // ручной разбор) — иначе после связки заявка↔тендер снова «Документов нет».
      if (session.pre_tender_id) {
        const ptRes = await db.query(
          'SELECT manual_documents, email_id FROM pre_tender_requests WHERE id=$1',
          [session.pre_tender_id]).catch(() => ({ rows: [] }));
        const pt = ptRes.rows[0] || {};
        const manual = Array.isArray(pt.manual_documents) ? pt.manual_documents : [];
        const nodePath = require('path');
        const fsx = require('fs');
        const extractor = require('../services/attachment-text');
        for (const m of manual) {
          const name = String(m.original_name || m.filename || '').trim();
          if (!name) continue;
          const rel = String(m.path || '').replace(/\\/g, '/');
          const abs = rel ? nodePath.join(__dirname, '..', '..', rel) : null;
          let text = '';
          try {
            if (abs && fsx.existsSync(abs)) {
              const ext = nodePath.extname(name).toLowerCase();
              if (ext === '.txt' || ext === '.csv' || ext === '.md') {
                text = fsx.readFileSync(abs, 'utf8');
              } else {
                const res = await extractor.extractFile(abs, name, m.mime_type);
                if (res && res.ok) text = String(res.text || '');
              }
            }
          } catch (_) { text = ''; }
          // Документ без текста в шапке не показываем — он не помогает анализу.
          if (text.trim().length <= 20) continue;
          documents.push({
            original_name: name,
            size: m.size || null,
            ocr_status: 'done',
            text_len: text.length
          });
          docsForQuestions.push({ original_name: name, ocr_text: text });
        }
        // Вложения письма-источника (если есть).
        // Показываем ВСЕ файлы (включая архивы/PDF без текста) — иначе РП
        // видит «Документов нет», хотя в письме лежат 7z+PDF (карточка #95).
        // В анализ текста уходят только те, у кого text_len > 20.
        if (pt.email_id) {
          const att = await db.query(
            `SELECT filename AS original_name, size,
                    length(COALESCE(ai_extracted_text,'')) AS text_len,
                    left(COALESCE(ai_extracted_text,''), 12000) AS ocr_text_tail
               FROM email_attachments WHERE email_id=$1 ORDER BY id`,
            [pt.email_id]).catch(() => ({ rows: [] }));
          const seenNames = new Set(documents.map((d) => String(d.original_name || '')));
          for (const a of att.rows) {
            const name = String(a.original_name || '');
            if (name && seenNames.has(name)) continue;
            if (name) seenNames.add(name);
            const tlen = Number(a.text_len) || 0;
            documents.push({
              original_name: name || 'вложение',
              size: a.size || null,
              ocr_status: tlen > 20 ? 'done' : 'pending',
              text_len: tlen
            });
            if (tlen > 20) docsForQuestions.push(a);
          }
        }
      }
      const docsQ = session.tender_id
        ? await db.query(
          `SELECT original_name, size, ocr_status,
                  length(trim(COALESCE(ocr_text,''))) AS text_len,
                  left(COALESCE(ocr_text,''), 12000) AS ocr_text_tail
             FROM documents
            WHERE tender_id = $1
            ORDER BY id`, [session.tender_id])
        : { rows: [] };
      documents = documents.concat(docsQ.rows.map((d) => ({
        original_name: d.original_name,
        size: d.size,
        ocr_status: d.ocr_status,
        text_len: Number(d.text_len) || 0
      })));
      docsForQuestions = docsForQuestions.concat(docsQ.rows);
    } catch (_) { /* документы необязательны для отрисовки */ }

    return {
      ...s,
      documents,
      labels: stageSvc.STAGE_LABELS,
      analysis_stages: stageSvc.ANALYSIS_STAGES,
      calc_stages: stageSvc.CALC_STAGES,
      categories,
      // Вопросы для звонка и контакт заказчика — считаются из сохранённого
      // состояния объёмов и текста ТЗ, поэтому доступны на любом этапе.
      //
      // ── Текст для фильтра вопросов — из ДОКУМЕНТОВ (дефект 17.11.2026) ──
      // Раньше сюда шёл только `session.tz_text` (описание работ из карточки).
      // У тендера 2172 оно пустое, хотя документы содержат 37 580 символов,
      // где наряд-допуск, вода и слив раствора расписаны. Фильтр не видел
      // текста и пропускал все вопросы как «не раскрытые» — РП получал
      // ровно те «глупые вопросы», на которые жаловался.
      call_questions: stageSvc.callQuestionsFromDv(
        { positions: (s.state && s.state.positions) || [] },
        {
          tz_text: [session.tz_text || '',
            docsForQuestions.map((d) => d.ocr_text_tail || '').join('\n')].filter(Boolean).join('\n')
        }
      ),
      contact: stageSvc.extractContact(session.tz_text || ''),
      can_finish_tech: stageSvc.canFinishTech(s.state)
    };
  });

  fastify.post('/sessions/:uid/stage', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }
    try {
      const b = request.body || {};
      return await stageSvc.saveStage(db, request.params.uid, {
        stage: b.stage,
        state: b.state,
        expectedVersion: b.expected_version
      });
    } catch (e) {
      return reply.code(e.statusCode || 500).send({ error: e.message });
    }
  });

  /**
   * POST /sessions/:uid/stage/files — приложить документы прямо в модалке этапов.
   *
   * РП может прислать файлы двумя путями:
   *   1) здесь — они уходят в сессию и сразу участвуют в анализе;
   *   2) в карточку тендера — тогда анализ читает их из кэша OCR.
   * Оба пути поддерживаются, файл после загрузки не нужно прикреплять повторно.
   */
  fastify.post('/sessions/:uid/stage/files', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }

    const data = await request.file();
    if (!data) return reply.code(400).send({ error: 'Файл не передан' });

    const filename = data.filename || 'document';
    const mime = data.mimetype || '';
    let buffer;
    try { buffer = await data.toBuffer(); } catch (_) {
      return reply.code(400).send({ error: 'Не удалось прочитать файл' });
    }
    if (!buffer || !buffer.length) {
      return reply.code(400).send({ error: 'Файл пустой — скачайте заново и приложите' });
    }
    if (data.file && data.file.truncated) {
      return reply.code(413).send({ error: 'Файл больше допустимого размера' });
    }

    // Проверка сигнатуры: битые «PDF» от прокси не должны доходить до распознавания.
    try {
      const { checkFileSignature, explainSignatureFailure } = require('../lib/file-signature');
      const ext = require('path').extname(filename).toLowerCase();
      const sig = checkFileSignature(buffer, ext);
      if (!sig.ok) {
        return reply.code(422).send({
          error: 'file_corrupted',
          message: explainSignatureFailure(sig, filename)
        });
      }
    } catch (_) { /* проверка сигнатур необязательна */ }

    // Текст: txt/csv читаем напрямую, остальное отдаём распознаванию.
    let text = '';
    const ext = require('path').extname(filename).toLowerCase();
    if (['.txt', '.csv', '.md', '.json'].includes(ext)) {
      text = buffer.toString('utf8').slice(0, 200000);
    } else {
      try {
        const tkpParser = require('../services/tkp-parser');
        const parsed = await tkpParser.extractTextFromBuffer
          ? await tkpParser.extractTextFromBuffer(buffer, filename)
          : null;
        if (parsed && parsed.text) text = String(parsed.text).slice(0, 200000);
      } catch (_) { /* распознавание попробуем позже, в анализе */ }
    }

    const attachments = Array.isArray(session.tz_attachments) ? session.tz_attachments.slice() : [];
    const item = {
      filename,
      original_name: filename,
      mime_type: mime,
      size: buffer.length,
      ocr_text: text,
      uploaded_at: new Date().toISOString(),
      source: 'stage_modal'
    };
    attachments.push(item);
    await db.query(
      `UPDATE tkp_quick_sessions SET tz_attachments = $2::jsonb, updated_at = NOW()
        WHERE session_uid = $1`,
      [request.params.uid, JSON.stringify(attachments)]
    );

    return {
      ok: true,
      file: {
        original_name: filename,
        size: buffer.length,
        text_len: text.length,
        has_text: text.length > 40
      },
      attachments: attachments.map((a) => ({
        original_name: a.original_name || a.filename,
        size: a.size || 0,
        text_len: String(a.ocr_text || '').length
      }))
    };
  });

  /**
   * POST /sessions/:uid/stage/answer — ответ на пробел этапа clarify.
   * Тело: { gap_id, text } | { gap_id, later:true } | { gap_id, continue_without:true }
   */
  fastify.post('/sessions/:uid/stage/answer', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }
    const b = request.body || {};
    if (!b.gap_id) return reply.code(400).send({ error: 'gap_id обязателен' });

    const cur = await stageSvc.loadStage(db, request.params.uid);
    let state = cur.state;

    if (b.later) {
      return { stage: cur.stage, state, version: cur.version, deferred: true };
    }

    if (b.continue_without) {
      try {
        state = stageSvc.waiveGap(state, b.gap_id);
      } catch (e) {
        return reply.code(e.statusCode || 400).send({ error: e.message });
      }
    } else if (typeof b.text === 'string' && b.text.trim()) {
      state = stageSvc.resolveGap(state, b.gap_id, {
        answer: b.text.trim(), resolved_at: new Date().toISOString()
      });
      // Ответ про СРОК запоминаем отдельным полем: из него считается окно дат
      // и число бригад. Иначе РП ответил «30 дней», а план взял другое окно.
      if (b.gap_id === 'schedule_days') {
        const sched = require('../services/schedule-extract');
        const parsed = sched.extractSchedule(b.text.trim());
        const days = Number(parsed && parsed.days) > 0
          ? Number(parsed.days)
          : (Number(String(b.text).replace(/[^\d.,]/g, '').replace(',', '.')) || null);
        if (days > 0) {
          state.schedule_days = days;
          state.schedule = Object.assign({}, state.schedule || {}, {
            days,
            source: 'rp',
            raw: b.text.trim(),
            mode: (parsed && parsed.mode) || (state.schedule && state.schedule.mode) || null
          });
        }
      }
      // Текст объёмов сразу подмешиваем в ТЗ — иначе следующий расчёт снова спросит.
      if (b.gap_id === 'volume' || b.gap_id === 'tz') {
        await db.query(
          `UPDATE tkp_quick_sessions
              SET tz_text = COALESCE(NULLIF(tz_text, ''), '') ||
                            CASE WHEN COALESCE(tz_text,'') = '' THEN '' ELSE E'\n\n' END || $2,
                  updated_at = NOW()
            WHERE session_uid = $1`,
          [request.params.uid, 'Уточнение по объёмам: ' + b.text.trim()]
        );
      }
    } else {
      return reply.code(400).send({ error: 'Нужен text, later или continue_without' });
    }

    const remaining = state.gaps.filter((g) => !g.resolved);
    const blocking = remaining.filter((g) => g.blocking).length;
    const out = await stageSvc.saveStage(db, request.params.uid, {
      stage: blocking === 0 ? 'read' : 'clarify',
      state,
      expectedVersion: b.expected_version
    });
    return { ...out, blocking_left: blocking };
  });

  /**
   * POST /sessions/:uid/mtr — правка перечня МТР РП (добавить/удалить/изменить).
   *
   * ── Зачем (требование РП 15.11.2026) ────────────────────────────────────
   * «РП должен иметь возможность сам добавить МТР или удалить, поменять
   * название, количество». Агент и справочник дают основу; за РП остаётся
   * правда о том, что реально есть и что надо докупить.
   *
   * Тело: { action?: 'replace'|'add'|'update'|'remove', item?, id?, patch?, items?,
   *         expected_version? }
   *   items  — заменить весь перечень (replace);
   *   item   — добавить позицию { name, qty, unit, price?, source? };
   *   id     — id/имя позиции для update/remove; patch — что менять.
   *
   * Правило цен: позиция закупки без цены → помечается `price_missing`.
   * Закрыть анализ с такими нельзя (требование: «без цен анализ не закрыть»).
   *
   * @returns {ok, mtr, prices_ok, missing_prices, version}
   */
  fastify.post('/sessions/:uid/mtr', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }

    const b = request.body || {};
    try {
      const cur = await stageSvc.loadStage(db, request.params.uid);
      const state = cur.state || {};
      const list = Array.isArray(state.mtr_suggestions)
        ? state.mtr_suggestions.slice() : [];

      const num = (v) => (Number(v) > 0 ? Number(v) : 0);
      const keyOf = (r) => String((r && (r.id || r.name)) || '').toLowerCase().trim();

      const action = String(b.action || 'replace');

      if (action === 'replace' && Array.isArray(b.items)) {
        list.length = 0;
        b.items.forEach((it) => { if (it && it.name) list.push(Object.assign({}, it)); });
      } else if (action === 'add' && b.item && b.item.name) {
        const it = Object.assign({}, b.item);
        // Новая строка РП: источник помечаем 'rp', чтобы отличать от агента.
        it.source = it.source || 'rp';
        it.added_by_rp = true;
        it.qty = num(it.qty) || 1;
        list.push(it);
      } else if (action === 'update' && b.id != null) {
        const k = String(b.id).toLowerCase().trim();
        const idx = list.findIndex((r) => keyOf(r) === k || String(r.id || '') === String(b.id));
        if (idx < 0) return reply.code(404).send({ ok: false, error: 'Позиция МТР не найдена' });
        const patch = b.patch || {};
        const allow = ['name', 'qty', 'unit', 'price', 'source', 'note', 'share_pct', 'inventory_number', 'stock_qty'];
        for (const f of allow) {
          if (patch[f] !== undefined) list[idx][f] = patch[f];
        }
        if (patch.qty !== undefined) list[idx].qty = num(patch.qty) || 1;
        list[idx].edited_by_rp = true;
        list[idx].rp_edited_at = new Date().toISOString();
      } else if (action === 'remove' && b.id != null) {
        const k = String(b.id).toLowerCase().trim();
        const idx = list.findIndex((r) => keyOf(r) === k || String(r.id || '') === String(b.id));
        if (idx < 0) return reply.code(404).send({ ok: false, error: 'Позиция МТР не найдена' });
        // Не удаляем физически: помечаем, чтобы пересборка МТР не вернула её
        // обратно. Иначе «РП удалил, а агент снова добавил».
        list[idx].removed_by_rp = true;
        list[idx].removed_at = new Date().toISOString();
      } else {
        return reply.code(400).send({
          ok: false,
          error: 'Нужен action: replace (items) | add (item) | update (id+patch) | remove (id)'
        });
      }

      // ── Цены: без них анализ не закрыть (требование РП) ─────────────────
      // Считаем незаполненные только по позициям ЗАКУПКИ: складская позиция
      // уже наша, её цена нулевая законно.
      const active = list.filter((r) => !r.removed_by_rp);
      const missingPrices = active.filter((r) => {
        const src = String(r.source || '');
        if (src === 'warehouse') return false;
        return !(Number(r.price) > 0);
      });

      const next = stageSvc.normalizeState(Object.assign({}, state, {
        mtr_suggestions: list,
        mtr_prices_ok: missingPrices.length === 0,
        mtr_missing_prices: missingPrices.length
      }));
      const saved = await stageSvc.saveStage(db, request.params.uid, {
        stage: cur.stage, state: next, expectedVersion: b.expected_version
      });

      return {
        ok: true,
        mtr: active,
        total: active.length,
        prices_ok: missingPrices.length === 0,
        missing_prices: missingPrices.length,
        missing_names: missingPrices.slice(0, 20).map((r) => r.name),
        hint: missingPrices.length
          ? 'У ' + missingPrices.length + ' позиций закупки нет цены — без цены анализ не закрыть. '
            + 'Поставьте цену (примерную ИИ или свою) на этапе анализа.'
          : null,
        version: saved.version
      };
    } catch (e) {
      request.log.error({ err: e }, 'mtr patch failed');
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  /**
   * POST /sessions/:uid/stage/expert-norms — подобрать нормы веб-поиском.
   *
   * ── Зачем (требование РП 14.11.2026) ────────────────────────────────────
   * Когда в справочнике нормы нет (пескоструй, расчистка, нестандартные
   * работы), позиция остаётся без чел·ч, а значит без срока и цены.
   * Здесь отдельный проход: по каждой такой позиции ищем норму в вебе и
   * превращаем в ЧЕРНОВИК нормы. РП видит число, источник и решает —
   * подтвердить или поправить руками.
   *
   * Тело: { limit?, allow_web?, expected_version? }
   * @returns {ok, proposed, failed, items[]}
   */
  fastify.post('/sessions/:uid/stage/expert-norms', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }

    const b = request.body || {};
    const limit = Math.max(1, Math.min(20, Number(b.limit) || 10));
    const workNorms = require('../services/work-norms');
    const expert = require('../services/expert-norms');
    const aiProvider = require('../services/ai-provider');

    try {
      const cur = await stageSvc.loadStage(db, request.params.uid);
      const positions = (cur.state && cur.state.positions) || [];
      const catalog = await workNorms.loadCatalog(db);

      // Кандидаты: позиции, для которых норма не посчиталась.
      const need = [];
      for (const p of positions) {
        // ── Позиция БЕЗ категории — тоже кандидат (14.11.2026) ─────────
        // На #2165 «пескоструйная зачистка корпуса печи» категории нет:
        // в справочнике 12 категорий, абразивной очистки среди них нет.
        // Раньше эксперт-проход такие позиции пропускал, и они навсегда
        // оставались без нормы. Теперь модель по веб-поиску определяет
        // и вид работы, и норму — РП получает черновик.
        if (!p.category_code) {
          need.push(Object.assign({}, p, { _needs_category: true }));
          continue;
        }
        const { inputsForPosition } = require('../services/norm-inputs');
        const inputs = inputsForPosition(p, catalog);
        let pv = null;
        try {
          const bundle = await workNorms.tryNormPreviewForEstimate(db, {
            work: { work_title: p.name },
            norm_inputs: {
              category_code: p.category_code,
              method_code: p.method_code,
              inputs,
              fouling: p.fouling || 'medium'
            }
          });
          pv = bundle && bundle.preview;
        } catch (_) { pv = null; }
        // Интересуют только «нормы нет» — не «нужны данные».
        // Missing norm — это isMissingNormError; нужен ввод — другая история.
        if (pv && pv.ok) continue;
        const err = String((pv && pv.error) || '');

        // ── Объём ЕСТЬ, а норма его не принимает (дефект 16.11.2026) ─────
        // Тендер 2168 (АЭМ): «Демонтаж металлоконструкций — 103 т». Объём в
        // ДВ есть, но норма для этой категории объявлена в шт/смену и тонны
        // не принимает — позиция честно отвечала «Укажите количество
        // аппаратов/узлов». Раньше фильтр ниже (`/Укажите/` → continue)
        // отправлял её в «нужны данные», и эксперт её НЕ видел. Хотя именно
        // здесь эксперт и нужен: подобрать норму в т/смену по ЕНиР.
        //
        // Кандидат: объём > 0 в ДВ, но норма отвечает «Укажите …» — значит
        // дело не в отсутствии данных, а в неподходящей единице справочника.
        const hasVolume = Number(p.volume) > 0;
        const unitMismatch = hasVolume && /укажите/i.test(err)
          && /аппарат|подъём|подъем|стык|цикл|объём ёмкости|объем емкости/i.test(err);
        if (unitMismatch) { need.push(p); continue; }

        if (/Укажите|нужн|укажите/i.test(err)) continue;  // данных не хватает, не нормы
        need.push(p);
      }

      const slice = need.slice(0, limit);
      const items = [];
      let proposed = 0;
      let failed = 0;

      for (const p of slice) {
        const res = await expert.proposeExpertNorm({
          db,
          aiProvider,
          position: p,
          allowWeb: b.allow_web !== false
        });
        if (!res.ok) {
          failed += 1;
          items.push({ id: p.id, name: p.name, ok: false, error: res.error });
          continue;
        }
        const saved = await expert.saveDraftRate(db, {
          category_code: res.category_code || p.category_code,
          // ── Метод — от ПОЗИЦИИ, не от модели (дефект 16.11.2026) ──────
          // На 2168 «Демонтаж металлоконструкций, 103 т» позиция имела
          // method_code='dismount', а модель вернула 'mount'. Норма легла в
          // mount, и расчёт её не нашёл: previewCalc ищет норму по методу
          // позиции (dismount), а там по-прежнему только «шт/смену».
          //
          // Метод определяет таблица категории — это справочная истина.
          // Модель может ошибиться в названии, но не в том, какая позиция
          // у РП в ведомости. Поэтому позиция главнее.
          method_code: p.method_code || res.method_code,
          position_name: p.name,
          rate: res.rate,
          evidence: res.evidence
        });
        if (!saved.ok) {
          failed += 1;
          items.push({ id: p.id, name: p.name, ok: false, error: saved.error });
          continue;
        }
        proposed += 1;
        items.push({
          id: p.id,
          name: p.name,
          ok: true,
          norm_id: saved.id,
          value: res.rate.value_medium,
          unit: res.rate.unit,
          crew: res.rate.crew_json,
          basis: 'черновик, не подтверждён РП',
          evidence: {
            query: res.evidence && res.evidence.query,
            citations: (res.evidence && res.evidence.citations) || [],
            note: res.rate.note
          }
        });
        // Обновляем позицию: норма-черновик видна сразу, но помечена.
        const idx = positions.findIndex((x) => String(x.id) === String(p.id));
        if (idx >= 0) {
          const cp = positions[idx];
          cp.norm_expert = {
            id: saved.id,
            value: res.rate.value_medium,
            unit: res.rate.unit,
            crew: res.rate.crew_json,
            basis: 'expert_web',
            confirmed: false,
            citations: (res.evidence && res.evidence.citations) || []
          };
        }
      }

      // Сохраняем состояние с пометками экспертных норм.
      if (proposed > 0) {
        await stageSvc.saveStage(db, request.params.uid, {
          stage: cur.stage,
          state: Object.assign({}, cur.state, { positions }),
          expectedVersion: b.expected_version
        });
      }

      return {
        ok: true,
        candidates: need.length,
        tried: slice.length,
        proposed,
        failed,
        items,
        hint: proposed > 0
          ? 'Нормы сохранены как ЧЕРНОВИКИ (is_active=false). Проверьте число и источник, затем подтвердите в Справочнике — иначе в смету они не пойдут.'
          : null
      };
    } catch (e) {
      request.log.error({ err: e }, 'stage/expert-norms failed');
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  /**
   * POST /sessions/:uid/stage/expert-norms/apply — подтвердить черновик нормы.
   *
   * ── Зачем (дефект 16.11.2026, тендер 2168) ────────────────────────────────
   * Подбор экспертной нормы сохраняет её как ЧЕРНОВИК (is_active = false):
   * веб-находка не должна сама попасть в смету. Но подтвердить черновик было
   * НЕЧЕМ — в справочнике галочка есть, а в карточке этапа нет. РП видел
   * «предложено 2,5 т/смену», нажимал «Подобрать» снова — и получал тот же
   * черновик (frozen). Круг замкнут: норма есть, применить нельзя, 12 позиций
   * демонтажа висят без часов.
   *
   * Теперь: РП видит число, единицу и источник, нажимает «Применить норму» —
   * is_active = true, confidence повышается. Только после этого норма идёт
   * в расчёт. Аудит пишется в work_norm_change_log.
   */
  fastify.post('/sessions/:uid/stage/expert-norms/apply', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }

    const rateId = Number((request.body || {}).rate_id);
    if (!Number.isFinite(rateId) || rateId <= 0) {
      return reply.code(400).send({ ok: false, error: 'Не указан rate_id' });
    }

    try {
      const row = (await db.query(
        `SELECT id, code, category_code, method_code, unit, rate_default, basis, is_active
           FROM work_norm_rates WHERE id = $1`, [rateId]
      )).rows[0];
      if (!row) return reply.code(404).send({ ok: false, error: 'Норма не найдена' });

      // Подтверждать можно только экспертный черновик: проверенную норму
      // этот эндпоинт не трогает — иначе РП мог бы незаметно изменить
      // справочную норму одним нажатием из карточки этапа.
      if (row.basis !== 'expert_web') {
        return reply.code(409).send({
          ok: false, error: 'Это не экспертный черновик — менять можно только в справочнике',
          code: 'not_expert_draft', basis: row.basis
        });
      }

      await db.query(
        `UPDATE work_norm_rates
            SET is_active = true, confidence = 0.9, updated_at = NOW(), updated_by = $2
          WHERE id = $1`,
        [rateId, request.user.id]
      );
      await db.query(
        `INSERT INTO work_norm_change_log
           (entity_type, entity_id, category_code, action, after_json, comment, user_id, created_at)
         VALUES ('rate', $1, $2, 'expert_approved', $3::jsonb, $4, $5, NOW())`,
        [rateId, row.category_code || null,
          JSON.stringify({ code: row.code, unit: row.unit, rate: row.rate_default }),
          'подтверждено из карточки этапа (экспертная норма)', request.user.id]
      ).catch(() => {});  // журнал не должен валить подтверждение

      // Пересчитать этап: норма стала активной, часы должны появиться.
      let recalc = null;
      try {
        const stageSvc = require('../services/mimir-tender-stages');
        const cur = await stageSvc.loadStage(db, request.params.uid);
        const positions = (cur.state && cur.state.positions) || [];
        const catalog = await (require('../services/work-norms')).loadCatalog(db);
        const { inputsForPosition } = require('../services/norm-inputs');
        let covered = 0;
        for (const p of positions) {
          const inputs = inputsForPosition(p, catalog);
          const bundle = await (require('../services/work-norms')).tryNormPreviewForEstimate(db, {
            work: { work_title: p.name },
            norm_inputs: {
              category_code: p.category_code, method_code: p.method_code,
              inputs, fouling: p.fouling || 'medium'
            }
          });
          const pv = bundle && bundle.preview;
          if (pv && pv.ok && Number(pv.results && pv.results.man_hours) > 0) {
            p.mh = Math.round(Number(pv.results.man_hours) * 100) / 100;
            p.norm = Object.assign({}, pv, { mh: p.mh });
            covered += 1;
          }
        }
        recalc = { ok: true, covered, total: positions.length };
      } catch (e) {
        request.log.warn({ err: e.message }, 'recalc after expert approve skipped');
        recalc = { ok: false, error: e.message };
      }

      return { ok: true, rate_id: rateId, unit: row.unit, recalc,
        hint: 'Норма применена. Позиции пересчитаны — проверьте часы в таблице.' };
    } catch (e) {
      request.log.error({ err: e }, 'stage/expert-norms/apply failed');
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  /**
   * POST /sessions/:uid/stage/request-docs — запросить документы у ТО по почте.
   *
   * ── Зачем (требование РП 14.11.2026) ────────────────────────────────────
   * Когда Мимир уверен, что объёмов нет, РП идёт к ТО и просит документы.
   * Ходить ногами и формулировать запрос каждый раз — потеря времени, а
   * забыть позицию легко. Здесь РП нажимает кнопку, письмо уходит от ЕГО
   * ящика на адрес ТО, с перечнем того, чего не хватает.
   *
   * Тело: { to?, subject?, text?, include_positions?: boolean,
   *         expected_version? }
   *   to — если не задан, берётся из настроек `to_requests_email`,
   *        иначе из настроек CRM-копии (чтобы письмо не потерялось).
   *
   * @returns {ok, sent, to, subject, positions_count, error?}
   */
  fastify.post('/sessions/:uid/stage/request-docs', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }

    const b = request.body || {};
    try {
      const cur = await stageSvc.loadStage(db, request.params.uid);
      const state = cur.state || {};
      const positions = state.positions || [];

      // Позиции без объёма — предмет запроса. Если их нет, запрос бессмысленен.
      const noVol = positions.filter((p) => !(Number(p.volume) > 0) && !p.is_labor_input);

      // Адрес ТО: тело → настройка → CRM-копия (чтобы не потерялось).
      const mailer = require('../services/crm-mailer');
      let to = String(b.to || '').trim();
      if (!to) {
        try {
          const s = await db.query("SELECT value_json FROM settings WHERE key='to_requests_email' LIMIT 1");
          if (s.rows[0]) {
            let v = s.rows[0].value_json;
            try { v = JSON.parse(v); } catch (_) { /* строка как есть */ }
            if (typeof v === 'string' && v.includes('@')) to = v.trim();
          }
        } catch (_) { /* настройки может не быть */ }
      }
      if (!to) {
        to = (await mailer.getCrmCopyAddress(db)) || '';
      }
      if (!to) {
        return reply.code(400).send({
          ok: false,
          error: 'Не указан адрес ТО. Задайте `to` в запросе или настройку `to_requests_email`.'
        });
      }

      // Тема и текст: если РП не дал — собираем из позиций.
      // ── Тема должна быть понятной ТО (15.11.2026) ────────────────────────
      // ТО получает десятки писем. «Нужны объёмы» без номера тендера и
      // предмета закупки не даёт понять, к чему ответ. Поэтому в теме:
      // номер тендера, заказчик и первые 60 символов предмета.
      const tenderLabel = (session.customer_name || '') + (session.tender_id ? ' (#' + session.tender_id + ')' : '');
      const subjectTail = String(session.tender_title || session.title || '')
        .replace(/\s+/g, ' ').trim().slice(0, 60);
      const subject = String(b.subject || '').trim()
        || ('Запрос объёмов по тендеру №' + (session.tender_id || '—')
          + ' — ' + (session.customer_name || 'АСГАРД')
          + (subjectTail ? ': ' + subjectTail : '')).slice(0, 180);

      let text = String(b.text || '').trim();
      if (!text) {
        const lines = noVol.slice(0, 60).map((p, i) => {
          const u = p.unit ? ' (' + p.unit + ')' : '';
          const need = (p.norm && p.norm.error) ? ' — ' + p.norm.error : '';
          return (i + 1) + '. ' + p.name + u + need;
        });
        const more = noVol.length > 60 ? '\n… и ещё ' + (noVol.length - 60) + ' позиций' : '';
        // ── Письмо должно быть понятным без звонка (15.11.2026) ───────────
        // ТО — не наш сотрудник: он не знает, что такое «тендер #2164» в
        // интерфейсе CRM. Поэтому в письме: кто мы, по какому предмету
        // закупки вопрос, что именно нужно и в каком виде ответить.
        // Строка «ответьте на это письмо» решает и техническую задачу:
        // ответ приходит в тред, CRM находит тендер по in_reply_to и
        // автоматически подгружает вложения в анализ.
        text = 'Добрый день!\n\n'
          + 'ООО «Асгард Сервис» готовит расчёт по тендеру'
          + (session.tender_id ? ' №' + session.tender_id : '')
          + (session.customer_name ? ' (' + session.customer_name + ')' : '') + '.'
          + (subjectTail ? '\nПредмет закупки: ' + subjectTail + '.' : '')
          + '\n\nВ приложенной документации не хватает объёмов по позициям ниже — '
          + 'без них нельзя посчитать трудоёмкость и стоимость:\n\n'
          + (lines.length ? lines.join('\n') + more : '(перечень не задан)')
          // ── Вопросы анализа в письме (дефект 16.11.2026, 1017) ────────
          // Мимир формулирует конкретные вопросы по ТЗ («марки и типоразмеры
          // 8 пластинчатых Alfa Laval», «площадь теплообмена или число
          // пластин»). Они сохраняются в `state.questions`, но в письмо не
          // попадали — ТО получал общий список позиций и переспрашивал.
          + (() => {
            const qs = Array.isArray(state.questions) ? state.questions.filter(Boolean) : [];
            if (!qs.length) return '';
            return '\n\nДополнительно просим уточнить:\n\n'
              + qs.slice(0, 12).map((q, i) => (i + 1) + '. ' + String(q)).join('\n');
          })()
          + '\n\nПросим прислать по каждой позиции количество и единицу измерения. '
          + 'Если есть ведомость объёмов, дефектная ведомость или паспорт оборудования — '
          + 'пришлите файлом (Excel, Word или PDF), мы заполним ведомость автоматически.\n\n'
          + 'Достаточно ответить на это письмо, приложив файлы: они попадут '
          + 'напрямую в расчёт по этому тендеру.\n\n'
          + 'С уважением,\nотдел расчётов ООО «Асгард Сервис»\n'
          + (request.user && request.user.email ? request.user.email : 'crm@asgard-service.com');
      }

      // ── Письмо ОТ КОМПАНИИ, а не от личного ящика РП ─────────────────
      // Требование РП 15.11.2026: запрос документов — письмо организации.
      // Ответы должны приходить в общий ящик: личный ящик уходит в отпуск,
      // меняется, и переписка по тендеру теряется.
      //
      // Отправитель — тот же, что у автоответов CRM (primary/copy_target →
      // settings.smtp_config), имя «АСГАРД CRM». Reply-To — личный ящик РП:
      // ТО видит, кому отвечать, но переписка остаётся в компании.
      const res = await mailer.sendCrmSystemEmail(db, {
        to,
        subject,
        text,
        replyTo: request.user.email || undefined,
        // Тендер в исходящем письме — якорь для авто-подхвата ответа:
        // imap найдёт его по in_reply_to и привяжет вложения к тендеру.
        tender_id: session.tender_id || null,
        email_type: 'tender_docs_request'
      });

      if (res && res.ok === false) {
        return reply.code(400).send({
          ok: false,
          sent: false,
          to,
          error: res.skipped === 'unsafe_recipients'
            ? 'Адрес ТО не прошёл проверку безопасности: ' + JSON.stringify(res.bad || [])
            : (res.skipped === 'no_transport'
              ? 'Не настроен почтовый ящик компании (email_accounts primary/copy_target или settings.smtp_config)'
              : (res.error || 'письмо не отправлено'))
        });
      }

      // Фиксируем факт запроса в состоянии: РП видит, что письмо ушло и когда.
      try {
        const next = Object.assign({}, state, {
          docs_request: {
            sent_at: new Date().toISOString(),
            to,
            subject,
            positions: noVol.length,
            by: request.user.login || null,
            message_id: (res && res.messageId) || null,
            dry_run: !!(res && res.dry_run)
          }
        });
        await stageSvc.saveStage(db, request.params.uid, {
          stage: cur.stage, state: next, expectedVersion: b.expected_version
        });
      } catch (_) { /* запись факта не должна ломать ответ */ }

      return {
        ok: true,
        sent: !(res && res.dry_run),
        dry_run: !!(res && res.dry_run),
        to,
        subject,
        positions_count: noVol.length,
        message_id: (res && res.messageId) || null
      };
    } catch (e) {
      request.log.error({ err: e }, 'stage/request-docs failed');
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  /**
   * POST /sessions/:uid/stage/refine — дозаполнить ДВ словами или файлом.
   *
   * ── Зачем ────────────────────────────────────────────────────────────────
   * Раньше единственным способом поправить ведомость была ручная правка
   * каждой строки. Когда объёмов в документах нет вовсе (тендер 2164:
   * 103 строки работ, колонка объёма пуста), РП оставался один на один с
   * пустой таблицей. Здесь он пишет словами («12 ПГХ, 5487 трубок L=3000»)
   * или прикладывает файл, а Мимир пересобирает ведомость.
   *
   * Тело: { message?: string, files?: [{ filename, text }], position_ids?: [] }
   * Ответ: { stage, state, version, filled, added }
   */
  fastify.post('/sessions/:uid/stage/refine', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }
    const b = request.body || {};
    const message = String(b.message || '').trim();
    // Файлы приходят уже распознанными текстом (OCR сделан на stage/files):
    // повторно парсить бинарь здесь незачем, это дорого и не нужно.
    const files = Array.isArray(b.files) ? b.files.filter((f) => f && (f.text || f.ocr_text)) : [];
    if (!message && !files.length) {
      return reply.code(400).send({ error: 'Нужен текст уточнения или файл с текстом' });
    }

    const cur = await stageSvc.loadStage(db, request.params.uid);
    const state = cur.state || {};
    const prevPositions = Array.isArray(state.positions) ? state.positions : [];

    // 1. Уточнение дописываем в ТЗ сессии — следующий разбор его увидит,
    //    даже если РП закроет модалку и вернётся завтра.
    if (message) {
      await db.query(
        `UPDATE tkp_quick_sessions
            SET tz_text = COALESCE(NULLIF(tz_text, ''), '') ||
                          CASE WHEN COALESCE(tz_text,'') = '' THEN '' ELSE E'\n\n' END || $2,
                updated_at = NOW()
          WHERE session_uid = $1`,
        [request.params.uid, 'Уточнение по объёмам от РП: ' + message]
      );
    }

    // 2. Текст файлов тоже идёт в контекст, но не в tz_text: это OCR,
    //    он длинный и мешает человеку читать условия.
    const fileText = files
      .map((f) => '=== ' + String(f.filename || 'файл') + ' ===\n' + String(f.text || f.ocr_text || '').slice(0, 60000))
      .join('\n\n');

    const stagesAi = require('../services/mimir-tender-stages-ai');
    const aiProvider = require('../services/ai-provider');
    const workNorms = require('../services/work-norms');

    let catalog = { categories: [], rates: [] };
    try { catalog = await workNorms.loadCatalog(db); } catch (_) { /* каталог не блокер */ }

    const tzText = [session.tz_text, message, fileText].filter(Boolean).join('\n\n');

    let gen = null;
    try {
      gen = await stagesAi.generateDv({
        db,
        aiProvider,
        tz_text: tzText,
        documents: [{ original_name: 'уточнение РП', text: tzText }],
        catalog,
        onProgress: null
      });
    } catch (e) {
      request.log.warn({ err: e }, 'stage/refine: модель упала');
      return reply.code(502).send({ ok: false, error: (e && e.message) || 'Модель недоступна' });
    }
    if (!gen || !gen.ok) {
      return reply.code(502).send({
        ok: false,
        error: (gen && gen.error) || 'Не удалось пересобрать ведомость'
      });
    }

    const fresh = Array.isArray(gen.dv && gen.dv.positions) ? gen.dv.positions : [];

    // 3. Мерж: НЕ перетираем то, что РП уже подтвердил или заполнил руками.
    //    Правило простое: совпало по имени — дополняем пустые поля;
    //    не совпало — добавляем новой строкой.
    const { mergeRefinedPositions } = require('../services/mtr-refine');
    const merged = mergeRefinedPositions(prevPositions, fresh);

    const nextState = Object.assign({}, state, {
      positions: merged.positions,
      // Сводка ДВ тоже обновляется: РП увидит новые объёмы и сроки.
      volume_summary: gen.dv.volume_summary || state.volume_summary || null,
      summary: gen.dv.summary || state.summary || null
    });

    const saved = await stageSvc.saveStage(db, request.params.uid, {
      stage: 'dv',
      state: nextState,
      expectedVersion: b.expected_version
    });

    return {
      ok: true,
      stage: saved.stage,
      state: saved.state,
      version: saved.version,
      added: merged.added,
      filled: merged.filled,
      positions_total: merged.positions.length,
      model: gen.model || null
    };
  });

  /**
   * GET /sessions/:uid/stage/analyze-status — статус/attach к in-flight analyze.
   * Закрытие модалки не убивает разбор: UI подписывается сюда при reopen.
   */
  fastify.get('/sessions/:uid/stage/analyze-status', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }
    const analyzeJob = require('../services/analyze-job');
    const st = await analyzeJob.getAnalyzeStatus(db, request.params.uid);
    return st;
  });

  /**
   * POST /sessions/:uid/stage/analyze-cancel — явная отмена (единственный abort).
   */
  fastify.post('/sessions/:uid/stage/analyze-cancel', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }
    const analyzeJob = require('../services/analyze-job');
    return analyzeJob.cancelAnalyze(db, request.params.uid);
  });

  /**
   * POST /sessions/:uid/stage/analyze — сгенерировать ДВ (ведомость объёмов).
   * Возвращает позиции, пробелы и вопросы заказчику. Не падает: при сбое модели
   * отдаёт { ok:false, error } и UI показывает «Повторить».
   */
  fastify.post('/sessions/:uid/stage/analyze', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }

    const b = request.body || {};
    const analyzeJob = require('../services/analyze-job');
    // Сам разбор живёт в сервисе: его зовёт и роут (с SSE), и агент Мимира
    // (`run_analysis`, без SSE). Роут отвечает только за права, job-lock,
    // SSE-обвязку и закрытие job.
    const { runAnalyze } = require('../services/analyze-runner');

    // Job lock ДО hijack: иначе 409 уйдёт в SSE и клиент не поймёт «уже идёт».
    const began = await analyzeJob.beginAnalyze(db, request.params.uid);
    if (began.conflict) {
      return reply.code(409).send({
        ok: false,
        error: 'Анализ уже выполняется — откройте модалку снова, прогресс подхватится',
        job: began.job,
        code: 'ANALYZE_RUNNING'
      });
    }
    if (!began.ok) {
      return reply.code(500).send({ ok: false, error: began.error || 'не удалось стартовать analyze job' });
    }
    const analyzeJobStarted = true;

    // SSE: UI/скрипт шлёт Accept: text/event-stream или body.stream=true.
    // Без стрима — старый JSON (prod-rerun / API). Со стримом — шаги с числами.
    const wantStream = b.stream === true
      || String(request.headers.accept || '').includes('text/event-stream');
    let sendEvent = null;
    let sseKeepalive = null;
    const analyzeStartedAt = Date.now();
    // Последний содержательный шаг: heartbeat повторяет его, а не «жду модель»
    // без числа. Иначе на длинной порции UI показывает только секунды.
    let lastStep = { step: 'start', message: 'Старт анализа', pct: 1 };
    let livePositions = 0;
    if (wantStream) {
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      sendEvent = (data) => {
        try {
          reply.raw.write(`data: ${JSON.stringify(Object.assign({
            elapsed_sec: Math.round((Date.now() - analyzeStartedAt) / 1000)
          }, data || {}))}\n\n`);
        } catch (_) {}
      };
      sseKeepalive = setInterval(() => {
        try {
          reply.raw.write(`: ping ${Date.now()}\n\n`);
          // Не просто секунды: повторяем последний шаг и накопленные позиции,
          // чтобы на длинной порции было видно, что разбор не стоит.
          const secs = Math.round((Date.now() - analyzeStartedAt) / 1000);
          sendEvent({
            type: 'heartbeat',
            step: lastStep.step,
            pct: lastStep.pct,
            positions: livePositions || lastStep.positions || null,
            message: `[${secs} с] ${lastStep.message}`
              + (livePositions ? ` Уже собрано ${livePositions} поз.` : '')
          });
        } catch (_) {}
      }, 8000);
      sendEvent({ type: 'start', step: 'start', message: 'Старт анализа: собираю документы и историю.', pct: 1 });
    }
    const emit = (ev) => {
      if (!ev) return;
      // Запоминаем содержательный шаг для heartbeat. Служебные ping не в счёт.
      if (ev.message) lastStep = { step: ev.step || lastStep.step, message: ev.message, pct: ev.pct != null ? ev.pct : lastStep.pct };
      if (Number(ev.positions) > 0) livePositions = Number(ev.positions);
      if (sendEvent) sendEvent(Object.assign({ type: 'progress' }, ev));
      // Прогресс в `_analyze_job` пишет САМ сервис (analyze-runner): иначе на
      // каждый шаг уходило бы два UPDATE — от роута и от сервиса. Здесь
      // остаётся только транспорт события в открытый SSE-поток.
    };
    const endStream = () => {
      if (sseKeepalive) clearInterval(sseKeepalive);
      sseKeepalive = null;
    };
    const finishOk = async (payload) => {
      try {
        if (analyzeJobStarted) {
          await analyzeJob.finishAnalyze(db, request.params.uid, {
            resultMeta: {
              positions: (payload && payload.state && payload.state.positions
                ? payload.state.positions.length : null)
            }
          });
          if (session.tender_id) {
            await analyzeJob.commitAnalyzeToReview(db, session.tender_id, payload);
          }
        }
      } catch (e) {
        request.log.warn({ err: e }, 'analyze job finish/commit failed');
      }
      if (wantStream) {
        sendEvent(Object.assign({ type: 'result' }, payload));
        endStream();
        try { reply.raw.end(); } catch (_) {}
        return;
      }
      return payload;
    };
    const finishErr = async (code, payload) => {
      try {
        if (analyzeJobStarted) {
          await analyzeJob.finishAnalyze(db, request.params.uid, {
            error: (payload && payload.error) || 'analyze_failed'
          });
        }
      } catch (_) {}
      if (wantStream) {
        sendEvent(Object.assign({ type: 'error', status: code }, payload));
        endStream();
        try { reply.raw.end(); } catch (_) {}
        return;
      }
      return reply.code(code).send(payload);
    };

    // ── Вся содержательная работа — в сервисе (18.11.2026) ───────────────
    // Раньше 785 строк разбора жили здесь, и агент Мимира не мог их позвать:
    // `run_analysis` только ставил флаг `_analyze_job`, а разбор шёл лишь
    // при открытии модалки. Теперь ТОТ ЖЕ конвейер доступен и роуту (с SSE),
    // и агенту (без SSE) — через `runAnalyze`.
    try {
      const res = await runAnalyze(db, {
        sessionUid: request.params.uid,
        session,
        body: b,
        log: request.log,
        onProgress: emit,
        // Job закрывает роут: здесь ещё нужен commitAnalyzeToReview, а порядок
        // «finish → commit» и обработка ошибок — часть поведения UI.
        finishJob: false
      });
      if (res && res.ok) return await finishOk(res.payload);
      return await finishErr(
        (res && res.code) || 500,
        (res && res.payload) || { ok: false, error: (res && res.error) || 'analyze_failed' }
      );
    } catch (e) {
      request.log.error({ err: e }, 'stage/analyze failed');
      return await finishErr(500, { ok: false, error: e.message });
    }
  });

  // Перевод объёма ДВ в входы нормы вынесен в сервис: там источником
  // правды служит input_schema_json категории, без выдуманных значений.
  const { inputsForPosition } = require('../services/norm-inputs');

  /**
   * POST /stage/norm-preview — норма по категории и методу, для ручного ввода.
   *
   * ── Зачем (20.11.2026) ───────────────────────────────────────────────────
   * Раньше посчитать норму можно было только «Пересчитать всё» в модалке
   * Мимира. В карточке «Отчёт РП» человек выбирал вид работ и метод, но часы
   * не появлялись: непонятно, что дал выбор. Теперь карточка спрашивает
   * норму точечно и подставляет результат прямо в строку.
   *
   * Тело: { category_code, method_code, volume, unit, fouling, inputs? }
   * Ответ: { ok, mh, days, people, rate_code, source, error }
   *
   * Логика норм НЕ дублируется: используется тот же
   * `workNorms.tryNormPreviewForEstimate`, что и в `/stage/recalc`.
   */
  fastify.post('/sessions/:uid/stage/norm-preview', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }
    const b = request.body || {};
    const category = String(b.category_code || '').trim();
    const method = String(b.method_code || '').trim() || null;
    if (!category) {
      return reply.code(400).send({ ok: false, error: 'Не выбран вид работ' });
    }

    const workNorms = require('../services/work-norms');
    try {
      // Объём в входы нормы переводим тем же сервисом, что и пересчёт:
      // он знает, что м² идёт в surface_m2, а «шт» — в qty.
      const { inputsForPosition } = require('../services/norm-inputs');
      let catalog = null;
      try {
        catalog = await workNorms.loadCatalog(db);
      } catch (_) { catalog = null; }

      const pos = {
        name: String(b.name || '').slice(0, 200),
        category_code: category,
        method_code: method,
        volume: Number(b.volume) > 0 ? Number(b.volume) : null,
        unit: b.unit || null,
        fouling: b.fouling || 'medium',
        // ── Явные поля из карточки (23.11.2026) ───────────────────────────
        // Раньше они домешивались ПОСЛЕ `inputsForPosition`, то есть не
        // влияли на сам разбор единиц. Теперь сервис видит их сразу: он
        // сам решает, что «Сколько» в этой категории — метры, циклы или
        // трубки, и не подставляет объём объекта вместо объёма системы.
        norm_inputs: (b.inputs && typeof b.inputs === 'object') ? b.inputs : null
      };
      const autoInputs = inputsForPosition(pos, catalog);
      const inputs = Object.assign({}, autoInputs, b.inputs && typeof b.inputs === 'object' ? b.inputs : {});

      const bundle = await workNorms.tryNormPreviewForEstimate(db, {
        work: { work_title: pos.name },
        norm_inputs: {
          category_code: category,
          method_code: method,
          // ── Явно выбранная норма (23.11.2026) ───────────────────────────
          // Кнопка «другой вариант» в карточке просит посчитать именно эту
          // норму: разница между нормами идёт в ФОТ, и выбор за РП.
          rate_code: b.rate_code ? String(b.rate_code).slice(0, 120) : null,
          inputs,
          fouling: pos.fouling
        }
      });

      const pv = (bundle && bundle.preview) || null;
      if (!pv) {
        return {
          ok: false,
          error: (bundle && bundle.meta && bundle.meta.error) || 'норма не рассчиталась',
          needs_input: true
        };
      }
      if (pv.needs_input || (pv.error && !pv.ok)) {
        return {
          ok: false,
          error: String(pv.error || 'нужны данные'),
          needs_input: true,
          // Каких именно данных не хватает — чтобы карточка могла сказать
          // «нужна длина трубки», а не «ошибка».
          missing: pv.missing || null
        };
      }

      // Поля ответа `previewCalc`: results.man_hours / results.work_days,
      // состав — в crew (exec — исполнители, master — мастер).
      const res = (pv && pv.results) || {};
      const crew = (pv && pv.crew) || {};
      const mh = Number(res.man_hours) > 0 ? Number(res.man_hours) : null;
      // ── Источник по-русски (21.11.2026) ────────────────────────────────
      // `rate.code` — латиница (`vessel_days_per_100m3`). РП английского не
      // знает и не понимает, что это. Показываем ЧЕЛОВЕЧЕСКОЕ название нормы
      // из справочника; код остаётся в данных, но не на экране.
      const rateName = (pv && pv.rate && pv.rate.name) || null;
      const rateUnit = (pv && pv.rate && pv.rate.unit) || null;

      // ── Альтернативные нормы той же категории (21.11.2026) ─────────────
      // По зачистке ёмкостей в справочнике две нормы ИЗ ОДНОГО источника
      // (ГЭСНр 67-04): 0,23 чел·ч/м³ и производная «2,5 сут/100 м³».
      // Для 39 м³ они дают 9 и 24 чел·ч — расхождение в 1,35 раза, а
      // человеко-часы идут в ФОТ. Выбирать за РП нельзя: разница зависит
      // от реального темпа звена на объекте. Показываем оба варианта, РП
      // решает по своим данным.
      let alternatives = [];
      try {
        // ── Только нормы ТОГО ЖЕ метода (23.11.2026) ──────────────────────
        // Раньше выборка шла по одной категории, без метода. У АВО это
        // подмешивало «сут/секц.» (не зависит от площади) к «м²/смену»:
        // 2000 м² давали 457 чел·ч, а кнопка «другой вариант» подменяла их
        // на 24 — разница 19× уходила в ФОТ. Верификатор нашёл это 25.11.
        //
        // Сравнивать можно только нормы одной размерности: вариант обязан
        // читать тот же объём, иначе «альтернатива» — это другая работа.
        const { rows: altRates } = await db.query(
          `SELECT code, name, unit, calc_kind, rate_default
             FROM work_norm_rates
            WHERE category_code = $1 AND is_active AND code <> $2
              AND (method_code = $3 OR method_code IS NULL)
              AND unit IS NOT NULL
            ORDER BY sort_order, id
            LIMIT 6`,
          [category, (pv && pv.rate && pv.rate.code) || '', method]);
        for (const alt of altRates) {
          try {
            const altPv = await workNorms.previewCalc(db, {
              category_code: category,
              method_code: method,
              rate_code: alt.code,
              inputs,
              fouling: pos.fouling
            });
            const altMh = altPv && altPv.results && altPv.results.man_hours;
            if (Number(altMh) > 0) {
              alternatives.push({
                rate_code: alt.code,
                source: alt.name + (alt.unit ? ' (' + alt.unit + ')' : ''),
                mh: Math.round(Number(altMh) * 100) / 100
              });
            }
          } catch (_) { /* одна альтернатива не посчиталась — не страшно */ }
        }
      } catch (_) { alternatives = []; }
      // Показываем сравнение только когда расхождение существенное (больше 15%).
      const baseMh = Number(mh) || 0;
      const diffAlts = alternatives.filter((a) => baseMh > 0
        && Math.abs(a.mh - baseMh) / baseMh > 0.15);

      return {
        ok: true,
        mh: mh != null ? Math.round(mh * 100) / 100 : null,
        days: Number(res.work_days) > 0 ? Math.round(Number(res.work_days)) : null,
        people: Number(crew.exec) > 0 ? Math.round(Number(crew.exec)) : null,
        posts: Number(crew.posts) > 0 ? Math.round(Number(crew.posts)) : null,
        rate_code: (pv && pv.rate && pv.rate.code) || pv.rate_code || null,
        source: rateName
          ? rateName + (rateUnit ? ' (' + rateUnit + ')' : '')
          : ((bundle && bundle.meta && bundle.meta.fallback)
            ? 'оценка — нормы нет'
            : 'по норме'),
        // Расхождение норм: карточка покажет «есть другой вариант: N чел·ч».
        alternatives: diffAlts
      };
    } catch (e) {
      request.log.warn({ err: e }, 'stage/norm-preview failed');
      return { ok: false, error: e.message };
    }
  });

  /**
   * POST /api/tkp-quick/crew-suggest — бригада и срок из объёмов карточки.
   *
   * ── Зачем (жалоба РП 21.11.2026) ────────────────────────────────────────
   * РП внёс позицию с объемами и часами, а блок «Бригада, материалы и сроки»
   * остался пустым: «Состав не заполнен», «Человеко-часов: —». Подбор состава
   * жил в `stage/recalc`, который карточка не звала никогда — он привязан к
   * сессии Мимира, а в ручном режиме сессии нет.
   *
   * Роут считает только ФИЗИКУ (люди, смены, срок) тем же сервисом
   * `crew-plan-live`, что и Мимир, поэтому цифры не расходятся. Часы приходят
   * готовыми из карточки — норма уже посчитана в ней; здесь ничего не
   * выдумывается.
   *
   * Тело: { mh, positions?: [], window_days?, shifts_per_day?, shift_hours?,
   *         hazard?: [], work_scope?, trips? }
   * Ответ: { ok, roles[], work_days, man_hours, shifts_per_day, shift_hours }
   */
  fastify.post('/crew-suggest', {
    // ── Авторизация обязательна (найдено верификатором 21.11.2026) ────────
    // Роут писался как «чистая физика без БД» и остался открытым: запрос без
    // токена возвращал 200 и полный состав бригады. У всех соседних роутов
    // этого файла стоит `requireRoles(ROLES)` — приводим к тому же.
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    try {
      const b = request.body || {};
      const positions = Array.isArray(b.positions) ? b.positions : [];
      const mh = Number(b.mh) > 0
        ? Number(b.mh)
        : positions.reduce((s, x) => s + (Number(x && x.mh) > 0 ? Number(x.mh) : 0), 0);
      if (!(mh > 0)) {
        // Без часов подбирать нечего: выдуманный состав дал бы выдуманный
        // срок, а РП поверил бы цифре. Отвечаем честно.
        return { ok: false, error: 'нет часов — сначала посчитайте объёмы' };
      }
      const live = require('../services/crew-plan-live');
      const suggested = live.suggestForTender({
        positions,
        mh,
        window_days: Number(b.window_days) > 0 ? Number(b.window_days) : null,
        shifts_per_day: Number(b.shifts_per_day) > 0 ? Number(b.shifts_per_day) : 1,
        shift_hours: Number(b.shift_hours) > 0 ? Number(b.shift_hours) : 12,
        hazard: Array.isArray(b.hazard) ? b.hazard : [],
        work_scope: b.work_scope || 'outside',
        trips: Number(b.trips) > 0 ? Number(b.trips) : 1
      });
      return {
        ok: true,
        roles: suggested.roles || [],
        work_days: suggested.preview ? suggested.preview.work_days : null,
        man_hours: mh,
        shifts_per_day: suggested.shifts_per_day,
        shift_hours: suggested.shift_hours,
        people: (suggested.roles || []).reduce((s, r) => s + (Number(r.count) || 0), 0),
        // Люди и дни по позициям: карточка подставит их в строки ДВ, чтобы
        // «3 чел. за 2 дн.» было видно у каждой работы, а не одной кучей.
        per_position: suggested.per_position || [],
        people_by_position: suggested.people_by_position || 0
      };
    } catch (e) {
      request.log.warn({ err: e }, 'crew-suggest failed');
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  /**
   * POST /sessions/:uid/stage/recalc — пересчитать ВСЁ по текущим объёмам.
   *
   * ── Зачем (требование РП 14.11.2026) ─────────────────────────────────────
   * РП дозаполняет объёмы вручную (в чате, в таблице, из паспорта). После
   * этого нужно пересчитать нормы, людей, сроки по периодам и МТР — БЕЗ
   * повторного разбора документов моделью. Разбор стоит минуты и деньги,
   * а объёмы уже внесены.
   *
   * Тело: { expected_version?, date_window?, max_crews?, period_days?,
   *         recalc_mtr?: boolean }
   * @returns {ok, plan, by_periods, mtr, updated_positions}
   */
  fastify.post('/sessions/:uid/stage/recalc', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }

    const workNorms = require('../services/work-norms');
    const stages = require('../services/mimir-tender-stages');
    const b = request.body || {};

    try {
      const cur = await stageSvc.loadStage(db, request.params.uid);
      // Трудоёмкость заказчика → `mh` (см. комментарий в calc-plan):
      // планировщик и период-график читают только `pos.mh`.
      const positions = ((cur.state && cur.state.positions) || []).map((p) => {
        if (!(Number(p.mh) > 0) && Number(p.labor_hours_input) > 0) {
          return Object.assign({}, p, { mh: Number(p.labor_hours_input) });
        }
        return p;
      });
      if (!positions.length) {
        return reply.code(400).send({
          ok: false,
          error: 'Нет позиций — сначала заполните ДВ'
        });
      }

      const globals = await workNorms.loadGlobals(db);
      const catalog = await workNorms.loadCatalog(db);

      // ── Нормы заново по ТЕКУЩИМ объёмам ─────────────────────────────────
      // Ничего не выдумываем: считаем то, что есть в ДВ. Позиции, которым
      // не хватает данных, честно попадают в needs_input с текстом вопроса.
      const normMap = new Map();
      const needsInput = [];
      let calcCount = 0;

      for (const p of positions) {
        const key = String(p.id || p.source_row_no || '');

        // ── Трудоёмкость заказчика вместо нормы (15.11.2026) ──────────────
        // Есть часы в документе — справочник не нужен, и позиция НЕ идёт
        // в «требуют ввода». Иначе 41 позиция #2164 висела как «нет нормы»
        // при готовых 84 260 чел·ч в смете ТЗ.
        const docMh = Number(p.labor_hours_input) > 0 ? Number(p.labor_hours_input) : 0;
        if (docMh > 0) {
          normMap.set(key, {
            ok: true,
            source: 'customer_mh',
            mh: docMh,
            work_days: null,
            note: 'трудоёмкость заказчика из документа'
          });
          calcCount += 1;
          continue;
        }

        const inputs = inputsForPosition(p, catalog);
        if (!p.category_code || !Object.keys(inputs).length) {
          normMap.set(key, {
            ok: false,
            needs_input: true,
            error: p.category_code ? 'нет объёма' : 'не определена категория работ'
          });
          if (p.category_code) needsInput.push({ id: p.id, name: p.name, error: 'нет объёма' });
          continue;
        }
        let bundle = null;
        try {
          bundle = await workNorms.tryNormPreviewForEstimate(db, {
            work: { work_title: p.name },
            norm_inputs: {
              category_code: p.category_code,
              method_code: p.method_code,
              inputs,
              fouling: p.fouling || 'medium'
            }
          });
        } catch (e) {
          bundle = null;
        }
        const pv = bundle && bundle.preview;
        if (!pv) {
          normMap.set(key, { ok: false, error: 'норма не рассчиталась' });
          needsInput.push({ id: p.id, name: p.name, error: 'норма не рассчиталась' });
          continue;
        }
        if (pv.needs_input || (pv.error && !pv.ok)) {
          const msg = String(pv.error || 'нужны данные');
          normMap.set(key, { ok: false, needs_input: true, error: msg });
          needsInput.push({ id: p.id, name: p.name, error: msg });
          continue;
        }
        normMap.set(key, pv);
        if (pv.ok) calcCount += 1;
      }

      // ── План: люди, сроки, бригады ──────────────────────────────────────
      const planPositions = [];
      for (const p of positions) {
        const key = String(p.id || p.source_row_no || '');
        const pv = normMap.get(key);
        // ── Трудоёмкость ЗАКАЗЧИКА главнее нормы (15.11.2026) ──────────
        // Если в смете заказчика есть колонка «Трудоемкость чел.*часы», это
        // его собственный расчёт: спорить с ним нормой бессмысленно — в
        // ТКП цена пойдёт против его ожидания. На #2164 таких позиций 58,
        // и раньше они уходили в «нужны данные», потому что mh терялся.
        const ownerMh = Number(p.labor_hours_input) > 0 ? Number(p.labor_hours_input) : 0;
        if (ownerMh > 0 && !(pv && pv.ok)) {
          planPositions.push({
            id: p.id,
            name: p.name,
            position_id: p.id,
            mh: ownerMh,
            people: null,
            days: null,
            shifts: null,
            shift_hours: null,
            objects: p.objects,
            objects_count: Array.isArray(p.objects)
              ? p.objects.reduce((a, o) => a + (Number(o && o.qty) || 0), 0) : null,
            source: 'customer_hours',
            category_code: p.category_code,
            method_code: p.method_code,
            period: p.period,
            period_start: p.period_start,
            period_end: p.period_end
          });
          continue;
        }
        if (!pv || !pv.ok) continue;
        const mh = Number(pv.results && pv.results.man_hours) || 0;
        if (!(mh > 0)) continue;
        const cr = pv.crew || {};
        planPositions.push({
          id: p.id,
          name: p.name,
          position_id: p.id,
          mh,
          people: (Number(cr.master) || 0) + (Number(cr.exec) || 0)
            + (Number(cr.observers) || 0) || null,
          days: Number(pv.results && pv.results.work_days) || null,
          shifts: Number(cr.shifts_per_day) || null,
          shift_hours: Number(cr.shift_hours) || null,
          objects: p.objects,
          objects_count: Array.isArray(p.objects)
            ? p.objects.reduce((a, o) => a + (Number(o && o.qty) || 0), 0)
            : null,
          source: 'norm',
          category_code: p.category_code,
          method_code: p.method_code,
          period: p.period,
          period_start: p.period_start,
          period_end: p.period_end
        });
      }

      const maxCrewsResolved = stages.resolveMaxCrews(globals);
      const maxCrews = Number(b.max_crews) > 0
        ? Number(b.max_crews)
        : maxCrewsResolved.max_crews;

      const plan = stages.normalizeCalcPlan(
        { positions: planPositions },
        {
          max_parallel_posts: Number(globals.map.max_parallel_posts) || 2,
          max_crews: maxCrews,
          trip_count: Number(b.trip_count) || Number(cur.state.trip_count) || 1,
          date_window: b.date_window != null ? Number(b.date_window) : null,
          crew_span: Number(globals.map.crew_span) || 5,
          shifts_per_day: Number(globals.map.shifts_per_day) || 1,
          // Бригада, собранная на анализе: состав и срок — её, а не автоподбора.
          crew_override: (cur.state && cur.state.crew) ? cur.state.crew : null,
          // ── Состав ПО ЗАЕЗДАМ (01.12.2026) ──────────────────────────────
          // `state.crew.visits[]` — правка РП по каждому выезду. Глобальный
          // `crew_override` задаёт одну бригаду на весь срок и перебивал
          // её целиком; передаём отдельным полем, чтобы просчёт мог взять
          // состав заезда. Обратная совместимость: старое поле не меняем.
          crew_by_visit: (cur.state && cur.state.crew
            && Array.isArray(cur.state.crew.visits) && cur.state.crew.visits.length)
            ? cur.state.crew : null,
          dv_positions: positions,
          // Заезды из анализа: без них план не видит, сколько работы
          // приходится на каждый выезд, и ФОТ считает по общей бригаде.
          visit_plan: (cur.state && cur.state.visit_plan) ? cur.state.visit_plan : null,
          visits: (cur.state && cur.state.visit_plan && Array.isArray(cur.state.visit_plan.visits))
            ? cur.state.visit_plan.visits : null,
          window_days: (() => {
            const d = Number(cur.state && cur.state.schedule_days);
            return d > 0 ? d : null;
          })()
        }
      );

      // ── Срок по периодам ────────────────────────────────────────────────
      const periodSchedule = require('../services/period-schedule');
      const byPeriods = periodSchedule.planByPeriods({
        positions: planPositions,
        // Численность — та же, от которой посчитан срок: при составе РП
        // это производящие, иначе штатное звено. Расхождение дало бы два
        // разных срока в одной карточке (класс дефекта 07.11).
        crew_size: Number(plan.peak_on_site) > 0
          ? Number(plan.peak_on_site)
          : (Number(globals.map.crew_span) || 5),
        h_net: plan.h_net || 9.25,
        shifts_per_day: plan.shifts_per_day || 1,
        shift_hours: plan.shift_hours || 12,
        max_crews: maxCrews,
        period_days: Number(b.period_days) > 0 ? Number(b.period_days) : undefined
      });

      // ── МТР по обновлённому плану ───────────────────────────────────────
      let mtr = (cur.state && cur.state.mtr_suggestions) || [];
      let mtr_source = null;
      if (b.recalc_mtr !== false) {
        try {
          const mtrPipeline = require('../services/mtr-pipeline');

          // ── Агент МТР: источник ПОТРЕБНОСТИ (требование РП 15.11.2026) ──
          // «Не хардкорь 12 АВД — у нас есть агент, который выдаёт список
          // необходимого МТР: даёшь ему перечень позиций из ДВ, он заполняет».
          //
          // Порядок: агент получает позиции + ТЗ + склад и называет технику
          // и расходники. Если агент не ответил — работает детерминированный
          // `buildMtr` (норматив из справочника). Оба списка сливаются с
          // дедупом: ответ агента первым.
          let mtrAgent = null;
          try {
            const stagesAi = require('../services/mimir-tender-stages-ai');
            const aiProvider = require('../services/ai-provider');
            // ── Полные тексты, а не имена (дефект 17.11.2026) ─────────────
            // `cur.state.documents` содержит только `{original_name, text_len}` —
            // самого текста там нет. МТР-агент получал пустоту и угадывал
            // оснастку по названию метода («только АВД» без крота и тайфуна).
            // Берём настоящий OCR из базы тем же путём, что анализ.
            const mtrDocsRes = await loadTenderOcrCache(
              session.tender_id, 600000, session.pre_tender_id || null
            ).catch(() => ({ docs: [] }));
            const docs = (mtrDocsRes.docs || []).map((d) => ({
              original_name: d.original_name, text: d.ocr_text
            }));
            const tzText = (session.tz_text || '')
              || docs.map((d) => d.text || '').slice(0, 20).join('\n');
            mtrAgent = await stagesAi.generateMtr({
              aiProvider,
              positions,
              tz_text: tzText.slice(0, 40000),
              // Документы: оснастка перечислена в ТЗ, а не только в описании
              // работ (дефект 17.11.2026 — «только АВД» без крота/тайфуна).
              documents: (docs || []).map((d) => ({
                original_name: d.original_name, text: d.text || d.ocr_text || ''
              })),
              warehouse_text: null,
              trips: byPeriods.periods_count || plan.trip_count || 1,
              crew: byPeriods.peak_people || plan.headcount_shift || 5
            });
          } catch (e) {
            request.log.warn({ err: e.message }, 'агент МТР при пересчёте не ответил');
          }

          const built = await mtrPipeline.buildMtr({
            db,
            positions: positions.map((p) => {
              const pv = normMap.get(String(p.id || p.source_row_no || ''));
              return Object.assign({}, p, { norm: pv && pv.ok ? pv : null });
            }),
            people: byPeriods.peak_people || plan.headcount_shift || 5,
            trips: byPeriods.periods_count || plan.trip_count || 1,
            // Пик бригад по графику: им ограничивается количество техники.
            // Без него МТР берёт максимум по одной позиции, а не потребность
            // в пиковом месяце (дефект 14.11.2026, тендер 2138: 12 установок
            // при 19 бригадах в пике и 794 аппаратах).
            peak_crews: byPeriods.peak_crews,
            crews: plan.crews,
            // Нормативы техники из справочника — источник истины для
            // количества (формулы ceil(posts), observers и т.д.).
            equipment_norms: Array.isArray(catalog.equipment) ? catalog.equipment : [],
            // Парк по давлению: не требовать больше установок, чем есть.
            parkUnitsAtLeast: typeof catalog.parkUnitsAtLeast === 'function'
              ? catalog.parkUnitsAtLeast : undefined,
            observers: Number(plan.crew_breakdown && plan.crew_breakdown.observer) || 0,
            allowWeb: false
          });

          // ── Слияние: ответ агента ПЕРВЫМ, детерминированный — дополняет ──
          // Агент видит ТЗ и понимает «чем работать»; справочник даёт
          // количество по норме. Дубли по имени убираем, приоритет — агент:
          // он знает контекст, которого нет в формуле.
          //
          // ── Правка РП переживает пересчёт (18.11.2026) ───────────────────
          // `removed_by_rp` сохранялся, а введённая РП цена — нет: merge брал
          // `built.rows` заново, и «уточнил у снабжения» приходилось вводить
          // повторно после каждого «Пересчитать всё». Цена, подтверждённая
          // человеком, главнее любой автоподстановки — переносим её по имени.
          const norm = (s) => String(s || '').toLowerCase()
            .replace(/[^а-яёa-z0-9]/g, '');
          const prevMtr = Array.isArray(cur.state && cur.state.mtr_suggestions)
            ? cur.state.mtr_suggestions : [];
          const prevByName = new Map();
          prevMtr.forEach((x) => {
            const k = norm(x && x.name);
            if (k) prevByName.set(k, x);
          });
          const merged = [];
          const seen = new Set();
          const agentRows = (mtrAgent && Array.isArray(mtrAgent.rows)) ? mtrAgent.rows : [];
          for (const r of agentRows.concat(built.rows || [])) {
            const k = norm(r && r.name);
            if (!k || seen.has(k)) continue;
            seen.add(k);
            const prev = prevByName.get(k) || null;
            // Цену, подтверждённую РП, не перебиваем.
            const rpPrice = prev && prev.price_confirmed === true && Number(prev.price) > 0;
            merged.push(rpPrice ? Object.assign({}, r, {
              price: Number(prev.price),
              price_confirmed: true,
              price_source: prev.price_source || 'rp',
              price_citation: prev.price_citation || null,
              price_note: prev.price_note || null,
              sharePct: prev.sharePct != null ? prev.sharePct : r.sharePct,
              note: prev.note || r.note,
              gap: null
            }) : r);
          }
          // Строки, удалённые РП, не возвращаем: иначе пересчёт «воскрешал»
          // то, что человек осознанно убрал.
          const removedByName = new Map();
          prevMtr.filter((x) => x && x.removed_by_rp).forEach((x) => {
            const k = norm(x.name);
            if (k) removedByName.set(k, x);
          });
          const finalMtr = merged.map((r) => {
            const prev = removedByName.get(norm(r && r.name));
            return prev ? Object.assign({}, prev, { removed_by_rp: true }) : r;
          });
          // Удалённые РП строки, которых в новой сборке нет, сохраняем как
          // маркеры: иначе следующая пересборка вернёт их снова.
          prevMtr.filter((x) => x && x.removed_by_rp).forEach((x) => {
            const k = norm(x.name);
            if (!k || seen.has(k)) return;
            finalMtr.push(Object.assign({}, x, { removed_by_rp: true }));
          });
          mtr = finalMtr;
          if (mtrAgent && mtrAgent.ok) {
            mtr_source = {
              agent: agentRows.length,
              norm: (built.rows || []).length,
              merged: merged.length
            };
          }
        } catch (e) {
          request.log.warn({ err: e.message }, 'МТР при пересчёте не пересобран');
        }
      }

      // ── Сохраняем ───────────────────────────────────────────────────────
      // Бригада: при новых объёмах пересобираем состав, но НЕ трогаем
      // ручную правку РП (`locked_by_rp`). Иначе «Пересчитать всё» тихо
      // возвращало бы состав, который человек уже поправил.
      let crewState = (cur.state && cur.state.crew) ? cur.state.crew : null;
      try {
        const live = require('../services/crew-plan-live');
        // ── Окна заездов и дорога нужны ОБЕИМ веткам (19.11.2026) ────────
        // Раньше они объявлялись внутри `if (!crewState || !locked)`, а в
        // ветке «РП уже правил состав» использовались как свободные имена.
        // Это `ReferenceError`, который глотался внешним catch: срока по
        // новым часам не было, в лог уходило только «бригада не обновлена».
        const vpState = (cur.state && cur.state.visit_plan) || null;
        const winList = (vpState && Array.isArray(vpState.visits) ? vpState.visits : [])
          .filter((v) => v && (v.period_start || v.period_end))
          .map((v, i) => ({
            id: v.id || ('v' + (i + 1)),
            label: v.label || ('Заезд ' + (i + 1)),
            period_start: v.period_start || null,
            period_end: v.period_end || null,
            mh: Number(v.person_hours) > 0 ? Number(v.person_hours) : null,
            // Часы считаются по этим id из ДВ: у visit person_hours пуст.
            position_ids: Array.isArray(v.position_ids) ? v.position_ids : null
          }));
        const tripCnt = Number(vpState && vpState.trip_count)
          || Number(cur.state && cur.state.trip_count) || 1;
        // undefined (а не 0) — «не задано»: превью возьмёт дефолт сметы.
        const roadD = Number(cur.state && cur.state.road_days) > 0
          ? Number(cur.state.road_days) : undefined;
        const mobD = Number(cur.state && cur.state.mob_days) > 0
          ? Number(cur.state.mob_days) : undefined;

        if (!crewState || crewState.locked_by_rp !== true) {
          const allHazard = new Set();
          let anyInside = false;
          positions.forEach((p) => {
            if (!p) return;
            const hz = Array.isArray(p.hazard) ? p.hazard
              : (p.hazard ? String(p.hazard).split(/[,;|]/) : []);
            hz.forEach((h) => { if (h) allHazard.add(String(h).toLowerCase().trim()); });
            if (String(p.work_scope || '').toLowerCase() === 'inside') anyInside = true;
          });
          if (positions.some((p) => p && /кислот|щелоч|реагент|ингибитор|пассивац|нейтрализ|химическ/i
            .test(String(p.name || '') + ' ' + String(p.tech_equip || '')))) {
            allHazard.add('chem');
          }
          const windowDays = Number(cur.state && cur.state.schedule_days) > 0
            ? Number(cur.state.schedule_days) : null;

          const suggested = live.suggestForTender({
            positions,
            window_days: windowDays,
            shifts_per_day: 1,
            shift_hours: 12,
            hazard: [...allHazard],
            work_scope: anyInside ? 'inside' : 'outside',
            windows: winList,
            trips: tripCnt,
            road_days: roadD,
            mob_days: mobD
          });
          crewState = {
            source: 'analysis',
            locked_by_rp: false,
            roles: suggested.roles,
            shifts_per_day: suggested.shifts_per_day,
            shift_hours: suggested.shift_hours,
            work_days: suggested.preview.work_days,
            h_net: suggested.preview.h_net,
            preview: suggested.preview,
            updated_at: new Date().toISOString()
          };
        } else {
          // Правка РП: срок пересчитываем по НОВЫМ часам, состав не меняем.
          const pre = live.previewCrew({
            crew: crewState.roles,
            mh: positions.reduce((s2, p) => s2 + (Number(p.mh) > 0 ? Number(p.mh) : 0), 0),
            shifts_per_day: crewState.shifts_per_day,
            shift_hours: crewState.shift_hours,
            window_days: Number(cur.state && cur.state.schedule_days) > 0
              ? Number(cur.state.schedule_days) : null,
            windows: winList,
            trips: tripCnt,
            road_days: roadD,
            mob_days: mobD
          });
          crewState = Object.assign({}, crewState, {
            work_days: pre.work_days, h_net: pre.h_net, preview: pre,
            updated_at: new Date().toISOString()
          });
        }
      } catch (e) {
        request.log.warn({ err: e.message }, 'бригада при пересчёте не обновлена');
      }

      const state = stageSvc.normalizeState(Object.assign({}, cur.state, {
        calc: Object.assign({}, plan, { by_periods: byPeriods }),
        crew: crewState,
        mtr_suggestions: mtr,
        needs_input: needsInput,
        recalc_at: new Date().toISOString(),
        recalc_basis: {
          positions: positions.length,
          calc: calcCount,
          needs_input: needsInput.length
        }
      }));
      const saved = await stageSvc.saveStage(db, request.params.uid, {
        stage: cur.stage,
        state,
        expectedVersion: b.expected_version
      });

      return {
        ok: true,
        // Итоги для UI: сколько посчитано и чего не хватает.
        summary: {
          positions: positions.length,
          calculated: calcCount,
          needs_input: needsInput.length,
          coverage_pct: Math.round(calcCount / Math.max(1, positions.length) * 100)
        },
        plan: {
          crews: plan.crews,
          headcount_shift: plan.headcount_shift,
          man_hours: plan.man_hours,
          work_days: plan.work_days,
          fronts: plan.fronts
        },
        by_periods: {
          periods: byPeriods.periods_count,
          total_mh: byPeriods.total_mh,
          peak_crews: byPeriods.peak_crews,
          peak_people: byPeriods.peak_people,
          peak_at: byPeriods.peak_at,
          month_load: byPeriods.month_load,
          warnings: byPeriods.warnings,
          // ── Срок по графику заказчика ──────────────────────────────────
          // Раньше в ТКП уходил work_days = mh / (люди × часы × смены) —
          // «77 сут», что предполагает непрерывную работу всех бригад.
          // При графике по месяцам это неправда: работы идут 12 месяцев.
          // Теперь срок считается от первого периода до последнего.
          calendar_days: byPeriods.calendar_days,
          calendar_start: byPeriods.calendar_start,
          calendar_end: byPeriods.calendar_end,
          periods_dated: byPeriods.periods_dated,
          work_days_sum: byPeriods.work_days_sum,
          busy_days: byPeriods.busy_days
        },
        // Вопросы РП: то, без чего срок не посчитать. Честно, без выдумок.
        questions: needsInput.slice(0, 50),
        mtr_count: mtr.length,
        // Состояние целиком — UI обновляет таблицу/план без второго запроса.
        state: saved.state || state,
        version: saved.version
      };
    } catch (e) {
      request.log.error({ err: e }, 'stage/recalc failed');
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  /**
   * POST /sessions/:uid/stage/calc-plan — сгенерировать план (люди, сроки, оборудование).
   */
  fastify.post('/sessions/:uid/stage/calc-plan', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }

    const workNorms = require('../services/work-norms');
    const stagesAi = require('../services/mimir-tender-stages-ai');
    const aiProvider = require('../services/ai-provider');

    try {
      const cur = await stageSvc.loadStage(db, request.params.uid);
      // ── Трудоёмкость заказчика → `mh` позиции (15.11.2026) ─────────────
      // План (crew-plan, period-schedule) читает ТОЛЬКО `pos.mh`. Если
      // заказчик дал часы в документе, они лежат в `labor_hours_input`:
      // без переноса в `mh` планировщик считал эти позиции «без объёма
      // работ» и срок получался заниженным (или нулевым).
      const positions = (cur.state.positions || []).map((p) => {
        if (!(Number(p.mh) > 0)
          && Number(p.labor_hours_input) > 0) {
          return Object.assign({}, p, { mh: Number(p.labor_hours_input) });
        }
        return p;
      });
      if (!positions.length) {
        return reply.code(400).send({ ok: false, error: 'Нет позиций — сначала заполните ДВ' });
      }

      const globals = await workNorms.loadGlobals(db);
      const maxPosts = Number(globals.map.max_parallel_posts) || 2;

      // Сводка норма-превью по всем позициям — как якорь для модели.
      //
      // ── Трудоёмкость заказчика идёт ПЕРВОЙ (15.11.2026) ─────────────────
      // Если в документе есть «Трудоемкость чел.*часы», это готовая норма:
      // её нельзя пересчитывать по справочнику и нельзя терять. Раньше такие
      // позиции шли в строку «нормы нет — нужна оценка», и модель выдумывала
      // срок, хотя заказчик дал 84 260 чел·ч в смете ТЗ (#2164).
      const normLines = [];
      let customerMhSum = 0;
      let customerMhCount = 0;
      for (const p of positions) {
        const docMh = Number(p.labor_hours_input) > 0
          ? Number(p.labor_hours_input)
          : (p.norm_customer && Number(p.norm_customer.mh) > 0 ? Number(p.norm_customer.mh) : 0);
        if (docMh > 0) {
          customerMhSum += docMh;
          customerMhCount += 1;
          normLines.push(`${p.name}: трудоёмкость заказчика ${Math.round(docMh)} чел·ч `
            + `(${customerMhCount ? p.labor_hours_source || 'document' : 'document'}) — норма не требуется`);
          continue;
        }
        if (p.norm && p.norm.code) {
          normLines.push(`${p.name}: ${p.norm.code} → ${p.norm.work_days ?? '—'} сут` +
            (p.norm.crew ? `, бригада ${p.norm.crew.master || 0}м+${p.norm.crew.exec || 0}сл` : ''));
        } else if (p.norm && p.norm.needs_input) {
          normLines.push(`${p.name}: норма есть, но не хватает данных (${p.norm.error})`);
        } else {
          normLines.push(`${p.name}: нормы нет — нужна оценка с обоснованием`);
        }
      }
      if (customerMhCount) {
        normLines.unshift(`ИТОГО ТРУДОЁМКОСТЬ ЗАКАЗЧИКА: ${Math.round(customerMhSum)} чел·ч `
          + `по ${customerMhCount} позициям. Это ГОТОВАЯ норма — срок считай от неё: `
          + `чел·ч / (люди × 9.25 ч × смен в сутки). Не подменяй её оценкой.`);
      }

      // Окно дат: тело запроса → срок из ТЗ → срок подачи тендера.
      // Срок из ТЗ приоритетнее: заказчик устанавливает график РАБОТ,
      // а deadline тендера — это подача заявки, разные вещи.
      let dateWindow = request.body && request.body.date_window != null
        ? Number(request.body.date_window) : null;
      if (!(dateWindow > 0) && Number(request.body && request.body.schedule_days) > 0) {
        dateWindow = Number(request.body.schedule_days);
      }
      if (!(dateWindow > 0)) {
        try {
          const cur2 = await stageSvc.loadStage(db, request.params.uid);
          const st = (cur2 && cur2.state) || {};
          const fromState = Number(st.schedule_days) || Number(st.schedule && st.schedule.days);
          if (fromState > 0) dateWindow = fromState;
        } catch (_) { /* нет состояния — не страшно */ }
      }
      if (!(dateWindow > 0) && session.tender_id) {
        const t = await db.query(
          'SELECT deadline FROM tenders WHERE id = $1 AND deleted_at IS NULL',
          [session.tender_id]
        ).catch(() => ({ rows: [] }));
        const dl = t.rows[0] && t.rows[0].deadline;
        if (dl) {
          const days = Math.ceil((new Date(dl).getTime() - Date.now()) / 86400000);
          if (days > 0) dateWindow = days;
        }
      }

      // ── Документы для плана (дефект 17.11.2026, тендер 2172) ─────────────
      // План и технология строились только по позициям ДВ: имя + объём + часы.
      // Модель не видела ТЗ, где перечислено, ЧЕМ работают, поэтому ставила
      // одну установку АВД на всю гидромеханическую очистку. В ТЗ 2172 прямо
      // названы УВД «КАМАТ», гидравлический пистолет, удлинители L=20/50 м,
      // насадки струеобразующие — без текста они не находились.
      const planDocs = await loadTenderOcrCache(
        session.tender_id, 600000, session.pre_tender_id || null
      ).catch(() => ({ docs: [] }));

      const gen = await stagesAi.generateCalcPlan({
        aiProvider,
        positions,
        documents: (planDocs.docs || []).map((d) => ({
          original_name: d.original_name, text: d.ocr_text
        })),
        normPreviewMd: normLines.join('\n') || '(нормативов нет)',
        workersMd: request.body && request.body.workers_md ? String(request.body.workers_md) : '',
        dateWindow,
        maxParallelPosts: maxPosts,
        // Режим заездов из анализа: при нескольких выездах бригада едет
        // последовательно, и срок нельзя делить на «виртуальные» бригады.
        visitMode: cur.state.visit_mode || (cur.state.visit_plan && cur.state.visit_plan.mode) || null,
        tripCount: cur.state.trip_count || (cur.state.visit_plan && cur.state.visit_plan.trip_count) || null
      });

      if (!gen.ok) return reply.code(502).send({ ok: false, error: gen.error, raw: gen.raw || null });

      const windowCheck = stageSvc.checkDateWindow(
        gen.plan,
        request.body && request.body.date_window != null ? Number(request.body.date_window) : null
      );
      const calibration = stagesAi.buildCalibrationPreview(positions, gen.plan)
        .map((c) => Object.assign({}, c, {
          delta_pct: 0 // предпросмотр без записи: дельту даст сервер при сохранении
        }));

      // План кладём в calc, СОХРАНЯЯ поля плана. normalizeState приводит
      // calc к схеме { positions: [] }, и если передать только этот объект,
      // work_days/crews/people_total выживают, но positions из плана
      // затираются пустым массивом.
      const planForSave = Object.assign({}, gen.plan || {}, {
        positions: Array.isArray(gen.plan && gen.plan.positions) ? gen.plan.positions : []
      });
      const mergedState = stageSvc.normalizeState(
        Object.assign({}, cur.state, { calc: planForSave }));

      // Заезды: план обязан их унаследовать, иначе просчёт потеряет число
      // выездов и посчитает дорогу/проживание как за один приезд. План
      // (generateCalcPlan) уже возвращает trip_count/visits — приоритет за
      // ним, иначе берём график из анализа.
      if (!mergedState.visit_plan && cur.state.visit_plan) {
        mergedState.visit_plan = cur.state.visit_plan;
      }
      if (planForSave.trip_count || planForSave.visits) {
        // График и число выездов обязаны описывать ОДНО И ТО ЖЕ: раньше mode
        // ставился 'visits' от одного только trip_count > 1, а заездов
        // оставалось 1 («один непрерывный заезд») — смета считала дорогу за
        // несколько приездов при графике из одного (дефект 12.11.2026, #2138).
        const vp = Object.assign({}, mergedState.visit_plan || {},
          require('../services/visit-plan-reconcile').reconcileVisitPlan({
            planVisits: Array.isArray(planForSave.visits) ? planForSave.visits : [],
            prevPlan: mergedState.visit_plan || {}
          }));
        mergedState.visit_plan = vp;
        mergedState.trip_count = vp.trip_count;
        mergedState.visit_mode = vp.mode;
      }

      // ── Обучение справочника ────────────────────────────────────────────
      // Просчёт — это и есть факт: посчитали по норме X, получили Y суток.
      // Каждый такой расчёт уточняет норму. Раньше это происходило только
      // вручную через mimir-apply, и журнал норм не пополнялся с июля.
      //
      // Правила те же, что в createRateFromEstimate: только при work_days>0,
      // только по позициям, где норма была (иначе нечего калибровать),
      // с комментарием и записью в work_norm_change_log.
      let normLearned = { updated: 0, created: 0, skipped: 0 };
      try {
        const { calibrateNormsFromCalc } = require('../services/norm-calibrate');
        normLearned = await calibrateNormsFromCalc(db, {
          positions: mergedState.positions,
          calcPositions: planForSave.positions,
          tenderId: session.tender_id,
          user: request.user
        });
      } catch (e) {
        request.log.warn({ err: e.message }, 'калибровка норм по просчёту не выполнена');
      }
      mergedState.norm_learned = normLearned;

      // Сохраняем напрямую в БД, минуя проверку переходов этапа.
      // Дефект 07.11: saveStage отказывал в переходе dv → calc_plan, план
      // терялся, и РП не видел ни сроков, ни суток по позициям. План — это
      // данные, а не этап: его надо записать независимо от порядка этапов.
      let saved = { stage: cur.stage, version: cur.version };
      let stageAdvanced = false;
      try {
        const direct = await db.query(
          `UPDATE tkp_quick_sessions
              SET stage_state = $2::jsonb,
                  stage = CASE WHEN $3::text IS NULL THEN stage ELSE $3::text END,
                  stage_version = COALESCE(stage_version, 0) + 1,
                  updated_at = NOW()
            WHERE session_uid = $1
            RETURNING stage, stage_version`,
          [request.params.uid, JSON.stringify(mergedState),
            stageSvc.canTransition(cur.stage, 'calc_plan') ? 'calc_plan' : null]);
        saved = { stage: direct.rows[0].stage, version: direct.rows[0].stage_version };
        stageAdvanced = saved.stage === 'calc_plan';
      } catch (e) {
        request.log.error({ err: e.message }, 'план не сохранён');
      }

      return {
        ok: true,
        stage: saved.stage,
        stage_advanced: stageAdvanced,
        plan: gen.plan,
        // Заезды: план вернул trip_count/visits, просчёт возьмёт их.
        visit_plan: mergedState.visit_plan || null,
        trip_count: mergedState.trip_count || null,
        date_window: windowCheck,
        calibration,
        // Сколько норм уточнено по этому просчёту — РП видит, что справочник
        // учится, а не стоит на месте.
        norm_learned: normLearned,
        model: gen.model,
        version: saved.version
      };
    } catch (e) {
      request.log.error({ err: e }, 'stage/calc-plan failed');
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  /**
   * POST /sessions/:uid/stage/finalize — закрыть анализ, перенести в отчёт и обучить нормы.
   * Тело: { go: true|false, reason?, answers?, expected_version? }
   */
  fastify.post('/sessions/:uid/stage/finalize', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }

    const b = request.body || {};
    const cur = await stageSvc.loadStage(db, request.params.uid);
    const go = b.go === true;

    try {
      if (!go) {
        const reason = String(b.reason || '').trim();
        if (reason.length < 5) return reply.code(400).send({ ok: false, error: 'Укажите причину отказа' });
        const state = stageSvc.normalizeState(Object.assign({}, cur.state, {
          decision: { go: false, reason }
        }));
        const saved = await stageSvc.saveStage(db, request.params.uid, {
          stage: 'nogo', state, expectedVersion: b.expected_version
        });
        return { ok: true, stage: saved.stage, decision: 'reject', reason };
      }

      // «Подаём»: переносим ДВ и технологию в отчёт тендера.
      //
      // ── Гейт цен МТР (требование РП 15.11.2026) ──────────────────────────
      // «Если есть 2, а нужно 12 — 10 закупаем, и это идёт в расходы на
      // просчёте. РП обязан заполнить цены под закупку на анализе. Без этого
      // анализ не закрыть». Пустая цена закупки = занижение себестоимости:
      // оборудование молча становится бесплатным.
      //
      // Bypass: b.force_prices === true (осознанный риск, пишем в ledger).
      {
        const mtrAll = Array.isArray(cur.state.mtr_suggestions)
          ? cur.state.mtr_suggestions : [];
        const active = mtrAll.filter((r) => !r.removed_by_rp);
        const noPrice = active.filter((r) => {
          const src = String(r.source || '');
          if (src === 'warehouse') return false;       // складское уже наше
          return !(Number(r.price) > 0);
        });
        if (noPrice.length && b.force_prices !== true) {
          return reply.code(409).send({
            ok: false,
            error: 'Не закрыть анализ: у ' + noPrice.length + ' позиций закупки нет цены',
            code: 'MTR_PRICES_MISSING',
            missing_prices: noPrice.length,
            missing_names: noPrice.slice(0, 25).map((r) => r.name),
            hint: 'Поставьте цены (примерную ИИ или свою) на этапе анализа, затем закройте. '
              + 'Осознанный риск закрытия без цен: force_prices: true.'
          });
        }
      }

      let reportPatch = null;
      if (session.tender_id) {
        const rpDrafts = require('../services/rp-review-drafts');
        const positions = cur.state.positions || [];
        let plan = (cur.state.calc && cur.state.calc.positions) || [];
        // ── Ручной режим: план из бригады, а не пустой (19.11.2026) ──────
        // Если Мимир не считал план (`state.calc` пуст), но РП задал бригаду
        // и сроки руками, в отчёт уходил пустой calc_plan — и просчёт снова
        // подбирал людей сам, давая другой срок. Собираем строки плана из
        // того, что реально заполнено: срок из crew.work_days, людей — из
        // ролей, заезды — из visit_plan.
        if (!plan.length) {
          const crewSt = cur.state.crew && typeof cur.state.crew === 'object' ? cur.state.crew : null;
          const rolesSt = crewSt && Array.isArray(crewSt.roles) ? crewSt.roles : [];
          const workDays = Number(crewSt && crewSt.work_days) > 0
            ? Math.round(Number(crewSt.work_days))
            : (Number(cur.state.schedule_days) > 0 ? Math.round(Number(cur.state.schedule_days)) : null);
          const visitsSt = (cur.state.visit_plan && Array.isArray(cur.state.visit_plan.visits))
            ? cur.state.visit_plan.visits : [];
          if (rolesSt.length || workDays || visitsSt.length) {
            plan = [{
              source: 'rp_manual',
              work_days: workDays,
              trips: Number(cur.state.trip_count) > 0
                ? Number(cur.state.trip_count) : (visitsSt.length || 1),
              crew: rolesSt.map((r) => ({
                role_code: r.role_code || r.code,
                role: r.role || r.label,
                count: Number(r.count) || 1,
                shifts_per_day: r.shifts_per_day || null
              })),
              visits: visitsSt.map((v, i) => ({
                id: v.id || ('v' + (i + 1)),
                label: v.label || ('Заезд ' + (i + 1)),
                period_start: v.period_start || null,
                period_end: v.period_end || null,
                work_days: Number(v.work_days) > 0 ? Number(v.work_days) : null,
                person_hours: Number(v.person_hours) > 0 ? Number(v.person_hours) : null
              })),
              note: 'Собрано из ручного ввода — ИИ план не считал'
            }];
          }
        }
        const scope = positions.map((p) => `${p.name} — ${p.volume} ${p.unit}`).join('; ');
        const resources = positions.map((p) => p.tech_equip).filter(Boolean).join('; ');

        const { rows: [reviewRow] } = await db.query(
          'SELECT * FROM tender_rp_reviews WHERE tender_id = $1', [session.tender_id]
        );
        // ── Отчёта ещё нет — создаём (19.11.2026) ──────────────────────────
        // Раньше здесь был голый SELECT: если карточку РП ни разу не
        // открывали (ручной режим, API-прогон, дежурный РП), записи не было,
        // ветка `if (review)` не выполнялась — и весь ручной труд (объёмы,
        // бригада, заезды, МТР) молча терялся при финализации.
        const review = reviewRow
          || (await require('../services/tender-registry-helpers').ensureReview(db, session.tender_id, request.user.id));
        if (review) {
          const rj = rpDrafts.parseJson(review.report_json);
          // МТР из stage_state: раньше finalize тащил только ДВ/план, и вкладка
          // «Бригада и МТР» оставалась пустой после API-прогона без UI.
          const mtrSuggest = Array.isArray(cur.state.mtr_suggestions) ? cur.state.mtr_suggestions : [];
          const mtrFromState = Array.isArray(cur.state.mtr) ? cur.state.mtr : [];
          const mtrList = (mtrFromState.length ? mtrFromState : mtrSuggest)
            .filter((x) => x && x.name)
            .map((x) => {
              const src = String(x.source || '').toLowerCase();
              return {
                name: String(x.name).trim().slice(0, 200),
                qty: Number(x.qty) > 0 ? Number(x.qty) : null,
                unit: String(x.unit || '').trim().slice(0, 20),
                note: String(x.purpose || x.note || '').trim().slice(0, 200),
                purpose: String(x.purpose || '').trim().slice(0, 200),
                // warehouse/purchase важны смете: склад не закупаем,
                // покупку считаем отдельной строкой затрат.
                source: src === 'warehouse' ? 'warehouse'
                  : src === 'purchase' ? 'purchase'
                    : src === 'typical' ? 'typical' : 'doc',
                // ── Тип ресурса доезжает до сметы (18.11.2026) ────────────
                // Без `kind` смета не отличала установку от ветоши и клала
                // всё в закупку оборудования. `splitForSmeta` по этому полю
                // раскидывает: equipment → G/H, consumable → материалы,
                // ppe → СИЗ. Не терять при переносе в report_json.
                kind: ['equipment', 'consumable', 'ppe'].includes(String(x.kind || '').toLowerCase())
                  ? String(x.kind).toLowerCase()
                  : (/перчатк|каск|респиратор|очки|привяз|костюм|дасв|газоанализатор|спецодежд/i.test(String(x.name || ''))
                    ? 'ppe'
                    : (/ветошь|вода|кислот|щёлоч|щелоч|ингибитор|нейтрализатор|абразив|купершлак|электрод|сопло|моющ/i.test(String(x.name || ''))
                      ? 'consumable' : 'equipment')),
                // Цена и её подтверждённость: без них любая техника имеет
                // price = 0 и уходит в F «справочно», а не в G/H.
                price: Number(x.price) > 0 ? Number(x.price) : null,
                price_confirmed: x.price_confirmed === true,
                price_source: x.price_source || null,
                price_note: x.price_note || null,
                // Доля закупки, входящая в себестоимость. РП правит в просчёте.
                sharePct: x.sharePct != null ? x.sharePct : 1
              };
            });
          const next = Object.assign({}, rj, {
            scope: rj.scope || scope,
            volume_summary: rj.volume_summary || scope,
            resources: rj.resources || resources,
            dv_positions: positions,
            calc_plan: plan,
            // ── Бригада из анализа (18.11.2026) ──────────────────────────
            // Раньше в отчёт уходили только ДВ и план, а состав, собранный
            // на анализе, терялся: просчёт из карточки снова подбирал людей
            // сам и мог дать другой срок, чем РП видел при закрытии.
            analysis_crew: (cur.state && cur.state.crew) ? cur.state.crew : null,
            stage_version: cur.version,
            decision: 'submit'
          });
          // График заездов: едет из анализа, чтобы просчёт взял trip_count.
          // ── Длина массива — не число выездов (02.12.2026) ──────────────
          // Здесь стояло `calc.trip_count || calc.visits.length`: если счётчик
          // пуст, число подменялось длиной графика. «5 выездов, 3 строки»
          // давали 3 — тот же класс, что FAIL 1-3 предыдущих раундов.
          const calcTrips = Number(cur.state.calc && cur.state.calc.trip_count) || 0;
          const calcRows = Array.isArray(cur.state.calc && cur.state.calc.visits)
            ? cur.state.calc.visits.length : 0;
          const vp = cur.state.visit_plan
            || (Array.isArray(cur.state.calc && cur.state.calc.visits) ? {
              mode: 'visits',
              trip_count: Math.max(calcTrips, calcRows, 1),
              visits: cur.state.calc.visits
            } : null);
          if (vp) {
            next.visit_plan = vp;
            next.visit_mode = vp.mode || null;
            next.trip_count = vp.trip_count || 1;
          }
          if (mtrList.length) {
            next.mtr_suggestions = mtrList;
            if (!Array.isArray(next.mtr) || !next.mtr.length) next.mtr = mtrList;
          }
          await db.query(
            `UPDATE tender_rp_reviews SET report_json = $1::jsonb, updated_at = NOW() WHERE id = $2`,
            [JSON.stringify(next), review.id]
          );
          reportPatch = {
            scope: next.scope,
            positions: positions.length,
            plan_rows: plan.length,
            mtr: mtrList.length
          };
        }
      }

      const state = stageSvc.normalizeState(Object.assign({}, cur.state, { decision: { go: true } }));
      const saved = await stageSvc.saveStage(db, request.params.uid, {
        stage: 'done', state, expectedVersion: b.expected_version
      });

      return { ok: true, stage: saved.stage, decision: 'submit', report_patch: reportPatch };
    } catch (e) {
      request.log.error({ err: e }, 'stage/finalize failed');
      return reply.code(e.statusCode || 500).send({ ok: false, error: e.message });
    }
  });

  /**
   * POST /sessions/:uid/stage/reset — вернуть сессию в указанный этап.
   *
   * Нужен для демо и тестов: прогон должен быть воспроизводимым, а не зависеть
   * от того, чем закончился предыдущий. В проде обычный путь — переходы /stage.
   */
  fastify.post('/sessions/:uid/stage/reset', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }
    const to = String((request.body && request.body.to) || 'intake');
    if (!stageSvc.isStage(to)) return reply.code(400).send({ error: 'Неизвестный этап: ' + to });
    const { rows } = await db.query(
      `UPDATE tkp_quick_sessions
          SET stage = $2, stage_state = '{"v":1}'::jsonb,
              stage_version = stage_version + 1, stage_updated_at = NOW(), updated_at = NOW()
        WHERE session_uid = $1
        RETURNING stage, stage_version`,
      [request.params.uid, to]
    );
    return { ok: true, stage: rows[0].stage, version: Number(rows[0].stage_version) };
  });

  /**
   * POST /sessions/:uid/stage/patch — правка позиции ДВ / технологии / плана.
   * Тело: { position_id, patch, expected_version } или { state, expected_version }
   */
  fastify.post('/sessions/:uid/stage/patch', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const session = await loadSessionForStages(request.params.uid);
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена' });
    }
    const b = request.body || {};
    const cur = await stageSvc.loadStage(db, request.params.uid);
    let state = cur.state;
    let crewPreview = null;
    try {
      if (b.position_id) {
        state = stageSvc.applyPositionPatch(state, b.position_id, b.patch || {});
      } else if (b.crew) {
        // ── Правка бригады на анализе (18.11.2026) ────────────────────────
        // Отдельная ветка, а не `state` целиком: фронт присылает только
        // состав, и остальные поля состояния не должны затираться тем,
        // что успело отрисоваться.
        const crewPatch = (b.crew && typeof b.crew === 'object') ? b.crew : {};
        // Трудоёмкость берём из позиций: это факт из ДВ, а не догадка.
        const mhState = Array.isArray(cur.state && cur.state.positions)
          ? cur.state.positions.reduce((s2, p) => s2 + (Number(p && p.mh) > 0 ? Number(p.mh) : 0), 0)
          : 0;
        const applied = stageSvc.applyCrewPatch(state, crewPatch, {
          mh: mhState
          // `window_days` НЕ передаём: значение из патча главнее, иначе
          // введённое РП окно затиралось бы старым из состояния.
        });
        state = applied.state;
        crewPreview = applied.preview;
      } else if (b.visits || b.visit_plan) {
        // ── График заездов вручную (19.11.2026) ────────────────────────────
        // В ручном режиме Мимир не собирает заезды, а от их числа зависит
        // дорога и мобилизация: без них смета считает один выезд. РП задаёт
        // периоды сам; меняется только `visit_plan`, остальное не трогаем.
        const visitPatch = (b.visit_plan && typeof b.visit_plan === 'object')
          ? b.visit_plan : b;
        state = stageSvc.applyVisitPatch(state, visitPatch).state;
      } else if (b.state && typeof b.state === 'object') {
        state = stageSvc.normalizeState(b.state);
      } else {
        return reply.code(400).send({ error: 'Нужен position_id+patch, crew, visits или state' });
      }
      const out = await stageSvc.saveStage(db, request.params.uid, {
        stage: b.stage || cur.stage,
        state,
        expectedVersion: b.expected_version
      });
      return {
        ...out,
        can_finish_tech: stageSvc.canFinishTech(out.state),
        // Превью сразу в ответе: UI не делает второй запрос и не «дёргается».
        crew_preview: crewPreview
      };
    } catch (e) {
      return reply.code(e.statusCode || 500).send({ error: e.message });
    }
  });

  // ─────────────────────────────────────────────────────────────────────────
  // PUT /sessions/:uid — Обновить поля (customer_inn, customer_name, tz_text)
  // ─────────────────────────────────────────────────────────────────────────
  fastify.put('/sessions/:uid', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const allowed = ['customer_inn', 'customer_name', 'tz_text', 'customer_data'];
    const body = request.body || {};
    const updates = [];
    const vals = [];
    let i = 1;
    for (const k of allowed) {
      if (body[k] !== undefined) {
        updates.push(`${k} = $${i++}`);
        vals.push(k === 'customer_data' ? JSON.stringify(body[k]) : body[k]);
      }
    }
    if (!updates.length) return reply.code(400).send({ error: 'Нет данных' });
    updates.push(`updated_at = NOW()`);
    vals.push(request.params.uid, request.user.id);

    const { rows: [session] } = await db.query(
      `UPDATE tkp_quick_sessions SET ${updates.join(', ')}
       WHERE session_uid = $${i} AND author_id = $${i + 1}
       RETURNING *`,
      vals
    );
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    return { session };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // POST /sessions/:uid/upload — загрузить файлы ТЗ / архивы → OCR в tz_attachments
  // ─────────────────────────────────────────────────────────────────────────
  fastify.post('/sessions/:uid/upload', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const { rows: [session] } = await db.query(
      "SELECT * FROM tkp_quick_sessions WHERE session_uid = $1 AND author_id = $2 AND status IN ('draft','error')",
      [request.params.uid, request.user.id]
    );
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена или нельзя изменить' });

    const tkpParser = require('../services/tkp-parser');
    const archiveExtractor = require('../services/archiveExtractor');
    const fs = require('fs');
    const os = require('os');
    const path = require('path');

    const data = await request.file();
    if (!data) return reply.code(400).send({ error: 'Файл не передан' });

    const buf = await data.toBuffer();
    if (data.file.truncated) return reply.code(413).send({ error: 'Файл превышает лимит' });

    const filename = data.filename || 'file';
    const mime = data.mimetype || '';

    // D-393: ПРОВЕРКА СИГНАТУРЫ. 28.10.2026 в uploads лежали «архивы» по
    // 302 байта, внутри — HTML-заглушка прокси Газпром-Нефти (скачивание
    // оборвалось, сервер вернул страницу ошибки). Система трижды пыталась
    // распаковать этот HTML и сдавалась с невнятным «Ни один файл не
    // распознан». Теперь говорим прямо: файл повреждён, скачайте заново —
    // и не тратим OCR-попытки впустую.
    {
      const { checkFileSignature, explainSignatureFailure } = require('../lib/file-signature');
      const ext = require('path').extname(filename).toLowerCase();
      const sig = checkFileSignature(buf, ext);
      if (!sig.ok) {
        request.log.warn(`[tkp_quick upload] файл «${filename}» не прошёл проверку: ${sig.reason}`);
        return reply.code(422).send({
          error: 'file_corrupted',
          message: explainSignatureFailure(sig, filename),
          detail: sig.detail,
          hint: 'Скачайте файл заново и загрузите снова. Если он открывается у вас — '
            + 'возможно, его подменяет корпоративный прокси при скачивании.',
          file: filename,
        });
      }
    }

    const warnings = [];
    const chunks = []; // { prio, name, text, usedOcr } — без гонки при параллели
    let usedOcr = false;

    const TEXT_EXTS = new Set(['.pdf', '.docx', '.doc', '.xlsx', '.xls', '.txt', '.csv', '.rtf']);
    const MAX_INNER_FILES = 80;
    const MAX_TOTAL_CHARS = 280000;
    // Пул файлов; глобальный OCR_CONCURRENCY режет vision rate-limit
    const FILE_CONCURRENCY = Math.max(1, parseInt(process.env.TKP_QUICK_FILE_CONCURRENCY || '10', 10));

    function filePriority(name) {
      const n = String(name || '').toLowerCase();
      if (/техническ|тех\.?\s*зада|тз\b|задан/.test(n)) return 0;
      if (/объем|объём|ам-\d|трубк/.test(n)) return 1;
      if (/\.docx?$/.test(n)) return 2;
      if (/\.pdf$/.test(n)) return 3;
      return 5;
    }

    /** .doc → .docx через libreoffice (на проде есть), затем mammoth */
    async function docToText(innerBuf, innerName) {
      const lo = require('../services/libreoffice');
      const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const tmpDir = path.join(os.tmpdir(), `tkpq-doc-${stamp}`);
      const profile = path.join(tmpDir, 'prof');
      fs.mkdirSync(profile, { recursive: true });
      const srcPath = path.join(tmpDir, 'src.doc');
      try {
        fs.writeFileSync(srcPath, innerBuf);
        const bin = lo.findBinarySync();
        if (!bin) return { text: '', error: 'libreoffice не найден' };
        // Безопасный запуск: уникальный профиль + зачистка потомков (28–29.11.2026).
        const r = lo.runSofficeSync(bin, [
          ...lo.baseArgs(profile),
          '--convert-to', 'docx',
          '--outdir', tmpDir, srcPath,
        ], { timeoutMs: 90000, sweepMarker: profile });
        if (r.status !== 0) {
          return { text: '', error: `libreoffice: ${(r.stderr || r.stdout || '').slice(0, 120)}` };
        }
        const docx = fs.readdirSync(tmpDir).find((f) => f.toLowerCase().endsWith('.docx'));
        if (!docx) return { text: '', error: 'libreoffice не создал docx' };
        const mammoth = require('mammoth');
        const m = await mammoth.extractRawText({ buffer: fs.readFileSync(path.join(tmpDir, docx)) });
        return { text: String(m.value || '').trim() };
      } finally {
        lo.sweepByMarker(profile);
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
      }
    }

    async function extractOne(innerBuf, innerName, { allowOcr = true } = {}) {
      const ext = path.extname(innerName || '').toLowerCase();
      if (!TEXT_EXTS.has(ext)) {
        if (ext === '.zip' || ext === '.rar' || ext === '.7z') {
          warnings.push(`${innerName}: вложенный архив не распакован`);
        }
        return null;
      }
      try {
        if (ext === '.doc') {
          const d = await docToText(innerBuf, innerName);
          if (d.error) { warnings.push(`${innerName}: ${d.error}`); return null; }
          const tRaw = String(d.text || '').trim();
          if (tRaw.length < 30) {
            warnings.push(`${innerName}: мало текста (${tRaw.length} симв.)`);
            return null;
          }
          const prio = filePriority(innerName);
          const perCap = prio <= 1 ? 40000 : 15000;
          return { prio, name: innerName, text: tRaw.slice(0, perCap), usedOcr: false };
        }
        // Разбор в отдельном потоке (D-536): не блокирует HTTP, ограничен таймаутом.
        const parsePool = require('../services/parse-pool');
        const r = await parsePool.getPool().run('extractTextOnly', {
          buf: innerBuf,
          originalName: innerName,
          allowOcr
        });
        if (r.unsupported) return null;
        if (r.error) { warnings.push(`${innerName}: ${r.error}`); return null; }
        const tRaw = String(r.text || '').trim();
        const prio = filePriority(innerName);
        const perCap = prio <= 1 ? 40000 : (prio === 2 ? 15000 : 10000);
        if (tRaw.length < 30) {
          warnings.push(`${innerName}: мало текста (${tRaw.length} симв.)`);
          return null;
        }
        return {
          prio,
          name: innerName,
          text: tRaw.slice(0, perCap),
          usedOcr: !!r.usedOcr,
          // Структурный счёт позиций: он посчитан по сетке ячеек в парсере.
          // Без проброса сюда прямая загрузка (без кэша тендера) теряла счёт
          // и откатывалась на текстовые эвристики — те самые, что 13 раз
          // ошибались. Проводка обязательна на обоих путях.
          table_positions: Number(r.table_positions) || 0,
          table_per_sheet: r.table_per_sheet || null,
          table_source: r.table_source || null
        };
      } catch (e) {
        warnings.push(`${innerName}: ${e.message}`);
        return null;
      }
    }

    async function mapPool(items, concurrency, fn) {
      const out = new Array(items.length);
      let ix = 0;
      async function worker() {
        while (true) {
          const i = ix++;
          if (i >= items.length) return;
          out[i] = await fn(items[i], i);
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
      return out;
    }

    function joinChunks(list) {
      list.sort((a, b) => a.prio - b.prio || String(a.name).localeCompare(String(b.name), 'ru'));
      let ocrText = '';
      let filesParsed = 0;
      for (const c of list) {
        if (!c) continue;
        if (c.usedOcr) usedOcr = true;
        filesParsed += 1;
        const room = MAX_TOTAL_CHARS - ocrText.length;
        if (room <= 0) {
          warnings.push(`Лимит ${MAX_TOTAL_CHARS} симв. — обрезано после ${filesParsed - 1} файлов`);
          break;
        }
        ocrText += (ocrText ? '\n\n---\n\n' : '') + `[${c.name}]\n` + c.text.slice(0, room);
      }
      return { ocrText, filesParsed };
    }

    let ocrText = '';
    let filesParsed = 0;
    let fromTenderCache = false;

    try {
      // Архив + готовый OCR-кэш тендера → не гоняем vision повторно
      if (archiveExtractor.isArchive(filename, mime) && session.tender_id) {
        try {
          const cache = await loadTenderOcrCache(session.tender_id, ATTACH_CHARS_CAP, session.pre_tender_id);
          if (cache.chars >= TENDER_CACHE_MIN_CHARS || cache.count >= TENDER_CACHE_MIN_DOCS) {
            ocrText = cache.text;
            filesParsed = cache.count;
            fromTenderCache = true;
            warnings.push(
              `Готовый OCR-кэш тендера #${session.tender_id}: ${cache.count} док., ` +
              `${cache.chars} симв. — повторный OCR архива пропущен`
            );
            request.log.info(
              `[tkp_quick upload] skip OCR — tender #${session.tender_id} cache ` +
              `${cache.count} docs / ${cache.chars} chars`
            );
          }
        } catch (e) {
          request.log.warn({ err: e }, '[tkp_quick upload] tender cache read failed');
        }
      }

      if (!fromTenderCache && archiveExtractor.isArchive(filename, mime)) {
        const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const tmpArch = path.join(os.tmpdir(), `tkpq-arch-${stamp}${path.extname(filename) || '.rar'}`);
        const tmpDir = path.join(os.tmpdir(), `tkpq-ex-${stamp}`);
        const t0 = Date.now();
        try {
          fs.writeFileSync(tmpArch, buf);
          const extracted = await archiveExtractor.extractArchive(tmpArch, filename, tmpDir, { recursive: true });
          if (!extracted.ok) {
            warnings.push(extracted.error?.message || 'Не удалось распаковать архив');
            if (extracted.error?.hint) warnings.push(extracted.error.hint);
          } else {
            let files = (extracted.files || []).filter((f) => !f.isJunk);
            files.sort((a, b) => filePriority(a.relPath) - filePriority(b.relPath));
            if (files.length > MAX_INNER_FILES) {
              warnings.push(`В архиве ${files.length} файлов — беру первые ${MAX_INNER_FILES} по приоритету (ТЗ/объёмы)`);
              files = files.slice(0, MAX_INNER_FILES);
            }
            request.log.info(`[tkp_quick upload] archive ${filename}: ${files.length} files, parallel=${FILE_CONCURRENCY}`);

            // 1) Не-PDF (docx/xlsx/doc/txt) — быстро, пулом
            const nonPdf = files.filter((f) => path.extname(f.relPath || '').toLowerCase() !== '.pdf');
            const pdfFiles = files.filter((f) => path.extname(f.relPath || '').toLowerCase() === '.pdf');

            const nonPdfResults = await mapPool(nonPdf, FILE_CONCURRENCY, async (f) => {
              try {
                const innerBuf = fs.readFileSync(f.absPath);
                const name = f.relPath || path.basename(f.absPath);
                return await extractOne(innerBuf, name, { allowOcr: false });
              } catch (e) {
                warnings.push(`${f.relPath || f.absPath}: ${e.message}`);
                return null;
              }
            });
            for (const r of nonPdfResults) if (r) chunks.push(r);

            // 2) PDF: сначала текстовый слой (мгновенно), скан → общий кросс-файловый OCR
            const needOcr = [];
            const pdfLayerResults = await mapPool(pdfFiles, FILE_CONCURRENCY, async (f) => {
              const name = f.relPath || path.basename(f.absPath);
              try {
                const innerBuf = fs.readFileSync(f.absPath);
                try {
                  const pdfParse = require('pdf-parse');
                  const data = await pdfParse(innerBuf);
                  const text = String(data.text || '').trim();
                  if (text.length >= 200) {
                    const prio = filePriority(name);
                    const perCap = prio <= 1 ? 40000 : 10000;
                    return { chunk: { prio, name, text: text.slice(0, perCap), usedOcr: false }, ocr: null };
                  }
                } catch (_) { /* OCR */ }
                return {
                  chunk: null,
                  ocr: { path: f.absPath, originalName: name, key: name }
                };
              } catch (e) {
                warnings.push(`${name}: ${e.message}`);
                return { chunk: null, ocr: null };
              }
            });
            for (const r of pdfLayerResults) {
              if (r?.chunk) chunks.push(r.chunk);
              if (r?.ocr) needOcr.push(r.ocr);
            }

            if (needOcr.length) {
              const pdfOcr = require('../services/pdf-ocr');
              request.log.info(`[tkp_quick upload] cross-file OCR: ${needOcr.length} scan PDFs`);
              const ocrRes = await pdfOcr.ocrManyPdfPaths(needOcr, {
                dpi: 90,
                batchSize: 8,
                concurrency: Math.max(8, parseInt(process.env.OCR_CONCURRENCY || '16', 10)),
                maxPages: 40
              });
              usedOcr = true;
              for (const item of needOcr) {
                const tRaw = String(ocrRes.byKey[item.key] || '').trim();
                if (tRaw.length < 30) {
                  warnings.push(`${item.originalName}: мало текста после OCR (${tRaw.length} симв.)`);
                  continue;
                }
                const prio = filePriority(item.originalName);
                const perCap = prio <= 1 ? 40000 : 10000;
                chunks.push({
                  prio,
                  name: item.originalName,
                  text: tRaw.slice(0, perCap),
                  usedOcr: true
                });
              }
              if (ocrRes.diagnostics?.ms) {
                warnings.push(
                  `OCR сканов: ${Math.round(ocrRes.diagnostics.ms / 1000)}с, ` +
                  `${ocrRes.diagnostics.pages} стр / ${ocrRes.diagnostics.batches} батчей`
                );
              }
            }

            ({ ocrText, filesParsed } = joinChunks(chunks));
            const sec = Math.round((Date.now() - t0) / 1000);
            warnings.push(`Архив OCR: ${sec} сек, файлов с текстом: ${filesParsed}, символов: ${ocrText.length}`);
            if (filesParsed === 0) {
              warnings.push('В архиве не извлечён текст — проверь формат файлов');
            }
            // Параллельно дожимаем фон-кэш тендера
            if (session.tender_id && fastify.tenderOcr) {
              try { await fastify.tenderOcr.enqueue(session.tender_id, 'quick-upload'); } catch (_) {}
            }
          }
        } finally {
          try { fs.unlinkSync(tmpArch); } catch (_) {}
          try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
        }
      } else if (!fromTenderCache) {
        const one = await extractOne(buf, filename, { allowOcr: true });
        if (one) chunks.push(one);
        ({ ocrText, filesParsed } = joinChunks(chunks));
        if (!ocrText) warnings.push('Текст не извлечён');
      }
    } catch (e) {
      request.log.warn({ err: e }, '[tkp_quick upload] extract failed');
      warnings.push(e.message || 'ошибка извлечения текста');
    }

    const existing = Array.isArray(session.tz_attachments) ? session.tz_attachments : [];
    // Структурный счёт позиций по файлу (по сетке ячеек, из парсера).
    // Складываем по всем извлечённым фрагментам: архив может содержать
    // несколько ведомостей, каждая даёт своё число.
    const tablePositions = Array.isArray(chunks)
      ? chunks.reduce((sum, c) => sum + (Number(c && c.table_positions) || 0), 0)
      : 0;
    const tablePerSheet = Array.isArray(chunks)
      ? chunks.flatMap((c) => (Array.isArray(c && c.table_per_sheet) ? c.table_per_sheet : []))
      : [];

    const newEntry = {
      filename,
      mime,
      size: buf.length,
      ocr_text: ocrText,
      files_parsed: filesParsed,
      used_ocr: usedOcr,
      from_tender_cache: fromTenderCache,
      // Файл добавлен РП вручную через /upload (а не подтянут из письма).
      // Нужен, чтобы его текст ВСЕГДА шёл в промпт с приоритетом: при большом
      // кэше тендера вложения сессии раньше заменялись на «имя + ссылка на кэш»,
      // и содержимое файла РП терялось.
      source: 'manual',
      added_by_rp: true,
      table_positions: tablePositions,
      table_per_sheet: tablePerSheet,
      warnings,
      added_at: new Date().toISOString()
    };
    existing.push(newEntry);

    await db.query(
      'UPDATE tkp_quick_sessions SET tz_attachments = $1, updated_at = NOW() WHERE session_uid = $2',
      [JSON.stringify(existing), request.params.uid]
    );

    return {
      ok: true,
      filename,
      ocr_chars: ocrText.length,
      files_parsed: filesParsed,
      used_ocr: usedOcr,
      warnings,
      warning: ocrText.length < 50
        ? ('Текст из файла почти пустой. ' + (warnings[0] || 'Распакуй архив и приложи PDF/DOCX напрямую.'))
        : null
    };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // POST /sessions/:uid/text — добавить/заменить ручной ТЗ-текст в сессию.
  // Юзер дописывает описание работы прямо в Quick wizard'е (например, если
  // он переслал письмо без ТЗ и только с реквизитами клиента).
  // body: { text: string, mode?: 'append'|'replace' } (default 'append')
  // ─────────────────────────────────────────────────────────────────────────
  fastify.post('/sessions/:uid/text', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const { text, mode } = request.body || {};
    if (!text || !String(text).trim()) return reply.code(400).send({ error: 'Текст пустой' });
    const cleanText = String(text).trim();

    const { rows: [session] } = await db.query(
      "SELECT id, tz_text, status FROM tkp_quick_sessions WHERE session_uid = $1 AND author_id = $2 AND status IN ('draft','error','calculating')",
      [request.params.uid, request.user.id]
    );
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена или уже рассчитана' });

    const finalText = (mode === 'replace')
      ? cleanText
      : ((session.tz_text || '').trim() + (session.tz_text ? '\n\n— Дополнение от РП —\n' : '') + cleanText);

    await db.query(
      "UPDATE tkp_quick_sessions SET tz_text = $1, updated_at = NOW() WHERE session_uid = $2",
      [finalText, request.params.uid]
    );
    return { ok: true, length: finalText.length };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // POST /sessions/:uid/dadata — Резолвнуть ИНН → customer_data (светофор)
  // ─────────────────────────────────────────────────────────────────────────
  fastify.post('/sessions/:uid/dadata', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const { inn } = request.body || {};
    const cleanInn = String(inn || '').replace(/\D/g, '');
    if (cleanInn.length !== 10 && cleanInn.length !== 12) {
      return reply.code(400).send({ error: 'Некорректный ИНН' });
    }

    const { rows: [session] } = await db.query(
      'SELECT id FROM tkp_quick_sessions WHERE session_uid = $1 AND author_id = $2',
      [request.params.uid, request.user.id]
    );
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });

    // Загружаем dashboard-данные контрагента
    let customerData = null;
    try {
      const dashRes = await db.query(`
        SELECT
          (SELECT row_to_json(c) FROM customers c WHERE c.inn = $1) AS profile,
          (SELECT COUNT(*) FROM tenders WHERE customer_inn = $1 AND deleted_at IS NULL) AS tenders_total
      `, [cleanInn]);
      // Дёргаем полный dashboard через внутренний fetch не нужен —
      // customers.js dashboard endpoint недоступен без HTTP.
      // Делаем упрощённый запрос прямо к DB:
      const [tAgg, kAgg, fAgg] = await Promise.all([
        db.query(`
          SELECT COUNT(*) total, COUNT(*) FILTER (WHERE tender_status='Выиграли') won,
                 COUNT(*) FILTER (WHERE tender_status='Проиграли') lost,
                 COALESCE(SUM(tender_price) FILTER (WHERE tender_status='Выиграли'),0) won_sum
          FROM tenders WHERE customer_inn=$1 AND deleted_at IS NULL
        `, [cleanInn]),
        db.query(`
          SELECT COUNT(*) total, COUNT(*) FILTER (WHERE client_decision='accepted') accepted
          FROM tkp WHERE customer_inn=$1
        `, [cleanInn]),
        db.query(`
          SELECT (SELECT COUNT(*) FROM invoices WHERE customer_inn=$1
                   AND due_date < NOW() AND COALESCE(paid_amount,0) < total_amount) overdue_cnt
        `, [cleanInn])
      ]);
      const t = tAgg.rows[0], k = kAgg.rows[0], f = fAgg.rows[0];
      const decided = Number(t.won) + Number(t.lost);
      const conversion_pct = decided > 0 ? Math.round(Number(t.won) / decided * 100) : null;
      const overdueCnt = Number(f.overdue_cnt);
      let trafficColor = 'gray', trafficLabel = 'Новый';
      if (Number(t.total) >= 3) {
        if (conversion_pct >= 40 && overdueCnt === 0) { trafficColor = 'green'; trafficLabel = 'Надёжный'; }
        else if (overdueCnt >= 2 || (conversion_pct !== null && conversion_pct < 15)) { trafficColor = 'red'; trafficLabel = 'Высокий риск'; }
        else { trafficColor = 'yellow'; trafficLabel = 'Средний риск'; }
      }
      customerData = {
        tenders: { total: +t.total, won: +t.won, lost: +t.lost, won_sum: +t.won_sum, conversion_pct },
        tkp: { total: +k.total, accepted: +k.accepted },
        finance: { overdue_invoices_cnt: overdueCnt },
        traffic_light: { color: trafficColor, label: trafficLabel }
      };
    } catch (e) {
      request.log.warn('[tkp_quick dadata] db agg failed:', e.message);
    }

    // Резолвим название через Dadata (если настроен)
    let ddName = null, ddInn = cleanInn;
    const DADATA_TOKEN = process.env.DADATA_TOKEN;
    if (DADATA_TOKEN) {
      try {
        const r = await fetch('https://suggestions.dadata.ru/suggestions/api/4_1/rs/findById/party', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Token ' + DADATA_TOKEN },
          body: JSON.stringify({ query: cleanInn, count: 1 })
        });
        const dd = await r.json();
        if (dd.suggestions?.length) {
          const d = dd.suggestions[0].data || {};
          ddName = d.name?.short_with_opf || dd.suggestions[0].value;
          ddInn  = d.inn || cleanInn;
        }
      } catch (_) {}
    }

    // Обновляем сессию
    await db.query(
      `UPDATE tkp_quick_sessions SET
         customer_inn = $1, customer_name = COALESCE($2, customer_name),
         customer_data = $3, updated_at = NOW()
       WHERE session_uid = $4`,
      [ddInn, ddName, JSON.stringify(customerData), request.params.uid]
    );

    return { customer_inn: ddInn, customer_name: ddName, customer_data: customerData };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // POST /sessions/:uid/calculate — SSE: Мимир считает estimate_draft
  // ─────────────────────────────────────────────────────────────────────────
  fastify.post('/sessions/:uid/calculate', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    await reclaimStaleCalculating(request.params.uid, request.user.id);

    // D-389: запустить расчёт может и коллега, если просчёт по объекту ему
    // доступен. Фильтр по author_id оставлял его с 404 «сессия не найдена».
    const { rows: [session] } = await db.query(
      "SELECT * FROM tkp_quick_sessions WHERE session_uid = $1 AND status IN ('draft','error')",
      [request.params.uid]
    );
    if (!session) return reply.code(404).send({
      error: 'Сессия не найдена или уже рассчитана',
      hint: 'Обновите страницу: возможно, расчёт уже идёт или готов',
    });
    if (!(await canSeeSession(db, request.user, session))) {
      return reply.code(404).send({ error: 'Сессия не найдена или уже рассчитана' });
    }
    if (!session.tz_text?.trim()) return reply.code(400).send({ error: 'Добавьте техническое задание перед расчётом' });

    const reqBody = request.body || {};
    const sessionPurpose = session.purpose || 'kanban';
    if (sessionPurpose === 'rp_review_analysis' && reqBody.purpose === 'rp_review_calc') {
      return reply.code(400).send({
        error: 'Сессия в фазе анализа — просчётная смета здесь недоступна. Используйте phase=calc / новую сессию просчёта.'
      });
    }

    // Пометить как calculating. D-389: calc_owner_pid — признак живого
    // владельца. Без него после рестарта нельзя отличить «расчёт идёт»
    // от «расчёт умер вместе с процессом».
    await db.query(
      "UPDATE tkp_quick_sessions SET status='calculating', error_text=NULL, calc_owner_pid=$2, updated_at=NOW() WHERE session_uid=$1",
      [request.params.uid, process.pid]
    );

    // SSE headers
    reply.hijack(); // ERR_HTTP_HEADERS_SENT: ответом управляем сами
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    const sendEvent = (data) => {
      try { reply.raw.write(`data: ${JSON.stringify(data)}\n\n`); } catch (_) {}
    };
    // Heartbeat updated_at — чтобы stale-reclaim не сбросил живой длинный расчёт
    let lastTouch = Date.now();
    const touchCalculating = async () => {
      if (Date.now() - lastTouch < 25000) return;
      lastTouch = Date.now();
      try {
        await db.query(
          "UPDATE tkp_quick_sessions SET updated_at=NOW() WHERE session_uid=$1 AND status='calculating'",
          [request.params.uid]
        );
      } catch (_) {}
    };
    // SSE comment ping — nginx/прокси не рвут idle-соединение на 2–5 мин AI
    const sseKeepalive = setInterval(() => {
      try { reply.raw.write(`: ping ${Date.now()}\n\n`); } catch (_) {}
      touchCalculating();
    }, 12000);

    try {
      sendEvent({ type: 'start', message: 'Мимир приступает к составлению ТКП…' });

      // Сбираем текст из вложений сессии + кэш OCR документов тендера
      const attachments = Array.isArray(session.tz_attachments) ? session.tz_attachments : [];
      const withText = attachments.filter(a => a.ocr_text?.length > 20);
      const emptyAtt = attachments.filter(a => !(a.ocr_text?.length > 20));

      let tenderDocsText = '';
      let tenderDocsCount = 0;
      if (session.tender_id) {
        try {
          const cache = await loadTenderOcrCache(session.tender_id, ATTACH_CHARS_CAP, session.pre_tender_id);
          tenderDocsCount = cache.count;
          tenderDocsText = cache.text;
          if (tenderDocsCount) {
            sendEvent({
              type: 'progress',
              message: `📚 Из кэша тендера #${session.tender_id}: ${tenderDocsCount} док., ${tenderDocsText.length} симв.`
            });
          } else {
            const { rows: [st] } = await db.query(
              `SELECT status, attempts, max_attempts, last_error FROM tender_ocr_jobs WHERE tender_id = $1`,
              [session.tender_id]
            );
            if (st) {
              sendEvent({
                type: 'progress',
                message: `⏳ OCR тендера: ${st.status} (попытка ${st.attempts}/${st.max_attempts})` +
                  (st.last_error ? ` — ${String(st.last_error).slice(0, 120)}` : '')
              });
            }
            try {
              if (fastify.tenderOcr) await fastify.tenderOcr.enqueue(session.tender_id, 'quick-calculate');
            } catch (_) {}
          }
        } catch (e) {
          request.log.warn({ err: e }, '[tkp_quick] tender ocr cache read failed');
        }
      }

      if (attachments.length && !withText.length && !tenderDocsText) {
        sendEvent({
          type: 'progress',
          message: '⚠ Вложения есть, но текст не извлечён (архив/скан). Считаю только по краткому описанию — уточни ТЗ или приложи PDF/DOCX.'
        });
      } else if (emptyAtt.length) {
        sendEvent({
          type: 'progress',
          message: `⚠ ${emptyAtt.length} файл(ов) без текста: ${emptyAtt.map(a => a.filename).slice(0, 3).join(', ')}`
        });
      }

      // Если кэш тендера достаточный — не дублируем OCR вложения (экономия токенов).
      //
      // ВАЖНО: это касается только файлов ИЗ ПИСЬМА/ТЕНДЕРА. Файлы, которые РП
      // добавил руками в мастере Quick, обязаны попасть в промпт ВСЕГДА: их нет
      // в кэше тендера, и раньше при большом кэше в промпт уходило лишь имя
      // файла («текст взят из кэша тендера»), то есть его содержимое терялось
      // полностью (найдено 10.11.2026).
      const isManualFile = (a) => String(a && a.source || '') === 'manual'
        || String(a && a.added_by_rp || '') === 'true';
      const manualWithText = withText.filter(isManualFile);
      const tenderAttWithText = withText.filter((a) => !isManualFile(a));

      let attachmentsText = '';
      let docsInPrompt = 0;
      const manualText = manualWithText
        .map((a) => `[${a.filename}]\n${a.ocr_text}`)
        .join('\n\n---\n\n');

      if (tenderDocsText.length >= TENDER_CACHE_MIN_CHARS) {
        const names = tenderAttWithText.map((a) => a.filename).filter(Boolean).slice(0, 5).join(', ');
        attachmentsText = [manualText, tenderDocsText].filter(Boolean).join('\n\n---\n\n');
        if (names) {
          attachmentsText += `\n\n[Вложения тендера: ${names} — текст взят из кэша тендера]`;
        }
        docsInPrompt = tenderDocsCount + manualWithText.length;
      } else {
        const sessionAttText = withText
          .map((a) => `[${a.filename}]\n${a.ocr_text}`)
          .join('\n\n---\n\n');
        attachmentsText = [tenderDocsText, sessionAttText].filter(Boolean).join('\n\n---\n\n');
        docsInPrompt = tenderDocsCount + withText.length;
      }
      if (attachmentsText.length > ATTACH_CHARS_CAP) {
        attachmentsText = attachmentsText.slice(0, ATTACH_CHARS_CAP);
      }
      sendEvent({
        type: 'progress',
        message: attachmentsText.length
          ? `📄 В промпт: ${docsInPrompt} док., ${attachmentsText.length} симв.`
          : '📄 Вложений с текстом нет — опираюсь на tz_text'
      });
      await touchCalculating();

      const settings = await mimirTkpQuick._loadSettings(db);

      const analysisSession = sessionPurpose === 'rp_review_analysis';
      const result = await mimirTkpQuick.generateEstimate({
        tz_text: session.tz_text,
        customer_inn: session.customer_inn,
        customer_name: session.customer_name,
        customer_data: session.customer_data,
        attachments_text: attachmentsText,
        settings,
        purpose: sessionPurpose,
        phase: analysisSession ? 'analysis' : (sessionPurpose === 'rp_review_calc' ? 'calc' : null),
        analysisOnly: analysisSession,
        onProgress: (ev) => {
          sendEvent(ev);
          touchCalculating();
        },
        // D-303: реальные токены рассуждений модели → в журнал «мыслей».
        onReasoning: (chunk) => {
          try { sendEvent({ type: 'reasoning', delta: chunk }); } catch (_) {}
          touchCalculating();
        },
        session_uid: request.params.uid,
        author_id: session.author_id || request.user.id,
        pre_tender_id: session.pre_tender_id || null,
        tender_id: session.tender_id || null
      });

      // Сохраняем результат в сессию
      const chatMessages = [
        { role: 'user', content: session.tz_text, ts: new Date().toISOString() },
        { role: 'assistant', content: result.chat_response_md, estimate: result.estimate, ts: new Date().toISOString() }
      ];

      await db.query(`
        UPDATE tkp_quick_sessions SET
          status = 'chatting',
          estimate_draft   = $1,
          estimate_history = $2,
          chat_messages    = $3,
          total_input_tokens  = COALESCE(total_input_tokens,0) + $4,
          total_output_tokens = COALESCE(total_output_tokens,0) + $5,
          calc_owner_pid = NULL,
          updated_at = NOW()
        WHERE session_uid = $6
      `, [
        JSON.stringify(result.estimate),
        JSON.stringify([result.estimate]),
        JSON.stringify(chatMessages),
        result.diagnostics?.tokens?.inputTokens || 0,
        result.diagnostics?.tokens?.outputTokens || 0,
        request.params.uid
      ]);

      sendEvent({ type: 'done', chat_response_md: result.chat_response_md, estimate: result.estimate });
    } catch (err) {
      fastify.log.error(err, '[tkp_quick calculate]');
      await db.query(
        "UPDATE tkp_quick_sessions SET status='error', error_text=$1, calc_owner_pid=NULL, updated_at=NOW() WHERE session_uid=$2",
        [String(err.message).substring(0, 1000), request.params.uid]
      );
      sendEvent({ type: 'error', message: err.message });
    } finally {
      clearInterval(sseKeepalive);
      reply.raw.end();
    }
  });

  // ─────────────────────────────────────────────────────────────────────────
  // POST /sessions/:uid/chat — SSE: диалог-правки → обновить estimate_draft
  // ─────────────────────────────────────────────────────────────────────────
  fastify.post('/sessions/:uid/chat', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const { message } = request.body || {};
    if (!message?.trim()) return reply.code(400).send({ error: 'Сообщение не может быть пустым' });

    const { rows: [session] } = await db.query(
      "SELECT * FROM tkp_quick_sessions WHERE session_uid = $1 AND author_id = $2 AND status = 'chatting'",
      [request.params.uid, request.user.id]
    );
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена или не в режиме чата' });

    // SSE headers
    reply.hijack(); // ERR_HTTP_HEADERS_SENT: ответом управляем сами
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    const sendEvent = (data) => {
      try { reply.raw.write(`data: ${JSON.stringify(data)}\n\n`); } catch (_) {}
    };
    const sseKeepalive = setInterval(() => {
      try { reply.raw.write(`: ping ${Date.now()}\n\n`); } catch (_) {}
    }, 12000);

    try {
      sendEvent({ type: 'start', message: 'Мимир обрабатывает правку…' });

      // Восстанавливаем историю сообщений для AI
      const chatMessages = Array.isArray(session.chat_messages) ? session.chat_messages : [];
      const history = chatMessages
        .filter(m => m.role === 'user' || m.role === 'assistant')
        .map(m => ({
          role: m.role,
          content: m.role === 'assistant'
            ? (m.content || '') + (m.estimate ? '\n\n```json\n' + JSON.stringify(m.estimate, null, 2) + '\n```' : '')
            : m.content
        }));

      const settings = await mimirTkpQuick._loadSettings(db);

      const result = await mimirTkpQuick.continueChat({
        tz_text: message,
        customer_inn: session.customer_inn,
        customer_name: session.customer_name,
        customer_data: session.customer_data,
        history,
        settings,
        onProgress: sendEvent,
        session_uid: request.params.uid,
        author_id: session.author_id || request.user.id,
        pre_tender_id: session.pre_tender_id || null,
        tender_id: session.tender_id || null
      });

      // Обновляем chat_messages + estimate_draft
      const newEstimate = result.estimate || session.estimate_draft;
      const updatedMessages = [
        ...chatMessages,
        { role: 'user', content: message, ts: new Date().toISOString() },
        { role: 'assistant', content: result.chat_response_md, estimate: result.estimate, ts: new Date().toISOString() }
      ];
      const updatedHistory = [
        ...(Array.isArray(session.estimate_history) ? session.estimate_history : []),
        ...(result.estimate ? [result.estimate] : [])
      ];

      await db.query(`
        UPDATE tkp_quick_sessions SET
          estimate_draft   = $1,
          estimate_history = $2,
          chat_messages    = $3,
          total_input_tokens  = COALESCE(total_input_tokens,0) + $4,
          total_output_tokens = COALESCE(total_output_tokens,0) + $5,
          updated_at = NOW()
        WHERE session_uid = $6
      `, [
        JSON.stringify(newEstimate),
        JSON.stringify(updatedHistory),
        JSON.stringify(updatedMessages),
        result.diagnostics?.tokens?.inputTokens || 0,
        result.diagnostics?.tokens?.outputTokens || 0,
        request.params.uid
      ]);

      sendEvent({
        type: 'done',
        chat_response_md: result.chat_response_md,
        estimate: newEstimate,
        diagnostics: result.diagnostics || null
      });
    } catch (err) {
      fastify.log.error(err, '[tkp_quick chat]');
      sendEvent({ type: 'error', message: err.message });
    } finally {
      clearInterval(sseKeepalive);
      reply.raw.end();
    }
  });

  // ─────────────────────────────────────────────────────────────────────────
  // POST /sessions/:uid/export-smeta.xlsx — Excel с формулами (шаблон Сегежа)
  fastify.post('/sessions/:uid/export-smeta.xlsx', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const { rows: [session] } = await db.query(
      "SELECT * FROM tkp_quick_sessions WHERE session_uid = $1 AND author_id = $2",
      [request.params.uid, request.user.id]
    );
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    const bodyEst = request.body && request.body.estimate;
    const draft = bodyEst || session.estimate_draft;
    if (!draft) return reply.code(400).send({ error: 'Нет сметы' });

    // Сохраняем правки РП если прислали estimate
    if (bodyEst) {
      const asgardSmeta = require('../services/asgard-smeta');
      const recalc = asgardSmeta.recalcAsgardSmeta(bodyEst);
      await db.query(
        `UPDATE tkp_quick_sessions SET estimate_draft = $1, updated_at = NOW()
         WHERE session_uid = $2`,
        [JSON.stringify(recalc), request.params.uid]
      );
      session.estimate_draft = recalc;
    }

    try {
      const buf = await mimirTkpQuick._xlsxFromEstimateDraft(
        session.estimate_draft,
        session.estimate_draft?.ai_meta
          ? { calculation: session.estimate_draft.ai_meta.calculation, totals: session.estimate_draft.ai_meta.totals, settings: {} }
          : {},
        { subject: session.estimate_draft.meta?.title || session.estimate_draft.subject },
        { name: session.customer_name }
      );
      reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      reply.header('Content-Disposition', 'attachment; filename="smeta_asgard.xlsx"');
      return reply.send(buf);
    } catch (e) {
      request.log.error(e);
      return reply.code(500).send({ error: e.message || 'Excel error' });
    }
  });

  // POST /sessions/:uid/patch-estimate — сохранить asgard_v1 после правок UI
  fastify.post('/sessions/:uid/patch-estimate', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const { rows: [session] } = await db.query(
      "SELECT * FROM tkp_quick_sessions WHERE session_uid = $1 AND author_id = $2 AND status IN ('chatting','draft')",
      [request.params.uid, request.user.id]
    );
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    const bodyEst = request.body && request.body.estimate;
    if (!bodyEst) return reply.code(400).send({ error: 'estimate обязателен' });
    const asgardSmeta = require('../services/asgard-smeta');
    const prev = session.estimate_draft || {};
    // ── Разрез по заездам дополняем до заявленного числа (02.12.2026) ────
    // Логистика читает `visits_work[].people`, и `params.trip_count` в её
    // формулу не входит. Клиент мог прислать разрез короче заявленного
    // (например, отрисовал 1 строку при 5 выездах) — движок слепо считал
    // по строкам: 5 выездов дороже одного всего на 120 582 ₽ вместо
    // 1 582 812 ₽ (отклонение −1 271 655 ₽ от полного разреза).
    //
    // Здесь единственная точка, через которую проходит сохранение сметы
    // клиентом, поэтому чиним тут, а не в каждом отправителе.
    const estIn = Object.assign({}, bodyEst);
    const tripsDeclared = Math.max(
      Math.round(Number(estIn.params && estIn.params.trip_count) || 0),
      Math.round(Number(prev.params && prev.params.trip_count) || 0),
      1
    );
    estIn.params = Object.assign({}, estIn.params || {}, { trip_count: tripsDeclared });
    const rowsIn = Array.isArray(estIn.visits_work) ? estIn.visits_work.slice() : [];
    if (rowsIn.length && rowsIn.length < tripsDeclared) {
      const withPeople = rowsIn.filter((v) => Number(v && v.people) > 0);
      const withDays = rowsIn.filter((v) => Number(v && v.work_days) > 0);
      const crewFallback = Math.max(1, Math.round(
        Number(estIn.params.workers_per_shift) || Number(prev.params && prev.params.workers_per_shift) || 1
      ));
      const avgPeople = withPeople.length
        ? Math.max(1, Math.round(withPeople.reduce((s, v) => s + Number(v.people), 0) / withPeople.length))
        : crewFallback;
      const avgDays = withDays.length
        ? Math.round((withDays.reduce((s, v) => s + Number(v.work_days), 0) / withDays.length) * 10) / 10
        : 0;
      const filled = rowsIn.map((v) => (Number(v && v.people) > 0 ? v : Object.assign({}, v, {
        people: avgPeople,
        work_days: Number(v && v.work_days) > 0 ? v.work_days : avgDays
      })));
      while (filled.length < tripsDeclared) {
        filled.push({
          id: 'v' + (filled.length + 1),
          label: 'Заезд ' + (filled.length + 1),
          people: avgPeople,
          work_days: avgDays,
          crew: null,
          padded: true
        });
      }
      estIn.visits_work = filled;
    }
    const merged = {
      ...estIn,
      ai_meta: bodyEst.ai_meta || prev.ai_meta,
      meta: { ...(prev.meta || {}), ...(bodyEst.meta || {}) }
    };
    const recalc = asgardSmeta.recalcAsgardSmeta(merged);
    await db.query(
      `UPDATE tkp_quick_sessions SET estimate_draft = $1, updated_at = NOW() WHERE session_uid = $2`,
      [JSON.stringify(recalc), request.params.uid]
    );
    return { ok: true, estimate: recalc };
  });

  // POST /sessions/:uid/direct-edit — Прямая правка estimate_draft (без AI).
  // 21.06.2026: AI continueChat при простых правках типа «маржу 30%» переписывал
  // смету ПОЛНОСТЬЮ с нуля (cost падал в 150 раз). Прямой endpoint обновляет
  // только указанные поля и перегенерирует xlsx/docx.
  //
  // Body: { margin_pct?: 30, markup_multiplier?: 2.2, material_markup?: 1.25, vat_pct?: 22 }
  // ─────────────────────────────────────────────────────────────────────────
  fastify.post('/sessions/:uid/direct-edit', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const body = request.body || {};
    const { rows: [session] } = await db.query(
      "SELECT * FROM tkp_quick_sessions WHERE session_uid = $1 AND author_id = $2 AND status IN ('chatting', 'draft')",
      [request.params.uid, request.user.id]
    );
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена или финализирована' });
    if (!session.estimate_draft) return reply.code(400).send({ error: 'Нет черновика для правки' });

    const draft = JSON.parse(JSON.stringify(session.estimate_draft)); // deep clone
    const meta = draft.ai_meta || (draft.ai_meta = {});
    const totals = meta.totals || (meta.totals = {});

    // Применяем правки
    const fixedFields = [];
    if (Number.isFinite(Number(body.margin_pct))) {
      const pct = Number(body.margin_pct);
      totals.margin_pct = pct;
      // markup_multiplier = (100 + margin_pct) / 100. Маржа 100% → коэф 2.0; 30% → 1.3
      // Однако в нашей системе "стандартная наценка" = 2.2 (margin 120%). Различаем:
      // если margin_pct ≤ 100 — это GROSS MARGIN, иначе наценка.
      // Делаем оба варианта пересчитанными синхронно.
      totals.markup_multiplier = +(1 + pct / 100).toFixed(3);
      fixedFields.push(`margin_pct=${pct}`);
    }
    if (Number.isFinite(Number(body.markup_multiplier))) {
      totals.markup_multiplier = Number(body.markup_multiplier);
      totals.margin_pct = +((Number(body.markup_multiplier) - 1) * 100).toFixed(1);
      fixedFields.push(`markup_multiplier=${body.markup_multiplier}`);
    }
    if (Number.isFinite(Number(body.material_markup))) {
      totals.material_markup = Number(body.material_markup);
      fixedFields.push(`material_markup=${body.material_markup}`);
    }
    if (Number.isFinite(Number(body.vat_pct))) {
      totals.vat_pct = Number(body.vat_pct);
      fixedFields.push(`vat_pct=${body.vat_pct}`);
    }
    if (!fixedFields.length) return reply.code(400).send({ error: 'Не задано ни одного поля для правки' });

    // Пересчёт total_with_margin и total_with_vat
    const cost = Number(totals.total_cost) || 0;
    const markup = Number(totals.markup_multiplier) || 2.2;
    const vat = Number(totals.vat_pct) || 22;
    totals.total_with_margin = +(cost * markup).toFixed(2);
    totals.total_with_vat = +(totals.total_with_margin * (1 + vat / 100)).toFixed(2);

    // КРИТИЧНО: дублируем markup в ai_meta.estimate.markup_multiplier — generator берёт
    // его раньше чем totals.markup_multiplier (`est.markup_multiplier || totals.markup_multiplier`).
    // Без этого xlsx показывал старое значение 2.2 после правки на 1.3.
    if (meta.estimate) {
      if (Number.isFinite(Number(body.margin_pct)) || Number.isFinite(Number(body.markup_multiplier))) {
        meta.estimate.markup_multiplier = totals.markup_multiplier;
      }
      if (Number.isFinite(Number(body.material_markup))) {
        meta.estimate.material_markup = totals.material_markup;
      }
      if (Number.isFinite(Number(body.vat_pct))) {
        meta.estimate.vat_pct = totals.vat_pct;
      }
    }

    // Текстовые правки секций отчёта (если переданы)
    if (typeof body.summary === 'string') {
      meta.analysis = meta.analysis || {};
      meta.analysis.summary = body.summary.trim() || null;
      fixedFields.push('summary');
    }
    if (typeof body.section_2_text === 'string') {
      meta.analysis = meta.analysis || {};
      meta.analysis.section_2_text = body.section_2_text.trim() || null;
      fixedFields.push('section_2_text');
    }
    if (Array.isArray(body.recommendations)) {
      meta.analysis = meta.analysis || {};
      meta.analysis.recommendations = body.recommendations.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim());
      fixedFields.push(`recommendations(${meta.analysis.recommendations.length})`);
    }
    if (Array.isArray(body.warnings)) {
      meta.analysis = meta.analysis || {};
      meta.analysis.warnings = body.warnings.filter(Boolean).map(w => {
        if (typeof w === 'string') return { title: 'Внимание', text: w.trim() };
        return { title: String(w.title || 'Внимание'), text: String(w.text || '').trim() };
      });
      fixedFields.push(`warnings(${meta.analysis.warnings.length})`);
    }

    // Сбрасываем кэшированный summary/section2 только если они НЕ были изменены явно
    // (изменение margin/markup → старый summary противоречит новым числам).
    if (meta.analysis && !body.summary && (Number.isFinite(Number(body.margin_pct)) || Number.isFinite(Number(body.markup_multiplier)))) {
      meta.analysis.summary = null;
    }
    if (meta.analysis && !body.section_2_text && (Number.isFinite(Number(body.margin_pct)) || Number.isFinite(Number(body.markup_multiplier)))) {
      meta.analysis.section_2_text = null;
    }

    // Сохраняем — НО НЕ пишем в pre_tender_requests.manual_documents (это финал).
    // Промежуточные правки только в session.estimate_draft.
    const chatMessages = Array.isArray(session.chat_messages) ? session.chat_messages : [];
    const updatedMessages = [
      ...chatMessages,
      {
        role: 'user',
        content: `Прямая правка: ${fixedFields.join(', ')}`,
        ts: new Date().toISOString()
      },
      {
        role: 'assistant',
        content: `✓ Применил: ${fixedFields.join(', ')}. Новый total_with_vat = ${totals.total_with_vat.toLocaleString('ru-RU')} ₽`,
        estimate: draft,
        ts: new Date().toISOString()
      }
    ];

    await db.query(
      `UPDATE tkp_quick_sessions SET
         estimate_draft = $1,
         chat_messages = $2,
         updated_at = NOW()
       WHERE session_uid = $3`,
      [JSON.stringify(draft), JSON.stringify(updatedMessages), request.params.uid]
    );

    return {
      ok: true,
      applied: fixedFields,
      estimate: draft,
      totals: {
        cost,
        margin_pct: totals.margin_pct,
        markup_multiplier: totals.markup_multiplier,
        total_with_margin: totals.total_with_margin,
        total_with_vat: totals.total_with_vat,
        vat_pct: totals.vat_pct
      }
    };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // GET /sessions/:uid/preview-data — JSON-данные отчёта для UI-предпросмотра.
  // ─────────────────────────────────────────────────────────────────────────
  fastify.get('/sessions/:uid/preview-data', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const { rows: [session] } = await db.query(
      "SELECT * FROM tkp_quick_sessions WHERE session_uid = $1 AND author_id = $2",
      [request.params.uid, request.user.id]
    );
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!session.estimate_draft) return reply.code(400).send({ error: 'Нет черновика' });

    const meta = session.estimate_draft.ai_meta || session.estimate_draft;
    const totals = meta.totals || {};
    const analysis = meta.analysis || {};

    // Загружаем pre_tender / tender для project / customer
    let project = {};
    let customer = { name: session.customer_name, inn: session.customer_inn };
    try {
      if (session.pre_tender_id) {
        const r = await db.query(
          `SELECT customer_name, customer_inn, contact_person, work_description, work_location, work_deadline
             FROM pre_tender_requests WHERE id = $1`, [session.pre_tender_id]
        );
        if (r.rows[0]) {
          const pt = r.rows[0];
          customer = {
            name: pt.customer_name, inn: pt.customer_inn,
            address: pt.work_location, contact_person: pt.contact_person
          };
          project = {
            subject: pt.work_description,
            object: pt.work_location,
            deadline: pt.work_deadline ? new Date(pt.work_deadline).toLocaleDateString('ru-RU') : null
          };
        }
      }
    } catch (_) {}

    return {
      ok: true,
      session_uid: request.params.uid,
      project,
      customer,
      totals: {
        total_cost: Number(totals.total_cost) || 0,
        total_with_margin: Number(totals.total_with_margin) || 0,
        total_with_vat: Number(totals.total_with_vat) || 0,
        margin_pct: Number(totals.margin_pct) || null,
        markup_multiplier: Number(totals.markup_multiplier) || 2.2,
        material_markup: Number(totals.material_markup) || 1.25,
        // НДС 20 % — канон проекта (не 22 %). Здесь стояло `|| 22`, и при
        // отсутствии vat_pct в смете ТКП считался по неверной ставке.
        vat_pct: Number(totals.vat_pct) || 20
      },
      analysis: {
        summary: analysis.summary || null,
        section_2_text: analysis.section_2_text || null,
        recommendations: Array.isArray(analysis.recommendations) ? analysis.recommendations : [],
        warnings: Array.isArray(analysis.warnings) ? analysis.warnings : []
      },
      estimate_brief: {
        crew_count: meta.estimate?.crew_count || null,
        work_days: meta.estimate?.work_days || null,
        road_days: meta.estimate?.road_days || null,
        shifts_per_day: meta.estimate?.shifts_per_day || null
      }
    };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // GET /sessions/:uid/preview-doc/:kind — стрим xlsx/docx ИЗ ПАМЯТИ.
  // НЕ сохраняет в pre_tender_requests.manual_documents.
  // kind = 'smeta' | 'report'
  // Поддержка ?token= для window.open (без Authorization header).
  // ─────────────────────────────────────────────────────────────────────────
  fastify.get('/sessions/:uid/preview-doc/:kind', {
    preHandler: [
      async (request) => {
        if (!request.headers.authorization && request.query.token) {
          request.headers.authorization = 'Bearer ' + request.query.token;
        }
      },
      fastify.requireRoles(ROLES)
    ]
  }, async (request, reply) => {
    const kind = request.params.kind;
    if (!['smeta', 'report'].includes(kind)) return reply.code(400).send({ error: 'kind: smeta | report' });

    const { rows: [session] } = await db.query(
      "SELECT * FROM tkp_quick_sessions WHERE session_uid = $1 AND author_id = $2",
      [request.params.uid, request.user.id]
    );
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!session.estimate_draft) return reply.code(400).send({ error: 'Нет черновика' });

    try {
      const { xlsxBuf, docxBuf } = await mimirTkpQuick.generatePreviewBuffers({
        estimate_draft: session.estimate_draft,
        pre_tender_id: session.pre_tender_id,
        tender_id: session.tender_id,
        customer_name: session.customer_name,
        customer_inn: session.customer_inn,
        author_id: session.author_id,
        work_type: session.work_type
      });
      const buf = kind === 'smeta' ? xlsxBuf : docxBuf;
      const ext = kind === 'smeta' ? 'xlsx' : 'docx';
      // D-220b: тип — из белого списка по реальному расширению (генератор серверный, но
      // держим единый вход вместо локального тернарника, который гейт класса считает «из выражения»).
      const { safeContentType: sctTkpq } = require('../lib/upload-ext');
      const mime = sctTkpq('.' + ext, null);
      // CRIT: кириллица в filename= ломает Node setHeader (ERR_INVALID_CHAR).
      // ASCII fallback + filename* (RFC 6266), как в acts.js.
      const shortUid = request.params.uid.slice(0, 8);
      const rawName = `${kind === 'smeta' ? 'Смета' : 'Отчёт'}_preview_${shortUid}.${ext}`;
      const asciiName = `${kind === 'smeta' ? 'Smeta' : 'Report'}_preview_${shortUid}.${ext}`;
      reply.header('Content-Type', mime);
      reply.header(
        'Content-Disposition',
        `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(rawName)}`
      );
      return reply.send(buf);
    } catch (e) {
      request.log.error(e, '[preview-doc] failed');
      return reply.code(500).send({ error: 'Не удалось сгенерировать предпросмотр: ' + e.message });
    }
  });

  // ─────────────────────────────────────────────────────────────────────────
  // POST /sessions/:uid/save-to-card — Сохранить смету+отчёт в карточку заявки
  // (pre_tender_requests.manual_documents). Без финализации в tkp.
  // Используется кнопкой «✓ Сохранить в карточку» в UI.
  // ─────────────────────────────────────────────────────────────────────────
  fastify.post('/sessions/:uid/save-to-card', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const { rows: [session] } = await db.query(
      "SELECT * FROM tkp_quick_sessions WHERE session_uid = $1 AND author_id = $2",
      [request.params.uid, request.user.id]
    );
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });
    if (!session.estimate_draft) return reply.code(400).send({ error: 'Нет черновика' });
    if (!session.pre_tender_id && !session.tender_id) {
      return reply.code(400).send({ error: 'Сессия не привязана к заявке/тендеру' });
    }

    try {
      const saved = await mimirTkpQuick.saveDocsToCard({
        estimate_draft: session.estimate_draft,
        pre_tender_id: session.pre_tender_id,
        tender_id: session.tender_id,
        customer_name: session.customer_name,
        customer_inn: session.customer_inn,
        author_id: session.author_id,
        work_type: session.work_type
      });
      return { ok: true, saved };
    } catch (e) {
      request.log.error(e, '[save-to-card] failed');
      return reply.code(500).send({ error: 'Не удалось сохранить в карточку: ' + e.message });
    }
  });

  // ─────────────────────────────────────────────────────────────────────────
  // POST /sessions/:uid/finalize — Создать ТКП (+ ДС если parent_work_id)
  // ─────────────────────────────────────────────────────────────────────────
  fastify.post('/sessions/:uid/finalize', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const { link_type: manualLinkType, purpose_reason } = request.body || {};

    const { rows: [session] } = await db.query(
      "SELECT * FROM tkp_quick_sessions WHERE session_uid = $1 AND author_id = $2 AND status IN ('chatting','draft')",
      [request.params.uid, request.user.id]
    );
    if (!session) return reply.code(404).send({ error: 'Сессия не найдена' });

    const draft = session.estimate_draft;
    if (!draft) return reply.code(400).send({ error: 'Нет черновика ТКП — сначала запустите расчёт' });

    let workId = null;

    // Если parent_work_id задан → создаём ДС-работу перед ТКП
    if (session.parent_work_id) {
      const { rows: [parent] } = await db.query(
        'SELECT * FROM works WHERE id = $1 AND deleted_at IS NULL',
        [session.parent_work_id]
      );
      if (!parent) return reply.code(404).send({ error: 'Родительская работа не найдена' });

      const { rows: [cntRow] } = await db.query(
        'SELECT COUNT(*) AS cnt FROM works WHERE parent_work_id = $1',
        [session.parent_work_id]
      );
      const addNumber = 'ДС-' + (Number(cntRow.cnt) + 1);

      const { rows: [addWork] } = await db.query(`
        INSERT INTO works (
          tender_id, pm_id, work_number, work_title, work_status, contract_value,
          customer_name, customer_inn, site_id, vat_pct,
          work_kind, parent_work_id, addendum_number, addendum_reason, created_by
        ) VALUES ($1,$2,$3,$4,'Новая',$5,$6,$7,$8,$9,'addendum',$10,$11,$12,$13)
        RETURNING id
      `, [
        parent.tender_id, parent.pm_id,
        (parent.work_number || '') + '/' + addNumber,
        draft.subject || (parent.work_title + ' — ' + addNumber),
        Number(draft.total_with_vat || draft.subtotal || 0),
        parent.customer_name, parent.customer_inn || null, parent.site_id || null,
        draft.vat_pct || 20,
        session.parent_work_id, addNumber, draft.work_description || null,
        request.user.id
      ]);
      workId = addWork.id;
    }

    // Определяем link_type
    const linkType = manualLinkType ||
      (session.parent_work_id ? 'addendum' :
       session.tender_id      ? 'tender'   :
       session.pre_tender_id  ? 'direct_request' : 'standalone');

    // D-304: в ТКП уходят КЛИЕНТСКИЕ позиции — с наценкой и без внутренних
    // статей (ФОТ-налог, накладные, пайковые, билеты). Итог = сумма строк.
    const clientItems = mimirTkpQuick.buildClientItems(draft);

    // ── Технический блок из просчёта — запасной источник (16.11.2026) ──────
    // Считаем ЗАРАНЕЕ: tech-блок ниже собирается в синхронной IIFE и ждать
    // запрос к БД там нельзя. readTechPlan умеет достраивать бригаду, срок
    // и заезды из описания работы, если `tech_json` пуст (1868).
    let techFallback = null;
    try {
      const sessionTenderId = session.tender_id;
      if (sessionTenderId) {
        const rvRow = (await db.query(
          `SELECT * FROM tender_rp_reviews WHERE tender_id=$1
            ORDER BY (analysis_finalized_at IS NOT NULL) DESC, updated_at DESC NULLS LAST LIMIT 1`,
          [sessionTenderId]
        )).rows[0];
        if (rvRow) {
          const aiDraftSvc = require('../services/tkp-ai-draft');
          const pr = aiDraftSvc.readPricing(rvRow, { id: sessionTenderId });
          techFallback = aiDraftSvc.readTechPlan(rvRow, pr);
        }
      }
    } catch (_) { /* без техблока ТКП тоже валиден */ }

    const itemsSubtotal = clientItems.reduce((s, i) => s + (Number(i.total) || 0), 0);
    const vatPct = Number(draft.vat_pct) || 20;
    // НДС в целых копейках (канон D-181 / vatFromBase). Раньше здесь было
    // Math.round(subtotal * (1 + vat/100)) — округление до РУБЛЕЙ, и PDF
    // печатал «Итого без НДС + НДС ≠ ИТОГО» (верификатор 05.11.2026).
    const { vatFromBase } = require('../services/tkp-ai-draft');
    const vatTotals = vatFromBase(itemsSubtotal, vatPct);
    const itemsVal = JSON.stringify({
      items: clientItems,
      vat_pct: vatPct,
      subtotal: vatTotals.base,
      vat_sum: vatTotals.vat,
      total_with_vat: vatTotals.total,
      // ── Технический блок (требование РП 15.11.2026) ────────────────────
      // «В ТКП заказчику нужно показать, какой перечень оборудования будет,
      // сколько человек, какие роли и сколько дней мы на объекте; если
      // несколько заездов — показать их».
      //
      // Раньше PDF печатал только работы и деньги: заказчик не видел ни
      // бригады, ни срока, ни оборудования, ни графика заездов. Берём из
      // просчёта РП (calc/report), только СОСТАВ — без ФОТ, накладных и
      // прочих внутренних сумм.
      tech: (() => {
        const st = session.stage_state || {};
        const calc = st.calc || {};
        const rep = st.report || {};
        const rj = (() => { try { return rep.report_json || {}; } catch (_) { return {}; } })();
        const tj = rj.tech_json || calc.tech_json || {};
        let crew = Array.isArray(tj.crew) && tj.crew.length ? tj.crew
          : (Array.isArray(calc.crew) ? calc.crew : []);

        // ── Бригада из readTechPlan, если в сессии её нет (дефект 16.11.2026) ─
        // У просчётов старого формата (1868) `tech_json` пустой, и блок
        // «Организация работ» в ТКП не печатался вовсе: заказчик не видел
        // ни бригады, ни срока на 40 млн.
        //
        // `readTechPlan` уже умеет достраивать состав из описания и объёма
        // работ — он посчитан ЗАРАНЕЕ (см. techFallback выше), здесь только
        // подставляем. Правило живёт в одном месте, а не дублируется.
        if (!crew.length && techFallback) {
          crew = techFallback.crew || [];
        }
        const mtr = Array.isArray(tj.mtr) && tj.mtr.length ? tj.mtr
          : (Array.isArray(st.mtr_suggestions) && st.mtr_suggestions.length
            ? st.mtr_suggestions
            : (Array.isArray(st.mtr_items) ? st.mtr_items : []));
        return {
          crew: crew.map((c) => ({ role: c.role || c.role_name || null, count: Number(c.count) || 0 }))
            .filter((c) => c.role && c.count > 0),
          mtr: mtr.map((m) => ({
            name: m.name || m.title || m.work_title || null,
            qty: m.qty != null ? m.qty : (m.quantity != null ? m.quantity : null),
            unit: m.unit || null
          })).filter((m) => m.name),
          work_days: Number(calc.work_days) || Number(tj.work_days) || null,
          calendar_days: Number(calc.calendar_days) || Number(tj.calendar_days) || null,
          shifts_per_day: Number(calc.shifts_per_day) || Number(tj.shifts_per_day) || null,
          shift_hours: Number(calc.shift_hours) || Number(tj.shift_hours) || null,
          trip_count: Number(calc.trip_count) || Number(tj.trip_count) || null,
          man_hours: Number(calc.man_hours) || Number(tj.man_hours_total) || null,
          visits: Array.isArray(calc.visits_work) ? calc.visits_work
            : (Array.isArray(calc.visits) ? calc.visits : [])
        };
      })()
    });

    // ── Гейт: ТКП без цены не создаём (дефект 15.11.2026, #2138) ─────────
    // Если смета не рассчитана, `clientItems` пуст (или в нём строка с
    // price = 0), и ТКП рождался с final_sum = 0.00 — пустой документ,
    // который РП отправлял заказчику, не заметив нуля.
    //
    // Честнее отказать: пусть РП сначала посчитает смету. Исключение —
    // allow_zero_total в query: осознанное создание «болванки» для правки.
    //
    // Раньше здесь стояло `b.allow_zero_total`, но `b` в этом обработчике
    // нет: эндпоинт GET, тела запроса не существует. На смете с нулевой
    // суммой это давало ReferenceError вместо понятного 409.
    const allowZeroTotal = request.query && (
      request.query.allow_zero_total === '1' || request.query.allow_zero_total === 'true'
    );
    if (!(itemsSubtotal > 0) && allowZeroTotal !== true) {
      return reply.code(409).send({
        ok: false,
        error: 'Смета не рассчитана: ТКП получится с нулевой суммой',
        code: 'TKP_EMPTY_ESTIMATE',
        hint: 'Сначала посчитайте смету (этап «Просчёт»), затем создавайте ТКП. '
          + 'Осознанное создание пустого ТКП: allow_zero_total: true.',
        items: clientItems.length,
        subtotal: itemsSubtotal
      });
    }

    // total_sum в БД — цена БЕЗ НДС (как в модалке / классическом ТКП).
    const tkpTotal = vatTotals.base;

    // D-301: статус НЕ 'sent'. ТКП из Мимира — это ЧЕРНОВИК, который РП ещё
    // должен проверить и отправить осознанно. Раньше он рождался «отправленным»,
    // и директор видел «отправлено», хотя кнопку не нажимал.
    const { rows: [newTkp] } = await db.query(`
      INSERT INTO tkp (
        subject, tender_id, work_id, pre_tender_id, link_type,
        customer_name, customer_inn, work_description,
        items, total_sum, final_sum, deadline, validity_days, payment_terms,
        source, status, mimir_quick_session_uid, purpose_reason, author_id
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'draft',$15,$16,$17,$18)
      RETURNING *
    `, [
      draft.subject || 'ТКП через Мимира',
      session.tender_id || null,
      workId || null,
      session.pre_tender_id || null,
      linkType,
      session.customer_name || null,
      session.customer_inn  || null,
      draft.work_description || null,
      itemsVal,
      tkpTotal,
      // final_sum — цена С НДС, итог для заказчика (дефект 15.11.2026).
      // Раньше колонка не заполнялась вовсе: у всех пяти ТКП (3095–3100)
      // стояло final_sum = 0.00 при total_sum 1,5–195 млн. В реестре и
      // карточке заявки итог показывался нулевым, а сумма в items не
      // совпадала с итогом документа.
      vatTotals.total,
      draft.deadline || null,
      Number(draft.validity_days || 30),
      draft.payment_terms || null,
      'mimir_quick',
      request.params.uid,
      purpose_reason || null,
      request.user.id
    ]);

    // Обновить сессию
    await db.query(
      "UPDATE tkp_quick_sessions SET tkp_id=$1, status='finalized', finalized_at=NOW(), updated_at=NOW() WHERE session_uid=$2",
      [newTkp.id, request.params.uid]
    );

    // ── PDF сразу при финализации (дефект 15.11.2026) ───────────────────
    // Раньше ТКП из Мимира рождался БЕЗ PDF: у всех пяти (3095–3100)
    // `pdf_path` был NULL. РП нажимал «создать ТКП», получал карточку без
    // документа и не мог отправить заказчику, пока не найдёт отдельную
    // кнопку печати. Теперь PDF собирается здесь же.
    //
    // Ошибку печати НЕ глотаем молча: логируем и возвращаем в ответе
    // `pdf_error`, чтобы РП видел причину, а не пустую ячейку.
    let pdfInfo = { ok: false, path: null, error: null };
    try {
      // ── ТОЛЬКО наш бланк (правка 24.11.2026) ──────────────────────────
      // Здесь был `pdfGen.generateTkpPdf` — самописная HTML-вёрстка без
      // фирменного бланка. РП получал на почту документ не того вида: «наша
      // форма — та, что в полном ТКП с красным лого». Теперь собираем через
      // `tkp-full-kp` (шаблон full-kp-nika-tpl.docx) — тот же путь, что у
      // кнопки печати в карточке.
      const fullKp = require('../services/tkp-full-kp');
      const buf = await fullKp.generateFullKpPdfBuffer(newTkp, {
        variant: 'full'
      });
      if (buf && buf.length) {
        const path = require('path');
        const fs = require('fs');
        const uploadDir = process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads');
        const pdfDir = path.join(uploadDir, 'tkp');
        fs.mkdirSync(pdfDir, { recursive: true });
        const file = 'tkp_' + newTkp.id + '_' + Date.now() + '.pdf';
        fs.writeFileSync(path.join(pdfDir, file), buf);
        const webPath = '/uploads/tkp/' + file;
        await db.query('UPDATE tkp SET pdf_path=$1 WHERE id=$2', [webPath, newTkp.id]);
        newTkp.pdf_path = webPath;
        pdfInfo = { ok: true, path: webPath, error: null };
      } else {
        pdfInfo.error = 'PDF пустой';
      }
    } catch (e) {
      pdfInfo.error = e.message;
      request.log.warn({ err: e.message, tkp_id: newTkp.id }, '[finalize] PDF не собрался');
    }

    // Если direct_request → обратная ссылка
    if (session.pre_tender_id) {
      await db.query(
        'UPDATE pre_tender_requests SET created_tkp_id=$1 WHERE id=$2 AND created_tkp_id IS NULL',
        [newTkp.id, session.pre_tender_id]
      );
    }

    // 21.06.2026: при финализации СОХРАНЯЕМ смету+отчёт в карточку заявки.
    // Раньше это делалось на каждой chat-правке (теперь только при финале).
    let savedDocs = [];
    try {
      savedDocs = await mimirTkpQuick.saveDocsToCard({
        estimate_draft: session.estimate_draft,
        pre_tender_id: session.pre_tender_id,
        tender_id: session.tender_id,
        customer_name: session.customer_name,
        customer_inn: session.customer_inn,
        author_id: session.author_id,
        work_type: session.work_type
      });
    } catch (e) {
      request.log.warn({ err: e.message }, '[finalize] saveDocsToCard failed (non-blocking)');
    }

    return { tkp: newTkp, work_id: workId, saved_docs: savedDocs, pdf: pdfInfo };
  });

  // ─────────────────────────────────────────────────────────────────────────
  // DELETE /sessions/:uid — Отказаться от сессии
  // ─────────────────────────────────────────────────────────────────────────
  fastify.delete('/sessions/:uid', {
    preHandler: [fastify.requireRoles(ROLES)]
  }, async (request, reply) => {
    const { rowCount } = await db.query(
      "UPDATE tkp_quick_sessions SET status='abandoned', updated_at=NOW() WHERE session_uid=$1 AND author_id=$2",
      [request.params.uid, request.user.id]
    );
    if (!rowCount) return reply.code(404).send({ error: 'Сессия не найдена' });
    return { ok: true };
  });
}

module.exports = routes;
