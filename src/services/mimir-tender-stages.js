'use strict';

// ── Контекст «эта запись — от Мимира, её надо откатывать» (05.12.2026) ─────
//
// Зачем AsyncLocalStorage, а не флаг в аргументах: `saveStage` вызывается из
// 21 места, и почти каждое — внутри своего хендлера инструмента. Протащить
// `undo:true` руками значит добавить 21 правку и гарантированно где-то
// забыть, а забытое место = «верни как было» молча ничего не откатывает.
// Контекст ставится ОДИН раз в `executeTool` и действует на всю цепочку
// вызовов внутри него, включая вложенные сервисы.
const { AsyncLocalStorage } = require('async_hooks');
const writeCtx = new AsyncLocalStorage();

/**
 * Выполнить `fn` в контексте записи Мимира: всё, что внутри сохранит
 * состояние через `saveStage`, получит снимок для отката.
 *
 * @param {{by:number|null}} meta
 * @param {Function} fn
 */
function withUndoScope(meta, fn) {
  return writeCtx.run({ undo: true, by: Number(meta && meta.by) || null }, fn);
}

/**
 * mimir-tender-stages.js — поэтапный анализ и просчёт тендера.
 *
 * Зачем этот сервис (требование заказчика 05.11.2026):
 *   Мимир не должен «вываливать смету» одним прыжком. Он ведёт РП по этапам:
 *   intake → read → clarify → dv → tech → decision → calc_plan → calc_smeta → done.
 *
 *   • clarify — остановился и спросил, если не хватает ТЗ/объёмов. Ответ можно
 *     дать текстом, файлом, «позже» или «продолжить без этого» (waived).
 *   • dv — показывает объёмы не текстом, а как строки сметы: позиция, аппараты,
 *     объём, единица, метод, отложения, технология, источник. Каждую строку
 *     можно согласовать или исправить.
 *   • tech — чем работаем: технология и оснастка по категории.
 *   • decision — подаём / не подаём.
 *   • calc_plan — люди и сроки по каждому аппарату с источником каждой цифры.
 *
 * Состояние живёт в tkp_quick_sessions.stage_state, поэтому закрытие модалки,
 * загрузка документов и возврат продолжают с того же места.
 *
 * Все функции чистые там, где это возможно (preflight, normalizeDv,
 * normalizeCalcPlan), чтобы их можно было проверять без БД.
 */

const STAGES = [
  'intake', 'read', 'clarify', 'dv', 'tech', 'decision',
  'calc_plan', 'calc_smeta', 'done', 'nogo'
];

/**
 * Анализ и просчёт — это РАЗНЫЕ конвейеры, их нельзя держать одной цепочкой.
 *
 * Анализ заканчивается решением «подаём / не подаём». Сметы в анализе нет:
 * РП на этом этапе не считает деньги, он решает, браться ли.
 * Просчёт — отдельный конвейер, который начинается уже после решения «подаём».
 */
const ANALYSIS_STAGES = ['intake', 'read', 'clarify', 'dv', 'tech', 'decision', 'done', 'nogo'];
const CALC_STAGES = ['calc_plan', 'calc_smeta', 'done'];

function isAnalysisStage(s) {
  return ANALYSIS_STAGES.includes(String(s || ''));
}
function isCalcStage(s) {
  return CALC_STAGES.includes(String(s || ''));
}

/** Разрешённые переходы. Вперёд — по одному, назад — к любому пройденному этапу. */
const FORWARD = {
  // intake → dv напрямую: анализ может сразу дать ведомость объёмов,
  // промежуточный «read» в этом случае проходит внутри одного запроса.
  intake: ['read', 'dv', 'clarify', 'nogo'],
  read: ['dv', 'clarify', 'nogo'],
  clarify: ['read', 'dv', 'nogo'],
  dv: ['tech', 'clarify', 'nogo'],
  tech: ['decision', 'dv', 'nogo'],
  // Анализ закрывается решением. В calc_plan ведёт отдельный запуск просчёта.
  decision: ['done', 'tech', 'nogo'],
  // ── Просчёт: назад можно всегда (дефект 17.11.2026, тендер 2172) ─────────
  // Раньше из `done` был единственный путь — `calc_plan`, а из `calc_smeta`
  // только `done`. РП, закрыв анализ, не мог вернуться и поправить объёмы:
  // кнопки «назад» упирались в 400 «Нельзя перейти с done на dv», а сессия
  // 2172 застряла в calc_smeta навсегда (самопереход тоже запрещался).
  // Теперь из любого этапа просчёта можно вернуться к объёмам, технологии
  // или решению — правки объёма/нормы должны быть возможны всегда.
  calc_plan: ['calc_smeta', 'done', 'dv', 'tech'],
  calc_smeta: ['done', 'calc_plan', 'dv', 'tech'],
  // Просчёт запускается из закрытого анализа отдельным действием
  // «Перейти к просчёту» — только если решение «подаём».
  done: ['calc_plan', 'calc_smeta', 'dv', 'tech', 'decision'],
  nogo: []
};

const STAGE_LABELS = {
  intake: 'Приём',
  read: 'Чтение ТЗ',
  clarify: 'Данные',
  dv: 'Объёмы',
  tech: 'Технология',
  decision: 'Решение',
  calc_plan: 'Люди и сроки',
  calc_smeta: 'Смета',
  done: 'Итог',
  nogo: 'Не подаём'
};

function isStage(s) {
  return STAGES.includes(String(s || ''));
}

/**
 * Переход между этапами. Анализ и просчёт — разные конвейеры:
 * внутри каждого идём вперёд по шагам или назад к пройденному,
 * а из анализа в просчёт попасть нельзя — просчёт запускается отдельно.
 */
function canTransition(from, to) {
  if (!isStage(from) || !isStage(to)) return false;
  if (from === to) return true;
  if (to === 'nogo') return isAnalysisStage(from) || from === 'done';

  // Явно разрешённые переходы проверяем ДО запретов: `done → calc_plan`
  // это отдельный запуск просчёта после закрытого анализа.
  const allowed = FORWARD[from] || [];
  if (allowed.includes(to)) return true;

  // Повторный разбор закрытой карточки: из done/nogo возвращаемся в анализ.
  // Без этого переиспользованная сессия на `done` роняет stage/analyze в 500
  // «Нельзя перейти с done на dv», и перепрогон после правок невозможен
  // (прод 10.11.2026, #2138). Возврат разрешён только в анализ, не в просчёт:
  // просчёт по-прежнему запускается отдельным действием.
  if ((from === 'done' || from === 'nogo') && isAnalysisStage(to)) return true;

  // Назад — только внутри своего конвейера.
  const iFrom = STAGES.indexOf(from);
  const iTo = STAGES.indexOf(to);
  if (from === 'done' || from === 'nogo') return false;
  if (isAnalysisStage(from) !== isAnalysisStage(to)) return false;
  return iTo >= 0 && iTo < iFrom;
}

function emptyState() {
  return { v: 1, gaps: [], positions: [], calc: { positions: [] }, decision: null, mtr_suggestions: [] };
}

/**
 * Нормализует `state.crew` — бригаду, собранную на этапе анализа.
 *
 * Форма:
 *   { source, locked_by_rp, roles: [{role_code, role, count, shifts_per_day,
 *     shifts_locked}], shifts_per_day, shift_hours, work_days, h_net,
 *     preview: {...}, updated_at }
 *
 * Возвращает `null`, если бригады нет: пустой объект — это НЕ бригада.
 * Без этого `{}` проходил проверку `typeof === 'object'`, и код считал,
 * что состав задан (ровно та же ловушка, что была с `tech_json = {}`).
 */
function normalizeCrewState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw;
  const rolesRaw = Array.isArray(src.roles) ? src.roles : [];
  const roles = [];
  for (const r of rolesRaw) {
    if (!r || typeof r !== 'object') continue;
    const code = String(r.role_code || r.code || '').toLowerCase().trim();
    const count = Math.round(Number(r.count) || 0);
    if (!code || !(count > 0)) continue;
    const shifts = Number(r.shifts_per_day) > 0 ? Number(r.shifts_per_day) : null;
    roles.push({
      role_code: code,
      role: String(r.role || '').trim() || code,
      count,
      shifts_per_day: shifts,
      shifts_locked: r.shifts_locked === true || code === 'itr' || code === 'safety'
        ? true : undefined
    });
  }
  if (!roles.length && !Array.isArray(src.visits)) return null;
  // ── Состав по заездам (19.11.2026) ──────────────────────────────────────
  // `visits` — правка РП по КАЖДОМУ заезду: [{
  //     id, label, roles: [...], locked_by_rp, work_days
  // }]. Если заезд есть здесь, его состав главнее авторасчёта: РП видит
  // объект, а формула знает только объём и окно.
  const visits = Array.isArray(src.visits)
    ? src.visits.map((v) => {
      if (!v || typeof v !== 'object') return null;
      const vRoles = [];
      (Array.isArray(v.roles) ? v.roles : []).forEach((r) => {
        if (!r || typeof r !== 'object') return null;
        const code = String(r.role_code || r.code || '').toLowerCase().trim();
        const cnt = Math.round(Number(r.count) || 0);
        if (!code || !(cnt > 0)) return;
        const sh = Number(r.shifts_per_day) > 0 ? Number(r.shifts_per_day) : null;
        vRoles.push({
          role_code: code,
          role: String(r.role || '').trim() || code,
          count: cnt,
          shifts_per_day: sh,
          shifts_locked: r.shifts_locked === true || code === 'itr' || code === 'safety'
            ? true : undefined
        });
      });
      if (!vRoles.length) return null;
      return {
        id: String(v.id || '').trim() || null,
        label: String(v.label || '').trim() || null,
        roles: vRoles,
        locked_by_rp: v.locked_by_rp === true,
        work_days: Number(v.work_days) > 0 ? Math.round(Number(v.work_days) * 100) / 100 : null
      };
    }).filter(Boolean)
    : [];
  return {
    source: src.source === 'rp' ? 'rp' : 'analysis',
    locked_by_rp: src.locked_by_rp === true,
    roles,
    // Пустой массив = «по заездам ничего не правили» (авторасчёт).
    visits,
    shifts_per_day: Number(src.shifts_per_day) > 0 ? Math.round(Number(src.shifts_per_day)) : 1,
    shift_hours: Number(src.shift_hours) > 0 ? Math.round(Number(src.shift_hours)) : 12,
    work_days: Number(src.work_days) > 0 ? Math.round(Number(src.work_days) * 100) / 100 : null,
    h_net: Number(src.h_net) > 0 ? Number(src.h_net) : null,
    preview: (src.preview && typeof src.preview === 'object') ? src.preview : null,
    updated_at: src.updated_at || null
  };
}

/** Календарных дней между датами включительно (null, если даты не годны). */
function calendarDaysOf(start, end) {
  const a = String(start || '').slice(0, 10);
  const b = String(end || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a) || !/^\d{4}-\d{2}-\d{2}$/.test(b)) return null;
  const t1 = Date.parse(a + 'T00:00:00Z');
  const t2 = Date.parse(b + 'T00:00:00Z');
  if (!Number.isFinite(t1) || !Number.isFinite(t2) || t2 < t1) return null;
  return Math.round((t2 - t1) / 86400000) + 1;
}

/** Приводит stage_state к известной схеме, не теряя лишние поля. */
function normalizeState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const out = Object.assign(emptyState(), s);
  out.v = Number(out.v) || 1;
  out.gaps = Array.isArray(out.gaps) ? out.gaps : [];
  out.positions = Array.isArray(out.positions) ? out.positions : [];
  out.calc = out.calc && typeof out.calc === 'object' ? out.calc : { positions: [] };
  out.calc.positions = Array.isArray(out.calc.positions) ? out.calc.positions : [];
  // МТР из анализа: без этого поля перечень терялся на записи состояния.
  out.mtr_suggestions = Array.isArray(out.mtr_suggestions) ? out.mtr_suggestions : [];
  if (out.calc && !Array.isArray(out.calc.mtr)) out.calc.mtr = [];
  // График заездов: без явного сохранения терялся при normalizeState, и
  // просчёт получал trip_count = 1 вместо реального числа выездов.
  if (!out.visit_plan || typeof out.visit_plan !== 'object') out.visit_plan = null;
  if (out.visit_plan && !Array.isArray(out.visit_plan.visits)) out.visit_plan.visits = [];
  // ── Бригада на этапе анализа (18.11.2026) ──────────────────────────────
  // Живёт отдельно от `calc.crew`: анализ и просчёт — разные контуры, и
  // молчаливое слияние полей дало бы «правка РП в анализе исчезла после
  // просчёта». Нормализуем форму, а не смысл: без этого `state.crew` терялся
  // на каждой записи состояния, как раньше терялся `visit_plan`.
  out.crew = normalizeCrewState(out.crew);
  if (!['continuous', 'visits', 'unknown'].includes(String(out.visit_mode))) {
    out.visit_mode = out.visit_plan ? out.visit_plan.mode || null : null;
  }
  out.trip_count = Number(out.trip_count) > 0
    ? Number(out.trip_count)
    : (out.visit_plan && Number(out.visit_plan.trip_count) > 0
      ? Number(out.visit_plan.trip_count) : null);
  return out;
}

// ── Preflight: чего не хватает (детерминированно, без LLM) ───────────────────

/** Ключи объёма, которые понимает калькулятор. */
const VOLUME_KEYS = [
  'surface_m2', 'tubes', 'length_m', 'circuit_m3', 'volume_m3',
  'qty', 'joints', 'apparatus', 'boilers', 'lifts', 'points', 'sections', 'plates_count'
];

/**
 * Проверяет вход и возвращает список пробелов.
 *
 * @param {object} ctx
 * @param {string} [ctx.tz_text] — текстовое ТЗ (из карточки или описания)
 * @param {Array}  [ctx.documents] — документы с полем text/ocr_text
 * @param {object} [ctx.inputs] — объёмы, если уже известны
 * @param {string} [ctx.start_date], [ctx.end_date] — окно работ
 * @param {object} [ctx.schema] — input_schema_json метода
 * @returns {{gaps: Array, blocking: number, ok: boolean}}
 */
function preflight(ctx) {
  const c = ctx || {};
  const gaps = [];
  const docs = Array.isArray(c.documents) ? c.documents : [];
  const docsWithText = docs.filter((d) => String(d && (d.text || d.ocr_text || d.content) || '').trim().length > 40);
  const tz = String(c.tz_text || '').trim();

  if (!tz && docs.length === 0) {
    gaps.push({
      id: 'tz', kind: 'file_or_text', blocking: true,
      label: 'Нет описания работ и документов',
      why: 'Без ТЗ Мимир не может определить ни объём, ни метод.',
      hint: 'Загрузите ТЗ/ведомость или опишите работы текстом.'
    });
  } else if (docs.length > 0 && docsWithText.length === 0) {
    gaps.push({
      id: 'docs_text', kind: 'file', blocking: false,
      label: 'Документы есть, но текст не распознан',
      why: 'Похоже на сканы или архивы без извлекаемого текста.',
      hint: 'Приложите текстовый PDF/DOCX или опишите объёмы вручную.'
    });
  }

  const inputs = c.inputs && typeof c.inputs === 'object' ? c.inputs : {};
  const hasVolume = VOLUME_KEYS.some((k) => Number(inputs[k]) > 0);
  if (!hasVolume && docsWithText.length === 0) {
    gaps.push({
      id: 'volume', kind: 'text', blocking: true,
      label: 'Нет объёмов работ',
      why: 'Без объёма не считается срок и численность бригады.',
      hint: 'Например: «2 котла по 2 м³, отложения кальций» или «480 трубок Ø25×3».'
    });
  }

  // ── Документы есть, но считать нечего ────────────────────────────────────
  // Бывает, что текст распознан (договор, формы, ТЗ без цифр), а позиций для
  // расчёта в нём нет: ни объёмов, ни трудоёмкости. Раньше такой анализ
  // запускался, модель возвращала пустую ДВ, и РП не понимал, чего не хватает.
  //
  // Блокируем не «молча», а с точным списком: что именно запросить у
  // заказчика. Анализ при этом остаётся открытым — РП дописывает цифры в
  // чат или поле, и работа продолжается.
  if (docsWithText.length > 0) {
    const allText = docsWithText
      .map((d) => String(d.text || d.ocr_text || d.content || ''))
      .join('\n');
    // Объём: число с единицей измерения (м3, м2, т, шт, п.м).
    const hasVolumeInText = /\d+(?:[.,]\d+)?\s*(?:м3|м³|м2|м²|куб|кв\.?\s*м|т\b|тонн|шт|п\.?м|пог\.?м|кг|л\b|литр)/i.test(allText);
    // Трудоёмкость: «1800 мин», «30 чел·ч» — заказчик сам посчитал норму.
    const hasLaborInText = /\d{2,}\s*(?:мин|час|ч\b|чел[·.\-]?\s*ч|человеко[-\s]?час|чел[·.\-]?\s*дн)/i.test(allText);

    if (!hasVolumeInText && !hasLaborInText && !hasVolume) {
      gaps.push({
        id: 'no_quantities',
        kind: 'file_or_text',
        blocking: true,
        label: 'В документах нет ни объёмов, ни трудоёмкости',
        why: 'Текст распознан, но посчитать нечего: ни м²/м³/т, ни человеко-часов. '
          + 'Без этого срок и бригада будут выдуманными.',
        hint: 'Запросите у заказчика объёмы (ведомость/дефектный акт) или трудоёмкость в часах. '
          + 'Можно вписать в чат — анализ продолжится с этими цифрами.'
      });
    }
  }
  if (Number(inputs.cycles) <= 0 && /cip|chem|промыв/i.test(String(c.method || c.method_code || ''))) {
    gaps.push({
      id: 'cycles', kind: 'text', blocking: false,
      label: 'Не указано число циклов промывки',
      why: 'Считаем по одному циклу — при двух-трёх срок вырастет.',
      hint: 'Если циклов больше одного, укажите сколько.'
    });
  }
  if (!c.start_date && !c.end_date) {
    gaps.push({
      id: 'schedule', kind: 'text', blocking: false,
      label: 'Нет сроков работ',
      why: 'Без окна дат нельзя проверить, влезает ли бригада.',
      hint: 'Можно продолжить без этого — сроки уйдут в риски.'
    });
  }
  if (!String(c.contact || '').trim()) {
    gaps.push({
      id: 'contact', kind: 'text', blocking: false,
      label: 'Нет контакта заказчика',
      why: 'Понадобится для уточнений по объёмам и доступам.',
      hint: 'Необязательно на этом этапе.'
    });
  }

  const blocking = gaps.filter((g) => g.blocking).length;
  return { gaps, blocking, ok: blocking === 0 };
}

/** Отметить пробел как закрытый ответом. */
function resolveGap(state, gapId, patch) {
  const s = normalizeState(state);
  const g = s.gaps.find((x) => x.id === gapId);
  if (!g) return s;
  Object.assign(g, patch || {}, { resolved: true });
  return s;
}

/** «Продолжить без этого» — не закрывает, а помечает waived и уводит в риски. */
function waiveGap(state, gapId) {
  const s = normalizeState(state);
  const g = s.gaps.find((x) => x.id === gapId);
  if (!g) return s;
  if (g.blocking) {
    const err = new Error(`Пробел «${g.label}» обязательный — без него расчёт невозможен`);
    err.statusCode = 400;
    throw err;
  }
  g.waived = true;
  g.resolved = true;
  return s;
}

// ── ДВ: позиции ─────────────────────────────────────────────────────────────

/**
 * Определяет категорию и метод по названию позиции и единице измерения.
 *
 * Зачем: модель нестабильна — в одном прогоне ставит категорию всем 11
 * позициям, в другом ни одной (проверено на проде 06.11). Позиция без
 * категории не получает норму и не попадает в смету, поэтому нужен
 * детерминированный запасной путь.
 *
 * Правила намеренно узкие: лучше оставить пусто (РП разберётся), чем
 * приписать неверную норму.
 */
function guessCategory(p) {
  const name = String((p && p.name) || '').toLowerCase();
  const tech = String((p && (p.tech_equip || p.technology)) || '').toLowerCase();
  const unit = String((p && p.unit) || '').toLowerCase();
  const t = name + ' ' + tech;
  const isM2 = /м²|м2|кв\.?\s*м/.test(unit);
  const isM3 = /м³|м3|куб/.test(unit);

  const has = (re) => re.test(t);

  // ── Позиция-ТЕГ без описания (дефект 07.12.2026, тендер 2230) ──────────
  // В ведомости заказчика строка часто названа только тегом аппарата:
  // «СО 2203», «EV 2301», «2/1/01», «НХ 2302». Слова «трубки» в названии
  // нет, поэтому все ветки выше не срабатывают, и 23 позиции уходили в
  // состояние с `category_code: null` — без нормы и без часов, при живом
  // справочнике для труб.
  //
  // Признак берём из ДАННЫХ, а не из названия: объём в погонных метрах
  // ПЛЮС число трубок. Погонный метр сам по себе может быть трубопроводом,
  // но вместе с `tubes` это ровно трубный пучок — другой смысл исключён.
  // Ø и длина трубки (если есть) только подтверждают.
  if (/^(?:п\.?\s*м|пог\.?\s*м|мп|м)$/.test(unit.replace(/\s+/g, ''))
      && Number(p && p.tubes) > 0) {
    // Метод: если название даёт признак (химия/ГМО) — возьмём его; иначе
    // гидроструйная (gdo) — рабочий метод для трубок по умолчанию, у него
    // в справочнике есть ставка «мин/трубку». Явно помечаем как подбор,
    // чтобы РП видел и мог поправить.
    return { category_code: 'tubes', method_code: 'gdo' };
  }

  // Сварка и ремонт — раньше металла: «заварка течи на баке» это сварка.
  if (has(/сварк|заварк|наплавк|сварочн|стык\s+труб|шов/)) {
    return { category_code: 'repair_weld', method_code: 'weld' };
  }
  // Теплоизоляция.
  if (has(/изоляц|изолиров|теплоизоляц|минват|скорлуп/)) {
    return { category_code: 'insulation', method_code: 'pipe' };
  }
  // Трубопроводы (по длине).
  if (has(/трубопровод|труба\s+ду|dn\s*\d|гидроиспытан|опрессов|пассивац\s+труб/) && !has(/трубн\w*\s+пуч|трубк/)) {
    return { category_code: 'pipelines', method_code: 'hydro' };
  }
  // Градирни и инженерные системы.
  if (has(/градирн|драйкулер|сухая\s+градирн|вентиляторн\s+градирн|чиллер/)) {
    return { category_code: 'towers_hvac', method_code: isM2 ? 'tower' : 'heating' };
  }
  // Промывка технологических КОЛОНН и башен: площадь орошения в м² —
  // это towers_hvac.tower. Тендер 2145 (НПЗ Панчево): 17 позиций
  // «Автоматизированная водяная промывка колонны DA-301, 93.09 м²»
  // остались без категории, потому что «колонна» ловилась только как
  // вентиляция. Сербское название (Pranje kolona) — латиницей.
  if (has(/колонн|колона|kolon|башн|скруббер|абсорбер/)
      && isM2
      && has(/промыв|очистк|зачистк|орошени|pranj|čišćenj|ciscenj|чистк/)) {
    return { category_code: 'towers_hvac', method_code: 'tower' };
  }
  // Вентиляция и канализация.
  if (has(/вентиляц|воздуховод|канализац|канал|приямок|колодец|жироуловител/)) {
    return { category_code: 'vent_sewer', method_code: 'sewer' };
  }
  // Котлы.
  if (has(/котёл|котел|котлоагрегат|квгм|дквр|пп-\d|птвм|утилизатор|экономайзер/)) {
    if (has(/хим|кислот|щелоч|реагент|промыв/)) return { category_code: 'boilers', method_code: 'chem' };
    if (has(/гидроиспыт|опрессов|гидравлич/)) return { category_code: 'boilers', method_code: 'hydro' };
    return { category_code: 'boilers', method_code: 'mech' };
  }
  // Пластинчатые теплообменники.
  if (has(/пластин|разборн\w*\s+теплообмен|паяльн\w*\s+теплообмен/)) {
    if (has(/хим|cip|безразборн|промыв/)) return { category_code: 'plates', method_code: 'chem_cip' };
    return { category_code: 'plates', method_code: 'hydro_dis' };
  }
  // Трубные пучки и конденсаторы.
  if (has(/трубн[а-яё]*\s+пуч|трубк|конденсатор|подогревател|маслоохладител|теплообменник/)) {
    // ГМО (шарошки) проверяем ДО «трубки»: иначе общая ветка съедает ГМО.
    if (has(/гмо|шарошк/)) return { category_code: 'tubes', method_code: 'gmo' };
    if (has(/хим|кислот|промыв/)) return { category_code: 'tubes', method_code: 'chem' };
    return { category_code: 'tubes', method_code: 'gdo' };
  }
  // ── ГМО без слова «трубки» (дефект 07.12.2026, тендер 2230) ────────────
  // В ведомости позиция названа коротко: «Чистка шарошками (ГМО) EV 2301».
  // Слова «трубный пучок» там нет, поэтому ветка выше не срабатывала, и
  // позиция оставалась без категории — а значит и без нормы, хотя в
  // справочнике для ГМО есть своя ставка (`tubes_per_shift_gmo`).
  // Шарошки — это всегда внутренняя очистка трубок, другой смысл
  // у них не бывает.
  if (has(/гмо|шарошк|gmo/)) {
    return { category_code: 'tubes', method_code: 'gmo' };
  }
  // АВО.
  if (has(/аво|аппарат\w*\s+воздушн\w*\s+охлажд|оребрен/)) {
    return { category_code: 'avo', method_code: isM2 ? 'outer' : 'tubes' };
  }
  // ЗИА (закалочно-испарительный аппарат) — кожухотрубный теплообменник
  // в производстве аммиака. Тендер 2148: «Гидроструйная чистка ЗИА BORZIG
  // (24 шт.), Schmidt'sche (8 шт.)» осталось без категории, хотя по
  // конструкции это трубный пучок. Аббревиатура в правилах отсутствовала.
  //
  // ВАЖНО про единицу: «24 апп.» — это число АППАРАТОВ, а не трубок.
  // Норма tubes.gdo считает трубки, поэтому такой объём надо пересчитать
  // через паспорт (площадь → трубки) или запросить у РП. Ставим tubes,
  // но needs_input сработает сам: без tubes в inputs норма попросит данные.
  if (has(/(^|[^а-яё])зиа([^а-яё]|$)|закалочно[-\s]?испарительн/)) {
    return { category_code: 'tubes', method_code: 'gdo' };
  }
  // Ёмкости, резервуары, бункеры, баки.
  // «Шахта» убрана (22.11.2026): открытая шахта/котлован — не аппарат.
  if (has(/резервуар|ёмкост|емкост|бак\b|бункер|бпмф|бпво|бо[вв]|рвс|цистерн|отстойник|мерник/)) {
    return { category_code: 'vessels', method_code: 'clean' };
  }
  // ── Откачка и перевозка — ДО ёмкостей (22.11.2026) ─────────────────────
  // Норма зачистки ёмкости (0,4 чел·ч/м³) не описывает ни откачку насосом
  // (0,13 по ГЭСН 46-08-101-01), ни перевозку. Раньше эти позиции получали
  // vessels.clean только из-за «шахты» в названии или единицы м³ — часы
  // завышались в 3,1 раза (#2168: 248 вместо 81, #2189: 1400 вместо 455).
  if (has(/откачк|выкачк|перекачк/)) {
    return { category_code: 'vessels', method_code: 'pump' };
  }
  // Перевозка на полигон и вывоз мусора — ТРАНСПОРТ, не работа с аппаратом.
  // Норма зачистки (0,4 чел·ч/м³) и ручного выноса (19,65) сюда неприменимы:
  // часы зависят от числа рейсов и плеча, а не от объёма аппарата.
  // Такая позиция честно остаётся без нормы и считается по логистике.
  if (has(/перевозк|вывоз|транспортировк|полигон|утилизац/)
      && !has(/шлам[^.]{0,20}(контейнер|ручн)|ручн[а-яё]*\s+вынос/)) {
    return null;
  }
  // Погрузка демонтированного/собранного — ручной вынос (pickup), не монтаж.
  if (has(/погрузк|выгрузк/) && has(/металлоконструкц|демонтирован|конструкц|шлам|эмульси|отход|мусор/)) {
    return { category_code: 'vessels', method_code: 'pickup' };
  }
  // ── Работы ВНЕ нашей специализации — без нормы (дефект 14.11.2026) ──────
  // На #2168 (АЭМ-Технологии) 12 из 17 позиций получили «норму» vessels.clean
  // и выглядели посчитанными: «Демонтаж ж/б конструкций 125.72 м³ → 576 чел·ч».
  // Это ложный результат: демонтаж железобетона — не чистка ёмкости, и норма
  // чистки к нему не применима. Хуже того, цена уходила в ТКП.
  //
  // Правило: если в названии есть СТРОИТЕЛЬНАЯ или ТРАНСПОРТНАЯ работа, для
  // которой в справочнике нет нормы, возвращаем null — позиция честно
  // помечается «нет нормы», а не считается по чужой.
  //
  // Список НЕ про «наши/не наши», а про физическую природу работы:
  // демонтаж, земляные работы, кладка, перевозка мусора — это не чистка.
  if (has(/демонтаж|разборк|снос\b|слом\b|разрушени|землян|выемк\w*\s+грунт|разработк\w*\s+грунт|котлован|обратн\w*\s+засыпк|кладк|бетонир|армирован|опалубк|штукатур|перевозк|вывоз|погрузк.*(мусор|отход|конструкц)|утилизац.*отход|полигон|откачк|выкачк|перекачк/)) {
    return null;
  }
  // «Очистка шахты / котлована / территории от мусора» — это уборка
  // стройплощадки, а не чистка аппарата. Без этой проверки она получала
  // vessels.clean и 576 чел·ч «по норме» (тендер 2168).
  if (has(/очистк|уборк|зачистк/) && has(/мусор|отход|территори|площадк|шахт|котлован|грунт/)) {
    return null;
  }
  // Химконтуры и CIP.
  if (has(/химконтур|cip|циркуляц\w*\s+контур|промывк\w*\s+контур/)) {
    return { category_code: 'chem_circuits', method_code: 'cip' };
  }
  // ── Ёмкости: только по ЯВНОМУ признаку аппарата ────────────────────────
  // Раньше здесь стояло `if (isM3) return vessels/clean` — любая позиция в
  // кубометрах становилась «чисткой ёмкости». На #2168 это дало 12 ложных
  // норм: демонтаж бетона, откачка эмульсии, перевозка мусора считались по
  // норме чистки резервуара с одинаковым результатом 576 чел·ч.
  //
  // Теперь м³ само по себе ничего не значит: нужен либо признак ёмкости
  // (резервуар/бак/бункер — обработаны выше), либо действие чистки вместе
  // с предметом-аппаратом. «Откачка эмульсии из шахты» — не чистка аппарата.
  if (isM3
      && has(/чистк|промыв|зачистк|мойк|очистк|отложени|шлам|накип|осадок|песок|ил\b/)
      && has(/резервуар|ёмкост|емкост|бак|бункер|аппарат|бпмф|бпво|рвс|цистерн|отстойник|мерник|контур|конденсатор|подогревател|теплообменник|котёл|котел/)) {
    return { category_code: 'vessels', method_code: 'clean' };
  }
  return null;
}

