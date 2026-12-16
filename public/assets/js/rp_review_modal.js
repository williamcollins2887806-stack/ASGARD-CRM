/**
 * RP Review modal — structured report (analysis / calc) + TO decision panel
 */
window.AsgardRpReviewModal = (function () {
  if (!window.AsgardUI) {
    console.warn('[AsgardRpReviewModal] AsgardUI missing — stub');
    return { open: async function () { return null; } };
  }
  const { esc, toast, showModal, hideModal, replaceModal } = AsgardUI;
  const API = AsgardRegistryApi;

  // ── Одна живая карточка РП (03.12.2026) ─────────────────────────────────
  // showModal КЛАДЁТ окна в стек. Открыли #2233, не закрыв открыли #2234 —
  // в DOM два overlay с одинаковыми id=rpSummary. autoSaveTick → syncFromDom
  // делает document.getElementById('rpSummary') и читает ПЕРВЫЙ (чужой)
  // textarea: текст водолазного отчёта #2233 улетал save_draft в СИБУР #2234,
  // Газпромнефть #2215 и ещё 5 карточек (burst Андросова 02–03.12).
  // Перед новым open() гасим предыдущую сессию; syncFromDom ищет поля
  // ТОЛЬКО внутри своего overlay.
  let _rpActiveTeardown = null;

  const MISSING_FLAGS = [
    { id: 'tz', label: 'ТЗ / документация' },
    { id: 'volume', label: 'Объём работ' },
    { id: 'schedule', label: 'Сроки / график' },
    { id: 'site_access', label: 'Доступ на площадку' },
    { id: 'contact', label: 'Контакт заказчика' },
    { id: 'estimate', label: 'Смета / НМЦ' },
    { id: 'contract', label: 'Условия договора' },
    { id: 'other', label: 'Прочее' }
  ];

  const REJECT_PRESETS = [
    { id: 'spec', label: 'Не наша специализация' },
    { id: 'deadline', label: 'Сроки не подходят' },
    { id: 'nmc', label: 'НМЦ / маржа' },
    { id: 'resources', label: 'Нет ресурсов' },
    { id: 'other', label: 'Другое' }
  ];

  // ── Свёрнутые периоды ДВ ──────────────────────────────────────────────────
  // 603 позиции и 43 периода: без группировки РП листает весь список, чтобы
  // найти свой месяц. Свёрнутость хранится за пользователем на сервере
  // (/api/ui-prefs), иначе после перезагрузки всё снова развёрнуто.
  const PREFS_KEY = 'collapsed_periods';
  const collapsedPeriods = new Set();
  let prefsLoaded = false;
  /**
   * Сколько строк ДВ рисуем сразу.
   *
   * На тендере 2138 — 603 позиции, в каждой 5 инлайн-полей: это ~3600 узлов,
   * и браузер начинал тормозить на каждом нажатии клавиши. В просчёте лимит
   * давно стоит (PAGE = 150), а в анализе не было — правка объёма ощущалась
   * как зависание. Группировку по периодам при этом сохраняем: показываем
   * строки подряд от начала, группы строятся по видимому срезу.
   */
  const DV_PAGE = 150;
  let dvShown = DV_PAGE;

  /**
   * Масштаб оси графика: `month` (12 колонок) или `quarter` (4 колонки).
   * Живёт в памяти модалки: это способ посмотреть, а не свойство данных,
   * поэтому в БД не пишется. Квартал нужен на длинных работах, где 24
   * месячные подписи слипаются в нечитаемую полосу (21.11.2026).
   */
  let axisScale = 'month';

  /** Нормализует подпись периода: «Март - Апрель» → «март - апрель». */
  function periodKey(label) {
    return String(label || '').trim().toLowerCase();
  }

  /** Загружает свёрнутость один раз за сессию модалки. */
  async function loadCollapsedPrefs() {
    if (prefsLoaded) return;
    prefsLoaded = true;
    try {
      const r = await fetch('/api/ui-prefs/' + PREFS_KEY, {
        headers: { 'Authorization': 'Bearer ' + ((localStorage.getItem('asgard_token') || localStorage.getItem('token')) || '') }
      });
      if (!r.ok) return;
      const d = await r.json();
      const v = d && d.value;
      if (v && typeof v === 'object') {
        Object.keys(v).forEach((k) => { if (v[k]) collapsedPeriods.add(k); });
      }
    } catch (_) { /* настройки необязательны: без них всё развёрнуто */ }
  }

  /** Сохраняет ОДИН период, не затирая остальные (merge на сервере). */
  function saveCollapsed(key, isCollapsed) {
    const patch = {};
    patch[key] = !!isCollapsed;
    if (isCollapsed) collapsedPeriods.add(key); else collapsedPeriods.delete(key);
    try {
      fetch('/api/ui-prefs/' + PREFS_KEY + '/merge', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + ((localStorage.getItem('asgard_token') || localStorage.getItem('token')) || '')
        },
        body: JSON.stringify({ value: patch })
      }).catch(() => {});
    } catch (_) { /* офлайн — состояние останется в памяти вкладки */ }
  }

  const LOG_LABELS = {
    save_draft: 'Черновик сохранён',
    finalize: 'Отчёт закрыт',
    finalize_analysis: 'Анализ закрыт',
    finalize_reject: 'Решение: не подаём',
    attach_estimate: 'Прикреплена смета',
    attach_report: 'Прикреплён отчёт',
    attach_tkp: 'Прикреплено ТКП',
    invite_collaborator: 'Привлечён РП к совместной работе',
    revoke_collaborator: 'Привлечение РП отозвано',
    draft_ready: 'Черновик отмечен готовым',
    save_participant_draft: 'Личный черновик сохранён',
    import_draft_to_final: 'Черновик взят в финал',
    mimir_apply: 'Мимир: применено к отчёту',
    draft_attach_estimate: 'Черновик: смета',
    draft_attach_report: 'Черновик: отчёт',
    draft_attach_tkp: 'Черновик: ТКП',
    to_accept: 'ТО: принято → Готовим',
    to_reject: 'ТО: отклонено',
    to_rework: 'ТО: на доработку',
    thread_message: 'Сообщение в чате',
    thread_attach: 'Вложение в чате'
  };

  const REJECT_TEMPLATE = [{ point: '', reason: '' }];

  function defaultRj(mode) {
    return {
      mode: mode || 'calc',
      summary: '', scope: '', risks: '', recommendation: '',
      questions_for_customer: [], missing_info: [],
      feasibility: '', competition: '',
      volume_summary: '', history_block: '',
      decision_recommend: '',
      norm_hint: null,
      price_range_min: null, price_range_max: null,
      cost_without_vat: null,
      duration_days: null, resources: '',
      reject_preset: '', points: []
    };
  }

  function parseRj(raw, mode) {
    let r = raw;
    if (typeof r === 'string') {
      try { r = JSON.parse(r || '{}'); } catch (_) { r = {}; }
    }
    if (!r || typeof r !== 'object') r = {};
    // Дефолт 'analysis': незакрытый анализ не должен открываться как просчёт.
    const resolvedMode = mode != null ? mode : (r.mode || 'analysis');
    return Object.assign(defaultRj(resolvedMode), r, { mode: resolvedMode });
  }

  function getAnalysisSnapshot(reportJson, review, apiSnapshot) {
    if (apiSnapshot && typeof apiSnapshot === 'object') return apiSnapshot;
    const rj = parseRj(reportJson, 'analysis');
    if (rj.analysis_snapshot) return rj.analysis_snapshot;
    if (review?.analysis_finalized_at) {
      return {
        decision: review.decision,
        feasibility: rj.feasibility,
        competition: rj.competition,
        price_range_min: rj.price_range_min,
        price_range_max: rj.price_range_max,
        summary: rj.summary,
        risks: rj.risks,
        recommendation: rj.recommendation,
        // ── Данные анализа, а не только текст (21.11.2026) ────────────────
        // Раньше снимок содержал четыре текстовых поля, и ТО после закрытия
        // анализа видел «Объёмы работ» пустыми: позиции, бригада и МТР не
        // попадали в снимок. Проверяющему это и нужно в первую очередь —
        // объёмы и состав, по которым считали деньги.
        dv_positions: Array.isArray(rj.dv_positions) ? rj.dv_positions : [],
        analysis_crew: rj.analysis_crew || null,
        tech_json: rj.tech_json || null,
        mtr: Array.isArray(rj.mtr) ? rj.mtr : (Array.isArray(rj.mtr_suggestions) ? rj.mtr_suggestions : []),
        visit_plan: rj.visit_plan || null,
        trip_count: rj.trip_count != null ? rj.trip_count : null,
        duration_days: rj.duration_days != null ? rj.duration_days : null,
        cost_without_vat: rj.cost_without_vat != null ? rj.cost_without_vat : null,
        volume_summary: rj.volume_summary || '',
        questions_for_customer: Array.isArray(rj.questions_for_customer) ? rj.questions_for_customer : [],
        finalized_at: review.analysis_finalized_at,
        finalized_by_name: review.analysis_finalized_by_name || ''
      };
    }
    return null;
  }

  function renderAnalysisRefBlock(snap, missingFlags) {
    if (!snap) return '';
    const dec = snap.decision;
    const cls = dec === 'submit' ? 'submit' : (dec === 'reject' ? 'reject' : '');
    const label = dec === 'submit' ? '✓ Подаём' : (dec === 'reject' ? '✕ Не подаём' : '—');
    const who = snap.finalized_by_name || 'дежурный РП';
    const when = snap.finalized_at
      ? new Date(snap.finalized_at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' })
      : '';
    let h = '<div class="rp-review-analysis-ref">';
    h += '<div class="rp-review-analysis-ref-head"><strong>Анализ дежурного РП</strong>';
    h += '<span class="muted">' + esc(who) + (when ? ' · ' + esc(when) : '') + '</span></div>';
    // Анализ без денег: ориентир цены / смета здесь не показываем.
    h += '<div class="rp-review-summary-card rp-review-ref-decision ' + cls + '"><strong>' + esc(label) + '</strong></div>';
    h += renderRo('Выполнимость', feasibilityLabel(snap.feasibility));
    h += renderRo('Конкуренция', competitionLabel(snap.competition));
    h += renderRo('Суть для ТО', snap.summary);
    h += renderRo('Риски', snap.risks);
    h += renderRo('Рекомендация', snap.recommendation);
    if (missingFlags && missingFlags.length) {
      const labels = MISSING_FLAGS.filter((f) => missingFlags.includes(f.id)).map((f) => f.label);
      if (labels.length) h += renderRo('Не хватает данных', labels.join(', '));
    }
    h += '</div>';
    return h;
  }

  function fmtMoney(v) {
    return (AsgardUI.moneyRub || AsgardMoney.formatMoney)(v);
  }

  function analysisDecisionBadge(dec) {
    const d = String(dec || '').toLowerCase();
    // «Рекомендация» — это СОВЕТ Мимира, а не решение РП. Приставка важна:
    // раньше бейдж стоял первым на карточке и читался как итог. Теперь он
    // подписан как совет и рисуется приглушённо (см. renderAnalysisReportCard).
    if (d === 'go') return { cls: 'submit', label: 'Мимир советовал: подаём' };
    if (d === 'no_go') return { cls: 'reject', label: 'Мимир советовал: не подаём' };
    if (d === 'need_info') return { cls: 'need-info', label: 'Мимир: нужны данные' };
    return { cls: '', label: '' };
  }

  /**
   * Решение РП по анализу — ГЛАВНЫЙ вердикт карточки.
   *
   * ── Дефект из чата Андросова (15.12.2026) ──────────────────────────────
   * РП переключил «не подаём», а карточка продолжала показывать «подаём».
   * Причина была двойная: при закрытии с отказом snapshot не создавался
   * вовсе (`report_json = {...rj}`), а единственный бейдж карточки рисовался
   * от `decision_recommend` — рекомендации Мимира, которая и оставалась `go`.
   *
   * Теперь читаем решение РП (`decision`), а совет Мимира показываем
   * отдельно и приглушённо. Если они расходятся — так и пишем.
   */
  function reviewDecisionBadge(decision) {
    const d = String(decision || '').toLowerCase();
    if (d === 'reject') return { cls: 'reject', label: 'Решение РП: не подаём' };
    if (d === 'submit') return { cls: 'submit', label: 'Решение РП: подаём' };
    if (d === 'pending') return { cls: 'need-info', label: 'Решение РП: на рассмотрении' };
    return { cls: '', label: '' };
  }

  /** Карточка отчёта Мимира в фазе анализа (без сметы и сумм). */
  function renderAnalysisReportCard(rj, opts) {
    rj = rj || {};
    opts = opts || {};
    // Главный вердикт — решение РП; совет Мимира вторичен.
    const rpBadge = reviewDecisionBadge(opts.decision || rj.decision);
    const mimirBadge = analysisDecisionBadge(rj.decision_recommend || rj.mimir_recommend);
    const conflict = rpBadge.cls && mimirBadge.cls
      && ((rpBadge.cls === 'submit' && mimirBadge.cls === 'reject')
        || (rpBadge.cls === 'reject' && mimirBadge.cls === 'submit'));
    let h = '<div class="rp-review-analysis-report rp-review-analysis-ref">';
    h += '<div class="rp-review-analysis-ref-head"><strong>Отчёт Мимира</strong>' +
      '<span class="muted">решение РП · объём и риски · без сметы</span>' +
      (opts.canClear
        ? '<button type="button" class="btn mini ghost rp-clear-analysis" id="rpClearAnalysis"'
          + ' title="Стереть отчёт и ведомость — начать анализ заново">'
          + 'Очистить отчёт</button>'
        : '') +
      '</div>';
    // Главный вердикт — одним блоком, первым.
    if (rpBadge.label) {
      h += '<div class="rp-review-mimir-decision rp-review-summary-card ' + rpBadge.cls + '"><strong>' +
        esc(rpBadge.label) + '</strong></div>';
    }
    // Совет Мимира — вторично и приглушённо, чтобы не спорил с решением.
    if (mimirBadge.label) {
      h += '<div class="rp-review-mimir-advice muted" style="opacity:.75;font-size:12px;'
        + 'margin:-2px 0 8px">' + esc(mimirBadge.label) + '</div>';
    }
    // Расхождение — объясняем явно, иначе выглядит как ошибка карточки.
    if (conflict) {
      h += '<div class="rp-review-mimir-advice muted" style="opacity:.75;font-size:12px;'
        + 'margin:-4px 0 8px">Решение РП отличается от совета Мимира — так бывает, '
        + 'когда РП видит обстоятельства вне документов.</div>';
    }
    // Причина отказа — на карточке, а не только в переписке.
    if (String(rj.decision || '').toLowerCase() === 'reject' && rj.reject_reason) {
      h += renderRo('Причина отказа', rj.reject_reason);
    }
    h += '<div class="rp-review-report-body">';
    h += renderRo('Суть для ТО', rj.summary);
    h += renderRo('Объём', rj.volume_summary);
    // 01.12.2026: разбор по инженерным вопросам. Раньше карточка печатала
    // только «Суть» и «Объём», поэтому «где», «чем делать», «какое
    // оборудование» и «какая квалификация» оставались только в чате.
    // Пустые блоки не рисуем — заголовок без фактов хуже, чем его отсутствие.
    h += renderRo('Где', rj.place);
    h += renderRo('Когда', rj.timeline);
    h += renderRo('Технология', rj.technology);
    h += renderRo('Оборудование', rj.equipment);
    h += renderRo('Квалификация и допуски', rj.qualification);
    h += renderRo('Базисные сметы (НЕ цена КП)', rj.basis_estimates);
    h += renderRo('Коммерческие условия', rj.commercial_terms);
    h += renderRo('Чего нет в документах', rj.data_gaps);
    h += renderRo('Выполнимость', feasibilityLabel(rj.feasibility));
    h += renderRo('Конкуренция', competitionLabel(rj.competition));
    h += renderRo('Риски', rj.risks);
    if (rj.norm_hint && rj.norm_hint.days != null) {
      h += renderRo('Ориентир по срокам (нормы)', rj.norm_hint.days + ' дн.');
    }
    h += renderRo('История заказчика', rj.history_block);
    if (Array.isArray(rj.questions_for_customer) && rj.questions_for_customer.length) {
      h += '<div class="rp-review-ro"><div class="lbl">Вопросы заказчику</div>' +
        '<ul class="rp-review-q-list">';
      rj.questions_for_customer.forEach((q) => { h += '<li>' + esc(q) + '</li>'; });
      h += '</ul></div>';
    }
    h += '</div>';
    // Контакт заказчика и вопросы для звонка — тот же контекст, что и вопросы
    // к заказчику выше: звонить нужно ровно по этому списку.
    h += renderCallBlock(rj);
    h += '</div>';
    return h;
  }

  /**
   * ДВ в карточке анализа: позиции карточками, а не сжатой таблицей.
   *
   * Сжатая таблица на 8 колонок в модалке 900 px нечитаема: позиция
   * переносится по слову, технология — в 4 строки. Здесь каждая позиция —
   * блок: слева номер и название с объёмом, справа метод, отложения, статус,
   * ниже технология и источник. На экране 1–2 позиции целиком, без скролла
   * по горизонтали.
   */
  /**
   * Ведомость объёмов с ПОЛНЫМ ручным редактированием.
   *
   * ── Почему редактируемая ─────────────────────────────────────────────────
   * Модель может ошибиться: не понять объём, взять не ту единицу, пропустить
   * строку или придумать лишнюю. Если ДВ только для чтения, РП не закроет
   * анализ — он заперт чужим разбором.
   *
   * Поэтому каждая позиция правится целиком: название, объём, единица,
   * метод. Строки можно удалять и добавлять вручную. Пустая ДВ — не тупик:
   * её можно заполнить с нуля.
   *
   * @param {object} rj — report_json
   * @param {boolean} isLocked — карточка закрыта (только просмотр)
   */
  /**
   * График заездов — «Гант» по месяцам. БЕЗ ДЕНЕГ: только режим, даты,
   * позиции, дни работ, люди и человеко-часы. Деньги считает просчёт.
   *
   * Режим определяет анализ (модель по документам + детерминированная
   * страховка). Если не определён — показываем баннер и вопрос РП, а не
   * выдумываем график.
   */
  /**
   * Даты заезда из ТЕКСТОВОГО ярлыка периода.
   *
   * Зачем: у заездов в visit_plan часто нет period_start/period_end — только
   * подпись «май», «октябрь 2027», «май-июнь». Без дат Гант не рисовался
   * вовсе (months пустой), и РП видел заголовок графика и пустоту.
   *
   * Понимает: «май», «май 2027», «октябрь 2027», «май-июнь», «март - апрель»,
   * «10.2027», «2027-10», «январь – март 2027». Возвращает первый и последний
   * месяц периода как YYYY-MM-DD; чего понять не удалось — null.
   *
   * @param {string} label — подпись заезда
   * @param {string} [start] — уже известное начало (приоритет)
   * @param {string} [end] — уже известный конец
   * @returns {{start:string|null, end:string|null}}
   */
  function periodSpanFromLabel(label, start, end) {
    if (start || end) return { start: start || null, end: end || null };

    const MONTHS = {
      январ: 1, феврал: 2, март: 3, апрел: 4, май: 5, мая: 5, июн: 6,
      июл: 7, август: 8, сентябр: 9, октябр: 10, ноябр: 11, декабр: 12
    };
    const src = String(label || '').toLowerCase();
    if (!src) return { start: null, end: null };

    const yearMatch = src.match(/(20\d{2})/);
    const year = yearMatch ? Number(yearMatch[1]) : new Date().getFullYear();

    // Числовая запись: 10.2027 или 2027-10
    const numeric = src.match(/\b(\d{1,2})[./-](20\d{2})\b/) || src.match(/\b(20\d{2})[./-](\d{1,2})\b/);
    if (numeric) {
      const m = Number(numeric[1].length === 4 ? numeric[2] : numeric[1]);
      const y = Number(numeric[1].length === 4 ? numeric[1] : numeric[2]);
      if (m >= 1 && m <= 12) {
        return { start: `${y}-${String(m).padStart(2, '0')}-01`, end: monthEndIso(y, m) };
      }
    }

    // Названия месяцев: берём первый и последний по порядку в тексте.
    const found = [];
    for (const [stem, m] of Object.entries(MONTHS)) {
      const idx = src.indexOf(stem);
      if (idx >= 0) found.push({ idx, m });
    }
    if (!found.length) return { start: null, end: null };
    found.sort((a, b) => a.idx - b.idx);
    const first = found[0].m;
    const last = found[found.length - 1].m;
    return {
      start: `${year}-${String(first).padStart(2, '0')}-01`,
      end: monthEndIso(year, last)
    };
  }

  /** Последний день месяца в ISO. */
  function monthEndIso(year, month) {
    const d = new Date(Date.UTC(year, month, 0));
    return d.toISOString().slice(0, 10);
  }

  /**
   * Сколько позиций в заезде. Поле приходит в двух формах: массив позиций
   * (актуальная) и число (старые сохранённые разборы). UI обязан понимать
   * обе — иначе на числе `v.positions.length` даёт undefined, а на массиве
   * `String(array)` печатает «[object Object]».
   */
  function posCount(v) {
    if (!v) return 0;
    if (Array.isArray(v.positions)) return v.positions.length;
    // Число позиций приходит в двух полях: `positions_count` (новое) и
    // `positions` как число (старые разборы). Проверяем оба, иначе полоса
    // подписана «0 поз.» при реальных позициях (21.11.2026).
    if (Number.isFinite(Number(v.positions_count))) return Number(v.positions_count);
    if (Number.isFinite(Number(v.positions))) return Number(v.positions);
    return 0;
  }

  /**
   * Период работ из «Даты начала» и «Рабочих дней».
   *
   * Заезды не заданы, но срок уже известен — значит период однозначен:
   * [дата начала; дата начала + рабочих дней − 1]. Молчать об этом нельзя:
   * РП видел пустую плашку графика при заполненных сроках (21.11.2026).
   */
  function periodFromScheduleHtml(rj) {
    // Форма пишет план в `tech_json.schedule`; старые карточки держат его
    // в `rj.schedule`, а автоподбор бригады кладёт дни в `analysis_crew`.
    // Смотрим все три источника, иначе правка «не видна» в графике.
    const sch = (rj && rj.tech_json && rj.tech_json.schedule)
      || (rj && rj.schedule) || {};
    const ac = (rj && rj.analysis_crew) || {};
    const startStr = sch.start_plan || sch.start_date
      || (rj && (rj.start_plan || rj.start_date)) || ac.start_date || '';
    const daysN = Number(sch.work_days) || Number(ac.work_days) || 0;
    if (!startStr || !(daysN > 0)) return '';
    const s = new Date(startStr + 'T00:00:00');
    if (isNaN(s.getTime())) return '';
    // ── Рабочие дни, а не календарные (найдено верификатором 21.11.2026) ──
    // Было `start + (daysN-1)*86400000`, то есть 10 «рабочих» дней от
    // 23.11.2026 заканчивались 02.12 — а это 8 рабочих дней, десятый рабочий
    // приходится на 04.12. Подпись говорила «раб. дн.», число было
    // календарным: по такому периоду в смете поехали бы дорога и проживание.
    const e = addWorkDays(s, daysN);
    const ru = (d) => String(d.getDate()).padStart(2, '0') + '.'
      + String(d.getMonth() + 1).padStart(2, '0') + '.' + d.getFullYear();
    return '<div class="rp-visit-plan__auto">'
      + 'Период работ: <b>' + ru(s) + ' — ' + ru(e) + '</b>'
      + ' (' + daysN + ' раб. дн. от «Даты начала»). '
      + 'Отдельные заезды не заданы — просчёт считает работу одним периодом.'
      + '</div>';
  }

  /**
   * Дата окончания: `count` РАБОЧИХ дней от `start` включительно.
   *
   * Суббота и воскресенье пропускаются. Если `count` попадает на выходной
   * старт — отсчёт всё равно идёт с первого рабочего дня, иначе период
   * «начинается» в субботу и в смете появляется лишний день.
   */
  function addWorkDays(start, count) {
    const d = new Date(start.getTime());
    let left = Math.max(1, Math.round(count));
    let guard = 0;
    // Старт в выходной — сдвигаем на понедельник, день не расходуем.
    while ((d.getDay() === 0 || d.getDay() === 6) && guard < 14) {
      d.setDate(d.getDate() + 1);
      guard += 1;
    }
    left -= 1; // сам день начала — первый рабочий
    guard = 0;
    while (left > 0 && guard < 4000) {
      d.setDate(d.getDate() + 1);
      if (d.getDay() !== 0 && d.getDay() !== 6) left -= 1;
      guard += 1;
    }
    return d;
  }

  /**
   * Один заезд из фактических дат позиций (21.11.2026).
   *
   * Зачем: разбор отдаёт `visit_plan` без массива заездов, но у позиций уже
   * есть даты (введены руками или пришли из документа). Показывать «заездов
   * нет» при наличии дат — врать. Возвращаем окно от самого раннего начала
   * до самого позднего окончания и сумму по позициям.
   *
   * Если дат нет ни у одной позиции — null, и карточка честно просит сроки.
   */
  function visitsFromPositions(rj) {
    const positions = Array.isArray(rj && rj.dv_positions) ? rj.dv_positions : [];
    let start = null;
    let end = null;
    let mh = 0;
    let days = 0;
    let people = 0;
    let counted = 0;
    for (const p of positions) {
      const s = String(p.period_start || '').slice(0, 10);
      const e = String(p.period_end || '').slice(0, 10) || s;
      if (!s && !e) continue;
      counted += 1;
      if (s && (!start || s < start)) start = s;
      if (e && (!end || e > end)) end = e;
      if (Number(p.mh) > 0) mh += Number(p.mh);
      if (Number(p.days) > 0) days += Number(p.days);
      people = Math.max(people, Number(p.crew_size) || Number(p.people) || 0);
    }
    if (!counted || (!start && !end)) return null;
    return {
      label: 'работы по позициям',
      // Поля названы так же, как у заезда от разбора: ниже код разрешения
      // дат смотрит именно на period_start/period_end. Раньше здесь были
      // только start/end, и заезд получался без периода — ось выходила
      // пустой, график не строился (21.11.2026).
      period_start: start || end,
      period_end: end || start,
      start: start || end,
      end: end || start,
      positions: counted,
      positions_count: counted,
      person_hours: mh > 0 ? Math.round(mh) : null,
      work_days: days > 0 ? Math.round(days * 10) / 10 : null,
      people_peak: people > 0 ? people : null
    };
  }

  /**
   * Бригада, заданная РП для КОНКРЕТНОГО заезда (01.12.2026).
   *
   * Где живёт: `reportJson.analysis_crew.visits[]` или `state.crew.visits[]`
   * на сервере; в карточке это `rj.analysis_crew`. Записи сопоставляем по id,
   * затем по метке, затем по индексу — как и в просчёте, чтобы карточка и
   * смета понимали состав одинаково.
   *
   * @returns {object|null}
   */
  function manualCrewForVisit(rj, visit, idx) {
    const crew = (rj && (rj.analysis_crew || rj.crew)) || null;
    const list = crew && Array.isArray(crew.visits) ? crew.visits : [];
    if (!list.length) return null;
    const vid = visit && visit.id != null ? String(visit.id) : null;
    let hit = vid ? list.find((m) => m && String(m.id) === vid) : null;
    if (!hit) {
      const lbl = String((visit && (visit.label || visit.visit_label)) || '').trim();
      if (lbl) hit = list.find((m) => m && String(m.label || '').trim() === lbl);
    }
    if (!hit && list[idx] && Array.isArray(list[idx].roles)
      && !list[idx].id && !list[idx].label) hit = list[idx];
    return (hit && Array.isArray(hit.roles) && hit.roles.length) ? hit : null;
  }

  /**
   * Стабильный id заезда: `v1`, `v2`, …
   *
   * Зачем (01.12.2026). Раньше три места называли заезд по-своему: селект
   * позиций синтезировал `v1`, кнопка «бригада» писала `visit-1`, ручное
   * добавление не ставило id вовсе. При сдвиге порядка (удалили первый)
   * `dv_positions.visit_id` и `analysis_crew.visits[].id` указывали на разные
   * строки — часы уезжали в чужой заезд, ФОТ считался по чужой бригаде.
   * Теперь один формат на все три места.
   */
  function nextVisitId(visits) {
    let max = 0;
    (Array.isArray(visits) ? visits : []).forEach((v) => {
      const m = String((v && v.id) || '').match(/^v(\d+)$/);
      if (m) max = Math.max(max, Number(m[1]));
    });
    return 'v' + (max + 1);
  }

  /**
   * Шаблон бригады по умолчанию — глобальная таблица «Бригада+роль».
   *
   * Правка состава на заезде не должна заставлять заново выбирать роли:
   * новый заезд получает копию шаблона, дальше РП правит только отличия.
   */
  function crewTemplateRoles(rj) {
    const crew = (rj && (rj.analysis_crew || rj.crew)) || {};
    const roles = Array.isArray(crew.roles) ? crew.roles : [];
    return roles
      .filter((r) => r && (r.role_code || r.code) && Number(r.count) > 0)
      .map((r) => ({
        role_code: String(r.role_code || r.code),
        role: String(r.role || r.label || ''),
        count: Math.max(1, Math.round(Number(r.count) || 1))
      }));
  }

  /** Записать состав бригады конкретного заезда (правка РП главнее шаблона). */
  function setVisitCrew(rj, idx, roles) {
    const vp = (rj.visit_plan && typeof rj.visit_plan === 'object') ? rj.visit_plan : {};
    const visits = Array.isArray(vp.visits) ? vp.visits : [];
    const v = visits[idx];
    if (!v) return;
    const crew = Object.assign({ source: 'rp', locked_by_rp: true },
      (rj.analysis_crew && typeof rj.analysis_crew === 'object') ? rj.analysis_crew : {});
    const list = Array.isArray(crew.visits) ? crew.visits.slice() : [];
    const id = String(v.id || ('v' + (idx + 1)));
    const label = String(v.label || ('Заезд ' + (idx + 1))).trim();
    const rest = list.filter((m) => m && String(m.id) !== id && String(m.label || '').trim() !== label);
    const clean = (Array.isArray(roles) ? roles : [])
      .filter((r) => r && r.role_code && Number(r.count) > 0)
      .map((r) => ({
        role_code: String(r.role_code),
        role: String(r.role || ''),
        count: Math.max(1, Math.round(Number(r.count) || 1))
      }));
    if (clean.length) {
      rest.push({ id, label, roles: clean, locked_by_rp: true });
      crew.visits = rest;
      rj.analysis_crew = crew;
    } else {
      // Состав заезда снят — работает расчёт по объёму.
      crew.visits = rest;
      rj.analysis_crew = rest.length ? crew : (Array.isArray(crew.roles) && crew.roles.length ? crew : null);
    }
  }

  /**
   * Число заездов → строки графика. Канон 01.12.2026.
   *
   * Раньше поле «Заездов» писало только `trip_count`: график оставался
   * пустым, а смета умножала дорогу на N «вслепую» — без окон заездов и без
   * разреза ФОТ (дефект #2215). Теперь число заездов и есть число строк:
   * увеличили — добавились полосы, уменьшили — лишние сняты.
   *
   * @param {object} rj — report_json
   * @param {number} n — сколько заездов должно быть
   * @param {object} [opts] — { withCrew: boolean } (по умолчанию true)
   * @returns {object} visit_plan
   */
  /**
   * Сколько заездов → строки графика.
   *
   * ── Почему возвращает объект (01.12.2026, FAIL верификатора) ────────────
   * Раньше функция молча снимала `visit_id` у позиций удаляемых заездов.
   * «Заездов 3 → 1» при двух привязанных позициях давало `привязок 2 → 0`
   * без единого слова: ФОТ падал 1 224 000 → 621 000, дорога и проживание —
   * в 8–9 раз. РП видел только «стало меньше заездов».
   *
   * Теперь при потере работы функция ОТКАЗЫВАЕТСЯ уменьшать число и
   * возвращает `{ ok:false, positions:N }` — вызывающий показывает
   * сообщение. Тихая потеря часов недопустима.
   *
   * @returns {{ok:boolean, plan?:object, positions?:number, removedVisits?:number}}
   */
  function syncVisitsToTripCount(rj, n, opts) {
    const total = Math.max(1, Math.round(Number(n) || 1));
    const vp = (rj.visit_plan && typeof rj.visit_plan === 'object') ? rj.visit_plan : {};
    const cur = Array.isArray(vp.visits) ? vp.visits : [];
    const template = crewTemplateRoles(rj);
    const withCrew = !(opts && opts.withCrew === false);
    // ── Оставленные строки: сначала стабильные id, потом порядок ────────
    const visits = cur.slice(0, total).map((v, i) => Object.assign({}, v, {
      id: 'v' + (i + 1),
      label: String((v && v.label) || ('Заезд ' + (i + 1)))
    }));
    const dropped = cur.slice(total);
    // ── Не срезаем заезды, в которых есть работа (01.12.2026) ───────────
    // Позиция без заезда выпадает из окон сметы: часы «есть», а денег за
    // них нет. Пока РП сам не перенесёт позиции — уменьшение запрещено.
    const droppedIds = new Set();
    const droppedLabels = new Set();
    dropped.forEach((v, i) => {
      if (!v) return;
      if (v.id != null) droppedIds.add(String(v.id));
      const lbl = String(v.label || '').trim();
      if (lbl) droppedLabels.add(lbl);
      if (v.id == null && !lbl) droppedIds.add('#' + (total + i));
    });
    const positionsInDropped = (Array.isArray(rj.dv_positions) ? rj.dv_positions : [])
      .filter((p) => p && p.visit_id != null && droppedIds.has(String(p.visit_id)));
    if (positionsInDropped.length) {
      return { ok: false, positions: positionsInDropped.length, removedVisits: dropped.length };
    }
    while (visits.length < total) {
      const k = visits.length + 1;
      visits.push({ id: 'v' + k, label: 'Заезд ' + k, period_start: null, period_end: null });
    }
    if (withCrew) {
      // ── Шаблон бригады в заезды без своего состава ────────────────────
      // Заполняем только пустые: ручной состав РП не перетираем никогда.
      const crew = Object.assign({ source: 'rp', locked_by_rp: true },
        (rj.analysis_crew && typeof rj.analysis_crew === 'object') ? rj.analysis_crew : {});
      const prev = Array.isArray(crew.visits) ? crew.visits : [];
      const kept = prev.filter((m) => {
        if (!m) return false;
        if (m.id != null && droppedIds.has(String(m.id))) return false;
        if (m.label && droppedLabels.has(String(m.label).trim())
          && !visits.some((v) => String(v.label || '').trim() === String(m.label).trim())) return false;
        return true;
      });
      const next = visits.map((v) => {
        const hit = kept.find((m) => m && (String(m.id) === String(v.id)
          || (m.label && String(m.label).trim() === String(v.label || '').trim())));
        if (hit && Array.isArray(hit.roles) && hit.roles.length) return hit;
        return template.length
          ? { id: String(v.id), label: String(v.label || ''), roles: template.map((r) => Object.assign({}, r)) }
          : null;
      }).filter(Boolean);
      if (next.length) { crew.visits = next; rj.analysis_crew = crew; }
      else if (Array.isArray(crew.visits)) {
        delete crew.visits;
        rj.analysis_crew = (Array.isArray(crew.roles) && crew.roles.length) ? crew : null;
      }
      // Старые записи бригады по снятым заездам не оставляем.
      if (rj.analysis_crew && Array.isArray(rj.analysis_crew.visits)) {
        rj.analysis_crew.visits = rj.analysis_crew.visits.filter((m) => m && m.roles && m.roles.length);
      }
    }
    // ── Число выездов не переписываем длиной массива (02.12.2026) ────────
    // Здесь стояло `trip_count: visits.length` — и это сводило на нет все
    // защиты выше: обработчик «+ Добавить заезд» считал правильное число,
    // а следующая строка вызывала эту функцию и снова ставила длину.
    // Живой замер: 5 выездов + «+» → 4 (три строки), → 3 (две), → 2 (одна);
    // при одной строке цена без НДС падала на 1 491 683 ₽.
    //
    // Теперь: число = максимум из уже заявленного и длины строк. Строк
    // больше числа — число подтягивается вверх (график — факт, дорога за
    // него нужна), но НИКОГДА не вниз.
    const declaredTrips = Math.max(0, Math.round(Number(vp.trip_count) || 0));
    // Явное уменьшение разрешено только с флагом `allowShrink` — его ставит
    // поле «Заездов», где человек сам вписал число. Все остальные пути
    // (добавление, правка дат, режим) число не уменьшают.
    const allowShrink = !!(opts && opts.allowShrink);
    const safeTrips = allowShrink
      ? Math.max(1, visits.length || total)
      : Math.max(declaredTrips, visits.length, 1);
    rj.visit_plan = Object.assign({}, vp, {
      visits,
      trip_count: safeTrips,
      mode: safeTrips > 1 ? 'visits' : 'continuous',
      source: vp.source || 'rp',
      confirmed_by: 'rp',
      unconfirmed: false,
      // Конфликты про число выездов сняты: число теперь задал человек.
      conflicts: (Array.isArray(vp.conflicts) ? vp.conflicts : [])
        .filter((c) => !c || !/trip|mode|visits/.test(String(c.kind || '')))
    });
    rj.trip_count = rj.visit_plan.trip_count;
    rj.visit_mode = rj.visit_plan.mode;
    return { ok: true, plan: rj.visit_plan, removedVisits: dropped.length };
  }

  /**
   * Привести id заездов к одному виду и перевести привязки.
   *
   * Старые карточки хранят `visit-1`, номер индекса или ничего. Перед
   * сохранением переименовываем в `v1..vN` и правим `dv_positions.visit_id`
   * и `analysis_crew.visits[].id`, иначе после первой же правки заезда
   * позиции и бригада смотрят в прошлое.
   */
  function normalizeVisitPlan(rj) {
    if (!rj) return rj;
    const vp = rj.visit_plan;
    const visits = vp && Array.isArray(vp.visits) ? vp.visits : [];
    if (!visits.length) return rj;
    const map = new Map();
    visits.forEach((v, i) => {
      if (!v) return;
      const oldId = v.id != null ? String(v.id) : '';
      const newId = 'v' + (i + 1);
      if (oldId && oldId !== newId) map.set(oldId, newId);
      v.id = newId;
      if (!String(v.label || '').trim()) v.label = 'Заезд ' + newId.slice(1);
    });
    const remap = (id) => {
      if (id == null) return id;
      const s = String(id);
      if (map.has(s)) return map.get(s);
      const legacy = s.match(/^(?:visit-|v)(\d+)$/);
      if (legacy) {
        const idx = Number(legacy[1]) - 1;
        return visits[idx] ? String(visits[idx].id) : null;
      }
      return s;
    };
    if (Array.isArray(rj.dv_positions)) {
      rj.dv_positions.forEach((p) => {
        if (p && p.visit_id != null) p.visit_id = remap(p.visit_id);
      });
    }
    const crew = rj.analysis_crew;
    if (crew && Array.isArray(crew.visits)) {
      crew.visits.forEach((m) => {
        if (m && m.id != null) m.id = remap(m.id);
      });
    }
    // ── Даты-цитаты чистим В МОДЕЛИ, а не на отрисовке (01.12.2026) ──────
    // Раньше `renderVisitSchedule` снимал такие даты только в своей копии
    // массива. Карточка писала «даты сняты», а `report_json` оставался с
    // августом 2021 — и просчёт считал заезд 31 сутки вместо 10: ФОТ
    // 2 180 000 против 1 157 000, итог выше на 4,06 млн ₽. Верификатор
    // поймал расхождение «экран говорит одно, деньги другое».
    //
    // Здесь — единственное место, где даты правятся по-настоящему: и на
    // сохранении (этот путь), и на отрисовке остаётся та же функция.
    sanitizeVisitDates(rj);
    // ── Число выездов НЕ переписываем молча (01.12.2026) ──────────────────
    // Здесь стояло `trip_count = visits.length`: на проде #2199 анализ дал 5
    // выездов и ОДНУ строку без дат — сохранение уменьшило бы дорогу и
    // проживание впятеро, без единого слова РП в интерфейсе. id выравниваем
    // всегда, а число — только когда график и число и так об одном
    // (`reconcileVisitRows`).
    reconcileVisitRows(rj);
    return rj;
  }

  /**
   * Снять с заездов даты, которые не могут быть сроком работ.
   *
   * Один список правил на карточку и на модель: иначе экран показывает
   * «даты сняты», а в `report_json` едет август 2021 и смета считает по нему
   * дорогу, проживание и ФОТ (FAIL верификатора 01.12.2026, +4,06 млн ₽).
   *
   * @returns {number} сколько дат снято
   */
  function sanitizeVisitDates(rj) {
    if (!rj) return 0;
    const vp = rj.visit_plan;
    const visits = vp && Array.isArray(vp.visits) ? vp.visits : null;
    if (!visits || !visits.length) return 0;
    // Год начала работ — тот же ориентир, что у рендера.
    const planYear = (() => {
      const sp = String((rj.schedule && (rj.schedule.start_plan || rj.schedule.start_date))
        || (rj.tech_json && rj.tech_json.schedule && rj.tech_json.schedule.start_plan) || '').slice(0, 4);
      const n = Number(sp);
      return n >= 2000 && n <= 2100 ? n : new Date().getFullYear();
    })();
    const sane = (y) => {
      const n = Number(y);
      return Number.isFinite(n) && n >= planYear - 1 && n <= planYear + 5;
    };
    let dropped = 0;
    visits.forEach((v) => {
      if (!v) return;
      const s = String(v.period_start || '').slice(0, 4);
      const e = String(v.period_end || '').slice(0, 4);
      if (!s && !e) return;
      const badS = s && !sane(s);
      const badE = e && !sane(e);
      if (!badS && !badE) return;
      if (!v.dropped_period) v.dropped_period = String(v.period_start || v.period_end || '');
      if (badS) v.period_start = null;
      if (badE) v.period_end = null;
      dropped += 1;
    });
    return dropped;
  }

  /**
   * Согласовать число выездов и строки, НЕ трогая данные при открытии.
   *
   * ── Почему так (01.12.2026, FAIL верификатора + регресс коллаба) ────────
   * Первая версия достраивала строки прямо здесь, на каждом сохранении.
   * Итог: на #2215 открытие карточки само создавало 3 пустых заезда, а у
   * привлечённого РП эталон в 2 заезда превращался в 5 — без единого
   * действия человека. Это не исправление, а подмена данных.
   *
   * Правильное разделение:
   *   • число выездов НЕ уменьшается никогда — иначе дорога и проживание
   *     падают молча (на #2215 это −1,69 млн ₽);
   *   • строки достраиваются только по ЯВНОМУ действию («Разложить на N»,
   *     поле «Заездов», «+ Добавить заезд»), а не при открытии;
   *   • строк больше числа — число подтягивается к графику (факт виднее).
   *
   * @returns {boolean} менялось ли что-то
   */
  function reconcileVisitRows(rj) {
    if (!rj) return false;
    const vp = (rj.visit_plan && typeof rj.visit_plan === 'object') ? rj.visit_plan : null;
    if (!vp) return false;
    const visits = Array.isArray(vp.visits) ? vp.visits : [];
    const declared = Math.max(0, Math.round(Number(vp.trip_count) || 0));
    if (!declared && !visits.length) return false;
    if (visits.length > declared) {
      // График — факт: заезды видны, число подтягиваем к ним.
      vp.trip_count = visits.length;
      rj.trip_count = visits.length;
      return true;
    }
    // ── Число больше строк: достраиваем ВСЕГДА (01.12.2026) ──────────────
    // Раньше достройка требовала `confirmed_by = 'rp'`. На проде #2215 этого
    // поля нет, и карточка молча расходилась: 5 выездов в смете против
    // 3 строк в графике. Человек видел «5 заездов», строк — три, и не мог
    // понять, где правда.
    //
    // Теперь число выездов — решение, которое уже влияет на дорогу, и
    // игнорировать его нельзя. Достройка идемпотентна (`syncVisitsToTripCount`
    // создаёт пустые строки один раз), денег не трогает и не теряет данные:
    // позиций в новых строках нет. Если РП захочет меньше — он уменьшит
    // число, и там сработает защита от потери часов.
    if (declared > visits.length) {
      const res = syncVisitsToTripCount(rj, declared);
      return !!(res && res.ok);
    }
    return false;
  }

  /**
   * Сколько выездов реально видит просчёт.
   *
   * Нужно для честной подписи: «5 выездов, из них 1 с датами» — это не то же,
   * что «5 заездов с графиком». Молчать об этом нельзя: РП видел бейдж «5» и
   * думал, что график построен.
   */
  function tripsReality(vp, visits, fallback) {
    const declared = Math.max(0, Math.round(Number(vp && vp.trip_count) || 0));
    const dated = (Array.isArray(visits) ? visits : [])
      .filter((v) => v && String(v.period_start || v.start || '').length >= 7).length;
    const rows = Array.isArray(visits) ? visits.length : 0;
    const used = dated > 0 ? dated
      : (declared > 0 ? declared : Math.max(1, rows || Number(fallback) || 1));
    return {
      declared: declared || rows || 1,
      dated,
      rows,
      // Что уйдёт в смету: датированные заезды, иначе заявленное число.
      used,
      // Число без графика — источник перекоса дороги.
      unresolved: dated === 0 && (declared || rows) > 1
    };
  }

  /**
   * Редактор бригады конкретного заезда (01.12.2026).
   *
   * Строки ролей — те же `role_code`, что в блоке «Бригада+роль» и в
   * справочнике просчёта (`CREW_ROLES`). Нет собственного состава — показываем
   * шаблон из глобальной таблицы с пометкой «как в общей бригаде»: РП видит,
   * что уедет в смету, и правит только отличия.
   */
  function visitCrewEditorHtml(rj, v, idx) {
    const ui = window.AsgardTechPlanUI;
    if (!ui || !Array.isArray(ui.ROLES)) return '';
    const own = manualCrewForVisit(rj, v, idx);
    const template = crewTemplateRoles(rj);
    const roles = (own && Array.isArray(own.roles) && own.roles.length)
      ? own.roles.map((r) => ({
        role_code: String(r.role_code || r.code || ''),
        role: String(r.role || ''),
        count: Math.max(1, Math.round(Number(r.count) || 1))
      }))
      : template.map((r) => Object.assign({}, r));
    const isOwn = !!(own && own.roles && own.roles.length);
    const label = isOwn ? 'свой состав' : (template.length ? 'как в общей бригаде' : 'не задан');
    let h = '<div class="rp-visit-crew" data-rp-visit-crew-box="' + idx + '" hidden>'
      + '<div class="rp-visit-crew__head">'
      + '<span>Бригада заезда</span>'
      + '<span class="rp-visit-crew__hint">' + esc(label) + '</span>'
      + '</div>'
      + '<div class="rp-visit-crew__rows">';
    // ── Пустой блок — не тупик (01.12.2026) ─────────────────────────────
    // Было: «Укажите роли», ноль строк и кнопка «+ роль». РП раскрывал и
    // видел пустоту, не понимая, что делать дальше. Теперь сразу одна
    // строка роли: выбрал роль и количество — состав применился.
    const shownRoles = roles.length ? roles : [{
      role_code: String((ui.ROLES[2] && ui.ROLES[2].code) || 'worker'),
      role: '',
      count: 1
    }];
    shownRoles.forEach((r, ri) => {
      h += '<div class="rp-visit-crew__row" data-rp-visit-crew-row="' + ri + '">'
        + '<select data-rp-visit-crew-role="' + idx + '.' + ri + '">'
        + '<option value="">— роль —</option>'
        + ui.ROLES.map((x) => '<option value="' + x.code + '"'
          + (String(r.role_code) === x.code ? ' selected' : '') + '>' + esc(x.label) + '</option>').join('')
        + '</select>'
        + '<input type="number" min="1" step="1" data-rp-visit-crew-count="' + idx + '.' + ri + '"'
        + ' value="' + esc(r.count) + '" aria-label="Человек">'
        + '<button type="button" class="rp-tech-del" data-rp-visit-crew-del="' + idx + '.' + ri + '" title="Удалить">&times;</button>'
        + '</div>';
    });
    h += '</div>'
      + '<div class="rp-visit-crew__acts">'
      + '<button type="button" class="rp-visit-plan__btn" data-rp-visit-crew-add="' + idx + '">+ роль</button>'
      + '<button type="button" class="rp-visit-plan__btn" data-rp-visit-crew-clear="' + idx + '">Сбросить на общую</button>'
      + '</div></div>';
    return h;
  }

  /**
   * Удалить заезд, не «съехав» привязками.
   *
   * ── Почему отдельная функция (01.12.2026, FAIL верификатора) ──────────
   * Обработчик делал `splice` и звал `syncVisitsToTripCount`, которая
   * перенумеровывает строки в v1..vN. Позиции и бригада оставались со
   * старыми id — и переезжали на чужой заезд: удалили первый из трёх,
   * строка «апрель» унесла состав «март», апрельская позиция оказалась в
   * мае, в просчёте апрель получал people 1 вместо 7.
   *
   * Правильно: один маппинг «старый id → новый id» по ПОЗИЦИИ выживших
   * строк; по нему одновременно переписываются сами строки, `dv_positions`
   * и `analysis_crew.visits`. Никакой перенумерации после — иначе съезд
   * вернётся.
   *
   * @returns {boolean} удалось ли (false — в заезде есть позиции)
   */
  function removeVisitAt(rj, idx) {
    if (!rj) return false;
    const vp = (rj.visit_plan && typeof rj.visit_plan === 'object') ? rj.visit_plan : null;
    const visits = vp && Array.isArray(vp.visits) ? vp.visits : [];
    const target = visits[idx];
    if (!target) return false;
    const targetId = target.id != null ? String(target.id) : '';
    // ── В заезде есть работа — удалять нельзя ────────────────────────────
    // Иначе часы позиции остаются без окна и выпадают из сметы молча.
    const hasWork = (Array.isArray(rj.dv_positions) ? rj.dv_positions : [])
      .some((p) => p && targetId && String(p.visit_id || '') === targetId);
    if (hasWork) return false;

    const remaining = visits.filter((_, i) => i !== idx);
    // Маппинг по позиции: старый id → новый id (`v1..vN` по порядку).
    const map = new Map();
    remaining.forEach((v, i) => {
      if (v && v.id != null) map.set(String(v.id), 'v' + (i + 1));
    });
    const remap = (id) => {
      if (id == null) return null;
      const s = String(id);
      if (targetId && s === targetId) return null;   // заезд удалён
      if (map.has(s)) return map.get(s);
      // Легаси-формат `visit-3`: номер индекса в исходном списке.
      const legacy = s.match(/^(?:visit-|v)(\d+)$/);
      if (legacy) {
        const before = Number(legacy[1]) - 1;
        const src = visits[before];
        if (!src) return null;
        return map.get(String(src.id)) || null;
      }
      return s;
    };

    remaining.forEach((v, i) => { v.id = 'v' + (i + 1); });
    if (Array.isArray(rj.dv_positions)) {
      rj.dv_positions.forEach((p) => {
        if (p && p.visit_id != null) p.visit_id = remap(p.visit_id);
      });
    }
    const crew = rj.analysis_crew;
    if (crew && Array.isArray(crew.visits)) {
      // Метки выживших заездов: состав мог быть записан БЕЗ id, только по
      // label — это легальный формат (`normalizeCrewState` его принимает и
      // матчит по метке). Раньше `filter((m) => m.id != null)` выбрасывал
      // ВЕСЬ такой состав, включая выжившие заезды: они теряли свою бригаду
      // и в просчёте получали шаблон общей (FAIL-C, 02.12.2026).
      const keptLabels = new Set(
        remaining.map((v) => String((v && v.label) || '').trim()).filter(Boolean)
      );
      const removedLabels = new Set(
        visits.filter((_, i) => i === idx)
          .map((v) => String((v && v.label) || '').trim()).filter(Boolean)
      );
      crew.visits = crew.visits
        .filter((m) => !!m)
        .map((m) => {
          const next = Object.assign({}, m);
          if (m.id != null) {
            const newId = remap(m.id);
            if (newId == null) return null;          // заезд удалён
            next.id = newId;
            return next;
          }
          // Без id: привязка по метке. Метка удалённого заезда — состав уходит,
          // метка выжившего — остаётся со своей бригадой.
          const lbl = String(m.label || '').trim();
          if (lbl && removedLabels.has(lbl) && !keptLabels.has(lbl)) return null;
          if (lbl && keptLabels.has(lbl)) {
            const pos = remaining.findIndex((v) => String((v && v.label) || '').trim() === lbl);
            if (pos >= 0) next.id = 'v' + (pos + 1);
          }
          return next;
        })
        .filter(Boolean);
    }

    rj.visit_plan = Object.assign({}, vp, {
      visits: remaining,
      // ── Заявленное число выездов не переписываем (02.12.2026, FAIL-A) ───
      // Здесь стояло `trip_count: remaining.length || 1`. На карточке
      // «5 выездов, 3 строки» удаление одной строки превращало 5 в 2 —
      // ровно та потеря, которую чинили в FAIL 2: цена без НДС падала на
      // 1 948 872 ₽ (дорога 720 000 → 288 000), и всё это по клику «×».
      //
      // Число выездов — решение про деньги. Убираем строку, но число
      // оставляем: информация о том, сколько раз бригада едет, не следует
      // из того, сколько строк случайно заведено.
      trip_count: Math.max(1, Math.round(Number(vp.trip_count) || 0), remaining.length),
      mode: 'visits'
    });
    if (!remaining.length) {
      rj.visit_plan.visits = [];
      rj.visit_plan.trip_count = Math.max(1, Math.round(Number(vp.trip_count) || 0));
      rj.visit_plan.mode = 'visits';
    }
    rj.trip_count = rj.visit_plan.trip_count;
    rj.visit_mode = rj.visit_plan.mode;
    return true;
  }

  function renderVisitSchedule(rj, locked) {
    const vp = rj && rj.visit_plan;    // ── График виден ДАЖЕ без visit_plan (21.11.2026) ────────────────────
    // Раньше здесь стоял `if (!vp) return ''`, и РП, заведя позицию и бригаду,
    // не видел ни заездов, ни полос — «а где график ганта?». Пустой план —
    // это не «нет графика», а «заездов пока нет»: показываем пустую ось и
    // кнопку добавления.
    if (!vp) {
      return '<section class="rp-visit-plan" data-rp-visit-root="1">' +
        '<div class="rp-visit-plan__head">' +
          '<div><strong>График заездов</strong>' +
            '<span class="rp-visit-plan__sub">кто и когда едет на объект — без денег</span></div>' +
        '</div>' +
        periodFromScheduleHtml(rj) +
        // ── Не спорим с полем «Заездов» ниже (21.11.2026) ────────────────
        // Тут стояло «Заездов пока нет», а в сроках по умолчанию стоит 1 —
        // два разных числа на одном экране. Пишем про ПЕРИОДЫ, а число
        // заездов живёт в одном месте.
        '<p class="rp-visit-plan__hint">' +
          'Периоды не заданы. Пока их нет, просчёт считает работу одним заездом. ' +
          'Работа идёт в несколько приездов — добавьте их здесь: от этого зависят ' +
          'дорога и мобилизация.' +
        '</p>' +
        (locked === true ? '' : '<button type="button" class="rp-visit-add" data-rp-visit-add="1">' +
          '<span aria-hidden="true">+</span> Добавить заезд' +
        '</button>') +
        '</section>';
    }
    let visits = Array.isArray(vp.visits) ? vp.visits : [];
    // ── Даты-цитаты чистим ТУ ЖЕ модель, что уедет в смету (01.12.2026) ──
    // Раньше здесь был локальный фильтр: он снимал даты только в копии для
    // отрисовки. Экран говорил «даты сняты», а `report_json` оставался с
    // августом 2021 — просчёт считал 31 сутки вместо 10, ФОТ 2 180 000
    // против 1 157 000 (FAIL верификатора). Теперь правило одно:
    // `sanitizeVisitDates` правит модель, рендер показывает то же самое.
    sanitizeVisitDates(rj);
    visits = Array.isArray(rj.visit_plan && rj.visit_plan.visits)
      ? rj.visit_plan.visits : visits;
    const droppedSpans = [];
    visits.forEach((v) => {
      if (!v) return;
      // dropped_period — «было такое-то, признано цитатой». Предупреждение
      // только пока РП ещё не вписал рабочие даты: иначе после правки
      // бейдж «даты сняты» висит поверх уже заполненных полей.
      if (v.dropped_period && !(v.period_start || v.period_end)) {
        droppedSpans.push(String(v.label || '').trim() || String(v.dropped_period));
      }
    });
    const droppedVisits = droppedSpans.length;
    // Разбор принимал даты НОРМАТИВНЫХ АКТОВ за сроки работ: в #2176
    // появились «заезды» июнь 1994 (постановление Правительства) и июль 2006
    // (закон о персональных данных). Ось растягивалась на 396 месяцев —
    // 33 года. Заезд вне разумного окна (раньше года начала работ или
    // позже чем через 5 лет) — это цитата, а не работа.
    const planYear = (() => {
      const sp = String((rj && rj.schedule && rj.schedule.start_plan)
        || (rj && rj.schedule && rj.schedule.start_date) || '').slice(0, 4);
      const n = Number(sp);
      return n >= 2000 && n <= 2100 ? n : new Date().getFullYear();
    })();
    const saneYear = (y) => {
      const n = Number(y);
      return Number.isFinite(n) && n >= planYear - 1 && n <= planYear + 5;
    };
    // ── Даты-цитаты уже сняты в модели выше (01.12.2026) ─────────────────
    // Локальный фильтр убран: он правил только копию для отрисовки, и экран
    // расходился со сметой. Здесь остаётся лишь сбор подписей для плашки.
    const visitsWithDates = visits.filter((v) => String((v && (v.period_start || v.start)) || '').length >= 7).length;
    const derivedCandidate = visitsWithDates === 0 ? visitsFromPositions(rj) : null;

    // ── Заезды из дат позиций (21.11.2026) ─────────────────────────────────
    // Разбор часто отдаёт visit_plan без массива заездов (только режим и
    // число), а у позиций даты уже есть. Подставляем один заезд из
    // фактического окна работ ДО расчёта `resolved`: раньше вставка стояла
    // ниже, и график рисовал пустую ось при заполненных датах.
    if (!visits.length) {
      const derived = visitsFromPositions(rj);
      if (derived) visits = [derived];
    } else if (derivedCandidate) {
      // Заезды есть, но все без дат — берём окно из позиций.
      visits = [derivedCandidate];
    }
    const mode = String(vp.mode || 'unknown');
    const totals = Object.assign({}, vp.totals || {});
    const conflicts = Array.isArray(vp.conflicts) ? vp.conflicts : [];

    // ── Разрез трудосуток из плана (P2, 12.11.2026) ────────────────────────
    // visit_plan считает «дни» как сумму суток позиций — это не то же число,
    // что трудосутки в смете (work_days при текущем C). Если план посчитан,
    // показываем ЕГО разрез: Σ по заездам == work_days, а не вторая цифра.
    const plan = rj && rj.calc_plan && typeof rj.calc_plan === 'object' ? rj.calc_plan : null;
    const split = plan && Array.isArray(plan.visits_work) ? plan.visits_work : [];
    if (plan && Number(plan.work_days) > 0) {
      totals.work_days = plan.work_days;
      totals.work_days_per_trip = plan.work_days_per_trip || null;
    }
    if (split.length) {
      const byId = new Map();
      split.forEach((s, i) => {
        if (s && s.id) byId.set(String(s.id), s);
        byId.set('#' + i, s);
      });
      visits = visits.map((v, i) => {
        const s = byId.get(String(v.id)) || split[i] || null;
        if (!s) return v;
        return Object.assign({}, v, {
          work_days: s.work_days != null ? s.work_days : v.work_days,
          person_hours: s.person_hours != null ? s.person_hours : v.person_hours
        });
      });
    }
    const windowCheck = plan && Array.isArray(plan.visit_window_check)
      ? plan.visit_window_check : (Array.isArray(vp.visit_window_check) ? vp.visit_window_check : []);

    /** Склонение: 1 заезд / 2 заезда / 5 заездов. */
    const plural = (n, one, few, many) => {
      const a = Math.abs(Number(n) || 0) % 100;
      const b = a % 10;
      if (a > 10 && a < 20) return many;
      if (b === 1) return one;
      if (b >= 2 && b <= 4) return few;
      return many;
    };
    const tripsN = Number(vp.trip_count) || visits.length;
    // Что реально уйдёт в просчёт: датированные заезды, иначе заявленное числ.
    const reality = tripsReality(vp, visits, tripsN);
    const MODE_LABEL = {
      continuous: 'Один непрерывный заезд',
      // Раньше печаталось «1 заезд(ов)» — незакрытая подстановка числа.
      visits: tripsN + ' ' + plural(tripsN, 'заезд', 'заезда', 'заездов'),
      unknown: 'Режим не определён'
    };
    const modeText = MODE_LABEL[mode] || 'Режим не определён';

    // Таймлайн: один месяц — одна колонка. Полоса заезда накрывает месяцы
    // его периода; без дат — полоса занимает весь ряд с пометкой «без срока».
    //
    // ВАЖНО (дефект 12.11.2026): у заездов часто НЕТ period_start/period_end —
    // только текстовый ярлык («май», «октябрь 2027»). Раньше даты брались
    // строго из полей, поэтому months оставался пустым, и Гант не рисовался
    // вовсе — РП видел заголовок и пустоту. Теперь даты ВЫВОДЯТСЯ из ярлыка.
    //
    // ОГРАНИЧЕНИЕ (01.12.2026): снятые даты не восстанавливаем из ярлыка.
    // На #2215 ярлык был «август 2021» — то есть та же цитата из документа.
    // Подпись выводила 2021-й обратно в ось, и график показывал 2021–2022
    // при работах 2027–2029. Если дату сняли как нерабочую — её нет.
    //
    // НО (03.12.2026): если РП уже вписал period_start/period_end руками —
    // они главнее маркера dropped_period. Иначе после change поля дат
    // refresh обнулял value в input, а следующий change конца читал пустой
    // start из DOM и затирал только что сохранённое начало (#2215, Денис).
    const resolved = visits.map((v) => {
      if (v && v.period_start && v.period_end) {
        return Object.assign({}, v, { start: v.period_start, end: v.period_end });
      }
      if (v && v.dropped_period) {
        return Object.assign({}, v, { start: null, end: null });
      }
      const span = v.period_start && v.period_end
        ? { start: v.period_start, end: v.period_end }
        : periodSpanFromLabel(v.label || v.period || '', v.period_start, v.period_end);
      return Object.assign({}, v, span);
    });
    const months = [];
    const monthKeys = new Set();
    const addMonth = (key) => {
      if (!key || !/^\d{4}-\d{2}$/.test(key)) return;
      if (monthKeys.has(key)) return;
      monthKeys.add(key);
      months.push(key);
    };
    resolved.forEach((v) => {
      const s = String(v.start || '').slice(0, 7);
      const e = String(v.end || '').slice(0, 7);
      if (s && e && s !== e) {
        // Заполняем месяцы между началом и концом.
        const [sy, sm] = s.split('-').map(Number);
        const [ey, em] = e.split('-').map(Number);
        let y = sy; let m = sm; let guard = 0;
        while ((y < ey || (y === ey && m <= em)) && guard < 36) {
          addMonth(`${y}-${String(m).padStart(2, '0')}`);
          m += 1; if (m > 12) { m = 1; y += 1; }
          guard += 1;
        }
      } else if (s) {
        addMonth(s);
      } else if (e) {
        addMonth(e);
      }
    });
    months.sort();

    // ── Годовая ось, а не «один месяц» (требование РП 18.11.2026) ────────
    // «Не информативный: я не вижу сверху весь год, а только 1 месяц.
    // Проверь как выглядит график Ганта в CRM и сделай так же».
    //
    // Раньше ось строилась ТОЛЬКО из месяцев заездов: заезд 05.07–12.08.2027
    // давал две колонки, и весь контекст года исчезал. Теперь ось — это
    // ВЕСЬ календарный год окна работ (12 колонок), а полосы заездов стоят
    // внутри него. Так видно, что работы — короткий отрезок в июле-августе,
    // а не «весь график».
    if (months.length) {
      const years = new Set(months.map((m) => m.slice(0, 4)));
      const year = [...years].sort()[0];
      // Год выбираем по ПЕРВОМУ месяцу окна: если заезды переходят через
      // новый год, вторая половина просто попадёт в январь следующего года
      // отдельной колонкой — как и в реальном календаре.
      for (let m = 1; m <= 12; m += 1) {
        addMonth(`${year}-${String(m).padStart(2, '0')}`);
      }
      // Заезды, вышедшие за пределы выбранного года, добавляем отдельно,
      // чтобы они не потерялись.
      const firstY = Number(year);
      const lastY = Number([...years].sort().slice(-1)[0]);
      for (let y = firstY + 1; y <= lastY; y += 1) {
        for (let m = 1; m <= 12; m += 1) {
          addMonth(`${y}-${String(m).padStart(2, '0')}`);
        }
      }
    }
    months.sort();
    const MONTH_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн',
      'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
    // ── Год не в каждой подписи (21.11.2026) ─────────────────────────────
    // Раньше каждая из 12 колонок подписывалась «янв 27», «фев 27» … — год
    // дублировался 12 раз и занимал половину ширины, из-за чего месяцы
    // слипались в кашу. Год теперь стоит ОДНОЙ строкой над осью, а подписи
    // месяцев — только названия. Если ось переходит через год, ко второй
    // половине добавляем год мелким шрифтом.
    const axisYears = new Set(months.map((m) => String(m).slice(0, 4)));
    const singleYear = axisYears.size === 1;
    const monthLabel = (key) => {
      const [y, m] = key.split('-').map(Number);
      const base = MONTH_SHORT[m - 1];
      return singleYear ? base : base + ' ' + String(y).slice(2);
    };

    // «дн. работ» читалось как «кампания идёт столько дней подряд». На деле
    // это ТРУДОСУТКИ всего объёма при текущем числе бригад — знаменатель ФОТ
    // и проживания в смете. При 3 заездах 407 трудосуток = ~136 на выезд,
    // а не 407 календарных дней (P2, 12.11.2026).
    //
    // Долю на заезд берём из ПЛАНА (он знает работу на объекте), а не из
    // visit_plan: там «дни» — сумма суток позиций, другая величина. На #2138
    // это 150 против 407, и подстановка дала бы «50 на заезд» вместо 136.
    const perTrip = Number(plan && plan.work_days_per_trip)
      || (visits.length && Number(totals.work_days)
        ? Math.round((Number(totals.work_days) / visits.length) * 10) / 10
        : null);
    // Число выездов показываем по ГРАФИКУ, а не по длине массива visits:
    // модель может назвать 3 выезда и перечислить один заезд, и подпись
    // «на заезд» пропадала, хотя делить было на что (3 × 136 = 407).
    const tripsForLabel = Math.max(
      Number(vp.trip_count) || 0,
      visits.length,
      plan && Number(plan.trip_count) || 0
    );
    let h = '<section class="rp-visit-plan" data-rp-visit-root="1">' +
      '<div class="rp-visit-plan__head">' +
        '<div><strong>График заездов</strong>' +
          '<span class="rp-visit-plan__sub">кто и когда едет на объект — без денег</span></div>' +
        '<div class="rp-visit-plan__metrics">' +
          // Переключатель масштаба оси живёт в шапке, а не в ячейке оси:
          // в оси он распирал колонку «Заезд» (21.11.2026).
          '<span class="rp-visit-axis__scale">' +
            '<button type="button" class="rp-visit-axis__btn' +
              (axisScale === 'month' ? ' is-on' : '') + '" data-rp-axis="month">месяц</button>' +
            '<button type="button" class="rp-visit-axis__btn' +
              (axisScale === 'quarter' ? ' is-on' : '') + '" data-rp-axis="quarter">квартал</button>' +
          '</span>' +
          '<span class="rp-visit-plan__mode rp-visit-plan__mode--' + esc(mode) + '">' +
            esc(modeText) + '</span>' +
          // ── Честная подпись вместо «5 заездов» без графика (01.12.2026) ──
          // На #2199 анализ дал trip_count = 5 и ОДНУ строку без дат. Бейдж
          // говорил «5 заездов», РП думал, что график есть, а смета умножала
          // дорогу на 5 без окон. Показываем, сколько строк реально с датами.
          (reality.unresolved
            ? '<span class="rp-visit-plan__gap" title="Смета умножит дорогу и проживание '
              + 'на заявленное число, но окон заездов нет — даты не заданы">'
              + '<b>' + esc(String(reality.declared)) + '</b> выезд(ов), '
              + 'строк с датами: <b>' + esc(String(reality.dated)) + '</b></span>'
            : (reality.dated > 0 && reality.rows > reality.dated
              ? '<span class="rp-visit-plan__gap" title="Заезды без дат не войдут в окна графика">'
                + '<b>' + esc(String(reality.dated)) + '</b> из <b>'
                + esc(String(reality.rows)) + '</b> с датами</span>'
              : '')) +
          (totals.work_days
            ? '<span title="Трудосутки всего объёма при текущем числе бригад — '
              + 'знаменатель ФОТ и проживания, а НЕ календарные дни кампании">'
              + '<b>' + esc(String(totals.work_days)) + '</b> трудосуток</span>'
            : '') +
          (perTrip && tripsForLabel > 1
            ? '<span><b>~' + esc(String(perTrip)) + '</b> на заезд</span>' : '') +
          (totals.person_hours
            ? '<span><b>' + esc(String(totals.person_hours)) + '</b> часов</span>' : '') +
        '</div>' +
      '</div>';

    // Баннер неопределённости — вопрос РП, а не догадка.
    if (vp.unconfirmed) {
      h += '<div class="rp-visit-plan__warn">' +
        '<b>Режим заездов не подтверждён.</b> В документах нет графика: ' +
        'непонятно, один это непрерывный заезд или несколько выездов. ' +
        'От этого зависят дорога, проживание и мобилизация в просчёте.' +
        '<div class="rp-visit-plan__warn-actions">' +
          '<button type="button" class="rp-visit-plan__btn" data-rp-visit-mode="continuous">Один непрерывный заезд</button>' +
          '<button type="button" class="rp-visit-plan__btn" data-rp-visit-mode="visits">Несколько выездов</button>' +
        '</div>' +
      '</div>';
    }

    // Заезд не влезает в СВОЁ окно — конкретный вопрос РП, а не общая тревога.
    const winFails = windowCheck.filter((w) => w && w.checked && w.ok === false);
    if (winFails.length) {
      h += '<ul class="rp-visit-plan__conflicts">' +
        winFails.map((w) => '<li>' + esc((w.label ? w.label + ': ' : '') + (w.message || '')) + '</li>').join('') +
      '</ul>';
    }

    // Конфликты источников (ТЗ vs ВОР, модель vs документы).
    if (conflicts.length) {
      h += '<ul class="rp-visit-plan__conflicts">' +
        conflicts.map((c) => '<li>' + esc(c.message || '') + '</li>').join('') +
      '</ul>';
    }

    // ── Нерабочие даты объясняем в ЛЮБОМ состоянии графика (01.12.2026) ──
    // Раньше предупреждение жило только в ветке «строк нет». На #2215 строки
    // есть (3), даты сняты — и РП видел график 2021–2022 без единого слова,
    // почему периоды не те, что в документах.
    if (droppedVisits > 0) {
      h += '<div class="rp-visit-plan__warn">'
        + '<b>У ' + esc(String(droppedVisits)) + ' заезд(ов) даты не из срока работ.</b> '
        + 'Похоже на цитаты из документов'
        + (droppedSpans.length ? ' (' + esc(droppedSpans.slice(0, 3).join('; ')) + ')' : '')
        + '. Даты сняты — впишите периоды в строках: по ним считаются дорога и проживание.'
        + '</div>';
    }

    if (!visits.length) {
      // ── Кнопка добавления остаётся всегда (01.12.2026) ────────────────
      // Здесь стоял return БЕЗ кнопки: при `visit_plan` с пустым `visits[]`
      // и заполненных сроках РП видел авто-период и не мог добавить заезд
      // вообще (карточка #2215). Пустой план — не тупик: рисуем период-под-
      // сказку и ту же кнопку, что и ниже.
      const auto = periodFromScheduleHtml(rj);
      const needN = Math.max(1, Number(vp.trip_count) || 1);
      h += auto
        ? auto
        : '<div class="rp-visit-plan__empty">Заездов нет: позиции без сроков. '
          + 'Заполните «Дату начала» и «Рабочих дней» — график построится по ним.</div>';
      // ── Число заездов без строк — это и есть корень дефекта ───────────
      // Смета уже умножает дорогу на N, а окон заездов нет. Не молчим:
      // предлагаем разложить число на строки одним кликом.
      if (needN > 1) {
        h += '<div class="rp-visit-plan__warn">'
          + '<b>Заездов указано ' + esc(String(needN)) + ', но строк пока нет.</b> '
          + 'Просчёт умножит дорогу и проживание на ' + esc(String(needN))
          + ', не зная их дат. Разложите на заезды — даты и бригада правятся здесь же.'
          + '<div class="rp-visit-plan__warn-actions">'
          + '<button type="button" class="rp-visit-plan__btn" data-rp-visit-split="' + needN + '">'
          + 'Разложить на ' + esc(String(needN)) + ' заездов</button>'
          + '</div></div>';
      }
      if (locked !== true) {
        h += '<button type="button" class="rp-visit-add" data-rp-visit-add="1">'
          + '<span aria-hidden="true">+</span> Добавить заезд'
          + '</button>';
      }
      h += '</section>';
      return h;
    }

    // Шапка таймлайна: две колонки — подпись заезда и ось. Число месяцев
    // живёт ВНУТРИ оси (grid со своими колонками), а не в шапке: иначе
    // 12 ячеек шапки распирали блок и налезали на «Заезд».
    const nowKey = (() => {
      const d = new Date();
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    })();
    const axisCellsList = months.length ? axisCells(months, nowKey) : [];
    const nCols = axisCellsList.length;
    h += '<div class="rp-visit-grid">' +
      '<div class="rp-visit-grid__label">Заезд</div>' +
      // Колонки «Даты» и «Действия» — те же, что у строк (02.12.2026):
      // без них шапка не совпадала с раскладкой и колонки «плавали».
      '<div class="rp-visit-grid__when">Даты</div>';
    if (months.length) {
      // ── Год отдельной строкой (21.11.2026) ─────────────────────────────
      // Раньше год печатался внутри первой ячейки и налезал на «янв»
      // (на экране «2027ян»), а каждая из 12 колонок подписывалась «янв 27»
      // — год дублировался 12 раз и подписи слипались. Теперь год один раз
      // над осью, месяцы — только названия, плюс видно единицу шкалы.
      const firstYear = String(months[0] || '').slice(0, 4);
      const lastYear = String(months[months.length - 1] || '').slice(0, 4);
      const yearText = firstYear === lastYear ? firstYear : firstYear + '—' + lastYear;
      h += '<div class="rp-visit-axis">' +
        // Класс `rp-visit-grid__year` оставлен рядом с `rp-visit-axis__year`:
        // тест ui-visit-gantt-year проверяет именно его, а стили в CSS есть у
        // обоих. Два класса на одном узле — без изменения вида.
        '<div class="rp-visit-axis__year rp-visit-grid__year">' +
          '<span class="rp-visit-axis__unit" title="Масштаб оси графика">Шкала</span>' +
          '<b>' + esc(yearText) + '</b>' +
        '</div>' +
        // ── Разбивка по годам (21.11.2026) ──────────────────────────────
        // На 5-летнем сроке 60 месячных колонок читались как одна лента:
        // где кончается год — непонятно. Полоса годов над месяцами делит
        // ось на отрезки по 12 месяцев и подписывает каждый.
        yearSpansHtml(months) +
        '<div class="rp-visit-grid__months" style="grid-template-columns:repeat(' +
          nCols + ',minmax(0,1fr))">' +
        axisCells(months, nowKey).map((c) => {
          const cls = (c.now ? 'is-now ' : '') + (c.yearStart ? 'is-year-start' : '');
          return '<span data-month="' + esc(c.key) + '"' +
            (cls ? ' class="' + cls.trim() + '"' : '') + '>' +
            esc(c.label) + '</span>';
        }).join('') +
        '</div>' +
      '</div>';
    }
    h += '</div>';

    resolved.forEach((v, i) => {
      const s = String(v.start || '').slice(0, 7);
      const e = String(v.end || '').slice(0, 7);
      // Колонки в масштабе оси: месяц или квартал. Индексы считаем по
      // ячейкам оси, иначе в квартальном режиме полоса встаёт не туда.
      const cells = axisCells(months, nowKey).map((c) => c.key);
      const cellOf = (monthKey) => {
        if (!monthKey) return -1;
        if (axisScale !== 'quarter') return cells.indexOf(monthKey);
        const [y, mo] = monthKey.split('-').map(Number);
        return cells.indexOf(y + '-Q' + (Math.floor((mo - 1) / 3) + 1));
      };
      const si = cellOf(s);
      const ei = cellOf(e);
      const spanMonths = cells.length
        ? Math.max(1, Math.min(cells.length - Math.max(0, si),
            (ei < 0 ? (si < 0 ? 0 : cells.length - 1) : ei) - Math.max(0, si) + 1))
        : 0;
      const startIdx = cells.length ? Math.max(0, si) : 0;

      // ── Раскладка строки: три зоны вместо каши (02.12.2026) ─────────────
      // Было: колонка 150–220px, а внутри неё название И два поля дат. Даты
      // переносились на вторую строку, название обрезалось, кнопка «бригада»
      // была без стилей и висела в статистике. РП: «выглядит отстойно».
      //
      // Стало: [номер + название] [даты] [действия] — каждая зона своя.
      h += '<div class="rp-visit-row" data-rp-visit-idx="' + i + '">' +
        '<div class="rp-visit-row__label">' +
          '<span class="rp-visit-row__num">' + (i + 1) + '</span>' +
          // ── Название заезда правится полем, а не prompt (01.12.2026) ──
          // prompt блокировал страницу и не давал увидеть соседние заезды.
          // Поле в строке — тот же паттерн, что у дат.
          (locked === true
            ? '<span class="rp-visit-row__name">' + esc(v.label || 'заезд') + '</span>'
            : '<input class="rp-visit-row__name rp-visit-row__name--edit" type="text"'
              + ' data-rp-visit-name="' + i + '" value="' + esc(v.label || ('Заезд ' + (i + 1))) + '"'
              + ' aria-label="Название заезда" maxlength="80">') +
        '</div>';

      // ── Даты отдельной зоной (02.12.2026) ─────────────────────────────
      // В колонке подписи им не хватало места: два `input[type=date]` в
      // 150–220px переносились и налезали друг на друга.
      h += '<div class="rp-visit-row__when">' + (locked === true
        ? '<span class="rp-visit-row__dates">'
          + esc([v.start, v.end].filter(Boolean).join(' — ') || 'даты не указаны') + '</span>'
        : '<span class="rp-visit-row__dates rp-visit-row__dates--edit">'
          + '<input type="date" data-rp-visit-start="' + i + '" value="' + esc(v.start || '') + '" aria-label="Начало заезда">'
          + '<span class="rp-visit-row__dash">—</span>'
          + '<input type="date" data-rp-visit-end="' + i + '" value="' + esc(v.end || '') + '" aria-label="Конец заезда">'
          + '</span>') + '</div>';

      // ── Действия: бригада и удаление — заметные кнопки (02.12.2026) ───
      // Раньше «бригада» была голым текстом без рамки в потоке статистики.
      // Класс `is-set` подсвечивает заезд, у которого состав уже задан.
      const crewSet = (() => {
        const mc = manualCrewForVisit(rj, v, i);
        return !!(mc && mc.roles && mc.roles.length);
      })();
      h += '<div class="rp-visit-row__acts">' +
        (locked === true ? '' :
          '<button type="button" class="rp-visit-btn rp-visit-btn--crew' + (crewSet ? ' is-set' : '') + '" '
          + 'data-rp-visit-crew="' + i + '" title="Задать состав бригады на этот заезд">'
          + '<span aria-hidden="true">👷</span> бригада</button>') +
        (locked === true ? '' :
          '<button type="button" class="rp-visit-btn rp-visit-btn--del" '
          + 'data-rp-visit-del="' + i + '" title="Удалить заезд" aria-label="Удалить заезд">'
          + '&times;</button>') +
        '</div>';

      if (months.length) {
        // Дорожка — сетка на N колонок оси: колонка полосы = колонка подписи.
        h += '<div class="rp-visit-row__track is-grid" style="grid-template-columns:repeat(' +
            nCols + ',minmax(0,1fr))">' +
          '<div class="rp-visit-bar" style="grid-column:' + (startIdx + 1) +
            ' / span ' + spanMonths + '">' +
            '<span>' + esc(barLabel(v)) + '</span>' +
          '</div>' +
          '<div class="rp-visit-row__cells" style="grid-template-columns:repeat(' +
            nCols + ',minmax(0,1fr))">' +
            Array.from({ length: nCols }, () => '<i></i>').join('') +
          '</div>' +
        '</div>';
      }

      h += '<div class="rp-visit-row__stats">' +
        '<span><b>' + esc(String(posCount(v))) + '</b> позиц.</span>' +
        (v.work_days != null
          ? '<span title="Трудосутки этого заезда — не календарные дни">'
            + '<b>' + esc(String(v.work_days)) + '</b> трудосут.</span>'
          : '') +
        (v.people_peak != null
          ? '<span><b>' + esc(String(v.people_peak)) + '</b> чел.</span>'
          : '') +
        (v.person_hours != null
          ? '<span><b>' + esc(String(v.person_hours)) + '</b> часов</span>'
          : '') +
        (v.incomplete_positions
          ? '<span class="rp-visit-row__gap">' + esc(String(v.incomplete_positions)) + ' без нормы</span>'
          : '') +
        // ── Бригада ИМЕННО этого заезда (01.12.2026) ─────────────────────
        // Раньше состав был один на весь срок: «в марте 3 слесаря, в апреле
        // 5» выразить было нечем, и просчёт считал людей по объёму.
        // Теперь у каждого заезда свой состав, и он главнее формулы.
        (() => {
          const mc = manualCrewForVisit(rj, v, i);
          if (mc && mc.roles && mc.roles.length) {
            const txt = mc.roles.map((r) => (r.role || r.role_code) + ' ' + r.count).join(', ');
            return '<span class="rp-visit-row__crew is-set" title="Бригада заезда — правка РП, '
              + 'просчёт берёт её, а не расчёт по объёму">'
              + '<b>' + esc(txt) + '</b></span>';
          }
          return v.people_peak != null
            ? '<span class="rp-visit-row__crew">бригада по объёму: <b>'
              + esc(String(v.people_peak)) + '</b></span>'
            : '';
        })() +
      '</div>' +
      // ── Состав бригады заезда: мини-таблица ролей (01.12.2026) ─────────
      // Вместо строки «слесарь 3, мастер 1» — селекты ролей и количество,
      // как в блоке «Бригада+роль». Открывается по кнопке, правка сразу
      // уходит в analysis_crew.visits[].
      (locked === true ? '' : visitCrewEditorHtml(rj, v, i)) +
      '</div>';
    });

    // ── Кнопка добавления заезда в самой карточке (21.11.2026) ──────────
    // Раньше график рисовался, но человек видел календарь без единой подписи
    // «куда нажать». Кнопка нужна видимая, а не в модалке Мимира.
    h += '<button type="button" class="rp-visit-add" data-rp-visit-add="1">' +
      '<span aria-hidden="true">+</span> Добавить заезд' +
      '</button>' +
      '<p class="rp-visit-plan__hint">Закрашенная полоса — бригада на объекте. ' +
      'Периоды задаются вручную; от их числа зависят дорога и мобилизация в просчёте.</p>' +
      '</section>';
    return h;
  }

  /**
   * Подпись внутри полосы заезда (21.11.2026).
   *
   * Было просто «2 поз.» — эту же цифру строка повторяла в статистике ниже,
   * то есть полоса не сообщала ничего нового. Теперь в полосе то, чего нет
   * в статистике: длительность. Если полоса узкая, цифра всё равно читается,
   * потому что текст короткий, а полный текст виден в title.
   */
  function barLabel(v) {
    const days = Number(v.work_days) || 0;
    const hasDates = !!(v.start && v.end);
    if (days > 0 && hasDates) return days + ' смен';
    if (days > 0) return days + ' смен';
    const n = posCount(v);
    return n > 0 ? n + ' поз.' : 'работы';
  }

  /**
   * Полоса годов над осью месяцев (21.11.2026).
   *
   * Зачем: на сроке 2+ года месячная ось превращается в длинную ленту, и
   * «янв» без года ничего не говорит. Полоса делит её на отрезки по годам
   * и подписывает каждый. На одном годе полоса не нужна — не занимает место.
   */
  function yearSpansHtml(months) {
    if (!months.length) return '';
    const groups = [];
    for (const m of months) {
      const y = String(m).slice(0, 4);
      const last = groups[groups.length - 1];
      if (last && last.year === y) last.n += 1;
      else groups.push({ year: y, n: 1 });
    }
    if (groups.length < 2) return '';
    return '<div class="rp-visit-years" style="grid-template-columns:repeat(' +
      groups.length + ',minmax(0,1fr))">' +
      groups.map((g) => '<span style="grid-column:span ' + g.n + '">' + esc(g.year) + '</span>').join('') +
      '</div>';
  }

  /**
   * Ячейки оси под выбранный масштаб (21.11.2026).
   *
   * `month` — по ячейке на месяц; `quarter` — по ячейке на квартал, подписи
   * «I кв 27». Это один и тот же временной отрезок, разная крупность шага:
   * данные не меняются, поэтому переключение безопасно.
   *
   * Год в подписи — только когда месяцев больше одного года: на 5-летнем
   * тендере 60 колонок «янв…дек» не говорили, какой это год, и график
   * читался как бесконечная лента (21.11.2026).
   */
  function axisCells(months, nowKey) {
    if (axisScale !== 'quarter') {
      const multiYear = new Set(months.map((m) => String(m).slice(0, 4))).size > 1;
      return months.map((m, mi) => {
        const yy = String(m).slice(2, 4);
        const prevYear = mi > 0 ? String(months[mi - 1]).slice(0, 4) : null;
        const yearStart = prevYear !== null && String(m).slice(0, 4) !== prevYear;
        let label = monthLabelOf(m);
        // Год печатаем на январe или на первой колонке — иначе на длинной
        // оси непонятно, где кончается год.
        if (multiYear && (yearStart || mi === 0)) label = label + ' ' + yy;
        return { key: m, label, now: m === nowKey, yearStart };
      });
    }
    const qs = [];
    const seen = new Set();
    const ROMAN = ['I', 'II', 'III', 'IV'];
    let prevYear = null;
    for (const m of months) {
      const [y, mo] = m.split('-').map(Number);
      const q = Math.floor((mo - 1) / 3);
      const key = y + '-Q' + (q + 1);
      if (seen.has(key)) continue;
      seen.add(key);
      const isNow = (() => {
        const d = new Date();
        return d.getFullYear() === y && Math.floor(d.getMonth() / 3) === q;
      })();
      qs.push({
        key,
        // Год только на первом квартале года: «I кв. 27», дальше «II кв.».
        label: ROMAN[q] + ' кв.' + (String(y) !== prevYear ? ' ' + String(y).slice(2) : ''),
        now: isNow,
        yearStart: prevYear !== null && String(y) !== prevYear
      });
      prevYear = String(y);
    }
    return qs;
  }

  /** Название месяца без года: год стоит отдельной строкой над осью. */
  const MONTH_SHORT_NAMES = ['янв', 'фев', 'мар', 'апр', 'май', 'июн',
    'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  function monthLabelOf(key) {
    const m = Number(String(key).slice(5, 7));
    return MONTH_SHORT_NAMES[m - 1] || String(key);
  }

  /** Сколько месяцев накрывает период заезда в сетке months. */  function monthSpan(startKey, endKey, months) {
    if (!months.length) return 1;
    const i = months.indexOf(startKey);
    const j = months.indexOf(endKey);
    if (i < 0 && j < 0) return 1;
    // ── Годовая ось: заезд может выйти за её пределы (18.11.2026) ────────
    // Раньше при промахе по индексу полоса считалась от нуля («from = 0»),
    // и заезд, начавшийся ДО первого месяца оси, растягивался на всю ось.
    // Теперь: начало вне оси → полоса начинается с первого месяца, конец
    // вне оси → заканчивается последним. Ширина ограничена длиной оси,
    // иначе `grid-column: N / span M` вылезает за сетку.
    const from = i < 0 ? 0 : i;
    const to = j < 0 ? (i < 0 ? 0 : months.length - 1) : j;
    return Math.max(1, Math.min(months.length - from, to - from + 1));
  }

  /**
   * Группирует позиции ДВ по периоду работ.
   *
   * Зачем: на #2138 603 позиции и 43 периода. Одна и та же позиция бывает
   * «март» и «декабрь» — это РАЗНЫЕ работы, их нельзя схлопывать, но и
   * плоским списком они нечитаемы. РП открывает свой месяц и видит его целиком:
   * позиций, работ, человеко-часов, людей.
   *
   * Позиции без периода идут в группу «без срока» в КОНЕЦ — это не «мусор»,
   * а работа, которую надо поставить в график.
   */
  function groupPositionsByPeriod(positions) {
    const groups = new Map();
    const noPeriod = [];
    for (const p of positions) {
      const label = String(p.period || '').trim();
      if (!label) { noPeriod.push(p); continue; }
      const k = periodKey(label);
      if (!groups.has(k)) {
        groups.set(k, { key: k, label: label, positions: [], works: 0, mh: 0, people: 0, days: 0 });
      }
      const g = groups.get(k);
      g.positions.push(p);
      const cc = Number(p.clean_count) > 0 ? Number(p.clean_count) : 1;
      g.works += cc;
      if (Number(p.mh) > 0) g.mh += Number(p.mh);
      g.people = Math.max(g.people, Number(p.people) || 0);
      if (Number(p.days) > 0) g.days += Number(p.days);
    }
    // ── Сортировка ПО КАЛЕНДАРЮ, а не по количеству работ ─────────────────
    // Раньше здесь было `sort((a,b) => b.works - a.works)`: месяцы шли в
    // порядке убывания объёма — май, сентябрь, март, апрель. Ведомость
    // читают как график, поэтому нужен январь → декабрь (жалоба 12.11.2026).
    //
    // Ключ периода приводим к числу месяцев: `parsePeriodToMonth` даёт
    // { from, to } в виде YYYYMM, а для составных периодов («май-июнь»,
    // «март, июль, сентябрь») берём САМЫЙ РАННИЙ месяц — так строка встаёт
    // в начало своего окна, а не после всех.
    const list = [...groups.values()].sort((a, b) => {
      const ma = periodSortKey(a.key, a.label);
      const mb = periodSortKey(b.key, b.label);
      if (ma !== mb) return ma - mb;
      // Внутри одного месяца — по объёму работ, чтобы крупное было выше.
      return (b.works || 0) - (a.works || 0) || String(a.label).localeCompare(String(b.label));
    });
    if (noPeriod.length) {
      // «Без срока» — всегда последним: это не месяц, а пробел в данных.
      list.push({ key: '__none__', label: 'без срока', positions: noPeriod, works: noPeriod.length, mh: 0, people: 0, days: 0 });
    }
    return list;
  }

  /**
   * Числовой ключ периода для календарной сортировки: YYYYMM.
   *
   * Понимает: «май», «май 2027», «октябрь 2027», «10.2027», «2027-10»,
   * «май-июнь», «март, июль, сентябрь 2027», «май либо июль 2027».
   * Для периода с несколькими месяцами берётся САМЫЙ РАННИЙ.
   * Непонятное — в конец (999999), чтобы не ломать порядок известных.
   *
   * @param {string} key — нормализованный ключ группы
   * @param {string} label — исходная подпись
   * @returns {number}
   */
  function periodSortKey(key, label) {
    const months = {
      январ: 1, феврал: 2, март: 3, апрел: 4, май: 5, мая: 5, июн: 6,
      июл: 7, август: 8, сентябр: 9, октябр: 10, ноябр: 11, декабр: 12
    };
    const src = String(label || key || '').toLowerCase();
    const yearMatch = src.match(/(20\d{2})/);
    const year = yearMatch ? Number(yearMatch[1]) : 0;

    // Числовая дата: 10.2027 / 2027-10
    const num = src.match(/\b(\d{1,2})[./-](20\d{2})\b/) || src.match(/\b(20\d{2})[./-](\d{1,2})\b/);
    let month = 0;
    if (num) {
      month = Number(num[1].length === 4 ? num[2] : num[1]);
    } else {
      // Ищем ВСЕ названия месяцев и берём самый ранний.
      for (const [stem, m] of Object.entries(months)) {
        if (new RegExp(stem).test(src)) {
          if (!month || m < month) month = m;
        }
      }
    }
    if (!month) return 999999;
    // Год нужен, только если он есть: без года считаем, что это тот же год,
    // иначе «май» уехал бы в начало до «января 2027».
    const y = year || 2000;
    return y * 100 + month;
  }

  /** Заголовок периода: свёрнут/развёрнут, с подытогами. */
  function renderPeriodHead(g) {
    const collapsed = collapsedPeriods.has(g.key);
    const mhText = g.mh > 0 ? Math.round(g.mh).toLocaleString('ru') + ' часов' : '';
    const peopleText = g.people > 0 ? g.people + ' чел' : '';
    return '<button type="button" class="rp-dv-period__head' + (collapsed ? ' is-collapsed' : '') + '"' +
        ' data-rp-period="' + esc(g.key) + '">' +
        '<span class="rp-dv-period__chev" aria-hidden="true">' + (collapsed ? '▸' : '▾') + '</span>' +
        '<span class="rp-dv-period__label">' + esc(g.label) + '</span>' +
        '<span class="rp-dv-period__metrics">' +
          '<b>' + g.positions.length + '</b> поз.' +
          (g.works > g.positions.length ? ' · <b>' + g.works + '</b> работ' : '') +
          (mhText ? ' · <b>' + mhText + '</b>' : '') +
          (peopleText ? ' · <b>' + peopleText + '</b>' : '') +
        '</span>' +
      '</button>';
  }

  /**
   * Справочник категорий и методов для выбора прямо в карточке.
   *
   * ── Почему не зависит от sessionUid (19.11.2026) ─────────────────────────
   * Раньше грузился только через `/stage` сессии, а реестр её не передаёт:
   * в карточке оставалось 2 опции («категория…» и текущая), выбрать норму
   * было негде. Теперь источник — тендер: сессия анализа у него либо уже
   * есть, либо создаётся тем же запросом, что и у кнопки Мимира.
   */
  let normCategories = null;
  let normCategoriesLoading = null;

  function loadNormCategories(tenderId, sessionUid) {
    if (normCategories !== null) return Promise.resolve(normCategories);
    if (normCategoriesLoading) return normCategoriesLoading;
    const token = localStorage.getItem('asgard_token') || '';
    const H = { Authorization: 'Bearer ' + token };
    const fromStage = (uid) => fetch('/api/tkp-quick/sessions/' + encodeURIComponent(uid) + '/stage',
      { headers: H })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => (d && Array.isArray(d.categories) ? d.categories : null));

    const load = async () => {
      // 1) Сессия уже известна — справочник оттуда.
      if (sessionUid) {
        const c = await fromStage(sessionUid).catch(() => null);
        if (c && c.length) return c;
      }
      // 2) Иначе — сессия анализа этого тендера (переиспользуется, если есть).
      if (!tenderId) return [];
      const started = await fetch('/api/tenders/' + tenderId + '/rp-review/start-quick', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, H),
        body: JSON.stringify({ phase: 'analysis' })
      }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      const uid = started && started.session_uid;
      if (!uid) return [];
      const c = await fromStage(uid).catch(() => null);
      return c || [];
    };

    normCategoriesLoading = load()
      .then((cats) => { normCategories = Array.isArray(cats) ? cats : []; return normCategories; })
      .catch(() => { normCategories = []; return normCategories; })
      .finally(() => { normCategoriesLoading = null; });
    return normCategoriesLoading;
  }

  function normCats() {
    return Array.isArray(normCategories) ? normCategories : [];
  }

  /**
   * Русская подпись кода: `vessels` → «Ёмкости и резервуары».
   *
   * ── Зачем (20.11.2026) ───────────────────────────────────────────────────
   * Коды справочника — латиница (`vessels`, `clean`, `hydro`). В селектах мы
   * показываем русские названия из `title`, но коды попадают и в текст:
   * просмотр карточки, сводка техплана, ТКП. РП и ТО английского не знают —
   * «clean» им ничего не говорит.
   *
   * Берём из уже загруженного справочника (отдельный файл-словарь не нужен):
   * он приходит с сервера вместе с названиями. Если код неизвестен —
   * возвращаем как есть, чтобы не потерять данные.
   */
  /**
   * Подписи для режима чтения, когда справочник недоступен (21.11.2026).
   *
   * ТО открывает карточку только на просмотр, а `loadNormCategories` идёт
   * через `start-quick`, который создаёт сессию анализа. Проверяющему она
   * не нужна: достаточно показать человеческие названия категорий и методов.
   * Без этого в карточке печаталось «pipelines · hydro» — латиница, которую
   * ТО не читает (проверено живым прогоном).
   */
  const CAT_RU = {
    pipes: 'Трубопроводы', pipelines: 'Трубопроводы', tubes: 'Трубные пучки ТО',
    vessels: 'Ёмкости и резервуары', avo: 'АВО', boilers: 'Котлы',
    exchangers: 'Теплообменники', tanks: 'Резервуары', repair_weld: 'Ремонт и сварка',
    service: 'Услуги и документация', cleaning: 'Очистка', mechanics: 'Механика'
  };
  const METHOD_RU = {
    hydro: 'Гидродинамика', gdo: 'ГДО', chemical: 'Химическая промывка',
    mechanical: 'Механическая', sandblast: 'Пескоструйная', clean: 'Очистка',
    support: 'Обеспечение работ', demontage: 'Демонтаж', repair: 'Ремонт',
    weld: 'Сварка', degas: 'Дегазация', hand: 'Ручная'
  };

  function catLabel(code) {
    const c = String(code || '');
    if (!c) return '';
    const hit = normCats().find((x) => x.code === c);
    if (hit && hit.title) return hit.title;
    // Справочник не загружен или категории в нём нет — берём словарь.
    return CAT_RU[c] || c;
  }

  /**
   * Продуктивные часы одной смены — та же величина, что `h_net` в расчёте
   * бригады (длина смены минус потери). Нужна, чтобы поля «чел.» и «дн.» в
   * строке ДВ давали те же часы, что и блок бригады, иначе строка показывала
   * бы одно, а итог другое.
   *
   * `rj` передаётся явно: функция объявлена на уровне модуля, а `reportJson`
   * живёт внутри `open` — обращение к нему давало ReferenceError.
   */
  function productiveHoursPerShift(rj) {
    const src = rj || {};
    const sch = (src.tech_json && src.tech_json.schedule) || src.schedule || {};
    const direct = Number(sch.h_net);
    if (direct > 0) return direct;
    const shiftH = Number(sch.shift_hours) > 0 ? Number(sch.shift_hours) : 12;
    const net = shiftH - 165 / 60;
    return net > 0 ? net : shiftH;
  }

  function methodLabel(categoryCode, methodCode) {
    const m = String(methodCode || '');
    if (!m) return '';
    const cat = normCats().find((x) => x.code === String(categoryCode || ''));
    let list = [];
    if (cat) {
      list = Array.isArray(cat.methods_json) ? cat.methods_json : [];
      if (typeof cat.methods_json === 'string') {
        try { list = JSON.parse(cat.methods_json) || []; } catch (_) { list = []; }
      }
    }
    const hit = list.find((x) => x.code === m);
    // В справочнике поле называется `label` — см. пояснение в methodSelect.
    if (hit) return hit.label || hit.title || m;
    // Справочник не загружен (режим чтения у ТО) — берём словарь.
    return METHOD_RU[m] || m;
  }

  /**
   * Категория и метод позиции — выбором из справочника `work_norm_categories`.
   *
   * ── Почему выбор, а не текст (19.11.2026, F-1) ───────────────────────────
   * Пока категории не было, позиция не проходила этап: сервер писал
   * «категория не определена», «Дальше» блокировалось, а задать категорию
   * было негде — селект метода строился ПО категории и оставался пустым.
   */
  function categorySelect(p) {
    const cats = normCats();
    const cur = String(p.category_code || '');
    const opts = cats.map((c) => '<option value="' + esc(c.code) + '"' +
      (c.code === cur ? ' selected' : '') + '>' + esc(c.title || c.code) + '</option>').join('');
    // Если категория модели не в справочнике — показываем как есть, чтобы
    // правка не стёрла значение молча.
    const extra = cur && !cats.some((c) => c.code === cur)
      ? '<option value="' + esc(cur) + '" selected>' + esc(cur) + '</option>' : '';
    return '<select class="rp-dv-field rp-dv-field--cat" data-rp-dv-field="category_code" ' +
      'title="Вид работ — из него берётся норма выработки" aria-label="Вид работ">' +
      '<option value="">— выберите вид работ —</option>' + extra + opts + '</select>';
  }

  function methodSelect(p) {
    const cats = normCats();
    const cat = cats.find((c) => c.code === p.category_code) || null;
    let methods = [];
    if (cat) {
      methods = Array.isArray(cat.methods_json) ? cat.methods_json : [];
      if (typeof cat.methods_json === 'string') {
        try { methods = JSON.parse(cat.methods_json) || []; } catch (_) { methods = []; }
      }
    }
    const cur = String(p.method_code || '');
    // Сохранённый метод обязан быть в списке, иначе select «теряет» значение.
    if (cur && !methods.some((m) => m.code === cur)) methods = methods.concat([{ code: cur, label: cur }]);
    // ── Название метода: `label`, а не `title` (21.11.2026) ──────────────
    // В `work_norm_categories.methods_json` поле называется `label`
    // («Зачистка», «Гидроструй», «Протравка»). Код читал `title || code`,
    // и 13 из 14 категорий показывали ЛАТИНИЦУ: clean, hydro, gdo, chem…
    // РП не мог понять, что выбирает. Теперь порядок: label → title → code.
    const methodLabelOf = (m) => m.label || m.title || m.code;
    const opts = methods.map((m) => '<option value="' + esc(m.code) + '"' +
      (m.code === cur ? ' selected' : '') + '>' + esc(methodLabelOf(m)) + '</option>').join('');
    return '<select class="rp-dv-field rp-dv-field--method" data-rp-dv-field="method_code" ' +
      'title="Как чистим — от метода зависят норма и техника" aria-label="Как чистим">' +
      '<option value="">— выберите способ —</option>' + opts + '</select>';
  }

  /**
   * Дополнительные поля, которых требует норма (23.11.2026).
   *
   * ── Почему из схемы, а не списком в коде ────────────────────────────────
   * У 13 услуг из 42 не было ни одного способа довести расчёт до числа:
   * трубопроводы отвечали «Укажите Ду, мм», сварка — «Укажите число стыков»,
   * такелаж — «Укажите число подъёмов», и вписать эти числа было НЕГДЕ.
   * Норма отказывалась считать, а карточка не показывала поле.
   *
   * Сервер уже знает, какие поля нужны: `input_schema_json` категории и
   * метода (это источник правды и для расчёта). Достаточно его показать.
   * Новый метод/категория в справочнике — поле появится само, без правки
   * фронта.
   *
   * Поля, которые карточка уже показывает (название, объём, единица,
   * загрязнение, период, технология), здесь не дублируются: «объёмные»
   * поля схемы заполняются из колонки «Сколько».
   */
  function normExtraFieldsHtml(p) {
    const cats = normCats();
    const cat = cats.find((c) => c.code === p.category_code) || null;
    if (!cat) return '';
    let schema = cat.input_schema_json || {};
    if (typeof schema === 'string') {
      try { schema = JSON.parse(schema) || {}; } catch (_) { schema = {}; }
    }
    const methodSchema = (schema.methods && schema.methods[p.method_code]) || null;
    const fields = (methodSchema && Array.isArray(methodSchema.fields)) ? methodSchema.fields : [];
    if (!fields.length) return '';

    // ── Какие поля уже закрыты колонкой «Сколько» ────────────────────────
    // Схема объявляет и объёмное поле, и уточняющие. Показывать объёмное
    // второй раз бессмысленно — но ТОЛЬКО если единица объёма реально
    // совпадает. Раньше здесь стоял список имён, и «joints» выпадал всегда:
    // у сварки оставался один «Ду» без самого главного — числа стыков
    // (найдено прогоном 23.11.2026).
    //
    // Теперь решает единица: объём в «шт» закрывает qty, но НЕ закрывает
    // стыки; объём в «м» закрывает length_m, но не «число пластин».
    const unitRaw = String((p && p.unit) || '').trim().toLowerCase();
    const coversKey = (key) => {
      const u = unitRaw;
      if (!u) return false;
      if (key === 'length_m') return /^(м|п\.?м|пм|пог\.?м|м\.?п)$/.test(u);
      if (key === 'surface_m2') return /^(м2|м²|кв)$/.test(u);
      if (key === 'volume_m3' || key === 'circuit_m3') return /^(м3|м³|куб)$/.test(u);
      if (key === 'tubes') return /труб/.test(u) || (String(p.category_code) === 'tubes' && /^(шт|штук)$/.test(u));
      if (key === 'joints') return /стык|шов/.test(u);
      if (key === 'plates' || key === 'plates_count') return /пластин/.test(u);
      if (key === 'qty') return /^(шт|компл|апп\.?|аппарат)$/.test(u);
      if (key === 'mass_t') return /^(т|тн|тонн)/.test(u);
      if (key === 'cycles') return /^цикл/.test(u);
      return false;
    };

    // `diameter_mm` и `length_m` у трубных пучков — это геометрия трубки,
    // у них свои поля с понятными подписями (Ø мм, L мм).
    const isTubes = String(p.category_code || '') === 'tubes'
      || (String(p.category_code || '') === 'avo' && p.method_code === 'tubes');

    const cur = (p.norm_inputs && typeof p.norm_inputs === 'object') ? p.norm_inputs : {};
    const out = [];
    for (const f of fields) {
      if (!f || !f.key) continue;
      if (coversKey(f.key)) continue;
      if (isTubes && (f.key === 'diameter_mm' || f.key === 'length_m')) continue;

      const label = String(f.label || f.key);
      const unit = String(f.unit || '');
      const title = esc(label + (unit ? ' (' + unit + ')' : '')
        + (f.optional ? ' — необязательно' : ' — без этого норма не посчитает'));
      const val = cur[f.key] != null ? String(cur[f.key]) : '';

      if (f.type === 'checkbox') {
        out.push('<label class="rp-dv-xfield rp-dv-xfield--check" title="' + title + '">' +
          '<input type="checkbox" data-rp-dv-norm-input="' + esc(f.key) + '"' +
            (val === 'true' || val === '1' ? ' checked' : '') + '/>' +
          '<span>' + esc(label) + '</span></label>');
      } else {
        const isNum = !/product_type|cover|layers_label/i.test(f.key);
        out.push('<label class="rp-dv-xfield" title="' + title + '">' +
          '<input class="rp-dv-field rp-dv-xfield__inp" ' +
            (isNum ? 'type="number" step="any" min="0" ' : 'type="text" ') +
            'data-rp-dv-norm-input="' + esc(f.key) + '" ' +
            'value="' + esc(val) + '" placeholder="' + esc(label) + '" ' +
            'aria-label="' + esc(label) + '"/>' +
          (unit ? '<i class="rp-dv-xfield__unit">' + esc(unit) + '</i>' : '') +
        '</label>');
      }
    }
    if (!out.length) return '';
    return '<div class="rp-dv-xfields" data-rp-dv-xfields="1">' + out.join('') + '</div>';
  }

  /**
   * Источник часов по-русски.
   *
   * ── Почему не просто `p.norm_source` (21.11.2026) ───────────────────────
   * В старых карточках `norm_source` записан кодом нормы: «норма
   * vessel_days_per_100m3». Латиница под часами ничего не говорит РП и
   * выглядит как недоделка. Если в строке нет русских слов — показываем
   * нейтральное «по норме», а не код.
   */
  /**
   * Режим расчёта часов в строке ДВ.
   *
   * Требование РП: «нужно 2 варианта — вручную и справочник». Сделано три,
   * потому что ручной ввод бывает двух видов:
   *   norm  — взять норму из справочника (часы приходят сами);
   *   crew  — задать людей и дни (часы = чел × дн × продуктивные часы);
   *   hours — вписать часы напрямую (нормы нет, состав неизвестен).
   *
   * Режим хранится в `p.labor_mode`. Старые карточки без поля определяются
   * по данным: есть `norm_code` — норма; есть `crew_size` и `crew_days` —
   * люди; иначе часы вручную.
   */
  /**
   * Селект «в какой заезд входит позиция».
   *
   * Показываем только когда заездов больше одного: при одном заезде привязка
   * бессмысленна и только занимает место в строке.
   *
   * Требование РП: «как считать 2 и более заездов, если там разные бригады».
   * Часы каждого заезда уже считаются по `position_ids` в crew-plan-live —
   * здесь закрываем недостающее звено: саму привязку позиции.
   */
  function visitSelect(p) {
    const vp = (window.__rpVisitPlan && window.__rpVisitPlan()) || null;
    const visits = Array.isArray(vp && vp.visits) ? vp.visits : [];
    if (visits.length < 2) return '';
    const cur = String((p && p.visit_id) || '');
    const opts = visits.map((v, i) => {
      const id = String(v.id || ('v' + (i + 1)));
      const label = String(v.label || ('Заезд ' + (i + 1))).slice(0, 28);
      return '<option value="' + esc(id) + '"' + (id === cur ? ' selected' : '') + '>'
        + esc(label) + '</option>';
    }).join('');
    return '<select class="rp-dv-field rp-dv-field--visit" data-rp-dv-field="visit_id" '
      + 'title="В какой заезд входит эта позиция" aria-label="Заезд">'
      + '<option value="">— заезд —</option>' + opts + '</select>';
  }

  function laborMode(p) {
    const m = String((p && p.labor_mode) || '');
    if (m === 'norm' || m === 'crew' || m === 'hours') return m;
    if (p && p.norm_code) return 'norm';
    if (p && Number(p.crew_size) > 0 && Number(p.crew_days) > 0) return 'crew';
    return p && Number(p.mh) > 0 ? 'hours' : 'norm';
  }

  /**
   * Часы позиции — только ручной ввод (10.12.2026).
   *
   * Калькулятор «по норме / люди×дни / Ø×L» убран: РП сам вписывает сухую
   * трудоёмкость. Число — на ВЕСЬ объём строки при 1 установке / 1 насосе /
   * 1 бригаде; система на шт не умножает. Старые `labor_mode`/`norm_*` в
   * данных не трогаем — показываем уже сохранённый `mh`.
   */
  function laborInputsHtml(p) {
    const mh = (p && Number(p.mh) > 0) ? esc(String(p.mh)) : '';
    const tip = 'Сухая трудоёмкость на весь объём строки при 1 установке / 1 насосе / 1 бригаде. '
      + 'Не на 1 шт — система не умножает. Без мастеров и ИТР.';
    return '<input class="rp-dv-field rp-dv-field--mh" type="number" step="any" min="0" '
      + 'data-rp-dv-field="mh" value="' + mh + '" required aria-required="true" '
      + 'placeholder="чел·ч" title="' + esc(tip) + '" '
      + 'aria-label="Сухая трудоёмкость, чел·ч на всю строку"/>';
  }

  /** @deprecated UI больше не рисует селект режима — оставлен для старых вызовов. */
  function laborModeSelect(_p) {
    return '';
  }

  /**
   * Сравнение норм, когда они дают разный результат.
   *
   * Требование РП: «оставить обе, а в карточке показывать сравнение и вопрос
   * РП — пусть решает по объекту». Часы идут в ФОТ, поэтому разницу в треть
   * нельзя прятать: показываем цифру и подпись, откуда она.
   */
  function normAlternativesHtml(p) {
    const alts = Array.isArray(p && p.norm_alternatives) ? p.norm_alternatives : [];
    if (!alts.length) return '';
    // ── Выбираем самую близкую по смыслу (21.11.2026) ────────────────────
    // В справочнике бывают нормы про другое: «Очистка стенок приёмных
    // бункеров… от смерзшегося угля» тоже в м²/смену и тоже для ёмкостей,
    // но к зачистке резервуара отношения не имеет. Брать первую попавшуюся
    // значит показать 39 чел·ч вместо 24 и запутать РП.
    // Сравниваем слова названия нормы с названием позиции: больше общих —
    // ближе.
    const words = (s) => String(s || '').toLowerCase()
      .replace(/[^а-яёa-z0-9]+/g, ' ')
      .split(' ')
      .filter((w) => w.length >= 4);
    const posWords = new Set(words(p && p.name));
    // «Ключевые» слова категории: у ёмкостей это «зачистка», «ёмкость»,
    // «резервуар». Нормы про «стенки приёмных бункеров от смерзшегося угля»
    // тоже про ёмкости, но к зачистке резервуара отношения не имеют.
    const CATEGORY_HINTS = {
      vessels: ['зачистка', 'ёмкост', 'емкост', 'резервуар', 'рвс'],
      tubes: ['трубк', 'пучок', 'гдо', 'гмо'],
      mount: ['демонтаж', 'металлоконструкц', 'погрузк', 'перевозк']
    };
    const hints = CATEGORY_HINTS[String((p && p.category_code) || '')] || [];
    const baseMh = Math.abs(Number(p && p.mh) || 0);
    const scored = alts
      .filter((a) => a && Number(a.mh) > 0)
      .map((a) => {
        const src = String(a.source || '').toLowerCase();
        let hits = 0;
        for (const w of words(a.source)) if (posWords.has(w)) hits += 2;
        for (const h of hints) if (src.includes(h)) hits += 3;
        // Близость по величине: между 9 и 24 при текущих 9 выбираем 24, но
        // между 39 (чужая работа) и 24 (та же работа) — 24. Считаем по
        // порядку величины, а не по абсолютной разнице.
        const ratio = baseMh > 0 ? Math.abs(Number(a.mh) - baseMh) / baseMh : 0;
        if (ratio < 2) hits += 2;
        return { a, hits };
      })
      .sort((x, y) => y.hits - x.hits);
    if (!scored.length) return '';
    const alt = scored[0].a;
    // ── Вариант нормы — ВЫБОР, а не справка (23.11.2026) ────────────────
    // Было `<span>` со сравнением в `title`: увидеть цифру можно, выбрать
    // нельзя. При этом разница между нормами идёт прямо в ФОТ (для 39 м³
    // зачистки — 9 против 24 чел·ч), и решать должен РП по объекту.
    // Теперь это кнопка: нажатие пересчитывает строку по этой норме.
    return '<button type="button" class="rp-dv-norm-alt" data-rp-dv-act="use-alt"'
      + ' data-rp-dv-rate="' + esc(String(alt.rate_code || '')) + '"'
      + ' title="' + esc('Пересчитать по этой норме: ' + alt.source) + '">'
      + 'другой вариант: ' + esc(String(Math.round(Number(alt.mh)))) + ' чел·ч'
      + '<i class="rp-dv-norm-alt__go">выбрать</i>'
      + '</button>';
  }

  /**
   * Период позиции — двумя датами вместо свободного текста (21.11.2026).
   *
   * Почему: пока период был текстом («сентябрь», «IV кв»), график заездов
   * не мог построить полосы — из текста не получается дата. Теперь человек
   * выбирает начало и конец. Если в старой записи остался текст, он виден
   * подсказкой: ничего не теряем и не притворяемся, что даты уже есть.
   */
  function periodInputsHtml(p) {
    const from = String(p.period_start || '').slice(0, 10);
    const to = String(p.period_end || '').slice(0, 10);
    const legacy = String(p.period || '').trim();
    const legacyHint = legacy && !from && !to
      ? '<span class="rp-dv-period__legacy" title="Период из документа — выберите даты, '
        + 'чтобы график построился">из документа: ' + esc(legacy) + '</span>'
      : '';
    return '<div class="rp-dv-period__fields">' +
        '<input class="rp-dv-field rp-dv-field--date" type="date" ' +
          'data-rp-dv-field="period_start" value="' + esc(from) + '" ' +
          'required aria-required="true" ' +
          'title="Начало работ" aria-label="Начало работ"/>' +
        '<span class="rp-dv-period__dash" aria-hidden="true">—</span>' +
        '<input class="rp-dv-field rp-dv-field--date" type="date" ' +
          'data-rp-dv-field="period_end" value="' + esc(to) + '" ' +
          'required aria-required="true" ' +
          'title="Конец работ" aria-label="Конец работ"/>' +
      '</div>' + legacyHint;
  }

  /**
   * Проверка строк объёмов перед «готово» / закрытием анализа (10.12.2026).
   * Без mh и дат ломаются график заездов и подбор бригады — гейт на фронте.
   */
  function assertDvRowsComplete(positions) {
    const list = Array.isArray(positions) ? positions : [];
    const messages = [];
    list.forEach((p, i) => {
      const miss = [];
      if (!String((p && p.name) || '').trim()) miss.push('название');
      if (!(Number(p && p.volume) > 0)) miss.push('объём');
      if (!(Number(p && p.mh) > 0)) miss.push('чел·ч');
      if (!String((p && p.period_start) || '').slice(0, 10)) miss.push('дата начала');
      if (!String((p && p.period_end) || '').slice(0, 10)) miss.push('дата конца');
      if (miss.length) messages.push('строка ' + (i + 1) + ': ' + miss.join(', '));
    });
    return { ok: messages.length === 0, messages: messages };
  }

  function normSourceText(p) {
    if (!p) return '';
    // ── Сухая трудоёмкость (10.12.2026) ─────────────────────────────────
    // Калькулятор норм убран. Подпись всегда говорит, что значит число:
    // весь объём строки, 1 установка / 1 насос / 1 бригада, не × шт.
    if (Number(p.mh) > 0) {
      return 'сухая: 1 уст. / 1 насос / 1 бригада · на всю строку';
    }
    return 'впишите чел·ч на весь объём (1 бригада)';
  }

  /**
   * Категория объекта на анализе.
   *
   * ── Почему это отдельный блок, а не поле в бригаде ──────────────────────
   * От категории зависит ставка смены из тарифной сетки (земля 5500,
   * тяжёлая земля 6500, МЛСП 8000–9000, склад 5000), а через неё — весь
   * ФОТ и цена. Если категорию не поставить, смета берёт дефолт из кода,
   * и сумма врёт на десятки процентов.
   *
   * ── Кто ставит ──────────────────────────────────────────────────────────
   * Мимир определяет по документам (его промпт уже требует site_category),
   * РП может поправить — тогда ставим пометку «выбрал РП», чтобы руководство
   * видело, где модель ошибалась. Не определена — честно пишем «не задана»,
   * а не прячемся за «земля по умолчанию».
   */
  const SITE_CATEGORY_OPTIONS = [
    { id: 'ground', label: 'Земля' },
    { id: 'ground_hard', label: 'Земля · тяжёлые' },
    { id: 'mlsp', label: 'МЛСП' },
    { id: 'warehouse', label: 'Склад / цех' }
  ];
  // Ставки за смену — только для подсказки «сколько это в деньгах».
  // Источник истины — field_tariff_grid, значения приходят из rate-basis.
  const SITE_RATE_HINT = {
    ground: 5500,
    ground_hard: 6500,
    mlsp: 8000,
    warehouse: 5000
  };

  function renderSiteCategoryBlock(rj, isLocked) {
    const raw = rj && rj.site_category;
    const cur = normalizeSiteCategory(raw);
    const byMimir = !!(rj && rj.site_category_by_mimir);
    const sourceLabel = cur
      ? (byMimir ? 'определил Мимир' : 'выбрал РП')
      : '';
    const rateHint = cur && SITE_RATE_HINT[cur]
      ? '<span class="rp-site__rate">слесарь ' + SITE_RATE_HINT[cur].toLocaleString('ru')
        + ' ₽/смена · тарифная сетка</span>'
      : '';

    let ih = '';
    if (isLocked) {
      ih += cur
        ? '<div class="rp-site__value"><b>' + esc(siteCategoryLabel(cur)) + '</b>'
          + (sourceLabel ? ' <span class="rp-site__src">' + esc(sourceLabel) + '</span>' : '') + '</div>'
        : '<div class="rp-site__missing">Категория объекта не задана</div>';
      ih += rateHint;
    } else {
      ih += renderSeg('site_category', SITE_CATEGORY_OPTIONS, cur || '', false);
      ih += '<div class="rp-site__row">' + rateHint
        + (sourceLabel ? '<span class="rp-site__src">' + esc(sourceLabel) + '</span>' : '')
        + '</div>';
      if (!cur) {
        ih += '<p class="rp-site__hint">Без категории смета возьмёт ставку по умолчанию, '
          + 'и ФОТ разойдётся с табелем. Мимир ставит её по документам; если не поставил — '
          + 'выберите сами и напишите причину в рисках.</p>';
      }
    }

    return '<div class="rp-site-block" data-rp-site-block="1">'
      + '<div class="rp-site-block__head">Категория объекта'
      + '<span class="rp-site-block__sub">от неё зависит ставка смены и ФОТ</span></div>'
      + ih + '</div>';
  }

  function siteCategoryLabel(id) {
    const row = SITE_CATEGORY_OPTIONS.find((c) => c.id === id);
    return row ? row.label : (id || '—');
  }

  /**
   * Мимир отдаёт MLSP|LAND|LAND_HEAVY|WAREHOUSE, тарифная сетка ждёт
   * mlsp|ground|ground_hard|warehouse. Одна функция на весь фронт —
   * чтобы карточка и просчёт не разошлись в толковании.
   */
  function normalizeSiteCategory(raw) {
    const s = String(raw == null ? '' : raw).trim().toLowerCase();
    if (!s) return null;
    if (['mlsp', 'ground', 'ground_hard', 'warehouse'].includes(s)) return s;
    if (s === 'land') return 'ground';
    if (s === 'land_heavy' || s === 'landheavy') return 'ground_hard';
    if (/млсп|платформ|морск/.test(s)) return 'mlsp';
    if (/тяжёл|вредн|шахт|зимов|арктик|газоопасн/.test(s)) return 'ground_hard';
    if (/склад|цех/.test(s)) return 'warehouse';
    if (/земл|площадк/.test(s)) return 'ground';
    return null;
  }

  function renderDvBlock(rj, isLocked) {
    const positions = Array.isArray(rj && rj.dv_positions) ? rj.dv_positions : [];
    const locked = !!isLocked;
    if (!positions.length && locked) return '';

    const foulingMap = { light: 'лёгкие', medium: 'средние', heavy: 'тяжёлые' };
    const foulingCls = { light: 'is-light', medium: 'is-medium', heavy: 'is-heavy' };
    const agreed = positions.filter((p) => p.approved).length;
    const blocked = positions.filter((p) => p.needs_classification).length;

    // Единицы — только те, что понимает справочник норм. «п.м трубок» и
    // подобные склейки не годятся: норма их не примет.
    //
    // ── Без дублей (23.11.2026) ─────────────────────────────────────────
    // В списке стояли «м²», «м3» и «м2» — три пункта об одном. Новый
    // человек не понимал, чем они отличаются (ничем: разбор единиц
    // нормализует и «м²», и «м2»). Оставляем по одному написанию.
    const UNITS = ['м²', 'м³', 'п.м', 'т', 'шт', 'кг', 'компл', 'Гкал', 'апп.', 'м'];
    // Алиасы: сохранённая в карточке «м3»/«м2» должна найти свою опцию,
    // иначе правка молча теряла единицу.
    const UNIT_ALIAS = { м3: 'м³', м2: 'м²', 'м.': 'м' };
    const unitOf = (u) => UNIT_ALIAS[String(u || '').trim()] || String(u || '').trim();

    let h = '<div class="rp-review-dv-block" data-rp-dv-root="1">' +
      '<div class="rp-review-dv-head">' +
        '<div><strong>Объёмы работ</strong>' +
        '<span class="rp-review-dv-sub">' +
          (locked
            ? 'что разобрал Мимир по документам'
            : 'можно править: изменить, удалить или добавить строку') +
        '</span></div>' +
        '<div class="rp-review-dv-metrics">' +
          '<span><b data-rp-dv-count>' + positions.length + '</b> позиц.</span>' +
          '<span' + (agreed ? '' : ' class="is-dim"') + '><b data-rp-dv-agreed>' + agreed + '</b> согласовано</span>' +
          (blocked ? '<span class="is-warn"><b>' + blocked + '</b> без метода</span>' : '') +
        '</div>' +
      '</div>';

    // Пустая ДВ: не тупик, а приглашение заполнить руками.
    if (!positions.length) {
      h += '<div class="rp-dv-empty-manual">' +
        'Мимир не нашёл позиций в документах. Заполните ведомость вручную — ' +
        'анализ можно закрыть и без автоматического разбора.' +
        '</div>';
    }

    h += '<div class="rp-review-dv-list">';

    // ── Легенда и подписи колонок (20.11.2026) ────────────────────────────
    // Раньше объяснение жило только в `title` — всплывающая подсказка, до
    // которой человек не догадывается. Первый раз открывший карточку видел
    // набор пустых полей без единого слова о том, что в них вписать.
    //
    // Показываем ДАЖЕ при пустой ведомости: именно тогда человеку и нужно
    // объяснение — что добавлять и в каком порядке (найдено на живом прогоне).
    if (!locked) {
      h += '<p class="rp-dv-legend">' +
        'Заполните строки: <b>что делаем</b>, <b>сколько</b>, <b>даты с — по</b> и ' +
        '<b>чел·ч</b>. Часы — <b>сухая трудоёмкость</b>: сколько нужно на <b>весь объём строки</b>, ' +
        'если работают <b>1 установка / 1 насос / 1 бригада</b>. Не на 1 шт — система не умножает. ' +
        'Без мастеров и ИТР. Итог внизу и срок с бригадой пересчитываются сразу.' +
        '</p>';
      if (positions.length) {
        // ── Подписи ровно над своими колонками (21.11.2026) ──────────────
        // Первая колонка — номер строки (28 px), подписи у неё нет. Раньше
        // «Что делаем» стояло над номером, а «Вид работ · способ · часы» —
        // над названием: человек читал подпись не к тому полю.
        h += '<div class="rp-dv-captions" aria-hidden="true">' +
          '<span class="rp-dv-cap rp-dv-cap--num"></span>' +
          '<span class="rp-dv-cap rp-dv-cap--cls">Что делаем · вид работ · как выполняем · чем работаем</span>' +
          '<span class="rp-dv-cap rp-dv-cap--labor" title="Сухая трудоёмкость на весь объём строки при 1 установке / 1 насосе / 1 бригаде">Чел·ч · сухая *</span>' +
          '<span class="rp-dv-cap rp-dv-cap--qty">Сколько · единица *</span>' +
          '<span class="rp-dv-cap rp-dv-cap--foul">Загрязнение</span>' +
          '<span class="rp-dv-cap rp-dv-cap--warranty" title="Пометка: гарантийная работа или нет. На цену не влияет.">Гарант</span>' +
          '<span class="rp-dv-cap rp-dv-cap--period">Когда (с — по) *</span>' +
          '<span class="rp-dv-cap rp-dv-cap--del"></span>' +
        '</div>';
      }
    }

    // Группировка по периодам: только если периоды реально есть и их больше
    // одного. На тендере без графика (одна непрерывная работа) плоский список
    // читается лучше, чем одна группа.
    const periodGroups = groupPositionsByPeriod(positions);
    const useGroups = periodGroups.length > 1;

    // Пагинация: рисуем первые DV_PAGE строк. Группировка остаётся — она
    // строится по тем же позициям, просто список короче. Без лимита на 603
    // позициях получалось ~3600 полей и заметные лаги при вводе.
    const shownPositions = positions.length > dvShown ? positions.slice(0, dvShown) : positions;
    const hiddenCount = positions.length - shownPositions.length;
    if (useGroups) {
      const collapsedCount = periodGroups.filter((g) => collapsedPeriods.has(g.key)).length;
      h += '<div class="rp-dv-periods-bar">' +
          '<span>Группировка по срокам: <b>' + periodGroups.length + '</b> периодов</span>' +
          '<button type="button" class="rp-dv-periods-toggle" data-rp-periods-all="expand">Развернуть все</button>' +
          '<button type="button" class="rp-dv-periods-toggle" data-rp-periods-all="collapse">Свернуть все</button>' +
          (collapsedCount ? '<span class="is-dim">свёрнуто ' + collapsedCount + '</span>' : '') +
        '</div>';
    }
    let lastPeriodKey = null;

    positions.forEach((p, idx) => {
      // ── Заголовок периода при смене группы ────────────────────────────────
      // Проверяем ДО карточки: заголовок должен стоять над первой позицией
      // своей группы, а не после неё.
      if (idx >= shownPositions.length) return;
      if (useGroups) {
        const pKey = String(p.period || '').trim() ? periodKey(p.period) : '__none__';
        if (pKey !== lastPeriodKey) {
          // Закрываем ОБА контейнера прошлой группы: обёртку и тело.
          // Раньше закрывался один, и следующая группа вкладывалась внутрь
          // предыдущей (глубина 3 вместо 0), ломая insertAdjacentHTML.
          if (lastPeriodKey !== null) h += '</div></div>';
          const grp = periodGroups.find((g) => g.key === pKey);
          if (grp) {
            h += '<div class="rp-dv-period' +
                (collapsedPeriods.has(grp.key) ? ' is-collapsed' : '') +
                '" data-rp-period-group="' + esc(grp.key) + '">';
            h += renderPeriodHead(grp);
            h += '<div class="rp-dv-period__body">';
          }
          lastPeriodKey = pKey;
        }
      }

      const objects = Array.isArray(p.objects)
        ? p.objects.map((o) => o.tag || o.type).filter(Boolean) : [];
      // ── Русские подписи вместо кодов (20.11.2026) ───────────────────────
      // Если у позиции нет человеческих названий (`category_name`), раньше
      // печаталось «vessels · clean» — латиница, которую РП и ТО не читают.
      // Подставляем названия из справочника; код остаётся только если
      // категории нет в справочнике, чтобы не потерять данные.
      const method = [p.category_name || catLabel(p.category_code),
        p.method_name || methodLabel(p.category_code, p.method_code)]
        .filter(Boolean).join(' · ')
        || [p.category_code, p.method_code].filter(Boolean).join('.');
      const src = p.source_ref
        ? [p.source_ref.document, p.source_ref.fragment].filter(Boolean).join(' · ')
        : '';
      // Тот же словарь для «нужен метод»: пишем не «нужен метод», а что
      // именно нужно сделать — понятнее на первом экране.
      const st = p.needs_classification
        ? '<span class="rp-dv-st rp-dv-st--bad">выберите вид работ</span>'
        : (p.approved
          ? '<span class="rp-dv-st rp-dv-st--ok">согласовано</span>'
          : '<span class="rp-dv-st">проверено</span>');

      // ── Режим просмотра ──────────────────────────────────────────────────
      if (locked) {
        h += '<article class="rp-dv-card' + (p.approved ? ' is-approved' : '') + '">' +
          '<div class="rp-dv-card__top">' +
            '<span class="rp-dv-card__num">' + (idx + 1) + '</span>' +
            '<div class="rp-dv-card__title">' +
              '<h4>' + esc(p.name || '—') + '</h4>' +
              '<div class="rp-dv-card__meta">' +
                '<span class="rp-dv-vol">' +
                  (p.volume != null ? esc(String(p.volume)) : '—') +
                  ' <i>' + esc(p.unit || '') + '</i></span>' +
                (p.is_warranty === true
                  ? '<span class="rp-dv-warranty-badge is-yes">гарант</span>'
                  : (p.is_warranty === false
                    ? '<span class="rp-dv-warranty-badge is-no">не гарант</span>' : '')) +
                (objects.length ? '<span class="rp-dv-tags">' +
                  objects.slice(0, 4).map((t) => '<b>' + esc(t) + '</b>').join('') +
                  (objects.length > 4 ? '<b>+' + (objects.length - 4) + '</b>' : '') +
                '</span>' : '') +
              '</div>' +
            '</div>' +
            '<div class="rp-dv-card__side">' + st + '</div>' +
          '</div>' +
          '<dl class="rp-dv-card__grid">' +
            '<div><dt>Метод</dt><dd>' + esc(method || '—') + '</dd></div>' +
            '<div><dt>Отложения</dt><dd><span class="rp-dv-foul ' +
              (foulingCls[p.fouling] || '') + '">' +
              esc(foulingMap[p.fouling] || 'не указаны') + '</span></dd></div>' +
            '<div><dt>Гарант</dt><dd>' +
              (p.is_warranty === true ? 'гарант'
                : (p.is_warranty === false ? 'не гарант' : 'не указано')) + '</dd></div>' +
            '<div><dt>Когда</dt><dd>' +
              esc(p.period || p.period_start || 'срок не указан') + '</dd></div>' +
          '</dl>' +
          (p.tech_equip
            ? '<div class="rp-dv-card__tech"><span>Чем работаем</span><p>' +
              esc(p.tech_equip) + '</p></div>'
            : '<div class="rp-dv-card__tech is-empty"><span>Чем работаем</span><p>не указано</p></div>') +
          // Человеко-часы — крупно: именно они переводятся в людей и срок.
          // Выработка мелкой строкой: она нужна для проверки, а не для чтения.
          (Number(p.mh) > 0
            ? '<div class="rp-dv-card__lab"><span class="rp-dv-mh">' +
                Math.round(Number(p.mh)).toLocaleString('ru') + ' часов</span>' +
                (Number(p.days) > 0
                  ? '<span class="rp-dv-rate">' + Number(p.days) + ' сут' +
                    (Number(p.clean_count) > 1 ? ' · ' + p.clean_count + ' чист.' : '') + '</span>'
                  : '') +
              '</div>'
            : '') +
          (src ? '<div class="rp-dv-card__src" title="' + esc(src) + '">' +
            '<span>Источник</span> ' + esc(src) + '</div>' : '') +
          '</article>';
        return;
      }

      // ── Режим редактирования ────────────────────────────────────────────
      // Строка таблицы, а не карточка: ведомость читают построчно, и правка
      // должна ощущаться как работа в таблице, а не как заполнение анкеты.
      const unitOpts = UNITS.map((u) =>
        '<option value="' + esc(u) + '"' + (unitOf(p.unit) === u ? ' selected' : '') + '>' +
        esc(u) + '</option>').join('');
      // Если единица модели не входит в список — показываем её как есть,
      // чтобы правка не стёрла данные молча.
      const extraUnit = p.unit && UNITS.indexOf(unitOf(p.unit)) === -1
        ? '<option value="' + esc(p.unit) + '" selected>' + esc(p.unit) + '</option>' : '';
      const rowCls = p.needs_classification ? ' is-warn' : (p.approved ? ' is-ok' : '');

      h += '<div class="rp-dv-row' + rowCls + '" data-rp-dv-idx="' + idx + '">' +
        '<div class="rp-dv-row__num">' + (idx + 1) + '</div>' +
        '<div class="rp-dv-row__name">' +
          // ── Название — многострочное (23.11.2026) ────────────────────────
          // `<input>` физически не переносит текст: на окне 1042 px колонка
          // 220 px, и «Разборная очистка пластинчатых теплообменников
          // маслостанции цапфенных подшипников» читалась как «Разборная
          // очист…». Ведомость читают построчно, поэтому название получает
          // `textarea` с автовысотой: видно весь текст, а не начало.
          '<textarea class="rp-dv-field rp-dv-field--name" data-rp-dv-field="name" ' +
            'rows="1" placeholder="Что делаем" required aria-required="true" ' +
            'aria-label="Наименование работ">' + esc(p.name || '') + '</textarea>' +
          // ── Категория и метод — ВЫБОРОМ из справочника (19.11.2026) ─────
          // Без категории позиция не проходит этап: сервер пишет «категория
          // не определена», и анализ не закрыть. Раньше здесь был свободный
          // текст «метод», который никуда не уходил (верификатор: F-1, F-2).
          '<div class="rp-dv-row__cls">' +
            categorySelect(p) +
            methodSelect(p) +
            // К какому заезду относится позиция. Только когда заездов > 1.
            visitSelect(p) +
          '</div>' +
          // ── Технология — ПОД названием, а не отдельной колонкой ─────────
          // В колонке 132 px «разборка пакета пластин, механическая чистка
          // скребками» не влезала НИ НА ОДНОЙ ширине (замер: +482 px текста
          // за границей поля). Переехала сюда полной шириной — и заодно
          // освободила место для названия работ.
          '<div class="rp-dv-row__tech">' +
            '<textarea class="rp-dv-field rp-dv-field--tech" data-rp-dv-field="tech_equip" ' +
              'rows="1" placeholder="чем работаем: технология / оснастка" ' +
              'aria-label="Технология и оснастка">' + esc(p.tech_equip || '') + '</textarea>' +
          '</div>' +
        '</div>' +
        // ── Часы: только ручной ввод сухой трудоёмкости (10.12.2026) ─────
        '<div class="rp-dv-row__labor">' +
          '<span class="rp-dv-labor" data-rp-dv-labor>' + laborInputsHtml(p) + '</span>' +
          '<span class="rp-dv-norm-hint" data-rp-dv-norm-hint title="Сухая трудоёмкость: 1 установка / 1 насос / 1 бригада на весь объём строки">' +
            esc(normSourceText(p)) +
          '</span>' +
        '</div>' +
        '<div class="rp-dv-row__qty">' +
          '<input class="rp-dv-field rp-dv-field--vol" type="number" step="any" min="0" ' +
            'data-rp-dv-field="volume" required aria-required="true" ' +
            'value="' + (p.volume != null ? esc(String(p.volume)) : '') + '" ' +
            'placeholder="0" title="Сколько работы: м², м³, штук — из ведомости" aria-label="Объём"/>' +
          '<select class="rp-dv-field rp-dv-field--unit" data-rp-dv-field="unit" aria-label="Единица">' +
            '<option value="">м² / шт / т</option>' + extraUnit + unitOpts + '</select>' +
        '</div>' +
        '<div class="rp-dv-row__foul">' +
          '<select class="rp-dv-field rp-dv-field--foul" data-rp-dv-field="fouling" aria-label="Отложения">' +
            '<option value="">—</option>' +
            '<option value="light"' + (p.fouling === 'light' ? ' selected' : '') + '>лёгкие</option>' +
            '<option value="medium"' + (p.fouling === 'medium' ? ' selected' : '') + '>средние</option>' +
            '<option value="heavy"' + (p.fouling === 'heavy' ? ' selected' : '') + '>тяжёлые</option>' +
          '</select>' +
        '</div>' +
        // ── Гарант / не гарант — только пометка (10.12.2026) ──────────────
        // На цену и ФОТ не влияет: РП и ТО видят, какие объёмы гарантийные.
        '<div class="rp-dv-row__warranty">' +
          '<select class="rp-dv-field rp-dv-field--warranty" data-rp-dv-field="is_warranty" ' +
            'aria-label="Гарант или не гарант" title="Пометка: гарантийная работа или нет. На цену не влияет.">' +
            '<option value="">—</option>' +
            '<option value="true"' + (p.is_warranty === true ? ' selected' : '') + '>гарант</option>' +
            '<option value="false"' + (p.is_warranty === false ? ' selected' : '') + '>не гарант</option>' +
          '</select>' +
        '</div>' +
        '<div class="rp-dv-row__period">' +
          // ── Период — выбором дат, а не текстом (21.11.2026) ─────────────
          // Свободный текст «сентябрь, IV кв…» ломал график: из него нельзя
          // получить дату, поэтому полосы заездов не строились. Теперь две
          // даты — начало и конец. Текст из старых записей не теряем: он
          // показан подсказкой под полями, пока человек не выберет даты.
          periodInputsHtml(p) +
        '</div>' +
        '<button type="button" class="rp-dv-row__del" data-rp-dv-act="del" ' +
          'data-rp-dv-idx="' + idx + '" title="Удалить строку" aria-label="Удалить строку">' +
          '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">' +
            '<path d="M2 2l10 10M12 2L2 12" stroke="currentColor" stroke-width="1.6" ' +
            'stroke-linecap="round"/></svg>' +
        '</button>' +
        (src ? '<div class="rp-dv-row__src" title="' + esc(src) + '">' +
          '<span>источник:</span> ' + esc(src) + '</div>' : '') +
        '</div>';
    });

    // Закрываем последнюю группу: оба контейнера (обёртку и тело).
    if (useGroups && lastPeriodKey !== null) h += '</div></div>';

    h += '</div>';

    // «Показать ещё»: остаток ведомости грузим порциями по DV_PAGE.
    if (hiddenCount > 0) {
      h += '<div class="rp-dv-more">' +
        '<button type="button" class="rp-dv-more__btn" data-rp-dv-more="1">' +
          'Показать ещё ' + Math.min(DV_PAGE, hiddenCount) +
          ' из ' + hiddenCount + ' оставшихся' +
        '</button>' +
        '<span class="rp-dv-more__hint">Показано ' + shownPositions.length +
          ' из ' + positions.length + ' — для скорости</span>' +
        '</div>';
    }

    if (!locked) {
      // ── Итоги ведомости в подвале (21.11.2026) ─────────────────────────
      // Четыре крупных числа вместо мелкой строчки: сколько позиций, какая
      // трудоёмкость, сколько людей нужно и на какой срок. РП раньше
      // складывал это в голове из разных блоков карточки.
      //
      // `data-rp-dv-mh-out` — точка обновления БЕЗ перерисовки: ручной ввод
      // часов раньше менял только цифру в строке, а подвал оставался с
      // прежней суммой до следующей полной перерисовки (23.11.2026).
      const totalMh = positions.reduce((s, x) => s + (Number(x && x.mh) > 0 ? Number(x.mh) : 0), 0);
      if (positions.length) {
        h += '<div class="rp-dv-foot" data-rp-dv-foot>' +
          '<div class="rp-dv-foot__nums">' +
            '<div class="rp-dv-foot__num"><span>Позиций</span><b data-rp-dv-count-out>' + positions.length + '</b></div>' +
            '<div class="rp-dv-foot__num"><span>Трудоёмкость<span class="rp-dv-foot__sub">исполнители, без мастеров и ИТР</span></span><b class="is-gold" data-rp-dv-mh-out>'
              + (totalMh > 0 ? Math.round(totalMh).toLocaleString('ru') + ' чел·ч' : '—') + '</b></div>' +
          '</div>' +
          '</div>';
      }
      h += '<div class="rp-dv-actions">' +
        '<button type="button" class="rp-dv-add" data-rp-dv-act="add">' +
          '<svg width="13" height="13" viewBox="0 0 13 13" aria-hidden="true">' +
            '<path d="M6.5 1v11M1 6.5h11" stroke="currentColor" stroke-width="1.7" ' +
            'stroke-linecap="round"/></svg>' +
          'Добавить строку' +
        '</button>' +
        '<span class="rp-dv-actions__hint">' +
          'Если Мимир ошибся — правьте здесь. Чел·ч вписывайте сами (сухая трудоёмкость).' +
        '</span>' +
      '</div>';
    }

    h += '</div>';
    return h;
  }

  /**
   * Блок «Позвоните клиенту»: телефон, контакт и вопросы из ТЗ.
   * Требование: анализ напоминает позвонить и подсказывает, что спросить.
   */
  function renderCallBlock(rj) {
    const c = (rj && rj.contact) || {};
    const questions = Array.isArray(rj && rj.call_questions) ? rj.call_questions : [];
    if (!c.phone && !c.name && !questions.length) return '';
    const phoneHref = String(c.phone || '').replace(/[^+\d]/g, '');
    let h = '<div class="rp-review-call-block">' +
      '<div class="rp-review-call-head">' +
      '<span class="rp-review-call-ic">☎</span>' +
      '<div class="rp-review-call-text">' +
      '<strong>Позвоните клиенту до решения</strong>' +
      '<span class="muted">' + esc(c.name || 'Контакт заказчика') +
      (c.phone ? ' · ' + esc(c.phone) : ' · телефон в документах не указан') +
      (c.window ? ' · ' + esc(c.window) : '') + '</span></div>' +
      (c.phone ? '<a class="btn mini" href="tel:' + esc(phoneHref) + '">Позвонить</a>' : '') +
      '</div>';
    if (questions.length) {
      h += '<ol class="rp-review-call-list">' +
        questions.slice(0, 8).map((q) => '<li>' + esc(q) + '</li>').join('') +
        '</ol>';
    }
    h += '</div>';
    return h;
  }

  /**
   * Техплан: сроки, бригада, МТР.
   *
   * Раньше в карточке анализа была видна только смета — ТО не мог ответить
   * «сколько человек, кого, на сколько дней, что за оборудование». Здесь
   * сводка из `report_json.tech_json` (или из сметы, если техплан старый).
   */
  /**
   * Техплан в карточке: бригада, МТР и сроки — РЕДАКТИРУЕМЫЕ.
   *
   * ── Почему редактируемый (20.11.2026) ────────────────────────────────────
   * Раньше здесь была только сводка (`summaryHtml`) — «посмотрел и всё».
   * Бригаду и МТР можно было завести лишь в модалке Мимира или в просчёте,
   * а ручной разбор без ИИ оставался без них: смета считала дорогу по
   * одному выезду, а ФОТ — по людям из воздуха.
   *
   * Форма берётся из того же `AsgardTechPlanUI.editorHtml`, что и в просчёте:
   * одна разметка, два места. Данные сохраняются в `report_json.analysis_crew`
   * и `report_json.mtr_suggestions` — просчёт читает именно их.
   */
  function renderTechPlanBlock(rj, opts) {
    const ui = window.AsgardTechPlanUI;
    if (!ui) return '';
    // На анализе не подмешиваем asgard_smeta — там деньги просчёта.
    const analysisOnly = !!(opts && opts.analysisOnly);
    const smeta = analysisOnly ? {} : ((rj && rj.asgard_smeta) || {});
    const locked = !!(opts && opts.locked);
    let plan = ui.readPlan(rj || {}, smeta);

    // ── Данные из карточки главнее (20.11.2026) ──────────────────────────
    // `readPlan` смотрит в `tech_json`/смету. Но РП правит в карточке, и
    // его значения лежат в `analysis_crew`, `visit_plan`, `mtr_suggestions`.
    // Если они есть — показываем ИХ, иначе правка выглядела бы отменённой.
    const crew = rj && rj.analysis_crew;
    if (crew && Array.isArray(crew.roles) && crew.roles.length) {
      plan = Object.assign({}, plan, {
        crew: crew.roles.map((r) => ({
          role_code: r.role_code || r.code,
          role: r.role || r.label || '',
          count: Number(r.count) || 1,
          shifts_per_day: r.shifts_per_day || null,
          note: r.note || ''
        }))
      });
      plan.schedule = Object.assign({}, plan.schedule || {}, {
        // ── Поле «Рабочих дней» главнее подобранного срока ─────────────
        // `analysis_crew.work_days` — это результат автоподбора. Он не должен
        // перебивать число, которое РП вписал в форму: иначе поле показывает
        // «1», а вердикт считает по «3» (нашлось живым прогоном 21.11.2026).
        work_days: Number(plan.schedule && plan.schedule.work_days) > 0
          ? Number(plan.schedule.work_days)
          : (Number(crew.work_days) > 0 ? Number(crew.work_days) : null),
        shift_mode: Number(crew.shifts_per_day) > 0 ? Number(crew.shifts_per_day) : (plan.schedule || {}).shift_mode,
        shift_hours: Number(crew.shift_hours) > 0 ? Number(crew.shift_hours) : (plan.schedule || {}).shift_hours
      });
    }
    const vp = rj && rj.visit_plan;
    if (vp && Number(vp.trip_count) > 0) {
      plan.schedule = Object.assign({}, plan.schedule || {}, { trip_count: Number(vp.trip_count) });
    }
    const mtrIn = (rj && Array.isArray(rj.mtr_suggestions) && rj.mtr_suggestions.length)
      ? rj.mtr_suggestions
      : (rj && Array.isArray(rj.mtr) ? rj.mtr : null);
    if (mtrIn) {
      plan = Object.assign({}, plan, {
        mtr: mtrIn.filter((m) => m && !m.removed_by_rp).map((m) => ({
          name: m.name || '',
          inventory_number: m.inventory_number || '',
          qty: m.qty != null ? m.qty : '',
          unit: m.unit || 'шт',
          source: m.source || 'purchase',
          price: m.price != null ? m.price : '',
          sharePct: m.sharePct != null ? m.sharePct : 1,
          note: m.purpose || m.note || ''
        }))
      });
    }

    const head = '<div class="rp-review-analysis-ref-head"><strong>Бригада, материалы и сроки</strong>' +
      '<span class="muted">' + (locked ? 'из разбора' : 'правьте здесь — просчёт возьмёт эти данные') + '</span></div>';

    if (locked) {
      const html = ui.summaryHtml(plan, { hideEmpty: true });
      if (!html) return '';
      return '<div class="rp-review-tech-block">' + head + html + '</div>';
    }
    return '<div class="rp-review-tech-block" data-rp-tech-root="1">' + head +
      '<p class="rp-tech-help">Заполните <b>роль</b> и <b>количество человек</b> — ' +
      'срок и стоимость посчитаются сами. Материалы добавляйте кнопкой «+ позиция»: ' +
      'без цены они уйдут в себестоимость как ноль, поэтому цену лучше указать сразу.</p>' +
      '<div id="rpReviewTechHost">' + ui.editorHtml(plan, {
        readOnly: false,
        // Часы по нормам из ведомости — чтобы итог не был пустым, пока
        // РП не завёл бригаду (жалоба «внёс позицию, часы не посчитались»).
        positionsMh: (Array.isArray(rj && rj.dv_positions) ? rj.dv_positions : [])
          .reduce((s, x) => s + (Number(x && x.mh) > 0 ? Number(x.mh) : 0), 0),
        // Сами позиции — для вердикта по срокам: людей и дни РП задал в
        // строках ДВ, и блок бригады должен их видеть (21.11.2026).
        positions: Array.isArray(rj && rj.dv_positions) ? rj.dv_positions : []
      }) + '</div></div>';
  }

  function feasibilityLabel(v) {
    return { yes: 'Да', conditional: 'Условно', no: 'Нет' }[v] || '—';
  }

  function rejectPresetLabel(v) {
    const hit = REJECT_PRESETS.find((p) => p.id === v);
    return hit ? hit.label : '—';
  }

  /**
   * Канон цены работ РП: work_price — БЕЗ НДС (зеркало src/services/work-price.js).
   * Legacy-карточки хранили с НДС + work_price_ex_vat = /1.22 — распознаём по отношению.
   */
  function reviewWorkPrice(review, workPrice) {
    const src = {
      work_price: workPrice != null && workPrice !== '' ? workPrice : (review && review.work_price),
      work_price_ex_vat: review && review.work_price_ex_vat
    };
    const M = window.AsgardMoney;
    if (M && M.resolveWorkPrice) return M.resolveWorkPrice(src);
    const ex = Number(src.work_price);
    if (!Number.isFinite(ex)) return { exVat: null, withVat: null };
    return { exVat: ex, withVat: Math.round(ex * 1.22 * 100) / 100 };
  }

  function priceRangeLabel(rj, workPrice) {
    if (workPrice) return fmtMoney(workPrice) + ' (без НДС)';
    const min = rj.price_range_min;
    const max = rj.price_range_max;
    const fmt = (v) => {
      if (v == null || v === '') return null;
      if (typeof v === 'number' && Number.isFinite(v)) return fmtMoney(v);
      const s = String(v).trim();
      if (!s) return null;
      const n = Number(s.replace(/\s/g, '').replace(',', '.'));
      return Number.isFinite(n) ? fmtMoney(n) : s;
    };
    const minL = fmt(min);
    const maxL = fmt(max);
    if (minL != null && maxL != null) return minL + ' — ' + maxL + ' (без НДС)';
    if (minL != null) return 'от ' + minL + ' (без НДС)';
    if (maxL != null) return 'до ' + maxL + ' (без НДС)';
    return '—';
  }

  function competitionLabel(v) {
    return { low: 'Низкая', medium: 'Средняя', high: 'Высокая' }[v] || '—';
  }

  function threadInitials(name) {
    return String(name || '?').split(/\s+/).map((w) => w[0] || '').join('').slice(0, 2).toUpperCase();
  }

  function threadRoleShort(role) {
    if (!role) return '';
    if (role === 'TO' || role === 'HEAD_TO') return 'ТО';
    if (role === 'PM' || role === 'HEAD_PM') return 'РП';
    return role;
  }

  function fmtThreadDt(s) {
    if (!s) return '';
    const d = new Date(s);
    return Number.isFinite(d.getTime()) ? d.toLocaleString('ru-RU') : '';
  }

  function currentUserId() {
    try {
      return Number(JSON.parse(localStorage.getItem('asgard_user') || '{}').id) || 0;
    } catch (_) { return 0; }
  }

  function getAuthToken() {
    try { return localStorage.getItem('asgard_token') || ''; } catch (_) { return ''; }
  }

  function threadFileIcon(mime, name) {
    const m = String(mime || '').toLowerCase();
    const n = String(name || '').toLowerCase();
    if (m.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(n)) return '🖼️';
    if (m.includes('pdf') || n.endsWith('.pdf')) return '📕';
    if (m.includes('word') || n.endsWith('.docx') || n.endsWith('.doc')) return '📘';
    if (m.includes('sheet') || m.includes('excel') || /\.(xlsx|xls|csv)$/i.test(n)) return '📗';
    return '📎';
  }

  function progressPct(rj, mode, decision, workPrice, estimateAttached) {
    let total = 5;
    let done = 0;
    if (decision === 'submit' || decision === 'reject') done++;
    if (decision === 'reject') {
      // Для «Не подаём» суть/выполнимость не нужны — считаем причины отказа.
      total = 3;
      if (String(rj.reject_preset || '').trim()) done++;
      if ((rj.points || []).some((p) => String(p.point || '').trim() || String(p.reason || '').trim())) done++;
      return { done, total, pct: Math.round((done / total) * 100) };
    }
    if (rj.feasibility) done++;
    if (String(rj.summary || '').trim()) done++;
    if (String(rj.recommendation || '').trim() || String(rj.risks || '').trim()) done++;
    if (mode === 'calc') {
      total = 9;
      if (String(rj.scope || '').trim()) done++;
      if (rj.duration_days) done++;
      if (String(rj.resources || '').trim()) done++;
      if (workPrice) done++;
      if (estimateAttached) done++;
    }
    return { done, total, pct: Math.round((done / total) * 100) };
  }

  function renderMeta(tender, review, mode) {
    const score = tender.score?.win_chance_pct;
    let h = '<div class="rp-review-meta">';
    h += '<span>НМЦ <strong>' + esc(fmtMoney(tender.tender_price)) + '</strong></span>';
    h += '<span>Срок <strong>' + esc(API.fmtDate(tender.docs_deadline)) + '</strong></span>';
    if (tender.created_by_name) {
      h += '<span>Внёс <strong>' + esc(tender.created_by_name) + '</strong></span>';
    }
    if (score != null) h += '<span>Скор <strong>' + esc(score) + '%</strong></span>';
    if (tender.calculator_user_name || review?.calculator_name) {
      const calcName = review?.finalized_by_name || review?.analysis_finalized_by_name
        || tender.calculator_user_name || review?.calculator_name;
      h += '<span>Считает <strong>' + esc(calcName) + '</strong></span>';
    }
    if (tender.registry_status) h += '<span>Статус <strong>' + esc(tender.registry_status) + '</strong></span>';
    if (tender.purchase_url) {
      h += '<span><a href="' + esc(tender.purchase_url) + '" target="_blank" rel="noopener noreferrer">↗ Закупка</a></span>';
    }
    h += '</div>';
    return h;
  }

  function renderHeaderBadges(review, mode, isLocked) {
    let h = '';
    if (review?.director_review_status === 'pending') {
      h += '<span class="rp-review-badge director-pending">Согласование директора</span>';
    } else if (review?.director_review_status === 'approved') {
      h += '<span class="rp-review-badge director-approved">Цена согласована</span>';
    } else if (review?.director_review_status === 'rejected') {
      h += '<span class="rp-review-badge reject">Отклонено директором</span>';
    }
    if (review?.is_final) h += '<span class="rp-review-badge final">Готов</span>';
    else if (review?.analysis_finalized_at && mode === 'calc' && !review?.is_final) {
      const wp = Number(review.work_price);
      const needsCalc = !(Number.isFinite(wp) && wp > 0) && !review.estimate_file_id;
      if (needsCalc) {
        h += '<span class="rp-review-badge need-calc">Нужен просчёт</span>';
      } else {
        h += '<span class="rp-review-badge analysis-done">Анализ закрыт</span>';
      }
    }
    else if (!isLocked) h += '<span class="rp-review-badge draft">Черновик</span>';
    h += '<span class="rp-review-badge mode-' + (mode === 'calc' ? 'calc' : 'analysis') + '">' +
      (mode === 'calc' ? 'Полный просчёт' : 'Анализ тендера') + '</span>';
    return h;
  }

  function renderSeg(name, options, value, isLocked) {
    let h = '<div class="rp-review-seg" data-seg="' + esc(name) + '">';
    options.forEach((o) => {
      h += '<button type="button" data-val="' + esc(o.id) + '"' + (value === o.id ? ' class="on"' : '') +
        (isLocked ? ' disabled' : '') + '>' + esc(o.label) + '</button>';
    });
    return h + '</div>';
  }

  function renderChips(flags, selected, isLocked) {
    let h = '<div class="rp-review-chips" id="rpMissingChips">';
    flags.forEach((f) => {
      const on = selected.includes(f.id);
      h += '<button type="button" class="rp-review-chip' + (on ? ' on' : '') + '" data-flag="' + f.id + '"' +
        (isLocked ? ' disabled' : '') + '>' + esc(f.label) + '</button>';
    });
    return h + '</div>';
  }

  function renderReadonlySummary(review, rj, workPrice) {
    const dec = review?.decision;
    const cls = dec === 'submit' ? 'submit' : (dec === 'reject' ? 'reject' : '');
    const label = dec === 'submit' ? '✓ Подаём' : (dec === 'reject' ? '✕ Не подаём' : 'Ожидает решения');
    let h = '<div class="rp-review-summary-card ' + cls + '">';
    h += '<strong>' + esc(label) + '</strong>';
    const priceTxt = priceRangeLabel(rj, workPrice);
    if (dec === 'submit' && priceTxt !== '—') h += ' · ' + esc(priceTxt);
    if (rj.recommendation) h += '<p style="margin:8px 0 0;font-size:13px">' + esc(rj.recommendation) + '</p>';
    h += '</div>';
    return h;
  }

  /** Краткий бриф для директора: цифры и РП сверху, детали ниже. */
  function renderDirectorBriefing(tender, review, rj, workPrice, files) {
    files = files || {};
    const calcName = review?.finalized_by_name
      || tender?.calculator_user_name
      || review?.calculator_name
      || review?.analysis_finalized_by_name
      || '—';
    const cost = rj?.cost_without_vat;
    const rw = reviewWorkPrice(review, workPrice);
    const priceEx = rw.exVat;
    const priceInc = rw.withVat;
    const duration = rj?.duration_days;
    const deadline = tender?.docs_deadline;
    const dec = review?.decision;
    const decLabel = dec === 'submit' ? 'РП: подаём' : (dec === 'reject' ? 'РП: не подаём' : 'Решение РП не зафиксировано');
    const decCls = dec === 'submit' ? 'ok' : (dec === 'reject' ? 'bad' : '');

    const docs = [];
    if (files.estimate) docs.push({ file: files.estimate, label: 'Смета' });
    if (files.report) docs.push({ file: files.report, label: 'Отчёт' });
    if (files.tkp) docs.push({ file: files.tkp, label: 'ТКП' });

    let h = '<div class="rp-dir-brief">';
    h += '<div class="rp-dir-brief-top">';
    h += '<div class="rp-dir-brief-title">Просчёт на согласование</div>';
    h += '<span class="rp-dir-brief-pill ' + decCls + '">' + esc(decLabel) + '</span>';
    h += '</div>';

    h += '<div class="rp-dir-brief-grid">';
    h += '<div class="rp-dir-kv"><div class="k">РП (считал)</div><div class="v">' + esc(calcName) + '</div></div>';
    h += '<div class="rp-dir-kv"><div class="k">Заказчик</div><div class="v">' + esc(tender?.customer_name || '—') + '</div></div>';
    h += '<div class="rp-dir-kv"><div class="k">Себестоимость без НДС</div><div class="v">' +
      esc(cost != null && cost !== '' ? fmtMoney(cost) : '—') + '</div></div>';
    h += '<div class="rp-dir-kv highlight"><div class="k">Сумма подачи с НДС</div><div class="v">' +
      esc(Number.isFinite(priceInc) ? fmtMoney(priceInc) : '—') + '</div></div>';
    h += '<div class="rp-dir-kv"><div class="k">Сумма подачи без НДС</div><div class="v">' +
      esc(Number.isFinite(priceEx) ? fmtMoney(priceEx) : '—') + '</div></div>';
    h += '<div class="rp-dir-kv"><div class="k">Срок выполнения</div><div class="v">' +
      esc(duration != null && duration !== '' ? (duration + ' дн.') : '—') + '</div></div>';
    h += '<div class="rp-dir-kv"><div class="k">Срок подачи документов</div><div class="v">' +
      esc(API.fmtDate ? API.fmtDate(deadline) : (deadline || '—')) + '</div></div>';
    h += '<div class="rp-dir-kv"><div class="k">Предмет</div><div class="v rp-dir-subject">' +
      esc(tender?.tender_title || '—') + '</div></div>';
    h += '</div>';

    if (rj?.recommendation) {
      h += '<div class="rp-dir-rec"><span class="k">Рекомендация РП</span> ' + esc(rj.recommendation) + '</div>';
    } else if (rj?.summary) {
      h += '<div class="rp-dir-rec"><span class="k">Суть</span> ' + esc(String(rj.summary).slice(0, 280)) +
        (String(rj.summary).length > 280 ? '…' : '') + '</div>';
    }

    h += '<div class="rp-dir-docs-bar">';
    h += '<button type="button" class="btn" id="rpDirDocsToggle">📄 Документы' +
      (docs.length ? ' (' + docs.length + ')' : '') + '</button>';
    if (tender?.purchase_url) {
      h += '<a class="btn ghost mini" href="' + esc(tender.purchase_url) + '" target="_blank" rel="noopener">↗ Закупка</a>';
    }
    h += '</div>';

    h += '<div id="rpDirDocsPanel" class="rp-dir-docs-panel" hidden>';
    if (!docs.length) {
      h += '<p class="muted" style="margin:0">Файлы просчёта не прикреплены</p>';
    } else {
      docs.forEach((d) => {
        const f = d.file;
        const kb = f.size ? Math.round(f.size / 1024) + ' КБ' : '';
        const arch = (() => {
          const name = String(f.original_name || '').toLowerCase();
          const mime = String(f.mime_type || '').toLowerCase();
          return mime.includes('zip') || mime.includes('rar') || mime.includes('7z') || /\.(zip|rar|7z)$/i.test(name);
        })();
        h += '<div class="rp-dir-doc-row">';
        h += '<div class="rp-dir-doc-meta"><span class="pill mini">' + esc(d.label) + '</span> ';
        h += '<strong>' + esc(f.original_name || d.label) + '</strong>';
        if (kb) h += ' <span class="muted">' + kb + '</span>';
        h += '</div><div class="rp-dir-doc-actions">';
        if (!arch && f.id) {
          h += '<button type="button" class="btn mini rp-attach-preview" data-doc-id="' + f.id +
            '" data-name="' + esc(f.original_name || d.label) + '">Просмотр</button>';
        }
        if (f.download_url) {
          h += '<a class="btn mini ghost" href="' + esc(f.download_url) + '" target="_blank" rel="noreferrer">Скачать</a>';
        }
        h += '</div></div>';
      });
    }
    h += '<div id="rpDirToDocs" class="rp-dir-to-docs muted" style="font-size:12px;margin-top:10px"></div>';
    h += '</div>';

    h += '</div>';
    return h;
  }

  function renderRo(label, value) {
    // Число 0 — валидное значение (нулевой срок, нулевая цена), а `!value`
    // выбрасывало строку целиком: в read-only карточке поле просто исчезало,
    // хотя в редакторе оно видно. Отсекаем только пустоту и null/undefined.
    const isEmpty = value == null || value === '' || value === false;
    if (isEmpty) return '';
    return '<div class="rp-review-ro"><div class="lbl">' + esc(label) + '</div><div>' + esc(value) + '</div></div>';
  }

  function open(tender, pms, onSaved, opts) {
    pms = pms || [];
    opts = opts || {};
    // Закрыть предыдущую карточку РП ДО нового стека (см. _rpActiveTeardown).
    if (typeof _rpActiveTeardown === 'function') {
      try { _rpActiveTeardown(); } catch (_) { /* прошлый overlay мог уже уйти */ }
      _rpActiveTeardown = null;
    }
    // ── Снятие подписок при закрытии (01.12.2026) ─────────────────────────
    // Карточку открывают многократно за смену. Таймер автосохранения и
    // слушатель `beforeunload`, повешенные без снятия, накапливаются: два
    // открытия дают два запроса на каждое событие, три — три. Здесь
    // собираем функции очистки и вызываем их в hideModal обёртке ниже.
    const cleanupHooks = [];
    let autosaveHooked = false;
    let overlayRoot = null;
    const runCleanup = () => {
      while (cleanupHooks.length) {
        try { cleanupHooks.pop()(); } catch (_) { /* подписка уже мертва */ }
      }
    };
    /** Поиск поля внутри СВОЕЙ модалки (не document — иначе чужой overlay). */
    const qid = (id) => {
      const root = overlayRoot || document;
      try { return root.querySelector('#' + id); }
      catch (_) { return null; }
    };
    // Свёрнутые периоды ДВ подтягиваем ДО отрисовки, иначе первый рендер
    // покажет всё развёрнутым и дёрнется после ответа сервера.
    loadCollapsedPrefs();
    // Справочник категорий и методов — для выбора прямо в ведомости.
    // Без него позицию нельзя классифицировать руками (F-1).
    const sessionUidForCats = opts.sessionUid || opts.mimirSessionUid || null;
    loadNormCategories(tender.id, sessionUidForCats).then(() => { rerender(); }).catch(() => {});
    const role = opts.role || '';
    const isTo = role === 'to';
    const isDirector = role === 'director';
    const isViewer = role === 'viewer';
    let isLocked = !!opts.readOnly || isViewer;
    // Дефолт — по фазе, а не жёстко 'calc': незакрытый анализ открывается
    // как анализ, иначе в карточке появляется «Просчёт Мимир» (прод 06.11).
    let mode = opts.mode || 'analysis';
    const contextMode = opts.mode || null;
    let tab = opts.initialTab || 'report';
    let review = null;
    let logs = [];
    let collabs = [];
    let estimateFile = null;
    let reportFile = null;
    let tkpFile = null;
    let threadMessages = [];
    let threadUnread = 0;
    let threadSending = false;
    let threadPendingFiles = [];
    let decision = 'pending';
    let reportKind = 'work';
    let reportJson = defaultRj(mode);
    let workPrice = '';
    let missingFlags = [];
    let collapsed = {};
    let analysisSnapshot = null;
    let isFinalOwner = true;
    let isRealFinalOwner = true;
    let canFinalize = true;
    let finalOwnerName = '';
    let finalOwnerUserId = null;
    let myDraft = null;
    let teamDrafts = [];
    let teamSummary = null;
    let editingParticipantDraft = false; // коллаб пишет в my-draft, не в финал
    // Чек-лист анализа (D-203): шаблон и ответы грузим один раз при открытии вкладки.
    let checklistData = { template: [], answers: {}, free_answers: [], loaded: false, saving: false };

    /**
     * Прогресс обязательных вопросов чек-листа.
     *
     * Считаем только `required` и не-technical: техвопросы помогают просчёту,
     * но не блокируют закрытие анализа. Ответ-объект читаем по `value` —
     * после автозаполнения Мимира там именно он.
     *
     * ── Пункт, снятый без ответа (30.11.2026) ─────────────────────────────
     * `{source:'rp_manual', reason:'не наше'}` — тоже закрытый пункт, хотя
     * `value` пустой. Раньше прогресс его не засчитывал, и кнопка «Перейти
     * к просчёту» навсегда оставалась в «Сначала чек-лист (N/M)».
     */
    function checklistProgress() {
      const tpl = Array.isArray(checklistData.template) ? checklistData.template : [];
      const ans = checklistData.answers || {};
      const req = tpl.filter((q) => q.required && q.kind !== 'tech' && q.kind !== 'free');
      let done = 0;
      req.forEach((q) => {
        const raw = ans[q.id];
        if (raw && typeof raw === 'object') {
          const v = String(raw.value == null ? '' : raw.value).trim();
          const waived = raw.source === 'rp_manual' && String(raw.reason || '').trim();
          if (v || waived) done += 1;
          return;
        }
        if (String(raw == null ? '' : raw).trim()) done += 1;
      });
      return { done, total: req.length };
    }

    /** Можно ли править чек-лист (хозяин анализа / дежурный / участник / wide). */
    function canEditChecklist() {      if (isDirector || isViewer) return false;
      // D-203: после закрытия анализа чек-лист неизменяем (он — основание решения о подаче).
      // Проверяем по данным карточки, а не по isLocked: ТО открывает анализ редактируемым,
      // и без этой строки он мог бы переписать закрытый чек-лист (бэк вернёт 409).
      if (review && review.analysis_finalized_at) return false;
      if (isTo) return false;              // ТО смотрит анализ, но не правит
      if (isLocked && !editingParticipantDraft) return false;
      return !!canFinalize || editingParticipantDraft || isFinalOwner;
    }

    function renderChecklistTab() {
      if (!checklistData.loaded) {
        // Подгрузка асинхронно, первый кадр — плейсхолдер.
        loadChecklist();
        return '<div class="rp-review-tab-body" id="rpChecklistHost"><p class="muted">Загрузка чек-листа…</p></div>';
      }
      const ro = !canEditChecklist();
      const wordUrl = API.analysisChecklistWordUrl ? API.analysisChecklistWordUrl(tender.id) : '';
      return '<div class="rp-review-tab-body" id="rpChecklistHost">' +
        window.AsgardAnalysisChecklist.html(
          checklistData.template, checklistData.answers, checklistData.free_answers,
          { readOnly: ro, wordUrl }
        ) + '</div>';
    }

    function loadChecklist(force) {
      if (checklistData.loading) return Promise.resolve();
      if (checklistData.loaded && !force) return Promise.resolve();
      checklistData.loading = true;
      return window.AsgardAnalysisChecklist.load(tender.id).then((d) => {
        checklistData = {
          template: d.template || [],
          answers: d.answers || {},
          free_answers: d.free_answers || [],
          loaded: true,
          loading: false,
          error: !!d.error
        };
        if (tab === 'checklist') rerender();
      }).catch(() => {
        checklistData.loading = false;
        checklistData.loaded = true;
      });
    }

    function titleText() {
      return 'Отчёт РП · #' + tender.id;
    }

    async function showAnalysisBridgeModal() {
      const dec = (review && review.decision) || decision
        || (reportJson && reportJson.decision_recommend);
      const isReject = dec === 'reject' || dec === 'no_go';
      const bodyHtml = isReject
        ? 'Анализ закрыт с решением <b>не подаём</b>. Просчёт не обязателен — при необходимости его можно открыть из очереди.'
        : 'Анализ закрыт. <b>Следующий шаг — просчёт</b>: смета, цена работ и материалы для ТО.';
      const okText = isReject ? 'Понятно' : 'Открыть просчёт';
      const cancelText = isReject ? 'Всё же открыть просчёт' : 'Пока останусь в анализе';
      const openCalc = () => {
        hideModal();
        // `opts.onOpenCalc` никем не передавался: кнопка «Открыть просчёт» просто
        // закрывала модалку и ничего не открывала. Переходим напрямую в просчёт,
        // отдавая те же row/pms/refresh, с которыми открыт анализ.
        if (typeof opts.onOpenCalc === 'function') {
          try { opts.onOpenCalc(tender); return; } catch (_) { /* падаем в прямой путь */ }
        }
        if (window.AsgardRpCalcModal && typeof window.AsgardRpCalcModal.open === 'function') {
          window.AsgardRpCalcModal.open(tender, pms || [], onSaved || function () {}, { mode: 'calc' });
        }
      };
      let ok = true;
      if (window.AsgardConfirm && typeof AsgardConfirm.open === 'function') {
        ok = await AsgardConfirm.open({
          title: 'Анализ закрыт',
          body: bodyHtml,
          okText,
          cancelText,
          danger: false
        });
      }
      if (isReject) {
        if (ok) hideModal();
        else openCalc();
      } else if (ok) openCalc();
      else hideModal();
    }

    function maybeToastAnalysisClosed() {
      if (mode !== 'analysis' || !review || !review.analysis_finalized_at) return;
      const key = 'rp_analysis_toast_' + tender.id;
      try {
        if (sessionStorage.getItem(key)) return;
        sessionStorage.setItem(key, '1');
      } catch (_) { return; }
      toast('Анализ', 'Анализ уже закрыт. Остался просчёт.', 'info');
    }

    function badgesHtml() {
      return '<div class="rp-review-badges-row">' + renderHeaderBadges(review, mode, isLocked) + '</div>';
    }

    function decodeEntities(s) {
      if (s == null || s === '') return '';
      const str = String(s);
      if (!/[&](?:amp|quot|lt|gt|#\d+|#x[0-9a-f]+);/i.test(str)) return str;
      try {
        const ta = document.createElement('textarea');
        ta.innerHTML = str;
        return ta.value;
      } catch (_) {
        return str
          .replace(/&quot;/g, '"')
          .replace(/&#39;|&apos;/g, "'")
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&amp;/g, '&');
      }
    }

    /** Plain text for modal subtitle (textContent — без HTML-escape). */
    function subtitleText() {
      const c = decodeEntities(tender.customer_name || '');
      const t = decodeEntities(tender.tender_title || '');
      const short = t.length > 90 ? t.slice(0, 90) + '…' : t;
      let base = c + (c && short ? ' · ' : '') + short;
      if (mode === 'analysis') {
        base += (base ? ' · ' : '') + 'Решение «подаём / не подаём» без сметы — цену считаем в просчёте';
      }
      return base;
    }

    /** Для вставки в HTML body. */
    function subtitleHtml() {
      return esc(subtitleText());
    }

    function renderDecisionCards() {
      if (isLocked) return '';
      let h = '<div class="rp-review-decision-row">';
      h += '<button type="button" class="rp-review-decision-card' + (decision === 'submit' ? ' selected submit' : '') + '" data-dec="submit">' +
        '<div class="rp-dec-icon">✓</div><div class="rp-dec-title">Подаём</div><div class="rp-dec-hint">Рекомендуем участие</div></button>';
      h += '<button type="button" class="rp-review-decision-card' + (decision === 'reject' ? ' selected reject' : '') + '" data-dec="reject">' +
        '<div class="rp-dec-icon">✕</div><div class="rp-dec-title">Не подаём</div><div class="rp-dec-hint">С указанием причин</div></button>';
      return h + '</div>';
    }

    const RP_FILE_ACCEPT = '.xlsx,.xls,.csv,.docx,.doc,.pdf,.zip,.rar,.7z';
    const RP_FILE_HINT = '.xlsx, .docx, .pdf, .zip, .rar, .7z';

    function isArchiveFile(file) {
      if (!file) return false;
      const name = String(file.original_name || file.filename || '').toLowerCase();
      const mime = String(file.mime_type || '').toLowerCase();
      return mime.includes('zip') || mime.includes('rar') || mime.includes('7z')
        || mime.includes('compressed') || mime.includes('x-tar')
        || /\.(zip|rar|7z|tar|gz|tgz)$/i.test(name);
    }

    function canPreviewFile(file) {
      return !!(file && file.id && !isArchiveFile(file));
    }

    function renderAttachedFile(file, label) {
      if (!file) return '';
      const kb = file.size ? Math.round(file.size / 1024) + ' КБ' : '';
      const previewBtn = canPreviewFile(file)
        ? ' <button type="button" class="btn mini rp-attach-preview" data-doc-id="' + file.id +
          '" data-name="' + esc(file.original_name || label) + '" style="margin-left:8px">Просмотр</button>'
        : '';
      return '<div class="rp-review-estimate has-file" style="margin-top:8px"><span class="muted" style="font-size:12px">' + esc(label) + '</span><br/>' +
        '<strong>' + esc(file.original_name || label) + '</strong>' +
        (kb ? ' <span class="muted">' + kb + '</span>' : '') +
        previewBtn +
        ' <a class="btn mini' + (previewBtn ? ' ghost' : '') + '" href="' + esc(file.download_url) + '" target="_blank" rel="noreferrer" style="margin-left:8px">Скачать</a></div>';
    }

    function renderUploadDrop(inputId, title, hint) {
      // Нативный <input type="file"> рисует свою кнопку «Выбрать файл · Файл
      // не выбран». В просчёте это уже закрыто кастомной кнопкой (rp-calc-btn-add),
      // а в анализе таких нативных кнопок стояло три подряд — рядом с нашей
      // drop-зоной. Скрываем input и нажимаем на него из своей кнопки.
      return '<div class="rp-review-estimate rp-review-estimate-drop" style="margin-top:10px">' +
        '<strong>' + esc(title) + '</strong>' +
        '<span class="muted" style="font-size:12px">' + esc(hint) + '</span>' +
        '<button type="button" class="btn mini rp-review-file-add" data-file-for="' + inputId + '" style="margin-top:10px">Добавить файл</button>' +
        '<input type="file" class="inp rp-review-file-input" id="' + inputId + '" accept="' + RP_FILE_ACCEPT + '" hidden style="display:none"/></div>';
    }

    /** Always visible for RP (upload) and TO (download) — not gated by decision/mode. */
    function renderAttachmentsSection() {
      const showTkp = mode === 'calc' || !!tkpFile;
      const hasAny = !!(estimateFile || reportFile || tkpFile);
      if (isLocked && !hasAny) return '';

      let ih = '';
      if (!isLocked) {
        if (mode === 'calc') {
          ih += '<p class="muted" style="font-size:12px;margin:0 0 8px">Можно приложить смету, файл отчёта или ТКП — архив, Excel, Word, PDF.</p>';
        } else {
          ih += '<p class="muted" style="font-size:12px;margin:0 0 8px">На анализе — только файл отчёта/заметки. Смета и ТКП прикладываются в просчёте.</p>';
        }
      }

      // Смета — только просчёт (дежурный РП на анализе денег не видит).
      if (mode === 'calc' || estimateFile) {
        if (estimateFile) {
          ih += renderAttachedFile(estimateFile, 'Смета / расчёт');
        } else if (!isLocked && mode === 'calc') {
          ih += renderUploadDrop('rpEstimateFile', 'Прикрепить смету / файл', RP_FILE_HINT);
        }
      }

      if (reportFile) {
        ih += renderAttachedFile(reportFile, 'Файл отчёта');
      } else if (!isLocked) {
        ih += renderUploadDrop('rpReportFile', 'Прикрепить файл отчёта', RP_FILE_HINT);
      }

      if (showTkp) {
        if (tkpFile) {
          ih += renderAttachedFile(tkpFile, 'ТКП');
        } else if (!isLocked && mode === 'calc') {
          ih += '<div class="rp-review-field" style="margin-top:12px"><label>ТКП <span class="req">*</span></label></div>';
          ih += renderUploadDrop('rpTkpFile', 'Прикрепить ТКП', RP_FILE_HINT);
        }
      }

      if (!ih) return '';
      return section('attachments', 'Вложения РП', ih);
    }

    function section(id, title, inner) {
      const col = collapsed[id];
      return '<div class="rp-review-section' + (col ? ' collapsed' : '') + '" data-sec="' + id + '">' +
        '<div class="rp-review-section-head" data-toggle-sec="' + id + '">' + esc(title) +
        ' <span class="rp-section-chevron">' + (col ? '▶' : '▼') + '</span></div>' +
        '<div class="rp-review-section-body">' + inner + '</div></div>';
    }

    function renderReportTab() {
      let h = '';
      const hasSnap = mode === 'calc' && analysisSnapshot;
      const calcNoSnap = mode === 'calc' && !analysisSnapshot && !isLocked;

      // Для директора ключевые цифры уже в брифе сверху — не дублируем summary-card.
      if (!(isDirector && isLocked)) {
        if (hasSnap) {
          h += renderAnalysisRefBlock(analysisSnapshot, missingFlags);
        } else if (calcNoSnap) {
          h += '<div class="alert" style="margin-bottom:12px;font-size:13px">Анализ дежурного РП ещё не закрыт. Можно начать просчёт, но рекомендации анализа пока недоступны.</div>';
        }

        if (isLocked && review) {
          h += renderReadonlySummary(review, hasSnap ? analysisSnapshot : reportJson, workPrice);
        } else if (hasSnap) {
          // Решение из снимка анализа — показываем карточкой, но НЕ здесь:
          // блок решения переехал вниз, к оценке РП (редизайн 21.11.2026).
          const dec = analysisSnapshot.decision || decision;
          decision = dec === 'reject' ? 'reject' : 'submit';
          reportKind = decision === 'reject' ? 'reject' : 'work';
        }
      } else if (hasSnap) {
        h += renderAnalysisRefBlock(analysisSnapshot, missingFlags);
      }

      if (!isLocked) {
        const pr = progressPct(reportJson, mode, decision, workPrice, !!estimateFile);
        h += '<div class="rp-review-progress">Заполнено ' + pr.done + '/' + pr.total + ' разделов<bar><i style="width:' + pr.pct + '%"></i></bar></div>';
      }

      if (mode === 'analysis') {
        const hasMimirAnalysis = !!(reportJson.decision_recommend || reportJson.volume_summary
          || (reportJson.summary && reportJson.decision_recommend));
        if (hasMimirAnalysis || reportJson.summary || reportJson.risks) {
          h += renderAnalysisReportCard(reportJson, {
            canClear: !isLocked && !review?.analysis_finalized_at,
            // Решение РП — главный вердикт карточки (15.12.2026).
            // Берём из карточки анализа: `review.decision` живёт отдельно от
            // рекомендации Мимира и НЕ обновлялся в snapshot при отказе.
            decision: review?.decision || reportJson.decision || ''
          });
        } else if (!isLocked) {
          // ── Тексты отчёта доступны и без Мимира (21.11.2026) ──────────
          // Раньше здесь была только подсказка «нажмите Анализ Мимир», и
          // РП в ручном режиме физически не мог записать рекомендацию,
          // объём и риски: полей не было в разметке. Теперь — та же форма,
          // что после разбора, просто с пустыми значениями.
          h += renderAnalysisReportCard(reportJson, {
            decision: review?.decision || reportJson.decision || ''
          });
        }
        // ДВ, технология и звонок — то, что разобрал Мимир. Без них карточка
        // показывала только текст и не давала проверить объёмы.
        if (reportJson.incomplete || reportJson.review_hint) {
          h += '<div class="rp-review-incomplete alert" style="margin-bottom:12px;font-size:13px">'
            + '<strong>Разбор неполный.</strong> '
            + esc(reportJson.review_hint || reportJson.incomplete_note
              || ('Ожидалось ~' + (reportJson.expected_rows || '?')
                + ', найдено ' + (reportJson.found_positions || reportJson.valid_positions || '?')))
            + '</div>';
        }
        // ── Порядок секций (редизайн 21.11.2026, паритет к preview.html) ──
        // Категория объекта → Объёмы → Бригада/МТР → График → Оценка →
        // Решение → Вложения. Категория идёт ПЕРВОЙ: от неё зависит ставка
        // смены (земля 5500 / тяжёлая 6500 / МЛСП 8000), а значит ФОТ и цена.
        // Раньше её не было в карточке вовсе — Мимир её определял, но РП
        // не видел и поправить не мог, а смета брала дефолт из кода.
        h += renderSiteCategoryBlock(reportJson, isLocked);
        h += renderDvBlock(reportJson, isLocked);
        h += renderTechPlanBlock(reportJson, { analysisOnly: true, locked: isLocked });
        h += renderVisitSchedule(reportJson, isLocked);
        // «Позвоните клиенту» — контекст заказчика, а не отдельный этап.
        // Вопросы к заказчику уже внутри карточки Мимира (renderAnalysisReportCard),
        // поэтому отдельный список ниже убран: он дублировал те же строки.
      }

      // ── Объёмы, бригада и график — и в просчёте, и у ТО (21.11.2026) ────
      // Верификатор: при закрытом анализе карточка открывается в `mode='calc'`
      // ([pm_duty.js](pm_duty.js) отдаёт calc), а блоки рисовались только
      // для `mode === 'analysis'`. В модалке просчёта их тоже нет, поэтому
      // РП терял доступ к ведомости и бригаде сразу после закрытия анализа.
      //
      // Второй случай — ТО: он открывает карточку с `isLocked`, и условие
      // `!isLocked` оставляло его без объёмов вообще (проверено 21.11.2026:
      // dvRows = 0 при 5 позициях у РП). Проверяющему нужны именно объёмы
      // и состав — по ним считали деньги. Для него рисуем в режиме чтения.
      if ((mode !== 'analysis') && ((mode === 'calc' && !isLocked) || isLocked)) {
        // Для ТО и для просчёта данные живут в снимке анализа, а `reportJson`
        // в этих режимах пуст. Берём снимок, иначе блоки рисуются нулями.
        const dvSource = isLocked && analysisSnapshot ? analysisSnapshot : reportJson;
        h += '<div class="rp-review-analysis-ref-head"><strong>Объёмы, бригада и сроки</strong>' +
          (isLocked
            ? '<span class="muted">данные анализа — только просмотр</span>'
            : '<span class="muted">правьте здесь — просчёт возьмёт эти данные</span>') +
          '</div>';
        // Категория объекта нужна и здесь: при закрытом анализе карточка
        // открывается в calc, и без блока РП не видел, по какой категории
        // считаются ставки в просчёте (22.11.2026).
        h += renderSiteCategoryBlock(dvSource, isLocked);
        h += renderVisitSchedule(dvSource, isLocked);
        h += renderDvBlock(dvSource, isLocked);
        h += renderTechPlanBlock(dvSource, { analysisOnly: false, locked: isLocked });
      }

      if (review && review.analysis_finalized_at && !review.is_final) {
        const wp = Number(review.work_price);
        const needsCalc = !(Number.isFinite(wp) && wp > 0) && !review.estimate_file_id;
        const isReject = decision === 'reject' || review.decision === 'reject';
        // ── Плашка видна в ЛЮБОМ режиме (21.11.2026) ──────────────────────
        // Раньше она рисовалась только в `mode === 'calc'`. При решении
        // «не подаём» карточка открывается в анализе, и человек не понимал,
        // почему просчёта нет. Теперь текст честный, а действие — только у
        // того, кто может считать: ТО в просмотре видит объяснение без кнопки.
        // ── Из баннера можно начать считать ──────────────────────────────
        // Раньше баннер только сообщал «нужен просчёт» и не давал действия:
        // РП читал «перейдите в просчёт» и не понимал, куда нажать.
        // ── Гейт чек-листа (22.11.2026) ────────────────────────────────────
        // Без закрытого чек-листа анализ не закрывается (бэк уже возвращает
        // CHECKLIST_REQUIRED), но РП всё равно мог уйти в просчёт и считать
        // по непроверенным данным. Теперь кнопка говорит, чего не хватает,
        // а не молча ведёт дальше.
        const clOpen = checklistData.loaded && checklistProgress().done < checklistProgress().total;
        const calcBtn = (!isLocked && !isReject)
          ? (clOpen
            ? '<button type="button" class="btn primary rp-review-open-calc"'
              + ' data-rp-open-calc="1" data-rp-need-checklist="1"'
              + ' title="Сначала закройте чек-лист — без него анализ не финализировать">'
              + 'Сначала чек-лист (' + checklistProgress().done + '/'
              + checklistProgress().total + ')</button>'
            : '<button type="button" class="btn primary rp-review-open-calc"'
              + ' data-rp-open-calc="1">Перейти к просчёту</button>')
          : '';
        let bannerTxt;
        if (isReject) {
          bannerTxt = '<strong>РП: не подаём</strong> — анализ закрыт с отказом, просчёт не требуется.';
        } else if (mode === 'calc') {
          bannerTxt = needsCalc
            ? '<strong>Анализ закрыт. Нужен просчёт</strong> — смета и цена работ (без НДС).'
            : 'Анализ закрыт. Следующий шаг — <strong>просчёт</strong>: смета и цена для ТО.';
        } else {
          bannerTxt = '<strong>Анализ закрыт</strong> — просчёта ещё нет. Смета и цена считаются отдельно.';
        }
        h += '<div class="rp-review-calc-banner' + (needsCalc && !isReject ? ' is-urgent' : '') + '">' +
          bannerTxt +
          (calcBtn ? '<div class="rp-review-calc-banner__acts">' + calcBtn + '</div>' : '') +
          '</div>';
      }

      // Оценка нужна ДО решения: дежурный смотрит выполнимость и риски, чтобы
      // решить, подаём или нет. Раньше блок рисовался только при decision=submit,
      // и до нажатия «Подаём» все поля стояли пустые (прод 06.11).
      if (mode === 'analysis' || (mode === 'calc' && !hasSnap)) {
        const assess = section('assess', 'Оценка и рекомендация', (() => {
          let ih = '<div class="rp-review-field-row">';
          ih += '<div class="rp-review-field"><label>Выполнимость' + (!isLocked ? ' <span class="req">*</span>' : '') + '</label>';
          ih += isLocked ? renderRo('', feasibilityLabel(reportJson.feasibility)) :
            renderSeg('feasibility', [{ id: 'yes', label: 'Да' }, { id: 'conditional', label: 'Условно' }, { id: 'no', label: 'Нет' }], reportJson.feasibility, isLocked);
          // Пояснение от модели: почему «условно» или «нет». Без него статус
          // не даёт ТО никакой информации.
          if (reportJson.feasibility_note) {
            ih += '<p class="rp-feasibility-note">' + esc(reportJson.feasibility_note) + '</p>';
          }
          ih += '</div><div class="rp-review-field"><label>Конкуренция</label>';
          ih += isLocked ? renderRo('', competitionLabel(reportJson.competition)) :
            renderSeg('competition', [{ id: 'low', label: 'Низкая' }, { id: 'medium', label: 'Средняя' }, { id: 'high', label: 'Высокая' }], reportJson.competition, isLocked);
          ih += '</div></div>';

          // На анализе денег нет: ориентир цены / смета — только в просчёте.
          if (mode === 'calc' && isLocked && workPrice) {
            // Канон: work_price — цена без НДС; «с НДС» показываем производной.
            ih += renderRo('Цена работ (без НДС)', fmtMoney(workPrice));
            const rw = reviewWorkPrice(review, workPrice);
            if (rw.withVat != null && rw.withVat !== Number(workPrice)) {
              ih += renderRo('Цена работ (с НДС)', fmtMoney(rw.withVat));
            }
          }

          ih += '<div class="rp-review-field"><label>Суть для ТО' + (!isLocked ? ' <span class="req">*</span>' : '') + '</label>';
          ih += isLocked ? renderRo('', reportJson.summary) :
            '<textarea class="inp" id="rpSummary" rows="3" placeholder="'
            + esc('Например: Участвовать. Объёмы заданы точно в разделе 4 ТЗ, работы нам знакомы. '
              + 'Основная стоимость — демонтаж и утилизация шлама: проверить по тарифам полигона.')
            + '">' + esc(reportJson.summary || '') + '</textarea>';
          ih += '</div><div class="rp-review-field"><label>Объём коротко</label>';
          ih += isLocked ? renderRo('', reportJson.volume_summary) :
            '<textarea class="inp" id="rpVolumeSummary" rows="2" placeholder="'
            + esc('Например: демонтаж 103 т, эмульсия 39 м³, нефтешлам 620 м³, перевозка 659 м³.')
            + '">' + esc(reportJson.volume_summary || '') + '</textarea>';
          ih += '</div><div class="rp-review-field"><label>Риски</label>';
          ih += isLocked ? renderRo('', reportJson.risks) :
            '<textarea class="inp" id="rpRisks" rows="2" placeholder="'
            + esc('Например: работы в шахте — газ, нужен наблюдающий. Утилизация только на '
              + 'лицензированном полигоне. Демонтаж на высоте.')
            + '">' + esc(reportJson.risks || '') + '</textarea>';
          ih += '</div><div class="rp-review-field"><label>Рекомендация РП</label>';
          ih += isLocked ? renderRo('', reportJson.recommendation) :
            '<textarea class="inp" id="rpRecommendation" rows="2" placeholder="'
            + esc('Например: подаём. Маржа держится, если утилизация уложится в 400 ₽/м³.')
            + '">' + esc(reportJson.recommendation || '') + '</textarea>';
          ih += '</div>';
          return ih;
        })());
        h += assess;

        if (mode === 'calc') {
          h += section('scope', 'Объём и сроки', (() => {
            let ih = '<div class="rp-review-field"><label>Объём работ</label>';
            ih += isLocked ? renderRo('', reportJson.scope) :
              '<textarea class="inp" id="rpScope" rows="3">' + esc(reportJson.scope || '') + '</textarea>';
            ih += '</div><div class="rp-review-field-row">';
            ih += '<div class="rp-review-field"><label>Срок выполнения, дней</label>';
            ih += isLocked ? renderRo('', reportJson.duration_days) :
              '<input class="inp" id="rpDuration" type="number" value="' + esc(reportJson.duration_days ?? '') + '"/>';
            ih += '</div><div class="rp-review-field"><label>Ресурсы (бригада / техника)</label>';
            ih += isLocked ? renderRo('', reportJson.resources) :
              '<input class="inp" id="rpResources" value="' + esc(reportJson.resources || '') + '"/>';
            ih += '</div></div>';
            ih += '<div class="rp-review-field"><label>Вопросы заказчику</label>';
            if (isLocked) {
              (reportJson.questions_for_customer || []).forEach((q) => { ih += renderRo('', q); });
            } else {
              ih += '<div class="rp-review-questions" id="rpQuestions">';
              const qs = (reportJson.questions_for_customer || []).length ? reportJson.questions_for_customer : [''];
              qs.forEach((q, i) => {
                ih += '<div class="rp-review-q-row"><input class="inp rp-q-inp" data-i="' + i + '" value="' + esc(q) + '"/>' +
                  (qs.length > 1 ? '<button type="button" class="btn mini ghost rp-q-del" data-i="' + i + '">✕</button>' : '') + '</div>';
              });
              ih += '</div><button type="button" class="btn mini ghost" id="rpAddQuestion">+ Вопрос</button>';
            }
            ih += '</div>';
            return ih;
          })());

          h += section('finance', 'Финансы', (() => {
            let ih = '<div class="rp-review-field"><label>Себестоимость, ₽ (без НДС)</label>';
            ih += isLocked ? renderRo('', reportJson.cost_without_vat != null ? fmtMoney(reportJson.cost_without_vat) : '—') :
              '<input class="inp" id="rpCostNoVat" type="number" value="' + esc(reportJson.cost_without_vat ?? '') + '"/>';
            ih += '</div>';
            ih += '<div class="rp-review-field"><label>Цена работ, ₽ (без НДС)' + (!isLocked ? ' <span class="req">*</span>' : '') + '</label>';
            ih += isLocked ? renderRo('', fmtMoney(workPrice)) :
              '<input class="inp" id="rpPrice" type="number" value="' + esc(workPrice) + '"/>';
            ih += '</div>';
            return ih;
          })());
        }

        h += section('missing', 'Не хватает данных', renderChips(MISSING_FLAGS, missingFlags, isLocked));
      }

      // ── Решение и причины — итог, единым блоком (редизайн 21.11.2026) ──
      // Раньше карточки «Подаём / Не подаём» рисовались в самом верху, до
      // объёмов и оценки: РП принимал решение, ещё не посмотрев работы.
      // Теперь они после оценки, а «Причины отказа» идут сразу под кнопками —
      // нажал «Не подаём» и пишешь причину там же, не ища её выше по экрану.
      if (!isLocked && !hasSnap) h += renderDecisionCards();

      if (decision === 'reject' && mode !== 'calc') {
        h += section('reject', 'Причины отказа', (() => {
          let ih = '';
          if (isLocked && reportJson.reject_preset) {
            ih += renderRo('Категория', rejectPresetLabel(reportJson.reject_preset));
          } else {
            ih += '<div class="rp-review-field"><label>Категория</label>' +
              renderSeg('reject_preset', REJECT_PRESETS, reportJson.reject_preset || '', isLocked) + '</div>';
          }
          const points = reportJson.points?.length ? reportJson.points : REJECT_TEMPLATE;
          points.forEach((p, i) => {
            if (isLocked) {
              ih += renderRo('Пункт ' + (i + 1), (p.point || '') + (p.reason ? ' — ' + p.reason : ''));
            } else {
              ih += '<div class="rp-review-field"><input class="inp rp-point" data-i="' + i + '" placeholder="Пункт ТЗ / требование" value="' + esc(p.point || '') + '"/>' +
                '<input class="inp rp-reason" data-i="' + i + '" placeholder="Почему не подаём" value="' + esc(p.reason || '') + '" style="margin-top:4px"/></div>';
            }
          });
          if (!isLocked) ih += '<button type="button" class="btn mini ghost" id="rpAddRejectPoint">+ Пункт</button>';
          return ih;
        })());
      }

      h += renderAttachmentsSection();

      return h;
    }

    function renderTenderTab() {
      // ── Комментарий ТО после возврата на доработку (21.11.2026) ─────────
      // Раньше РП получал статус «на доработку» и не знал, что править:
      // комментарий лежал только в журнале. Теперь — первым блоком.
      const reworkComment = reportJson.to_rework_comment
        ? '<div class="rp-review-rework-note">'
          + '<div class="rp-review-rework-note__head">ТО вернул на доработку'
          + (reportJson.to_rework_count > 1 ? ' · раз: ' + reportJson.to_rework_count : '')
          + '</div>'
          + '<p>' + esc(reportJson.to_rework_comment) + '</p>'
          + '</div>'
        : '';
      return reworkComment + '<div class="rp-review-field">' + renderRo('Заказчик', tender.customer_name) +
        renderRo('Тендер', tender.tender_title) +
        renderRo('Комментарий ТО', tender.comment_to) +
        (tender.purchase_url ? '<p><a href="' + esc(tender.purchase_url) + '" target="_blank" rel="noopener" class="btn mini">↗ Открыть закупку</a></p>' : '') +
        '</div>';
    }

    function renderHistoryTab() {
      const TO_FINAL_ACTIONS = new Set([
        'finalize', 'finalize_analysis', 'finalize_reject',
        'attach_estimate', 'attach_report', 'attach_tkp',
        'to_accept', 'to_reject', 'to_rework',
        'invite_collaborator', 'revoke_collaborator'
      ]);
      let visible = logs;
      let h = '';
      if (isTo && !isDirector) {
        const compact = logs.filter((l) => TO_FINAL_ACTIONS.has(l.action));
        const hidden = logs.length - compact.length;
        visible = compact;
        if (hidden > 0) {
          h += '<p class="muted" style="font-size:12px;margin:0 0 8px">Показаны финальные действия для ТО. ' +
            'В памяти тендера ещё ' + hidden + ' записей черновиков/Мимира (доступны РП и админам).</p>';
        }
      }
      if (!visible.length) return h + '<p class="muted">Пока нет действий</p>';
      h += '<ul class="rp-review-timeline">';
      visible.forEach((l) => {
        const label = LOG_LABELS[l.action] || l.action;
        let extra = '';
        if (l.payload_json) {
          try {
            const p = typeof l.payload_json === 'string' ? JSON.parse(l.payload_json) : l.payload_json;
            if (p.comment) extra = ' — ' + p.comment;
            if (l.action === 'mimir_apply' && p.session_uid) extra += ' · сессия ' + String(p.session_uid).slice(0, 8);
            if (l.action === 'import_draft_to_final' && p.author_user_id) extra += ' · от РП #' + p.author_user_id;
          } catch (_) { /* ignore */ }
        }
        h += '<li><div class="tl-time">' + new Date(l.created_at).toLocaleString('ru-RU') +
          ' · ' + esc(l.actor_name || '—') + '</div><div class="tl-action">' + esc(label) + esc(extra) + '</div></li>';
      });
      return h + '</ul>';
    }

    function renderRoleBanner() {
      if (isLocked || isTo || isDirector) return '';
      let h = '';
      if (editingParticipantDraft) {
        h += '<div class="alert" style="margin:0 0 12px;font-size:13px">Вы готовите <b>личный черновик</b> для ' +
          esc(finalOwnerName || 'хозяина фазы') +
          '. Закрыть анализ/отчёт может только он — отметьте «Готово», когда закончите.</div>';
      } else if (isFinalOwner) {
        const readyList = (teamDrafts || []).filter((d) => d && d.status === 'ready');
        if (readyList.length) {
          const first = readyList[0];
          const dj = first.draft_json || {};
          const posN = Array.isArray(dj.dv_positions) ? dj.dv_positions.length
            : (Array.isArray(dj.positions) ? dj.positions.length : 0);
          const ownPos = Array.isArray(reportJson && reportJson.dv_positions)
            ? reportJson.dv_positions.length : 0;
          const verdict = String(dj.summary || '').replace(/\s+/g, ' ').trim().slice(0, 80);
          h += '<div class="rp-review-rework-note rp-team-ready-banner" style="margin:0 0 12px">' +
            '<div class="rp-review-rework-note__head">' +
            (ownPos === 0
              ? 'Карточка пустая — готовый черновик лежит во вкладке «Команда»'
              : 'Есть готовый черновик команды — в основную карточку ещё не перенесён') +
            '</div>' +
            '<p><b>' + esc(first.author_name || 'РП') + '</b> отметил ' +
            (mode === 'calc' ? 'просчёт' : 'анализ') + ' готовым' +
            (posN ? ' · ' + posN + ' поз.' : '') +
            (verdict ? ' · «' + esc(verdict) + '»' : '') +
            '.</p>' +
            '<p style="margin-top:6px">Это личный черновик участника. Чтобы увидеть его здесь и закрыть анализ — нажмите «Взять в финал».</p>' +
            '<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">' +
            '<button type="button" class="btn mini" id="rpGotoTeamTab">Открыть «Команда»</button>' +
            '<button type="button" class="btn mini" id="rpImportReadyDraft" data-draft-id="' +
            first.id + '">Взять в финал сейчас</button>' +
            (readyList.length > 1
              ? '<span class="muted" style="font-size:12px;align-self:center">ещё готовых: ' +
                (readyList.length - 1) + '</span>'
              : '') +
            '</div></div>';
        } else if (teamSummary && (teamSummary.drafts_count > 0 || (collabs && collabs.length))) {
          h += '<div class="muted" style="margin:0 0 10px;font-size:12px">Команда: ' +
            (collabs.length || 0) + ' привлечённых · черновиков: ' + (teamSummary.drafts_count || 0) +
            (teamSummary.ready_count ? ' · готовых: ' + teamSummary.ready_count : '') +
            ' · вкладка «Команда»</div>';
        }
      }
      if (!isLocked) {
        // ── Кнопка Мимира: ЧАТ, а не модалка разбора (01.12.2026) ──────────
        // Требование заказчика: весь разбор идёт через агента Мимира в чате.
        // Модалка этапов (объёмы → технология → решение) снята: она дублировала
        // карточку и уводила РП из чата. Здесь осталась одна кнопка, которая
        // открывает ЧАТ с подставленным тендером — там агент ведёт разбор и
        // пишет результат прямо в карточку.
        h += '<button type="button" class="rp-mimir-cta" id="rpOpenMimir"'
          + ' title="Открыть чат с Мимиром по этому тендеру">'
          + '<span class="rp-mimir-cta__icon" aria-hidden="true">✦</span>'
          + '<span class="rp-mimir-cta__text">'
            + '<span class="rp-mimir-cta__title">Спросить Мимира</span>'
            + '<span class="rp-mimir-cta__sub">Разбор идёт в чате: объёмы, технология, '
            + 'сроки, бригада. Результат агент запишет в эту карточку</span>'
          + '</span>'
          + '<span class="rp-mimir-cta__go" aria-hidden="true">→</span>'
          + '</button>';
        // ── Ручной ввод — НЕ отдельная модалка (20.11.2026) ────────────────
        // Раньше здесь стояла кнопка «Заполнить вручную», открывавшая модалку
        // Мимира на этапе «Объёмы». Это был дубль карточки: РП попадал в окно,
        // эмулирующее работу ИИ, хотя все блоки теперь прямо здесь — ниже, на
        // этой же странице. Подсказка осталась одна: что вводить можно руками.
        h += '<p class="rp-manual-note">' +
          'Все блоки ниже заполняются вручную: объёмы, даты и <b>чел·ч</b> ' +
          '(сухая трудоёмкость на весь объём строки при 1 установке / 1 насосе / 1 бригаде). ' +
          'Мимир нужен только если хотите, чтобы ИИ разобрал документы.' +
          '</p>';
      }
      return h;
    }

    function renderTeamTab() {
      let h = '';
      if (finalOwnerName) {
        h += '<p class="muted" style="margin:0 0 10px;font-size:12px">Хозяин финала: <b>' + esc(finalOwnerName) + '</b></p>';
      }
      h += '<h4 style="margin:0 0 8px;font-size:13px">Привлечённые РП</h4>';
      if (collabs.length) {
        h += '<ul style="padding-left:0;margin:0 0 12px;list-style:none">' +
          collabs.map((c) => {
            let row = '<li style="display:flex;align-items:center;gap:8px;margin:6px 0">' +
              '<span style="flex:1">' + esc(c.pm_name) + '</span>';
            if (!isLocked && isFinalOwner) {
              row += '<button type="button" class="btn mini ghost rp-revoke-collab" data-pm="' + c.pm_user_id + '">Отозвать</button>';
            }
            return row + '</li>';
          }).join('') + '</ul>';
      } else {
        h += '<p class="muted" style="margin:0 0 12px">Нет привлечённых РП — это параллельная работа, не перевод тендера</p>';
      }
      if (!isLocked && isFinalOwner) {
        h += '<div class="rp-review-field"><label>Привлечь РП к совместному ' +
          (mode === 'calc' ? 'просчёту' : 'анализу') + '</label><div style="display:flex;gap:8px">' +
          '<select class="inp" id="rpInvitePm" style="flex:1"><option value="">— выберите —</option>' +
          pms.map((p) => '<option value="' + p.id + '">' + esc(p.name) + '</option>').join('') +
          '</select><button type="button" class="btn mini" id="rpInviteBtn">Пригласить</button></div></div>';
      }

      h += '<h4 style="margin:16px 0 8px;font-size:13px">Черновики команды</h4>';
      const cards = [];
      if (myDraft && editingParticipantDraft) {
        cards.push({ ...myDraft, _mine: true });
      }
      (teamDrafts || []).forEach((d) => cards.push(d));
      if (!cards.length) {
        h += '<p class="muted" style="margin:0">Пока нет чужих черновиков</p>';
      } else {
        cards.forEach((d) => {
          const dj = d.draft_json || {};
          const ready = d.status === 'ready';
          h += '<div class="rp-review-summary-card" style="margin-bottom:10px">' +
            '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center">' +
            '<strong>' + esc(d.author_name || (d._mine ? 'Вы' : 'РП')) +
            (ready ? ' · <span style="color:var(--ok,#4ade80)">готово</span>' : '') + '</strong>' +
            '<span class="muted" style="font-size:11px">' +
            (d.updated_at ? new Date(d.updated_at).toLocaleString('ru-RU') : '') + '</span></div>';
          if (dj.summary) h += '<div style="font-size:12px;margin-top:6px">' + esc(String(dj.summary).slice(0, 220)) + '</div>';
          // Ориентир цены и work_price — только в просчёте (анализ без денег).
          if (mode === 'calc') {
            if (dj.price_range_min != null || dj.price_range_max != null) {
              h += '<div class="muted" style="font-size:11px;margin-top:4px">Ориентир: ' +
                esc(fmtMoney(dj.price_range_min)) + ' — ' + esc(fmtMoney(dj.price_range_max)) + '</div>';
            }
            if (dj.work_price != null) {
              h += '<div class="muted" style="font-size:11px;margin-top:4px">Цена (без НДС): ' + esc(fmtMoney(dj.work_price)) + '</div>';
            }
          }
          if (isFinalOwner && !isLocked && !d._mine) {
            h += '<div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">' +
              '<button type="button" class="btn mini rp-import-draft" data-draft-id="' + d.id + '" data-files="1">Взять в финал (поля+файлы)</button>' +
              '<button type="button" class="btn mini ghost rp-import-draft" data-draft-id="' + d.id + '" data-files="0">Только поля</button>' +
              '</div>';
          }
          h += '</div>';
        });
      }
      return h;
    }

    function renderThreadTab() {
      const uid = currentUserId();
      let h = '<div class="rp-review-thread">';
      h += '<div class="rp-review-thread-head"><strong>Вопросы и ответы</strong>' +
        '<span class="muted" style="font-size:12px">ТО и РП по этому тендеру · у каждого файла есть предпросмотр</span></div>';
      h += '<div class="rp-review-thread-feed" id="rpThreadFeed">';
      if (!threadMessages.length) {
        h += '<p class="muted">Пока нет сообщений — задайте вопрос или ответьте коллеге</p>';
      } else {
        threadMessages.forEach((m) => {
          const mine = Number(m.user_id) === uid;
          h += '<div class="rp-thread-msg' + (mine ? ' mine' : '') + '">';
          h += '<div class="rp-thread-msg-meta">';
          if (!mine) h += '<span class="rp-thread-avatar">' + esc(threadInitials(m.user_name)) + '</span>';
          h += '<span class="rp-thread-author">' + esc(m.user_name || 'Пользователь') + '</span>';
          h += '<span class="pill mini muted">' + esc(threadRoleShort(m.user_role)) + '</span>';
          h += '<span class="muted" style="font-size:11px">' + esc(fmtThreadDt(m.created_at)) + '</span>';
          h += '</div><div class="rp-thread-bubble">';
          if (m.body) h += '<div class="rp-thread-text">' + esc(m.body) + '</div>';
          if ((m.files || []).length) {
            h += '<div class="rp-thread-files">';
            (m.files || []).forEach((f) => {
              const fname = f.original_name || 'файл';
              h += '<div class="rp-thread-file-card">';
              h += '<span class="rp-thread-file-icon">' + threadFileIcon(f.mime_type, fname) + '</span>';
              h += '<div class="rp-thread-file-meta"><div class="rp-thread-file-name" title="' + esc(fname) + '">' + esc(fname) + '</div></div>';
              if (canPreviewFile(f)) {
                h += '<button type="button" class="btn mini rp-thread-preview" data-doc-id="' + f.id + '" data-name="' + esc(fname) + '">Просмотр</button>';
              }
              h += '<a class="btn mini ghost" href="' + esc(f.download_url) + '" target="_blank" rel="noreferrer" download>↓</a>';
              h += '</div>';
            });
            h += '</div>';
          }
          h += '</div></div>';
        });
      }
      h += '</div>';
      if (review?.is_final && !['pending', 'approved'].includes(review.director_review_status || '')) {
        h += '<div class="alert" style="margin-top:12px;font-size:13px">Чат закрыт — отчёт финализирован. История сообщений доступна только для просмотра.</div>';
      } else {
      h += '<div class="rp-review-thread-form">';
      h += '<input type="file" id="rpThreadFiles" multiple style="display:none"/>';
      h += '<button type="button" class="btn mini ghost" id="rpThreadAttach">📎' +
        (threadPendingFiles.length ? ' (' + threadPendingFiles.length + ')' : '') + '</button>';
      if (threadPendingFiles.length) {
        h += '<div class="rp-thread-pending-list">';
        threadPendingFiles.forEach((f, i) => {
          h += '<div class="rp-thread-pending-file"><span>' + threadFileIcon(f.type, f.name) + ' ' + esc(f.name) + '</span>' +
            '<button type="button" class="btn mini rp-thread-preview-local" data-i="' + i + '">Просмотр</button>' +
            '<button type="button" class="btn mini ghost rp-thread-remove-local" data-i="' + i + '">✕</button></div>';
        });
        h += '</div>';
      }
      h += '<div style="flex:1;min-width:200px"><textarea class="inp" id="rpThreadText" rows="2" placeholder="Напишите вопрос или ответ…  Enter — отправить"></textarea></div>';
      h += '<button type="button" class="btn" id="rpThreadSend"' + (threadSending ? ' disabled' : '') + '>Отправить</button>';
      h += '</div>';
      }
      h += '</div>';
      return h;
    }

    async function previewThreadFile(docId, name) {
      const url = '/api/tenders/' + tender.id + '/rp-review/files/' + docId + '/preview';
      try {
        const r = await fetch(url, { headers: { Authorization: 'Bearer ' + getAuthToken() } });
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          throw new Error(d.error || ('HTTP ' + r.status));
        }
        const ct = (r.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('text/html')) {
          const html = await r.text();
          if (window.AsgardDocPreview) {
            AsgardDocPreview.open({ title: name || 'Файл', htmlContent: html, downloadUrl: url });
          }
          return;
        }
        const blob = await r.blob();
        const blobUrl = URL.createObjectURL(blob);
        if (window.AsgardDocPreview) {
          AsgardDocPreview.open({
            title: name || 'Файл',
            fileUrl: blobUrl,
            mime: ct,
            downloadUrl: url
          });
        }
      } catch (e) { toast('Ошибка', e.message || 'Сбой', 'err'); }
    }

    function previewLocalThreadFile(file) {
      const blobUrl = URL.createObjectURL(file);
      if (window.AsgardDocPreview) {
        AsgardDocPreview.open({
          title: file.name,
          fileUrl: blobUrl,
          mime: file.type || '',
          downloadUrl: blobUrl
        });
      }
    }

    function loadThreadMessages() {
      return API.loadRpReviewMessages(tender.id).then((d) => {
        threadMessages = d.messages || [];
        threadUnread = 0;
        if (tab === 'thread') {
          const feed = document.getElementById('rpThreadFeed');
          if (feed) feed.scrollTop = feed.scrollHeight;
        }
      }).catch((e) => toast('Ошибка', e.message || 'Сбой', 'err'));
    }

    function renderToBar() {
      if (review?.director_review_status === 'pending') return '';
      if (isViewer || !isTo || !review?.is_final) return '';
      // РП сказал «не подаём» — ТО подтверждает архив или возвращает на доработку
      if (review.decision === 'reject') {
        return '<div class="rp-review-to-bar rp-review-to-bar-reject">' +
          '<h4>РП рекомендует: Не подаём</h4>' +
          '<p class="muted" style="font-size:12px;margin:0 0 10px">Тендер остаётся в активном реестре. Подтвердите архив или верните отчёт РП на доработку.</p>' +
          '<div class="rp-review-to-comment">' +
          '<label class="muted" style="font-size:12px;display:block;margin-bottom:4px">Комментарий (для «На доработку» — обязателен)</label>' +
          '<textarea class="inp" id="rpToComment" rows="2" placeholder="Комментарий…"></textarea>' +
          '</div>' +
          '<div class="rp-review-to-actions">' +
          '<button type="button" class="btn" id="rpToArchive">В архив</button>' +
          '<button type="button" class="btn ghost" id="rpToRework">На доработку</button>' +
          '</div></div>';
      }
      return '<div class="rp-review-to-bar"><h4>Решение ТО</h4>' +
        '<p class="muted" style="font-size:12px;margin:0 0 10px">Отчёт РП готов. Подтвердите или верните на доработку.</p>' +
        '<div class="rp-review-to-comment">' +
        '<label class="muted" style="font-size:12px;display:block;margin-bottom:4px">Комментарий для РП</label>' +
        '<textarea class="inp" id="rpToComment" rows="2" placeholder="Для «На доработку» и «Отклонить» — обязателен"></textarea>' +
        '</div>' +
        '<div class="rp-review-to-actions">' +
        '<button type="button" class="btn" id="rpToAccept">Принять → Готовим</button>' +
        '<button type="button" class="btn ghost" id="rpToRework">На доработку</button>' +
        '<button type="button" class="btn ghost" id="rpToReject" style="color:#f87171">Отклонить</button>' +
        '</div></div>';
    }

    function renderDirectorBar() {
      if (!isDirector || review?.director_review_status !== 'pending') return '';
      return '<div class="rp-review-to-bar" style="border-color:#c2410c">' +
        '<h4>Решение директора</h4>' +
        '<p class="muted" style="font-size:12px;margin:0 0 10px">Просчёт РП от 10 млн ₽ без НДС. Подтвердите подачу или отклоните тендер.</p>' +
        '<div class="rp-review-to-comment">' +
        '<label class="muted" style="font-size:12px;display:block;margin-bottom:4px">Комментарий (обязателен при отказе)</label>' +
        '<textarea class="inp" id="rpDirComment" rows="2" placeholder="Причина отказа…"></textarea>' +
        '</div>' +
        '<div class="rp-review-to-actions">' +
        '<button type="button" class="btn" id="rpDirSubmit">Подавать</button>' +
        '<button type="button" class="btn ghost" id="rpDirReject" style="color:#f87171">Не подавать</button>' +
        '</div></div>';
    }

    /**
     * Вкладка «Мимир» в карточке анализа — открывает полноэкранный чат по
     * этому тендеру. Внутрь вкладки чат не встраивается: он занимает весь
     * экран (требование РП 17.11.2026), иначе писать в него неудобно.
     */
    function renderMimirTab() {
      const tid = Number(tender && tender.id) || 0;
      return '<div class="rp-review-mimir" style="text-align:center;padding:28px 18px">'
        + '<div style="font-size:24px;margin-bottom:8px">ᛗ</div>'
        + '<h3 style="margin:0 0 6px;font-size:15px">Мимир — чат по этому тендеру</h3>'
        + '<p class="rp-review-lead" style="margin:0 auto 14px;max-width:520px">'
        + 'Видит карточку, заказчика, документы, анализ, ведомость объёмов, МТР и просчёт. '
        + 'Обсуждает только этот тендер, документы подгружает по запросу.</p>'
        + '<button type="button" class="btn primary" data-rp-review-mimir="' + tid + '">Открыть чат</button>'
        + '</div>';
    }

    /** Привязать кнопку открытия чата после рендера вкладки. */
    function bindMimirTab() {
      const btn = document.querySelector('[data-rp-review-mimir]');
      if (!btn || btn.getAttribute('data-bound') === '1') return;
      btn.setAttribute('data-bound', '1');
      btn.addEventListener('click', function () {
        const tid = Number(btn.getAttribute('data-rp-review-mimir')) || 0;
        if (!tid) return;
        if (!window.AsgardMimirChat || typeof window.AsgardMimirChat.open !== 'function') {
          toast('Мимир', 'Чат не загружен — обновите страницу', 'err');
          return;
        }
        window.AsgardMimirChat.open({ tender_id: tid });
      });
    }

    function bodyHtml() {
      // ── Доступ к visit_plan из функций уровня модуля (21.11.2026) ──────
      // `visitSelect` объявлена на уровне модуля, а `reportJson` живёт здесь.
      // Через этот хелпер она получает актуальные заезды, не дублируя
      // состояние.
      window.__rpVisitPlan = function () { return reportJson && reportJson.visit_plan; };
      // Хелпер для диагностики: перерисовать блок бригады из консоли.
      window.__rpRepaint = function () { try { repaintTechCard(); return true; } catch (e) { return e.message; } };
      const tabs = [
        { id: 'report', label: 'Отчёт' },
        { id: 'checklist', label: 'Чек-лист' },
        { id: 'mimir', label: 'Мимир' },
        { id: 'tender', label: 'Тендер' },
        { id: 'history', label: 'История' },
        { id: 'team', label: 'Команда' },
        { id: 'thread', label: 'Вопросы' }
      ];
      let h = '<div class="rp-review-modal">';
      h += badgesHtml();

      if (isDirector) {
        h += renderDirectorBriefing(tender, review, reportJson, workPrice, {
          estimate: estimateFile,
          report: reportFile,
          tkp: tkpFile
        });
        h += renderDirectorBar();
        h += '<div class="rp-dir-details-label">Подробности просчёта</div>';
      } else {
        h += '<p class="rp-review-lead">' + subtitleHtml() + '</p>';
        h += renderMeta(tender, review, mode);
        h += renderRoleBanner();
        h += '<div id="rpTenderDocs" class="rp-review-tender-docs"></div>';
      }

      h += '<div class="rp-review-tabs">';
      tabs.forEach((t) => {
        const badge = t.id === 'thread' && threadUnread > 0
          ? '<span class="rp-review-tab-badge">' + threadUnread + '</span>' : '';
        h += '<button type="button" class="rp-review-tab' + (tab === t.id ? ' active' : '') + '" data-rptab="' + t.id + '">' +
          t.label + badge + '</button>';
      });
      h += '</div>';
      if (tab === 'report') h += renderReportTab();
      else if (tab === 'checklist') h += renderChecklistTab();
      else if (tab === 'mimir') h += renderMimirTab();
      else if (tab === 'tender') h += renderTenderTab();
      else if (tab === 'history') h += renderHistoryTab();
      else if (tab === 'thread') h += renderThreadTab();
      else h += renderTeamTab();
      if (!isDirector) h += renderToBar();
      if (!isDirector) h += renderDirectorBar();
      h += footerHtml();
      h += '</div>';
      return h;
    }

    /**
     * KPI в подвале — то же, что в макете (`preview.html:632`): позиций,
     * трудоёмкость, бригада и пилюля решения.
     *
     * Зачем в подвале, а не в шапке: подвал приклеен, и эти три числа нужны
     * ровно в момент, когда РП листает объёмы и правит часы. В шапке они
     * уезжали за экран.
     */
    function renderStickyKpi() {
      const positions = Array.isArray(reportJson.dv_positions) ? reportJson.dv_positions : [];
      const posCount = positions.length;
      let mh = 0;
      positions.forEach((p) => {
        const v = Number(p && p.mh);
        if (Number.isFinite(v) && v > 0) mh += v;
      });
      // Бригада: сумма людей из ролей (analysis_crew), иначе из tech_json.
      const crew = reportJson.analysis_crew;
      let people = 0;
      if (crew && Array.isArray(crew.roles)) {
        crew.roles.forEach((r) => {
          const n = Number(r && r.count);
          if (Number.isFinite(n) && n > 0) people += n;
        });
      }
      const decLabel = decision === 'reject' ? '✕ Не подаём'
        : (decision === 'submit' ? '✓ Подаём' : '—');
      const decCls = decision === 'reject' ? ' reject' : (decision === 'submit' ? ' submit' : '');
      const num = (n) => Math.round(n).toLocaleString('ru');
      return '<div class="rp-review-sticky-kpi">' +
        '<span>Позиций <b>' + posCount + '</b></span>' +
        '<span>Трудоёмкость <b class="is-gold">' + (mh > 0 ? num(mh) + ' чел·ч' : '—') + '</b>'
          + '<i class="rp-review-sticky-hint" title="Часы считаются по нормам только для исполнителей: слесари, сварщики, монтажники, чистильщики. Мастер и ИТР в трудоёмкость не входят — они оплачиваются отдельно в смете (раздел A).">?</i></span>' +
        (people > 0 ? '<span>Бригада <b>' + people + ' чел</b></span>' : '') +
        '<span class="rp-review-sticky-dec' + decCls + '">' + decLabel + '</span>' +
        '</div>';
    }

    function footerHtml() {
      if ((isTo || isViewer) && review?.is_final && review.decision !== 'reject' && isTo) {
        return '';
      }
      if (isLocked) {
        return '<div class="rp-review-footer"><button type="button" class="btn ghost" id="rpExit">Закрыть</button></div>';
      }
      if (editingParticipantDraft) {
        // ── Индикатор сохранения нужен и привлечённому (01.12.2026) ──────
        // Раньше он был только в футере владельца. Привлечённый РП правил
        // карточку и не видел, ушло ли что-то на сервер: «сохранилось или
        // нет?» — вопрос без ответа. Теперь тот же индикатор.
        return '<div class="rp-review-footer">' +
          renderStickyKpi() +
          '<button type="button" class="btn ghost" id="rpExit">Выход</button>' +
          '<span class="rp-block-save" id="rpBlockSaveState"></span>' +
          '<span class="spacer"></span>' +
          '<button type="button" class="btn ghost" id="rpDraft">Сохранить черновик</button>' +
          '<button type="button" class="btn primary" id="rpDraftReady">Отметить готовым</button></div>';
      }
      return '<div class="rp-review-footer">' +
        renderStickyKpi() +
        '<button type="button" class="btn ghost" id="rpExit">Выход</button>' +
        '<span class="rp-block-save" id="rpBlockSaveState"></span>' +
        '<span class="spacer"></span>' +
        (mode === 'analysis' && !review?.analysis_finalized_at
          ? '<button type="button" class="btn ghost" id="rpClearAnalysisFooter" title="Стереть отчёт анализа и начать с нуля">Очистить отчёт</button>'
          : '') +
        '<button type="button" class="btn ghost" id="rpDraft">Сохранить черновик</button>' +
        (canFinalize
          ? ('<button type="button" class="btn primary" id="rpFinal">' +
            (mode === 'analysis' ? 'Закрыть анализ' : 'Закрыть отчёт') +
            '</button>')
          : '') +
        '</div>';
    }

    /**
     * Автосохранение правок блоков (21.11.2026).
     *
     * ── Почему ──────────────────────────────────────────────────────────────
     * Объёмы, бригада, заезды и МТР правились в памяти и уходили на сервер
     * ТОЛЬКО по кнопке «Сохранить черновик». РП заполнял полчаса, закрывал
     * окно — и всё терялось: он уверен, что данные записаны.
     *
     * Теперь через 1.5 с тишины после последней правки сохраняем сами.
     * Ошибку не прячем: если не вышло — говорим и не врём «сохранено».
     */
    let blockSaveTimer = null;
    let blockSaveState = 'idle';
    // ── Периодическое автосохранение (01.12.2026) ───────────────────────────
    // `scheduleBlockSave` ждёт тишины 1.5 с и сохраняет. Этого НЕ хватает:
    //  • человек правит большими кусками (ведомость, график) и не делает
    //    пауз — таймер перезапускается и до базы не доходит ничего;
    //  • закрыл вкладку/ноутбук — правки пропали (жалоба «данные терялись»);
    //  • привлечённый РП писал в черновик только по кнопке.
    // Поэтому добавлены три страховки: тик каждые 30 с, сохранение перед
    // закрытием вкладки и при уходе со страницы. Сохранение идемпотентно:
    // если правок не было, запроса нет (сверка отпечатка).
    let autoSaveTimer = null;
    let lastSavedFingerprint = '';
    const AUTOSAVE_MS = 30000;

    /** Отпечаток того, что реально уйдёт в базу. */
    function payloadFingerprint() {
      try {
        return JSON.stringify({
          d: decision,
          k: reportKind,
          f: missingFlags,
          p: workPrice,
          r: reportJson
        });
      } catch (_) { return String(Date.now()); }
    }

    /** Есть ли несохранённые правки. */
    function hasUnsavedChanges() {
      return payloadFingerprint() !== lastSavedFingerprint;
    }

    /**
     * Тик автосохранения. Молчит, если править нечего — иначе каждые 30 с
     * в базу летел бы пустой UPDATE, обновляя `updated_at` и ломая
     * оптимистичную блокировку у других участников.
     */
    function autoSaveTick() {
      if (isLocked || !hasUnsavedChanges()) return;
      syncFromDom();
      saveBlocksSilently();
    }

    /** Уход со страницы (свернул, переключил вкладку) — дописать правки. */
    function onVisibility() {
      if (document.visibilityState === 'hidden') flushSaveNow();
    }

    function startAutoSave() {
      stopAutoSave();
      autoSaveTimer = setInterval(autoSaveTick, AUTOSAVE_MS);
    }

    function stopAutoSave() {
      if (autoSaveTimer) clearInterval(autoSaveTimer);
      autoSaveTimer = null;
    }

    /**
     * Сохранить немедленно (закрытие карточки, уход со страницы).
     *
     * ── Почему keepalive (01.12.2026) ────────────────────────────────────────
     * Обычный fetch при `beforeunload` (F5, закрытие вкладки, деплой с
     * перезагрузкой) браузер ОТМЕНЯЕТ: страница умирает раньше, чем уходит
     * запрос. `keepalive: true` разрешает дослать его после закрытия — это
     * единственный штатный способ, и он же нужен при деплое, когда клиент
     * получает новую оболочку и перезагружается.
     *
     * Плюс страховка: несохранённое кладём в localStorage. Если запрос всё
     * равно не ушёл (сеть, 401, сервер в рестарте — типично для деплоя), при
     * следующем открытии карточки правки восстановятся, а не пропадут.
     */
    function flushSaveNow() {
      if (isLocked) return;
      if (blockSaveTimer) { clearTimeout(blockSaveTimer); blockSaveTimer = null; }
      try { syncFromDom(); } catch (_) { /* форма могла быть частично снята */ }
      // ── Порядок важен (01.12.2026) ───────────────────────────────────────
      // Страховка кладётся ДО старта запроса: запрос запоминает её поколение,
      // и ответ не сможет снять более новую запись. Если положить после
      // начала запроса, оба увидят одинаковое поколение и ответ сотрёт
      // страховку свежих правок (проверено трассировкой: set → remove 100 мс).
      stashUnsaved();
      if (!hasUnsavedChanges()) return;
      // Если запись уже в полёте — не дублируем, но страховка уже легла.
      if (blockSaveState === 'saving') return;
      saveBlocksSilently({ urgent: true });
    }

    /** Ключ страховки для текущего пользователя и карточки. */
    function stashKey() {
      const uid = (typeof currentUserId === 'function' ? currentUserId() : 'anon') || 'anon';
      return 'rp_unsaved_' + uid + '_' + tender.id + '_' + (mode === 'calc' ? 'calc' : 'analysis');
    }

    /** Положить несохранённое в localStorage (переживает F5 и деплой). */
    function stashUnsaved() {
      try {
        // Поколение: каждая запись увеличивает счётчик. Запрос запоминает
        // поколение на момент отправки и не смеет снимать более новое.
        let gen = 0;
        try {
          const prev = JSON.parse(localStorage.getItem(stashKey()) || '{}');
          gen = Number(prev.gen) || 0;
        } catch (_) { gen = 0; }
        localStorage.setItem(stashKey(), JSON.stringify({
          at: new Date().toISOString(),
          gen: gen + 1,
          // ── С чем сравнивать при восстановлении (01.12.2026) ────────────
          // Страховка поднимается поверх серверных данных, и раньше единственной
          // защитой было «поколение». Но поколение говорит лишь о том, что
          // локальная запись новее локальной, а не о том, что она новее
          // СЕРВЕРА: привлечённый РП открывал карточку, в памяти браузера
          // оставалась страховка с 1 заездом, а хозяин к этому времени сделал
          // 3 — и восстановление молча возвращало «1 заезд» поверх трёх.
          // Запоминаем версию отчёта, на которой правка сделана: если сервер
          // ушёл дальше, локальная страховка уже историческая.
          base_review_updated_at: (review && review.updated_at) || null,
          decision,
          report_json: reportJson
        }));
      } catch (_) { /* приватный режим/переполнение — не повод ломать сохранение */ }
    }

    /**
     * Страховку НЕ снимаем по ответу сервера (01.12.2026).
     *
     * ── Почему отказались от удаления по ответу ─────────────────────────────
     * Сохранений несколько (автосейв 1.5 с, тик 30 с, уход со страницы), их
     * ответы приходят вперемешку, и ответ ПРЕДЫДУЩЕГО запроса стирал
     * страховку правок, сделанных уже после его отправки. Трассировка в
     * живом прогоне: `set` → `remove` через 100 мс. Ни время, ни счётчик
     * поколений не помогают: неизвестно, какой именно ответ пришёл.
     *
     * Надёжнее держать страховку достоверно: одна запись в localStorage
     * дешевле потерянной работы. Снимается она в `restoreStash`, когда
     * карточка открывается заново и видит, что эти данные уже на сервере.
     */
    function clearStash() {
      /* no-op: см. комментарий выше. Страховка живёт до открытия карточки. */
    }

    /**
     * Восстановить несохранённое после перезагрузки/деплоя.
     * Возвращает true, если что-то подняли.
     */
    function restoreStash() {
      let raw = null;
      try { raw = localStorage.getItem(stashKey()); } catch (_) { return false; }
      if (!raw) return false;
      let d = null;
      try { d = JSON.parse(raw); } catch (_) { return false; }
      if (!d || !d.report_json || typeof d.report_json !== 'object') return false;
      // ── Страховка старше серверной версии — это история (01.12.2026) ────
      // Раньше поднимали всегда («безопаснее восстановить»). На деле это
      // возвращало устаревшую структуру: привлечённый РП видел 1 заезд,
      // хозяин к тому времени сделал 3. Сверяем версию отчёта, на которой
      // страховка записана, с текущей серверной: если сервер ушёл дальше,
      // локальные данные не новее, а старше — поднимать их нельзя.
      const stashBase = Date.parse(d.base_review_updated_at || '') || 0;
      const serverNow = Date.parse((review && review.updated_at) || '') || 0;
      if (stashBase > 0 && serverNow > stashBase + 1000) {
        try { localStorage.removeItem(stashKey()); } catch (_) { /* ignore */ }
        toast('Локальная страховка не применена',
          'Карточку с тех пор обновили (хозяин отчёта или другой участник). '
          + 'Ваши несохранённые правки относились к старой версии — они не '
          + 'подняты, чтобы не затереть свежие заезды, бригаду и объёмы.', 'warn');
        return false;
      }
      // ── Эти данные уже на сервере? (01.12.2026) ──────────────────────────
      // Страховка живёт до открытия карточки (снимать её по ответу сервера
      // нельзя — гонка). Здесь, при открытии, видно фактическое состояние:
      // если сервер отдал ровно то же, что в страховке, значит всё сохранилось
      // и страховка больше не нужна. Если в ней ЕСТЬ чего нет на сервере —
      // поднимаем и предупреждаем.
      try {
        const onServer = JSON.stringify(reportJson || {});
        if (onServer === JSON.stringify(d.report_json)) {
          localStorage.removeItem(stashKey());
          return false;
        }
      } catch (_) { /* не сравнили — восстановим, это безопаснее */ }
      Object.assign(reportJson, d.report_json);
      if (d.decision) decision = d.decision;
      try {
        localStorage.removeItem(stashKey());
      } catch (_) { /* ignore */ }
      toast('Черновик восстановлен',
        'Ваши правки от ' + String(d.at || '').slice(11, 16)
        + ' не успели сохраниться — вернул их в карточку. Сохраните ещё раз.', 'warn');
      return true;
    }

    function scheduleBlockSave() {
      if (isLocked) return;
      if (blockSaveTimer) clearTimeout(blockSaveTimer);
      blockSaveTimer = setTimeout(() => {
        blockSaveTimer = null;
        saveBlocksSilently();
      }, 1500);
    }

    // ── Тест-хук автосохранения (01.12.2026) ──────────────────────────────
    // Функции живут в замыкании `open()`, поэтому снаружи их не достать.
    // Хук ставится ТОЛЬКО когда тест попросил явно: в проде
    // `window.__RP_AUTOSAVE_HOOKS__` не задан и ветка мертва.
    if (window.__RP_AUTOSAVE_HOOKS__) {
      window.__RP_AUTOSAVE_HOOKS__({
        tick: () => autoSaveTick(),
        hasUnsaved: () => hasUnsavedChanges(),
        setFingerprint: (v) => { lastSavedFingerprint = v; },
        setJson: (v) => { reportJson = v; },
        fingerprint: () => payloadFingerprint(),
        flush: () => flushSaveNow(),
        start: () => startAutoSave(),
        intervalActive: () => autoSaveTimer != null
      });
    }

    function saveBlocksSilently(opts) {
      if (isLocked || blockSaveState === 'saving') return;
      const urgent = !!(opts && opts.urgent);
      // Поколение страховки на момент отправки: ответ не должен снимать
      // страховку, положенную ПОЗЖЕ (см. clearStash). Читаем ДО stashUnsaved
      // и запоминаем — если после отправки кто-то положит новее, у него
      // поколение окажется больше, и ответ её не тронет.
      let sentAt = 0;
      try {
        const prev = JSON.parse(localStorage.getItem(stashKey()) || '{}');
        sentAt = Number(prev.gen) || 0;
      } catch (_) { sentAt = 0; }
      // Раз мы отправляем — текущее состояние уходит на сервер; страховку
      // этого состояния снимать можно, а более новые записи — нет.
      blockSaveState = 'saving';
      // ── Единые id заездов на момент записи (01.12.2026) ─────────────────
      // `visit-1`, номер индекса и `v1` — один заезд. Перед отправкой
      // приводим к `v1..vN` и переводим `dv_positions.visit_id` и
      // `analysis_crew.visits[].id`: иначе после удаления заезда позиции и
      // бригада смотрят в прошлое, и часы уезжают в чужую полосу.
      try { normalizeVisitPlan(reportJson); } catch (_) { /* разметка старая — не блокируем */ }
      const rj = Object.assign({}, reportJson);
      // ── Привлечённый РП пишет в СВОЙ черновик (01.12.2026) ───────────────
      // Дефект: автосохранение смотрело только на `isLocked` и всегда звало
      // общий PUT. Привлечённый РП (collab без права финала) правил график
      // заездов, фронт отправлял это в ОБЩИЙ отчёт, сервер разрешал запись
      // (он collab), но `is_final_owner=false` — и человек видел, что его
      // правка «не применилась»: карточка перерисовывалась из чужого отчёта.
      // Теперь путь тот же, что у кнопки «Сохранить черновик»:
      // `editingParticipantDraft` → `/my-draft`, хозяин вливает кнопкой.
      if (editingParticipantDraft) {
        syncFromDom();
        API.saveRpMyDraft(tender.id, {
          phase: mode === 'calc' ? 'calc' : 'analysis',
          draft_json: rj,
          status: 'working',
          expected_updated_at: myDraft?.updated_at
        }, { keepalive: urgent         }).then((d) => {
          blockSaveState = 'idle';
          if (d && d.draft) myDraft = d.draft;
          // ── Версия черновика обязана обновиться (01.12.2026) ───────────
          // Автосохранение шлёт `expected_updated_at` из `myDraft`. Если после
          // успешной записи его не обновить, ВТОРОЙ тик получит 409
          // «Черновик изменён другим сохранением» — и все следующие правки
          // молча терялись. Именно так ломалось автосохранение у
          // привлечённого РП: первый раз сохранил, дальше «Не сохранено».
          if (d && d.draft && d.draft.updated_at) {
            myDraft = Object.assign({}, myDraft || {}, { updated_at: d.draft.updated_at });
          }
          // Отпечаток записываем ТОЛЬКО после успешного ответа: иначе
          // автосохранение решит, что данные в базе, и промолчит при сбое.
          lastSavedFingerprint = payloadFingerprint();
          clearStash();
          const ind = document.getElementById('rpBlockSaveState');
          if (ind) {
            ind.textContent = 'Черновик сохранён';
            ind.className = 'rp-block-save is-ok';
          }
        }).catch(() => {
          blockSaveState = 'idle';
          const ind = document.getElementById('rpBlockSaveState');
          if (ind) {
            ind.textContent = 'Не сохранено';
            ind.className = 'rp-block-save is-bad';
          }
        });
        return;
      }
      // ── Режим записи по состоянию анализа (21.11.2026) ──────────────────
      // Сервер отбивает `mode: 'analysis'` как 409, когда анализ уже закрыт
      // («Анализ уже закрыт. Откройте вкладку «Просчёты»»). Но ведомость
      // объёмов, бригада и сроки — НЕ чек-лист (тот неизменяем по D-203):
      // их РП правит и в просчёте. Карточка же оставалась в режиме анализа,
      // и правки молча не сохранялись — выглядело как «внёс, а ничего нет».
      const phaseMode = (mode === 'calc' || (review && review.analysis_finalized_at))
        ? 'calc' : 'analysis';
      API.saveRpReview(tender.id, {
        mode: phaseMode,
        report_json: rj,
        decision: decision === 'reject' ? 'reject' : (decision === 'submit' ? 'submit' : 'pending'),
        expected_updated_at: review?.updated_at || null,
        __keepalive: urgent
      }).then((d) => {
        // ── Состояние обязано разблокироваться (21.11.2026) ────────────────
        // `blockSaveState` оставался 'saved' навсегда, а `saveBlocksSilently`
        // в начале делает `if (blockSaveState === 'saving') return`. После
        // первой удачной записи состояние становилось 'saved', следующая
        // правка его не сбрасывала — но и 'saving' не наступал, поэтому
        // проверка проходила. Однако `syncFromDom`/другие пути ставили
        // 'saving' и падали в 409 без выхода. Теперь состояние всегда
        // возвращается в 'idle' после завершения запроса.
        blockSaveState = 'idle';
        // Токен версии обязан обновиться: иначе следующее сохранение
        // пришлёт устаревший `updated_at` и получит 409 «Отчёт изменился».
        if (d && d.review) review = d.review;
        else if (d && d.review_updated_at && review) review.updated_at = d.review_updated_at;
        // Отпечаток — только после успешной записи (см. ветку черновика).
        lastSavedFingerprint = payloadFingerprint();
        clearStash();
        const ind = document.getElementById('rpBlockSaveState');
        if (ind) {
          ind.textContent = 'Сохранено';
          ind.className = 'rp-block-save is-ok';
        }
      }).catch((e) => {
        blockSaveState = 'idle';
        const ind = document.getElementById('rpBlockSaveState');
        if (ind) {
          ind.textContent = 'Не сохранено';
          ind.className = 'rp-block-save is-bad';
        }
        handleSaveConflict(e);
      });
    }

    function syncFromDom() {
      if (isLocked) return;
      // Only sync fields that are currently mounted. Footer "Сохранить черновик"
      // is visible on every tab, but report inputs exist only on tab=report.
      // Reading missing nodes as '' used to wipe in-memory draft on save.
      //
      // ВАЖНО (03.12.2026): ищем ТОЛЬКО в overlayRoot. document.getElementById
      // при стеке модалок брал чужой rpSummary — и save_draft писал отчёт
      // водолазов #2233 в СИБУР #2234 / ГПН #2215 (см. _rpActiveTeardown).
      const root = overlayRoot || document;
      root.querySelectorAll('[data-seg]').forEach((seg) => {
        const name = seg.dataset.seg;
        const on = seg.querySelector('button.on');
        if (!on) return;
        reportJson[name] = on.dataset.val;
        // Категорию объекта, выбранную руками, помечаем как «выбрал РП» —
        // иначе после правки в карточке осталось бы «определил Мимир»,
        // и руководство не увидело бы, где модель ошиблась.
        if (name === 'site_category') {
          reportJson.site_category_by_mimir = false;
        }
      });
      // Оценка есть всегда (она нужна до решения), поэтому и сохраняем всегда.
      {
        const summaryEl = qid('rpSummary');
        if (summaryEl) reportJson.summary = summaryEl.value || '';
        const volEl = qid('rpVolumeSummary');
        if (volEl) reportJson.volume_summary = volEl.value || '';
        const risksEl = qid('rpRisks');
        if (risksEl) reportJson.risks = risksEl.value || '';
        const recoEl = qid('rpRecommendation');
        if (recoEl) reportJson.recommendation = recoEl.value || '';
        if (mode === 'calc') {
          const scopeEl = qid('rpScope');
          if (scopeEl) reportJson.scope = scopeEl.value || '';
          const durEl = qid('rpDuration');
          if (durEl) reportJson.duration_days = durEl.value ? Number(durEl.value) : null;
          const resEl = qid('rpResources');
          if (resEl) reportJson.resources = resEl.value || '';
          const qInps = root.querySelectorAll('.rp-q-inp');
          if (qInps.length) {
            const qs = [];
            qInps.forEach((inp) => {
              const v = inp.value.trim();
              if (v) qs.push(v);
            });
            reportJson.questions_for_customer = qs;
          }
          const priceEl = qid('rpPrice');
          if (priceEl) workPrice = priceEl.value || '';
          const costEl = qid('rpCostNoVat');
          if (costEl) {
            reportJson.cost_without_vat = costEl.value ? Number(costEl.value) : null;
          }
        }
        // Анализ не сохраняет price_range_* — деньги только в просчёте.
      }
      if (decision === 'reject') {
        const pointInps = document.querySelectorAll('.rp-point');
        if (pointInps.length) {
          const points = [];
          pointInps.forEach((inp) => {
            const i = Number(inp.dataset.i);
            const reason = document.querySelector('.rp-reason[data-i="' + i + '"]')?.value || '';
            points.push({ point: inp.value, reason });
          });
          reportJson.points = points.length ? points : REJECT_TEMPLATE;
        }
      }
      const chips = document.querySelectorAll('.rp-review-chip');
      if (chips.length) {
        missingFlags = [];
        chips.forEach((c) => {
          if (c.classList.contains('on')) missingFlags.push(c.dataset.flag);
        });
      }
    }

    function collectPayload(finalize, overrideAsAdmin) {
      syncFromDom();
      reportJson.mode = mode;
      const body = {
        decision,
        report_kind: reportKind,
        report_json: reportJson,
        missing_info_flags: missingFlags,
        work_price: workPrice ? Number(workPrice) : null,
        finalize: !!finalize,
        expected_updated_at: review?.updated_at || null
      };
      if (overrideAsAdmin) body.override_as_admin = true;
      return body;
    }

    async function confirmAdminOverrideIfNeeded(finalize) {
      const uid = currentUserId();
      const ownerId = finalOwnerUserId ? Number(finalOwnerUserId) : null;
      if (!ownerId || !uid || ownerId === uid || isRealFinalOwner) return { ok: true, override: false };
      if (!isFinalOwner) return { ok: true, override: false };
      const who = finalOwnerName || ('#' + ownerId);
      const title = finalize ? 'Перезаписать чужой финал?' : 'Сохранить чужой финал?';
      const body = 'Вы не хозяин фазы (<b>' + esc(who) + '</b>). ' +
        (finalize
          ? 'Закрытие запишет финал от его имени.'
          : 'Сохранение перезапишет финальный отчёт хозяина.');
      let ok = true;
      if (window.AsgardConfirm && typeof AsgardConfirm.open === 'function') {
        ok = await AsgardConfirm.open({
          title,
          body,
          okText: finalize ? 'Закрыть чужой финал' : 'Перезаписать',
          cancelText: 'Отмена',
          danger: true
        });
      } else {
        ok = window.confirm(title + '\n\nХозяин: ' + who);
      }
      return { ok: !!ok, override: true };
    }

    /**
     * Конфликт сохранения (21.11.2026).
     *
     * ── Что было не так ─────────────────────────────────────────────────────
     * При 409 форма просто перезагружалась с сервера — введённые РП данные
     * исчезали БЕЗ предупреждения. Человек видел «Конфликт», потом «Форма
     * перезагружена», и его работа оказывалась стёртой: он уверен, что
     * сохранил, а на деле потерял.
     *
     * Теперь: копия его правок остаётся в памяти, и он выбирает — применить
     * свои поверх свежих данных или взять версию коллеги.
     */
    function handleSaveConflict(e) {
      const msg = e && e.message ? String(e.message) : '';
      const isConflict = /изменился|REVIEW_CONFLICT|конфликт/i.test(msg);
      // ── 403: карточку ведёт другой хозяин фазы (21.11.2026) ───────────
      // Раньше здесь был общий тост «Ошибка сохранения» с техническим
      // текстом, и РП не понимал, почему правки не сохраняются. Теперь
      // говорим по-русски, что делать.
      const isForbidden = /403|черновик|хозяин фазы|нет прав|Forbidden/i.test(msg);
      if (isForbidden) {
        toast('Правки не сохранены',
          'Эту карточку ведёт другой РП: анализ закрыт, а просчёт ещё не закреплён. '
          + 'Попросите дежурного РП открыть карточку — она закрепится за ним. '
          + 'Ваши правки остались в форме, их не потеряли.', 'err');
        return;
      }
      if (!isConflict) {
        toast('Ошибка сохранения', msg || 'Не удалось сохранить', 'err');
        return;
      }
      // Сохраняем то, что человек ввёл: это его работа, терять нельзя.
      const myPositions = Array.isArray(reportJson.dv_positions) ? reportJson.dv_positions : [];
      const myCrew = reportJson.analysis_crew || null;
      const myMtr = reportJson.mtr_suggestions || null;
      const myVisits = reportJson.visit_plan || null;
      const snapshot = JSON.parse(JSON.stringify({
        dv_positions: myPositions,
        analysis_crew: myCrew,
        mtr_suggestions: myMtr,
        visit_plan: myVisits,
        summary: reportJson.summary || '',
        volume_summary: reportJson.volume_summary || ''
      }));

      toast('Отчёт изменился', 'Кто-то сохранил раньше вас. Ваши правки сохранены — выберите, что делать.', 'err');

      const apply = (keepMine) => {
        API.loadRpReview(tender.id).then((d) => {
          if (d.review) review = d.review;
          if (d.logs) logs = d.logs;
          if (keepMine) {
            // Возвращаем введённое РП поверх свежих данных, чтобы ничего не
            // пропало. Конфликтующие поля — его, остальное — с сервера.
            reportJson.dv_positions = snapshot.dv_positions;
            if (snapshot.analysis_crew) reportJson.analysis_crew = snapshot.analysis_crew;
            if (snapshot.mtr_suggestions) reportJson.mtr_suggestions = snapshot.mtr_suggestions;
            if (snapshot.visit_plan) reportJson.visit_plan = snapshot.visit_plan;
            if (snapshot.summary) reportJson.summary = snapshot.summary;
            if (snapshot.volume_summary) reportJson.volume_summary = snapshot.volume_summary;
            toast('Ваши правки на месте', 'Проверьте и нажмите «Сохранить» ещё раз', 'ok');
          } else {
            toast('Взята версия с сервера', 'Ваши правки отброшены', 'ok');
          }
          rerender();
        }).catch(() => {});
      };

      if (window.AsgardConfirm && typeof window.AsgardConfirm.open === 'function') {
        window.AsgardConfirm.open({
          title: 'Отчёт изменился',
          body: '<b>Кто-то сохранил отчёт раньше вас.</b><br><br>'
            + 'Ваши объёмы, бригада и МТР не потеряны — они остались в памяти. '
            + 'Оставить их поверх свежих данных?',
          okText: 'Оставить мои',
          cancelText: 'Взять с сервера',
          danger: false
        }).then((keepMine) => apply(!!keepMine)).catch(() => apply(true));
        return;
      }
      // Без диалога — не теряем работу: оставляем правки РП.
      apply(true);
    }

    function mountTenderDocs() {
      const el = document.getElementById('rpTenderDocs') || document.getElementById('rpDirToDocs');
      if (!el || !tender?.id || !API.loadTenderDocs) return;
      API.loadTenderDocs(tender.id).then((docs) => {
        if (!docs.length) {
          if (el.id === 'rpTenderDocs') {
            el.innerHTML = '<div class="muted" style="font-size:12px;margin:8px 0">Документы ТО: пока нет</div>';
            // Пустой комплект — самый частый повод догрузить файл.
            mountDocUpload(el);
          } else {
            el.innerHTML = '';
          }
          return;
        }
        const head = el.id === 'rpDirToDocs'
          ? '<div style="font-weight:600;margin-bottom:6px">Документы ТО (ТЗ и прочее)</div>'
          : '<div class="muted" style="font-size:12px;margin:8px 0 4px">Документы ТО (ТЗ и прочее)</div>';
        el.innerHTML = head + docs.map((d) => {
          const href = API.docDownloadHref ? API.docDownloadHref(d) : (d.download_url || '');
          const label = esc(d.original_name || d.filename || 'файл');
          // ── Предпросмотр вместо скачивания (жалоба РП 16.11.2026) ────────
          // Была ссылка `<a target="_blank">`: браузер не умеет показать
          // .rar/.docx и молча скачивает. На Апатите это два архива по 100+ МБ
          // — чтобы понять, что внутри, приходилось качать целиком.
          //
          // Теперь открывается модалка предпросмотра: архив — листингом с
          // входом в папки и скачиванием ОДНОГО файла на выбор, Excel —
          // таблицей, Word/PDF — текстом/просмотрщиком, TIF — картинкой.
          const canPreview = Number(d.id) > 0 && window.AsgardPreview;
          if (canPreview) {
            return '<div style="margin:4px 0;font-size:13px">📄 '
              + '<a href="#" data-rp-doc-preview="' + Number(d.id) + '"'
              + ' data-rp-doc-name="' + label + '"'
              + ' title="Открыть без скачивания">' + label + '</a></div>';
          }
          // Фолбэк: предпросмотра нет в бандле — прежнее поведение.
          return '<div style="margin:4px 0;font-size:13px">📄 ' +
            (href ? '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>' : label) +
            '</div>';
        }).join('');

        el.querySelectorAll('[data-rp-doc-preview]').forEach((a) => {
          a.addEventListener('click', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            const id = Number(a.getAttribute('data-rp-doc-preview'));
            if (!Number.isFinite(id) || id <= 0) return;
            window.AsgardPreview.open({
              id,
              original_name: a.getAttribute('data-rp-doc-name') || 'Файл'
            });
          });
        });

        // ── Догрузка документа прямо из карточки (21.11.2026) ────────────
        // Раньше документы можно было загрузить только в форме тендера, а в
        // карточке анализа их лишь читали. Расчётчик видел, что нужного
        // файла нет (ведомость дефектов, чертёж), и шёл искать форму —
        // а ТО в карточке вообще не мог догрузить. Теперь кнопка здесь.
        mountDocUpload(el);
      }).catch(() => { el.innerHTML = ''; });
    }

    /**
     * Кнопка «Догрузить документы» под списком.
     *
     * Права: `/api/files/upload` требует только аутентификации, поэтому
     * кнопка работает и у РП, и у ТО. Ошибку не глотаем — показываем текст.
     */
    function mountDocUpload(el) {
      if (!el || !tender?.id) return;
      if (el.querySelector('[data-rp-doc-upload]')) return;
      // ── Запрос документации заказчику (21.11.2026) ──────────────────────
      // «Догрузить документы» — это когда файл есть у нас. Если его нет и
      // быть не может (заказчик не прислал) — нужен запрос письмом, иначе
      // РП идёт писать его из почтового клиента вне CRM.
      const reqWrap = document.createElement('div');
      reqWrap.className = 'rp-doc-request';
      reqWrap.innerHTML = '<button type="button" class="rp-doc-request__btn" data-rp-doc-request="1">'
        + '<span aria-hidden="true">✉</span> Запросить документацию у заказчика</button>'
        + '<span class="rp-doc-request__hint">Нет ведомости, чертежа или протокола — письмо уйдёт '
        + 'из карточки, адреса подставятся из документов.</span>';
      el.appendChild(reqWrap);
      const reqBtn = reqWrap.querySelector('[data-rp-doc-request]');
      if (reqBtn) {
        reqBtn.addEventListener('click', () => {
          if (window.AsgardRpDocRequest && typeof window.AsgardRpDocRequest.open === 'function') {
            window.AsgardRpDocRequest.open(tender.id, {
              onSent: () => { try { mountTenderDocs(); } catch (_) {} }
            });
          } else {
            toast('Запрос документации', 'Модуль не загружен — обновите страницу', 'err');
          }
        });
      }

      const wrap = document.createElement('div');
      wrap.className = 'rp-doc-upload';
      wrap.innerHTML = '<label class="rp-doc-upload__btn" data-rp-doc-upload="1">'
        + '<span aria-hidden="true">↑</span> Догрузить документы'
        + '<input type="file" multiple hidden accept=".pdf,.doc,.docx,.xls,.xlsx,.jpg,.jpeg,.png,.zip,.rar,.7z,.tar,.gz"/>'
        + '</label>'
        + '<span class="rp-doc-upload__hint">Нет ведомости объёмов, чертежа или протокола — загрузите здесь. '
        + 'Лимит 200 МБ на файл.</span>'
        + '<span class="rp-doc-upload__state" data-rp-doc-state="1"></span>';
      el.appendChild(wrap);

      const input = wrap.querySelector('input[type="file"]');
      const state = wrap.querySelector('[data-rp-doc-state]');
      input.addEventListener('change', async () => {
        const files = Array.from(input.files || []);
        if (!files.length) return;
        state.textContent = 'Загрузка: 0 из ' + files.length;
        state.className = 'rp-doc-upload__state';
        let done = 0;
        for (const f of files) {
          try {
            const fd = new FormData();
            fd.append('file', f);
            fd.append('tender_id', String(tender.id));
            fd.append('type', 'Документ');
            const token = (typeof getToken === 'function' ? getToken() : null)
              || localStorage.getItem('asgard_token') || '';
            const resp = await fetch('/api/files/upload', {
              method: 'POST',
              headers: token ? { Authorization: 'Bearer ' + token } : {},
              body: fd
            });
            if (!resp.ok) {
              const j = await resp.json().catch(() => ({}));
              throw new Error(j.error || ('HTTP ' + resp.status));
            }
            done += 1;
          } catch (e) {
            state.textContent = 'Ошибка на «' + f.name + '»: ' + (e.message || 'не загрузилось');
            state.className = 'rp-doc-upload__state is-bad';
          }
        }
        if (done === files.length) {
          state.textContent = 'Загружено: ' + done + '. Список ниже обновится.';
          state.className = 'rp-doc-upload__state is-ok';
          // Перечитываем список, чтобы новый файл появился сразу.
          setTimeout(() => { try { mountTenderDocs(); } catch (_) {} }, 700);
        }
        input.value = '';
      });
    }

    /**
     * Живое редактирование ДВ прямо в карточке.
     *
     * Работает без перерисовки всей модалки: меняем reportJson и обновляем
     * счётчик. Перерисовка сбивала бы фокус и теряла недопечатанный символ.
     */
    /**
     * Бригада, МТР и сроки прямо в карточке (20.11.2026).
     *
     * ── Зачем ───────────────────────────────────────────────────────────────
     * Ручной разбор без ИИ не имел способа завести бригаду и МТР: их можно
     * было ввести только в модалке Мимира или в просчёте. Теперь форма живёт
     * в карточке, а данные уходят в `report_json` — оттуда их читает просчёт.
     *
     * Разметка — `AsgardTechPlanUI.editorHtml`, та же, что в просчёте:
     * не дублируем, значит и не разъедемся.
     */
    function bindTechEditing() {
      const ui = window.AsgardTechPlanUI;
      const host = document.getElementById('rpReviewTechHost');
      if (!ui || !host || isLocked) return;

      // `plan` живёт в замыкании и обновляется из формы. После перерисовки
      // (`repaintTechCard`) биндинг ставится заново — поэтому читаем план
      // из АКТУАЛЬНОГО отчёта, а не из старой копии: иначе правка после
      // добавления роли не долетала до report_json (найдено живым прогоном).
      let plan = ui.readPlan(reportJson || {}, {});

      /** Собирает форму в plan и раскладывает по полям отчёта. */
      const sync = () => {
        // ── База для collect должна содержать строки формы ────────────────
        // `ui.collect` обновляет ТОЛЬКО существующие индексы (`base.crew[idx]`).
        // Если в плане строк меньше, чем в DOM (роль только что добавили),
        // новая строка молча пропускалась — `crew: []` (нашёл живой прогон).
        // Поэтому заранее выравниваем длину базы по DOM.
        const domCrew = host.querySelectorAll('[data-crew-row]').length;
        const domMtr = host.querySelectorAll('[data-mtr-row]').length;
        const base = plan || { schedule: {}, crew: [], mtr: [] };
        base.schedule = base.schedule || {};
        base.crew = Array.isArray(base.crew) ? base.crew.slice() : [];
        base.mtr = Array.isArray(base.mtr) ? base.mtr.slice() : [];
        while (base.crew.length < domCrew) {
          base.crew.push({ role_code: '', role: '', count: 1, shifts_per_day: null, note: '' });
        }
        while (base.mtr.length < domMtr) {
          base.mtr.push({ name: '', inventory_number: '', qty: 1, unit: 'шт', source: 'purchase', purpose: '' });
        }
        plan = ui.collect(host, base);
        const sch = plan.schedule || {};
        const crew = Array.isArray(plan.crew) ? plan.crew : [];
        const mtr = Array.isArray(plan.mtr) ? plan.mtr : [];

        // ── Бригада → analysis_crew ────────────────────────────────────
        // Просчёт читает именно это поле (см. startSkeleton в rp_calc_modal).
        if (crew.length) {
          // ── Состав ПО ЗАЕЗДАМ сохраняем (01.12.2026) ──────────────────
          // Форма бригады задаёт общий состав; `visits[]` — правка по
          // каждому заезду, отдельный список. Раньше эта пересборка
          // затирала `analysis_crew` целиком, и «бригада на заезд»
          // исчезала при первом же сохранении формы.
          const prevVisits = (reportJson.analysis_crew
            && Array.isArray(reportJson.analysis_crew.visits))
            ? reportJson.analysis_crew.visits : [];
          reportJson.analysis_crew = {
            source: 'rp',
            locked_by_rp: true,
            roles: crew.filter((c) => c.role_code && Number(c.count) > 0).map((c) => ({
              role_code: c.role_code,
              role: c.role || '',
              count: Number(c.count) || 1,
              shifts_per_day: Number(c.shifts_per_day) > 0 ? Number(c.shifts_per_day) : null,
              note: c.note || null
            })),
            // Состав по заездам переживает правку общего состава.
            visits: prevVisits,
            shifts_per_day: Number(sch.shift_mode) > 0 ? Number(sch.shift_mode) : 1,
            shift_hours: Number(sch.shift_hours) > 0 ? Number(sch.shift_hours) : 12,
            work_days: Number(sch.work_days) > 0 ? Number(sch.work_days) : null,
            // Срок введён человеком в поле «Рабочих дней» — автоподбор его
            // не перебивает. Без флага машина не отличала свою же цифру от
            // решения РП (верификатор, 21.11.2026).
            days_by_rp: Number(sch.work_days) > 0
          };
          // Пустой состав не должен перетирать ранее собранный.
          if (!reportJson.analysis_crew.roles.length) delete reportJson.analysis_crew;
        }

        // ── Заезды → visit_plan.trip_count (01.12.2026) ────────────────
        // Здесь число только зеркалим. Раскладку числа на строки графика
        // делает отдельный `change`-обработчик поля «Заездов» — иначе при
        // наборе «2», затем «25» создавались бы промежуточные заезды на
        // каждое нажатие (input-событие).
        const trips = Number(sch.trip_count);
        if (trips > 0) {
          // ── Форма не имеет права уменьшать заявленное число (02.12.2026) ──
          // Здесь стояло `trip_count: trips` напрямую. Форма собирается из
          // плана, но если `visit_plan` не попал в `plan.schedule` (пустой
          // план, старый черновик, гонка отрисовки), `editorHtml` подставляет
          // дефолт 1 — и любая правка «Рабочих дней» записывала 1 поверх 5.
          // Уменьшение делается только явным путём: обработчик поля «Заездов»
          // и удаление строки, оба с проверкой потери позиций.
          const declaredNow = Math.round(Number(
            (reportJson.visit_plan && reportJson.visit_plan.trip_count) || 0
          ));
          const tripsSafe = Math.max(trips, declaredNow);
          reportJson.visit_plan = Object.assign({}, reportJson.visit_plan || {}, {
            trip_count: tripsSafe,
            mode: tripsSafe > 1 ? 'visits' : 'continuous'
          });
          reportJson.trip_count = tripsSafe;
        }

        // ── МТР → mtr_suggestions ──────────────────────────────────────
        if (mtr.length) {
          // ── Пустые заготовки тоже сохраняем (21.11.2026) ──────────────
          // Раньше здесь был `filter(name.trim())`: «+ позиция» добавляла
          // строку, `sync` её выбрасывал как безымянную, и после перерисовки
          // перечень выглядел пустым. РП жал кнопку и ничего не появлялось.
          reportJson.mtr_suggestions = mtr.map((m) => ({
            name: String(m.name).trim(),
            qty: m.qty === '' || m.qty == null ? null : Number(m.qty),
            unit: m.unit || 'шт',
            price: m.price === '' || m.price == null ? null : Number(m.price),
            source: m.source || 'purchase',
            sharePct: m.sharePct != null ? m.sharePct : 1,
            purpose: m.note || null,
            inventory_number: m.inventory_number || null,
            added_by_rp: true
          }));
          reportJson.mtr = reportJson.mtr_suggestions;
        }

        // Полная сводка техплана — чтобы ТКП и просчёт видели то же самое.
        reportJson.tech_json = Object.assign({}, reportJson.tech_json || {}, {
          crew: reportJson.analysis_crew ? reportJson.analysis_crew.roles : [],
          mtr: reportJson.mtr_suggestions || [],
          schedule: sch || {},
          updated_at: new Date().toISOString()
        });
        // Срок из формы — главный. Он должен попасть и в `analysis_crew`,
        // иначе `planForCard` вернёт старое подобранное значение.
        if (Number(sch.work_days) > 0 && reportJson.analysis_crew) {
          reportJson.analysis_crew.work_days = Number(sch.work_days);
          reportJson.analysis_crew.days_by_rp = true;
        }
        // ── Итог бригады пересчитывается сразу (21.11.2026) ───────────────
        // Верификатор: при правке «Рабочих дней / Смен / Часов в смене» итог
        // и часы строк не менялись (47 при 10 днях и 3 сменах; правильное —
        // 463). Причина: формула жила только в разметке, а разметка после
        // правки не перерисовывалась, чтобы не сбрасывать фокус.
        // Считаем точечно и обновляем ЧИСЛА, не пересобирая DOM.
        refreshCrewTotals();
        // ── График строится по этим же срокам (21.11.2026) ─────────────────
        // Ввод «Даты начала»/«Рабочих дней» раньше не обновлял блок заездов:
        // период в графике не появлялся, хотя данные уже были. Перерисовываем
        // блок, но НЕ форму бригады — иначе сбрасывался фокус в поле.
        refreshVisitSchedule();
        scheduleBlockSave();
      };

      /**
       * Пересчитать часы строк бригады и итог по текущему плану.
       *
       * Только числа в существующих ячейках — никакой перерисовки: иначе
       * сбрасываются фокус и выбранная роль в селекте.
       */
      function refreshCrewTotals() {
        const host = document.getElementById('rpReviewTechHost');
        const ui = window.AsgardTechPlanUI;
        if (!host || !ui) return;
        const plan = planForCard();
        const totalEl = host.querySelector('[data-tech-manhours]');
        // Итог считаем ТОЙ ЖЕ функцией, что разметка: `readPlan` его не
        // заполняет, поэтому `man_hours_total` был null и в ячейку шло «—»
        // при посчитанных строках (нашлось живым прогоном 21.11.2026).
        let total = plan.man_hours_total != null ? Number(plan.man_hours_total) : null;
        if (!(total > 0) && typeof ui.manHours === 'function') {
          total = ui.manHours(plan, plan.schedule);
        }
        if (totalEl) {
          totalEl.textContent = (total != null && total > 0)
            ? String(Math.round(total))
            : '—';
        }
        // Часы по строкам: та же формула, что в разметке (производительные
        // часы смены, смены роли, рабочие дни) и то же округление.
        const sch = plan.schedule || {};
        const shiftsObj = Number(sch.shift_mode) > 0 ? Number(sch.shift_mode) : 1;
        const shiftH = Number(sch.shift_hours) > 0 ? Number(sch.shift_hours) : 12;
        const hNet = Number(sch.h_net) > 0 ? Number(sch.h_net) : (shiftH - 165 / 60 > 0 ? shiftH - 165 / 60 : shiftH);
        const days = Number(sch.work_days) > 0 ? Number(sch.work_days) : 0;
        (plan.crew || []).forEach((c, i) => {
          const row = host.querySelector('[data-crew-row="' + i + '"]');
          if (!row) return;
          const cells = row.querySelectorAll('td');
          const cell = cells[3]; // «Часов»
          if (!cell) return;
          const rs = Number(c.shifts_per_day) > 0 ? Number(c.shifts_per_day) : shiftsObj;
          const hours = days > 0
            ? Math.round((Number(c.count) || 0) * days * rs * hNet)
            : 0;
          cell.textContent = hours > 0 ? String(hours) : '—';
        });
        // ── Вердикт по срокам тоже живой (21.11.2026) ─────────────────────
        // Раньше он рисовался один раз при сборке формы: РП менял «Рабочих
        // дней», а «Не успеваем / хватит N чел.» оставалось от прошлого
        // срока. Пересобираем только этот блок — форма не трогается.
        refreshFitVerdict(plan);
      }

      /** Перерисовать только вердикт по срокам, не трогая остальную форму. */
      function refreshFitVerdict(plan) {
        const ui = window.AsgardTechPlanUI;
        const host = document.getElementById('rpReviewTechHost');
        if (!ui || !host || !ui._test || typeof ui._test.fitVerdictHtml !== 'function') return;
        const old = host.querySelector('.rp-tech-fit');
        const positionsMh = (Array.isArray(reportJson.dv_positions) ? reportJson.dv_positions : [])
          .reduce((s, x) => s + (Number(x && x.mh) > 0 ? Number(x.mh) : 0), 0);
        const html = ui._test.fitVerdictHtml(
          plan || planForCard(), positionsMh,
          Array.isArray(reportJson.dv_positions) ? reportJson.dv_positions : []);
        if (!html) { if (old) old.remove(); return; }
        const wrap = host.ownerDocument.createElement('div');
        wrap.innerHTML = html;
        const fresh = wrap.firstElementChild;
        if (!fresh) return;
        if (old) old.replaceWith(fresh);
        else {
          // Блока ещё нет — вставляем после блока сроков.
          const total = host.querySelector('.rp-tech-total');
          if (total && total.parentElement) total.parentElement.appendChild(fresh);
        }
      }

      // ── Не перерисовываем форму на каждое изменение (21.11.2026) ────────
      // `repaintTechCard()` после каждого `change` пересобирал DOM из плана,
      // и выбор в селекте роли СБРАСЫВАЛСЯ: человек выбирал «Слесарь», форма
      // перерисовывалась, и роль снова становилась «не выбрана» — данные не
      // сохранялись. Перерисовка нужна только при добавлении/удалении строк,
      // где меняется их количество.
      host.querySelectorAll('[data-tech]').forEach((el) => {
        el.addEventListener('input', sync);
        el.addEventListener('change', sync);
        // ── «Заездов» раскладывается на строки графика (01.12.2026) ────
        // Только на `change` (не `input`): при наборе «25» промежуточные
        // «2» не должны создавать заезды. Число стало источником истины:
        // сколько заездов — столько полос с датами и бригадой.
        if (el.getAttribute('data-tech') === 'schedule.trip_count') {
          el.addEventListener('change', () => {
            const n = Math.max(1, Math.round(Number(el.value) || 1));
            const cur = Array.isArray(reportJson.visit_plan && reportJson.visit_plan.visits)
              ? reportJson.visit_plan.visits.length : 0;
            if (n === cur) return;
            // ── Уменьшение с работой внутри — отказ с причиной (01.12.2026) ──
            // Раньше функция молча снимала `visit_id` у позиций срезанных
            // заездов: ФОТ падал 1 224 000 → 621 000, логистика в 8–9 раз,
            // и ни одного слова РП. Теперь не уменьшаем и объясняем.
            // ── Поле «Заездов» — единственный ЯВНЫЙ путь уменьшения ──────
            // Человек сам вписал число — это его решение про деньги, и оно
            // выполняется. Защита только от потери работы: если в срезаемых
            // заездах есть позиции, отказываем и объясняем.
            const tripsBefore = Math.round(Number(
              (reportJson.visit_plan && reportJson.visit_plan.trip_count) || 0
            ));
            const res = syncVisitsToTripCount(reportJson, n, { allowShrink: true });
            if (!res.ok) {
              el.value = String(cur);
              toast('Заезды',
                'Нельзя уменьшить до ' + n + ': в ' + res.removedVisits
                + ' заезд(ах) ' + res.positions + ' позиц. ведомости. '
                + 'Сначала перенесите их в оставшиеся заезды — иначе их часы '
                + 'выпадут из сметы.', 'err');
              return;
            }
            // Явное уменьшение применяем к заявленному числу: РП так решил.
            if (n < tripsBefore && reportJson.visit_plan) {
              reportJson.visit_plan.trip_count = n;
              reportJson.trip_count = n;
            }
            scheduleBlockSave();
            // Перерисовываем оба блока: форма (число) и график (строки).
            repaintTechCard();
          });
        }
      });
      host.querySelectorAll('[data-crew]').forEach((el) => {
        el.addEventListener('input', sync);
        el.addEventListener('change', sync);
      });
      host.querySelectorAll('[data-mtr]').forEach((el) => {
        el.addEventListener('input', sync);
        el.addEventListener('change', sync);
      });
      host.querySelectorAll('[data-tech-add]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const kind = btn.getAttribute('data-tech-add');
          // ── Порядок важен: собрать DOM → добавить строку → нарисовать ────
          // Раньше здесь вызывался `sync()` ПОСЛЕ `addRow`, и он собирал
          // перечень из DOM, где новой строки ещё не было (перерисовка не
          // успела) — строка пропадала. Теперь: один sync до добавления,
          // затем addRow, затем рисуем переданный план БЕЗ повторного sync.
          // `sync()` внутри `repaintTechCard` не вызывается, поэтому план
          // доходит до разметки целиком.
          sync();
          const next = ui.addRow(plan, kind);
          plan = next;
          repaintTechCard(next);
          // Отчёт обновляем отдельно, уже из нового DOM.
          scheduleBlockSave();
        });
      });
      host.querySelectorAll('[data-crew-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
          sync();
          plan = ui.removeRow(plan, 'crew', Number(btn.getAttribute('data-crew-del')));
          sync();
          repaintTechCard(plan);
        });
      });
      host.querySelectorAll('[data-mtr-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
          sync();
          plan = ui.removeRow(plan, 'mtr', Number(btn.getAttribute('data-mtr-del')));
          sync();
          repaintTechCard(plan);
        });
      });
    }

    /** Перерисовать только блок техплана в карточке, не теряя остальное. */
    function repaintTechCard(planOverride) {
      const ui = window.AsgardTechPlanUI;
      const host = document.getElementById('rpReviewTechHost');
      if (!ui || !host) return;
      // План собираем через `planForCard`: он учитывает правки РП из
      // `analysis_crew`/`visit_plan`. Прямой `readPlan` их не видел, и
      // подобранная бригада в форме не появлялась (21.11.2026).
      const plan = planOverride || planForCard();
      // Часы по нормам из ведомости: без них итог «Человеко-часов» пустой,
      // пока РП не завёл бригаду (жалоба РП 21.11.2026).
      const positionsMh = (Array.isArray(reportJson.dv_positions) ? reportJson.dv_positions : [])
        .reduce((s, x) => s + (Number(x && x.mh) > 0 ? Number(x.mh) : 0), 0);
      // ── Срок работ считается от объёма, а не от календарного окна ──────
      // Передаём трудоёмкость в план ДО рендера: без неё «бригада за срок»
      // и часы в строках считались по окну документа (26 дней апреля) и
      // давали 1573 чел·ч при объёме 311 (21.11.2026).
      if (positionsMh > 0 && !(Number(plan.positions_mh) > 0)) {
        plan.positions_mh = positionsMh;
        plan.man_hours_total = ui.manHours(plan, plan.schedule);
      }
      host.innerHTML = ui.editorHtml(plan, {
        readOnly: false,
        positionsMh,
        positions: Array.isArray(reportJson.dv_positions) ? reportJson.dv_positions : []
      });
      bindTechEditing();
      // ── График заездов зависит от этих же сроков (21.11.2026) ──────────
      // Период работ выводится из «Даты начала» и «Рабочих дней», но блок
      // графика перерисовывался только при полной перерисовке модалки.
      // РП вводил сроки и не видел ни периода, ни полос — «а где ганта?».
      refreshVisitSchedule();
    }

    /** Точечная перерисовка блока заездов — без перерисовки всей карточки. */
    function refreshVisitSchedule() {
      const old = document.querySelector('[data-rp-visit-root]');
      if (!old) return;
      const wrap = old.ownerDocument.createElement('div');
      wrap.innerHTML = renderVisitSchedule(reportJson, isLocked);
      const fresh = wrap.firstElementChild;
      if (!fresh) return;
      old.replaceWith(fresh);
      bindVisitSchedule();
    }

    /**
     * Запрашивает норму для строки и подставляет часы.
     *
     * Вынесено из обработчика `change` (23.11.2026): тот же путь нужен
     * полям, которых требует норма (Ду, стыки, циклы, объём контура).
     * Раньше пересчёт висел только на смене категории/метода/объёма, и
     * после ввода Ду часы не обновлялись до следующей перерисовки.
     *
     * Молчать запрещено: если данных не хватает, в подсказке строки
     * написано, ЧЕГО именно (найдено на живом прогоне — человек видел
     * «—» и не понимал причины).
     */
    /**
     * Автоподстановка часов из нормы отключена (10.12.2026): РП вписывает
     * сухую трудоёмкость сам. Функция оставлена no-op, чтобы старые вызовы
     * из bind не падали.
     */
    function requestNormForRow(_idx, _cardEl) {
      return;
    }

    function bindDvEditing() {
      const root = document.querySelector('[data-rp-dv-root]');
      if (!root) return;

      const positions = () => (Array.isArray(reportJson.dv_positions) ? reportJson.dv_positions : []);

      // Удаление строки.
      root.querySelectorAll('[data-rp-dv-act="del"]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.getAttribute('data-rp-dv-idx'));
          const list = positions();
          if (!Number.isFinite(idx) || idx < 0 || idx >= list.length) return;
          list.splice(idx, 1);
          reportJson.dv_positions = list;
          scheduleBlockSave();
          rerenderDvSection();
        });
      });

      // Добавление строки.
      const addBtn = root.querySelector('[data-rp-dv-act="add"]');
      if (addBtn) {
        addBtn.addEventListener('click', () => {
          const list = positions();
          list.push({
            name: '',
            volume: null,
            // Единица ПУСТАЯ: раньше подставлялось «м3», и РП не замечал,
            // что у площади остались кубометры. Пустое поле + плейсхолдер
            // «м² / шт / т» — честная подсказка вместо догадки (21.11.2026).
            unit: '',
            method_name: '',
            fouling: '',
            is_warranty: null,
          // Пометка: позиция введена человеком, а не моделью. Справочник
          // подберёт норму при просчёте, но приоритет — за РП.
          volume_source: 'manual'
        });
        reportJson.dv_positions = list;
        scheduleBlockSave();
        rerenderDvSection();
        });
      }

      // ── Свёрнутые периоды: клик по заголовку ──────────────────────────────
      // Состояние уходит на сервер по одному периоду (merge), чтобы два
      // открытых окна не затирали настройки друг друга.
      root.querySelectorAll('[data-rp-period]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const key = btn.getAttribute('data-rp-period');
          if (!key) return;
          const isCollapsed = collapsedPeriods.has(key);
          saveCollapsed(key, !isCollapsed);
          const group = btn.closest('[data-rp-period-group]');
          if (group) group.classList.toggle('is-collapsed', !isCollapsed);
          btn.classList.toggle('is-collapsed', !isCollapsed);
          const chev = btn.querySelector('.rp-dv-period__chev');
          if (chev) chev.textContent = isCollapsed ? '▾' : '▸';
        });
      });

      // «Показать ещё»: увеличиваем окно и перерисовываем блок ДВ целиком —
      // группы периодов строятся заново по расширенному срезу, поэтому
      // вставка строк фрагментом сломала бы разметку групп.
      root.querySelectorAll('[data-rp-dv-more]').forEach((btn) => {
        btn.addEventListener('click', () => {
          dvShown += DV_PAGE;
          rerenderDvSection();
        });
      });

      // Развернуть/свернуть все периоды разом.
      root.querySelectorAll('[data-rp-periods-all]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const mode = btn.getAttribute('data-rp-periods-all');
          const collapse = mode === 'collapse';
          const groups = root.querySelectorAll('[data-rp-period-group]');
          const patch = {};
          groups.forEach((g) => {
            const key = g.getAttribute('data-rp-period-group');
            if (!key) return;
            g.classList.toggle('is-collapsed', collapse);
            const head = g.querySelector('[data-rp-period]');
            if (head) {
              head.classList.toggle('is-collapsed', collapse);
              const chev = head.querySelector('.rp-dv-period__chev');
              if (chev) chev.textContent = collapse ? '▸' : '▾';
            }
            if (collapse) collapsedPeriods.add(key); else collapsedPeriods.delete(key);
            patch[key] = collapse;
          });
          if (Object.keys(patch).length) {
            try {
              fetch('/api/ui-prefs/' + PREFS_KEY + '/merge', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Authorization': 'Bearer ' + ((localStorage.getItem('asgard_token') || localStorage.getItem('token')) || '')
                },
                body: JSON.stringify({ value: patch })
              }).catch(() => {});
            } catch (_) {}
          }
        });
      });

      // Правка полей — пишем сразу в reportJson.
      root.querySelectorAll('[data-rp-dv-field]').forEach((inp) => {
        const field = inp.getAttribute('data-rp-dv-field');
        const card = inp.closest('[data-rp-dv-idx]');
        const idx = card ? Number(card.getAttribute('data-rp-dv-idx')) : NaN;
        const handler = () => {
          const list = positions();
          if (!Number.isFinite(idx) || idx < 0 || idx >= list.length) return;
          let v = inp.value;
          if (field === 'volume') v = v === '' ? null : Number(v);
          // ── Период двумя датами (21.11.2026) ──────────────────────────
          // Из дат строится Гант. Текстовый `period` не стираем: он остаётся
          // пояснением из документа, но график смотрит только на даты.
          if (field === 'period_start' || field === 'period_end') {
            list[idx][field] = String(v || '').slice(0, 10) || null;
            reportJson.dv_positions = list;
            // Пересобираем график заездов: полосы считаются по датам.
            try { refreshVisitSchedule(); } catch (e) { /* нет блока — не беда */ }
            repaintTechCard();
            scheduleBlockSave();
            return;
          }
          // ── Привязка позиции к заезду (21.11.2026) ────────────────────
          // От неё зависит, какой состав считать на заезд и какой у него
          // срок. Пустое значение — позиция вне заездов (по умолчанию 1-й).
          if (field === 'visit_id') {
            list[idx].visit_id = v === '' ? null : v;
            reportJson.dv_positions = list;
            scheduleBlockSave();
            // Перерисовываем блок бригады: там разрез «Нагрузка по заездам»,
            // и он зависит от привязки. Без перерисовки разрез не появлялся,
            // хотя данные уже сохранены (21.11.2026).
            repaintTechCard();
            return;
          }
          if (field === 'mh') {
            const n = Number(String(v).replace(',', '.'));
            v = v === '' || !Number.isFinite(n) || n <= 0 ? null : Math.round(n * 100) / 100;
            // Ручная сухая трудоёмкость — норма больше не пересчитывает.
            list[idx].labor_mode = 'hours';
            list[idx].is_labor_input = v != null;
            list[idx].mh = v;
            const hintEl = card && card.querySelector('[data-rp-dv-norm-hint]');
            if (hintEl) hintEl.textContent = normSourceText(list[idx]);
            reportJson.dv_positions = list;
            scheduleBlockSave();
            try { refreshDvTotals(); } catch (_) { /* подвал не критичен */ }
            if (v != null && v > 0) {
              try { suggestCrewFromPositions(); } catch (_) {}
              try { repaintTechCard(); } catch (_) {}
            }
            return;
          }
          // ── Гарант / не гарант — boolean или null (10.12.2026) ───────────
          // Select отдаёт строки «true»/«false»/«». На цену не влияет.
          if (field === 'is_warranty') {
            list[idx].is_warranty = v === 'true' ? true : (v === 'false' ? false : null);
            reportJson.dv_positions = list;
            scheduleBlockSave();
            return;
          }
          // ── Пустое имя не пишем (восстановлено 25.11.2026) ───────────────
          // Guard был в прошлой версии и потерялся при переводе названия на
          // `textarea`. Без него очистка поля записывала `name: null`, и
          // `mimir-tender-stages.js` печатал заказчику «Уточнить объём по
          // позиции «null»». Нашёл верификатор.
          if (field === 'name' && !String(v).trim()) return;
          list[idx][field] = v === '' ? null : v;
          // ── Категория/метод заданы руками — позиция больше не «без метода»
          // (19.11.2026, F-1). Иначе РП заполнял всё, а этап продолжал
          // блокироваться: needs_classification ставился моделью и не снимался.
          if (field === 'category_code' || field === 'method_code') {
            list[idx][field] = v || null;
            // ── Выбранная норма принадлежала прошлому методу (25.11.2026) ──
            // `chosen_rate_code` уходил в `rate_code` при каждом пересчёте,
            // и после смены способа сервер считал СТАРУЮ норму нового
            // метода: строка показывала часы чужой работы (верификатор:
            // 457 чел·ч подменялись на 24). Сбрасываем выбор и причину.
            delete list[idx].chosen_rate_code;
            delete list[idx].norm_need;
            delete list[idx].norm_alternatives;
            if (list[idx].category_code && list[idx].method_code) {
              delete list[idx].needs_classification;
              list[idx].classify_source = 'rp';
            }
          }
          // Ручная правка снимает автоматические метки: модель больше не
          // отвечает за эту строку.
          if (field === 'volume' || field === 'unit') {
            list[idx].volume_source = 'manual';
          }
          reportJson.dv_positions = list;
          scheduleBlockSave();
          // ── Итог внизу пересчитывается сразу (23.11.2026) ─────────────
          // Раньше подвал жил своей жизнью: ручные часы и «люди × дни»
          // меняли цифру в строке, а сумма «Трудоёмкость» показывала прежнее
          // значение до полной перерисовки блока.
          try { refreshDvTotals(); } catch (_) { /* подвал не критичен */ }
        };
        inp.addEventListener('change', handler);
        // Смена категории меняет список методов — перерисовываем строку.
        if (field === 'category_code') {
          inp.addEventListener('change', () => { setTimeout(() => rerenderDvSection(), 0); });
        }
        // Для текста — ещё и ввод, чтобы не терять правку при закрытии без blur.
        if (inp.tagName === 'INPUT' && inp.type !== 'number') {
          inp.addEventListener('input', handler);
        }
        // Название теперь `textarea` — пишем по вводу, чтобы правка не терялась
        // при закрытии окна без blur, и растим высоту под текст.
        //
        // ── Почему через requestAnimationFrame (23.11.2026) ───────────────
        // `scrollHeight` сразу после `bindDvEditing()` равен нулю: строки
        // собраны в отдельном контейнере и ещё не в документе. Замер на
        // 1042 px показывал «высота 72 px, нужно 108 px» — название
        // обрезалось, хотя перенос разрешён. Считаем после вставки в DOM.
        if (inp.tagName === 'TEXTAREA') {
          const grow = () => {
            try {
              if (!inp.isConnected) return;
              inp.style.height = 'auto';
              inp.style.height = Math.min(200, Math.max(26, inp.scrollHeight)) + 'px';
            } catch (_) { /* высота не критична */ }
          };
          requestAnimationFrame(grow);
          setTimeout(grow, 60);
          inp.addEventListener('input', () => { handler(); grow(); });
          // ── Пересчёт при смене ширины окна (23.11.2026) ────────────────
          // Высота зависит от ширины: на 1042 px текст занимает 108 px,
          // на 1600 px — 70 px. Без пересчёта после resize в сохранённой
          // высоте оставался «воздух» либо текст снова подрезался.
          // Слушатель снимаем при перерисовке, иначе на 600 позициях
          // накопились бы сотни обработчиков.
          if (typeof window !== 'undefined' && !inp.__rpGrowBound) {
            inp.__rpGrowBound = grow;
            if (!window.__rpDvGrowList) {
              window.__rpDvGrowList = new Set();
              let rafId = null;
              window.addEventListener('resize', () => {
                if (rafId) cancelAnimationFrame(rafId);
                rafId = requestAnimationFrame(() => {
                  rafId = null;
                  for (const fn of window.__rpDvGrowList) {
                    try { fn(); } catch (_) { /* поле могло исчезнуть */ }
                  }
                });
              });
            }
            window.__rpDvGrowList.add(grow);
          }
        }      });

    }

    /**
     * Спросить норму по выбору категории и метода.
     *
     * Сессию анализа берём текущего тендера (она уже есть или создаётся тем
     * же `start-quick`, что и в `loadNormCategories`). Роут считает норму
     * тем же сервисом, что «Пересчитать всё» — расхождений быть не может.
     */
    let normPreviewSessionUid = null;

    /**
     * Единый план для формы: `readPlan` + правки РП из карточки.
     *
     * Раньше блок карточки собирал план «с учётом `analysis_crew`», а
     * `repaintTechCard` звал `readPlan` напрямую. Из-за этого подобранная
     * бригада записывалась в состояние, но в форме оставалось «Состав не
     * заполнен» (найдено 21.11.2026). Теперь сборка одна.
     */
    function planForCard() {
      const ui = window.AsgardTechPlanUI;
      const rj = reportJson || {};
      let plan = ui.readPlan(rj, {});
      const crew = rj.analysis_crew;
      if (crew && Array.isArray(crew.roles) && crew.roles.length) {
        plan = Object.assign({}, plan, {
          crew: crew.roles.map((r) => ({
            role_code: r.role_code || r.code,
            role: r.role || r.label || '',
            count: Number(r.count) || 1,
            shifts_per_day: r.shifts_per_day || null,
            note: r.note || ''
          }))
        });
        plan.schedule = Object.assign({}, plan.schedule || {}, {
          work_days: Number(crew.work_days) > 0 ? Number(crew.work_days) : (plan.schedule || {}).work_days,
          shift_mode: Number(crew.shifts_per_day) > 0 ? Number(crew.shifts_per_day) : (plan.schedule || {}).shift_mode,
          shift_hours: Number(crew.shift_hours) > 0 ? Number(crew.shift_hours) : (plan.schedule || {}).shift_hours
        });
      }
      const vp = rj.visit_plan;
      if (vp && Number(vp.trip_count) > 0) {
        plan.schedule = Object.assign({}, plan.schedule || {}, {
          trip_count: Number(vp.trip_count)
        });
      }
      // ── МТР из отчёта (21.11.2026) ────────────────────────────────────
      // `readPlan` смотрит в `tech_json`/смету, а `sync` пишет МТР в
      // `mtr_suggestions`. Без этого переноса только что добавленная строка
      // («+ позиция») исчезала после перерисовки: в плане её нет.
      const mtrIn = Array.isArray(rj.mtr_suggestions) && rj.mtr_suggestions.length
        ? rj.mtr_suggestions
        : (Array.isArray(rj.mtr) ? rj.mtr : null);
      if (mtrIn && mtrIn.length) {
        plan.mtr = mtrIn.filter((m) => m && !m.removed_by_rp).map((m) => ({
          name: m.name || '',
          inventory_number: m.inventory_number || '',
          qty: m.qty != null ? m.qty : '',
          unit: m.unit || 'шт',
          source: m.source || 'purchase',
          price: m.price != null ? m.price : '',
          sharePct: m.sharePct != null ? m.sharePct : 1,
          note: m.purpose || m.note || ''
        }));
      }
      return plan;
    }

    function ensureNormSession() {
      if (normPreviewSessionUid) return Promise.resolve(normPreviewSessionUid);
      const token = localStorage.getItem('asgard_token') || '';
      const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token };
      return fetch('/api/tenders/' + tender.id + '/rp-review/start-quick', {
        method: 'POST', headers: H, body: JSON.stringify({ phase: 'analysis' })
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          normPreviewSessionUid = (d && d.session_uid) || null;
          return normPreviewSessionUid;
        })
        .catch(() => null);
    }

    function fetchNormPreview(pos, rateCode) {
      return ensureNormSession().then((uid) => {
        // Сессию создать не удалось — говорим это вызывающему, чтобы он
        // показал причину, а не молчал (21.11.2026).
        if (!uid) return { ok: false, error: 'нет сессии анализа — обновите страницу' };
        const token = localStorage.getItem('asgard_token') || '';
        return fetch('/api/tkp-quick/sessions/' + encodeURIComponent(uid) + '/stage/norm-preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({
            category_code: pos.category_code,
            method_code: pos.method_code,
            volume: pos.volume,
            unit: pos.unit,
            fouling: pos.fouling || 'medium',
            name: pos.name || '',
            // ── Явно выбранная норма (23.11.2026) ─────────────────────────
            // Нужна кнопке «другой вариант»: сервер посчитает именно эту
            // норму, а не свою основную, и вернёт её часы.
            rate_code: rateCode || pos.chosen_rate_code || undefined,
            // ── Поля, которых требует норма (23.11.2026) ──────────────────
            // Ду трубы, число стыков, циклы, объём контура, число пластин.
            // Без них норма отвечала «Укажите Ду, мм», а вписать было негде:
            // 13 услуг из 42 оставались недостижимы из ведомости.
            inputs: (() => {
              const explicit = (pos.norm_inputs && typeof pos.norm_inputs === 'object')
                ? Object.assign({}, pos.norm_inputs) : {};
              // ── Геометрия трубки (21.11.2026) ────────────────────────────
              // Норма «мин/трубку» уточняется по Ø и длине. Без них сервер
              // отвечал «укажите длину трубки», и трубный пучок не считался.
              if (Number(pos.diameter_mm) > 0) explicit.diameter_mm = Number(pos.diameter_mm);
              if (Number(pos.tube_length_mm) > 0) {
                explicit.length_m = Math.round(Number(pos.tube_length_mm)) / 1000;
              }
              return Object.keys(explicit).length ? explicit : undefined;
            })()
          })
        })
          .then((r) => (r.ok ? r.json() : r.json().catch(() => null)
            .then((d) => d || { ok: false, error: 'HTTP ' + r.status })))
          .catch((e) => ({ ok: false, error: e.message || 'сеть недоступна' }));
      });
    }

    /**
     * Подобрать бригаду и срок из часов, уже посчитанных в карточке.
     *
     * Легенда блока обещает: «Срок и бригада пересчитаются автоматически»,
     * но подбор жил только в `stage/recalc` (сессия Мимира), а ручной режим
     * её не имеет — состав оставался «Состав не заполнен» (21.11.2026).
     * Заполняем ТОЛЬКО пустые места: состав, который РП правил руками, не
     * трогаем — его слово главнее (как и с часами).
     */
    let crewSuggestBusy = false;
    function suggestCrewFromPositions() {
      if (crewSuggestBusy) return;
      const positions = Array.isArray(reportJson.dv_positions) ? reportJson.dv_positions : [];
      const mh = positions.reduce((s, x) => s + (Number(x && x.mh) > 0 ? Number(x.mh) : 0), 0);
      if (!(mh > 0)) return;
      const crew = reportJson.analysis_crew || {};
      const hasRoles = Array.isArray(crew.roles)
        && crew.roles.some((r) => r && Number(r.count) > 0);
      // РП уже собрал бригаду — не перебиваем.
      if (hasRoles && crew.locked_by_rp !== false) return;

      crewSuggestBusy = true;
      const token = localStorage.getItem('asgard_token') || '';
      const sch = reportJson.schedule || {};
      fetch('/api/tkp-quick/crew-suggest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({
          mh,
          positions,
          window_days: Number(crew.work_days) > 0 ? Number(crew.work_days) : null,
          shifts_per_day: Number(crew.shifts_per_day) > 0 ? Number(crew.shifts_per_day) : 2,
          shift_hours: Number(crew.shift_hours) > 0 ? Number(crew.shift_hours) : 12,
          trips: Number(sch.trip_count) > 0 ? Number(sch.trip_count) : 1
        })
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (!d || !d.ok || !Array.isArray(d.roles) || !d.roles.length) return;
          // Перечитываем: пока ждали ответ, РП мог собрать бригаду сам.
          const cur = reportJson.analysis_crew || {};
          if (Array.isArray(cur.roles) && cur.roles.some((x) => x && Number(x.count) > 0)) return;
          // ── Люди и дни по позициям (21.11.2026) ────────────────────────
          // Раньше состав приходил одной кучей на тендер, и в строках ДВ
          // нечего было показать. Теперь сервер отдаёт раздачу по позициям —
          // подставляем её в строки, сохраняя уже введённое человеком.
          if (Array.isArray(d.per_position) && d.per_position.length) {
            const list = Array.isArray(reportJson.dv_positions) ? reportJson.dv_positions : [];
            d.per_position.forEach((pp, i) => {
              const row = list[i];
              if (!row || !pp) return;
              // Слово РП главнее: не перебиваем введённые им числа.
              if (!(Number(row.crew_size) > 0) && Number(pp.people) > 0) {
                row.crew_size = Number(pp.people);
              }
              if (!(Number(row.crew_days) > 0) && Number(pp.days) > 0) {
                row.crew_days = Number(pp.days);
              }
            });
            reportJson.dv_positions = list;
          }
          // ── Срок РП не перебиваем (21.11.2026) ─────────────────────────
          // Если человек вписал «Рабочих дней: 10», его число главнее
          // расчётного: автоподбор иначе молча ставил 1 день, и правка
          // выглядела отменённой.
          //
          // ── Но свой же результат за решение РП не считать ─────────────
          // Верификатор: при падении трудоёмкости 41 → 13 ч срок оставался
          // 3 дня, потому что `work_days` от прошлого автоподбора читался
          // как «введено человеком». Флаг `days_by_rp` ставится только при
          // правке поля «Рабочих дней» руками, поэтому машина узнаёт свою
          // цифру и пересчитывает её.
          const rpDays = (cur.days_by_rp === true && Number(cur.work_days) > 0)
            ? Number(cur.work_days) : null;
          reportJson.analysis_crew = Object.assign({}, cur, {
            roles: d.roles,
            work_days: rpDays || (d.work_days != null ? d.work_days : null),
            // Срок подобрала машина — ждём, что человек его поправит.
            days_by_rp: rpDays ? true : false,
            shifts_per_day: d.shifts_per_day || cur.shifts_per_day || 2,
            shift_hours: d.shift_hours || cur.shift_hours || 12,
            man_hours: d.man_hours || mh,
            source: 'suggest',
            locked_by_rp: false
          });
          repaintTechCard();
          scheduleBlockSave();
        })
        .catch(() => {})
        .then(() => { crewSuggestBusy = false; });
    }

    /** Перерисовывает только блок ДВ, сохраняя позицию скролла. */
    /**
     * Точечно обновляет итог «Трудоёмкость» и счётчик позиций в подвале
     * ведомости, НЕ перерисовывая строки.
     *
     * ── Зачем (23.11.2026) ──────────────────────────────────────────────────
     * Ручной ввод часов менял только цифру внутри строки. Подвал с суммой
     * оставался прежним до следующей полной перерисовки — человек вписывал
     * 321 час, а внизу по-прежнему стояло «28 чел·ч» (норменное). Выглядело
     * как «правка не применилась», хотя в модель она уже попала и сохранилась.
     *
     * Перерисовывать весь блок ради двух чисел нельзя: это сбросило бы фокус
     * в поле, в которое человек печатает, и мигало бы на каждом нажатии.
     */
    function refreshDvTotals() {
      const root = document.querySelector('[data-rp-dv-root]');
      if (!root) return;
      const positions = Array.isArray(reportJson.dv_positions) ? reportJson.dv_positions : [];
      const totalMh = positions.reduce((s, x) => s + (Number(x && x.mh) > 0 ? Number(x.mh) : 0), 0);
      const out = root.querySelector('[data-rp-dv-mh-out]');
      if (out) {
        out.textContent = totalMh > 0
          ? Math.round(totalMh).toLocaleString('ru') + ' чел·ч'
          : '—';
      }
      const cnt = root.querySelector('[data-rp-dv-count-out]');
      if (cnt) cnt.textContent = String(positions.length);
      // В шапке блока — тоже счётчик позиций и «согласовано».
      const head = root.querySelector('[data-rp-dv-count]');
      if (head) head.textContent = String(positions.length);
      const agreed = positions.filter((p) => p && p.approved).length;
      const agreedEl = root.querySelector('[data-rp-dv-agreed]');
      if (agreedEl) agreedEl.textContent = String(agreed);
      const mhEl = root.querySelector('[data-rp-dv-head-mh]');
      if (mhEl) {
        mhEl.textContent = totalMh > 0
          ? Math.round(totalMh).toLocaleString('ru') + ' чел·ч'
          : '—';
      }
    }

    /**
     * Перерисовывает только блок ДВ, сохраняя позицию скролла.
     *
     * ── Почему `locked` обязателен (23.11.2026) ─────────────────────────────
     * Здесь стояло `renderDvBlock(reportJson, false)` — режим просмотра
     * сбрасывался в «правку» при ЛЮБОЙ перерисовке. Достаточно было нажать
     * «Показать ещё» на закрытом анализе (#2138, 685 позиций), чтобы карточка
     * показала кнопку «Добавить строку», редактируемые поля и подпись «можно
     * править». Человек правил — и терял работу: сервер отвечал 409 «Анализ
     * уже закрыт», автосейв глотал ошибку, на экране всё оставалось «как
     * будто сохранилось».
     *
     * Режим просмотра — свойство карточки, а не аргумент отрисовки. Берём
     * его из того же состояния, что и первая отрисовка (`isLocked`, который
     * выставляется в `load()` по `review.is_final`).
     */
    function rerenderDvSection() {
      const old = document.querySelector('[data-rp-dv-root]');
      if (!old) return;
      const scrollTop = old.ownerDocument.documentElement.scrollTop;
      const html = renderDvBlock(reportJson, !!isLocked);
      const wrap = old.ownerDocument.createElement('div');
      wrap.innerHTML = html;
      const fresh = wrap.firstElementChild;
      if (!fresh) return;
      old.replaceWith(fresh);
      bindDvEditing();
      try { old.ownerDocument.documentElement.scrollTop = scrollTop; } catch (_) {}
    }

    /**
     * Досчитывает норму для строк, у которых есть всё для расчёта, кроме
     * самих часов (23.11.2026).
     *
     * ── Почему (жалоба «норма не подобрана» на готовых данных) ─────────────
     * Часы приходили только по событию `change`: выбрал вид работ, способ,
     * объём — посчиталось. Но если позицию уже разобрал Мимир и в карточке
     * вид+способ+объём есть, а `mh` нет (или он устарел), строка открывалась
     * с «—» и подписью «норма не подобрана». Человек видел это и не понимал,
     * что нужно «тронуть» поле, чтобы пошёл расчёт.
     *
     * Считаем один раз при открытии: по одной строке за раз, без гонки,
     * только те, где режим «по норме» и человек не вписал часы сам.
     * Без объёма или без вида/способа строку не трогаем — там норма честно
     * скажет, чего не хватает.
     */
    let normBackfillBusy = false;
    /* D-566 (13.12.2026, линт `no-unreachable`): здесь стоял голый `return;`
       первой строкой тела — 60 строк ниже него становились недостижимыми
       (3 ошибки линта). Замысел был «отключить автодосчёт часов из нормы,
       оставить только ручной mh» (решение 10.12.2026), но голый `return`
       прячет и намерение, и код. Теперь отключение явное: флаг виден, тело
       функции сохранено и линт чист. Включить обратно — поставить true. */
    const NORM_BACKFILL_ENABLED = false;
    function backfillMissingNormRows() {
      if (!NORM_BACKFILL_ENABLED) return;
      if (normBackfillBusy || isLocked) return;
      const positions = Array.isArray(reportJson.dv_positions) ? reportJson.dv_positions : [];
      const targets = [];
      positions.forEach((p, idx) => {
        if (!p || !p.category_code || !p.method_code) return;
        if (!(Number(p.volume) > 0)) return;
        if (Number(p.mh) > 0) return;                 // часы уже есть
        if (p.is_labor_input) return;                  // вписаны человеком
        const m = laborMode(p);
        if (m !== 'norm') return;                      // люди×дни / вручную
        targets.push(idx);
      });
      if (!targets.length) return;
      normBackfillBusy = true;
      // Последовательно, а не пачкой: сервер считает норму с обращением к
      // справочнику, и десяток параллельных запросов на 600 позиций его
      // положит. Тихо, без подсказок «считаю…» — это фоновая досчётка.
      const step = (i) => {
        if (i >= targets.length) {
          normBackfillBusy = false;
          // Часы могли появиться — перерисовываем и обновляем итог.
          // Одна перерисовка на всю пачку, а не на каждую строку: иначе на
          // 600 позициях карточка мигала бы и теряла прокрутку.
          try { rerenderDvSection(); } catch (_) {}
          try { refreshDvTotals(); } catch (_) {}
          try { repaintTechCard(); } catch (_) {}
          // ── Досчитанное обязано уехать в БД (25.11.2026) ──────────────
          // Верификатор: часы появлялись в модели и на экране, но без
          // `scheduleBlockSave()` до базы не доходили — закрыл карточку,
          // открыл снова, и «норма не подобрана» как будто расчёт не шёл.
          // Сохраняем ПОСЛЕ отрисовки: если сервер отдаст 409, состояние
          // подписи уже честное.
          try { scheduleBlockSave(); } catch (_) {}
          // Бригада и срок считаются от часов — иначе вердикт по срокам
          // молчит до первой ручной правки.
          try { suggestCrewFromPositions(); } catch (_) {}
          return;
        }
        const idx = targets[i];
        const pos = positions[idx];
        if (!pos) { step(i + 1); return; }
        fetchNormPreview(pos).then((res) => {
          const cur = (reportJson.dv_positions || [])[idx];
          if (cur && res && res.ok && Number(res.mh) > 0 && !cur.is_labor_input) {
            cur.mh = res.mh;
            if (res.days != null) cur.days = res.days;
            cur.norm_code = res.rate_code || null;
            cur.norm_source = res.source || null;
            cur.norm_alternatives = Array.isArray(res.alternatives) ? res.alternatives : null;
            cur.labor_mode = 'norm';
            delete cur.norm_need;
          } else if (cur && res && !res.ok && res.error) {
            // ── Причина вместо «норма не подобрана» (23.11.2026) ──────────
            // Сервер уже говорит, чего не хватает («Укажите Ду, мм»), но
            // карточка это теряла: писала общее «норма не подобрана», и
            // человек не знал, какое поле заполнить. Сохраняем причину в
            // позиции — её и покажет подпись под часами.
            cur.norm_need = String(res.error).slice(0, 160);
          }
          step(i + 1);
        }).catch(() => { step(i + 1); });
      };
      step(0);
    }

    /**
     * Кнопки подтверждения режима заездов.
     *
     * Анализ не гадает: если график в документах не найден, режим остаётся
     * `unknown` и РП отвечает здесь. Ответ пишется в visit_plan и переводит
     * смету на правильное число выездов, а не на молчаливую единицу.
     */
    function bindVisitSchedule() {
      const root = document.querySelector('[data-rp-visit-root], [data-rp-visit-edit]');
      if (!root) return;
      if (isLocked) return;

      /** Текущие заезды из модели (а не из DOM: индексы после сдвига врут). */
      const visitsNow = () => {
        const vp = reportJson.visit_plan || {};
        return Array.isArray(vp.visits) ? vp.visits : [];
      };
      /**
       * Записать даты заезда и пересчитать ось/сохранение.
       * @param {'start'|'end'} edited какое поле только что менял РП
       */
      const setDates = (idx, start, end, edited) => {
        const vp = reportJson.visit_plan || {};
        const visits = Array.isArray(vp.visits) ? vp.visits.slice() : [];
        const v = visits[idx];
        if (!v) return;
        const iso = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? String(s) : null);
        const prevS = iso(v.period_start);
        const prevE = iso(v.period_end);
        let s = iso(start);
        let e = iso(end);
        // Незатронутое поле после refresh могло прийти пустым из DOM
        // (dropped_period глушил value) — берём из модели. Поле, которое
        // только что правили, доверяем input'у целиком, в т.ч. очистке.
        if (edited === 'start') {
          if (e == null && prevE) e = prevE;
        } else if (edited === 'end') {
          if (s == null && prevS) s = prevS;
        } else {
          if (s == null && prevS) s = prevS;
          if (e == null && prevE) e = prevE;
        }
        // Пустые поля — заезд без дат, а не «сегодня». Просчёт тогда берёт
        // своё окно из позиций, а не выдуманное.
        e = e || s;
        v.period_start = s;
        v.period_end = e;
        // РП вписал рабочие даты — маркер цитаты из документа больше не
        // должен глушить отображение и ломать следующий change.
        if (v.period_start) {
          delete v.dropped_period;
        }
        reportJson.visit_plan = Object.assign({}, vp, { visits, source: 'rp', confirmed_by: 'rp', unconfirmed: false });
        scheduleBlockSave();
        refreshVisitSchedule();
      };

      // ── Добавить заезд: строка сразу, даты — в полях, без prompt ──────
      // Раньше здесь стоял `window.prompt` с двумя датами через пробел:
      // страница блокировалась, календаря не было, формат надо было помнить.
      root.querySelectorAll('[data-rp-visit-add]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const vp = reportJson.visit_plan || {};
          const visits = Array.isArray(vp.visits) ? vp.visits.slice() : [];
          const id = nextVisitId(visits);
          visits.push({
            id,
            label: 'Заезд ' + (visits.length + 1),
            period_start: null,
            period_end: null
          });
          // ── Число выездов не уменьшаем добавлением строки (02.12.2026) ──
          // Здесь стояло `trip_count: visits.length` — на карточке «5 выездов,
          // 3 строки» добавление четвёртой строки превращало 5 в 4, и цена
          // падала. Число выездов — решение про деньги, оно не зависит от
          // того, сколько строк заведено.
          const tripsNow = Math.max(
            Math.round(Number(vp.trip_count) || 0), visits.length
          );
          reportJson.visit_plan = Object.assign({}, vp, {
            visits,
            trip_count: tripsNow,
            mode: 'visits',
            source: 'rp',
            confirmed_by: 'rp',
            unconfirmed: false
          });
          reportJson.trip_count = tripsNow;
          // Новый заезд получает шаблон общей бригады, чтобы «кто едет»
          // не оставалось пустым.
          syncVisitsToTripCount(reportJson, visits.length);
          scheduleBlockSave();
          repaintTechCard();
          // Фокус на дате нового заезда: человек сразу видит, что делать.
          const input = document.querySelector('[data-rp-visit-start="' + (visits.length - 1) + '"]');
          if (input && input.focus) input.focus();
        });
      });

      // ── Разложить число заездов на строки ─────────────────────────────
      root.querySelectorAll('[data-rp-visit-split]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const n = Math.max(1, Number(btn.getAttribute('data-rp-visit-split')) || 1);
          syncVisitsToTripCount(reportJson, n);
          scheduleBlockSave();
          repaintTechCard();
          toast('Заезды', 'Создано заездов: ' + n + '. Укажите даты и бригаду в строках.', 'ok');
        });
      });

      // ── Даты заезда правятся на месте ─────────────────────────────────
      root.querySelectorAll('[data-rp-visit-start]').forEach((inp) => {
        inp.addEventListener('change', () => {
          const idx = Number(inp.getAttribute('data-rp-visit-start'));
          const endEl = document.querySelector('[data-rp-visit-end="' + idx + '"]');
          setDates(idx, inp.value, endEl ? endEl.value : null, 'start');
        });
      });
      root.querySelectorAll('[data-rp-visit-end]').forEach((inp) => {
        inp.addEventListener('change', () => {
          const idx = Number(inp.getAttribute('data-rp-visit-end'));
          const startEl = document.querySelector('[data-rp-visit-start="' + idx + '"]');
          setDates(idx, startEl ? startEl.value : null, inp.value, 'end');
        });
      });

      // ── Переименовать заезд: поле в строке, без prompt ───────────────
      root.querySelectorAll('[data-rp-visit-name]').forEach((inp) => {
        inp.addEventListener('change', () => {
          const idx = Number(inp.getAttribute('data-rp-visit-name'));
          const visits = visitsNow();
          const v = visits[idx];
          if (!v) return;
          const name = String(inp.value || '').trim().slice(0, 80);
          if (!name || name === String(v.label || '')) return;
          const copy = visits.slice();
          copy[idx] = Object.assign({}, v, { label: name });
          reportJson.visit_plan = Object.assign({}, reportJson.visit_plan || {}, {
            visits: copy, source: 'rp', confirmed_by: 'rp'
          });
          // Метка бригады заезда едет вместе с названием, иначе просчёт
          // перестанет находить состав по label.
          const crew = reportJson.analysis_crew;
          if (crew && Array.isArray(crew.visits)) {
            crew.visits.forEach((m) => {
              if (m && String(m.id) === String(v.id)) m.label = name;
            });
          }
          scheduleBlockSave();
          refreshVisitSchedule();
        });
      });

      // ── Удалить заезд ─────────────────────────────────────────────────
      root.querySelectorAll('[data-rp-visit-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.getAttribute('data-rp-visit-del'));
          const v = visitsNow()[idx];
          if (!v) return;
          // Один вызов: привязки позиций и состав переезжают вместе со
          // строками по общему маппингу (`removeVisitAt`), а не «съезжают».
          const removed = removeVisitAt(reportJson, idx);
          if (!removed) {
            toast('Заезды', 'В заезде есть позиции ведомости. Сначала перенесите их в другой заезд.', 'err');
            return;
          }
          scheduleBlockSave();
          repaintTechCard();
        });
      });

      // ── Масштаб оси: месяц / квартал (21.11.2026) ─────────────────────
      // Шкала была только месячной, и на длинных работах (24 месяца у #2183)
      // подписи слипались. Квартал даёт крупный шаг и читается на любом
      // экране. Переключение не меняет данные — только отрисовку оси.
      root.querySelectorAll('[data-rp-axis]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const scale = btn.getAttribute('data-rp-axis') === 'quarter' ? 'quarter' : 'month';
          if (axisScale === scale) return;
          axisScale = scale;
          refreshVisitSchedule();
        });
      });

      // ── Раскрыть редактор бригады заезда ──────────────────────────────
      root.querySelectorAll('[data-rp-visit-crew]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.getAttribute('data-rp-visit-crew'));
          const box = root.querySelector('[data-rp-visit-crew-box="' + idx + '"]');
          if (!box) return;
          const open = box.hasAttribute('hidden');
          root.querySelectorAll('[data-rp-visit-crew-box]').forEach((b) => b.setAttribute('hidden', ''));
          if (open) {
            box.removeAttribute('hidden');
            const first = box.querySelector('select');
            if (first && first.focus) first.focus();
          }
        });
      });

      // ── Правка ролей бригады заезда ───────────────────────────────────
      const readCrewBox = (idx) => {
        const box = root.querySelector('[data-rp-visit-crew-box="' + idx + '"]');
        if (!box) return [];
        const out = [];
        box.querySelectorAll('[data-rp-visit-crew-row]').forEach((row, ri) => {
          const sel = row.querySelector('[data-rp-visit-crew-role]');
          const cnt = row.querySelector('[data-rp-visit-crew-count]');
          const code = sel ? String(sel.value || '') : '';
          const n = cnt ? Math.max(1, Math.round(Number(cnt.value) || 0)) : 0;
          if (!code) return;
          const hit = (window.AsgardTechPlanUI && window.AsgardTechPlanUI.ROLES || [])
            .find((r) => r.code === code);
          out.push({ role_code: code, role: hit ? hit.label : code, count: n || 1 });
        });
        return out;
      };
      const commitCrew = (idx) => {
        const v = visitsNow()[idx];
        if (!v) return;
        setVisitCrew(reportJson, idx, readCrewBox(idx));
        scheduleBlockSave();
      };
      // ── Выбор роли и количества НЕ перерисовывает блок (01.12.2026) ────
      // Было: `commitCrew` звал `repaintTechCard()`, блок заездов пересобирался,
      // раскрытый редактор закрывался и счётчик человека сбрасывался. РП
      // выбирал роль, тянулся к количеству — и попадал в пустую строку.
      // Теперь правка ролей просто уходит в модель; перерисовка нужна только
      // там, где меняется ЧИСЛО строк (добавить/удалить роль, сброс).
      root.querySelectorAll('[data-rp-visit-crew-role], [data-rp-visit-crew-count]').forEach((el) => {
        el.addEventListener('change', () => {
          const key = el.getAttribute('data-rp-visit-crew-role')
            || el.getAttribute('data-rp-visit-crew-count') || '';
          commitCrew(Number(String(key).split('.')[0]));
        });
      });
      root.querySelectorAll('[data-rp-visit-crew-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(String(btn.getAttribute('data-rp-visit-crew-del')).split('.')[0]);
          const code = btn.closest('[data-rp-visit-crew-row]');
          if (code) code.remove();
          commitCrew(idx);
        });
      });
      // «+ роль» и «Сбросить на общую» меняют только модель — перерисовка
      // формы неизбежна, потому что меняется число строк.
      root.querySelectorAll('[data-rp-visit-crew-add]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.getAttribute('data-rp-visit-crew-add'));
          const box = root.querySelector('[data-rp-visit-crew-box="' + idx + '"]');
          const rows = box && box.querySelector('.rp-visit-crew__rows');
          if (!rows) return;
          const ri = rows.querySelectorAll('[data-rp-visit-crew-row]').length;
          const ui = window.AsgardTechPlanUI;
          const wrap = document.createElement('div');
          wrap.className = 'rp-visit-crew__row';
          wrap.setAttribute('data-rp-visit-crew-row', String(ri));
          wrap.innerHTML = '<select data-rp-visit-crew-role="' + idx + '.' + ri + '">'
            + '<option value="">— роль —</option>'
            + (ui && Array.isArray(ui.ROLES)
              ? ui.ROLES.map((x) => '<option value="' + x.code + '">' + esc(x.label) + '</option>').join('')
              : '')
            + '</select>'
            + '<input type="number" min="1" step="1" data-rp-visit-crew-count="' + idx + '.' + ri + '" value="1">'
            + '<button type="button" class="rp-tech-del" data-rp-visit-crew-del="' + idx + '.' + ri + '">&times;</button>';
          rows.appendChild(wrap);
          const sel = wrap.querySelector('select');
          if (sel && sel.focus) sel.focus();
        });
      });
      root.querySelectorAll('[data-rp-visit-crew-clear]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.getAttribute('data-rp-visit-crew-clear'));
          setVisitCrew(reportJson, idx, []);
          scheduleBlockSave();
          repaintTechCard();
          toast('Бригада заезда', 'Состав снят — работает общая бригада.', 'ok');
        });
      });

      // ── Подтверждение режима заездов ──────────────────────────────────
      // Тоже без prompt числа: «Несколько выездов» сразу создаёт 2 строки,
      // дальше число правится полем «Заездов» или кнопкой «+».
      root.querySelectorAll('[data-rp-visit-mode]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const mode = btn.getAttribute('data-rp-visit-mode');
          if (!mode) return;
          if (mode === 'continuous') {
            const res = syncVisitsToTripCount(reportJson, 1);
            if (!res.ok) {
              toast('Заезды',
                'Нельзя свести к одному: в ' + res.removedVisits + ' заезд(ах) '
                + res.positions + ' позиц. ведомости. Перенесите их сначала.', 'err');
              return;
            }
          } else {
            const cur = visitsNow().length;
            syncVisitsToTripCount(reportJson, Math.max(2, cur));
          }
          reportJson.visit_plan = Object.assign({}, reportJson.visit_plan || {}, {
            unconfirmed: false,
            confirmed_by: 'rp',
            conflicts: ((reportJson.visit_plan || {}).conflicts || [])
              .filter((c) => c && c.kind !== 'mode_unknown')
          });
          // ── Сохранение через общий путь (01.12.2026) ───────────────────
          // Здесь стоял прямой PUT общего отчёта: у привлечённого РП он
          // писал в чужой финал, и режим заездов «не применялся» на глазах.
          // `saveBlocksSilently` сам выбирает адресата: черновик участника
          // или общий отчёт хозяина.
          scheduleBlockSave();
          repaintTechCard();
        });
      });
    }

    function bindModal() {
      // ── Тексты отчёта сохраняются при вводе (21.11.2026) ───────────────
      // Раньше они жили только в памяти до нажатия «Сохранить черновик»:
      // РП писал рекомендацию, закрывал карточку — и текст пропадал.
      // Теперь как остальные поля: короткая пауза и автосохранение.
      ['rpSummary', 'rpVolumeSummary', 'rpRisks', 'rpRecommendation'].forEach((id) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('input', () => {
          syncFromDom();
          scheduleBlockSave();
        });
        el.addEventListener('change', () => {
          syncFromDom();
          scheduleBlockSave();
        });
      });

      document.getElementById('rpExit')?.addEventListener('click', () => {
        // Перед закрытием — дописать несохранённое (01.12.2026).
        // Раньше выход просто прятал карточку, и правки последних секунд
        // оставались в памяти вкладки.
        flushSaveNow();
        runCleanup();
        _rpActiveTeardown = null;
        hideModal();
      });

      // ── Автосохранение: тик 30 с + страховки на уход ────────────────────
      // Отпечаток уже сохранённого снимаем сразу: иначе первый же тик
      // отправил бы «пустое» сохранение и дёрнул `updated_at` у коллег.
      // `startAutoSave` идемпотентна (снимает старый интервал), а слушатели
      // `beforeunload`/`visibilitychange` вешаются ОДИН раз за открытие:
      // bindModal вызывается при каждой перерисовке, и без флага один
      // человек с тремя правками отправил бы три запроса на закрытие.
      if (!autosaveHooked) {
        autosaveHooked = true;
        lastSavedFingerprint = payloadFingerprint();
        const onLeave = () => { flushSaveNow(); };
        // Только своя модалка: чужой asgard:modal-closing не должен
        // syncFromDom'ить чужие поля в наш reportJson (инцидент 03.12).
        const onModalClosing = (ev) => {
          const closing = ev && ev.detail && ev.detail.overlay;
          if (closing && overlayRoot && closing !== overlayRoot) return;
          flushSaveNow();
        };
        window.addEventListener('beforeunload', onLeave);
        document.addEventListener('visibilitychange', onVisibility);
        // Крестик/Esc/клик по подложке закрывают модалку мимо hideModal —
        // ловим общий сигнал из ui.js, иначе правки последних секунд теряются.
        document.addEventListener('asgard:modal-closing', onModalClosing);
        cleanupHooks.push(() => {
          stopAutoSave();
          window.removeEventListener('beforeunload', onLeave);
          document.removeEventListener('visibilitychange', onVisibility);
          document.removeEventListener('asgard:modal-closing', onModalClosing);
        });
      }
      startAutoSave();

      // ── Редактирование ведомости объёмов ────────────────────────────────
      // РП должен уметь исправить разбор Мимира: удалить лишнюю строку,
      // добавить пропущенную, поправить объём или единицу. Без этого
      // ошибочный разбор запирал бы закрытие анализа.
      bindDvEditing();
      bindVisitSchedule();
      bindTechEditing();
      // ── Блок бригады перерисовываем после полной сборки (21.11.2026) ────
      // На первом проходе `renderTechPlanBlock` получает `reportJson` до
      // того, как отработал `bindDvEditing` — и разрез «Нагрузка по заездам»
      // не строится, потому что привязки ещё нет в плане. Один пересчёт
      // после сборки ставит блок на место.
      try {
        if (typeof repaintTechCard === 'function') repaintTechCard();
      } catch (_) { /* не критично: карточка уже отрисована */ }
      document.getElementById('rpDirDocsToggle')?.addEventListener('click', () => {
        const panel = document.getElementById('rpDirDocsPanel');
        if (!panel) return;
        const open = panel.hasAttribute('hidden');
        if (open) panel.removeAttribute('hidden');
        else panel.setAttribute('hidden', '');
        const btn = document.getElementById('rpDirDocsToggle');
        if (btn) btn.textContent = open ? '📄 Скрыть документы' : ('📄 Документы' +
          ((estimateFile || reportFile || tkpFile)
            ? ' (' + [estimateFile, reportFile, tkpFile].filter(Boolean).length + ')'
            : ''));
        if (open) mountTenderDocs();
      });
      // ── Очистить отчёт анализа (03.12.2026) ────────────────────────────
      // После чужого текста в карточке (#2233→#2234) нужна явная кнопка
      // «стереть и начать с нуля». Документы тендера на сервере остаются.
      const runClearAnalysis = async () => {
        if (isLocked || review?.analysis_finalized_at) {
          toast('Нельзя', 'Анализ уже закрыт — очистить отчёт нельзя', 'err');
          return;
        }
        let ok = false;
        if (window.AsgardConfirm && typeof window.AsgardConfirm.open === 'function') {
          ok = await window.AsgardConfirm.open({
            title: 'Очистить отчёт анализа?',
            body: '<b>Стереть всё содержимое анализа</b> и начать с нуля?<br><br>'
              + 'Уйдут: тексты Мимира, ведомость объёмов, заезды, бригада, риски и вопросы.<br>'
              + 'Документы тендера и файлы вложений останутся.<br><br>'
              + 'Отменить из корзины нельзя — только заново разобрать.',
            okText: 'Очистить отчёт',
            cancelText: 'Отмена',
            danger: true
          });
        } else {
          ok = window.confirm('Очистить отчёт анализа и начать с нуля?');
        }
        if (!ok) return;
        try {
          const d = await API.clearRpAnalysis(tender.id);
          if (d && d.review) review = d.review;
          reportJson = parseRj(d && d.review && d.review.report_json, 'analysis');
          decision = 'pending';
          reportKind = 'work';
          missingFlags = [];
          analysisSnapshot = null;
          lastSavedFingerprint = payloadFingerprint();
          try {
            localStorage.removeItem(stashKey());
          } catch (_) { /* ignore */ }
          toast('Отчёт очищен', 'Можно начать анализ заново', 'ok');
          rerender();
          onSaved && onSaved();
        } catch (e) {
          toast('Ошибка', (e && e.message) || 'Не удалось очистить', 'err');
        }
      };
      document.querySelectorAll('#rpClearAnalysis, #rpClearAnalysisFooter').forEach((btn) => {
        btn.addEventListener('click', () => { runClearAnalysis(); });
      });

      document.getElementById('rpDraft')?.addEventListener('click', () => {
        if (editingParticipantDraft) {
          syncFromDom();
          const dj = Object.assign({}, reportJson);
          if (workPrice !== '' && workPrice != null) dj.work_price = Number(workPrice);
          API.saveRpMyDraft(tender.id, {
            phase: mode === 'calc' ? 'calc' : 'analysis',
            draft_json: dj,
            status: 'working',
            expected_updated_at: myDraft?.updated_at
          }).then((d) => {
            myDraft = d.draft || myDraft;
            // Версия черновика — иначе следующий автосейв получит 409.
            if (d && d.draft && d.draft.updated_at) {
              myDraft = Object.assign({}, myDraft || {}, { updated_at: d.draft.updated_at });
            }
            toast('Черновик', 'Сохранено', 'ok');
            onSaved && onSaved();
          }).catch((e) => toast('Ошибка', e.message || 'Не удалось сохранить', 'err'));
          return;
        }
        (async () => {
          const ov = await confirmAdminOverrideIfNeeded(false);
          if (!ov.ok) return;
          API.saveRpReview(tender.id, collectPayload(false, ov.override)).then((d) => {
            if (d && d.review) review = d.review;
            toast('Анализ', 'Сохранено', 'ok');
            onSaved && onSaved();
          }).catch((e) => handleSaveConflict(e));
        })();
      });
      document.getElementById('rpDraftReady')?.addEventListener('click', () => {
        syncFromDom();
        const dvCheck = assertDvRowsComplete(reportJson.dv_positions);
        if (!dvCheck.ok) {
          toast('Объёмы работ',
            'Заполните обязательные поля:\n' + dvCheck.messages.slice(0, 8).join('\n')
            + (dvCheck.messages.length > 8 ? '\n… ещё ' + (dvCheck.messages.length - 8) : ''),
            'err');
          return;
        }
        const dj = Object.assign({}, reportJson);
        if (workPrice !== '' && workPrice != null) dj.work_price = Number(workPrice);
        API.saveRpMyDraft(tender.id, {
          phase: mode === 'calc' ? 'calc' : 'analysis',
          draft_json: dj,
          status: 'ready',
          expected_updated_at: myDraft?.updated_at
        }).then((d) => {
          myDraft = d.draft || myDraft;
          if (d && d.draft && d.draft.updated_at) {
            myDraft = Object.assign({}, myDraft || {}, { updated_at: d.draft.updated_at });
          }
          toast('Готово', 'Ответственный РП получит уведомление', 'ok');
          onSaved && onSaved();
        }).catch((e) => toast('Ошибка', e.message || 'Не удалось', 'err'));
      });
      document.getElementById('rpOpenMimir')?.addEventListener('click', () => {
        // ── ЧАТ, а не модалка разбора (01.12.2026) ────────────────────────
        // Здесь был запуск поэтапной модалки Мимира (объёмы → технология →
        // решение → звонок) плюс свой вызов анализа и запись в карточку.
        // Заказчик попросил убрать: весь разбор идёт через агента в чате,
        // а модалка уводила РП из чата и дублировала карточку.
        // Тем же путём идут кнопки работы и просчёта (pm_works, pm_calcs).
        if (window.AsgardMimirChat && typeof window.AsgardMimirChat.open === 'function') {
          window.AsgardMimirChat.open({ tender_id: tender.id });
        } else {
          toast('Мимир', 'Чат Мимира не загружен — обновите страницу', 'err');
        }
      });
      // ── Переход в просчёт из карточки анализа (21.11.2026) ──────────────
      // Закрытый анализ больше не тупик: кнопка есть и в баннере, и в футере.
      // Гейт чек-листа (22.11.2026): пока обязательные вопросы не закрыты,
      // кнопка не ведёт в просчёт, а отправляет на вкладку «Чек-лист».
      document.querySelectorAll('[data-rp-open-calc]').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (btn.getAttribute('data-rp-need-checklist') === '1') {
            const pr = checklistProgress();
            toast('Чек-лист',
              'Сначала закройте чек-лист: ' + (pr.total - pr.done) + ' обязательных без ответа. '
              + 'Просчёт по непроверенным данным считать нельзя.', 'err');
            tab = 'checklist';
            loadChecklist().then(() => { if (tab === 'checklist') rerender(); });
            rerender();
            return;
          }
          hideModal();
          if (window.AsgardRpCalcModal && typeof window.AsgardRpCalcModal.open === 'function') {
            window.AsgardRpCalcModal.open(tender, pms || [], onSaved || function () {}, { mode: 'calc' });
          } else {
            toast('Просчёт', 'Модуль просчёта не загружен — обновите страницу', 'err');
          }
        });
      });

      document.getElementById('rpFinal')?.addEventListener('click', async () => {
        // Sync before checks — otherwise decision/fields may be stale vs DOM.
        syncFromDom();
        if (decision !== 'submit' && decision !== 'reject') {
          toast('Анализ', 'Выберите решение: Подаём или Не подаём', 'err');
          return;
        }
        if (mode === 'analysis' && decision === 'submit') {
          const dvCheck = assertDvRowsComplete(reportJson.dv_positions);
          if (!dvCheck.ok) {
            toast('Объёмы работ',
              'Заполните обязательные поля:\n' + dvCheck.messages.slice(0, 8).join('\n')
              + (dvCheck.messages.length > 8 ? '\n… ещё ' + (dvCheck.messages.length - 8) : ''),
              'err');
            return;
          }
          if (!String(reportJson.summary || '').trim()) {
            toast('Анализ', 'Для закрытия укажите «Суть для ТО»', 'err');
            return;
          }
          if (!reportJson.feasibility) {
            toast('Анализ', 'Укажите выполнимость (да / условно / нет)', 'err');
            return;
          }
        }
        if (mode === 'analysis' && decision === 'reject') {
          const points = reportJson.points || [];
          const hasReason = points.some((p) => String(p.point || '').trim() || String(p.reason || '').trim())
            || String(reportJson.reject_preset || '').trim();
          if (!hasReason) {
            toast('Анализ', 'Укажите причину «Не подаём» (категория или пункт)', 'err');
            return;
          }
        }
        if (mode === 'calc' && decision === 'submit' && !tkpFile) {
          toast('Просчёт', 'Приложите ТКП к отчёту просчёта', 'err');
          return;
        }
        const isAnalysis = mode === 'analysis';
        const confirmTitle = isAnalysis ? 'Закрыть анализ?' : 'Закрыть отчёт?';
        const confirmBody = isAnalysis
          ? 'После закрытия анализ нельзя править — его получит ТО.<br><br>' +
            'Закрытие анализа — это не просчёт и не закрытие тендера.<br>' +
            'Смету и цену вы посчитаете на следующем шаге — в просчёте.<br><br>' +
            'Чтобы просто выйти без закрытия — нажмите крестик.<br>' +
            'Черновик сохраняйте кнопкой «Сохранить».'
          : 'После закрытия вы <b>больше не сможете править</b> отчёт.<br><br>Чтобы просто выйти — нажмите крестик (отчёт при этом не закроется).';
        const confirmOk = isAnalysis ? 'Закрыть анализ' : 'Закрыть отчёт';
        let ok = true;
        if (window.AsgardConfirm && typeof AsgardConfirm.open === 'function') {
          ok = await AsgardConfirm.open({
            title: confirmTitle,
            body: confirmBody,
            okText: confirmOk,
            cancelText: 'Отмена',
            danger: true
          });
        } else {
          ok = window.confirm(
            (isAnalysis
              ? 'Закрыть анализ? После закрытия анализ нельзя править — его получит ТО.\n\n' +
                'Закрытие анализа — это не просчёт и не закрытие тендера.\n' +
                'Смету и цену вы посчитаете на следующем шаге — в просчёте.\n\n' +
                'Чтобы просто выйти без закрытия — нажмите крестик.\n' +
                'Черновик сохраняйте кнопкой «Сохранить».'
              : 'Закрыть отчёт? После закрытия вы больше не сможете его править.\n\nЧтобы просто выйти — нажмите крестик, не эту кнопку.')
          );
        }
        if (!ok) return;
        // D-203: анализ закрывается только с заполненным чек-листом. Сохраняем его
        // жёстко (require_complete) ДО закрытия — иначе бэк вернёт 400 и анализ останется открытым.
        if (isAnalysis) {
          try {
            const clHost = document.getElementById('rpChecklistHost');
            if (clHost && canEditChecklist()) {
              await window.AsgardAnalysisChecklist.save(tender.id, clHost, { requireComplete: true });
            }
          } catch (e) {
            if (e && e.code === 'CHECKLIST_INCOMPLETE') {
              tab = 'checklist';
              toast('Чек-лист', 'Заполните ' + (e.missing || []).length + ' обязательных вопрос(ов) чек-листа: ' +
                (e.missing || []).map((m) => '«' + m.text + '»').slice(0, 3).join(', ') +
                ((e.missing || []).length > 3 ? ' …' : ''), 'err');
              rerender();
              return;
            }
            toast('Чек-лист', e.message || 'Не удалось сохранить чек-лист', 'err');
            return;
          }
        }
        const ov = await confirmAdminOverrideIfNeeded(true);
        if (!ov.ok) return;
        API.saveRpReview(tender.id, collectPayload(true, ov.override)).then((d) => {
          if (d && d.review) review = d.review;
          toast('Анализ', mode === 'analysis' ? 'Анализ закрыт' : 'Отчёт закрыт', 'ok');
          onSaved && onSaved();
          if (mode === 'analysis') void showAnalysisBridgeModal();
          else hideModal();
        }).catch((e) => handleSaveConflict(e));
      });

      document.querySelectorAll('[data-rptab]').forEach((b) => {
        b.addEventListener('click', () => {
          syncFromDom();
          tab = b.dataset.rptab;
          if (tab === 'thread') {
            loadThreadMessages().then(() => rerender());
          } else if (tab === 'checklist') {
            loadChecklist().then(() => { if (tab === 'checklist') rerender(); });
            rerender();
          } else {
            rerender();
          }
        });
      });

      // Чек-лист: сохранение из вкладки.
      document.getElementById('rpClSave')?.addEventListener('click', () => {
        const host = document.getElementById('rpChecklistHost');
        if (!host || checklistData.saving) return;
        checklistData.saving = true;
        const st = document.getElementById('rpClStatus');
        if (st) st.textContent = 'Сохранение…';
        const payload = window.AsgardAnalysisChecklist.collect(host);
        API.saveAnalysisChecklist(tender.id, {
          answers: payload.answers,
          free_answers: payload.free_answers
        }).then(() => {
          checklistData.answers = payload.answers;
          checklistData.free_answers = payload.free_answers;
          checklistData.saving = false;
          const s = document.getElementById('rpClStatus');
          if (s) s.textContent = 'Сохранено';
          toast('Чек-лист', 'Сохранено', 'ok');
        }).catch((e) => {
          checklistData.saving = false;
          const s = document.getElementById('rpClStatus');
          if (s) s.textContent = '';
          toast('Чек-лист', e.message || 'Не удалось сохранить', 'err');
        });
      });
      document.querySelectorAll('[data-toggle-sec]').forEach((b) => {
        b.addEventListener('click', () => {
          const id = b.dataset.toggleSec;
          collapsed[id] = !collapsed[id];
          rerender();
        });
      });
      document.querySelectorAll('.rp-review-decision-card').forEach((card) => {
        card.addEventListener('click', () => {
          decision = card.dataset.dec;
          reportKind = decision === 'reject' ? 'reject' : 'work';
          if (decision === 'reject' && !(reportJson.points || []).length) {
            reportJson.points = [...REJECT_TEMPLATE];
          }
          rerender();
        });
      });
      document.querySelectorAll('[data-seg] button:not([disabled])').forEach((btn) => {
        btn.addEventListener('click', () => {
          const seg = btn.closest('[data-seg]');
          seg.querySelectorAll('button').forEach((b) => b.classList.remove('on'));
          btn.classList.add('on');
        });
      });
      document.querySelectorAll('.rp-review-chip:not([disabled])').forEach((chip) => {
        chip.addEventListener('click', () => chip.classList.toggle('on'));
      });
      document.getElementById('rpAddRejectPoint')?.addEventListener('click', () => {
        syncFromDom();
        reportJson.points = [...(reportJson.points || REJECT_TEMPLATE), { point: '', reason: '' }];
        rerender();
      });
      document.getElementById('rpAddQuestion')?.addEventListener('click', () => {
        syncFromDom();
        reportJson.questions_for_customer = [...(reportJson.questions_for_customer || ['']), ''];
        rerender();
      });
      document.querySelectorAll('.rp-q-del').forEach((btn) => {
        btn.addEventListener('click', () => {
          syncFromDom();
          const i = Number(btn.dataset.i);
          reportJson.questions_for_customer = (reportJson.questions_for_customer || []).filter((_, idx) => idx !== i);
          rerender();
        });
      });
      document.getElementById('rpInviteBtn')?.addEventListener('click', () => {
        const pm = Number(document.getElementById('rpInvitePm')?.value);
        if (!pm) return;
        API.inviteRpCollaborator(tender.id, pm).then(() => {
          toast('Команда', 'РП привлечён к совместной работе', 'ok');
          return API.loadRpReview(tender.id);
        }).then((d) => {
          collabs = d.collaborators || [];
          teamDrafts = d.team_drafts || [];
          teamSummary = d.team_summary || null;
          rerender();
        }).catch((e) => toast('Ошибка', e.message || 'Сбой', 'err'));
      });
      document.querySelectorAll('.rp-revoke-collab').forEach((btn) => {
        btn.addEventListener('click', () => {
          const pmId = Number(btn.dataset.pm);
          if (!pmId || !window.confirm('Отозвать привлечение РП?')) return;
          API.revokeRpCollaborator(tender.id, pmId).then(() => {
            toast('Команда', 'Привлечение отозвано', 'ok');
            return API.loadRpReview(tender.id);
          }).then((d) => {
            collabs = d.collaborators || [];
            teamDrafts = d.team_drafts || [];
            rerender();
          }).catch((e) => toast('Ошибка', e.message || 'Сбой', 'err'));
        });
      });
      document.getElementById('rpGotoTeamTab')?.addEventListener('click', () => {
        tab = 'team';
        rerender();
      });
      document.getElementById('rpImportReadyDraft')?.addEventListener('click', () => {
        const draftId = Number(document.getElementById('rpImportReadyDraft')?.dataset?.draftId);
        if (!draftId) return;
        const ok = window.confirm('Перенести готовый черновик коллеги в основную карточку (поля + файлы)?');
        if (!ok) return;
        API.importRpDraft(tender.id, { draft_id: draftId, include_files: true }).then(async (d) => {
          if (d.review) {
            review = d.review;
            reportJson = parseRj(review.report_json, mode);
            workPrice = reviewWorkPrice(review).exVat ?? workPrice;
          }
          const full = await API.loadRpReview(tender.id);
          estimateFile = full.estimate_file || estimateFile;
          reportFile = full.report_file || reportFile;
          tkpFile = full.tkp_file || tkpFile;
          teamDrafts = full.team_drafts || [];
          teamSummary = full.team_summary || null;
          collabs = full.collaborators || collabs;
          tab = 'report';
          toast('Черновик', 'Перенесён в основную карточку', 'ok');
          rerender();
        }).catch((e) => toast('Ошибка', e.message || 'Не удалось импортировать', 'err'));
      });
      document.querySelectorAll('.rp-import-draft').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const draftId = Number(btn.dataset.draftId);
          const includeFiles = btn.dataset.files !== '0';
          const ok = window.confirm(
            includeFiles
              ? 'Заменить поля финала и вложения черновиком коллеги?'
              : 'Заменить только поля финала черновиком коллеги (файлы оставить)?'
          );
          if (!ok || !draftId) return;
          try {
            const d = await API.importRpDraft(tender.id, {
              draft_id: draftId,
              include_files: includeFiles
            });
            if (d.review) {
              review = d.review;
              reportJson = parseRj(review.report_json, mode);
              workPrice = reviewWorkPrice(review).exVat ?? workPrice;
            }
            const full = await API.loadRpReview(tender.id);
            estimateFile = full.estimate_file || estimateFile;
            reportFile = full.report_file || reportFile;
            tkpFile = full.tkp_file || tkpFile;
            toast('Импорт', 'Черновик взят в финал', 'ok');
            tab = 'report';
            rerender();
          } catch (e) {
            toast('Ошибка', e.message || 'Импорт не удался', 'err');
          }
        });
      });
      // Кнопки «Добавить файл» нажимают скрытый input: убирает три нативные
      // «Файл не выбран» и оставляет одну свою кнопку на каждую drop-зону.
      document.querySelectorAll('[data-file-for]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.getAttribute('data-file-for');
          const inp = id ? document.getElementById(id) : null;
          if (inp) inp.click();
        });
      });
      document.getElementById('rpEstimateFile')?.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const phase = mode === 'calc' ? 'calc' : 'analysis';
        const p = editingParticipantDraft
          ? API.uploadRpDraftFile(tender.id, 'estimate', file, phase)
          : API.uploadRpEstimate(tender.id, file);
        p.then((d) => {
          if (editingParticipantDraft && d.draft) {
            myDraft = d.draft;
            estimateFile = d.draft.estimate_file || d.file || null;
          } else {
            estimateFile = d.estimate_file || null;
          }
          toast('Файл', 'Смета прикреплена', 'ok');
          rerender();
        }).catch((err) => toast('Ошибка', err.message || 'Сбой', 'err'));
      });
      document.getElementById('rpReportFile')?.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const phase = mode === 'calc' ? 'calc' : 'analysis';
        const p = editingParticipantDraft
          ? API.uploadRpDraftFile(tender.id, 'report', file, phase)
          : API.uploadRpReport(tender.id, file);
        p.then((d) => {
          if (editingParticipantDraft && d.draft) {
            myDraft = d.draft;
            reportFile = d.draft.report_file || d.file || null;
          } else {
            reportFile = d.report_file || null;
          }
          toast('Файл', 'Отчёт прикреплён', 'ok');
          rerender();
        }).catch((err) => toast('Ошибка', err.message || 'Сбой', 'err'));
      });
      document.getElementById('rpTkpFile')?.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const phase = mode === 'calc' ? 'calc' : 'analysis';
        const p = editingParticipantDraft
          ? API.uploadRpDraftFile(tender.id, 'tkp', file, phase)
          : API.uploadRpTkp(tender.id, file);
        p.then((d) => {
          if (editingParticipantDraft && d.draft) {
            myDraft = d.draft;
            tkpFile = d.draft.tkp_file || d.file || null;
          } else {
            tkpFile = d.tkp_file || null;
          }
          toast('Файл', 'ТКП прикреплено', 'ok');
          rerender();
        }).catch((err) => toast('Ошибка', err.message || 'Сбой', 'err'));
      });

      document.getElementById('rpDirSubmit')?.addEventListener('click', () => {
        const comment = document.getElementById('rpDirComment')?.value?.trim() || '';
        API.directorDecisionRpReview(tender.id, { action: 'submit', comment: comment || undefined }).then(() => {
          toast('Директор', 'Одобрено — ТО может подавать', 'ok');
          onSaved && onSaved();
          hideModal();
        }).catch((e) => toast('Ошибка', e.message || 'Сбой', 'err'));
      });
      document.getElementById('rpDirReject')?.addEventListener('click', () => {
        const comment = document.getElementById('rpDirComment')?.value?.trim() || '';
        if (!comment) {
          toast('Директор', 'Укажите причину отказа', 'err');
          document.getElementById('rpDirComment')?.focus();
          return;
        }
        API.directorDecisionRpReview(tender.id, { action: 'reject', comment }).then(() => {
          toast('Решение', 'Тендер отклонён', 'ok');
          onSaved && onSaved();
          hideModal();
        }).catch((e) => toast('Ошибка', e.message || 'Сбой', 'err'));
      });

      document.getElementById('rpToAccept')?.addEventListener('click', () => {
        const comment = document.getElementById('rpToComment')?.value?.trim() || '';
        API.toDecisionRpReview(tender.id, { action: 'accept', comment: comment || undefined }).then(() => {
          toast('ТО', 'Принято — статус «Готовим»', 'ok');
          onSaved && onSaved();
          hideModal();
        }).catch((e) => toast('Ошибка', e.message || 'Сбой', 'err'));
      });
      document.getElementById('rpToRework')?.addEventListener('click', () => {
        const comment = document.getElementById('rpToComment')?.value?.trim() || '';
        if (!comment) {
          toast('ТО', 'Укажите комментарий — что доработать', 'err');
          document.getElementById('rpToComment')?.focus();
          return;
        }
        API.toDecisionRpReview(tender.id, { action: 'rework', comment }).then(() => {
          toast('ТО', 'Отправлено на доработку', 'ok');
          onSaved && onSaved();
          hideModal();
        }).catch((e) => toast('Ошибка', e.message || 'Сбой', 'err'));
      });
      document.getElementById('rpToReject')?.addEventListener('click', () => {
        const reason = document.getElementById('rpToComment')?.value?.trim() || '';
        if (!reason) {
          toast('ТО', 'Укажите причину отклонения', 'err');
          document.getElementById('rpToComment')?.focus();
          return;
        }
        API.toDecisionRpReview(tender.id, { action: 'reject', reject_reason: reason }).then(() => {
          toast('Решение', 'Тендер отклонён', 'ok');
          onSaved && onSaved();
          hideModal();
        }).catch((e) => toast('Ошибка', e.message || 'Сбой', 'err'));
      });
      document.getElementById('rpToArchive')?.addEventListener('click', () => {
        API.archiveRegistryRow(tender.id, 'РП: не подаём — подтверждено ТО').then(() => {
          toast('ТО', 'Тендер в архиве', 'ok');
          onSaved && onSaved();
          hideModal();
        }).catch((e) => toast('Ошибка', e.message || 'Сбой', 'err'));
      });

      document.getElementById('rpThreadAttach')?.addEventListener('click', () => {
        document.getElementById('rpThreadFiles')?.click();
      });
      document.getElementById('rpThreadFiles')?.addEventListener('change', (e) => {
        threadPendingFiles = Array.from(e.target.files || []);
        rerender();
      });
      document.querySelectorAll('.rp-thread-preview').forEach((btn) => {
        btn.addEventListener('click', () => {
          previewThreadFile(Number(btn.dataset.docId), btn.dataset.name || 'Файл');
        });
      });
      document.querySelectorAll('.rp-attach-preview').forEach((btn) => {
        btn.addEventListener('click', () => {
          previewThreadFile(Number(btn.dataset.docId), btn.dataset.name || 'Файл');
        });
      });
      document.querySelectorAll('.rp-thread-preview-local').forEach((btn) => {
        btn.addEventListener('click', () => {
          const i = Number(btn.dataset.i);
          const f = threadPendingFiles[i];
          if (f) previewLocalThreadFile(f);
        });
      });
      document.querySelectorAll('.rp-thread-remove-local').forEach((btn) => {
        btn.addEventListener('click', () => {
          const i = Number(btn.dataset.i);
          threadPendingFiles = threadPendingFiles.filter((_, idx) => idx !== i);
          const inp = document.getElementById('rpThreadFiles');
          if (inp) inp.value = '';
          rerender();
        });
      });
      document.getElementById('rpThreadText')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          document.getElementById('rpThreadSend')?.click();
        }
      });
      document.getElementById('rpThreadSend')?.addEventListener('click', () => {
        if (threadSending) return;
        const body = document.getElementById('rpThreadText')?.value?.trim() || '';
        if (!body && !threadPendingFiles.length) return;
        threadSending = true;
        API.postRpReviewMessage(tender.id, body, threadPendingFiles).then((res) => {
          if (res?.message) threadMessages = [...threadMessages, res.message];
          threadPendingFiles = [];
          threadSending = false;
          rerender();
          onSaved && onSaved();
        }).catch((e) => {
          threadSending = false;
          toast('Ошибка', e.message || 'Сбой', 'err');
        });
      });
      if (tab === 'thread') {
        const feed = document.getElementById('rpThreadFeed');
        if (feed) feed.scrollTop = feed.scrollHeight;
      }
      mountTenderDocs();
    }

    function rerender() {
      replaceModal({
        title: titleText(),
        subtitle: subtitleText(),
        icon: '📊',
        html: bodyHtml(),
        wide: true,
        fullscreen: true
      });
      bindModal();
      bindMimirTab();
      // Чек-лист: бейджи источника и поле причины живут внутри формы,
      // перерисованной только что, — привязываем заново.
      try {
        const clHost = document.getElementById('rpChecklistHost');
        if (clHost && window.AsgardAnalysisChecklist
          && typeof window.AsgardAnalysisChecklist.bind === 'function') {
          window.AsgardAnalysisChecklist.bind(clHost);
        }
      } catch (_) { /* чек-лист не критичен для остальных вкладок */ }
    }

    overlayRoot = showModal({
      title: titleText(),
      subtitle: subtitleText(),
      icon: '📊',
      html: '<p class="muted">Загрузка отчёта…</p>',
      wide: true,
      fullscreen: true,
      onMount: () => {
        API.loadRpReview(tender.id).then((d) => {
          if (d.tender) {
            Object.assign(tender, d.tender);
          }
          review = d.review;
          logs = d.logs || [];
          collabs = d.collaborators || [];
          estimateFile = d.estimate_file || null;
          reportFile = d.report_file || null;
          tkpFile = d.tkp_file || null;
          analysisSnapshot = getAnalysisSnapshot(review?.report_json, review, d.analysis_snapshot);
          decision = review?.decision && review.decision !== 'pending' ? review.decision : 'submit';
          if (analysisSnapshot?.decision && mode === 'calc') {
            decision = analysisSnapshot.decision === 'reject' ? 'reject' : 'submit';
          }
          reportKind = review?.report_kind || (decision === 'reject' ? 'reject' : 'work');
          // Режим НЕ перезаписываем из report_json.mode: у нового тендера он пуст,
          // и дефолт 'calc' превращал анализ в просчёт. Фаза берётся из карточки:
          // анализ закрыт (analysis_finalized_at) → просчёт, иначе анализ.
          if (contextMode != null) {
            mode = contextMode;
          } else {
            const finalized = !!(review?.analysis_finalized_at);
            mode = finalized ? 'calc' : 'analysis';
          }
          reportJson = parseRj(review?.report_json, mode);
          // ── Для ТО данные анализа берём в отчёт (21.11.2026) ────────────
          // ТО открывает незакрытый анализ с `isLocked`, и `report_json`
          // приходил пустым: объёмы, бригада и МТР не рисовались вовсе.
          // Подкладываем снимок анализа (сервер отдаёт его из текущего
          // report_json), чтобы проверяющий видел то, что видел РП.
          if (isTo && analysisSnapshot && (!reportJson.dv_positions
              || !reportJson.dv_positions.length)) {
            reportJson = Object.assign({}, reportJson, {
              dv_positions: analysisSnapshot.dv_positions || [],
              analysis_crew: analysisSnapshot.analysis_crew || reportJson.analysis_crew,
              tech_json: analysisSnapshot.tech_json || reportJson.tech_json,
              mtr: (analysisSnapshot.mtr && analysisSnapshot.mtr.length)
                ? analysisSnapshot.mtr : reportJson.mtr,
              visit_plan: analysisSnapshot.visit_plan || reportJson.visit_plan,
              summary: reportJson.summary || analysisSnapshot.summary,
              volume_summary: reportJson.volume_summary || analysisSnapshot.volume_summary,
              risks: reportJson.risks || analysisSnapshot.risks,
              recommendation: reportJson.recommendation || analysisSnapshot.recommendation,
              questions_for_customer: (reportJson.questions_for_customer || []).length
                ? reportJson.questions_for_customer : (analysisSnapshot.questions_for_customer || [])
            });
          }
          workPrice = reviewWorkPrice(review).exVat ?? '';
          missingFlags = Array.isArray(review?.missing_info_flags) ? [...review.missing_info_flags] : [];
          threadUnread = d.thread_unread || 0;
          if (review?.is_final) isLocked = true;
          isFinalOwner = d.is_final_owner !== false;
          isRealFinalOwner = d.is_real_final_owner != null
            ? !!d.is_real_final_owner
            : (!d.final_owner_user_id || Number(d.final_owner_user_id) === currentUserId());
          canFinalize = !!d.can_finalize && !isLocked;
          finalOwnerName = d.final_owner_name || '';
          finalOwnerUserId = d.final_owner_user_id != null ? Number(d.final_owner_user_id) : null;
          myDraft = d.my_draft || null;
          teamDrafts = d.team_drafts || [];
          teamSummary = d.team_summary || null;
          // Коллаб без права финала редактирует личный черновик
          editingParticipantDraft = !isLocked && !isTo && !isDirector && !isViewer && !isFinalOwner;
          if (editingParticipantDraft && myDraft && myDraft.draft_json) {
            reportJson = parseRj(myDraft.draft_json, mode);
            // ── Черновик участника не должен ПРЯТАТЬ данные карточки ──────
            // Пустой черновик (человек открыл форму, но ничего не менял)
            // замещал `report_json` отчёта — и ведомость показывалась пустой,
            // хотя позиции в карточке есть. Дополняем черновик тем, чего в
            // нём нет: пустое поле не означает «удалено».
            const rjFull = parseRj(review?.report_json, mode);
            if (!Array.isArray(reportJson.dv_positions) || !reportJson.dv_positions.length) {
              if (Array.isArray(rjFull.dv_positions) && rjFull.dv_positions.length) {
                reportJson.dv_positions = rjFull.dv_positions;
              }
            }
            if (!reportJson.analysis_crew && rjFull.analysis_crew) {
              reportJson.analysis_crew = rjFull.analysis_crew;
            }
            if (!reportJson.visit_plan && rjFull.visit_plan) {
              reportJson.visit_plan = rjFull.visit_plan;
            }
            if ((!Array.isArray(reportJson.mtr_suggestions) || !reportJson.mtr_suggestions.length)
              && Array.isArray(rjFull.mtr_suggestions) && rjFull.mtr_suggestions.length) {
              reportJson.mtr_suggestions = rjFull.mtr_suggestions;
            }
            // ── Хозяин обновил карточку ПОСЛЕ черновика (01.12.2026) ──────
            // Привлечённый РП работает на 100%, как основной, но его черновик
            // — снимок прошлого. Если хозяин за это время добавил заезды,
            // состав бригады или объёмы, участник видел старую структуру и
            // считал по ней: «у него 1 заезд, у хозяина 3». Для денег это
            // прямая ошибка — дорога и ФОТ считаются по заездам.
            //
            // Берём СТРУКТУРУ из более свежего источника. Текстовые правки
            // участника остаются его: они про его участок работы, а заезды,
            // бригада и ведомость общие. Выбор честный и по времени, а не
            // «всегда хозяйский»: если участник сохранил позже — его правка
            // главнее.
            const draftAt = Date.parse((myDraft && myDraft.updated_at) || '') || 0;
            const reportAt = Date.parse((review && review.updated_at) || '') || 0;
            if (reportAt > draftAt + 1000) {
              let tookFromOwner = false;
              // ── Брать надо СЫРОЙ report_json, а не `parseRj` ──────────────
              // `parseRj` подставляет `defaultRj`, и `rjFull.visit_plan`
              // оказывался пустым объектом-заглушкой: сравнение «есть ли у
              // хозяина заезды» видело ноль и не подменяло черновик. Именно
              // из-за этого привлечённый видел 1 заезд при 3 у хозяина.
              let rawReport = review?.report_json;
              if (typeof rawReport === 'string') {
                try { rawReport = JSON.parse(rawReport || '{}'); } catch (_) { rawReport = {}; }
              }
              const ownerRj = (rawReport && typeof rawReport === 'object') ? rawReport : {};
              const hasOwnerVisits = !!(ownerRj.visit_plan
                && Array.isArray(ownerRj.visit_plan.visits) && ownerRj.visit_plan.visits.length);
              if (hasOwnerVisits) {
                const hisVisits = (reportJson.visit_plan
                  && Array.isArray(reportJson.visit_plan.visits))
                  ? reportJson.visit_plan.visits.length : 0;
                if (ownerRj.visit_plan.visits.length >= hisVisits) {
                  reportJson.visit_plan = ownerRj.visit_plan;
                  reportJson.trip_count = ownerRj.visit_plan.trip_count
                    || ownerRj.visit_plan.visits.length;
                  tookFromOwner = true;
                }
              }
              const hasOwnerCrew = !!(ownerRj.analysis_crew
                && Array.isArray(ownerRj.analysis_crew.roles) && ownerRj.analysis_crew.roles.length);
              if (hasOwnerCrew) {
                const hisRoles = (reportJson.analysis_crew
                  && Array.isArray(reportJson.analysis_crew.roles))
                  ? reportJson.analysis_crew.roles.length : 0;
                if (ownerRj.analysis_crew.roles.length >= hisRoles) {
                  reportJson.analysis_crew = ownerRj.analysis_crew;
                  tookFromOwner = true;
                }
              }
              if (Array.isArray(ownerRj.dv_positions) && ownerRj.dv_positions.length
                && (!Array.isArray(reportJson.dv_positions)
                  || reportJson.dv_positions.length < ownerRj.dv_positions.length)) {
                reportJson.dv_positions = ownerRj.dv_positions;
                tookFromOwner = true;
              }
              if (tookFromOwner) {
                // Не молчим: иначе человек решит, что его правки пропали.
                setTimeout(() => {
                  try {
                    toast('Карточку обновил хозяин отчёта',
                      'Заезды, бригада и ведомость взяты из общего отчёта — они свежее '
                      + 'вашего черновика. Ваши правки текста сохранены.', 'warn');
                  } catch (_) { /* не блокер */ }
                }, 400);
              }
            }
            if (myDraft.estimate_file) estimateFile = myDraft.estimate_file;
            if (myDraft.report_file) reportFile = myDraft.report_file;
            if (myDraft.tkp_file) tkpFile = myDraft.tkp_file;
            if (myDraft.draft_json.work_price != null) workPrice = myDraft.draft_json.work_price;
          }
          // ТО после анализа видит только snapshot в режиме просмотра
          if (isTo && analysisSnapshot && review?.analysis_finalized_at && !review?.is_final) {
            // keep form from snapshot for read of analysis; calc not yet
          }
          // ── Восстановить несохранённое после F5/деплоя (01.12.2026) ────
          // Страховка кладётся в localStorage перед уходом со страницы.
          // Если запрос не успел (перезагрузка, рестарт сервера при деплое,
          // сеть), правки поднимаем поверх загруженного — иначе человек
          // видел пустую карточку и не понимал, куда делось его полчаса.
          if (!isLocked) {
            try { restoreStash(); } catch (_) { /* нет доступа — работаем как есть */ }
          }
          maybeToastAnalysisClosed();
          const openTab = tab;
          if (openTab === 'thread') {
            loadThreadMessages().then(() => rerender());
          } else {
            rerender();
          }
          // ── Досчёт нормы — ПОСЛЕ загрузки данных и отрисовки (23.11.2026) ──
          // Запускать раньше бессмысленно: `reportJson` в этот момент ещё
          // дефолтный, и запрос уходил с пустыми данными. Именно поэтому
          // позиция с видом/способом/объёмом, но без часов, открывалась с
          // «норма не подобрана» — сервер отвечал правильно, но ответ
          // приходил до того, как данные попали в карточку.
          if (!isLocked) {
            try {
              setTimeout(() => { try { backfillMissingNormRows(); } catch (_) {} }, 300);
            } catch (_) { /* не блокер */ }
          }
        }).catch((e) => toast('Ошибка', e.message || 'Сбой', 'err'));
      }
    });

    // Сессия этой карточки: при повторном open() гасим её без чтения чужого DOM.
    _rpActiveTeardown = () => {
      try { stopAutoSave(); } catch (_) { /* ещё не стартовали */ }
      if (blockSaveTimer) { clearTimeout(blockSaveTimer); blockSaveTimer = null; }
      try {
        // Память → база. syncFromDom НЕ зовём: overlay уже могут снимать,
        // а document.getElementById утащил бы чужие поля (баг 03.12).
        if (!isLocked && hasUnsavedChanges()) {
          stashUnsaved();
          saveBlocksSilently({ urgent: true });
        }
      } catch (_) { /* закрываем в любом случае */ }
      try { runCleanup(); } catch (_) { /* ignore */ }
      const mine = overlayRoot;
      overlayRoot = null;
      _rpActiveTeardown = null;
      if (mine && mine.parentNode) {
        try { hideModal(mine); } catch (_) {
          try { hideModal(); } catch (__) { /* уже закрыто */ }
        }
      }
    };
  }

  function renderReportSnippet(rev, estimateFile) {
    if (!rev) return '';
    const rj = parseRj(rev.report_json, 'calc');
    let h = '<div class="rp-review-summary-card' + (rev.decision === 'submit' ? ' submit' : (rev.decision === 'reject' ? ' reject' : '')) + '">';
    h += '<strong>' + (rev.decision === 'submit' ? '✓ Подаём' : (rev.decision === 'reject' ? '✕ Не подаём' : 'Черновик')) + '</strong>';
    if (rev.work_price) h += ' · ' + esc(fmtMoney(reviewWorkPrice(rev).exVat)) + ' (без НДС)';
    h += '</div>';
    h += renderRo('Суть', rj.summary) + renderRo('Риски', rj.risks) + renderRo('Рекомендация', rj.recommendation);
    if (estimateFile) {
      h += '<a class="btn mini" href="' + esc(estimateFile.download_url) + '" target="_blank" rel="noreferrer">Скачать смету</a>';
    }
    return h;
  }

  // Тест-хук: рендер графика заездов без открытия модалки. Нужен, чтобы
  // проверить подписи и разрез трудосуток на реальном report_json в CI
  // (tests/ui-rp-visit-labels.test.js). Поведения не меняет.
  function __renderVisitScheduleForTest(rj) {
    return renderVisitSchedule(rj || {}, false);
  }

  return { open, renderReportSnippet, MISSING_FLAGS, __renderVisitScheduleForTest };
})();
