'use strict';

/**
 * Полный разбор документов объекта: документы → дедуп → история →
 * паспорта → нормы → заезды → МТР → сохранение.
 *
 * Вызывается и из HTTP-роута (с SSE), и агентом (без SSE). Поэтому
 * никакой привязки к fastify/reply здесь нет — только зависимости
 * аргументами.
 *
 * ── Зачем сервис, а не роут (18.11.2026) ────────────────────────────────
 * Вся содержательная работа лежала внутри POST /sessions/:uid/stage/analyze.
 * Агент Мимира мог только ВЫСТАВИТЬ ФЛАГ `_analyze_job.status = running`
 * (analyze-job.beginAnalyze) и уходил — реального разбора не происходило:
 * позиций 0, а через 45 минут `isStale` снимал флаг. Чтобы агент звал ТОТ ЖЕ
 * конвейер, а не свою копию логики, тело разбора вынесено сюда.
 *
 * Прогресс пишется ДВАЖДЫ и это намеренно: в `_analyze_job` (чтобы reopen
 * модалки подхватил статус без живого SSE) и в `onProgress` (чтобы роут
 * отправил событие в открытый поток). Роут свой UPDATE по шагам больше не
 * делает — иначе на каждый шаг шло бы два UPDATE.
 *
 * @param {object} db — клиент БД (pg pool)
 * @param {object} opts
 * @param {string} opts.sessionUid — сессия разбора
 * @param {object} opts.session — уже загруженная строка tkp_quick_sessions
 * @param {object} [opts.body] — тело запроса (tz_text, inputs, start_date,
 *   end_date, contact, schedule_days, expected_version)
 * @param {object} [opts.log] — логгер (fastify.log или console)
 * @param {function} [opts.onProgress] — коллбек прогресса (ev) => void
 * @param {boolean} [opts.finishJob=true] — закрывать `_analyze_job` внутри.
 *   Роут передаёт false: он сам зовёт finishAnalyze + commitAnalyzeToReview
 *   в своём finishOk/finishErr (поведение UI не меняем).
 * @returns {Promise<{ok:true, payload:object} | {ok:false, error:string, code?:number}>}
 */

const analyzeJob = require('./analyze-job');
const stageSvc = require('./mimir-tender-stages');
const workNorms = require('./work-norms');
const stagesAi = require('./mimir-tender-stages-ai');
const aiProvider = require('./ai-provider');
const { inputsForPosition } = require('./norm-inputs');