/**
 * Подобрать МЕТОД внутри уже известной категории.
 *
 * ── Какой дефект это закрывает (04.12.2026) ─────────────────────────────
 * `guessCategory` вызывался ТОЛЬКО когда категории не было:
 *
 *     if (!cat) { const guess = guessCategory(p); … }
 *
 * Поэтому 22 позиции с `category_code = 'tubes'`, но без `method_code`
 * оставались без метода навсегда: категория есть — значит подбор не
 * запускается, а норма в справочнике живёт на ПАРЕ «категория+метод».
 * Позиция попадала в смету без нормы и без часов, и РП видел «нет нормы»
 * при полностью заполненной категории.
 *
 * Второй дефект: метод нельзя брать «первый из списка». У `tubes` это
 * `gdo` (гидроструйная), и «химическая промывка трубок» получила бы
 * гидроструйную норму — цифра правдоподобная, работа не та.
 *
 * Возвращает `null`, если признаков не хватило. Это честный ответ: пусто
 * лучше, чем неверная норма. Такие позиции попадают в список «нужен выбор
 * РП», а не в смету с выдуманными часами.
 *
 * @param {object} p — позиция ДВ
 * @param {string} cat — категория, уже известная (не пустая)
 * @returns {{method_code:string}|null}
 */
function guessMethodForCategory(p, cat) {
  const category = String(cat || '').trim();
  if (!category) return null;
  const name = String((p && p.name) || '').toLowerCase();
  const tech = String((p && (p.tech_equip || p.technology)) || '').toLowerCase();
  const t = name + ' ' + tech;
  const has = (re) => re.test(t);

  if (category === 'tubes') {
    // ── Порядок важен: от специфичного к общему ──────────────────────────
    // ГМО (шарошки) — до «трубок»: иначе общая ветка съедает ГМО.
    if (has(/гмо|шарошк|gmo/)) return { method_code: 'gmo' };
    // Химия и промывка реагентами — раньше «струйной».
    if (has(/хим|кислот|щелоч|реагент|промыв|мойк|отмыв|раствор|ингибитор|cip/)) {
      return { method_code: 'chem' };
    }
    // Явная гидроструйная (ГД) либо «чистка/очистка» без уточнений:
    // для трубного пучка это и есть рабочий метод по умолчанию.
    if (has(/гидроструй|гд\b|водоструй|высок\w*\s+давлен|чистк|очистк|зачистк|удалени\w*\s+отложени/)) {
      return { method_code: 'gdo' };
    }
    // Признака нет — метода не даём. «Трубки» в названии это ещё не метод.
    return null;
  }

  // Остальные категории здесь НЕ трогаем.
  //
  // ── Регрессия, которую поймал верификатор (F-4, 04.12.2026) ─────────────
  // Сначала здесь стояло `guessCategory(p)` и возврат её метода при
  // совпадении категории. Для `repair_weld` правило одно, поэтому любая
  // позиция без метода объявлялась `weld` — включая «Сварка шва», которую
  // тест `mimir-stages.test.js` прямо запрещает превращать в метод:
  // такая позиция ТЕРЯЛА `needs_classification:true` и уходила в смету с
  // нормой, которую никто не выбирал.
  //
  // Правило простое: угадывать метод можно только там, где порядок веток
  // `guessCategory` однозначен — для трубных пучков он выше. Для остальных
  // категорий метод остаётся выбором РП; позиция честно попадает в список
  // «нужен выбор РП», а не в смету.
  return null;
}

function isFinitePositive(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0;
}

/**
 * Длина трубки в МЕТРАХ из значения позиции.
 *
 * В ведомостях заказчика одна и та же величина приходит в разных единицах:
 *   • «Длина трубки, мм» = 6090            → 6,09 м;
 *   • «Суммарная длина трубок, м» = 5475   → 5475 м (это уже сумма).
 * Норма tubes.gdo ждёт метры: с 6090 вместо 6,09 она отвечала
 * «Укажите длину трубки, м», и 452 позиции из 658 оставались без срока (#2138).
 *
 * Порог 100 — не догадка о тендере, а физика: трубка длиной 100 м и больше
 * в теплообменнике не встречается, значит число записано в миллиметрах.
 * Правило общее для всех ведомостей и не зависит от заказчика.
 *
 * @param {object} p — позиция ДВ
 * @returns {number|null} длина в метрах
 */
function normalizeLengthM(p) {
  const raw = Number(p && p.length_m);
  if (!(Number.isFinite(raw) && raw > 0)) return null;
  const metres = raw > 100 ? raw / 1000 : raw;
  return Math.round(metres * 1000) / 1000;
}

/** Мягкая дата из ответа модели: ISO / ДД.ММ.ГГГГ / ГГГГ-ММ → YYYY-MM-DD или null. */
function normalizeLooseDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3] || '01'}`;
  const ru = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/);
  if (ru) {
    return `${ru[3]}-${ru[2].padStart(2, '0')}-${ru[1].padStart(2, '0')}`;
  }
  return null;
}

/**
 * Пометка «гарант / не гарант» на строке ДВ (10.12.2026).
 * На цену не влияет — только boolean|null для UI карточки.
 */
function normalizeWarrantyFlag(v) {
  if (v === true || v === false) return v;
  if (v == null || v === '') return null;
  const s = String(v).trim().toLowerCase();
  if (['true', '1', 'да', 'гарант', 'warranty', 'yes', 'y'].includes(s)) return true;
  if (['false', '0', 'нет', 'не гарант', 'негарант', 'no', 'n'].includes(s)) return false;
  return null;
}

/**
 * Проставить period_start/period_end на позициях из visit_plan.
 * Карточка анализа (assertDvRowsComplete) смотрит даты СТРОК, а не только
 * график заездов. Ручные даты на строке не затираем.
 */
function propagateVisitDatesToPositions(state) {
  const s = state && typeof state === 'object' ? state : null;
  if (!s || !Array.isArray(s.positions) || !s.positions.length) return s;
  const visits = (s.visit_plan && Array.isArray(s.visit_plan.visits))
    ? s.visit_plan.visits.filter((v) => v && (v.period_start || v.period_end))
    : [];
  if (!visits.length) return s;
  const byId = new Map();
  const byPos = new Map();
  for (const v of visits) {
    if (v.id != null) byId.set(String(v.id), v);
    if (Array.isArray(v.position_ids)) {
      for (const pid of v.position_ids) {
        if (pid != null) byPos.set(String(pid), v);
      }
    }
  }
  const sole = visits.length === 1 ? visits[0] : null;
  for (const p of s.positions) {
    if (!p) continue;
    const hasStart = String(p.period_start || '').slice(0, 10);
    const hasEnd = String(p.period_end || '').slice(0, 10);
    if (hasStart && hasEnd) continue;
    const v = byPos.get(String(p.id))
      || (p.visit_id != null ? byId.get(String(p.visit_id)) : null)
      || sole;
    if (!v) continue;
    if (!hasStart && v.period_start) p.period_start = v.period_start;
    if (!hasEnd && v.period_end) p.period_end = v.period_end;
    if (!p.visit_id && v.id != null) p.visit_id = String(v.id);
  }
  return s;
}

/**
 * Сколько заездов следует из периодов позиций ДВ.
 * Одинаковая мойка в сентябре и декабре → два заезда, а не один.
 */
function deriveVisitCount(positions) {
  const list = Array.isArray(positions) ? positions : [];
  const keys = new Set();
  for (const p of list) {
    if (!p) continue;
    const k = String(
      p.visit_id || p.period || p.period_start || p.when || p.timing || ''
    ).toLowerCase().replace(/\s+/g, ' ').trim();
    if (k) keys.add(k);
  }
  return keys.size > 0 ? keys.size : 1;
}

/**
 * Трудосутки и человеко-часы ПО ЗАЕЗДАМ (P2, 12.11.2026).
 *
 * Зачем: РП видит в карточке «срок 407 суток» и читает это как «кампания
 * идёт 407 дней подряд». На деле это трудосутки всего объёма при текущем
 * числе бригад — знаменатель ФОТ и проживания в смете.
 *
 * Ничего в смету не пишем. Считаем только разрез:
 *   • доля заезда = его человеко-часы / общий MH;
 *   • work_days заезда = work_days × доля (Σ == итог, расход только округление);
 *   • проверка «влезает ли заезд в своё окно» — по ЕГО окну, а не по общему
 *     сроку минус все дороги.
 *
 * @param {object} p
 * @param {Array} p.visits — заезды с position_ids/period_start/period_end
 * @param {Array} p.positions — позиции плана (для доли по MH)
 * @param {number} p.totalWorkDays — итоговые трудосутки всего объёма
 * @param {number} p.mobDays
 * @param {number} p.roadDays
 * @returns {{perVisit:Array, perTrip:number|null, total:number|null,
 *            windowCheck:Array}}
 */
function distributeWorkDaysByVisits(p) {
  const o = p || {};
  const visits = Array.isArray(o.visits) ? o.visits : [];
  const positions = Array.isArray(o.positions) ? o.positions : [];
  const totalWorkDays = Number(o.totalWorkDays);
  const empty = { perVisit: [], perTrip: null, total: null, windowCheck: [] };
  if (!visits.length) return empty;
  if (!(totalWorkDays > 0)) {
    // Срок неизвестен — разрез не выдумываем, но заезды отдаём.
    return {
      perVisit: visits.map((v) => ({ id: v.id, label: v.label, work_days: null, person_hours: null })),
      perTrip: null,
      total: null,
      windowCheck: []
    };
  }

  const mhOf = (x) => {
    const direct = Number(x && x.mh);
    if (direct > 0) return direct;
    const hours = Number(x && x.labor_hours);
    if (hours > 0) return hours;
    const people = Number(x && x.people) || 0;
    const days = Number(x && x.days) || 0;
    const shift = Number(x && x.shift_hours) || 12;
    return people > 0 && days > 0 ? people * days * shift : 0;
  };
  const mhById = new Map();
  let mhAll = 0;
  for (const pos of positions) {
    const m = mhOf(pos);
    if (m > 0) {
      mhAll += m;
      if (pos.id != null) mhById.set(String(pos.id), m);
    }
  }

  const shares = visits.map((v) => {
    const ids = Array.isArray(v.position_ids) ? v.position_ids.map(String) : [];
    let mh = 0;
    for (const id of ids) mh += mhById.get(id) || 0;
    return { visit: v, idList: ids, mh };
  });

  const mhAssigned = shares.reduce((s, x) => s + x.mh, 0);
  // Знаменатель долей — РАЗМЕЧЕННЫЕ человеко-часы, а не весь MH.
  // Иначе неразмеченные позиции уходили бы остатком одному заезду: на 2138
  // размечено 146 позиций из 675, и первый заезд получал 24 % при 407 сутках
  // итога — цифры в карточке противоречили друг другу.
  // Если разметки нет вовсе — делим поровну.
  const even = mhAssigned <= 0;
  const evenShare = 1 / shares.length;

  // Округление: трудосутки в 0,1 — как work_days в плане. Остаток отдаём
  // самому КРУПНОМУ заезду (а не последнему по порядку): так доля не
  // искажается тем, в каком порядке модель перечислила выезды.
  const rawDays = shares.map((s) => {
    const share = even ? evenShare : s.mh / mhAssigned;
    return { share, days: totalWorkDays * share };
  });
  const rounded = rawDays.map((x) => Math.round(x.days * 10) / 10);
  const sumRounded = rounded.reduce((a, b) => a + b, 0);
  const diff = Math.round((totalWorkDays - sumRounded) * 10) / 10;
  if (diff !== 0 && rounded.length) {
    let biggest = 0;
    for (let i = 1; i < rounded.length; i += 1) {
      if (rounded[i] > rounded[biggest]) biggest = i;
    }
    rounded[biggest] = Math.round((rounded[biggest] + diff) * 10) / 10;
  }

  const perVisit = shares.map((s, i) => {
    // ── Люди на заезд ──────────────────────────────────────────────────────
    // Раньше смета считала `crew × trips`: на каждый выезд «ехали» все 30
    // человек, даже если в заезде 5 позиций. Логистика завышалась кратно.
    //
    // Считаем ДОЛЮ от общей численности по объёму заезда, а не «людей с нуля».
    // Почему так: трудосутки плана (`work_days`) УЖЕ посчитаны при текущем C,
    // то есть включают всех людей. Если считать «сколько надо людей на этот
    // MH за это окно», получается абсурд — на 5000 чел·ч за 10 дней выходит
    // 78 человек, хотя всего на объекте 30.
    //
    // Правильная логика: заезд с 5 % объёма требует ~5 % людей (кратно
    // бригаде), но не меньше одной бригады. Тогда маленький заезд везёт
    // 5 человек, а не 30, и дорога/проживание не раздуваются.
    const crewSize = Number(o.crewSize) > 0 ? Number(o.crewSize) : 5;
    const maxPeople = Number(o.maxPeople) > 0 ? Number(o.maxPeople) : null;
    const share = even ? evenShare : (mhAssigned > 0 ? (s.mh / mhAssigned) : evenShare);

    let people = null;
    if (maxPeople) {
      // Доля людей по доле объёма, кратно бригаде, не меньше одной бригады.
      const raw = share * maxPeople;
      people = Math.max(crewSize, Math.ceil(raw / crewSize) * crewSize);
      people = Math.min(people, maxPeople);
    }

    return {
      id: s.visit.id,
      label: s.visit.label,
      period_start: s.visit.period_start || null,
      period_end: s.visit.period_end || null,
      positions: s.idList.length || null,
      work_days: rounded[i],
      person_hours: s.mh > 0 ? Math.round(s.mh) : null,
      // Люди, которые реально едут в этот заезд (для дороги и проживания).
      people,
      share_pct: Math.round(rawDays[i].share * 1000) / 10
    };
  });

  // Проверка окна ПО КАЖДОМУ заезду: сутки работ + мобилизация + дорога
  // туда-обратно должны влезть в окно именно этого периода. Раньше сравнивали
  // общий срок со сроком заказчика — и один «длинный» заезд прятался за
  // другими.
  const mob = Math.max(0, Number(o.mobDays) || 0);
  const road = Math.max(0, Number(o.roadDays) || 0);
  const windowCheck = perVisit.map((v) => {
    const need = (Number(v.work_days) || 0) + mob + 2 * road;
    const win = calendarDaysBetween(v.period_start, v.period_end);
    if (!(win > 0)) {
      return {
        id: v.id, label: v.label, required: Math.round(need * 10) / 10,
        available: null, ok: null, checked: false,
        message: 'окно заезда не задано — проверить нечем'
      };
    }
    const ok = need <= win;
    return {
      id: v.id, label: v.label,
      required: Math.round(need * 10) / 10,
      available: win,
      ok,
      checked: true,
      message: ok
        ? `заезд ${Math.round(need * 10) / 10} сут влезает в ${win} кал. дней`
        : `заезд НЕ влезает: нужно ${Math.round(need * 10) / 10} сут при окне ${win} кал. дней`
    };
  });

  return {
    perVisit,
    perTrip: Math.round((totalWorkDays / shares.length) * 100) / 100,
    total: Math.round(perVisit.reduce((s, v) => s + (Number(v.work_days) || 0), 0) * 10) / 10,
    windowCheck
  };
}

/** Календарных дней между датами (включительно), null если дат нет. */
function calendarDaysBetween(startIso, endIso) {
  const s = String(startIso || '').slice(0, 10);
  const e = String(endIso || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e)) return null;
  const a = Date.parse(s + 'T00:00:00Z');
  const b = Date.parse(e + 'T00:00:00Z');
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return Math.round((b - a) / 86400000) + 1;
}

/**
 * Откуда взят объём позиции — доказательство для РП.
 *
 * Требование 07.11.2026: пользователь должен видеть, откуда цифра —
 * из ВОР, из ТЗ, из паспорта оборудования или введена руками.
 */
const VOLUME_SOURCES = {
  vor: 'Ведомость объёмов заказчика',
  tz: 'Техническое задание',
  passport: 'Паспорт оборудования',
  'passport-web': 'Паспорт из открытых источников',
  history: 'История по заказчику',
  geometry: 'Досчёт по геометрии аппарата',
  rp: 'Введено РП',
  // Карточка анализа пишет `manual`, когда позицию добавил РП руками.
  // Без этого значения бейдж источника выводился сырым словом «manual».
  manual: 'Введено РП',
  none: 'Источник не определён'
};

function normalizeVolumeSource(p) {
  const o = p || {};
  const explicit = String(o.volume_source || o.source || '').trim().toLowerCase();
  if (VOLUME_SOURCES[explicit]) return explicit;

  // Паспортное обогащение ставит passport — оно важнее догадок модели.
  if (o.passport && o.passport.brand) {
    return o.passport.source === 'web' ? 'passport-web' : 'passport';
  }

  // Модель указала документ — определяем по его имени.
  const doc = String((o.source_ref && (o.source_ref.document || o.source_ref)) || '');
  if (doc) {
    const d = doc.toLowerCase();
    if (/ведомост|дефектн|вор\b|объ[её]м/.test(d)) return 'vor';
    if (/техническ|тех.?зада|тз\b|задан/.test(d)) return 'tz';
    if (/истори|прошл|архив/.test(d)) return 'history';
  }

  // Есть фрагмент цитаты — значит взято из документа, но из какого не ясно.
  if (o.source_ref && o.source_ref.fragment) return 'tz';

  // Объём введён РП (позиция помечена как правленая).
  if (o.tech_status === 'rp') return 'rp';

  return 'none';
}

/**
 * Человеческое доказательство: что именно подтверждает объём.
 * Это то, что РП читает в карточке, а не сырой JSON.
 */
function buildVolumeProof(p) {
  const o = p || {};
  const src = normalizeVolumeSource(o);
  const parts = [];

  if (src === 'passport' || src === 'passport-web') {
    const brand = (o.passport && o.passport.brand) || (o.conversion_params && o.conversion_params.brand);
    const note = (o.passport && o.passport.note) || '';
    if (brand) parts.push(`марка ${brand}`);
    if (note) parts.push(note);
    if (o.passport && o.passport.source === 'web') parts.push('источник: открытые данные');
  }

  if (o.source_ref) {
    const doc = o.source_ref.document;
    const frag = o.source_ref.fragment;
    if (doc) parts.push(`документ: ${String(doc).slice(0, 80)}`);
    if (frag) parts.push(`цитата: «${String(frag).slice(0, 160)}»`);
  }

  // Параметры пересчёта — тоже доказательство: по ним считался объём.
  // Модель присылает их как в корне позиции, так и в conversion_params,
  // поэтому смотрим оба места (иначе доказательство теряло толщину).
  const cp = Object.assign({}, o, o.conversion_params || {});
  const conv = [];
  if (cp.thickness_mm) conv.push(`толщина ${cp.thickness_mm} мм`);
  if (cp.density_t_m3) conv.push(`плотность ${cp.density_t_m3} т/м³`);
  if (cp.dn_mm) conv.push(`Ø${cp.dn_mm} мм`);
  if (cp.length_m) conv.push(`длина ${cp.length_m} м`);
  if (cp.area_per_plate_m2) conv.push(`площадь пластины ${cp.area_per_plate_m2} м²`);
  if (conv.length) parts.push('пересчёт: ' + conv.join(', '));

  if (o.measured_unit && o.measured_value) {
    parts.push(`в документах: ${o.measured_value} ${o.measured_unit}`);
  }

  if (o.problem) parts.push(String(o.problem).slice(0, 200));

  return parts.length ? parts.join(' · ') : null;
}

/** confidence: слово или число → слово. */
function normalizeConfidence(v) {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  if (['high', 'medium', 'low'].includes(s)) return s;
  if (['высокая', 'высокий'].includes(s)) return 'high';
  if (['средняя', 'средний'].includes(s)) return 'medium';
  if (['низкая', 'низкий'].includes(s)) return 'low';
  const n = Number(v);
  if (Number.isFinite(n)) {
    if (n >= 0.75) return 'high';
    if (n >= 0.45) return 'medium';
    return 'low';
  }
  return null;
}

/**
 * Нижняя оценка числа позиций по документам.
 *
 * Нужна как признак «модель явно недобрала»: в ведомости на 673 строки
 * ответ из 5 укрупнённых позиций — это провал разбора, а не полный ответ.
 * Считаем строки таблиц, похожие на позиции работ: начинаются с номера
 * или содержат единицу измерения с числом.
 */
function estimateExpectedPositions(documents) {
  const list = Array.isArray(documents) ? documents : [];
  const texts = [];

  for (const d of list) {
    const name = String((d && (d.original_name || d.name)) || '');
    // Только документы, где реально бывают перечни работ.
    //
    // ВАЖНО: \b в JavaScript определён только для ASCII-\w, поэтому «вор\b»
    // и «тз\b» НЕ срабатывают в кириллических именах — «ВОР.xlsx», «ВОР №1»,
    // «ТЗ.pdf» не считались источниками перечня, и порог полноты отключался
    // ровно на самых частых именах файлов. Границы задаём явно.
    if (!/(^|[^а-яё])(вор|тз)([^а-яё]|$)|ведомост|дефектн|объ[её]м|перечень|спецификац|техническ/i.test(name)) continue;

    const text = String((d && (d.text || d.ocr_text)) || '');
    if (text.length < 200) continue;
    texts.push(text);
  }

  return countTableRowsInText(texts);
}

/**
 * Считает строки таблиц в готовом тексте — БЕЗ фильтра по имени файла.
 *
 * Нужна, когда роль документа уже определена вызывающим кодом (например по
 * `doc-role.js`), и повторная проверка имени только вредит: ВОР, названный
 * «Приложение 1.xlsx» (частая практика у Апатита и в тендере 2133), отсекался
 * бы второй раз и порог полноты молча отключался.
 *
 * @param {string[]} texts — фрагменты текста (по одному на документ)
 * @returns {number} ожидаемое число позиций или 0
 */
function countTableRowsInText(texts) {
  const list = Array.isArray(texts) ? texts : [];
  return countTableRowsDetailed(list).estimate;
}

/**
 * Считает строки таблиц и возвращает обе величины: реальное число строк и
 * нижнюю оценку числа позиций.
 *
 * Две величины нужны потому, что они служат разным целям:
 *   • estimate (строки / 2) — порог добора: он должен быть ЗАНИЖЕН, чтобы
 *     цикл не останавливался слишком рано;
 *   • rows (реальное число строк) — признак неполноты: сравнивать с оценкой
 *     нельзя, иначе получится то же самое число, что в пороге добора, и флаг
 *     будет зеркалом условия выхода, а не независимой метрикой.
 *
 * @param {string[]} texts
 * @returns {{rows: number, estimate: number}}
 */
function countTableRowsDetailed(texts) {
  const list = Array.isArray(texts) ? texts : [];
  const all = [];
  for (const raw of list) {
    const text = String(raw || '');
    if (text.length < 200) continue;
    all.push(text);
  }
  if (!all.length) return { rows: 0, estimate: 0 };

  // ── Основной способ: нумерация позиций ───────────────────────────────────
  // Любая ведомость нумерует позиции 1, 2, 3, … N. Это единственное свойство,
  // которое не зависит ни от единицы измерения, ни от формата файла, ни от
  // разделителя колонок:
  //   «| 1 | Очистка | м3 | 340 |»   (xlsx через ExcelJS)
  //   «1\nОчистка\nм3\n340»          (docx через mammoth — ячейка = строка)
  //   «1,Очистка,м3,340»             (csv через SheetJS)
  //   «1. Очистка — 340 м»           (текстовый ТЗ)
  //
  // Двенадцать проходов верификатора ушли на то, чтобы перечислить форматы
  // (м, компл, Гкал, т, шапка таблицы, маркеры списка). Перечисление
  // бесконечно: новый заказчик — новый формат. Нумерация не бесконечна.
  //
  // Дополнительно это решает дубли: один перечень, пришедший двумя
  // документами, даёт последовательность 1..N дважды, но САМАЯ ДЛИННАЯ
  // последовательность остаётся N — удвоения нет.
  const numbered = longestNumberedRun(all);
  if (numbered >= 8) return { rows: numbered, estimate: numbered };

  // ── Резервный способ: строки с объёмом и единицей ───────────────────────
  // Если нумерации нет (редкие ведомости без колонки №), считаем строки,
  // где рядом стоят число и единица измерения.
  return { rows: countRowsByUnits(all), estimate: countRowsByUnits(all) };
}

/**
 * Длина самой длинной последовательности 1, 2, 3, … в начале строк.
 *
 * Номера позиций идут подряд, поэтому длиннейшая возрастающая цепочка
 * с шагом 1 и есть число позиций. Строки любого вида подходят: берём первое
 * числовое значение в строке, если оно стоит в начале (после пробелов,
 * разделителей или маркера списка).
 *
 * @param {string[]} texts
 * @returns {number}
 */
function longestNumberedRun(texts) {
  const nums = [];
  for (const text of texts) {
    const rawLines = String(text).split(/\r?\n/);
    for (let i = 0; i < rawLines.length; i += 1) {
      const line = rawLines[i].trim();
      if (!line) continue;
      // Первое число в начале строки: «1 | …», «1. …», «1) …», «| 1 | …», «1,…».
      const m = /^[\s|•·\-—–*()\[\]]*(\d{1,4})(?![\d])/.exec(line);
      if (!m) continue;
      const n = Number(m[1]);
      if (!(n >= 1 && n <= 9999)) continue;

      // В формате «ячейка = строка» (docx через mammoth) объём тоже стоит
      // отдельной строкой и выглядит как номер. Отличаем по контексту:
      // номер позиции идёт ПЕРЕД текстом описания, а объём — перед следующим
      // номером. Значит, номер позиции — тот, за которым идёт строка с буквами.
      const rest = line.slice(m[0].length).trim();
      if (rest && /[а-яёa-z]/i.test(rest)) {
        // «1 Очистка» / «1,Очистка» — номер и текст в одной строке.
        // НО: пункт требований ТЗ выглядит так же («1. Требование к работам»).
        // Отличаем по объёму: у позиции ведомости в строке есть число
        // количества или единица измерения. Без этого ТЗ на 300 пунктов
        // давало 300 «позиций» и раздувало ожидание.
        if (hasQuantityOrUnit(rest) || hasQuantityOrUnit(line)) nums.push(n);
        continue;
      }
      const nextText = nextNonEmptyLine(rawLines, i + 1);
      if (nextText && /[а-яёa-z]/i.test(nextText)) nums.push(n);
      // Иначе это объём, единица или служебная строка — не номер позиции.
    }
  }
  if (nums.length < 8) return 0;

  // Ищем самую длинную цепочку n, n+1, n+2, … Идём по возрастанию и считаем
  // серии; повторы одного номера (дубль перечня) продолжают текущую серию,
  // а не начинают новую — поэтому удвоения не происходит.
  const sorted = nums.slice().sort((a, b) => a - b);
  let best = 0;
  let prev = sorted[0];
  let count = 1;
  for (let i = 1; i < sorted.length; i += 1) {
    const v = sorted[i];
    if (v === prev) continue;              // повтор — не растим, не сбрасываем
    if (v === prev + 1) { prev = v; count += 1; continue; }
    // Разрыв: фиксируем серию и начинаем новую.
    if (count > best) best = count;
    prev = v;
    count = 1;
  }
  if (count > best) best = count;
  return best >= 8 ? best : 0;
}

/** Следующая непустая строка после указанной. */
function nextNonEmptyLine(lines, from) {
  for (let i = from; i < lines.length; i += 1) {
    const s = String(lines[i] || '').trim();
    if (s) return s;
  }
  return '';
}

/**
 * Есть ли в строке количество или единица измерения.
 *
 * Нужно, чтобы отличить позицию ведомости от пункта требований ТЗ: и то и
 * другое начинается с номера, но у позиции рядом стоит объём.
 */
function hasQuantityOrUnit(s) {
  const t = String(s || '');
  // Число с единицей: «340 м3», «12,5 т», «250 п.м».
  if (/\d+(?:[.,]\d+)?\s*(?:м2|м3|м²|м³|куб|кв\.?\s*м|пог|п\.?\s*м|м\.?\s*п|шт|кг|т(?![а-яё])|тонн|компл|Гкал|литр|л(?![а-яё])|км|м(?![а-яё]))/i.test(t)) return true;
  // Колонки с единицей и числом отдельно.
  const cells = t.split(/[|,;\t]/).map((x) => x.trim()).filter(Boolean);
  const hasUnit = cells.some((x) => /^(м2|м3|м²|м³|куб|кв\.?\s*м|пог\.?\s*м|п\.?\s*м|м\.?\s*п|шт\.?|кг|т|тн|тонн|компл|Гкал|литр|л|км|м|труб|трубки)$/i.test(x));
  const hasNum = cells.some((x) => /^\d{1,6}(?:[.,]\d+)?$/.test(x));
  return hasUnit && hasNum;
}

/**
 * Резервный счёт: строки, где есть и число, и единица измерения.
 * Используется, только если нумерации в документе нет.
 */
function countRowsByUnits(texts) {
  let lines = 0;
  for (const raw of texts) {
    const text = String(raw || '');
    let headerUnit = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.length > 2000) continue;

      if (!headerUnit
        && /(объ[её]м|количеств|кол-?во)/i.test(line)
        && /(м2|м3|м²|м³|куб|кв\.?\s*м|тонн|т(?![а-яё])|шт|кг|пог|компл|Гкал|литр|л(?![а-яё]))/i.test(line)) {
        headerUnit = true;
      }

      const cleaned = line.replace(/^[\s|•·\-—–*()0-9.)\]]+/, '');
      if (/^(в\s*т\.?\s*ч\.?|в\s*том\s+числе|итог|всего|прим|примечан)/i.test(cleaned)) continue;

      const hasUnitNear = /\d+(?:[.,]\d+)?\s*(?:м2|м3|м²|м³|куб\.?\s*м|кв\.?\s*м|пог\.?\s*м|п\.?\s*м|м\.?\s*п\.?|шт\.?|кг|т(?![а-яё])|тонн|компл|Гкал|литр|л(?![а-яё])|км|м(?![а-яё]))/i.test(line);
      const cells = line.split(/[|,;\t]/).map((s) => s.trim()).filter(Boolean);
      const cellsUnit = cells.some((s) => /^(м2|м3|м²|м³|куб\.?\s*м|кв\.?\s*м|пог\.?\s*м|м\.?\s*п\.?|шт\.?|кг|т|тн|тонн|труб|трубки|компл|Гкал|литр|л|км|м)$/i.test(s))
        && cells.some((s) => /^\d{1,6}(?:[.,]\d+)?$/.test(s));
      const hasNumber = cells.some((s) => /^\d{1,6}(?:[.,]\d+)?$/.test(s));

      if (hasUnitNear || cellsUnit || (headerUnit && hasNumber)) lines += 1;
    }
  }
  return lines >= 8 ? lines : 0;
}

/**
 * Нормализует позиции ДВ из ответа модели.
 * Правила:
 *   • объём > 0 и единица — обязательны, иначе позиция уходит в needs_input;
 *   • category/method не выдумываются: если метода нет в каталоге — needs_classification;
 *   • позиции без категории не выбрасываются молча, РП должен их увидеть.
 *
 * @param {object} ai — ответ модели ({ positions, objects, decision_recommend })
 * @param {object} catalog — { categories: [{ code, methods_json }] }
 */
/**
 * Отпечаток позиции для дедупликации.
 *
 * Дефект 07.11 (тендер 2138): модель отдаёт одну и ту же позицию повторами —
 * «теплообменник 2104L» встречался 39 раз, всего 224 дубля из 364 позиций.
 * Ключ включает название, объём и единицу: разные аппараты с одинаковым
 * объёмом различаются названием, а настоящий повтор совпадает целиком.
 */
/**
 * Ключ дедупликации позиции.
 *
 * ── Почему нельзя только по названию ───────────────────────────────────────
 * В ведомостях часто одна и та же работа по РАЗНЫМ аппаратам: «Гидрочистка
 * трубок» для Т-1, Т-2 и Т-3 — это три позиции, а не одна. Раньше ключ
 * состоял из названия, объёма и единицы, и аппарат в него не входил: при
 * совпадении объёмов разные аппараты схлопывались в один, и позиции терялись.
 *
 * Теперь в ключ входят:
 *   • название (нормализованное, без кавычек);
 *   • объём и единица;
 *   • ТЕГ аппарата из objects («Т-1», «РВС-5000», «К-2»);
 *   • СРОК / период (сентябрь ≠ декабрь): одна и та же мойка в разные месяцы
 *     — это РАЗНЫЕ позиции и разные заезды, их нельзя схлопывать.
 *
 * @param {object} p — позиция ДВ
 * @returns {string}
 */
function dupKey(p) {
  const o = p || {};
  const name = String(o.name || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[«»"'`]/g, '')
    .trim()
    .slice(0, 160);
  // Тег аппарата: первый непустой из objects. Именно он отличает «та же
  // работа по другому аппарату».
  const objects = Array.isArray(o.objects) ? o.objects : [];
  const tag = objects
    .map((x) => String((x && (x.tag || x.type)) || '').toLowerCase().trim())
    .filter(Boolean)
    .sort()
    .join(',');
  const vol = o.volume == null ? '—' : String(o.volume).trim();
  const unit = String(o.unit || '').toLowerCase().trim();
  // Период заезда: «сентябрь 2027», «март», «2027-09», visit_id.
  // Без него сентябрь и декабрь схлопывались в одну строку, и график
  // заездов (trip_count) терял реальные выезды.
  const period = String(
    o.period || o.when || o.timing || o.schedule_window
      || o.period_start || o.visit_id || o.visit || ''
  )
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);

  // ── Метод работ ─────────────────────────────────────────────────────────
  // Один аппарат можно чистить РАЗНЫМИ методами: гидродинамически и
  // гидромеханически. Это две работы, а не дубль (на 2138 так расписаны
  // 54 позиции). Без метода в ключе они схлопывались, и в разборе
  // появлялись «двойники», различающиеся только tech_equip — смета
  // считала половину работ.
  //
  // Берём КОД метода: он стабильнее текста (модель называет словесно
  // по-разному: «гидродинамическая чистка» / «ГДО»).
  const method = String(
    o.method_code || o.method || o.category_code || ''
  ).toLowerCase().trim().slice(0, 40);

  // ── Номер строки в ведомости ────────────────────────────────────────────
  // Заказчик нумерует строки («№ по ВД»), и два одинаковых аппарата с
  // одинаковым объёмом могут быть РАЗНЫМИ работами: на 2138 «поз.101-JC»
  // встречается дважды — №564 (ВД 48) и №594 (ВД 78), объём 45 000 м²
  // у обоих. Без номера строки они схлопывались как дубль, и половина
  // АВО выпадала: 84 строки → 45 уникальных ключей.
  //
  // Берём номер, если он есть: это факт из документа, а не догадка.
  const rowNo = String(
    o.source_row_no || o.row_no || o.vd_no || o.vd_number || ''
  ).trim().slice(0, 20);

  return `${name}|${vol}|${unit}|${tag}|${period}|${method}|${rowNo}`;
}

/**
 * Уникальный id позиции.
 *
 * Модель нумерует позиции с 1 в КАЖДОМ ответе. При доборе по порциям это
 * даёт повторы: `p1` из первой порции и `p1` из второй — разные позиции с
 * одинаковым id. Раньше id строился из индекса, и на 2000 позициях
 * уникальных оставалось 250: связи «позиция → план → смета» рвались, и
 * часть позиций выпадала из расчёта.
 *
 * @param {string|number|null} rawId — id из ответа модели
 * @param {Set<string>} used — уже выданные id (мутируется)
 * @param {number} index — порядковый номер в текущей порции
 * @returns {string}
 */
function uniquePositionId(rawId, used, index) {
  const base = rawId != null && String(rawId).trim() ? String(rawId).trim() : `p${index + 1}`;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  // Занято — добавляем суффикс, пока не найдём свободный.
  let n = 2;
  let candidate = `${base}-${n}`;
  while (used.has(candidate)) {
    n += 1;
    candidate = `${base}-${n}`;
  }
  used.add(candidate);
  return candidate;
}

function normalizeDv(ai, catalog, ctx) {
  const raw = ai && typeof ai === 'object' ? ai : {};
  const listSrc = Array.isArray(raw.positions) ? raw.positions : [];
  // Документы для добора геометрии: `source_ref.fragment` у модели короткий,
  // и длина трубки часто остаётся за его пределами (заявка 1019). Передаём
  // полный текст, чтобы найти геометрию по тегу аппарата.
  const ctxDocuments = Array.isArray(ctx && ctx.documents)
    ? ctx.documents
    : (Array.isArray(raw.documents) ? raw.documents : []);

  // ── Уникальные id позиций ────────────────────────────────────────────────
  // Модель нумерует позиции с 1 в каждом ответе. При разборе порциями это
  // даёт повторы id между порциями, и связи «позиция → план → смета» рвутся.
  // Набор общий на весь вызов normalizeDv (то есть на весь документ).
  const usedIds = new Set();

  // ── Дедупликация ──────────────────────────────────────────────────────────
  // Дефект 07.11 (тендер 2138): модель отдаёт одну и ту же позицию повторами —
  // «теплообменник 2104L» встречался 39 раз, всего 224 дубля из 364 позиций.
  // Дедупликация нужна именно здесь, а не только при доборе: дубли приходят
  // и внутри одного ответа модели.
  // Ключ — название + объём + единица + тег аппарата.
  const seenPos = new Set();
  const list = [];
  for (const p of listSrc) {
    if (!p || typeof p !== 'object') continue;
    const k = dupKey(p);
    if (seenPos.has(k)) continue;
    seenPos.add(k);
    list.push(p);
  }

  const objectsRaw = Array.isArray(raw.objects) ? raw.objects : [];
  const cats = (catalog && Array.isArray(catalog.categories)) ? catalog.categories : [];

  const methodExists = (cat, method) => {
    if (!cat) return false;
    const row = cats.find((c) => c.code === cat);
    if (!row) return false;
    const ms = Array.isArray(row.methods_json) ? row.methods_json : [];    if (!method) return ms.length > 0 ? false : true;
    return ms.some((m) => m.code === method);
  };

  const positions = list.map((p, i) => {
    // Категория: берём у модели, но если она её не поставила (модель
    // нестабильна — проверено 06.11: 11/11 в одном прогоне и 0/11 в другом),
    // определяем по названию и единице. Пустая категория = позиция без нормы
    // и без денег, поэтому детерминированный подбор обязателен.
    let cat = p.category_code || p.category || null;
    let method = p.method_code || p.method || null;
    // ── Метод из ВЕДОМОСТИ, если модель его не назвала ────────────────────
    // Парсер ведомости теперь извлекает «Код_метода» (ГД_трубки, ГМ_трубки).
    // Когда модель промолчала, берём оттуда: иначе два разных метода одного
    // аппарата выглядят одной работой и дедуп выбрасывает половину.
    //
    // Приоритет модели — она видит ТЗ и контекст. Файл — только фолбэк.
    const fileMethodCode = p.source_method_code || null;
    const fileMethodName = p.source_method_name || null;
    if (!method && fileMethodCode) method = fileMethodCode;
    if (!cat) {
      const guess = guessCategory(p);
      if (guess) { cat = guess.category_code; method = method || guess.method_code; }
    } else if (!method) {
      // ── Категория есть, метода нет (дефект 04.12.2026) ──────────────────
      // Раньше подбор запускался ТОЛЬКО при пустой категории, поэтому
      // позиции с `category_code='tubes'` и без метода не получали норму
      // никогда: норма в справочнике висит на паре «категория+метод».
      // Теперь подбираем метод внутри известной категории, не меняя её
      // на угаданную другую.
      const guessMethod = guessMethodForCategory(p, cat);
      if (guessMethod) method = guessMethod.method_code;
    }
    // Человеческие названия: код видит только РП в справочнике, в таблице
    // должно быть «Химическая промывка», а не `vessels.clean`.
    const catRow = cat ? cats.find((c) => c.code === cat) : null;
    const catName = (catRow && (catRow.title || catRow.name)) || null;
    const methodRow = (catRow && Array.isArray(catRow.methods_json))
      ? catRow.methods_json.find((m) => m && m.code === method) : null;
    const methodName = (methodRow && (methodRow.label || methodRow.name || methodRow.title)) || null;
    // ── Объём из ЕДИНИЦЫ, если колонки объёма нет (дефект 14.11.2026) ─────
    // На тендере 2164 (ЮНИПРО) ведомость задаёт объём внутри единицы:
    // «100 м2», «100 труб», «1 гирлянда». Модель переносила это в `unit`,
    // а `volume` оставляла пустым — 29 позиций из 58 оставались без объёма,
    // и норму по ним посчитать было нельзя.
    //
    // Правило: если в единице есть ведущее число, это МНОЖИТЕЛЬ единицы, и
    // он входит в количество. Сама единица — то, что осталось после числа.
    // «100 м2» + пустой объём → qty=1, unit='м2', volume=100.
    const unitParsed = (() => {
      const raw = String(p.unit == null ? '' : p.unit).trim();
      const m = raw.match(/^(\d+(?:[.,]\d+)?)\s+(.+)$/);
      if (!m) return null;
      const mult = Number(String(m[1]).replace(',', '.'));
      const size = String(m[2]).trim();
      if (!(mult > 0) || !size) return null;
      // «1 гирлянда» — множитель 1, единица «гирлянда».
      // «100 м2» — множитель 100, единица «м2».
      return { mult, unit: size };
    })();
    const volumeDirect = Number(p.volume);
    const volume = Number.isFinite(volumeDirect) && volumeDirect > 0
      ? volumeDirect
      : (unitParsed ? unitParsed.mult : volumeDirect);
    // Единица без ведущего множителя: «100 м2» → «м2», «1 гирлянда» → «гирлянда».
    // Число из единицы ушло в объём (см. выше), иначе норма не поймёт,
    // в чём измерено количество.
    const unit = unitParsed ? unitParsed.unit : String(p.unit || '').trim();

    // Защита от подмены: модель иногда кладёт в volume ТРУДОЁМКОСТЬ,
    // а не объём («50 чел·ч» вместо «50 м³», тендер 2143 Hi Pro).
    // Трудоёмкость в поле объёма ломает весь расчёт, поэтому отсекаем.
    const unitLooksLikeLabor = /чел[·.\-]?\s*ч|чел[·.\-]?\s*см|чел[·.\-]?\s*дн|нормо[·.\-]?час|ч\/|час/i.test(unit);
    const volumeIsLabor = unitLooksLikeLabor && !/^(м|м2|м²|м3|м³|т|шт|труб|пластин|стык|цикл|п\.?м)$/i.test(unit);
    const knownCategory = !cat || cats.some((c) => c.code === cat);
    const knownMethod = !cat ? false : methodExists(cat, method);

    const problems = [];
    if (!isFinitePositive(volume)) problems.push('объём не указан');
    // ── Трудоёмкость вместо объёма — это НЕ ошибка ────────────────────────
    // Заказчик иногда сам считает норму: «зачистка 1800 мин» = 30 чел·ч.
    // Физического объёма нет, но и задача посчитать есть: берём его часы,
    // делим на смену и получаем срок и число людей. Справочник норм при этом
    // не используется — норму уже дал заказчик.
    //
    // Раньше это помечалось проблемой «нужен объём работ», и анализ
    // остановить было нечем: РП видел красный флаг там, где всё в порядке
    // (тендер 2143 Hi Pro — только трудоёмкость в минутах).
    if (unitLooksLikeLabor) {
      // Не проблема. Ниже считаем по часам.
      // Но РП должен видеть, что цифра в объёме — это ТРУДОЁМКОСТЬ, а не
      // объём: иначе «50 чел·ч» выглядит как потерянный объём.
      problems.push('в объёме указана трудоёмкость (чел·ч), а не объём — считаем по часам');
    }
    if (!unit) problems.push('единица не указана');
    if (!cat) problems.push('категория не определена');
    else if (!knownCategory) problems.push(`категории «${cat}» нет в справочнике`);
    else if (!knownMethod) problems.push(`метода «${method || '—'}» нет в категории`);

    const posObjects = (Array.isArray(p.objects) ? p.objects : [])
      .map((o) => ({
        tag: String(o.tag || o.name || '').trim() || null,
        type: o.type || null,
        size: o.size || null,
        qty: Number(o.qty) || 1
      }))
      .filter((o) => o.tag || o.type);

    return {
      // id позиции. Он обязан быть УНИКАЛЬНЫМ между раундами и порциями:
      // модель нумерует позиции с 1 в каждом ответе, поэтому `p1` из первого
      // раунда и `p1` из второго — это РАЗНЫЕ позиции. Раньше id получался
      // из индекса в текущей порции, и на 2000 позициях оставалось 250
      // уникальных: связи «позиция → план → смета» рвались, часть позиций
      // не попадала в расчёт.
      //
      // Теперь: сначала id из ответа (если он не занят), иначе уникальный с
      // учётом уже выданных.
      id: uniquePositionId(p.id, usedIds, i),
      name: String(p.name || '').trim() || '(без названия)',
      // Номер строки в ведомости — для дедупа. Два одинаковых аппарата с
      // одинаковым объёмом («поз.101-JC» №564 и №594, по 45 000 м²) —
      // РАЗНЫЕ работы. Без номера строки они схлопывались, и половина
      // АВО выпадала из сметы.
      source_row_no: p.source_row_no != null
        ? String(p.source_row_no).slice(0, 20)
        : (p.row_no != null ? String(p.row_no).slice(0, 20) : null),
      source_method_code: fileMethodCode,
      category_code: cat,
      method_code: method,
      category_name: catName,
      method_name: methodName,
      volume: isFinitePositive(volume) && !unitLooksLikeLabor ? volume : null,
      unit,
      // ── Альтернативные единицы (V472) ────────────────────────────────────
      // Как объём задан в ВОР на самом деле: «1750 м²», «1353 т», «12 дюймов».
      // Норма считает в своей единице, поэтому храним и измеренное, и параметры
      // пересчёта (толщина, плотность), чтобы РП мог их поправить.
      measured_unit: unit || null,
      measured_value: isFinitePositive(volume) && !unitLooksLikeLabor ? volume : null,
      // ── Трудоёмкость ИЗ ДОКУМЕНТА (дефект 15.11.2026, тендер 2164) ─────
      // В сметах заказчика есть колонка «Трудоемкость чел.*часы» — он сам
      // посчитал норму. Парсер её читает (поле `mh`), но normalizeDv её
      // ВЫБРАСЫВАЛ: в сохранённых позициях `mh: undefined` у всех 120,
      // хотя в файле у 58 позиций часы есть («Удаление шлака 600 м3 → 6 мh»).
      //
      // Следствие: позиция уходила в «нужны данные», хотя данные есть.
      // Норма не подбиралась, срок и цена считались по неполной ведомости.
      //
      // Теперь часы заказчика сохраняются отдельным полем и используются
      // как готовая трудоёмкость — норма для них не нужна.
      labor_hours_input: unitLooksLikeLabor && isFinitePositive(volume)
        ? volume
        : (Number(p.mh) > 0 ? Number(p.mh) : null),
      // Источник трудоёмкости: `document` — заказчик сам посчитал (смета,
      // ведомость ТЗ); `derived` — из объёма при единице «чел·ч».
      //
      // Это важно для отчёта РП: если часы заказчика есть, норма не нужна,
      // и позиция НЕ попадает в «требуют ввода». Именно этот признак
      // 15.11.2026 показал, что 103 позиции #2164 молча ждали норму,
      // хотя в смете ТЗ лежало 84 260 чел·ч итогом.
      labor_hours_source: (() => {
        if (unitLooksLikeLabor && isFinitePositive(volume)) return 'derived';
        if (Number(p.mh) > 0) return p.mh_is_total === false ? 'document_unit' : 'document';
        return null;
      })(),
      // ── `mh` в позиции ДВ (дефект 15.11.2026, тендер 2164) ──────────────
      // Планировщик (`crew-plan`, `period-schedule`) и норм-движок читают
      // ИМЕННО `pos.mh`. `labor_hours_input` — наше новое поле, и до
      // 15.11.2026 в позициях ДВ `mh` было `undefined` у всех 120 строк,
      // хотя часы заказчика лежали рядом в `labor_hours_input`.
      //
      // Следствие: срок считался «без объёма работ» — 418 381 чел·ч вместо
      // 84 260 часов заказчика, а позиции уходили в «нет объёма».
      //
      // Теперь `mh` — зеркало готовой трудоёмкости: если заказчик дал часы,
      // они и есть `mh`; норма их не пересчитывает.
      mh: (() => {
        const docMh = unitLooksLikeLabor && isFinitePositive(volume) ? volume : 0;
        if (docMh > 0) return Math.round(docMh * 100) / 100;
        const pm = Number(p.mh) > 0 ? Number(p.mh) : 0;
        return pm > 0 ? Math.round(pm * 100) / 100 : null;
      })(),
      is_labor_input: !!unitLooksLikeLabor || (Number(p.mh) > 0 && !isFinitePositive(volume)),
      conversion_params: {
        thickness_mm: Number(p.thickness_mm) > 0 ? Number(p.thickness_mm) : null,
        density_t_m3: Number(p.density_t_m3) > 0 ? Number(p.density_t_m3) : null,
        dn_mm: Number(p.dn_mm) > 0 ? Number(p.dn_mm) : null,
        // Длина трубки — В МЕТРАХ. В ведомостях заказчика она часто в
        // миллиметрах («Длина трубки, мм» = 6090), а норма ждёт метры.
        // Раньше значение переносилось как есть, и норма отвечала
        // «Укажите длину трубки, м» на 452 позициях из 658 (#2138).
        // Порог 100: трубка в 100 «м» физически невозможна, значит это мм.
        length_m: normalizeLengthM(p),
        area_per_plate_m2: Number(p.area_per_plate_m2) > 0 ? Number(p.area_per_plate_m2) : null,
        deposit_type: String(p.deposit_type || '').trim() || null
      },
      // Число чисток в аппарате — обязательный вход нормы tubes.gdo/gmo/chem.
      // Без переноса этого поля норма отвечала «Укажите число трубок»,
      // хотя парсер его читает (534 позиции на #2138). Поле хранится и в
      // позиции, и в conversion_params: план читает p.tubes, норма — inputs.tubes.
      tubes: Number(p.tubes) > 0 ? Math.round(Number(p.tubes)) : null,
      // Кратность работ: сколько раз за год повторяется чистка.
      // ВХОД НОРМЫ (cycles): без него объём считается за один проход, а
      // двух- и четырёхкратные чистки занижают срок и деньги в 2-4 раза.
      // Поле не переносилось вообще — на #2138 clean_count был 0 у всех
      // 658 позиций при 616 известных в ведомости (дефект 12.11.2026).
      clean_count: Number(p.clean_count) > 0 ? Math.round(Number(p.clean_count)) : null,
      conversion_note: null,
      fouling: ['light', 'medium', 'heavy'].includes(String(p.fouling)) ? p.fouling : null,
      tech_equip: String(p.tech_equip || p.technology || '').trim() || null,
      tech_status: p.tech_status === 'rp' ? 'rp' : 'ai',
      source_ref: p.source_ref && typeof p.source_ref === 'object'
        ? { document: p.source_ref.document || null, fragment: p.source_ref.fragment || null }
        : (p.source_ref ? { document: String(p.source_ref), fragment: null } : null),

      // ── Откуда взят объём (требование РП 07.11.2026) ───────────────────
      // РП должен видеть доказательство: объём из ВОР, из ТЗ, по паспорту
      // оборудования или досчитан самим РП. Без этого цифра не проверяема.
      //   vor      — ведомость объёмов / дефектная ведомость заказчика;
      //   tz       — объём прямо написан в техническом задании;
      //   passport — паспортные данные марки (справочник или веб-поиск);
      //   history  — из истории по этому заказчику;
      //   geometry — досчёт по геометрии аппарата (S/(π·d·L));
      //   rp       — ввёл РП вручную;
      //   none     — источник не определён, требует проверки.
      volume_source: normalizeVolumeSource(p),
      volume_proof: buildVolumeProof(p),

      // confidence приходит словом ('high'|'medium'|'low') или числом.
      // Раньше строковое значение отбрасывалось в null, и РП не видел,
      // что позиция посчитана по паспорту, а не по ВОР.
      confidence: normalizeConfidence(p.confidence),
      // Аппараты позиции: тег («Т-1», «РВС-5000») отличает ту же работу по
      // разным аппаратам. Без этого поля дедупликация схлопывала их в одну,
      // и позиции терялись (D-дефект: dupKey не видел тег).
      objects: posObjects,
      // ── Когда делаем (график заездов) ───────────────────────────────────
      // Одна мойка в сентябре и та же в декабре — две позиции. Поле period
      // держит человеческий ярлык («сентябрь 2027»), period_start/end —
      // ISO-даты если есть, visit_id связывает позиции одного заезда.
      period: String(p.period || p.when || p.timing || '').trim().slice(0, 80) || null,
      period_start: normalizeLooseDate(p.period_start || p.start_date || p.date_from),
      period_end: normalizeLooseDate(p.period_end || p.end_date || p.date_to),
      visit_id: String(p.visit_id || p.visit || '').trim().slice(0, 40) || null,
      // ── Гарант / не гарант (10.12.2026) ─────────────────────────────────
      // Только пометка для РП/ТО: на цену и ФОТ не влияет. Без переноса
      // поле пропадало при каждом normalizeDv — метка РП стиралась.
      is_warranty: normalizeWarrantyFlag(p.is_warranty),
      approved: !!p.approved,
      rp_note: p.rp_note || null,
      needs_classification: problems.length > 0,
      problems
    };
  });

  // ── Геометрия трубного пучка из ЦИТАТЫ (14.11.2026) ──────────────────────
  // Модель видит в цитате «Труба Ø25х2х8000мм шт 1148 S=605,59 м2», но
  // переносит только диаметр и длину, теряя число трубок. На #2142 это
  // дало 36 позиций из 36 без нормы («Укажите число трубок») при том, что
  // число есть в документе.
  //
  // Добираем ТОЛЬКО пустые поля — вписанное моделью или РП не трогаем.
  // Число трубок в известном формате — регулярная величина, доверять её
  // перенос модели ненадёжно.
  try {
    const { enrichFromQuote } = require('./tube-geometry');
    for (let i = 0; i < positions.length; i += 1) {
      positions[i] = enrichFromQuote(positions[i]);
    }
  } catch (_) { /* модуль недоступен — работаем как раньше */ }

  // ── Геометрия из ПОЛНОГО документа, а не из цитаты (16.11.2026, 1019) ──
  // Модель даёт `source_ref.fragment` — короткую цитату. На Cargill в ней
  // оказались трубки и диаметр, а длина («Длина трубок – 16 м») стояла в
  // ДРУГОМ абзаце того же аппарата. Позиция оставалась с пустой длиной,
  // норма отвечала «Укажите длину трубки», и работа не считалась.
  //
  // Ищем в тексте документа блок про этот аппарат: по тегу из `objects`
  // или по первым словам названия. Берём окно вокруг и достаём геометрию.
  try {
    const tg = require('./tube-geometry');
    const docTexts = (Array.isArray(ctxDocuments) ? ctxDocuments : [])
      .map((d) => String((d && (d.text || d.ocr_text)) || ''))
      .filter(Boolean);
    if (docTexts.length) {
      const full = docTexts.join('\n');
      for (let i = 0; i < positions.length; i += 1) {
        const p = positions[i];
        if (!p) continue;
        // Длину ищем, только если её нет: вписанное не трогаем.
        if (Number(p.length_m) > 0) continue;
        // Тег аппарата: «1242EV104», «1141EV302» — самый точный якорь.
        const objs = Array.isArray(p.objects) ? p.objects : [];
        const tags = objs.map((o) => String((o && (o.tag || o.type)) || '')).filter((t) => /[A-ZА-Я]?\d{3,}/i.test(t));
        const anchors = [...tags];
        // ── Тег из цитаты источника (дефект 16.11.2026, тендер 2142) ───────
        // В ведомости дефектов позиция помечена «Поз.121А/Б», но `objects`
        // пуст: парсер не разложил тег по полям. Тег при этом есть в
        // source_ref.fragment — оттуда и берём.
        //
        // Без этого позиция «Чистка трубного пучка маслохолодильника
        // Поз.121А/Б» не находила свой блок в документе, хотя рядом прямо
        // написано «Труба Ø25х5х4280мм шт 1782». В ДВ уходило «4 труб»
        // (номер строки таблицы), норма считала «4 × 4 мин = 16 минут», и
        // все 34 позиции 2142 получали одинаковые часы.
        const frag = String((p.source_ref && p.source_ref.fragment) || '');
        const fragTags = frag.match(/(?:Поз\.?|поз\.?)\s*([0-9]{1,4}[А-Яа-яA-Za-z]?(?:\s*\/\s*[А-Яа-яA-Za-z0-9]+)?)/g) || [];
        fragTags.forEach((raw) => {
          const m = raw.match(/([0-9]{1,4}\s*[А-Яа-яA-Za-z]?(?:\s*\/\s*[А-Яа-яA-Za-z0-9]+)?)/);
          if (m && m[1]) anchors.push('Поз.' + m[1].replace(/\s+/g, ''));
        });
        // Если тега нет — первые 3 значимых слова названия.
        if (!anchors.length) {
          const words = String(p.name || '').split(/\s+/).filter((w) => /[а-яёa-z]{4}/i.test(w)).slice(0, 3);
          if (words.length) anchors.push(words.join(' '));
        }
        for (const a of anchors) {
          const at = full.indexOf(a);
          if (at < 0) continue;
          // Окно вокруг упоминания. 700 символов мало: в ТЗ 1016 тег
          // «Е-1602» на позиции 265, а «Диаметр 1181,7» — на 970 (разница
          // 705). Берём 400 назад и 1500 вперёд: паспорт аппарата — это
          // один абзац, его параметры идут подряд.
          const win = full.slice(Math.max(0, at - 400), at + 1500);
          const g = tg.extractTubeGeometry(win);

          // ── Чужой паспорт не берём (дефект 16.11.2026, тендер 2142) ─────
          // Окно 1500 символов захватывает следующий аппарат: у 121А/Б тег
          // на 1605, а труба Ø25х2х19100 (U-образные, аппарат 304А/Б) — на
          // 2228. В итоге позиции 121А/Б доставалась длина 19,1 м от соседа,
          // и норма считала по чужой геометрии.
          //
          // Признак своего паспорта: строка «Труб[аы]» ближе, чем следующий
          // тег «Поз.». Если между тегом и трубой есть другой «Поз.» — труба
          // принадлежит ему, и брать её нельзя.
          const afterTag = full.slice(at + 10, at + 1500);
          const nextTagAt = afterTag.search(/(?:Поз\.?|поз\.?)\s*[0-9]{1,4}/);
          const tubeAt = afterTag.search(/Труб[аы]/);
          const tubeIsOwn = tubeAt >= 0 && (nextTagAt < 0 || tubeAt < nextTagAt);
          if (!tubeIsOwn) {
            // Геометрия из окна — чужая. Оставляем только то, что явно про
            // этот аппарат: площадь (S=) в его блоке.
            const ownBlock = full.slice(at, at + (nextTagAt >= 0 ? nextTagAt : 600));
            const areaM = ownBlock.match(/S\s*=\s*(\d+(?:[.,]\d+)?)\s*м2/i);
            if (areaM) {
              const a = Number(String(areaM[1]).replace(',', '.'));
              if (a > 0 && !(g.surface_m2 > 0)) {
                g.surface_m2 = a;
                g.source = (g.source || []).concat(['площадь ' + a + ' м² из своего блока']);
              }
            }
            // Трубки/длину/Ø от соседа выкидываем.
            g.tubes = null;
            g.length_m = null;
            g.dn_mm = null;
          }

          // ── Трубки ищутся отдельно (дефект 16.11.2026, тендер 2142) ─────
          // В ведомости дефектов строки разъехались: «Чистка трубного пучка
          // … шт 4» (это 4 АППАРАТА), а «Труба Ø25х5х4280мм шт 1782» идёт
          // значительно ниже, иногда за 2000+ символов. В окно 1500 не
          // попадает, и в ДВ уходило «4 труб» вместо 1782.
          //
          // Поэтому трубки ищем в расширенном окне вперёд (до 3500 симв.),
          // но только среди строк, начинающихся со «Труба»: это паспорт
          // именно этого аппарата, а не соседнего.
          if (!(g.tubes > 0)) {
            const wide = full.slice(Math.max(0, at - 200), at + 3500);
            // Только строки «Труба Ø…х…х… шт N». Число берём >= 10: меньше —
            // это номер строки таблицы, а не трубки.
            //
            // Защита от чужого паспорта: если у ЭТОГО аппарата в документе
            // есть только площадь (S=5,7 м2) и нет строки «Труба», трубки
            // не подставляем — иначе позиция 121А/Б получала трубки соседа
            // (19 100 мм U-образные) и считалась по чужой геометрии.
            const head = full.slice(at, at + 400);
            const hasOwnArea = /S\s*=\s*\d/.test(head);
            const tubeLine = wide.match(/Труб[аы][^\n]{0,120}?(?:шт|ШТ)[^\d\n]{0,12}(\d{2,5})/);
            if (tubeLine && !hasOwnArea) {
              const n = Number(tubeLine[1]);
              if (n >= 10 && n <= 200000) {
                g.tubes = n;
                g.source = (g.source || []).concat(['трубки ' + n + ' по строке паспорта']);
              }
            } else if (tubeLine && hasOwnArea) {
              // Площадь важнее трубок: норма `tubes` умеет считать и по м².
              p.geometry_note = 'у аппарата в документе площадь, а не трубки';
            }
          }
          if (g.length_m && !Number(p.length_m)) p.length_m = g.length_m;
          if (g.dn_mm && !Number(p.dn_mm)) p.dn_mm = g.dn_mm;
          if (g.tubes && !Number(p.tubes)) p.tubes = g.tubes;
          // Пробрасываем в conversion_params: норма читает оттуда.
          if (g.length_m || g.dn_mm || g.tubes) {
            p.conversion_params = Object.assign({}, p.conversion_params || {});
            if (g.length_m && !Number(p.conversion_params.length_m)) p.conversion_params.length_m = g.length_m;
            if (g.dn_mm && !Number(p.conversion_params.dn_mm)) p.conversion_params.dn_mm = g.dn_mm;
            if (g.tubes && !Number(p.conversion_params.tubes)) p.conversion_params.tubes = g.tubes;
          }

          // ── Трубки главнее «шт» (дефект 16.11.2026, тендер 2142) ─────────
          // Позиция «Чистка трубного пучка аппарата» с объёмом «шт 4» — это
          // 4 АППАРАТА, а норма считает по трубкам. Подставлять 4 как число
          // трубок — значит получить «4 × 4 мин = 16 минут» на работу, где
          // 1782 трубки и несколько смен.
          //
          // Правило: если у позиции единица «шт» и найден трубный паспорт,
          // объём становится числом трубок с единицей «труб». Число аппаратов
          // сохраняем отдельно (apparatus_count), чтобы оно не потерялось.
          if (g.tubes > 0) {
            const uNow = String(p.unit || '').trim().toLowerCase();
            const isPcs = /^(шт|апп|аппарат|компл|ед)\.?$/.test(uNow);
            if (isPcs) {
              if (Number(p.volume) > 0) p.apparatus_count = Number(p.volume);
              p.volume = g.tubes;
              p.unit = 'труб';
              p.volume_source = 'document';
            }
          }
          if (g.source && g.source.length) {
            p.geometry_source = 'document';
            p.geometry_evidence = g.source.join('; ');
          }
          if (Number(p.length_m) > 0) break;
        }
      }
    }
  } catch (_) { /* добор — вспомогательный */ }

  // ── Санитарная чистка ДВ (дефект 16.11.2026) ─────────────────────────────
  // Убираем строки, по которым нельзя ни посчитать, ни заказать: заглушки
  // «Позиция без наименования» без объёма и часов, «ООО Механик» в поле
  // названия, дубли (одно имя + объём + единица + период).
  //
  // На 2159 таких было 12 из 206: они попадали в ДВ, мешали читать и уходили
  // в ТКП пустыми строками. Считаться по ним всё равно нечего.
  let cleanReport = null;
  try {
    const { cleanPositions } = require('./dv-clean');
    const res = cleanPositions(positions);
    if (res.removed.length) {
      positions.length = 0;
      res.positions.forEach((p) => positions.push(p));
      cleanReport = { removed: res.removed.length, deduped: res.deduped };
    }
  } catch (_) { /* чистка — не блокер */ }

  // ── Двойной счёт: агрегат + разбивка по аппаратам (дефект 15.11.2026) ────
  //
  // ── Что происходило (тендер 2164, ЮНИПРО) ───────────────────────────────
  // Строка ведомости «Очистка сверху труб, 100 труб, 76.59» относится к ТРЁМ
  // котлам П-67 (ст.№1, 2, 3). Модель отдаёт её ДВАЖДЫ:
  //   • одной позицией с objects[{tag:'П-67 ст.№1,2,3', qty:3}] — объём 76.59;
  //   • тремя позициями по котлам — по 76.59 КАЖДАЯ.
  //
  // Итог на row=132: объём «30» превращался в 120 (30 + 30×3) — вчетверо.
  // Смета и МТР считались по завышенной потребности.
  //
  // Правило: если у позиций один `source_row_no` и среди них есть АГРЕГАТ
  // (несколько тегов в одной строке `objects[0].tag`, разделённых запятой),
  // то агрегат и разбивка описывают ОДНО И ТО ЖЕ. Оставляем разбивку
  // (она точнее — по аппаратам) и убираем агрегат.
  //
  // Если разбивки нет — агрегат остаётся: это законная позиция «3 котла».
  (() => {
    const byRow = new Map();
    positions.forEach((p, i) => {
      const row = p.source_row_no != null ? String(p.source_row_no) : null;
      if (!row) return;
      const arr = byRow.get(row) || [];
      arr.push(i);
      byRow.set(row, arr);
    });
    const drop = new Set();
    for (const [, idxs] of byRow.entries()) {
      if (idxs.length < 2) continue;
      const isAggregate = (p) => {
        const objs = Array.isArray(p.objects) ? p.objects : [];
        if (objs.length !== 1) return false;
        const tag = String((objs[0] && objs[0].tag) || '');
        // «П-67 ст.№1,2,3» — один тег с перечислением через запятую.
        return /,/.test(tag) && (Number(objs[0].qty) || 0) > 1;
      };
      const aggs = idxs.filter((i) => isAggregate(positions[i]));
      const splits = idxs.filter((i) => !isAggregate(positions[i]));
      // Убираем агрегат ТОЛЬКО если есть разбивка на аппараты.
      if (aggs.length && splits.length >= 2) {
        aggs.forEach((i) => drop.add(i));
      }
    }
    if (drop.size) {
      const kept = positions.filter((_, i) => !drop.has(i));
      positions.length = 0;
      kept.forEach((p) => positions.push(p));
    }
  })();

  // Аппараты, привязанные к позиции по имени или по id.
  for (const o of objectsRaw) {
    const target = o.position_id
      ? positions.find((p) => p.id === o.position_id)
      : positions.find((p) => p.name === o.position_name);
    if (!target) continue;
    target.objects = target.objects || [];
    target.objects.push({
      tag: String(o.tag || '').trim() || null,
      type: o.type || null,
      size: o.size || null,
      qty: Number(o.qty) || 1
    });
  }

  return {
    decision_recommend: ['go', 'no_go', 'need_info'].includes(raw.decision_recommend)
      ? raw.decision_recommend : 'need_info',
    // ── График заездов (ответ модели) ───────────────────────────────────────
    // Модель читает график в ЛЮБОМ виде: ВОР, отдельный файл, пункт ТЗ,
    // таблица, фраза «в сентябре и декабре». Единого шаблона нет, поэтому
    // режим и заезды просит именно модель, а schedule-extract страхует.
    schedule_mode: ['continuous', 'visits', 'unknown'].includes(String(raw.schedule_mode))
      ? String(raw.schedule_mode) : null,
    visits: (Array.isArray(raw.visits) ? raw.visits : [])
      .filter((v) => v && typeof v === 'object')
      .map((v, i) => ({
        id: String(v.id || `v${i + 1}`).slice(0, 40),
        label: String(v.label || v.period || `Заезд ${i + 1}`).slice(0, 80),
        period_start: normalizeLooseDate(v.period_start || v.start),
        period_end: normalizeLooseDate(v.period_end || v.end),
        position_ids: Array.isArray(v.position_ids) ? v.position_ids.map(String) : []
      })),
    trip_count: Number(raw.trip_count) > 0 ? Math.round(Number(raw.trip_count)) : null,
    // ── МТР: модель предлагает расходники по документам ──────────────────
    // Промпт просит `mtr_suggestions`, модалка анализа их ждёт и раскладывает
    // в техплан, но ЭТА функция их выбрасывала: РП видел «Перечень не
    // заполнен» на каждом тендере (найдено 09.11.2026). Нормализуем здесь,
    // чтобы контракт промпт → БД → модалка был замкнут.
    mtr_suggestions: (Array.isArray(raw.mtr_suggestions) ? raw.mtr_suggestions : [])
      .filter((m) => m && String(m.name || '').trim())
      .map((m) => {
        // Источник важен для сметы: со склада — бесплатно для закупки,
        // покупка — отдельная строка затрат. Раньше всё сводилось к doc/typical,
        // и «на складе есть» и «надо купить» выглядели одинаково.
        const src = String(m.source || '').toLowerCase();
        const source = src === 'warehouse' ? 'warehouse'
          : src === 'purchase' ? 'purchase'
            : src === 'typical' ? 'typical' : 'doc';
        return {
          name: String(m.name).trim().slice(0, 200),
          qty: Number(m.qty) > 0 ? Number(m.qty) : null,
          unit: String(m.unit || '').trim().slice(0, 20) || null,
          purpose: String(m.purpose || '').trim().slice(0, 200) || null,
          source
        };
      }),
    // Поля для карточки ТО. Раньше промпт их не просил, и РП видел пустые
    // «Суть для ТО», «Риски», «Выполнимость» — приходилось заполнять руками.
    summary: String(raw.summary || '').trim() || null,
    volume_summary: String(raw.volume_summary || raw.work_summary || '').trim() || null,
    // 01.12.2026: разбор по вопросам (что за работа, где, когда, чем, каким
    // оборудованием, какая квалификация). Сохраняем, иначе карточка РП
    // показывает «Суть для ТО» и теряет всё остальное.
    work_summary: String(raw.work_summary || raw.volume_summary || '').trim() || null,
    place: String(raw.place || '').trim() || null,
    timeline: String(raw.timeline || '').trim() || null,
    technology: String(raw.technology || '').trim() || null,
    equipment: String(raw.equipment || '').trim() || null,
    qualification: String(raw.qualification || '').trim() || null,
    customer: String(raw.customer || '').trim() || null,
    basis_estimates: String(raw.basis_estimates || '').trim() || null,
    commercial_terms: String(raw.commercial_terms || '').trim() || null,
    documents_read: String(raw.documents_read || '').trim() || null,
    data_gaps: String(raw.data_gaps || '').trim() || null,
    feasibility: ['yes', 'no', 'conditional'].includes(String(raw.feasibility))
      ? raw.feasibility : null,
    feasibility_note: String(raw.feasibility_note || '').trim() || null,
    competition: ['low', 'medium', 'high', 'unknown'].includes(String(raw.competition))
      ? raw.competition : null,
    risks: String(raw.risks || '').trim() || null,
    positions,
    questions_for_customer: Array.isArray(raw.questions_for_customer)
      ? raw.questions_for_customer.filter(Boolean).map(String) : [],
    blocked: positions.filter((p) => p.needs_classification).length
  };
}