async function runAnalyze(db, opts) {
  const o = opts || {};
  const sessionUid = String(o.sessionUid || '').trim();
  const session = o.session;
  const b = o.body || {};
  const log = o.log || console;
  const finishJob = o.finishJob !== false;

  if (!sessionUid) return { ok: false, error: 'session_uid_required', code: 400 };
  if (!session) return { ok: false, error: 'session_not_found', code: 404 };

  // Последний содержательный шаг: нужен, когда событие принесло не все поля
  // (например, только `step`) — в job и в SSE пойдёт последнее известное.
  let last = { step: 'start', pct: 1, message: 'Старт анализа' };
  let livePositions = 0;

  const progress = (ev) => {
    if (!ev) return;
    if (ev.message) {
      last = {
        step: ev.step || last.step,
        message: ev.message,
        pct: ev.pct != null ? ev.pct : last.pct
      };
    }
    if (Number(ev.positions) > 0) livePositions = Number(ev.positions);

    if (typeof o.onProgress === 'function') {
      try { o.onProgress(ev); } catch (_) { /* поток мог закрыться */ }
    }
    if (ev.message || ev.pct != null) {
      analyzeJob.patchAnalyzeProgress(db, sessionUid, {
        pct: ev.pct != null ? ev.pct : last.pct,
        message: ev.message || last.message,
        positions: livePositions || null,
        step: ev.step || last.step
      }).catch(() => {});
    }
  };

  // Возврат «как в роуте»: тело ниже осталось дословным, поэтому финальные
  // `return await finishOk({...})` собирают ровно тот payload, что уходил в SSE.
  // Ошибка сохраняет исходный payload (`raw` ответа модели, `gaps` и т.п.) —
  // роут отдаёт его клиенту без изменений.
  const finishOk = (payload) => ({ ok: true, payload });
  const finishErr = (code, payload) => ({
    ok: false,
    error: (payload && payload.error) || 'analyze_failed',
    code,
    payload: payload || null
  });

  const core = async () => {
      // Документы сессии + кэш OCR тендера (если есть) — тот же путь, что у расчёта.
      const attachments = Array.isArray(session.tz_attachments) ? session.tz_attachments : [];
      let documents = attachments.map((a) => ({
        original_name: a.filename || a.original_name || 'документ',
        text: a.ocr_text || a.text || '',
        size: a.size || null,
        // Структурный счёт позиций из парсера (V474). Передаём дальше —
        // иначе прямая загрузка теряет счёт и откатывается на текстовые
        // эвристики, которые 13 раз ошибались.
        table_positions: Number(a.table_positions) || 0,
        table_source: a.table_source || null
      }));

      if (session.tender_id) {
        try {
          // Дефект 06.11 (тендер 2138): стояло LIMIT 30 с сортировкой
          // created_at DESC. У тендера 68 документов, и дефектная ведомость
          // на 673 позиции просто не попадала в первые 30 — модель получала
          // только договоры и формы, отвечала 0 позиций.
          //
          // Теперь: лимит по ВАЖНОСТИ, а не по дате загрузки. Документы,
          // которые дают объёмы (ВОР, ведомость, ТЗ), идут первыми.
          // Лимит поднят до 200 — 68 документов проходят целиком.
          const { rows } = await db.query(
            `SELECT original_name, ocr_text, size, table_positions, table_source FROM documents
              WHERE tender_id = $1
                AND COALESCE(ocr_text, '') <> ''
                AND COALESCE(ocr_status, 'done') <> 'failed'
              ORDER BY
                CASE
                  WHEN original_name ~* 'ведомост|дефектн|вор\\b|объ[её]м' THEN 0
                  WHEN original_name ~* 'техническ|тех.?зада|тз\\b|задан' THEN 1
                  WHEN original_name ~* 'смет|спецификац|перечень' THEN 2
                  WHEN original_name ~* 'договор|контракт|шаблон|форма' THEN 8
                  ELSE 4
                END,
                LENGTH(ocr_text) DESC
              LIMIT 200`,
            [session.tender_id]
          );
          const known = new Set(documents.map((d) => String(d.original_name || '').toLowerCase().trim()));
          for (const r of rows) {
            const key = String(r.original_name || '').toLowerCase().trim();
            if (known.has(key)) continue;
            known.add(key);
            documents.push({
              original_name: r.original_name,
              text: r.ocr_text,
              size: r.size,
              // Структурный счёт позиций из парсера (V474). Если посчитан,
              // анализ использует его вместо текстовых эвристик.
              table_positions: Number(r.table_positions) || 0,
              table_source: r.table_source || null
            });
          }
        } catch (_) { /* кэш OCR необязателен */ }
      }

      // ── Документы ЗАЯВКИ ─────────────────────────────────────────────────
      // Дефект, найденный живым прогоном 18.11.2026 (заявка 1022): выше
      // собирались `tz_attachments` и `documents` по `tender_id`, а у заявки
      // канбана нет ни того, ни другого — в `documents` вообще нет колонки
      // `pre_tender_id`. Файлы заявки живут в `manual_documents` (загружены
      // РП, лежат в `uploads/pre_tenders/<id>/`) и во вложениях письма-
      // источника (`correspondence_id` / `email_attachments`).
      //
      // Без этой ветки разбор заявки шёл с 0 документов: preflight видел
      // «нет объёмов» и останавливался на `clarify`, хотя ТЗ на 5 220
      // символов с объёмами («30 тонн», «513 м2») лежало на диске.
      // Чат эту дыру закрыл 17.11 (`mimir-chat.loadManualDocs`) — читаем
      // ТУ ЖЕ функцию, а не свою копию разбора `manual_documents`.
      if (!session.tender_id && session.pre_tender_id) {
        const preId = Number(session.pre_tender_id) || null;
        const knownPre = new Set(documents.map((d) => String(d.original_name || '').toLowerCase().trim()));
        const addDoc = (name, text, extra) => {
          const key = String(name || '').toLowerCase().trim();
          if (!key || knownPre.has(key)) return;
          if (String(text || '').trim().length <= 20) return;
          knownPre.add(key);
          documents.push(Object.assign({
            original_name: name,
            text: String(text || ''),
            size: null,
            table_positions: 0,
            table_source: null
          }, extra || {}));
        };

        if (preId) {
          // 1) Файлы, загруженные РП через карточку заявки.
          // Читаем ОБЩУЮ функцию чата, а не свою копию разбора manual_documents:
          // иначе документ был бы виден в чате, но не в разборе (и наоборот).
          try {
            const chat = require('./mimir-chat');
            if (typeof chat.loadManualDocs === 'function') {
              const manual = await chat.loadManualDocs(db, preId);
              for (const d of manual) addDoc(d.original_name, d.ocr_text);
            } else if (log && log.warn) {
              log.warn('mimir-chat.loadManualDocs отсутствует — ручные документы заявки не прочитаны');
            }
          } catch (e) {
            if (log && log.warn) log.warn({ err: e }, 'документы заявки (manual) не прочитаны');
          }

          // 2) OCR-кэш вложений письма-источника.
          try {
            const { rows } = await db.query(
              `SELECT original_name, ocr_text, size, table_positions, table_source
                 FROM documents
                WHERE correspondence_id = (SELECT email_id FROM pre_tender_requests WHERE id = $1)
                  AND COALESCE(ocr_text, '') <> ''
                  AND COALESCE(ocr_status, 'done') <> 'failed'
                ORDER BY LENGTH(ocr_text) DESC
                LIMIT 200`, [preId]
            );
            for (const r of rows) {
              addDoc(r.original_name, r.ocr_text, {
                size: r.size,
                table_positions: Number(r.table_positions) || 0,
                table_source: r.table_source || null
              });
            }
          } catch (e) {
            if (log && log.warn) log.warn({ err: e }, 'документы заявки (correspondence) не прочитаны');
          }

          // 3) Текст вложений, извлечённый без записи в `documents`.
          try {
            const { rows } = await db.query(
              `SELECT a.filename AS original_name, a.ai_extracted_text AS ocr_text
                 FROM pre_tender_requests p
                 JOIN email_attachments a ON a.email_id = p.email_id
                WHERE p.id = $1
                  AND a.ai_extracted_text IS NOT NULL
                  AND length(trim(a.ai_extracted_text)) > 20
                  AND a.filename !~* '\\.(zip|rar|7z|jpg|jpeg|png)$'
                ORDER BY a.id`, [preId]
            );
            for (const r of rows) addDoc(r.original_name, r.ocr_text);
          } catch (e) {
            if (log && log.warn) log.warn({ err: e }, 'вложения письма заявки не прочитаны');
          }
        }
      }

      // ── Дедуп документов по имени ─────────────────────────────────────────
      // На #2138 в БД лежит по 6 копий каждого файла (1453/1595/1607/1619/1630/1641
      // и т.д.) — их плодит повторная загрузка архива. Раньше они все уходили
      // в анализ: бюджет промпта тратился на копии, а модель видела «шесть ТЗ».
      //
      // Сравниваем ТЕКСТ, а не длину: два разных документа с одинаковой длиной
      // раньше схлопывались в один, а копии с OCR-разницей 30 % оставались.
      // Отпечаток = первые+последние фрагменты + нормализованное содержимое,
      // сравнение по доле совпавших слов (быстро и устойчиво к OCR-шуму).
      const textKey = (s) => String(s || '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
      const similarity = (a, b) => {
        const A = textKey(a);
        const B = textKey(b);
        if (!A || !B) return A === B ? 1 : 0;
        // Быстрый отсев: сильно разная длина — точно не копия.
        if (Math.min(A.length, B.length) / Math.max(A.length, B.length) < 0.6) return 0;
        const wa = new Set(A.slice(0, 20000).split(' ').filter(Boolean));
        const wb = new Set(B.slice(0, 20000).split(' ').filter(Boolean));
        let inter = 0;
        for (const w of wa) if (wb.has(w)) inter += 1;
        return inter / Math.max(wa.size, wb.size);
      };

      const byName = new Map();
      const deduped = [];
      let duplicatesDropped = 0;
      for (const d of documents) {
        const key = String(d.original_name || '').toLowerCase().trim();
        const group = byName.get(key);
        if (!group) {
          byName.set(key, [d]);
          deduped.push(d);
          continue;
        }
        // Копия, если похожесть текста >= 0.85: OCR одного PDF даёт 5–15 %
        // расхождений (опечатки распознавания), но структура и числа совпадают.
        const dup = group.find((g) => similarity(g.text, d.text) >= 0.85);
        if (dup) {
          duplicatesDropped += 1;
          // Оставляем более полный текст и больший структурный счёт.
          const dupLen = String(dup.text || '').length;
          const newLen = String(d.text || '').length;
          if (newLen > dupLen * 1.02
            || (Math.abs(newLen - dupLen) <= dupLen * 0.02
              && (Number(d.table_positions) || 0) > (Number(dup.table_positions) || 0))) {
            Object.assign(dup, d);
          }
          continue;
        }
        group.push(d);
        deduped.push(d);
      }
      documents = deduped;
      if (duplicatesDropped) {
        progress({
          step: 'docs_dedup',
          message: `Копии документов схлопнуты: убрано ${duplicatesDropped}, в разбор ${documents.length}.`,
          pct: 4,
          docs: documents.length,
          duplicates_dropped: duplicatesDropped
        });
      }

      const tzText = String(b.tz_text || session.tz_text || '').trim();

      // 1. Срок и режим работ из ТЗ и документов — ДО preflight.
      // Если срока нет, это обязательно нужно знать: без него план бригад
      // и срок работ считаются по выдумке (задача заказчика 06.11).
      const scheduleSvc = require('./schedule-extract');
      const allText = tzText + '\n' + documents.map((d) => d.text || '').join('\n');
      const sched = scheduleSvc.extractSchedule(allText);
      // Периоды/заезды — детерминированная подсказка модели и страховка.
      const visitHints = scheduleSvc.extractVisitPeriods(allText);
      if (process.env.DBG_SCHED) {
        log.info({
          docs: documents.length,
          text_len: allText.length,
          found: sched.found,
          days: sched.days,
          raw: sched.raw
        }, 'распознавание срока');
      }

      // 2. Preflight: не зовём модель, если данных заведомо нет.
      const pf = stageSvc.preflight({
        tz_text: tzText,
        documents,
        inputs: b.inputs || {},
        start_date: b.start_date,
        end_date: b.end_date,
        contact: b.contact
      });

      // Срок нашли в ТЗ, но РП его не подтвердил — тоже стоп: цифра может
      // относиться к подаче заявки, а не к работам.
      //
      // ВАЖНО (06.11): срок НЕ блокирует анализ. Требование «обязательно»
      // останавливало 10 из 15 тендеров очереди — там срок не указан в ТЗ,
      // и РП не мог получить даже разбор объёмов. Правильно: разбор идёт,
      // а срок показывается как обязательное поле перед ПРОСЧЁТОМ, потому
      // что он влияет только на число бригад, а не на объёмы работ.
      const scheduleGap = !sched.found && !(Number(b.schedule_days) > 0)
        ? [{
          id: 'schedule_days',
          kind: 'schedule',
          blocking: false,
          label: 'Срок выполнения работ',
          why: 'в ТЗ срок работ не найден — без него нельзя подобрать число бригад под график заказчика',
          hint: 'укажите срок в днях или приложите документ с графиком',
          required_before: 'calc'
        }]
        : [];
      // Останавливаемся только на НАСТОЯЩИХ пробелах (нет ТЗ, нет объёмов).
      // Срок — неблокирующий: он нужен перед просчётом, а не перед разбором.
      if (!pf.ok) {
        const gaps = (pf.gaps || []).concat(scheduleGap);
        const state = stageSvc.normalizeState({ gaps });
        const saved = await stageSvc.saveStage(db, sessionUid, {
          stage: 'clarify', state, expectedVersion: b.expected_version
        });
        return await finishOk({
          ok: false,
          stage: 'clarify',
          gaps,
          state: saved.state,
          version: saved.version,
          schedule: sched
        });
      }

      progress({
        step: 'docs',
        // ── Документы и описание работ — РАЗНЫЕ вещи (18.11.2026) ────────
        // Одно число «документов: 6 (41 171 симв.)» не отвечало на вопрос
        // РП «почему ТЗ 52 символа». Разделяем: что в файлах и что в поле
        // карточки. Заодно честно говорим, если у части файлов текста нет.
        message: `Документов в разбор: ${documents.length}`
          + (documents.length
            ? ` (${documents.reduce((n, d) => n + String(d.text || '').length, 0).toLocaleString('ru-RU')} симв.)`
            : '')
          + (() => {
            const empty = documents.filter((d) => String(d.text || '').length <= 40).length;
            if (!documents.length) return '';
            return empty
              ? `, без текста: ${empty} — по ним разбор не шёл`
              : ', у всех текст распознан';
          })(),
        pct: 5,
        docs: documents.length
      });

      // 2. Каталог норм и ДВ через модель.
      const catalog = await workNorms.loadCatalog(db);

      // ── Склад: что реально есть, чтобы МТР не выдумывался ───────────────
      // Анализ раньше не видел остатков: МТР был пуст у всех тендеров, а
      // оборудование модель называла «по опыту». Берём реальные остатки,
      // сжимаем (дубли, служебные артикулы) и отдаём компактным блоком.
      let warehouseCtx = null;
      try {
        const { buildWarehouseContext } = require('./warehouse-context');
        const whRes = await db.query(
          `SELECT e.name, e.quantity, e.unit, c.name AS category_name
             FROM equipment e
             LEFT JOIN equipment_categories c ON c.id = e.category_id
            WHERE COALESCE(e.is_active, true) = true
              AND COALESCE(e.status, 'available') NOT IN ('written_off','disposed','lost')
              AND COALESCE(e.quantity, 0) > 0
            ORDER BY c.name, e.name
            LIMIT 2000`
        );
        warehouseCtx = buildWarehouseContext(whRes.rows, { text: allText });
        progress({
          step: 'warehouse',
          message: `Склад: ${warehouseCtx.total} наименований в наличии`
            + (warehouseCtx.truncated ? `, в разбор ${warehouseCtx.items.length}` : '')
            + '.',
          pct: 6,
          warehouse_total: warehouseCtx.total,
          warehouse_relevant: warehouseCtx.relevant
        });
      } catch (e) {
        log.warn({ err: e }, 'склад не прочитан');
      }

      // История заказчика: раньше сюда уходила пустая строка, и Мимир не видел
      // прошлых тендеров этого заказчика. Теперь строим блок по ИНН/названию.
      let historyBlock = '';
      let historyCount = 0;
      if (session.tender_id) {
        try {
          const { buildHistoryBlock } = require('./tender-history-brain');
          const tRow = await db.query(
            'SELECT * FROM tenders WHERE id = $1 AND deleted_at IS NULL',
            [session.tender_id]
          );
          if (tRow.rows[0]) {
            historyBlock = await buildHistoryBlock(db, tRow.rows[0]) || '';
            // Сколько прошлых тендеров попало в блок — по строкам-позициям.
            historyCount = (historyBlock.match(/^\s*\d+\.\s/gm) || []).length || 0;
          }
        } catch (e) {
          log.warn({ err: e }, 'история заказчика не построена');
        }
      }
      if (!historyBlock) historyBlock = '(истории по заказчику нет)';
      progress({
        step: 'history',
        message: historyCount > 0
          ? `История заказчика: ${historyCount} прошлых позиций.`
          : 'Истории по заказчику нет — разбор только по текущим документам.',
        pct: 7,
        history_count: historyCount
      });

      const gen = await stagesAi.generateDv({
        db,
        aiProvider,
        tz_text: tzText,
        documents,
        history_block: historyBlock,
        catalog,
        // Подсказка по графику: модель решает сама, но если промолчит —
        // у нас есть детерминированный разбор периодов из документов.
        visit_hints: visitHints,
        // Реальные остатки склада: МТР и техника берутся отсюда, а чего нет —
        // уходит в «купить». Выдумывать наличие запрещено промптом.
        warehouse_text: warehouseCtx ? warehouseCtx.text : null,
        onProgress: progress
      });

      if (!gen.ok) {
        return await finishErr(502, { ok: false, error: gen.error, raw: gen.raw || null });
      }

      // 3. Паспортное обогащение: если объём не задан, но марка аппарата
      // известна (РВС-5000, ПСВ-315, КВГМ-100), объём берётся по паспорту.
      // Требование РП 07.11: отсутствие ВОР не должно быть блокером —
      // бывает только ТЗ, и объёмы надо вывести из оборудования.
      // Незнакомые марки ищем веб-поиском. Всё найденное помечается
      // confidence: low и требует подтверждения РП.
      let passportEnriched = 0;
      progress({
        step: 'passport',
        message: `Проверяю паспорта оборудования по ${(gen.dv.positions || []).length} позициям…`,
        pct: 88,
        positions: (gen.dv.positions || []).length
      });
      try {
        const passport = require('./equipment-passport');
        const res = await passport.enrichPositions(gen.dv.positions, {
          aiProvider,
          allowWeb: true
        });
        gen.dv.positions = res.positions;
        passportEnriched = res.enriched;
      } catch (e) {
        log.warn({ err: e }, 'паспортное обогащение не выполнено');
      }
      if (passportEnriched) {
        progress({
          step: 'passport_done',
          message: `По паспорту добрал объём у ${passportEnriched} позиций.`,
          pct: 90,
          passport_enriched: passportEnriched
        });
      }

      // 4. Норма-превью по каждой позиции + привязка к технологии.
      // Обязательно пишем mh/days/people на позицию — иначе план и график
      // получают нули, хотя preview уже посчитал (дефект анализа 12.11).
      const positions = [];
      const dvList = Array.isArray(gen.dv.positions) ? gen.dv.positions : [];
      let normFilled = 0;
      let normNeedsInput = 0;
      for (let ni = 0; ni < dvList.length; ni += 1) {
        const pos = dvList[ni];
        const enriched = Object.assign({}, pos);

        // ── Трудоёмкость заказчика — вместо нормы (дефект 15.11.2026) ─────
        // «То есть трудоёмкость уже посчитана заказчиком! Норма не нужна —
        // надо взять её напрямую. Такое часто бывает в ТЗ» (РП).
        //
        // В смете ТЗ #2164 заказчик дал 84 260 чел·ч итогом по 103 позициям.
        // Раньше парсер их читал, но конвейер всё равно шёл в справочник
        // норм: категории для расшлаковки нет → position уходила в
        // «требуют ввода», хотя данные лежали в документе. Итог: 41 позиция
        // «ждёт норму» при готовой трудоёмкости.
        //
        // Правило: есть `labor_hours_input` → берём его, норму не ищем.
        // Срок = mh / (бригада × h_net × смен) считается в плане, не здесь.
        const docMh = Number(pos.labor_hours_input) > 0 ? Number(pos.labor_hours_input) : 0;
        if (docMh > 0) {
          enriched.norm_customer = {
            mh: docMh,
            source: pos.labor_hours_source || 'document',
            note: 'трудоёмкость заказчика из документа — норма не требуется'
          };
          enriched.source = 'customer_mh';
          enriched.mh = docMh;
          normFilled += 1;
          positions.push(enriched);
          if ((ni + 1) % 40 === 0 || ni + 1 === dvList.length) {
            progress({
              step: 'norm_preview',
              message: `Нормы: ${ni + 1}/${dvList.length}`
                + (normFilled ? `, заполнено ${normFilled}` : '')
                + (normNeedsInput ? `, нужно уточнить ${normNeedsInput}` : ''),
              pct: 88 + Math.min(4, Math.round(((ni + 1) / Math.max(1, dvList.length)) * 4)),
              positions: ni + 1,
              norm_filled: normFilled,
              norm_needs_input: normNeedsInput
            });
          }
          continue;
        }

        if (pos.category_code && !pos.needs_classification) {
          try {
            const bundle = await workNorms.tryNormPreviewForEstimate(db, {
              work: { work_title: pos.name },
              norm_inputs: {
                category_code: pos.category_code,
                method_code: pos.method_code,
                inputs: inputsForPosition(pos, catalog),
                fouling: pos.fouling || 'medium'
              }
            });
            if (bundle.preview && bundle.preview.ok) {
              const pv = bundle.preview;
              const crew = pv.crew || {};
              const people = (Number(crew.master) || 0) + (Number(crew.exec) || 0);
              const wd = Number(pv.results && pv.results.work_days);
              const mhCalc = Number(pv.results && pv.results.man_hours);
              enriched.norm = {
                code: pv.rate && pv.rate.code,
                work_days: wd > 0 ? wd : null,
                crew,
                trace: pv.trace,
                fallback: !!pv.fallback,
                norm_basis: pv.basis || null
              };
              if (wd > 0) enriched.days = Math.round(wd * 100) / 100;
              if (people > 0) enriched.people = people;
              if (mhCalc > 0) enriched.mh = Math.round(mhCalc * 100) / 100;
              enriched.source = pv.fallback ? 'expert' : 'norm';
              if (pv.rate && pv.rate.code) enriched.source_ref = String(pv.rate.code);
              if (pv.fallback) {
                enriched.explain = enriched.explain
                  || 'Оценка Мимира (нормы в справочнике нет / fallback)';
              }
              if (wd > 0 || mhCalc > 0) normFilled += 1;
            } else if (bundle.preview && bundle.preview.needs_input) {
              enriched.norm = { error: bundle.preview.error, needs_input: true };
              enriched.source = enriched.source || null;
              normNeedsInput += 1;
            }
          } catch (e) {
            enriched.norm = { error: e.message };
          }
        }
        positions.push(enriched);
        if ((ni + 1) % 40 === 0 || ni + 1 === dvList.length) {
          progress({
            step: 'norm_preview',
            message: `Нормы: ${ni + 1}/${dvList.length}`
              + (normFilled ? `, заполнено ${normFilled}` : '')
              + (normNeedsInput ? `, нужно уточнить ${normNeedsInput}` : ''),
            pct: 88 + Math.min(4, Math.round(((ni + 1) / Math.max(1, dvList.length)) * 4)),
            positions: ni + 1,
            norm_filled: normFilled,
            norm_needs_input: normNeedsInput
          });
        }
      }

      // ── График заездов ──────────────────────────────────────────────────
      // Режим решает модель по документам (график в любом виде), страхует
      // детерминированный разбор, а сомнение уходит РП вопросом. Здесь же
      // считаются дни/люди/чел·ч на каждый заезд — БЕЗ денег.
      let visitPlan = null;
      try {
        const visitSvc = require('./visit-plan');
        visitPlan = visitSvc.buildVisitPlan({
          positions,
          text: allText,
          modelPlan: {
            schedule_mode: gen.dv.schedule_mode || null,
            visits: gen.dv.visits || [],
            trip_count: gen.dv.trip_count || null
          },
          schedule: sched
        });
        progress({
          step: 'visits',
          message: visitPlan.mode === 'visits'
            ? `График: ${visitPlan.trip_count} заезд(ов)`
              + (visitPlan.totals && visitPlan.totals.work_days
                ? `, ~${visitPlan.totals.work_days} дн. работ` : '')
              + '.'
            : visitPlan.mode === 'continuous'
              ? 'График: один непрерывный заезд.'
              : 'График работ не определён — нужен ответ РП.',
          pct: 92,
          visit_mode: visitPlan.mode,
          trip_count: visitPlan.trip_count,
          visits: visitPlan.visits.length,
          unconfirmed: visitPlan.unconfirmed
        });
      } catch (e) {
        log.warn({ err: e }, 'график заездов не собран');
      }

      // ── Агент МТР: чем выполнять работы ────────────────────────────────
      // В PROMPT-dv-v1 МТР описан как «химия, расходники, инструмент, СИЗ»,
      // поэтому модель отдавала ветошь и сальники, но ни одной установки.
      // Отдельный агент получает уже разобранные позиции и склад, и называет
      // технику. Отказ не ломает конвейер: ниже подстрахует mtr-pipeline.
      let mtrAgent = null;
      // Каталог норм нужен ДВУМ вещам: подстановке техники по справочнику
      // (`work_norm_equipment`) и пику бригад для ограничения постов.
      // Раньше МТР на первичном анализе обходился без них, и техника шла
      // только из regex-догадок (дефект 18.11.2026, тендер 1350: насос
      // циркуляции и ёмкость реагента не появлялись никогда).
      let mtrCatalog = { equipment: [], parkUnitsAtLeast: null };
      try {
        const workNorms = require('./work-norms');
        mtrCatalog = await workNorms.loadCatalog(db);
      } catch (_) { /* справочник не блокер: работает regex-фолбэк */ }
      try {
        const mtrSvc = stagesAi;
        mtrAgent = await mtrSvc.generateMtr({
          aiProvider,
          positions,
          tz_text: allText,
          // ── Полные тексты документов (дефект 18.11.2026, тендер 2170) ──
          // Раньше передавался ТОЛЬКО `allText` (описание работ, 52 симв.),
          // а документы — нет. Модель не видела ни «Купершлак», ни
          // «степень очистки S 2½» и угадывала оснастку по названию метода.
          documents: (documents || []).map((d) => ({
            original_name: d.original_name || d.filename || 'документ',
            text: d.text || d.ocr_text || ''
          })),
          warehouse_text: warehouseCtx ? warehouseCtx.text : null,
          trips: (visitPlan && visitPlan.trip_count) || 1,
          crew: Number((positions[0] || {}).people) || 5,
          onProgress: progress
        });
        progress({
          step: 'mtr',
          message: mtrAgent.ok
            ? `МТР: оборудования ${(mtrAgent.equipment || []).length}, `
              + `материалов ${(mtrAgent.materials || []).length}, `
              + `СИЗ ${(mtrAgent.ppe || []).length}.`
            : `МТР: агент не дал ресурсов (${mtrAgent.error || 'нет ответа'}), беру типовой перечень.`,
          pct: 95,
          mtr_units: (mtrAgent.equipment || mtrAgent.units || []).length,
          mtr_consumables: (mtrAgent.materials || []).length,
          mtr_ppe: (mtrAgent.ppe || []).length
        });
      } catch (e) {
        log.warn({ err: e }, 'агент МТР упал');
      }

      // Страховка и слияние: типовой перечень по методу, если агент промолчал
      // или назвал только расходники. Дедуп по имени, ответ агента первым.
      let mtrMerged = (mtrAgent && Array.isArray(mtrAgent.rows)) ? mtrAgent.rows.slice() : [];
      try {
        const mtrPipeline = require('./mtr-pipeline');
        const built = await mtrPipeline.buildMtr({
          db,
          positions,
          people: Number((positions[0] || {}).people) || 5,
          trips: (visitPlan && visitPlan.trip_count) || 1,
          // Объёмов может не быть вовсе — тогда техника определяется
          // по тексту работ из ТЗ, а количество будет расчётным.
          works_text: allText,
          // ── Справочник техники — источник истины для количества ────────
          // На пересчёте эти поля передавались, а на первичном анализе нет:
          // `pickle_pump`, `chem_tank`, `avd_1000` не участвовали вовсе, и
          // техника шла из regex-заглушек с ценой-ориентиром (тендер 1350).
          equipment_norms: Array.isArray(mtrCatalog.equipment) ? mtrCatalog.equipment : [],
          peak_crews: (visitPlan && visitPlan.peak_crews) || null,
          crews: (visitPlan && visitPlan.crews) || null,
          parkUnitsAtLeast: typeof mtrCatalog.parkUnitsAtLeast === 'function'
            ? mtrCatalog.parkUnitsAtLeast : undefined,
          observers: positions.reduce((n, x) => n + (Number(x.observer) || 0), 0),
          allowWeb: false
        });
        const seen = new Set(mtrMerged.map((r) => mtrPipeline.normalizeName(r.name)));
        (built.rows || []).forEach((r) => {
          const key = mtrPipeline.normalizeName(r.name);
          if (!key || seen.has(key)) return;
          seen.add(key);
          mtrMerged.push({
            name: r.name,
            qty: r.qty,
            qty_known: r.qty_known !== false,
            unit: r.unit,
            source: r.source,
            // ── Тип ресурса (18.11.2026) ──────────────────────────────────
            // Оборудование и материалы идут в разные разделы сметы:
            // `splitForSmeta` раскидывает по `kind`. Без него установка,
            // ветошь и вода попадали в одну таблицу «МТР».
            kind: r.kind || (r.is_equipment ? 'equipment' : 'consumable'),
            purpose: r.gap || r.note || '',
            basis: r.is_equipment ? 'method' : (r.basis || null),
            is_equipment: !!r.is_equipment,
            // ── Цена доезжает до сметы (18.11.2026) ───────────────────────
            // Раньше здесь оставались только name/qty/unit/source, и любая
            // техника в смете имела price = 0 → уходила в F «справочно»,
            // а разделы G (закупка) и H (аренда) были нулями.
            price: Number(r.price) > 0 ? Number(r.price) : null,
            price_confirmed: r.price_confirmed === true,
            price_source: r.price_source || null,
            price_note: r.price_note || null
          });
        });
      } catch (e) {
        log.warn({ err: e }, 'МТР: типовой перечень не собран');
      }

      // ── Бригада по объёму: стартовый состав для РП ────────────────────
      // Считаем ДО normalizeState, чтобы состав попал в то же сохранение.
      // Правку РП не перезаписываем: если в текущем состоянии уже есть
      // `crew.locked_by_rp`, это его решение, а не наша гипотеза.
      let crewState = null;
      try {
        const live = require('./crew-plan-live');
        const curStage = await stageSvc.loadStage(db, sessionUid).catch(() => null);
        const prevCrew = curStage && curStage.state ? curStage.state.crew : null;
        if (prevCrew && prevCrew.locked_by_rp === true) {
          crewState = prevCrew;
        } else {
          // Признаки опасности и область работ — по всем позициям.
          const allHazard = new Set();
          let anyInside = false;
          positions.forEach((p) => {
            if (!p) return;
            const hz = Array.isArray(p.hazard) ? p.hazard
              : (p.hazard ? String(p.hazard).split(/[,;|]/) : []);
            hz.forEach((h) => { if (h) allHazard.add(String(h).toLowerCase().trim()); });
            if (String(p.work_scope || '').toLowerCase() === 'inside') anyInside = true;
          });
          // Химия определяется и по тексту работ: модель не всегда ставит hazard.
          const chemText = positions.some((p) => p
            && /кислот|щелоч|реагент|ингибитор|пассивац|нейтрализ|химическ/i
              .test(String(p.name || '') + ' ' + String(p.tech_equip || '')));
          if (chemText) allHazard.add('chem');

          const suggested = live.suggestForTender({
            positions,
            window_days: (sched && Number(sched.days) > 0) ? Number(sched.days) : null,
            shifts_per_day: 1,
            shift_hours: 12,
            hazard: [...allHazard],
            work_scope: anyInside ? 'inside' : 'outside'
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
        }
      } catch (e) {
        log.warn({ err: e }, 'бригада на анализе не собрана');
        crewState = null;
      }

      const state = stageSvc.normalizeState({
        gaps: pf.gaps.map((g) => ({ ...g, resolved: true })),
        positions,        // Суть, объём, выполнимость, конкуренция и риски — это результат
        // анализа, и он должен ЖИТЬ в состоянии, а не только в ответе API.
        // Дефект 07.11: поля возвращались в response, но не сохранялись,
        // и после перезагрузки модалки оказывались пустыми. Из-за этого
        // анализ нельзя было финализировать (эндпоинт требует summary
        // и feasibility), и очередь стояла в черновиках.
        summary: gen.dv.summary || null,
        volume_summary: gen.dv.volume_summary || null,
        feasibility: gen.dv.feasibility || null,
        feasibility_note: gen.dv.feasibility_note || null,
        competition: gen.dv.competition || null,
        risks: gen.dv.risks || null,
        decision_recommend: gen.dv.decision_recommend || null,
        // ── МТР: материалы и оборудование ──────────────────────────────────
        // Источник — отдельный агент МТР (он видит ТЗ и склад) плюс типовой
        // перечень по методу из mtr-pipeline. Оба слиты в mtrMerged с дедупом.
        // Раньше здесь был только ответ модели ДВ, и он приходил пустым или
        // без техники — «ветошь и ремкомплект насоса» без единой установки.
        mtr_suggestions: mtrMerged.slice(0, 200),
        questions_for_customer: Array.isArray(gen.dv.questions_for_customer)
          ? gen.dv.questions_for_customer : [],
        // Срок и режим работ — тоже часть анализа, нужны перед просчётом.
        schedule: sched || null,
        schedule_days: (sched && sched.days) || null,
        // График заездов: режим, заезды, дни/люди/чел·ч. Без денег.
        visit_plan: visitPlan || null,
        visit_mode: visitPlan ? visitPlan.mode : null,
        trip_count: visitPlan ? visitPlan.trip_count : null,
        // ── Бригада сразу после ДВ (18.11.2026) ───────────────────────────
        // Требование РП: «бригаду хочу видеть на анализе и до просчёта
        // иметь возможность рядом с ДВ, меняя значения, поправить».
        //
        // Раньше состав рождался только в `normalizeCalcPlan`, то есть после
        // отдельного запуска просчёта: на анализе РП видел объёмы и не мог
        // ответить на вопрос «успеем ли». Здесь Мимир «накидывает» состав
        // по Σ чел·ч и окну договора — РП приходит править, а не заполнять.
        //
        // Ставок здесь нет: только люди, смены и срок.
        crew: crewState || null,
        // ── Диагностика полноты разбора ────────────────────────────────────
        // Раньше эти поля уходили ТОЛЬКО в ответ API и не сохранялись: после
        // перезагрузки модалки невозможно было понять, 353 позиции в ведомости
        // или 673, и почему разбор «нестабилен» (тендер 2138, 10.11.2026).
        // Сохраняем, чтобы РП и ТО видели недобор сразу в карточке.
        incomplete: gen.dv.incomplete === true,
        incomplete_note: gen.dv.incomplete_note || null,
        expected_rows: gen.dv.expected_rows != null ? Number(gen.dv.expected_rows) : null,
        found_positions: gen.dv.found_positions != null ? Number(gen.dv.found_positions) : null,
        valid_positions: gen.dv.valid_positions != null ? Number(gen.dv.valid_positions) : null,
        generation_rounds: gen.dv.generation_rounds != null ? Number(gen.dv.generation_rounds) : null,
        review_hint: gen.dv.review_hint || null,
        source_positions_count: gen.dv.source_positions_count != null
          ? Number(gen.dv.source_positions_count) : null
      });
      const saved = await stageSvc.saveStage(db, sessionUid, {
        stage: 'dv', state, expectedVersion: b.expected_version
      });

      // needs_input по нормам → явный gap (не молчаливый 0 и не тихий expert).
      if (normNeedsInput > 0) {
        try {
          const curN = await stageSvc.loadStage(db, sessionUid);
          const hasNormGap = (curN.state.gaps || []).some((g) => g && g.id === 'norm_inputs' && !g.resolved);
          if (!hasNormGap) {
            const gap = {
              id: 'norm_inputs',
              kind: 'norm',
              blocking: false,
              label: 'Не хватает данных для норм',
              why: `У ${normNeedsInput} позиций есть категория, но для расчёта нормы не хватает `
                + 'геометрии (трубки, Ø, длина и т.п.). Без этого срок по справочнику не считается.',
              hint: 'Укажите недостающие параметры в позициях ДВ или подтвердите экспертную оценку на просчёте.',
              required_before: 'calc'
            };
            await stageSvc.saveStage(db, sessionUid, {
              stage: 'dv',
              state: stageSvc.normalizeState(Object.assign({}, curN.state, {
                gaps: (curN.state.gaps || []).concat([gap])
              }))
            });
            progress({
              step: 'norm_gap',
              message: `Нормы: ${normNeedsInput} позиций ждут уточнения геометрии.`,
              pct: 94
            });
          }
        } catch (e) {
          log.warn({ err: e }, 'пробел norm_inputs не добавлен');
        }
      }

      // ── Режим заездов не подтверждён → неблокирующий вопрос РП ──────────
      // Анализ не останавливаем: объёмы уже разобраны. Но если непонятно,
      // едем один раз или 2–10 выездов, просчёт получит выдуманные дорогу и
      // проживание. Поэтому пробел уходит в карточку, а не в догадку.
      let visitGapAdded = false;
      if (visitPlan && visitPlan.unconfirmed) {
        try {
          const cur = await stageSvc.loadStage(db, sessionUid);
          const hasGap = (cur.state.gaps || []).some((g) => g && g.id === 'schedule_mode' && !g.resolved);
          if (!hasGap) {
            const gap = {
              id: 'schedule_mode',
              kind: 'schedule',
              blocking: false,
              label: 'Режим заездов на объект',
              why: 'В документах не найден график работ: непонятно, один это непрерывный заезд '
                + 'или несколько выездов. От этого зависят дорога, проживание и мобилизация в просчёте.',
              hint: 'Назовите: один непрерывный заезд или сколько выездов планируется (2, 3, 4…).',
              required_before: 'calc',
              options: [
                { value: 'continuous', label: 'Один непрерывный заезд' },
                { value: 'visits', label: 'Несколько выездов (укажу число)' }
              ]
            };
            const nextState = stageSvc.normalizeState(Object.assign({}, cur.state, {
              gaps: (cur.state.gaps || []).concat([gap])
            }));
            await stageSvc.saveStage(db, sessionUid, {
              stage: 'dv', state: nextState
            });
            visitGapAdded = true;
            progress({
              step: 'visit_gap',
              message: 'Режим заездов не подтверждён — добавил вопрос РП в карточку.',
              pct: 95
            });
          }
        } catch (e) {
          log.warn({ err: e }, 'пробел schedule_mode не добавлен');
        }
      }

      // Чек-лист анализа: заполняем то, на что Мимир может ответить по
      // документам (плановость, отклонения по объёмам, допуски, доступ).      // Дефект 07.11: у всех 14 тендеров чек-лист был пуст, а без него
      // анализ нельзя финализировать — фаза calc не наступала, и обучение
      // справочника не пополнялось. Вопросы для звонка заказчику Мимир
      // не выдумывает: пустое остаётся РП.
      let checklistFill = null;
      if (session.tender_id) {
        try {
          const { prefillChecklist } = require('./checklist-autofill');
          checklistFill = await prefillChecklist(db, session.tender_id, {
            dv: gen.dv,
            text: (tzText || '') + '\n' + documents.map((d) => d.text || '').join('\n'),
            schedule: sched
          });
        } catch (e) {
          log.warn({ err: e }, 'чек-лист не предзаполнен');
        }
      }

      // ТЗ дописываем в сессию, чтобы следующий заход не спрашивал то же самое.
      if (tzText && tzText !== session.tz_text) {
        await db.query(
          'UPDATE tkp_quick_sessions SET tz_text = $2, updated_at = NOW() WHERE session_uid = $1',
          [sessionUid, tzText]
        );
      }

      progress({
        step: 'save',
        message: `Сохраняю разбор: ${(saved.state.positions || []).length} позиций…`,
        pct: 96,
        positions: (saved.state.positions || []).length
      });

      return await finishOk({
        ok: true,
        stage: saved.stage,
        state: saved.state,
        version: saved.version,
        decision_recommend: gen.dv.decision_recommend,
        // Готовые формулировки для карточки ТО: суть, объём, выполнимость,
        // риски. Промпт их просит у модели, а не собирает шаблоном.
        summary: gen.dv.summary,
        volume_summary: gen.dv.volume_summary,
        feasibility: gen.dv.feasibility,
        feasibility_note: gen.dv.feasibility_note,
        competition: gen.dv.competition,
        risks: gen.dv.risks,
        questions_for_customer: gen.dv.questions_for_customer,
        // Вопросы для звонка и контакт: анализ сам напоминает позвонить клиенту.
        call_questions: stageSvc.callQuestionsFromDv(gen.dv, {
          start_date: b.start_date, end_date: b.end_date,
          tz_text: tzText
        }),
        contact: stageSvc.extractContact(tzText + '\n' + documents.map((d) => d.text || '').join('\n')),
        blocked: gen.dv.blocked,
        // Сколько позиций получили объём по паспорту оборудования
        // (когда ведомости объёмов в тендере нет).
        passport_enriched: passportEnriched,
        // Сколько вопросов чек-листа заполнено по документам (остальное — РП).
        checklist_filled: checklistFill ? checklistFill.filled : 0,
        // Сколько раундов заняла генерация: на больших ведомостях модель
        // отвечает порциями, и РП должен видеть, что разбор шёл частями.
        generation_rounds: gen.rounds || 1,
        // ── Диагностика полноты разбора ──────────────────────────────────
        // Без этих полей РП не отличает полный разбор от частичного:
        // «353 позиции» выглядели одинаково, было их 353 в ведомости или 673.
        salvaged: !!gen.salvaged,
        truncated_by_length: !!gen.truncated_by_length,
        expected_min: gen.expected_min || 0,
        expected_rows: gen.expected_rows || 0,
        found_positions: gen.found_positions != null ? gen.found_positions : (gen.dv.positions || []).length,
        incomplete: !!gen.incomplete,
        incomplete_note: gen.incomplete_note || null,
        // ── Объёмов не хватает: честный запрос, а не молчание (14.11.2026) ─
        // Если модель вернула позиции без объёма, РП должен УВИДЕТЬ это
        // сразу и получить форму запроса. Раньше он видел таблицу с
        // прочерками и не понимал, чья это вина — документа или разбора.
        //
        // ВАЖНО: сюда попадают только позиции, где объёма нет ДЕЙСТВИТЕЛЬНО.
        // Перед этим работает добор геометрии из цитаты (tube-geometry) и
        // парсер смет — на #2142 это дало 13 позиций с объёмом там, где
        // раньше было 0. Поэтому «нет объёма» здесь — проверенный факт.
        volume_gap: (() => {
          const list = (saved.state && saved.state.positions) || [];
          const noVol = list.filter((p) => !(Number(p.volume) > 0) && !p.is_labor_input);
          if (!noVol.length) return null;
          return {
            id: 'volumes',
            kind: 'volumes',
            blocking: false,
            label: 'Не хватает объёмов: ' + noVol.length + ' из ' + list.length,
            why: 'в документах нет объёма у этих позиций — без него норма не считается, срок и цена будут неполными',
            hint: 'впишите объёмы в таблицу, опишите словами или приложите файл от ТО',
            positions: noVol.slice(0, 50).map((p) => ({
              id: p.id,
              name: p.name,
              unit: p.unit || null,
              category_code: p.category_code || null,
              method_code: p.method_code || null,
              // Что именно нужно: норма скажет сама, когда её спросят.
              reason: p.norm && p.norm.error ? p.norm.error : null
            }))
          };
        })(),
        // Сводка для сверки с ведомостью. Справочная: форматы ведомостей
        // слишком разные, чтобы строить на ней автоматический порог.
        review_hint: gen.review_hint || null,
        // ── Полная диагностика разбора ──────────────────────────────────
        // Без этих полей нельзя разобраться, почему разбор вышел неполным:
        // модель ли оборвалась, сетка ли не поняла формат, или копии
        // документов съели бюджет. РП и разработчик видели только итог.
        model_said_positions: gen.model_said_positions || 0,
        expected_rows_grid: gen.expected_rows_grid || 0,
        // Срок и режим работ: РП видит, что нашлось в ТЗ и документах.
        schedule: sched,
        // График заездов: что определили и что требует подтверждения.
        visit_plan: visitPlan || null,
        visit_mode: visitPlan ? visitPlan.mode : null,
        trip_count: visitPlan ? visitPlan.trip_count : null,
        visit_conflicts: visitPlan ? visitPlan.conflicts : [],
        visit_gap_added: visitGapAdded,
        // МТР top-level: UI раньше читал только d.mtr_suggestions, не state.
        mtr_suggestions: Array.isArray(saved.state.mtr_suggestions)
          ? saved.state.mtr_suggestions
          : (Array.isArray(gen.dv.mtr_suggestions) ? gen.dv.mtr_suggestions : []),
        // История заказчика: видно, подтянулась ли и сколько прошлых тендеров.
        history_found: historyCount > 0,
        history_count: historyCount,
        documents: documents.map((d) => ({ original_name: d.original_name, text_len: String(d.text || '').length })),
        model: gen.model
      });
  };

  let res;
  try {
    res = await core();
  } catch (e) {
    // Роут раньше ловил это и отдавал 500 с текстом ошибки — сохраняем.
    if (log && log.error) log.error({ err: e }, 'stage/analyze failed');
    res = { ok: false, error: (e && e.message) || 'analyze_failed', code: 500 };
  }

  if (finishJob) {
    try {
      if (res && res.ok) {
        const st = res.payload && res.payload.state;
        await analyzeJob.finishAnalyze(db, sessionUid, {
          resultMeta: {
            positions: (st && Array.isArray(st.positions)) ? st.positions.length : null
          }
        });
        // Карточка разбора (tender_rp_reviews.report_json) обновляется и при
        // запуске из чата: иначе РП откроет карточку и не увидит разбора.
        if (session.tender_id && res.payload) {
          await analyzeJob.commitAnalyzeToReview(db, session.tender_id, res.payload);
        }
      } else {
        await analyzeJob.finishAnalyze(db, sessionUid, {
          error: (res && res.error) || 'analyze_failed'
        });
      }
    } catch (e) {
      if (log && log.warn) log.warn({ err: e }, 'analyze job finish/commit failed');
    }
  }

  return res;
}

module.exports = { runAnalyze };