/** Правка одной позиции РП (объём/метод/технология). */
/**
 * Параметры сметы из разобранной ДВ: аппараты, зоны, обвязка.
 *
 * ── Зачем (дефект 18.11.2026, тендер 1350) ────────────────────────────────
 * В параметрах обоих расчётов стояло `apparatus_count: 0, zone_count: 0,
 * hookup_count: 0`. `loss_person_shifts` в `asgard-smeta` считает переходы,
 * наряды-допуски и обвязку ИМЕННО от этих чисел — значит все три статьи
 * были бесплатны.
 *
 * На 1350 это особенно криво: работы идут пятью окнами, бригада пять раз
 * переезжает и обвязывается, а в расчёте этого нет.
 *
 * Почему терялось: `normalizeDv` кладёт `apparatus_count` в ПОЗИЦИЮ (при
 * замене «шт» на «труб»), но дальше это поле никуда не шло — `pm-duty`
 * собирает `params` только из плана. Здесь сводим позиции в параметры.
 *
 * Ручная правка РП главнее: если в `params` уже стоит число — не трогаем.
 *
 * @param {Array} positions — позиции ДВ/плана
 * @param {object} [current] — текущие params (приоритет у непустых)
 * @returns {{apparatus_count:number, zone_count:number, hookup_count:number, permit_count:number, source:string}}
 */
function deriveCalcParams(positions, current) {
  const list = Array.isArray(positions) ? positions : [];
  const cur = current && typeof current === 'object' ? current : {};

  let apparatus = 0;
  let hookup = 0;
  const zones = new Set();

  for (const p of list) {
    if (!p) continue;
    // 1. Число аппаратов: `objects[].qty` → поле позиции → эвристика.
    //
    // ВАЖНО: не складывать источники! `objects[].qty` и `apparatus_count`
    // описывают ОДНО И ТО ЖЕ (парсер кладёт в позицию 20 аппаратов, а
    // модель — 20 в objects). Сумма дала бы 40 там, где аппаратов 20.
    // Берём ПЕРВЫЙ непустой источник.
    const objs = Array.isArray(p.objects) ? p.objects : [];
    const objQty = objs.reduce((s, o) => s + (Number(o && o.qty) || 0), 0);
    let n = objQty;
    if (!(n > 0)) n = Number(p.apparatus_count) || 0;
    if (!(n > 0)) n = Number(p.apparatus_qty) || 0;
    if (!(n > 0)) {
      // Одноимённая аппаратная работа без тегов — считаем 1.
      const u = String(p.unit || '').toLowerCase();
      n = /^(шт|апп|аппарат|ед)$/.test(u) && Number(p.volume) > 0 ? Number(p.volume) : 1;
    }
    apparatus += n;

    // 2. Обвязка: химия и CIP требуют шлангов, арматуры и быстросъёмов.
    const method = String(p.method_code || '').toLowerCase();
    const hay = String(p.name || '') + ' ' + String(p.tech_equip || '');
    if (/^(chem|chemo|chem_cip|cip|flush)$/.test(method)
      || /химическ|кислотн|щелочн|реагент|ингибитор|cip|промывк/i.test(hay)) {
      hookup += n;
    }

    // 3. Зоны/цеха: по objects[].zone, иначе по упоминанию цеха в названии.
    for (const o of objs) {
      const z = String((o && (o.zone || o.shop || o.type)) || '').trim();
      if (z) zones.add(z.toLowerCase());
    }
    if (p.zone) zones.add(String(p.zone).toLowerCase());
  }

  // Итоги: непустая ручная правка главнее.
  const pick = (key, auto) => {
    const manual = Number(cur[key]);
    return manual > 0 ? manual : auto;
  };

  return {
    apparatus_count: pick('apparatus_count', Math.max(0, Math.round(apparatus))),
    zone_count: pick('zone_count', zones.size > 0 ? zones.size : (apparatus > 0 ? 1 : 0)),
    hookup_count: pick('hookup_count', Math.max(0, Math.round(hookup))),
    // 0 = «по числу аппаратов» — так формула и читается в asgard-smeta.
    permit_count: pick('permit_count', 0),
    source: apparatus > 0 ? 'positions' : 'empty'
  };
}

function applyPositionPatch(state, positionId, patch) {
  const s = normalizeState(state);
  const p = s.positions.find((x) => x.id === positionId);
  if (!p) {
    const err = new Error(`Позиция ${positionId} не найдена`);
    err.statusCode = 404;
    throw err;
  }
  const allow = ['volume', 'unit', 'category_code', 'method_code', 'fouling', 'tech_equip', 'rp_note', 'approved',
    // Альтернативные единицы: РП может поправить толщину, плотность и диаметр.
    'thickness_mm', 'density_t_m3', 'dn_mm', 'length_m', 'area_per_plate_m2', 'deposit_type',
    // ── Технология и часы (дефект 18.11.2026) ───────────────────────────
    // `technology` уже проверялся ниже (для `tech_status`), но в allow его
    // не было — то есть РП/агент правил технологию, а она МОЛЧА терялась.
    // Та же история с часами: модель передаёт `hours`, но поле не входило
    // в список, и правка «часы: 288» не применялась — в ответе приходило
    // `mh: null, total_mh: 0`, а РП видел «Позиция обновлена».
    'technology', 'hours', 'people', 'days',
    // ── Алиасы полей, которые РП видит на экране (19.11.2026, F-2) ───────
    // В карточке правки шлют `method` / `category` / `method_name`, а
    // сервер ждал только `method_code` / `category_code`. Итог: РП выбирал
    // метод, UI говорил «сохранено», а в состоянии оставалось прежнее
    // значение — и этап не закрывался («Позиций без метода: N»).
    'method', 'category', 'method_name', 'category_name', 'mh',
    // ── Гарант + даты строки (10.12.2026, гейт карточки анализа) ────────
    // UI `assertDvRowsComplete` требует period_start/period_end на каждой
    // строке. Пометка is_warranty — только метка, на цену не влияет, но
    // без allow-листа patch_position молча терял её.
    'is_warranty', 'period_start', 'period_end', 'period', 'visit_id'];
  for (const k of allow) {
    if (patch && patch[k] !== undefined) p[k] = patch[k];
  }
  // Нормализация дат и гаранта: модель шлёт «01.03.2027» / «гарант» / «true».
  if (patch && patch.period_start !== undefined) {
    p.period_start = normalizeLooseDate(patch.period_start);
  }
  if (patch && patch.period_end !== undefined) {
    p.period_end = normalizeLooseDate(patch.period_end);
  }
  if (patch && patch.is_warranty !== undefined) {
    p.is_warranty = normalizeWarrantyFlag(patch.is_warranty);
  }
  // Алиасы → канонические коды. Пустая строка = «сбросить».
  const aliasMap = {
    method: 'method_code',
    category: 'category_code',
    method_name: 'method_name',
    category_name: 'category_name'
  };
  Object.keys(aliasMap).forEach((from) => {
    if (patch && patch[from] !== undefined && patch[aliasMap[from]] === undefined) {
      p[aliasMap[from]] = patch[from] === '' ? null : patch[from];
    }
  });
  // ── Часы → трудоёмкость (дефект 18.11.2026) ────────────────────────────
  // Планировщик и норм-движок читают `pos.mh`, а модель присылает `hours`.
  // Раньше значение попадало в невидимое поле, `mh` оставался null, и
  // «Собрать смету» считала ноль. Теперь часы зеркалятся в `mh` — это тот
  // же канон, что в `normalizeState` (V-строка ~1321): готовая трудоёмкость
  // важнее нормы, пересчёт нормой её не затирает.
  if (patch && patch.hours !== undefined) {
    const h = Number(patch.hours);
    p.mh = Number.isFinite(h) && h > 0 ? Math.round(h * 100) / 100 : null;
    p.is_labor_input = p.mh != null;
  }
  // Если пришли часы в `mh` напрямую — тоже нормализуем.
  if (patch && patch.mh !== undefined) {
    const h = Number(patch.mh);
    p.mh = Number.isFinite(h) && h > 0 ? Math.round(h * 100) / 100 : null;
  }
  if (patch && (patch.tech_equip !== undefined || patch.technology !== undefined)) {
    p.tech_status = 'rp';
  }
  // Пересчитываем блокировку: правка могла снять проблему.
  p.problems = [];
  if (!isFinitePositive(p.volume)) p.problems.push('объём не указан');
  if (!p.unit) p.problems.push('единица не указана');
  if (!p.category_code) p.problems.push('категория не определена');
  p.needs_classification = p.problems.length > 0;
  return s;
}

/**
 * Правка бригады от РП на этапе анализа.
 *
 * ── Зачем отдельная функция, а не `state` целиком ─────────────────────────
 * `POST /stage/patch` принимает либо `position_id + patch`, либо `state`
 * целиком. Второй путь опасен: фронт присылает то, что успел отрисовать, и
 * любое поле, которого он не знает, затирается. Здесь меняется ТОЛЬКО
 * `crew` — остальное состояние сохраняется как есть.
 *
 * ── Правила ───────────────────────────────────────────────────────────────
 *  • роль должна быть из `CREW_ROLES`: выдуманный код смета отбросит молча;
 *  • `count` ≥ 1: «ноль человек» — это не роль, а её отсутствие;
 *  • ИТР и специалист ОТ работают ОДНУ смену в сутки, сколько бы смен ни
 *    было на объекте (канон: иначе ИТР задваивается в ФОТ);
 *  • ставим `locked_by_rp`, чтобы последующий анализ/пересчёт не перезаписал
 *    ручной состав своим автоподбором;
 *  • срок пересчитывается сразу и возвращается в ответе — UI не ждёт.
 *
 * @param {object} state — текущее состояние этапа
 * @param {object} patch — { roles?, shifts_per_day?, shift_hours?, reset? }
 * @param {object} [opts] — { mh, window_days }
 * @returns {{state:object, preview:object}}
 */
function applyCrewPatch(state, patch, opts) {
  const s = normalizeState(state);
  const b = (patch && typeof patch === 'object') ? patch : {};
  const o = opts || {};

  // `reset: true` — вернуть автоподбор Мимира (снять замок).
  if (b.reset === true) {
    s.crew = null;
    return { state: s, preview: null };
  }

  const live = require('./crew-plan-live');
  const CREW_ROLE_CODES = Object.keys(live.ROLE_LABEL);

  const base = normalizeCrewState(s.crew);
  const shiftHours = Number(b.shift_hours) > 0
    ? Math.round(Number(b.shift_hours))
    : (base ? base.shift_hours : 12);
  const shiftsPerDay = Number(b.shifts_per_day) > 0
    ? Math.max(1, Math.min(3, Math.round(Number(b.shifts_per_day))))
    : (base ? base.shifts_per_day : 1);

  // ── Состав: из патча либо прежний ────────────────────────────────────
  let rolesIn;
  if (Array.isArray(b.roles)) {
    rolesIn = b.roles;
  } else if (base) {
    rolesIn = base.roles;
  } else {
    // Первая правка без готового состава: собираем по объёму, чтобы
    // РП было что править, а не пустая таблица.
    const positions = Array.isArray(s.positions) ? s.positions : [];
    const suggested = live.suggestForTender({
      positions,
      window_days: Number(o.window_days) || null,
      shifts_per_day: shiftsPerDay,
      shift_hours: shiftHours
    });
    rolesIn = suggested.roles;
  }

  const roles = [];
  const errors = [];
  for (const r of rolesIn) {
    if (!r || typeof r !== 'object') continue;
    const code = String(r.role_code || r.code || '').toLowerCase().trim();
    if (!CREW_ROLE_CODES.includes(code)) {
      errors.push('роль «' + (code || '—') + '» не из справочника — пропущена');
      continue;
    }
    const count = Math.round(Number(r.count) || 0);
    if (!(count > 0)) continue;

    // ИТР и ОТ — всегда одна смена в сутки.
    const itrLike = code === 'itr' || code === 'safety';
    // Свою кратность роли уважаем, если она задана И роль не ИТР.
    const roleShifts = itrLike ? 1
      : (Number(r.shifts_per_day) > 0 ? Math.max(1, Math.min(3, Math.round(Number(r.shifts_per_day)))) : null);

    roles.push({
      role_code: code,
      role: String(r.role || '').trim() || live.roleLabel(code),
      count,
      shifts_per_day: roleShifts,
      shifts_locked: itrLike ? true : undefined
    });
  }

  if (!roles.length) {
    const err = new Error('состав бригады пуст: нужна хотя бы одна роль с количеством больше нуля');
    err.statusCode = 400;
    throw err;
  }

  // ── Трудоёмкость для превью ──────────────────────────────────────────
  // Порядок: явный аргумент → сумма по позициям ДВ. Позиции без `mh`
  // не выдумывают часы.
  let mh = Number(o.mh) > 0 ? Number(o.mh) : 0;
  if (!(mh > 0)) {
    const positions = Array.isArray(s.positions) ? s.positions : [];
    mh = positions.reduce((acc, p) => acc + (Number(p && p.mh) > 0 ? Number(p.mh) : 0), 0);
  }
  // ── Окно работ: можно задать прямо из карточки бригады (19.11.2026) ────
  // Раньше окно приходило ТОЛЬКО ответом на вопрос Мимира на этапе
  // «Уточнения». У тендера 2167 вопрос не задавался (gaps = 0), и РП видел
  // «окно не задано» без возможности его ввести — хотя именно от окна
  // зависит «успеваем / нет». Теперь поле есть в блоке бригады.
  //
  // Порядок: явный аргумент → патч → уже сохранённое в состоянии.
  let windowDays = null;
  if (b.window_days !== undefined) {
    const w = Number(b.window_days);
    windowDays = Number.isFinite(w) && w > 0 ? Math.round(w) : null;
    // Пишем в состояние: из него окно читают план, пересчёт и график.
    s.schedule_days = windowDays;
    s.schedule = Object.assign({}, s.schedule || {}, {
      days: windowDays,
      source: 'rp',
      mode: (s.schedule && s.schedule.mode) || null
    });
  } else if (Number(o.window_days) > 0) {
    windowDays = Math.round(Number(o.window_days));
  } else if (Number(s.schedule_days) > 0) {
    windowDays = Math.round(Number(s.schedule_days));
  }

  const preview = live.previewCrew({
    crew: roles,
    mh,
    shifts_per_day: shiftsPerDay,
    shift_hours: shiftHours,
    window_days: windowDays,
    // Окна заездов и дорога: вердикт по каждому заезду, а не по сумме
    // часов (19.11.2026). Из состояния, если не передали явно.
    windows: Array.isArray(b.windows) ? b.windows
      : (Array.isArray(s.crew && s.crew.windows) ? s.crew.windows : null),
    // Часы заездов берутся из position_ids — нужны позиции ДВ.
    positions: Array.isArray(s.positions) ? s.positions : null,
    trips: Number(b.trips) > 0 ? Number(b.trips)
      : (Number(s.trip_count) > 0 ? Number(s.trip_count) : null),
    // Только если реально задано. `undefined` = «не задано» → превью
    // возьмёт дефолт сметы (2+4), и два числа в карточке совпадут.
    // Явное значение из патча главнее состояния.
    road_days: Object.prototype.hasOwnProperty.call(b, 'road_days')
      ? Number(b.road_days)
      : (Number(s.road_days) > 0 ? Number(s.road_days) : undefined),
    mob_days: Object.prototype.hasOwnProperty.call(b, 'mob_days')
      ? Number(b.mob_days)
      : (Number(s.mob_days) > 0 ? Number(s.mob_days) : undefined)
  });

  s.crew = {
    source: 'rp',
    locked_by_rp: true,
    roles,
    // ── Состав ПО ЗАЕЗДАМ переживает правку общего состава (01.12.2026) ──
    // Эта функция пересобирает `crew` целиком. Раньше `visits` (бригада на
    // каждый выезд) при этом терялся: РП задавал «в марте 3 слесаря», потом
    // менял общий состав — и правка по заезду исчезала молча.
    visits: Array.isArray(b.visits) ? b.visits
      : (base && Array.isArray(base.visits) ? base.visits : []),
    shifts_per_day: shiftsPerDay,
    shift_hours: shiftHours,
    work_days: preview.work_days,
    h_net: preview.h_net,
    preview,
    updated_at: new Date().toISOString()
  };

  return { state: s, preview, warnings: errors.length ? errors : undefined };
}

/**
 * Правка графика заездов от РП (19.11.2026).
 *
 * ── Зачем ─────────────────────────────────────────────────────────────────
 * В ручном режиме Мимир не собирает заезды, а от их числа зависит дорога
 * и мобилизация в просчёте: без заездов смета считает ОДИН выезд и занижает
 * логистику. РП должен заводить периоды сам, не дожидаясь ИИ.
 *
 * ── Что меняется ──────────────────────────────────────────────────────────
 * Только `visit_plan` (+ зеркальные `visit_mode` / `trip_count`), которые
 * читают план просчёта и смета. Остальное состояние — как есть.
 *
 * @param {object} state — текущее состояние этапа
 * @param {object} patch — { visits?: Array, trip_count?: number, mode?: string }
 * @returns {{state:object, visit_plan:object}}
 */
function applyVisitPatch(state, patch) {
  const s = normalizeState(state);
  const b = (patch && typeof patch === 'object') ? patch : {};

  const prev = (s.visit_plan && typeof s.visit_plan === 'object') ? s.visit_plan : {};
  const prevVisits = Array.isArray(prev.visits) ? prev.visits : [];

  const normDate = (v) => {
    const raw = String(v || '').trim();
    // ── Форматы ввода (19.11.2026, F-7) ───────────────────────────────────
    // РП печатает «05.07.2027», а не ISO. Раньше `slice(0,10)` + проверка
    // `/^\d{4}-\d{2}-\d{2}$/` молча ОТБРАСЫВАЛА такой заезд: строка
    // исчезала целиком, будто её не вводили (нашёл верификатор).
    const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return iso[1] + '-' + iso[2] + '-' + iso[3];
    const dmy = raw.match(/^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{4})$/);
    if (dmy) {
      return dmy[3] + '-' + String(dmy[2]).padStart(2, '0') + '-' + String(dmy[1]).padStart(2, '0');
    }
    // «июль 2027» / «07.2027» — только начало периода, без числа.
    const mon = raw.match(/^(\d{1,2})[.\-/](\d{4})$/);
    if (mon) return mon[2] + '-' + String(mon[1]).padStart(2, '0') + '-01';
    return null;
  };

  // Список заездов: из патча либо прежний. Пустой массив — валидное
  // значение (РП удалил все заезды), поэтому проверяем именно `Array.isArray`.
  let visitsIn = Array.isArray(b.visits) ? b.visits : prevVisits;

  const visits = [];
  visitsIn.forEach((v, i) => {
    if (!v || typeof v !== 'object') return;
    const start = normDate(v.period_start || v.start);
    const end = normDate(v.period_end || v.end);
    // ── Строка без дат — это ещё не заезд, но и не мусор (01.12.2026) ───
    // Раньше заезд без хотя бы одной даты отбрасывался целиком. Из-за этого
    // кнопка «+ Добавить заезд» (создаёт пустую строку, даты вводятся полем)
    // визуально не работала: строка исчезала на первом же сохранении.
    // Оставляем её как черновик строки — считается она, только когда даты
    // заданы, но исчезать из карточки не должна.
    if (!start && !end) {
      const hasMarker = v.id != null || String(v.label || '').trim();
      if (!hasMarker) return;
      visits.push({
        id: String(v.id || ('v' + (i + 1))),
        label: String(v.label || ('Заезд ' + (i + 1))).slice(0, 80),
        period_start: null,
        period_end: null,
        work_days: null,
        person_hours: null,
        position_ids: Array.isArray(v.position_ids) ? v.position_ids : null
      });
      return;
    }
    const daysIn = Number(v.work_days);
    visits.push({
      id: String(v.id || ('v' + (i + 1))),
      label: String(v.label || ('Заезд ' + (i + 1))).slice(0, 80),
      period_start: start || end,
      period_end: end || start,
      work_days: Number.isFinite(daysIn) && daysIn > 0 ? Math.round(daysIn) : null,
      person_hours: Number(v.person_hours) > 0 ? Number(v.person_hours) : null,
      position_ids: Array.isArray(v.position_ids) ? v.position_ids : null
    });
  });

  // ── Заявленное число выездов не уменьшается (02.12.2026, FAIL 1) ───────
  // Здесь стояло: `b.trip_count` или `visits.length`. Кнопка «×» в Мимире
  // шлёт ТОЛЬКО `{ visits }`, поэтому удаление одной строки из «5 выездов»
  // давало 2 — и цена без НДС падала на 1 201 316 ₽ (дорога 120 → 48 чел·дн.).
  //
  // ── Но и расти оно обязано (дефект 04.12.2026) ─────────────────────────
  // Первая правка «не уменьшаем» сделала обратное: `Math.max(1, prev || len)`
  // навсегда фиксировал прежнее число. РП добавлял второй заезд — карточка
  // показывала два периода, а выездов оставалось 1, и дорога считалась по
  // одному выезду. Правильно: берём максимум из прежнего и фактического,
  // то есть удаление строки число выездов не роняет, а добавление — поднимает.
  const prevTrips = Number(prev.trip_count) > 0 ? Math.round(Number(prev.trip_count)) : 0;
  const patchTrips = Number(b.trip_count) > 0 ? Math.round(Number(b.trip_count)) : 0;
  const tripCount = Math.max(1, patchTrips || Math.max(prevTrips, visits.length));

  // ── Режим: решение РП главнее вывода из строк (дефект 04.12.2026) ──────
  // Здесь стояло `mode: visits.length > 1 ? 'visits' : 'continuous'`, и
  // явный `mode` из патча НЕ читался вовсе. РП говорил «работаем без
  // перерыва», Мимир отвечал «готово» — а в карточке оставался режим
  // «выездами», и дорога считалась по выездам. Молчаливая подмена решения
  // человека выводом из массива недопустима.
  //
  // Если режим задан явно — берём его. Иначе выводим по числу периодов:
  // один заезд — это работа без перерыва, несколько — выездами.
  const patchMode = ['visits', 'continuous'].includes(String(b.mode || ''))
    ? String(b.mode) : null;
  const derivedMode = visits.length > 1 ? 'visits'
    : (visits.length === 1 ? 'continuous' : 'unknown');

  s.visit_plan = {
    mode: patchMode || derivedMode,
    trip_count: tripCount,
    visits,
    unconfirmed: false,
    confirmed_by: 'rp',
    source: 'rp',
    updated_at: new Date().toISOString(),
    // Конфликты прежнего плана сохраняем: они про даты из документов,
    // а РП правил только периоды.
    conflicts: Array.isArray(prev.conflicts) ? prev.conflicts : []
  };
  s.visit_mode = s.visit_plan.mode;
  s.trip_count = tripCount;
  // Окно работ — из крайних дат заездов: оно нужно вердикту «успеваем».
  const starts = visits.map((v) => v.period_start).filter(Boolean).sort();
  const ends = visits.map((v) => v.period_end).filter(Boolean).sort();
  if (starts.length && ends.length) {
    s.period_start = starts[0];
    s.period_end = ends[ends.length - 1];
  } else if (!visits.length) {
    // ── Удалили ВСЕ заезды — окно тоже снимаем (19.11.2026, F-8) ────────
    // Раньше даты удалённых заездов оставались в состоянии: mode='visits',
    // period 05.07…20.12 — смета считала дорогу по несуществующему графику.
    s.period_start = null;
    s.period_end = null;
  }

  // ── Даты на строках ДВ (10.12.2026) ────────────────────────────────────
  // edit_visits раньше писал только visit_plan. Карточка анализа требует
  // period_start/period_end на каждой позиции — без зеркала «чат зелёный,
  // закрыть нельзя».
  propagateVisitDatesToPositions(s);

  return { state: s, visit_plan: s.visit_plan };
}

/** Готов ли этап к завершению: у всех позиций есть метод, объём и технология. */
function canFinishTech(state) {  const s = normalizeState(state);
  const bad = s.positions.filter((p) => p.needs_classification
    || !p.category_code || !isFinitePositive(p.volume) || !String(p.tech_equip || '').trim());
  return {
    ok: s.positions.length > 0 && bad.length === 0,
    blocked: bad.map((p) => ({ id: p.id, name: p.name, problems: p.problems || [] })),
    total: s.positions.length
  };
}

// ── План просчёта: люди, сроки, параллельность ──────────────────────────────

/**
 * Нормализует план просчёта.
 *
 * Сроки НЕ складываются последовательно: аппараты внутри одной параллельной
 * группы идут одновременно, поэтому сутки группы = максимум, а не сумма.
 * Источник каждой цифры обязателен — иначе РП не поймёт, откуда взялось.
 */
function normalizeCalcPlan(ai, opts) {
  const raw = ai && typeof ai === 'object' ? ai : {};
  const list = Array.isArray(raw.positions) ? raw.positions : [];
  const maxPosts = Math.max(1, Number(opts && opts.max_parallel_posts) || 2);

  // Индекс позиций ДВ: источник готовых человеко-часов. Ключ — id позиции
  // ДВ и её position_id (модель плана может вернуть любой из них).
  //
  // ── Позиции БЕЗ id (дефект 16.11.2026, 2127) ─────────────────────────
  // В ДВ 9 из 20 позиций пришли с `id: null` — модель плана не может их
  // связать, и часы считались заново «на глаз». Индексируем ещё и по
  // нормализованному названию: это единственный ключ, который есть всегда.
  const dvById = new Map();
  const dvByName = new Map();
  // Какие позиции ДВ уже отдали свои часы: одна позиция — один раз.
  const usedDvForMh = new Set();
  const normName = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 120);
  const dvSource = Array.isArray(opts && opts.dv_positions) ? opts.dv_positions : [];
  for (const dv of dvSource) {
    if (!dv) continue;
    if (dv.id != null) dvById.set(String(dv.id), dv);
    if (dv.position_id != null) dvById.set(String(dv.position_id), dv);
    const nk = normName(dv.name);
    if (nk && !dvByName.has(nk)) dvByName.set(nk, dv);
  }

  const positions = list.map((p, i) => {
    const people = Number(p.people) > 0 ? Number(p.people) : null;
    // ── Своя норма РП главнее справочной (требование РП 17.11.2026) ──────
    // РП может поставить «не 4 мин на трубку, а больше»: у конкретного
    // аппарата плотнее отложения или хуже доступ. Значение живёт в
    // `norm_override` позиции и при включённом флаге перекрывает и дни из
    // справочника, и дни, придуманные моделью плана.
    //
    // Помечаем `by_user`, чтобы обучение справочника такие позиции
    // пропускало: ручная правка не должна становиться «эталоном».
    const ov = p.norm_override && p.norm_override.enabled !== false ? p.norm_override : null;
    const ovDays = ov && Number(ov.work_days) > 0 ? Number(ov.work_days) : null;
    // Своя ТРУДОЁМКОСТЬ (чел·ч) — тоже правка РП. Раньше `norm_override`
    // понимал только сутки, и правка колонки «Чел·ч» в ведомости (18.11.2026)
    // не доходила до плана: сохранялась в состояние и игнорировалась.
    const ovMh = ov && Number(ov.mh) > 0 ? Number(ov.mh) : null;
    const days = ovDays != null
      ? ovDays
      : (Number(p.days) > 0 ? Number(p.days) : null);
    const source = ['norm', 'expert', 'analog', 'history'].includes(p.source) ? p.source : 'expert';
    // ── Часы из ДВ главнее оценки модели (дефект 16.11.2026, 2127) ──────
    // ДВ уже содержит посчитанные `mh` по норме. Модель плана, не видя их,
    // оценивала часы заново — на 2127 ДВ давала 17 485, а план 26 869.
    //
    // Связываем по position_id, id ИЛИ названию: в ДВ 9 из 20 позиций
    // пришли с `id: null`, и модель плана не могла их опознать.
    //
    // ВАЖНО: часы ДВ отдаём РОВНО ОДИН раз. Модель может разбить одну
    // позицию на несколько строк (по аппаратам) — тогда `p7` встречается
    // дважды, и Σ удваивалась (4200 + 4200). Отмечаем использованные.
    const keyId = String(p.position_id || p.id || '');
    let dvPos = dvById.get(keyId) || dvByName.get(normName(p.name)) || null;
    if (dvPos && usedDvForMh.has(dvPos)) dvPos = null;
    const dvMh = dvPos && Number(dvPos.mh) > 0 ? Number(dvPos.mh) : null;
    // ── Правка нормы ищется в ОБОИХ местах (19.11.2026) ────────────────
    // `norm_override` живёт в позиции ДВ (`dvPos`), а модель плана его не
    // передаёт — она знает только название и часы. Раньше `ovMh` читался
    // из `p`, то есть из позиции ПЛАНА, где поля нет: правка «не 4 мин на
    // трубку, а больше» сохранялась в состояние и молча игнорировалась.
    // Теперь берём из плана, а если там пусто — из ДВ.
    const ovSrc = (p.norm_override && typeof p.norm_override === 'object')
      ? p.norm_override
      : (dvPos && dvPos.norm_override && typeof dvPos.norm_override === 'object'
        ? dvPos.norm_override : null);
    const ovMhEff = ovSrc && ovSrc.enabled !== false && Number(ovSrc.mh) > 0
      ? Number(ovSrc.mh) : null;
    // Своя норма РП важнее часов из ДВ: он видел аппарат, а норма — нет.
    const mhFromDv = ovMhEff != null ? ovMhEff : (ovMh != null ? ovMh : dvMh);
    if (dvMh != null) usedDvForMh.add(dvPos);
    return {
      id: p.id || `c${i + 1}`,
      position_id: p.position_id || null,
      apparatus: p.apparatus || null,
      name: String(p.name || '').trim() || '(без названия)',
      people,
      days,
      mh: mhFromDv,
      shifts: Number(p.shifts) > 0 ? Number(p.shifts) : null,
      shift_hours: Number(p.shift_hours) > 0 ? Number(p.shift_hours) : null,
      // Признаки условий работ: определяют наблюдающего и спецроли.
      work_scope: p.work_scope || null,
      hazard: Array.isArray(p.hazard) ? p.hazard : null,
      // Описание работ: по нему crew-plan отличает химию от механики.
      // Без переноса этих полей «кислота с ингибитором» терялась, и химик
      // добавлялся только если реагент угадывался в НАЗВАНИИ позиции —
      // а названия бывают обезличенными («Поз. 108-С»).
      tech_equip: p.tech_equip || p.equipment_note || null,
      method_name: p.method_name || null,
      category_name: p.category_name || null,
      category_code: p.category_code || null,
      foul_type: p.foul_type || p.fouling || null,
      // Базис нормы: gross-норма уже содержит внутрисменные потери.
      // Без переноса флаг теряется, и потери вычитаются повторно.
      norm_basis: p.norm_basis || (p.norm && p.norm.norm_basis) || null,
      // Своя норма РП: переносим как есть, чтобы UI показал поле включённым,
      // а обучение справочника могло пропустить позицию (`by_user`).
      norm_override: ov || null,
      crew_locked: !!p.crew_locked,
      // Объекты — из них считаются ФРОНТЫ (сколько бригад встанет
      // одновременно). Без переноса fronts=1 на любой ведомости, бригада
      // одна, а срок складывается как сумма суток всех позиций (516 суток
      // на 621 позицию вместо реальных ~90).
      objects: Array.isArray(p.objects) ? p.objects : null,
      // Число объектов отдельным полем: массив — это состав, а сколько их
      // бывает числом от модели / objects_count. Без него fronts=1.
      objects_count: (() => {
        if (Array.isArray(p.objects)) {
          const q = p.objects.reduce((a, o) => a + (Number(o && o.qty) || 0), 0);
          return q > 0 ? q : p.objects.length;
        }
        if (Number(p.objects_count) > 0) return Number(p.objects_count);
        return Number(p.objects) > 0 ? Number(p.objects) : null;
      })(),
      parallel_group: p.parallel_group != null ? String(p.parallel_group) : '0',
      // ── Период позиции (дефект 14.11.2026) ─────────────────────────────
      // Без переноса периода в плане не было графика: все 623 позиции
      // приходили без дат, и срок считался одной формулой «mh / (люди ×
      // часы × смены)». На #2138 это дало 77 сут при реальных 12 месяцах
      // работ — ТКП ушло бы заказчику с неправдой.
      period: p.period != null ? String(p.period).trim() || null : null,
      period_start: p.period_start != null ? String(p.period_start).slice(0, 10) : null,
      period_end: p.period_end != null ? String(p.period_end).slice(0, 10) : null,
      equipment: Array.isArray(p.equipment) ? p.equipment : [],
      source,
      source_ref: p.source_ref || null,
      explain: String(p.explain || '').trim() || null,
      approved: !!p.approved,
      problems: [
        !people ? 'не указано число людей' : null,
        // Срок может быть задан через mh — тогда «не указан срок» не проблема.
        !days && !(Number(p.mh) > 0) ? 'не указан срок' : null,
        source === 'expert' && !String(p.explain || '').trim() ? 'экспертная оценка без обоснования' : null
      ].filter(Boolean)
    };
  });

  /**
   * Группы параллельности.
   *
   * Дефект 06.11: модель ставила 34 позиции в ОДНУ группу, а прежний код
   * трактовал группу как «одновременно» (срок = максимум). Выходило
   * «34 позиции за 3 суток силами 102 человек» — враньё: 102 это сумма
   * бригад по всем позициям, и одновременно они не работают.
   *
   * Правильная модель:
   *   • внутри группы работает ОДНА бригада и идёт ПОСЛЕДОВАТЕЛЬНО, поэтому
   *     срок группы = сумма суток её позиций;
   *   • группы идут ПАРАЛЛЕЛЬНО, поэтому срок плана = максимум по группам;
   *   • людей на объекте = не сумма по всем позициям, а сумма бригад
   *     одновременно работающих групп (пик).
   *
   * ГЛАВНОЕ — уложиться в срок заказчика. Когда модель поставила 41 позицию
   * в 5 бригад и вышло 184 суток, это неверный ответ: при 2–3 бригадах и
   * 41 позиции работы идут ПО ОЧЕРЕДИ, и срок считается от числа бригад,
   * а не от того, как модель разложила их по группам.
   *
   * Поэтому здесь считается минимально необходимый срок:
   *   1. Срок одной бригады = сумма суток всех позиций (все работы по очереди).
   *   2. Чтобы уложиться в окно заказчика, нужно
   *      бригад = ceil(срок одной бригады / окно), но не больше maxCrews.
   *   3. Итоговый срок = ceil(срок одной бригады / бригад) — то есть работы
   *      реально делятся между бригадами поровну и идут параллельно.
   * Людей на объекте = бригады × численность бригады (пик).
   *
   * Если и на максимуме бригад в окно не влезаем — срок честно остаётся
   * больше окна с предупреждением. Подгонять цифру нельзя.
   */
  // ── Трудоёмкость плана: люди × сутки ──────────────────────────────────────
  // Было: `totalCrewDays = Σ days` — то есть 10 позиций по 5 человек и по одним
  // суткам давали 10 «бригадо-суток» вместо 50 чел·суток. Срок и, как следствие,
  // себестоимость не зависели от того, сколько людей реально нужно.
  //
  // Теперь считаем в двух мерах:
  //   • personDays — человеко-сутки (people × days), реальный объём труда;
  //   • crewDays   — бригадо-сутки (days × бригад на позицию), из них срок.
  // Бригад на позицию = ceil(people / CREW_SIZE): если нужно 12 человек, это
  // три бригады по 5, а не одна, которая «растянется». Так и объём, и срок
  // растут от позиций, и малая бригада не даёт заниженный срок.
  const personDays = positions.reduce(
    (s, p) => s + Math.max(1, Number(p.people) || 1) * Math.max(0, Number(p.days) || 0),
    0
  );
  const windowDays = Number(opts && opts.window_days) > 0 ? Number(opts.window_days) : null;

  // ── Трудоёмкость из ТЗ: срок считаем по часам, а не по нормам ────────────
  // Часть заказчиков присылает не объёмы, а готовую норму: «зачистка 1800 мин»
  // = 30 чел·ч (тендер 2143 Hi Pro). Тогда справочник не нужен — норму дал
  // заказчик. Считаем срок и число бригад из этих часов (labor-plan), а
  // мастер/ИТР добавляем СВЕРХ фонда заказчика: его часы — только рабочие.
  //
  // Без этого модуля такой тендер давал work_days = null и просчёт не
  // создавался вовсе (найдено верификатором 09.11.2026).
  const laborPlan = require('./labor-plan');
  const laborHours = (() => {
    let sum = 0;
    for (const p of positions) {
      const unit = String(p.unit || '').toLowerCase();
      const vol = Number(p.volume) || 0;
      if (!(vol > 0)) continue;
      const hours = laborPlan.toLaborHours(vol, unit);
      if (hours > 0) sum += hours;
    }
    return sum;
  })();
  const laborSchedule = laborHours > 0
    ? laborPlan.planByLabor({
      laborHours,
      workers: Math.max(1, Number(opts && opts.workers) || 10),
      shiftHours: Number(opts && opts.shift_hours) || undefined,
      shiftsPerDay: Number(opts && opts.shifts_per_day) || undefined
    })
    : null;

  // ── Бригады и срок ────────────────────────────────────────────────────────
  // Раньше здесь было жёстко: состав «1 мастер + 4 слесаря», наблюдающий
  // «1 на бригаду», ОЗП определялся по слову «аппарат» — и АВО (наружная
  // чистка) ошибочно получал наблюдающего внутри. Теперь состав выводится
  // из crew-plan (роли, ОЗП 1:1, hazard), а срок — из schedule-model.
  const crewPlan = require('./crew-plan');
  const scheduleModel = require('./schedule-model');

  const CREW_SIZE = Math.max(2, Number(opts && opts.crew_size) || 5);
  const maxWorkersPerCrew = Math.max(1, CREW_SIZE - 1);
  const maxCrews = Math.max(2, Number(opts && opts.max_crews) || 6);
  const masterSpan = Math.max(1, Number(opts && opts.master_span) || 4);
  const observerRatio = Number(opts && opts.observer_ratio) > 0 ? Number(opts.observer_ratio) : 1;
  const duplierRatio = Number(opts && opts.duplier_ratio) > 0 ? Number(opts.duplier_ratio) : 1;

  // Бригадо-сутки: сколько бригад одновременно занято на позиции × её сутки.
  const crewDays = positions.reduce((s, p) => {
    const people = Math.max(1, Number(p.people) || 1);
    const days = Math.max(0, Number(p.days) || 0);
    return s + Math.ceil(people / CREW_SIZE) * days;
  }, 0);

  // ── Заезды: режим и число выездов ────────────────────────────────────────
  // Число бригад здесь БОЛЬШЕ НЕ СЧИТАЕТСЯ. Раньше тут жила эвристика
  // (crewDays > 90 → maxCrews), и она давала свой C, пока resolveSchedule —
  // свой. В итоге в плане было 30 человек по сроку и 15 по составу.
  // Теперь C = scheduleResolved.crews (ниже), а бригадо-сутки и срок
  // пересчитываются от него же.
  const visitsMode = String(opts && opts.visit_mode) === 'visits';
  const tripCountOpt = Number(opts && opts.trip_count) > 0 ? Math.round(Number(opts.trip_count)) : 1;


  // ── Состав бригад: роли выводятся из позиций, а не из константы ─────────
  // crew-plan знает про ОЗП (наблюдающий 1:1 к исполнителям ВНУТРИ аппарата),
  // газоопасные (дежурный снаружи), огневые (сварщик), реагенты (химик).
  // Раньше наблюдающий ставился «1 на бригаду», и 5 человек внутри ёмкости
  // оставались без второго наблюдающего — нарушение 902н.
  const crewSummary = crewPlan.summarizeCrew({
    positions: positions.map((p) => ({
      name: p.name,
      tech_equip: p.tech_equip,
      method_name: p.method_name,
      category_name: p.category_name,
      work_scope: p.work_scope,
      hazard: p.hazard,
      people: p.people,
      crew_locked: p.crew_locked,
      mh: p.mh
    })),
    crew_span: CREW_SIZE,
    master_span: masterSpan,
    // Часы продуктивной смены и режим — по ним состав для малых работ
    // (28 чел·ч не должны давать полное звено, дефект 15.11.2026).
    h_net: Number(opts && opts.h_net) || 8,
    shifts_per_day: Number(opts && opts.shifts_per_day) || 1,
    observer_ratio: observerRatio,
    duplier_ratio: duplierRatio
  });

  // Человеко-часы: если у позиции задано mh (норма дала готовые чел·часы),
  // берём его. Иначе считаем люди × сутки × часы смены.
  //
  // КРИТИЧНО: число смен ДОЛЖНО быть тем же, что пойдёт в resolveSchedule.
  // Раньше здесь стояло `p.shifts || 2`, а ниже — `shiftsFromPositions || 1`.
  // На одних данных man_hours считался по 24 ч/сутки (15 744), а срок — по
  // 12 ч/сутки: срок выходил вдвое длиннее, и Σqty в смете не совпадала с PS.
  // Теперь смены определяются ОДИН раз и используются в обоих местах.
  const shiftsFromPositions = positions.reduce((m, p) => Math.max(m, Number(p.shifts) || 0), 0);
  const shiftsPerDayOpt = Number(opts && opts.shifts_per_day) > 0
    ? Number(opts.shifts_per_day)
    : (shiftsFromPositions || 1);

  const manHours = (() => {
    // ── База часов — ДВ, а не оценка плана (дефект 16.11.2026, 2127) ──────
    // План организует работы, но НЕ создаёт их. Часы работ — факт из ДВ:
    // они посчитаны по норме от объёма. Модель плана, не видя часы у части
    // позиций, оценивала их как `people × days × 12` — на 2127 это дало
    // 32 451 чел·ч при реальных 13 450 в позициях и 17 485 в ДВ. Смета
    // брала эту оценку и получала 37 878 против 17 485 у заказчика.
    //
    // Правило: если ДВ содержит часы хотя бы у 60 % позиций — берём Σ по ДВ.
    // Это первичный факт, он не зависит от того, как модель разбила работы.
    // Если часов в ДВ почти нет (только объёмы без норм) — считаем по
    // составу, как раньше: другого источника нет.
    const dvList = Array.isArray(opts && opts.dv_positions) ? opts.dv_positions : [];
    // ── Правка нормы РП главнее часов ДВ (19.11.2026) ───────────────────
    // `norm_override.mh` — это «не 4 мин на трубку, а больше». Раньше здесь
    // суммировался только `p.mh` из ДВ, поэтому правка нормы НЕ меняла срок:
    // РП увеличивал норму, а система отвечала «ничего не изменилось».
    const mhOfDv = (p) => {
      const ov = p && p.norm_override && typeof p.norm_override === 'object'
        && p.norm_override.enabled !== false ? p.norm_override : null;
      if (ov && Number(ov.mh) > 0) return Number(ov.mh);
      const d = Number(p && p.mh);
      return d > 0 ? d : 0;
    };
    const dvWithMh = dvList.filter((p) => mhOfDv(p) > 0);
    const dvSum = dvWithMh.reduce((s, p) => s + mhOfDv(p), 0);
    const dvCoverage = dvList.length ? dvWithMh.length / dvList.length : 0;
    if (dvSum > 0 && dvCoverage >= 0.6) {
      return Math.round(dvSum * 100) / 100;
    }
    // Резерв: состав × сутки (прежнее поведение).
    return positions.reduce((s, p) => {
      const direct = Number(p.mh) || Number(p.labor_hours) || 0;
      if (direct > 0) return s + direct;
      const shifts = Number(p.shifts) > 0 ? Number(p.shifts) : shiftsPerDayOpt;
      return s + (p.people || 0) * (p.days || 0) * shifts * (p.shift_hours || 12);
    }, 0);
  })();

  // ── Срок по инварианту MH (расчётная модель v2) ──────────────────────────
  // Бригадо-сутки не видят главного: человеко-часы фиксированы, а срок
  // зависит от того, сколько людей работает ОДНОВРЕМЕННО и сколько смен.
  // resolveSchedule считает: work_days = MH / (crew_size × C × h_net × s).
  // В заездах работы последовательны: параллелить можно только по фронтам
  // (числу аппаратов), а не «виртуальными» бригадами.
  // Часы смены: из явного opts, иначе из позиций, иначе 12.
  // Раньше бралось только из opts: позиции с shift_hours=8 считались по 12,
  // и C выходил меньше нужного (занижали бригады и завышали срок).
  const shiftHoursFromPositions = positions.reduce((m, p) => Math.max(m, Number(p.shift_hours) || 0), 0);
  const shiftHoursOpt = Number(opts && opts.shift_hours) > 0
    ? Number(opts.shift_hours)
    : (shiftHoursFromPositions || 12);
  // Смены уже определены выше (shiftsPerDayOpt) — здесь только часы смены.
  // Фронты: сколько бригад может работать ОДНОВРЕМЕННО. Если объекты в
  // позициях не заданы, `fronts_known: false` — это НЕ «один аппарат»,
  // а «данных нет». Разница важна: при неизвестных фронтах окно заказчика
  // может увеличить число бригад, при известном одном аппарате — нет.
  // Фронты — сколько бригад работает ОДНОВРЕМЕННО. Считаем по СУММАРНОМУ
  // числу аппаратов во всех позициях, а не по длине массива `objects`.
  //
  // Дефект 12.11: `objects` у позиции — это ОПИСАНИЕ аппарата (обычно один
  // элемент: «{tag:'2104L', size:'Ø18 L=6090 N=899'}' )», и длина массива
  // давала fronts=1 на 621 позицию. Из-за этого бригада оставалась одна,
  // а срок складывался как сумма суток всех позиций (516 суток).
  // objects_count — когда массив objects потерян (скрипт передал число,
  // модель отдала count без состава). Без него fronts=1 на всей ведомости.
  const objectsTotal = positions.reduce((s, p) => {
    const objs = Array.isArray(p.objects) ? p.objects : [];
    const q = objs.reduce((acc, o) => acc + (Number(o && o.qty) || 0), 0);
    if (q > 0) return s + q;
    if (objs.length > 0) return s + objs.length;
    const cnt = Number(p.objects_count);
    if (cnt > 0) return s + cnt;
    // Число в поле objects (ошибка маппинга length→objects) тоже фронт.
    if (!Array.isArray(p.objects) && Number(p.objects) > 0) return s + Number(p.objects);
    return s;
  }, 0);
  const frontsExplicit = Number(opts && opts.fronts) > 0;
  const frontsResolved = scheduleModel.resolveFronts({
    objects: frontsExplicit ? Number(opts.fronts) : (objectsTotal || null),
    manual: Number(opts && opts.fronts_manual) || null
  });
  const frontsKnown = frontsExplicit || objectsTotal > 0 || Number(opts && opts.fronts_manual) > 0;

  // ── Базис нормы: передаётся из каталога, а не гадается ────────────────────
  // gross_12h (8 норм min_per_unit) уже содержит внутрисменные потери в
  // коэффициенте k_irv. Если вычесть их ЕЩЁ РАЗ, срок вырастет, а деньги
  // уедут. Защита была написана, но флаг никто не передавал — и она
  // оставалась мёртвой на реальном контуре.
  //
  // Берём базис по позициям: если у всех норм одинаковый — он и есть; если
  // разные — считаем «net_productive» (осторожнее: потери добавим), а
  // расхождение отмечаем, чтобы РП видел.
  const bases = positions
    .map((p) => p.norm_basis || (p.norm && p.norm.norm_basis))
    .filter(Boolean);
  const uniqBases = [...new Set(bases)];
  const normBasis = uniqBases.length === 1
    ? uniqBases[0]
    : (uniqBases.length === 0 ? ((opts && opts.norm_basis) || 'net_productive') : 'net_productive');
  const normBasisMixed = uniqBases.length > 1;

  // ── Численность для срока = ФАКТИЧЕСКАЯ бригада (дефект 16.11.2026) ─────
  // `crew_size` — это штатное звено (1 мастер + 4 слесаря = 5), но на объекте
  // работают ещё наблюдающие (ОЗП 1:1 внутри аппарата) и ПТО. На 2127 состав
  // 11 человек, а срок считался от 5: work_days = mh / (5 × 9,25 × 2) = 111
  // дней вместо 50. Смета брала этот срок и получала 21 562 чел·ч при
  // заказчике 8 717 — перерасход в 2,5 раза, то есть завышенные ФОТ и цена.
  //
  // Правило: срок делится на ВСЕХ, кто реально в смене. Спецроли (наблюдающий,
  // химик, ПТО) — это люди на объекте, их часы идут в те же сутки.
  //
  // ── Но: ИТР и мастер объём НЕ закрывают (18.11.2026) ────────────────────
  // Когда бригаду задал РП на анализе (`crew_override`), знаменатель берётся
  // ТОЛЬКО из производящих ролей. Иначе «убери слесаря» не удлиняет срок:
  // ИТР и мастер молча компенсируют убыль, и система никогда не скажет
  // «не успеваем» — ровно то, на что жаловался РП.
  const crewOverride = (opts && opts.crew_override && typeof opts.crew_override === 'object')
    ? opts.crew_override : null;
  const overrideRoles = crewOverride && Array.isArray(crewOverride.roles)
    ? crewOverride.roles : null;
  const overrideLive = overrideRoles ? require('./crew-plan-live') : null;
  const overrideCounts = overrideRoles
    ? overrideLive.countRoles(overrideRoles) : null;

  const peakOnSite = (overrideCounts && overrideCounts.direct > 0)
    // Состав РП: только руки на объёме.
    ? overrideCounts.direct
    : Math.max(
      CREW_SIZE,
      Number(crewSummary && crewSummary.people_shift_peak) || 0
    );  // След для РП: от какой численности посчитан срок. Без него нельзя понять,
  // почему 13 450 чел·ч дают 195 дней, а не 81.
  if (process.env.CREW_DEBUG === '1') {
    try {
      console.log('[plan] manHours=' + Math.round(manHours)
        + ' peakOnSite=' + peakOnSite
        + ' crew_size=' + CREW_SIZE
        + ' people_shift_peak=' + (crewSummary && crewSummary.people_shift_peak)
        + ' override_direct=' + (overrideCounts ? overrideCounts.direct : '-'));
    } catch (_) {}
  }

  const scheduleResolved = scheduleModel.resolveSchedule({
    mh: manHours,
    shift_hours: shiftHoursOpt,
    shifts_per_day: shiftsPerDayOpt,
    crew_size: peakOnSite,
    trips: Number(opts && opts.trip_count) || 1,
    mob_days: Number(opts && opts.mob_days) || 0,
    road_days: Number(opts && opts.road_days) || 0,
    window_days: windowDays,
    fronts: frontsResolved.fronts,
    fronts_known: frontsKnown,
    max_crews: maxCrews,
    available_crews: Number(opts && opts.available_crews) || null,
    // Состав задан РП → бригады не домножаем, нехватка идёт в shortfall.
    crews_locked: !!overrideRoles,
    norm_basis: normBasis
  });

// Срок от бригадо-суток остаётся как справочный (его сверяет work_days_check),
  // но считается от того же C, что и состав.
  const crewsForDays = Math.max(1, Number(scheduleResolved.crews) || 1);
  const rawDays = crewDays / crewsForDays;
  const workDays = Math.round(rawDays * 100) / 100;

  // Собираем состав по ролям: базовая бригада × число бригад + спецроли.
  const roleTotals = new Map();
  const addRole = (code, role, count, note) => {
    if (!(count > 0)) return;
    const cur = roleTotals.get(code) || { role_code: code, role, count: 0, shifts_per_day: null, note };
    cur.count += count;
    roleTotals.set(code, cur);
  };

  // ── Единственный источник числа бригад — resolveSchedule ────────────────
  // Было: состав считался по `crews` (эвристика бригадо-суток), а срок — по
  // C из resolveSchedule. На одном плане получалось 30 человек в сроке и
  // 15 в составе. Теперь C берётся ТОЛЬКО отсюда, и `crews` ниже равен ему.
  // Единственный источник числа бригад — resolveSchedule. Состав и срок
  // считаются от одного C, иначе в плане две разные численности.
  const crews = Math.max(1, Number(scheduleResolved.crews) || 1);
  const basePeak = crewSummary.base_people_peak || (CREW_SIZE - 1);
  // На бригаду: мастер + слесари. Мастеров считаем по master_span.
  const mastersPerCrew = Math.max(1, Math.ceil((basePeak - 1) / masterSpan));
  const workersPerCrew = Math.max(1, basePeak - mastersPerCrew);

  // ── Состав задан РП на анализе: он и есть источник истины ───────────────
  // Автоподбор (`summarizeCrew` + план тендера) — гипотеза. Если человек уже
  // расставил людей по ролям, спорить с ним нельзя: он видит объект.
  // Срок при этом посчитан от производящих (peakOnSite выше), поэтому
  // Σqty в смете останется согласованной с `work_days`.
  if (overrideRoles) {
    for (const r of overrideRoles) {
      const code = String((r && (r.role_code || r.code)) || '').toLowerCase();
      const cnt = Math.round(Number(r && r.count) || 0);
      if (!code || !(cnt > 0)) continue;
      const itrLike = code === 'itr' || code === 'safety';
      roleTotals.set(code, {
        role_code: code,
        role: String((r && r.role) || overrideLive.roleLabel(code)),
        count: cnt,
        shifts_per_day: itrLike ? 1 : (Number(r && r.shifts_per_day) > 0
          ? Number(r.shifts_per_day) : null),
        shifts_locked: itrLike ? true : undefined,
        note: 'состав РП'
      });
    }
  } else {
    addRole('itr', 'ИТР (РП)', 1, 'на все бригады');
    addRole('master', 'Мастер / бригадир', mastersPerCrew * crews, '');
    addRole('worker', 'Слесарь', workersPerCrew * crews, '');
  }

  // Спецроли — по признакам опасности, найденным в позициях.
  // При составе РП не добавляем: он уже решил, нужен ли химик и наблюдающий.
  // Иначе к его «4 слесаря» приезжали бы ещё наблюдающие «по признакам»,
  // и ФОТ рос бы вопреки правке.
  const specialPeak = new Map();
  if (!overrideRoles) {
    for (const plan of crewSummary.plans) {
      for (const r of plan.roles) {
        if (crewPlan.BASE_ROLES.includes(r.role_code)) continue;
        specialPeak.set(r.role_code, Math.max(specialPeak.get(r.role_code) || 0, r.count));
      }
    }
    for (const [code, count] of specialPeak) {
      addRole(code, crewPlan.ROLE_LABEL[code] || code, count, 'по признакам работ');
    }
  }

  // ── Уровень тендера: ИТР и ПТО ────────────────────────────────────────────
  // Это роли НА ОБЪЕКТ, а не в каждой бригаде: один ИТР на все бригады, ПТО
  // подключается на объёмных работах. Раньше вызывалось из normalizeCalcPlan
  // напрямую, при переходе на crew-plan вызов потерялся — и ПТО исчезло из
  // состава молча (нашёл верификатор). Возвращаем: без ПТО нет приёмки
  // скрытых работ, а это статья затрат.
  try {
    const tenderRoles = crewPlan.planTenderCrew({
      positions: positions.length,
      crews,
      pto_threshold: Number(opts && opts.pto_threshold) || 10
    });
    for (const tr of tenderRoles) {
      // ИТР уже добавлен выше как одна роль — не дублируем.
      if (tr.role_code === 'itr') continue;
      // При составе РП не добавляем ПТО «сверху»: человек сам решил,
      // кто на объекте. Иначе его правка тихо раздувается ФОТ.
      if (overrideRoles) continue;
      addRole(tr.role_code, crewPlan.ROLE_LABEL[tr.role_code] || tr.role_code, tr.count, tr.reason);
    }
  } catch (_) { /* расчёт состава не должен валить план */ }

  // Совместимость: прежние поля observer/chemist считались отдельно. Их
  // больше нет — роли уже в составе выше. Флаги оставляем для отчёта.
  const insideWork = crewSummary.inside_any;
  const chemWork = crewSummary.hazard.includes('chem');

  const crewRows = [...roleTotals.values()];
  // Раскладка по бригадам — для показа в техплане.
  const crewList = [];
  if (overrideRoles) {
    // Состав задан РП: раскладывать по «бригадам» нечего — показываем его
    // как одну группу с реальными людьми. Выдуманная раскладка по звеньям
    // дала бы в техплане не тот состав, который посчитан в смете.
    crewList.push(crewRows.map((r) => Object.assign({}, r, { note: 'состав РП' })));
  } else {
    for (let i = 1; i <= crews; i += 1) {
      const rows = [
        { role_code: 'master', role: 'Мастер / бригадир', count: mastersPerCrew, shifts_per_day: null, note: `бригада ${i}` },
        { role_code: 'worker', role: 'Слесарь', count: Math.max(1, basePeak - mastersPerCrew), shifts_per_day: null, note: `бригада ${i}` }
      ];
      for (const [code, count] of specialPeak) {
        rows.push({
          role_code: code,
          role: crewPlan.ROLE_LABEL[code] || code,
          count,
          shifts_per_day: null,
          note: `бригада ${i}`
        });
      }
      crewList.push(rows);
    }
  }

  const peopleTotal = crewRows.reduce((s, r) => s + (Number(r.count) || 0), 0);


  // Группы оставляем как есть — это раскладка модели по бригадам, полезна
  // для показа, но срок больше не выводится из неё.
  const groups = new Map();
  for (const p of positions) {
    const k = String(p.parallel_group ?? '0');
    groups.set(k, Math.round((groups.get(k) || 0) + (Number(p.days) || 0)));
  }


  const fitsWindow = !!windowDays && workDays <= windowDays;

  // ── Один срок на весь контур ──────────────────────────────────────────────
  // План и смета считали срок по-разному: план — по человеко-суткам позиций,
  // смета — по `params.work_days`, который приходил из настроек/модели. На
  // проде это давало два разных срока у одного тендера (2133: план 1440 ч,
  // смета 2016 ч — 40 % расхождения). Теперь срок плана фиксируется явно и
  // уходит в смету тем же значением: `schedule.work_days = params.work_days`.
  // ── Срок: инвариант MH применяется, только если суток НЕТ ────────────────
  // Если модель дала `days` по позиции, срок уже определён: days × бригад.
  // Пересчитывать его через человеко-часы нельзя — это двойной счёт и
  // перезапись расчёта модели. MH здесь работает как СВЕРКА: если два пути
  // расходятся больше чем на 15 %, РП должен это увидеть.
  //
  // Если `days` нет, а есть только объём (mh по норме), тогда инвариант —
  // единственный способ получить срок.
  const hasExplicitDays = positions.some((p) => Number(p.days) > 0);
  const mhWork = positions.reduce(
    (s, p) => s + (Number(p.people) || 0) * (Number(p.days) || 0) * (Number(p.shift_hours) || 12),
    0
  );
  const mhDays = scheduleResolved.work_days;

  let finalWorkDays;
  let workDaysSource;
  // ── Срок: ГРАФИК ЗАКАЗЧИКА главнее инварианта MH ──────────────────────────
  //
  // ── Две РАЗНЫЕ величины, которые нельзя путать (14.11.2026) ──────────────
  //   • КАЛЕНДАРНЫЙ срок — от первого периода до последнего. Это то, что
  //     обещают заказчику в ТКП. На #2138 — 365 сут (весь 2027 год).
  //   • ТРУДОСУТКИ — сколько суток бригады реально заняты работой. Это
  //     знаменатель ФОТ и проживания в смете. На #2138 — 77 сут при 24
  //     бригадах (169 372 чел-ч / 120 чел / 9.25 ч / 2 см).
  //
  // Раньше обе величины были одним `work_days`, и это ломалось с двух сторон:
  // подставляли 77 — в ТКП уходила неправда (работы идут год); подставляли
  // 365 — смета умножала ФОТ на год и получала 1.9 млрд вместо 383 млн.
  //
  // Теперь: `work_days` = трудосутки (для денег), `calendar_days` = срок
  // для ТКП. Обе величины живут в плане и не подменяют друг друга.
  const periodSchedule = (() => {
    try {
      const ps = require('./period-schedule');
      return ps.planByPeriods({
        positions: positions.map((p) => ({
          mh: p.mh,
          period: p.period,
          period_start: p.period_start,
          period_end: p.period_end,
          objects: p.objects,
          objects_count: p.objects_count
        })),
        h_net: scheduleResolved.h_net,
        shifts_per_day: scheduleResolved.shifts_per_day,
        shift_hours: scheduleResolved.shift_hours,
        // Численность — та же, от которой посчитан срок. Иначе график
        // заездов считает по штатному звену (5), а смета — по составу РП,
        // и `work_days` в двух местах расходятся (класс дефекта 07.11).
        crew_size: peakOnSite,
        max_crews: maxCrews
      });
    } catch (_) { return null; }
  })();
  // Календарный срок для ТКП — НЕ для денег.
  const calendarDays = periodSchedule && Number(periodSchedule.calendar_days) > 0
    ? Number(periodSchedule.calendar_days)
    : null;

  if (overrideRoles && Number(crewOverride.work_days) > 0) {
    // ── Срок задан РП на анализе (18.11.2026) ────────────────────────────
    // Это ровно то число, которое РП видел в карточке при правке бригады.
    // Брать здесь другой расчёт нельзя: превью показало бы 28 сут, а смета
    // посчитала бы 19 — и «выглядит ок» разошлось бы с деньгами молча.
    finalWorkDays = Math.max(scheduleModel.MIN_WORK_DAYS, Math.round(Number(crewOverride.work_days)));
    workDaysSource = 'crew_analysis';
  } else if (laborSchedule) {
    finalWorkDays = laborSchedule.days;
    workDaysSource = 'tz_labor_hours';
  } else if (mhDays != null && mhDays > 0) {
    // ПРИОРИТЕТ MH. Он единственный согласован с деньгами: смета считает
    // qty = work_days × смены × люди, и произведение должно давать ровно
    // человеко-часы из норм. Срок «по сумме суток позиций» (crew_days)
    // этого не гарантирует: на 621 позиции он давал 516 суток при MH,
    // рассчитанном на 86, и Σqty расходилась с MH на 69 %.
    //
    // `hasExplicitDays` больше не перебивает MH: модель часто ставит
    // days=1 «на глаз», а норма даёт точные часы. Расхождение фиксируется
    // в workDaysCheck, чтобы РП видел разницу, но срок берётся из MH.
    //
    // `hasExplicitDays` больше не перебивает MH: модель часто ставит
    // days=1 «на глаз», а норма даёт точные часы. Расхождение фиксируется
    // в workDaysCheck, чтобы РП видел разницу, но срок берётся из MH.
    finalWorkDays = mhDays;
    workDaysSource = 'mh_invariant';
  } else {
    // Ни нормы (MH), ни суток от модели нет: срок — от бригадо-суток, если
    // они есть. Пусто остаётся пустым: выдумывать срок нельзя.
    finalWorkDays = workDays || null;
    workDaysSource = 'crew_days';
  }

  // ── Инвариант чел·ч (диагностика, 19.11.2026) ──────────────────────────
  // Найдено на проде (2138, 169 372 чел·ч): делитель срока `peak_on_site`
  // = 10, а производящих в итоговом составе 25. Смета умножает 25 × срок,
  // и произведение не равно потребности: 7 650 чел·смен против 18 310
  // (−58%, ФОТ занижен).
  //
  // ВАЖНО: растягивать срок нельзя — на годовом контракте получилось бы
  // 733 сут при окне 365, а смета выросла бы с 246 до 558 млн. Это
  // физически невозможно и вдвое дороже.
  //
  // Правильно: при заданном окне увеличивать ЛЮДЕЙ, а не срок. Здесь
  // считаем, сколько людей нужно фактически — это число идёт в состав,
  // чтобы инвариант сошёлся БЕЗ удлинения срока.
  const DIRECT_CODES = ['worker', 'welder', 'assembler', 'insulator', 'chemist'];
  const directInCrew = crewRows
    .filter((r) => DIRECT_CODES.includes(String(r.role_code || '').toLowerCase()))
    .reduce((s, r) => s + (Number(r.count) || 0), 0);
  let invariantFix = null;
  if (directInCrew > 0 && Number(manHours) > 0) {
    const caps = scheduleModel.shiftCapacityForBasis({
      shift_hours: shiftHoursOpt,
      norm_basis: normBasis
    });
    const needShifts = manHours / caps.h_net;                  // чел·смен
    const haveShifts = directInCrew * (Number(finalWorkDays) || 0);
    if (haveShifts > 0) {
      const drift = Math.abs(haveShifts - needShifts) / needShifts;
      if (drift > 0.1) {
        // Сколько людей нужно, чтобы закрыть объём за ТОТ ЖЕ срок.
        const needPeople = Math.max(1, Math.ceil(needShifts / Math.max(1, Number(finalWorkDays))));
        invariantFix = {
          headcount_direct: directInCrew,
          needed_direct: needPeople,
          work_days: Number(finalWorkDays) || null,
          shifts_needed: Math.round(needShifts),
          shifts_have: Math.round(haveShifts),
          drift_pct: Math.round(drift * 1000) / 10,
          reason: 'состав не закрывает объём за срок'
        };
      }
    }
  }
  // Сверка двух путей — только когда оба дали число.
  let workDaysCheck = null;
  if (hasExplicitDays && mhDays != null && mhDays > 0 && workDays > 0) {
    const delta = Math.abs(workDays - mhDays) / workDays;
    workDaysCheck = {
      crew_days: workDays,
      mh_invariant: mhDays,
      delta_pct: Math.round(delta * 1000) / 10,
      diverged: delta > 0.15
    };
  }

  // Заезды: приоритет у РП/анализа — opts.trip_count (это ответ пользователя
  // или visit_plan), затем ответ модели, затем периоды позиций ДВ
  // (сентябрь ≠ декабрь). Раньше opts.trip_count применялся только к
  // work_days_per_trip, а сам trip_count брался из ответа модели: подтверждённые
  // РП 6 выездов превращались в 1, и дорога/проживание занижались в 6 раз
  // (дефект D1 верификатора 10.11.2026).
  const optTrips = Number(opts && opts.trip_count) > 0 ? Math.round(Number(opts.trip_count)) : 0;
  const modelTrips = Number(raw.trip_count) > 0 ? Math.round(Number(raw.trip_count)) : 0;
  const fromPositions = deriveVisitCount(
    (opts && opts.dv_positions) || list.map((p) => ({
      visit_id: p.visit_id, period: p.period, period_start: p.period_start, when: p.when
    }))
  );
  const tripCount = Math.max(1, optTrips || modelTrips || fromPositions || 1);
  // Сколько выездов в самих visits — если модель их перечислила, число берём
  // оттуда: пустой trip_count при 3 visits оставлял смету на одном выезде.
  const rawVisitsCount = Array.isArray(raw.visits)
    ? raw.visits.filter((v) => v && (v.id || v.period || v.label)).length : 0;
  // ── Число выездов не уменьшается (02.12.2026, FAIL 1 пятого раунда) ────
  // Здесь стояло: `rawVisitsCount > 0 ? rawVisitsCount : max(1, tripCount)`.
  // При «5 выездов, 1 строка» получалось 1, и дорога считалась за один
  // приезд. Канон D-402 (#2138) верен только для случая, когда
  // единственный заезд ЯВНО назван непрерывным — там 5 приездов из сжатого
  // ответа модели были ошибкой.
  //
  // Правило: заявленное число (`optTrips`/модель/позиции) главнее числа
  // строк. Исключение — «непрерывный»: один приезд.
  const soleRaw = (Array.isArray(raw.visits) && raw.visits.length === 1) ? raw.visits[0] : null;
  const soleLabel = String((soleRaw && (soleRaw.label || soleRaw.period)) || '').toLowerCase();
  const explicitlyContinuous = !!soleRaw && /непрерывн|сплошн|one continuous/.test(soleLabel);
  const finalTripCount = explicitlyContinuous
    ? 1
    : Math.max(1, tripCount, rawVisitsCount);
  // ── Заезды: ответ модели ИЛИ уже собранный visit_plan (19.11.2026) ─────
  // Раньше брали только `raw.visits` (ответ модели плана). Но на анализе
  // заезды уже собраны в `stage_state.visit_plan` — с датами, position_ids
  // и числом выездов. Без фолбэка план их не видел: `visits_work` выходил
  // пустым, и ФОТ считался по общей бригаде (на 2138 — занижение на 58%).
  const optsVisits = Array.isArray(opts && opts.visits) ? opts.visits
    : (Array.isArray(opts && opts.visit_plan && opts.visit_plan.visits)
      ? opts.visit_plan.visits : []);
  const visitsSrc = (Array.isArray(raw.visits) && raw.visits.length)
    ? raw.visits
    : optsVisits.filter((v) => v && (v.id || v.label || v.period_start));
  const visits = Array.isArray(visitsSrc)
    ? visitsSrc.filter((v) => v && (v.id || v.period || v.label || v.period_start)).map((v, i) => ({
      id: String(v.id || `v${i + 1}`).slice(0, 40),
      label: String(v.label || v.period || v.id || `Заезд ${i + 1}`).slice(0, 80),
      period_start: normalizeLooseDate(v.period_start || v.start),
      period_end: normalizeLooseDate(v.period_end || v.end),
      position_ids: Array.isArray(v.position_ids) ? v.position_ids.map(String) : [],
      // Часы заезда: из visit_plan, если уже посчитаны.
      mh: Number(v.mh) > 0 ? Number(v.mh) : null,
      person_hours: Number(v.person_hours) > 0 ? Number(v.person_hours) : null
    }))
    : [];

  // ── Трудосутки по заездам (P2, 12.11.2026) ──────────────────────────────
  // `work_days` — трудосутки ВСЕГО объёма при текущем C, и они же знаменатель
  // ФОТ и проживания в смете. Менять их на «сумму заездов» нельзя: при том же
  // C сумма даёт ту же цифру, а при другом — разваливает смету. Что РП
  // действительно нужно видеть — сколько трудосуток приходится на КАЖДЫЙ
  // выезд и влезает ли это в окно его периода.
  //
  // Делим по доле человеко-часов заезда от общего MH: Σ по заездам = итог,
  // расхождения только на округлении копеек.
  const visitDayShare = distributeWorkDaysByVisits({
    visits,
    positions,
    totalWorkDays: finalWorkDays,
    mobDays: Number(opts && opts.mob_days) || Number(raw.mob_days) || 0,
    roadDays: Number(opts && opts.road_days) || Number(raw.road_days) || 0,
    // Для расчёта людей по заездам: производительные часы, смены и размер бригады.
    hNet: scheduleResolved.h_net,
    shiftsPerDay: scheduleResolved.shifts_per_day,
    crewSize: CREW_SIZE,
    // Верхняя граница — вся численность смены. Больше не поедет никто.
    maxPeople: Math.max(1, Number(scheduleResolved.headcount_shift) || 0) || null,
    // Численность, от которой посчитан срок. При составе РП это производящие
    // (ИТР и мастер часы не закрывают), иначе — все, кто на объекте.
    peakOnSite
  });

  // ── Состав по каждому заезду (19.11.2026) ───────────────────────────────
  // Требование РП: «в январе нужно 2000 ч/час, а в феврале только 1000 —
  // людей нужно разное количество».
  //
  // Считаем для каждого заезда: сколько исполнителей нужно, чтобы закрыть
  // ЕГО часы за ЕГО окно, и прикладываем состав (слесарь, мастер, ИТР).
  // Смета берёт это как `visits_work[].crew` и считает ФОТ по фактическим
  // суткам заезда, а не по общей бригаде × весь срок.
  //
  // Если часы заезда неизвестны — состав не выдумываем: поле пустое, смета
  // падает на прежнюю формулу (совместимость со старыми расчётами).
  const visitsWithCrew = (() => {
    const src = Array.isArray(visitDayShare.perVisit) ? visitDayShare.perVisit : [];
    if (!src.length) return [];
    const hNetWork = scheduleResolved.h_net > 0 ? scheduleResolved.h_net : 9.25;
    const shiftsWork = scheduleResolved.shifts_per_day > 0 ? scheduleResolved.shifts_per_day : 1;
    const spanWork = Math.max(2, CREW_SIZE);
    // ── Бригада, заданная РП ПО ЗАЕЗДУ (01.12.2026) ──────────────────────
    // В состоянии анализа уже есть `crew.visits[]` с составом на каждый
    // выезд (`normalizeCrewState`), но просчёт его не видел: считал людей
    // из часов и подменял всё глобальным `crew_override`. РП расставлял
    // «в марте 3 слесаря, в апреле 5» — и получал одну бригаду на весь срок.
    //
    // Здесь ручной состав заезда главнее формулы: человек видит объект,
    // формула знает только объём и окно. Совпадение ищем сперва по id,
    // затем по метке, затем по индексу — у заездов из разных источников
    // id может отсутствовать.
    const manualVisits = (opts && opts.crew_by_visit && Array.isArray(opts.crew_by_visit.visits))
      ? opts.crew_by_visit.visits : [];
    const manualFor = (v, idx) => {
      if (!manualVisits.length) return null;
      const vid = v && v.id != null ? String(v.id) : null;
      let hit = vid ? manualVisits.find((m) => m && String(m.id) === vid) : null;
      if (!hit) {
        const lbl = String((v && (v.label || v.visit_label)) || '').trim();
        if (lbl) hit = manualVisits.find((m) => m && String(m.label || '').trim() === lbl);
      }
      // По индексу — только если ручной состав размечен явно по порядку
      // (иначе перестановка заездов приклеит чужую бригаду).
      if (!hit && manualVisits[idx] && manualVisits[idx].roles && !manualVisits[idx].id
        && !manualVisits[idx].label) hit = manualVisits[idx];
      return (hit && Array.isArray(hit.roles) && hit.roles.length) ? hit : null;
    };
    return src.map((v, idx) => {
      // Поле в `perVisit` называется `person_hours` — часы заезда.
      const wMh = Number(v.person_hours) > 0 ? Number(v.person_hours)
        : (Number(v.mh) > 0 ? Number(v.mh) : null);
      // ── Сутки заезда = ЕГО ОКНО, а не доля общего срока (19.11.2026) ──
      // `perVisit.work_days` — это доля трудосуточного срока (306 сут),
      // распределённая по часам. Для декабря выходило 137 сут, хотя
      // заезд длится 31. Из-за этого «сколько людей нужно» считалось от
      // выдуманного срока и давало 30 на всех заездах.
      // Правильно: заезд работает в своём окне; если объём не влезает,
      // добавляются люди, а не сутки.
      const winDays = calendarDaysOf(v.period_start, v.period_end);
      const wDays = winDays > 0 ? winDays
        : (Number(v.work_days) > 0 ? Number(v.work_days) : 0);
      // ── Ручной состав заезда главнее формулы (01.12.2026) ─────────────
      // Если РП задал людей на этот заезд, считаем по его составу: иначе
      // «3 слесаря в марте» превращались в 12 по объёму, и ФОТ спорил с
      // человеком. Часы и сутки при этом остаются фактическими, поэтому
      // смета не разъезжается: она умножает людей на сутки заезда.
      const manual = manualFor(v, idx);
      if (manual) {
        const mCrew = manual.roles.map((r) => {
          const code = String((r && (r.role_code || r.code)) || '').toLowerCase();
          const cnt = Math.round(Number(r && r.count) || 0);
          const itrLike = code === 'itr' || code === 'safety';
          return {
            role_code: code,
            role: String((r && r.role) || code),
            count: cnt,
            shifts_per_day: itrLike ? 1 : (Number(r && r.shifts_per_day) > 0
              ? Number(r.shifts_per_day) : null),
            shifts_locked: itrLike || r.shifts_locked === true ? true : undefined
          };
        }).filter((r) => r.role_code && r.count > 0);
        if (mCrew.length) {
          const producers = mCrew
            .filter((r) => !['itr', 'safety', 'pto'].includes(r.role_code))
            .reduce((s, r) => s + r.count, 0);
          // ── Люди заезда = его состав (01.12.2026) ────────────────────────
          // `people` идёт в дорогу и проживание. Раньше при ручном составе
          // там оставалась доля от объёма: ФОТ считался по 3 слесарям, а
          // дорога «везла» 12 человек — две разные цифры на одни работы.
          const onSite = mCrew.reduce((s, r) => s + r.count, 0);
          return Object.assign({}, v, {
            crew: mCrew,
            crew_source: 'rp',
            crew_locked: true,
            needed_people: producers,
            people: onSite > 0 ? onSite : (Number(v.people) > 0 ? Number(v.people) : null),
            work_days: wDays > 0 ? wDays : (Number(v.work_days) > 0 ? Number(v.work_days) : null),
            visit_work_days: wDays > 0 ? wDays : null,
            share_work_days: Number(v.work_days) > 0 ? Number(v.work_days) : null
          });
        }
      }
      if (!(wMh > 0) || !(wDays > 0)) {
        return Object.assign({}, v, { crew: null });
      }
      // Сколько исполнителей закрывает часы заезда за его сутки.
      const need = Math.max(1, Math.ceil(wMh / (wDays * shiftsWork * hNetWork)));
      // ── Потолок: физический, а не число бригад плана (19.11.2026) ────
      // Раньше здесь стояло `maxCrews × звено` = 6 × 5 = 30. Но `maxCrews`
      // относится к ПАРАЛЛЕЛЬНЫМ бригадам на одном фронте, а не к общему
      // числу людей на контракте. На 2138 декабрь требует 265 человек за
      // 31 сутки — кэп 30 их обрезал, и ФОТ снова занижался.
      // Берём потолок из настроек (`max_people`) либо большой запас.
      const capOpt = Number(opts && opts.max_people) > 0
        ? Number(opts.max_people)
        : 1000;
      const workers = Math.min(need, Math.max(30, capOpt));
      const masters = Math.max(1, Math.ceil(workers / Math.max(1, spanWork - 1)));
      const crew = [
        { role_code: 'worker', role: 'Слесарь', count: workers, shifts_per_day: null },
        { role_code: 'master', role: 'Мастер / бригадир', count: masters, shifts_per_day: null },
        // ИТР один на объект и всегда одна смена.
        { role_code: 'itr', role: 'ИТР (РП)', count: 1, shifts_per_day: 1, shifts_locked: true }
      ];
      // Спецроли из общего состава переносим как есть одну на заезд:
      // наблюдающий и химик нужны по признаку работ, а не по объёму.
      crewRows.forEach((r) => {
        const code = String(r.role_code || '').toLowerCase();
        if (['worker', 'master', 'itr'].includes(code)) return;
        if (!(Number(r.count) > 0)) return;
        crew.push({
          role_code: code,
          role: r.role || code,
          count: Number(r.count),
          shifts_per_day: r.shifts_locked ? Number(r.shifts_per_day) || 1 : null,
          shifts_locked: !!r.shifts_locked
        });
      });
      return Object.assign({}, v, {
        crew,
        needed_people: workers,
        // Сутки заезда = его окно (31 в январе, 28 в феврале), а не доля
        // общего срока. Смета умножает людей на ЭТО, чтобы ФОТ совпал
        // с фактическими часами заезда.
        work_days: wDays,
        visit_work_days: wDays,
        share_work_days: Number(v.work_days) > 0 ? Number(v.work_days) : null
      });
    });
  })();

  // ── Разрез по заездам обязан покрывать заявленное число выездов ────────
  // (02.12.2026, FAIL 2 пятого верификатора). Логистика в смете считает
  // дорогу/пайковые/проживание по `visits_work`, и `params.trip_count` в эти
  // формулы НЕ входит. Разрез строился только по строкам графика: «5 выездов,
  // 3 строки» давали дорогу 60 чел·дн вместо 100, цена без НДС ниже на
  // 963 270 ₽.
  //
  // Дополняем здесь, в единственном месте, где разрез рождается, — тогда
  // правило работает на ВСЕХ путях (закрытие анализа, patch-estimate,
  // клиентский движок получает уже полный разрез).
  //
  // Недостающие выезды получают людей и сутки среднего заезда: работа одна,
  // вопрос только в том, сколько раз бригада едет, — это число задал человек.
  const visitsWithCrewPadded = (() => {
    const src = Array.isArray(visitsWithCrew) ? visitsWithCrew : [];
    if (!src.length) return src;
    const want = Math.max(1, Math.round(Number(finalTripCount) || 1));
    const withPeople = src.filter((v) => Number(v.people) > 0);
    const withDays = src.filter((v) => Number(v.work_days) > 0);
    // ── Люди для выездов (02.12.2026) ────────────────────────────────────
    // Логистика читает `visits_work[].people` и при непустом разрезе
    // игнорирует `params.trip_count`. Поэтому КАЖДАЯ строка обязана знать
    // своих людей — иначе часть выездов «не везёт никого», и дорога
    // получается меньше, чем при меньшем числе выездов (замер: 3 → 48
    // чел·дн, 5 → 40).
    //
    // Если состав в разрезе есть — берём его как есть. Если нет — численность
    // смены: это те же люди, они едут в каждый выезд.
    const crewForTrip = Math.max(1, Number(scheduleResolved.headcount_shift)
      || Number(CREW_SIZE) || 1);
    const avgPeople = withPeople.length
      ? Math.max(1, Math.round(withPeople.reduce((s, v) => s + Number(v.people), 0) / withPeople.length))
      : crewForTrip;
    const avgDays = withDays.length
      ? Math.round((withDays.reduce((s, v) => s + Number(v.work_days), 0) / withDays.length) * 10) / 10
      : (finalWorkDays > 0 && finalTripCount > 0
        ? Math.round((finalWorkDays / finalTripCount) * 10) / 10
        : 0);
    // 1) реальные заезды без людей получают численность смены (не выдумка —
    //    это те же люди, что в графике);
    const filled = src.map((v) => {
      if (Number(v.people) > 0) return v;
      return Object.assign({}, v, {
        people: avgPeople,
        work_days: Number(v.work_days) > 0 ? v.work_days : avgDays
      });
    });
    if (filled.length >= want) return filled;
    // 2) недостающие выезды — новыми строками с теми же людьми и сутками.
    const out = filled.slice();
    while (out.length < want) {
      const k = out.length + 1;
      out.push({
        id: 'v' + k,
        label: 'Заезд ' + k,
        people: avgPeople,
        work_days: avgDays,
        crew: null,
        crew_source: null,
        padded: true
      });
    }
    return out;
  })();

  return {
    positions,
    // Срок по трудоёмкости заказчика главнее расчёта по позициям: если он дал
    // часы, значит норму уже посчитал он (тендер 2143 Hi Pro).
    //
    // ВАЖНО: `work_days` — ТРУДОСУТКИ (знаменатель ФОТ и проживания), НЕ
    // календарный срок. Календарный — в `calendar_days` ниже.
    work_days: finalWorkDays,
    // ── Календарный срок по графику заказчика (для ТКП) ──────────────────
    // От первого дня первого периода до последнего дня последнего. Это то,
    // что обещают заказчику. На #2138 — 365 сут (весь 2027 год).
    // НЕ использовать как множитель в смете: люди работают в окнах, а не
    // весь год подряд.
    calendar_days: calendarDays,
    calendar_start: periodSchedule ? periodSchedule.calendar_start : null,
    calendar_end: periodSchedule ? periodSchedule.calendar_end : null,
    periods_dated: periodSchedule ? periodSchedule.periods_dated : null,
    busy_days: periodSchedule ? periodSchedule.busy_days : null,
    // Срок в режиме заездов: работа идёт последовательно по выездам, поэтому
    // суммарный календарный срок = сутки работ + дорога/мобилизация на каждый
    // выезд. Без этого «6 заездов за 16 дней» физически невозможно.
    // Считаем честно и отдаём наружу: visits_mode_sequential объясняет, почему
    // срок больше, чем crewDays / crews.
    work_days_per_trip: visitDayShare.perTrip != null
      ? visitDayShare.perTrip
      : (visitsMode && tripCountOpt > 1
        ? Math.round((workDays / tripCountOpt) * 100) / 100
        : null),
    // Разрез по заездам: трудосутки, люди и проверка «влезает ли в окно».
    // Σ visit.work_days == work_days (расхождение только на округлении).
    visits_work: visitsWithCrewPadded,
    visits_work_total: visitDayShare.total,
    visit_window_check: visitDayShare.windowCheck,
    trips_sequential: visitsMode && tripCountOpt > 1,
    labor_hours: laborSchedule ? laborSchedule.labor_hours : null,
    labor_basis: laborSchedule
      ? 'трудоёмкость из ТЗ: ' + laborSchedule.note
      : null,
    road_days: Number(raw.road_days) > 0 ? Number(raw.road_days) : null,
    trip_count: finalTripCount,
    visits,
    people_total: peopleTotal || null,
    crews,
    crew_size: CREW_SIZE,
    // ── Расчётная модель v2: люди, смены, пик, потери ──────────────────────
    // Пик одновременно работающих людей — не сумма ролей, а смен × бригад.
    headcount_shift: scheduleResolved.headcount_shift,
    headcount_peak: scheduleResolved.headcount_peak,
    // От какой численности посчитан срок (см. `peakOnSite`).
    peak_on_site: peakOnSite,
    crew_from_analysis: !!overrideRoles,
    // Расхождение инварианта чел·ч: состав не закрывает объём за срок.
    // РП видит, сколько людей нужно фактически (19.11.2026).
    crew_invariant: invariantFix,
    shifts_per_day: scheduleResolved.shifts_per_day,
    shift_hours: scheduleResolved.shift_hours,
    h_net: scheduleResolved.h_net,
    loss_min: scheduleResolved.loss_min,
    ps: scheduleResolved.ps,
    fronts: frontsResolved.fronts,
    fronts_known: frontsKnown,
    fronts_source: frontsResolved.source,
    objects_total: objectsTotal,
    work_days_source: workDaysSource,
    // Сверка двух путей срока: если разошлись больше чем на 15 %, это
    // сигнал РП, а не повод молча перезаписать одно другим.
    work_days_check: workDaysCheck,
    schedule_warnings: scheduleResolved.warnings.concat(
      frontsResolved.warning ? [frontsResolved.warning] : [],
      // Ответ модели назвал больше выездов, чем перечислил заездов. Частый
      // случай: модель сжала список, а число приездов оставила. Дорогу и
      // проживание считаем по РЕАЛЬНЫМ заездам (иначе переплата), но
      // молчать нельзя — РП должен знать, что ответ сжатый.
      (Number(raw.trip_count) > 0 && rawVisitsCount > 0 && Math.round(Number(raw.trip_count)) !== finalTripCount)
        ? `ответ модели: выездов ${Math.round(Number(raw.trip_count))}, заездов перечислено ${rawVisitsCount} — `
          + `дорога и проживание посчитаны по ${finalTripCount}; уточните график`
        : null
    ).filter(Boolean),
    shortfall: scheduleResolved.shortfall,
    // Состав бригад целиком: кто именно нужен (мастер, слесари, ИТР,
    // наблюдающий, химик, ПТО). Это уходит в техплан и в смету.
    crew: crewRows,
    crew_breakdown: crewList,
    // `total_crew_days` — историческое имя, но смысл теперь бригадо-сутки:
    // от них считается срок (crewDays / число бригад). Человеко-сутки — отдельно.
    total_crew_days: Math.round(crewDays * 100) / 100,
    person_days: Math.round(personDays * 100) / 100,
    window_days: windowDays,
    fits_window: windowDays ? fitsWindow : null,
    // Сумма бригад по всем позициям — не «люди на объекте», а объём работ.
    crew_shifts_total: positions.reduce((s, p) => s + (p.people || 0), 0),
    man_hours: Math.round(manHours),
    groups: [...groups.entries()].map(([g, d]) => ({ group: g, days: d })),
    parallel_groups: groups.size,
    max_parallel_posts: maxPosts,
    warnings: [
      windowDays && !fitsWindow
        ? `в срок ${windowDays} сут не укладывается: нужно ${workDays} сут даже при ${crews} бригадах — требуется больше людей или сдвиг срока`
        : null,
      !windowDays
        ? 'срок заказчика не задан — бригады подобраны по объёму работ, проверьте график'
        : null,
      positions.some((p) => p.source === 'expert')
        ? 'часть сроков — экспертная оценка, не из справочника' : null
    ].filter(Boolean),
    blocked: positions.filter((p) => p.problems.length > 0).length,
    // ── Срок ПО ПЕРИОДАМ ────────────────────────────────────────────────────
    // Заказчик даёт окно на каждый период («март», «май-июнь»), поэтому
    // вопрос не «сколько лет на весь контракт», а «сколько бригад нужно
    // в марте». Работы в разных периодах идут параллельно, и общий срок
    // не равен сумме трудосуток, делённой на число бригад.
    //
    // Моdule считает: на каждый период — минимальное число бригад, которое
    // закрывает его окно; пик одновременной загрузки — по календарным
    // месяцам. Именно пик идёт в смету и МТР.
    // Срок ПО ПЕРИОДАМ: посчитан выше (periodSchedule), здесь отдаём как есть.
    by_periods: periodSchedule || { ok: false }
  };
}

/**
 * Сколько бригад МОЖНО поставить — из настроек.
 *
 * ── Почему не `max_parallel_posts` (дефект 14.11.2026) ────────────────────
 * `max_parallel_posts` = 2 — это сколько постов на ОДНОМ аппарате (два
 * гидромонитора на секцию). Использовать его как «сколько бригад есть
 * всего» неверно: на тендере с 700 аппаратами две бригады не закроют
 * мартовский список никогда.
 *
 * Отдельная настройка `max_crews` — организационный потолок людей.
 * Если её нет, считаем потолок от фронтов и разумного числа постов:
 * сколько бригад физически встанет на объект. Верхняя граница задаётся
 * `max_crews_hard` (по умолчанию 24 бригады = 120 человек).
 *
 * @param {object} globals — work_norm_globals
 * @returns {{max_crews:number, source:string, parallel_posts:number}}
 */
function resolveMaxCrews(globals) {
  const g = (globals && globals.map) || globals || {};
  const explicit = Number(g.max_crews);
  if (explicit > 0) {
    return { max_crews: Math.round(explicit), source: 'settings.max_crews', parallel_posts: Number(g.max_parallel_posts) || 2 };
  }
  const hard = Number(g.max_crews_hard) > 0 ? Number(g.max_crews_hard) : 24;
  return {
    max_crews: Math.round(hard),
    source: 'default.max_crews_hard',
    parallel_posts: Number(g.max_parallel_posts) || 2
  };
}

/** Проверка окна дат: влезает ли план в календарь тендера. */
function checkDateWindow(plan, windowDays) {
  const w = Number(plan && plan.work_days) || 0;
  const road = Number(plan && plan.road_days) || 0;
  const n = Number(windowDays);
  if (!(n > 0)) return { ok: true, checked: false, reason: 'окно дат не задано' };
  const total = w + road;
  return {
    ok: total <= n,
    checked: true,
    required: total,
    available: n,
    message: total <= n
      ? `план ${total} сут влезает в ${n} кал. дней`
      : `план ${total} сут НЕ влезает в ${n} кал. дней (перерасход ${Math.round((total - n) * 100) / 100})`
  };
}

/**
 * Вопросы для звонка клиенту на основе ТЗ.
 *
 * Требование заказчика: анализ должен сам напомнить позвонить и подсказать,
 * что спросить — не общими словами, а по конкретному ТЗ (объёмы, доступы, сроки).
 * Если телефона в ТЗ нет — честно показываем «телефон не указан».
 */
function callQuestionsFromDv(dv, ctx) {
  const out = [];
  const c = ctx || {};
  const positions = (dv && dv.positions) || [];

  // ── Массовое отсутствие объёмов — ОДИН вопрос, не 600 (16.11.2026) ─────
  // Реестр заявок (2159) — 204 позиции без количеств: объёмы придут
  // ведомостями дефектов по каждой заявке. Прежний цикл давал по три вопроса
  // на позицию («уточнить объём», «каким способом», «насколько сильное
  // загрязнение»), и в лимит 10 попадали три первых аппарата из двухсот.
  // ТО получал бессмысленный список и не понимал, что нужно на самом деле.
  //
  // Правило: если объёма нет у большинства позиций — это не «забыли цифру»,
  // а другой тип документа. Просим ВЕДОМОСТЬ, а не пофакторные уточнения.
  const noVol = positions.filter((p) => !isFinitePositive(p.volume));
  const massNoVol = positions.length >= 5 && noVol.length / positions.length >= 0.6;
  if (massNoVol) {
    out.push(`В документах нет объёмов по ${noVol.length} из ${positions.length} позиций. `
      + 'Пришлите ведомость объёмов или дефектную ведомость по этим работам — '
      + 'в ней достаточно наименования, количества и единицы измерения.');
    out.push('Если объёмы определяются заявками в течение срока (рамочный договор), '
      + 'подтвердите это и укажите плановое количество заявок или ориентировочный объём за год.');
    // Дальше — только общие вопросы по организации, без разбора по позициям.
    for (const p of positions) {
      if (p.needs_classification && !p.method_code) {
        out.push(`Каким способом выполнять работы — от этого зависит срок и цена? `
          + `Например: «${String(p.name).slice(0, 60)}».`);
        break;
      }
    }
  } else {
    for (const p of positions) {
      const isService = String(p.category_code || '') === 'service';
      if (!isFinitePositive(p.volume)) {
        out.push(`Уточнить объём по позиции «${p.name}»: сколько именно (единица — ${p.unit || 'не указана'})?`);
      }
      // Обследование/дефектовка — услуга, а не очистка: спрашивать «каким
      // способом чистить» и «насколько сильное загрязнение» бессмысленно,
      // РП видел бы вопрос, на который нет ответа по существу работы.
      if (isService) continue;
      if (p.needs_classification || !p.method_code) {
        out.push(`Каким способом чистить «${p.name}» — химия, гидродинамика или механика? От этого зависит срок и цена.`);
      }
      if (!p.fouling) {
        out.push(`Насколько сильное загрязнение у «${p.name}» — рыхлое, среднее или плотное (камень, накипь)?`);
      }
    }
  }

  // ── Вопросы только о том, чего НЕТ в документах (дефект 17.11.2026) ─────
  // Раньше пять вопросов про наряд-допуск, воду, слив раствора и подрядчика
  // добавлялись БЕЗУСЛОВНО, хотя у тендера 2172 есть 37 580 символов
  // документов, где всё это расписано. РП получал «глупые вопросы» и был
  // прав: спрашивать надо только то, чего в ТЗ действительно нет.
  //
  // Проверяем по тексту: если тема раскрыта — вопрос не задаём. Если текста
  // нет вовсе (документы не распознаны) — вопросы остаются, иначе РП
  // останется без единственного способа узнать условия.
  const hasAnswers = (re) => {
    const src = String(c.tz_text || '');
    if (src.trim().length < 200) return false; // документов нет — спрашиваем
    return re.test(src);
  };

  // Дата работ: поля пусты, но период может быть в тексте ТЗ. У 2172 там
  // прямо написано «с 05.04.2027 по 30.04.2027» — спрашивать об этом нельзя.
  if (!c.start_date || !c.end_date) {
    const dateInText = hasAnswers(
      /\d{1,2}[.\-/]\d{1,2}[.\-/]\d{2,4}[\s\S]{0,40}?(?:по|до|—|-)\s*\d{1,2}[.\-/]\d{1,2}[.\-/]\d{2,4}/i
    ) || hasAnswers(/(?:остановк|ремонт|работ)[\s\S]{0,160}(?:апрел|май|июн|июл|август|сентябр|октябр|ноябр|декабр|январ|феврал|март)[а-яё]*\s*\d{4}/i);
    if (!dateInText) {
      out.push('В какие даты можно работать и есть ли ограничение по остановке оборудования?');
    }
  }

  if (!hasAnswers(/наряд[\s-]?допуск|допускн\w*\s+удостовер|аттестац\w*\s+по\s+(?:пб|охране)/i)) {
    out.push('Нужен ли наряд-допуск и кто его оформляет — мы или заказчик? Есть ли требования по допускам (высота, газ, НАКС)?');
  }
  if (!hasAnswers(/(?:воду|водоснабжен|электроэнерг|электроснабжен|питани\w*\s+от\s+сети)[^.\n]{0,120}(?:предоставл|обеспеч|подключ)/i)) {
    out.push('Кто предоставляет воду, электроэнергию и место под ёмкости для сточных вод?');
  }
  // ВАЖНО: `\w` в JS — это [A-Za-z0-9_], кириллицу он НЕ берёт. Первая версия
  // фильтра использовала `отработанн\w*` и не срабатывала на «отработанный»:
  // `\w*` цеплял пустоту, а `\s+` спотыкался на «ый». Отсюда один «глупый»
  // вопрос оставался даже при полностью раскрытом ТЗ.
  if (!hasAnswers(/(?:отработанн[а-яё]*\s+(?:раствор|вод)|сточн[а-яё]*\s+вод)[\s\S]{0,200}(?:нейтрализ|вывоз|утилиз|слив|сброс)/i)
    && !hasAnswers(/(?:нейтрализ|вывоз|утилиз|слив|сброс)[а-яё]*[\s\S]{0,120}(?:раствор|сточн[а-яё]*\s+вод)/i)) {
    out.push('Куда сливать отработанный раствор — есть ли у заказчика нейтрализация или вывоз?');
  }
  if (!hasAnswers(/(?:подрядчик|исполнител[а-яё]*\s+(?:в\s+настоящее\s+время|сейчас)|текущ[а-яё]*\s+подрядчик|силами\s+(?:заказчика|подрядчика))/i)) {
    out.push('Есть ли постоянный подрядчик на этих работах и по какой цене он работает сейчас?');
  }

  const questions = Array.isArray(dv && dv.questions_for_customer) ? dv.questions_for_customer : [];
  for (const q of questions) {
    const t = String(q || '').trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 10);
}

/** Контакт заказчика из ТЗ: телефон, имя, окно звонка. */
function extractContact(text) {
  const src = String(text || '');
  // Телефон: только явные форматы, не любые цифры из текста.
  const phoneMatch = src.match(
    /(?:\+7|8)[\s\-(]{0,2}\d{3}[\s\-)]{0,2}\d{3}[\s\-]?\d{2}[\s\-]?\d{2}/
  );
  const nameMatch = src.match(
    /(?:контактное лицо|контакт|представитель заказчика|главный инженер|механик|мастер|начальник)[:\s]+([А-ЯЁ][а-яё]+(?:\s+[А-ЯЁ][а-яё]+){1,2})/i
  );
  // Окно звонка: только если рядом есть время или дни недели, иначе не выдумываем.
  const windowMatch = src.match(
    /(?:звонить|при[её]м звонков|связь)[^\n.]{0,50}(?:\d{1,2}[:\-]\d{2}|с\s*\d{1,2}\s*до\s*\d{1,2}|пн|вт|ср|чт|пт)/i
  );
  return {
    phone: phoneMatch ? phoneMatch[0].replace(/\s+/g, ' ').trim() : null,
    name: nameMatch ? nameMatch[1].trim() : null,
    window: windowMatch ? windowMatch[0].trim().slice(0, 80) : null
  };
}

// ── Работа с БД ─────────────────────────────────────────────────────────────

async function loadStage(db, sessionUid) {
  const { rows } = await db.query(
    `SELECT session_uid, tender_id, stage, stage_state, stage_version, estimate_draft
       FROM tkp_quick_sessions WHERE session_uid = $1`,
    [sessionUid]
  );
  if (!rows[0]) {
    const err = new Error('Сессия не найдена');
    err.statusCode = 404;
    throw err;
  }
  const r = rows[0];
  const state = normalizeState(r.stage_state);

  // Дозаполнение доказательства объёма для сессий, сохранённых ДО 07.11.2026:
  // тогда полей volume_source/volume_proof ещё не было, и РП видел цифру
  // без указания источника. Пересчитываем на чтении — перегонять анализ
  // всех тендеров ради этого не нужно.
  if (Array.isArray(state.positions)) {
    // ── Счётчик для гарантии уникальности id при дозаполнении ────────────
    // Считаем один раз по всему массиву: иначе две позиции могли получить
    // одинаковый `doc-1` и снова слипнуться для интерфейса.
    const usedIds = new Set();
    for (const p of state.positions) {
      if (p && p.id != null && String(p.id).trim()) usedIds.add(String(p.id).trim());
    }
    let fillSeq = 0;

    for (const p of state.positions) {
      if (p.volume_source == null) p.volume_source = normalizeVolumeSource(p);
      if (p.volume_proof == null) p.volume_proof = buildVolumeProof(p);
      if (p.confidence == null && p.conf_legacy != null) p.confidence = normalizeConfidence(p.conf_legacy);

      // ── Достройка id для позиций, сохранённых ДО 07.12.2026 ────────────
      // Жалоба Дениса: «Мимир отчитался, что заполнил, а карточка пустая».
      // Причина — в БД лежали 23 позиции с `id: null` (путь «документ →
      // позиции» присваивал `p.id = m.id || null`). Интерфейс привязывает
      // строку к id: без него таблица объёмов рисуется пустой, хотя данные
      // есть. Новый разбор уже исправлен, но УЖЕ СОХРАНЁННЫЕ карточки
      // остались пустыми — их надо вылечить на чтении, как это сделано для
      // volume_source и method_code.
      //
      // id присваиваем ТОЛЬКО когда его нет: выбор и нумерация существующих
      // позиций неприкосновенны.
      if (p.id == null || !String(p.id).trim()) {
        // Номер для человека — порядковый в ведомости: p1, p2, …
        // `source_row_no` пробовали как основу, но оттуда получается
        // `row-__1_3` (номер приложения + строка): нечитаемо в карточке.
        // Порядковый номер короче и не сталкивается: занятые уже в usedIds,
        // а суффикс добавляется только при реальном совпадении.
        let candidate = 'p' + (fillSeq + 1);
        if (usedIds.has(candidate)) {
          let n = 2;
          while (usedIds.has(candidate + '-' + n)) n += 1;
          candidate = candidate + '-' + n;
        }
        usedIds.add(candidate);
        p.id = candidate;
        p.id_backfilled = true;      // РП увидит, что id достроен
      }
      fillSeq += 1;

      // ── Достройка категории для позиций-тегов (07.12.2026) ─────────────
      // Позиция «СО 2203» (только тег) оставалась без категории, а норма
      // считается только при её наличии. Такие строки есть в уже
      // сохранённых карточках, поэтому подбираем и на чтении. Правило
      // узкое (`guessCategory`): нет признаков — остаётся null.
      if (!String(p.category_code || '').trim()) {
        try {
          const g = guessCategory(p);
          if (g && g.category_code) {
            p.category_code = g.category_code;
            p.category_guessed = true;
            if (!String(p.method_code || '').trim() && g.method_code) {
              p.method_code = g.method_code;
              p.method_guessed = true;
            }
          }
        } catch (_) { /* правило не сработало — честно без категории */ }
      }

      // ── Снять флаг «выберите вид работ», если категория ЕСТЬ ────────────
      // Жалоба Дениса 07.12.2026: карточка пустая. В базе у 22 позиций
      // остался `needs_classification: true` с прежнего разбора, когда
      // категорию не определили. Фронт по этому флагу рисует
      // «выберите вид работ» и считает позицию заблокированной — таблица
      // выглядит незаполненной, хотя объёмы на месте.
      //
      // Флаг — это признак ОТСУТСТВИЯ категории, а не решение человека.
      // Раз категория теперь определена, держать его нельзя.
      if (String(p.category_code || '').trim() && p.needs_classification === true) {
        p.needs_classification = false;
        p.classification_backfilled = true;
      }

      // ── Достройка метода для позиций, сохранённых ДО 04.12.2026 (F-5) ──
      // `guessMethodForCategory` работает только в `normalizeDv`, то есть на
      // новом разборе. Позиции, уже лежащие в БД с `category_code='tubes'`
      // и пустым `method_code`, метода не получали НИКОГДА: норма живёт на
      // паре «категория+метод», и такие строки уходили в смету без часов.
      // Достраиваем на чтении — перегонять разбор всех тендеров не нужно.
      //
      // Метод дописываем ТОЛЬКО когда его нет: выбор РП неприкосновенен.
      if (!String(p.method_code || '').trim() && String(p.category_code || '').trim()) {
        const deduced = guessMethodForCategory(p, String(p.category_code));
        if (deduced) p.method_code = deduced.method_code;
      }
    }
  }

  // ── Досчёт часов для сохранённых карточек (07.12.2026) ────────────────
  // Жалоба Дениса: «Мимир отчитался, что заполнил, а карточка пустая».
  //
  // Часы (`mh`) считаются ТОЛЬКО в разборе (`analyze-runner`). Если позиция
  // получила категорию и метод позже — при достройке на чтении или после
  // правки в карточке — норма для неё уже не считалась, и ячейка «часы»
  // оставалась пустой. На тендере 2230 таких было 23 из 44.
  //
  // Досчитываем тем же путём, что разбор. Это чтение: результат живёт в
  // возвращаемом состоянии и НЕ пишется в БД (saveStage сюда не зовём),
  // поэтому версия не растёт и оптимистичный замок не ломается.
  //
  // Ошибка досчёта не роняет загрузку карточки: справочник может быть
  // недоступен, но объёмы РП должен увидеть в любом случае.
  await backfillMissingHours(db, state);

  return {
    session_uid: r.session_uid,
    tender_id: r.tender_id,
    stage: r.stage || 'intake',
    state,
    // Черновик сметы нужен откату: `run_calc`/`edit_finance` пишут деньги
    // мимо `stage_state`, и без этого поля «верни как было» их не вернёт.
    estimate_draft: r.estimate_draft == null ? null : r.estimate_draft,
    version: Number(r.stage_version) || 0
  };
}

/**
 * Досчитать часы позициям, у которых их нет, но есть категория и метод.
 *
 * Тот же конвейер, что в `analyze-runner`: `inputsForPosition` → `previewCalc`.
 * Ничего не выдумывает — если норма не нашлась, оставляет `norm.error` с
 * причиной, и РП видит, чего не хватает (Ø, длина трубки, объём контура).
 *
 * @param {object} db
 * @param {object} state — нормализованное состояние (мутируется)
 */
async function backfillMissingHours(db, state) {
  const positions = Array.isArray(state && state.positions) ? state.positions : [];
  if (!positions.length) return;

  // Кандидаты: нет часов, но есть чем считать. Если таких нет — выходим
  // сразу, без загрузки справочника (частый случай на каждом чтении).
  const need = positions.filter((p) => p
    && !(Number(p.mh) > 0)
    && String(p.category_code || '').trim()
    && String(p.method_code || '').trim());
  if (!need.length) return;

  let workNorms;
  let normInputs;
  try {
    workNorms = require('./work-norms');
    normInputs = require('./norm-inputs');
  } catch (_) { return; }

  let catalog = null;
  try {
    const cat = await workNorms.loadCatalog(db);
    catalog = Array.isArray(cat) ? { categories: [], rates: cat }
      : (cat || { categories: [], rates: [] });
  } catch (_) { return; }

  for (const p of need) {
    try {
      // ── Метод вне справочника — не метод (07.12.2026) ─────────────────
      // У позиции «Т 55 …» модель назвала метод `hydro`, а в категории
      // `tubes` есть только gdo/gmo/chem. С несуществующим методом
      // `previewCalc` не находит норму и отвечает «объёмы в другой
      // единице» — причина верная, но не та, и РП не понимает, что делать.
      // Сверяем с каталогом и подбираем по названию.
      try {
        const catRow = (catalog && Array.isArray(catalog.categories))
          ? catalog.categories.find((c) => c && c.code === p.category_code) : null;
        let methods = (catRow && catRow.methods_json) || [];
        if (typeof methods === 'string') {
          try { methods = JSON.parse(methods) || []; } catch (_) { methods = []; }
        }
        const valid = Array.isArray(methods)
          ? methods.map((x) => String((x && x.code) || '')).filter(Boolean) : [];
        if (valid.length && valid.indexOf(String(p.method_code)) < 0) {
          const bad = String(p.method_code);
          const gm = guessMethodForCategory(p, p.category_code);
          p.method_code = (gm && gm.method_code) || null;
          p.method_replaced_from = bad;
          p.method_guessed = !!p.method_code;
          if (!p.method_code) {
            p.norm = { error: 'метод «' + bad + '» не из справочника, подобрать не удалось — выберите вручную', needs_input: true };
            continue;
          }
        }
      } catch (_) { /* каталог не разобрался — пробуем как есть */ }

      const inputs = normInputs.inputsForPosition(p, catalog);
      if (!inputs || !Object.keys(inputs).length) continue;
      const pv = await workNorms.previewCalc(db, {
        category_code: p.category_code,
        method_code: p.method_code,
        inputs,
        fouling: p.fouling || 'medium'
      });
      if (!pv || pv.error) {
        // Честно: причина остаётся в позиции, карточка покажет её в подсказке.
        p.norm = { error: String((pv && pv.error) || 'норма не ответила'), needs_input: true };
        continue;
      }
      const crew = pv.crew || {};
      const people = (Number(crew.master) || 0) + (Number(crew.exec) || 0);
      const wd = Number(pv.results && pv.results.work_days);
      const mh = Number(pv.results && pv.results.man_hours);
      p.norm = {
        code: pv.rate && pv.rate.code,
        work_days: wd > 0 ? wd : null,
        crew,
        trace: pv.trace,
        fallback: !!pv.fallback,
        hours_backfilled: true          // пометка: досчитано при чтении
      };
      if (wd > 0) p.days = Math.round(wd * 100) / 100;
      if (people > 0) p.people = people;
      if (mh > 0) p.mh = Math.round(mh * 100) / 100;
      p.source = pv.fallback ? 'expert' : 'norm';
      if (pv.rate && pv.rate.code) p.source_ref = String(pv.rate.code);
    } catch (_) {
      // Одна позиция не должна ломать открытие карточки.
    }
  }
}

/**
 * Сохраняет состояние этапа. `expectedVersion` — optimistic lock:
 * две вкладки не затрут правки друг друга (несовпадение → 409).
 *
 * ── `undo` — снимок для «верни как было» (05.12.2026) ──────────────────
 * Снимок кладётся ЗДЕСЬ, в том же UPDATE, что и сама запись. Почему так,
 * а не «перед вызовом хендлера» (как было сначала):
 *
 *   • Атомарность. Внешний снимок делал отдельную запись: она проходила,
 *     даже когда основная правка отвергалась, и в истории откатов
 *     появлялся шаг, которого не было. РП жал «верни как было» и терял
 *     реальную правку.
 *   • Деньги. `run_calc` и `edit_finance` пишут `estimate_draft`, а не
 *     `stage_state`. Снимок только состояния «откатывал» маржу на словах:
 *     цена оставалась новой. Здесь сохраняем и черновик сметы.
 *   • Фантомы. Нет отдельной записи — нет и мусора в стеке: снимок
 *     существует ровно тогда, когда существует правка.
 *
 * Стек — последние 5, каждый с автором и временем.
 *
 * @param {object} db
 * @param {string} sessionUid
 * @param {{stage?:string, state?:object, expectedVersion?:number,
 *          undo?:boolean, undoBy?:number|null}} opts
 */
async function saveStage(db, sessionUid, opts = {}) {
  const { stage, state, expectedVersion, undo, undoBy } = opts;
  const cur = await loadStage(db, sessionUid);
  if (expectedVersion != null && Number(expectedVersion) !== cur.version) {
    const err = new Error('Этап изменён в другой вкладке — обновите страницу');
    err.statusCode = 409;
    throw err;
  }
  const nextStage = stage || cur.stage;
  if (!isStage(nextStage)) {
    const err = new Error(`Неизвестный этап: ${nextStage}`);
    err.statusCode = 400;
    throw err;
  }
  // Сохранение БЕЗ смены этапа разрешено всегда: это не переход, а запись
  // состояния (например плана просчёта, когда порядок этапов ещё не пройден).
  // Дефект 07.11: canTransition('dv','dv') возвращал false, saveStage падал,
  // и план просчёта молча терялся — в БД оставалось calc:{positions:[]}.
  if (nextStage !== cur.stage && !canTransition(cur.stage, nextStage)) {
    const err = new Error(`Нельзя перейти с «${cur.stage}» на «${nextStage}»`);
    err.statusCode = 400;
    throw err;
  }
  // ── Атомарный замок (N-5, 05.12.2026) ──────────────────────────────────
  // Раньше `expectedVersion` проверялся В JS, а `UPDATE` шёл
  // `WHERE session_uid = $1` — без сверки версии. Два одновременных
  // `edit_crew` оба читали версию 1, оба проходили проверку, оба писали
  // целиком: побеждал последний, правка первого исчезала молча, а оба
  // ответили «ok». Замок, который проверяется отдельно от записи, — не
  // замок. Условие версии уходит в сам UPDATE.
  const nextState = normalizeState(state || cur.state);

  // Снимок берётся, если запись идёт внутри контекста Мимира (`withUndoScope`)
  // либо флаг `undo` передан явно.
  const scope = writeCtx.getStore();
  const wantUndo = undo === true || (undo !== false && !!(scope && scope.undo));

  if (wantUndo) {
    // ── Снимок ПРЕДЫДУЩЕГО состояния в тот же UPDATE ─────────────────────
    // Состояние ДО правки — это `cur.state`. Кладём его в стек вместе с
    // этапом и черновиком сметы.
    //
    // ── Стек берём из БД, а не из присланного состояния (NEW-8) ──────────
    // Здесь сначала стояло `nextState._undo`, то есть стек собирался из
    // того, что прислал клиент. Устаревшая вкладка (или прямой POST
    // /stage) могла прислать свой `_undo` и молча выбросить свежие снимки:
    // «снимков было 3 → стало 1», и «верни как было» откатывало не то.
    // История откатов — серверное состояние, клиент в неё не пишет.
    const snapshot = Object.assign({}, cur.state);
    delete snapshot._undo;
    const stack = Array.isArray(cur.state._undo) ? cur.state._undo.slice() : [];
    stack.push({
      at: new Date().toISOString(),
      by: Number(undoBy || (scope && scope.by)) || null,
      stage: String(cur.stage || ''),
      state: snapshot,
      estimate_draft: cur.estimate_draft == null ? null : cur.estimate_draft
    });
    while (stack.length > 5) stack.shift();      // UNDO_DEPTH
    nextState._undo = stack;
  }

  const params = [sessionUid, nextStage, JSON.stringify(nextState)];
  let lockSql = '';
  let nextParam = params.length + 1;
  if (expectedVersion != null) {
    params.push(Number(expectedVersion));
    lockSql = ' AND stage_version = $' + nextParam;
  }
  const { rows } = await db.query(
    `UPDATE tkp_quick_sessions
        SET stage = $2, stage_state = $3::jsonb,
            stage_version = stage_version + 1,
            stage_updated_at = NOW(), updated_at = NOW()
      WHERE session_uid = $1${lockSql}
      RETURNING stage, stage_state, stage_version`,
    params
  );
  if (!rows.length) {
    // Строку не обновили — версия ушла вперёд между чтением и записью.
    const err = new Error('Этап изменён в другой вкладке — обновите страницу');
    err.statusCode = 409;
    throw err;
  }
  return {
    stage: rows[0].stage,
    state: normalizeState(rows[0].stage_state),
    version: Number(rows[0].stage_version)
  };
}

module.exports = {
  STAGES,
  ANALYSIS_STAGES,
  CALC_STAGES,
  estimateExpectedPositions,
  countTableRowsInText,
  countTableRowsDetailed,
  dupKey,
  deriveVisitCount,
  distributeWorkDaysByVisits,
  canTransition,
  isAnalysisStage,
  isCalcStage,
  STAGE_LABELS,
  isStage,
  emptyState,
  normalizeState,
  withUndoScope,
  normalizeCrewState,
  applyCrewPatch,
  applyVisitPatch,
  guessMethodForCategory,
  guessCategory,
  preflight,
  resolveGap,
  waiveGap,
  normalizeDv,
  // Параметры сметы из ДВ: аппараты, зоны, обвязка (дефект 18.11.2026,
  // тендер 1350 — `apparatus_count = 0` делал переходы и обвязку бесплатными).
  deriveCalcParams,
  applyPositionPatch,
  canFinishTech,
  callQuestionsFromDv,
  extractContact,
  normalizeCalcPlan,
  checkDateWindow,
  resolveMaxCrews,
  loadStage,
  saveStage
};
