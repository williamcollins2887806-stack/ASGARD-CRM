/**
 * mimir-stages-ui.js — экраны этапов анализа и просчёта Мимира (C1–C9).
 *
 * Контракт с сервером (src/services/mimir-tender-stages.js):
 *   GET  /api/tkp-quick/sessions/:uid/stage
 *   POST /api/tkp-quick/sessions/:uid/stage           { stage, state, expected_version }
 *   POST /api/tkp-quick/sessions/:uid/stage/answer    { gap_id, text | later | continue_without }
 *   POST /api/tkp-quick/sessions/:uid/stage/patch     { position_id, patch } | { state }
 *
 * Принципы:
 *   • точки входа прежние — карточка реестра и панель канбана; новых меню нет;
 *   • только токены дизайн-системы (стили в mimir-stages.css);
 *   • состояние этапа всегда на сервере: закрыл модалку → вернулся → продолжаешь;
 *   • всё, что показывает Мимир, имеет источник (документ или норма) или честную
 *     пометку «эксперт, нормы нет»;
 *   • клавиатура: Esc закрывает, Tab не уходит за модалку, Enter в поле = действие.
 */
(function () {
  'use strict';

  const STAGE_ORDER = ['intake', 'read', 'clarify', 'dv', 'tech', 'decision', 'done'];
  const CALC_ORDER = ['calc_plan', 'calc_smeta', 'done'];
  const STAGE_LABELS = {
    intake: 'Приём', read: 'Чтение ТЗ', clarify: 'Данные', dv: 'Объёмы',
    tech: 'Технология', decision: 'Решение',
    calc_plan: 'Люди и сроки', calc_smeta: 'Смета', done: 'Итог', nogo: 'Не подаём'
  };

  let _el = null;
  let _state = null;
  let _busy = false;

  // ── утилиты ──────────────────────────────────────────────────────────────
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  /** Число из строки с запятой. Возвращает 0 при мусоре — как в остальном UI. */
  function num(v) {
    const n = Number(String(v == null ? '' : v).replace(',', '.'));
    return Number.isFinite(n) ? n : 0;
  }

  function token() {
    try {
      return localStorage.getItem('asgard_token')
        || sessionStorage.getItem('asgard_token')
        || localStorage.getItem('token')
        || '';
    } catch (_) { return ''; }
  }

  async function api(url, opts) {
    const o = opts || {};
    const headers = Object.assign({ Authorization: 'Bearer ' + token() }, o.headers || {});
    let body = o.body;
    if (body && typeof body === 'object' && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const res = await fetch(url, { method: o.method || 'GET', headers, body });
    let data = null;
    try { data = await res.json(); } catch (_) {}
    if (!res.ok) {
      const err = new Error((data && (data.error || data.message)) || ('HTTP ' + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function toast(title, msg, type) {
    if (window.AsgardUI && window.AsgardUI.toast) {
      return window.AsgardUI.toast(title, msg, type || 'info');
    }
    try { console.log('[MimirStages]', title, msg); } catch (_) {}
  }

  function fmtMoney(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n === 0) return '—';
    return n.toLocaleString('ru-RU') + ' ₽';
  }

  function fmtDate(v) {
    if (!v) return '—';
    try { return new Date(v).toLocaleDateString('ru-RU'); } catch (_) { return '—'; }
  }

  function q(sel, root) {
    return (root || _el.wrap).querySelector(sel);
  }
  function qa(sel, root) {
    return Array.from((root || _el.wrap).querySelectorAll(sel));
  }

  // ── каркас (C0) ──────────────────────────────────────────────────────────
  function railHtml(stage) {
    // В анализе рельс показывает только этапы анализа. Смета и люди/сроки —
    // это просчёт, отдельный запуск после решения «подаём».
    const isCalc = CALC_ORDER.includes(stage);
    const order = isCalc ? CALC_ORDER : STAGE_ORDER;
    const idx = order.indexOf(stage);
    return order.map((s, i) => {
      const cls = i < idx ? 'is-done' : (i === idx ? 'is-now' : '');
      const disabled = i > idx ? 'disabled' : '';
      return `<button type="button" class="mst-step ${cls}" data-goto="${s}" ${disabled}
        title="${esc(STAGE_LABELS[s])}">` +
        `<span class="mst-step__n">${i + 1}</span>${esc(STAGE_LABELS[s])}</button>`;
    }).join('');
  }

  function progressHtml(stage) {
    const isCalc = CALC_ORDER.includes(stage);
    const order = isCalc ? CALC_ORDER : STAGE_ORDER;
    const idx = Math.max(0, order.indexOf(stage));
    const pct = order.length > 1 ? idx / (order.length - 1) : 0;
    const kind = isCalc ? 'Просчёт' : 'Анализ';
    return `<div class="mst-rail__progress">
      <span>${kind} · этап ${idx + 1} из ${order.length} · ${esc(STAGE_LABELS[stage] || stage)}</span>
      <span class="mst-rail__bar"><b style="transform:scaleX(${pct.toFixed(3)})"></b></span>
    </div>`;
  }

  function statusChip(sc) {
    if (!sc) return '';
    if (sc.kind === 'thinking') return `<span class="mst-chip mst-chip--thinking"><i></i>${esc(sc.text)}</span>`;
    if (sc.kind === 'wait') return `<span class="mst-chip mst-chip--wait"><i></i>${esc(sc.text)}</span>`;
    if (sc.kind === 'done') return `<span class="mst-chip mst-chip--done"><i></i>${esc(sc.text)}</span>`;
    return `<span class="mst-chip">${esc(sc.text)}</span>`;
  }

  function shellHtml() {
    const s = _state;
    const sc = s.statusChip;
    return `<div class="mst-overlay" role="dialog" aria-modal="true" aria-labelledby="mstTitle">
      <div class="mst-modal">
        <div class="mst-head">
          <span class="mst-head__icon" aria-hidden="true">✦</span>
          <div class="mst-head__text">
            <h2 class="mst-head__title" id="mstTitle">${esc(s.title || 'Анализ тендера')}</h2>
            <p class="mst-head__sub">${esc(s.subtitle || '')}</p>
          </div>
          <div class="mst-head__meta">
            ${s.manual ? '<span class="mst-chip mst-chip--manual" title="Карточка открыта без ИИ: данные вводите вы">вручную</span>' : ''}
            ${statusChip(sc)}
            <span class="mst-chip" data-timer>0:00</span>
            <button type="button" class="mst-iconbtn mst-iconbtn--chat" data-act="chat"
              title="Спросить Мимира по этому тендеру" aria-label="Чат с Мимиром">💬</button>
            <button type="button" class="mst-iconbtn" data-act="close" title="Закрыть (прогресс сохранится)" aria-label="Закрыть">✕</button>
          </div>
        </div>
        <div class="mst-rail" data-rail>${railHtml(s.stage)}</div>
        ${progressHtml(s.stage)}
        <div class="mst-body">
          <div class="mst-main" data-main></div>
          <aside class="mst-side" data-side>
            <div class="mst-side__head">
              Ход работы
              <span class="mst-foot__spacer"></span>
              <button type="button" class="mst-iconbtn mst-side__toggle" data-act="toggle-side" aria-label="Свернуть панель">⌃</button>
            </div>
            <div class="mst-side__live"><p data-live>Мимир ждёт команды.</p></div>
            <div class="mst-side__meter" data-meter hidden>
              <div class="mst-side__meter-bar"><i data-meter-fill style="width:0%"></i></div>
              <div class="mst-side__meter-meta">
                <span data-meter-pct>0%</span>
                <span data-meter-pos></span>
              </div>
            </div>
            <div class="mst-side__cancel" data-cancel-wrap hidden style="margin:8px 12px 0">
              <button type="button" class="mst-btn mst-btn--ghost mst-btn--sm" data-act="cancel-analyze">
                Отменить анализ
              </button>
            </div>
            <div class="mst-side__log" data-log></div>
          </aside>
        </div>
        <div class="mst-foot">
          <div class="mst-foot__left">
            <button type="button" class="mst-btn mst-btn--ghost" data-act="back">← Назад</button>
            <button type="button" class="mst-btn mst-btn--ghost" data-act="close">Сохранить и позже</button>
          </div>
          <span class="mst-foot__spacer"></span>
          <span class="mst-foot__hint" data-foot-hint></span>
          ${s.extendedHref ? `<a class="mst-foot__ext" href="${esc(s.extendedHref)}" title="Conductor: бригада агентов, 10–60 минут, для крупных контрактов">Расширенный расчёт</a>` : ''}
          <button type="button" class="mst-btn mst-btn--primary" data-act="next" data-main-action>Дальше</button>
        </div>
      </div>
    </div>`;
  }

  // ── C1–C9: содержимое основного блока ────────────────────────────────────
  function documentsHtml(attachments) {
    const list = Array.isArray(attachments) ? attachments : [];
    if (!list.length) {
      return `<div class="mst-warn">Документов нет. Опишите работы текстом — без объёмов Мимир остановится и спросит.</div>`;
    }
    return `<div class="mst-docs">${list.map((d) => {
      // ── Реальное поле, а не выдуманное (дефект 17.11.2026, тендер 2172) ──
      // Сервер отдаёт `text_len` не всегда: в `tkp_quick` документы приходят
      // как `{original_name, text_len}`, а из `/api/mimir/stages` — с полем
      // `text_chars` ИЛИ `ocr_text`. Проверка смотрела ТОЛЬКО `text_len`,
      // которого не было, и у всех семи документов писалось «нет текста»,
      // хотя у шести текст распознан (13 417 символов у ведомости дефектов).
      const chars = Number(
        d.text_len || d.textLength || d.text_chars || d.chars
        || (d.ocr_text ? String(d.ocr_text).length : 0)
        || (d.text ? String(d.text).length : 0)
        || 0
      );
      const hasText = chars > 40;
      const st = hasText ? ['ok', 'текст распознан'] : ['no', 'нет текста'];
      return `<div class="mst-doc">
        <span aria-hidden="true">📄</span>
        <span class="mst-doc__name">${esc(d.original_name || d.filename || d.name || 'документ')}</span>
        <span class="mst-doc__meta">${d.size ? Math.round(Number(d.size) / 1024) + ' KB' : ''}</span>
        <span class="mst-doc__state mst-doc__state--${st[0]}">${st[1]}</span>
      </div>`;
    }).join('')}</div>`;
  }

  function viewIntake() {
    const s = _state;
    // Показываем документы тендера, если через модалку ничего не загружали.
    // У тендера из реестра `attachments` пуст, но документы в базе есть —
    // раньше список выглядел пустым, будто Мимир ничего не получил.
    const docs = (Array.isArray(s.attachments) && s.attachments.length)
      ? s.attachments
      : (Array.isArray(s.documents) ? s.documents : []);
    return `
      <p class="mst-lead">Мимир прочитает техническое задание, документы и историю заказчика, затем покажет объёмы и технологию.
        Если чего-то не хватит — остановится и спросит.</p>
      ${documentsHtml(docs)}
      <div class="mst-upload">
        <button type="button" class="mst-btn mst-btn--ghost" data-act="pick-files">Приложить документы</button>
        <span class="mst-upload__hint">ТЗ, ведомости, сметы, сканы. Word, Excel, PDF, картинки — до 20 файлов</span>
        <input type="file" data-file-input multiple hidden
               accept=".pdf,.doc,.docx,.xls,.xlsx,.txt,.csv,.rtf,.jpg,.jpeg,.png,.webp,.zip,.rar,.7z">
      </div>
      <div data-upload-list class="mst-uploadlist"></div>
      <div class="mst-field">
        <label for="mstTz">Описание работ (дополняет документы, не заменяет)</label>
        <textarea class="mst-textarea" id="mstTz" data-field="tz_text"
          placeholder="Например: промывка двух котлов по 2 м³, отложения кальций, работа в две смены"
          maxlength="100000">${esc(s.tzText || '')}</textarea>
        <p class="mst-hint">До 100 000 символов.</p>
      </div>`;
  }

  /**
   * Этап «Чтение ТЗ» / «Данные»: что реально прочитано.
   *
   * ── Почему переписано (дефект 18.11.2026, жалоба РП) ────────────────────
   * «Почему-то после чтения ТЗ он сразу переключился на объёмы, а не показал
   * пункт 3» (этап «Данные»). И вторая половина той же жалобы: «Очень плохо.
   * Поверхностно. Не вижу, что он изучил тендер».
   *
   * Причина: `viewRead` читал `_state.readDocs`, а это поле НИКТО не
   * заполнял — ни сервер, ни клиент. Поэтому экран всегда показывал либо
   * скелетон, либо «прочитано 0 документов», и этап пролетал незаметно,
   * не давая РП никакой картины разбора.
   *
   * Теперь данные берутся из того, что сервер реально отдаёт в `/stage`:
   *   • `documents` — имена, размер, длина текста, статус OCR;
   *   • `state` — сколько позиций собрано, какие пробелы, что с нормами.
   * Экран показывает ЧЕСТНУЮ картину: какие файлы, сколько символов
   * распознано, что не распознано вовсе, и что из этого вышло.
   */
  function viewRead() {
    // 1. Документы: снимок разбора приоритетнее списка из шапки (там
    //    только имена и размеры, без результата разбора).
    const readDocs = Array.isArray(_state.readDocs) ? _state.readDocs : [];
    const listed = Array.isArray(_state.documents) ? _state.documents : [];
    const docs = readDocs.length ? readDocs : listed;
    const st = _state.state || {};
    const positions = Array.isArray(st.positions) ? st.positions : [];
    const gaps = Array.isArray(st.gaps) ? st.gaps : [];

    if (!docs.length && !positions.length) {
      return `<p class="mst-lead">Читаю ТЗ. Если документов нет — сразу перейду к вопросам.</p>
        <div class="mst-skeleton"><div class="mst-skel" style="width:70%"></div>
        <div class="mst-skel" style="width:92%"></div><div class="mst-skel" style="width:55%"></div></div>`;
    }

    const charsOf = (d) => Number(
      d.text_len || d.text_chars || d.chars
      || (d.ocr_text ? String(d.ocr_text).length : 0)
      || (d.text ? String(d.text).length : 0) || 0
    );
    const withText = docs.filter((d) => charsOf(d) > 40);
    const withoutText = docs.filter((d) => charsOf(d) <= 40);
    const totalChars = docs.reduce((s, d) => s + charsOf(d), 0);
    const kb = (n) => (n >= 1000 ? Math.round(n / 1000) + ' тыс.' : String(n));

    const docRows = docs.map((d) => {
      const chars = charsOf(d);
      const okText = chars > 40;
      const name = d.original_name || d.filename || d.name || 'документ';
      const size = d.size ? Math.round(Number(d.size) / 1024) + ' KB' : '';
      const status = d.ocr_status && d.ocr_status !== 'done'
        ? esc(d.ocr_status)
        : (okText ? 'текст распознан' : 'нет текста');
      return `<div class="mst-readcard">
        <b>${esc(name)}</b>
        ${size ? ` · ${size}` : ''}
        ${okText ? ` · ${kb(chars)} симв.` : ''}
        <span class="mst-status ${okText ? 'mst-status--ok' : 'mst-status--bad'}">${esc(status)}</span>
        ${d.facts ? `<p class="mst-readcard__facts">${esc(d.facts)}</p>` : ''}
      </div>`;
    }).join('');

    // 2. Итог разбора: что из этого вышло — цифры, а не «хорошо/плохо».
    const withVol = positions.filter((p) => Number(p.volume) > 0);
    const withMh = positions.filter((p) => Number(p.mh) > 0);
    const incomplete = st.incomplete === true;
    const expected = Number(st.expected_rows) || 0;

    const outcomes = [];
    if (positions.length) {
      outcomes.push(`позиций в ведомости: <b>${positions.length}</b>`
        + (withVol.length < positions.length
          ? ` (без объёма ${positions.length - withVol.length})` : ''));
    }
    if (withMh.length) {
      outcomes.push(`с нормой: <b>${withMh.length}</b> из ${positions.length}`);
    }
    if (incomplete) {
      outcomes.push(`<span class="mst-warn-inline">разбор неполный`
        + (expected ? ` (ориентир ~${expected})` : '') + `</span>`);
    }
    const unresolved = gaps.filter((g) => !g.resolved);
    if (unresolved.length) {
      outcomes.push(`вопросов без ответа: <b>${unresolved.length}</b>`);
    }

    return `<p class="mst-lead">Мимир прочитал <b>${docs.length}</b> документ(ов)`
      + (totalChars ? `, ${kb(totalChars)} символов текста` : '')
      + `. Ниже — что распознано и что из этого собрано.</p>
      ${withoutText.length ? `<div class="mst-warn" style="margin-bottom:10px">
        Без текста: <b>${withoutText.length}</b> — по ним разбор не шёл.
        Это сканы без распознавания или архивы. Приложите текстовый PDF/DOCX
        или опишите объёмы словами.
      </div>` : ''}
      <div class="mst-readlist">${docRows}</div>
      ${outcomes.length ? `<div class="mst-block" style="margin-top:12px">
        <h3 class="mst-block__title">Что получилось</h3>
        <p class="mst-hint" style="margin:0">${outcomes.join(' · ')}</p>
      </div>` : ''}`;
  }

  function viewClarify() {
    const gaps = (_state.state && _state.state.gaps) || [];
    if (!gaps.length) {
      return `<div class="mst-empty"><b>Всё есть</b>Можно переходить к объёмам.</div>`;
    }
    const items = gaps.map((g) => {
      const cls = ['mst-gap'];
      if (!g.blocking) cls.push('is-optional');
      if (g.resolved) cls.push('is-resolved');
      return `<div class="${cls.join(' ')}" data-gap="${esc(g.id)}">
        <div class="mst-gap__head">
          <span aria-hidden="true">${g.blocking ? '⚠' : 'ℹ'}</span>
          <span class="mst-gap__title">${esc(g.label)}</span>
          <span class="mst-gap__tag">${g.blocking ? 'обязательно' : 'необязательно'}</span>
        </div>
        <p class="mst-gap__why">${esc(g.why || '')}</p>
        ${g.resolved
          ? `<div class="mst-gap__answer">${g.waived ? 'Продолжаем без этого — уйдёт в риски' : 'Ответ: ' + esc(g.answer || '')}</div>`
          : `<textarea class="mst-textarea" data-gap-input="${esc(g.id)}"
               placeholder="${esc(g.hint || 'Ваш ответ...')}" style="min-height:58px"></textarea>
             <div class="mst-gap__actions">
               <button type="button" class="mst-btn mst-btn--primary mst-btn--sm" data-act="answer-gap" data-gap="${esc(g.id)}">Ответить</button>
               <button type="button" class="mst-btn mst-btn--ghost mst-btn--sm" data-act="later-gap" data-gap="${esc(g.id)}">Позже</button>
               ${g.blocking ? '' : `<button type="button" class="mst-btn mst-btn--ghost mst-btn--sm" data-act="waive-gap" data-gap="${esc(g.id)}">Продолжить без этого</button>`}
             </div>`}
      </div>`;
    }).join('');
    const blocking = gaps.filter((g) => g.blocking && !g.resolved).length;
    return `<p class="mst-lead">Мимир остановился: не хватает данных. Закройте обязательные пункты —
      остальные можно пропустить, они уйдут в риски.</p>
      ${blocking ? `<div class="mst-warn">Осталось обязательных: <b>${blocking}</b></div>` : ''}
      <div class="mst-gaps" style="margin-top:10px">${items}</div>`;
  }

  /** Блок заездов без денег — на этапе объёмов и решения. */
  function visitsBlockHtml() {
    const st = _state.state || {};
    const vp = st.visit_plan || null;
    const visits = (vp && Array.isArray(vp.visits)) ? vp.visits
      : (Array.isArray(st.visits) ? st.visits : []);
    if (!vp && !visits.length) {
      return `<div class="mst-block" style="margin-top:12px" id="mst-visits">
        <h3 class="mst-block__title">График заездов</h3>
        <p class="mst-hint" style="margin:0 0 8px">
          Заездов пока нет. От их числа зависят дорога и мобилизация в просчёте.
          Если работа идёт одним периодом — заведите один.
        </p>
        <button type="button" class="rp-visit-add-empty" data-act="visit-add">
          + Добавить заезд
        </button>
      </div>`;
    }
    const mode = (vp && vp.mode) || st.visit_mode || 'unknown';
    const trip = (vp && vp.trip_count) || st.trip_count || visits.length || 1;
    const modeLabel = mode === 'continuous' ? 'один непрерывный заезд'
      : (mode === 'visits' ? (trip + ' заезд(ов)') : 'режим не подтверждён');

    // ── Полные даты вместо обрезанного огрызка (дефект 17.11.2026) ────────
    // Было: `esc([v.period_start, v.period_end].join(' — '))` — если дата
    // хранилась ISO-строкой с временем, в карточку попадало «2027-04-0…».
    // РП видел обрубок и не понимал, КОГДА заезд. Приводим к ДД.ММ.ГГГГ.
    const fmtD = (s) => {
      const str = String(s || '').slice(0, 10);
      const m = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      return m ? (m[3] + '.' + m[2] + '.' + m[1]) : str;
    };
    // Окно дат: из заездов, иначе из schedule верхнего уровня.
    const allStart = visits.map((v) => v.period_start).filter(Boolean).sort()[0] || st.period_start || null;
    const allEnd = visits.map((v) => v.period_end).filter(Boolean).sort().slice(-1)[0] || st.period_end || null;
    const windowLine = (allStart || allEnd)
      ? `<p class="mst-hint" style="margin:0 0 8px">Окно работ: <b>с ${esc(fmtD(allStart) || '—')} по ${esc(fmtD(allEnd) || '—')}</b>`
        + (st.schedule_days ? ` · ${esc(String(st.schedule_days))} календарных дней` : '')
        + '</p>'
      : '<p class="mst-hint" style="margin:0 0 8px">Даты работ не определены — уточните период остановки у заказчика.</p>';

    // ── Полосы по месяцам, а не карточки (требование РП 18.11.2026) ───────
    // «Не информативный: я не вижу сверху весь год, а только 1 месяц.
    // Проверь как выглядит график Ганта в CRM и сделай так же».
    //
    // Было: список карточек «Заезд 1 · 05.07.2027 — 12.08.2027 · 2 поз.».
    // Из него не видно, что работы — короткий отрезок года. Стало: та же
    // годовая ось, что в карточке РП (12 месяцев), с полосами заездов.
    // Данные не меняются — только представление.
    const monthKey = (iso) => String(iso || '').slice(0, 7);
    const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн',
      'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
    const monthLabel = (key) => {
      const [y, m] = key.split('-').map(Number);
      return MONTHS_SHORT[m - 1] + ' ' + String(y).slice(2);
    };
    // Ось — весь год первого заезда: 12 колонок.
    const axis = (() => {
      const first = visits.map((v) => monthKey(v.period_start)).filter(Boolean).sort()[0];
      if (!first) return [];
      const year = first.slice(0, 4);
      return Array.from({ length: 12 }, (_, i) => year + '-' + String(i + 1).padStart(2, '0'));
    })();

    const nowKey = (() => {
      const d = new Date();
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    })();

    const bars = visits.slice(0, 12).map((v, i) => {
      const nPos = Array.isArray(v.position_ids) ? v.position_ids.length
        : (Array.isArray(v.positions) ? v.positions.length : 0);
      const s = monthKey(v.period_start);
      const e = monthKey(v.period_end) || s;
      const si = axis.indexOf(s);
      const ei = axis.indexOf(e);
      const from = si < 0 ? 0 : si;
      const to = ei < 0 ? (si < 0 ? 0 : axis.length - 1) : ei;
      const span = Math.max(1, Math.min(axis.length - from, to - from + 1));
      const dates = (v.period_start || v.period_end)
        ? (fmtD(v.period_start) || '—') + ' — ' + (fmtD(v.period_end) || '—')
        : '';
      // ── Даты заезда правятся здесь, а не через prompt (01.12.2026) ────
      // Раньше «+ заезд» и правка периода звали window.prompt: страница
      // блокировалась, календаря не было, формат ДД.ММ.ГГГГ надо было
      // помнить. Теперь два поля даты прямо в строке заезда — тот же
      // паттерн, что в карточке РП.
      return `<div class="mst-readcard" style="display:block">
        <div style="display:flex;gap:8px;align-items:baseline;flex-wrap:wrap">
          <b>${esc(v.label || ('Заезд ' + (i + 1)))}</b>
          <span class="mst-visit-dates">
            <input type="date" class="mst-inp mst-inp--date" data-visit-start="${i}"
              value="${esc(String(v.period_start || '').slice(0, 10))}" aria-label="Начало заезда">
            <span class="mst-dim">—</span>
            <input type="date" class="mst-inp mst-inp--date" data-visit-end="${i}"
              value="${esc(String(v.period_end || '').slice(0, 10))}" aria-label="Конец заезда">
          </span>
          <button type="button" class="mst-iconbtn" data-act="visit-del" data-visit-idx="${i}"
            title="Удалить заезд">×</button>
          ${nPos ? ` · ${nPos} поз.` : ''}
          ${v.work_days ? ` · ~${esc(String(v.work_days))} трудосут.` : ''}
          ${v.people_peak ? ` · до ${esc(String(v.people_peak))} чел.` : ''}
        </div>
        ${axis.length ? `<div style="display:grid;grid-template-columns:repeat(${axis.length},1fr);gap:0;margin-top:6px">
          <div style="grid-column:${from + 1} / span ${span};height:16px;border-radius:4px;
            background:color-mix(in srgb, var(--gold) 70%, transparent)"
            title="${esc(dates || '')}"></div>
        </div>` : ''}
      </div>`;
    }).join('');

    return `<div class="mst-block" style="margin-top:12px">
      <h3 class="mst-block__title">График заездов · ${esc(modeLabel)}</h3>
      ${windowLine}
      ${axis.length ? `<div style="display:flex;gap:0;margin:0 0 4px">
        ${axis.map((k) => `<span style="flex:1 1 0;text-align:center;font-size:9.5px;
          padding:0 1px;border-left:1px dashed var(--brd-m);
          ${k === nowKey ? 'color:var(--gold);font-weight:700' : 'color:var(--t3)'}">${esc(monthLabel(k))}</span>`).join('')}
      </div>` : ''}
      <p class="mst-hint" style="margin:0 0 8px">Периоды ВОР — подписи внутри заезда.
        «Трудосутки» — работа бригад на объекте, не календарь кампании: при нескольких
        заездах они делятся между выездами. Деньги и смета здесь не считаются.</p>
      ${bars || '<span class="mst-hint">Заезды ещё не собраны</span>'}
      ${(vp && vp.unconfirmed) ? '<div class="mst-warn" style="margin-top:8px">Режим заездов не подтверждён — уточните перед просчётом.</div>' : ''}
    </div>`;
  }

  /**
   * МТР: перечень с ценами и правкой РП.
   *
   * ── Почему редактируемая (требование РП 15.11.2026) ─────────────────────
   * «РП должен иметь возможность сам добавить МТР или удалить, поменять
   * название, количество. Если МТР на складе нет — закупаем, цены ИИ ставит
   * примерные, а РП их корректирует».
   *
   * Поэтому здесь: количество и цена — поля прямо в таблице; цена обязательна
   * для закупки; удаление помечает строку (`removed_by_rp`), чтобы пересборка
   * МТР её не вернула; добавление — отдельная строка.
   */
  function mtrBlockHtml() {
    const st = _state.state || {};
    const all = Array.isArray(st.mtr_suggestions) ? st.mtr_suggestions
      : (Array.isArray(st.mtr) ? st.mtr : []);
    const mtr = all.filter((m) => !m.removed_by_rp);
    // Виден и при пустом перечне: иначе МТР нельзя завести с нуля.
    const emptyMtr = mtr.length === 0;

    const isWh = (m) => String(m.source || '') === 'warehouse';
    const isPpe = (m) => String(m.kind || '') === 'ppe';
    const isConsumable = (m) => String(m.kind || '') === 'consumable';

    // ── Две группы вместо одной свалки (требование РП 18.11.2026) ────────
    // «Зачем в МТР расходники, перчатки, форсунки и шланги. МТР это
    // оборудование. Вода и ветошь это не МТР». Оборудование идёт в закупку
    // и аренду, материалы — в расходы, СИЗ — отдельно. РП должен видеть
    // это разделение, а не разбирать плоский список вручную.
    const equipment = mtr.filter((m) => !isPpe(m) && !isConsumable(m));
    const materials = mtr.filter((m) => isConsumable(m));
    const ppe = mtr.filter((m) => isPpe(m));

    const noPrice = mtr.filter((m) => !isWh(m) && !(Number(m.price) > 0));
    // Нулевое количество — это не «1», а пробел: модель не дала цифру.
    const noQty = mtr.filter((m) => !(Number(m.qty) > 0));

    const rowHtml = (m, i) => {
      const wh = isWh(m);
      const qtyBad = !(Number(m.qty) > 0);
      return `<tr data-mtr-row="${esc(String(m.id || m.name || i))}">
        <td><input class="mst-inp mst-inp--name" data-mtr-f="name"
             value="${esc(m.name || m.equipment || '')}" title="Название"></td>
        <td class="mst-num"><input class="mst-inp mst-inp--num ${qtyBad ? 'is-bad' : ''}" data-mtr-f="qty"
             type="number" step="any" min="0" value="${esc(String(m.qty == null ? '' : m.qty))}"
             placeholder="кол-во" title="${qtyBad
               ? esc(m.gap || 'Количество не определено — впишите')
               : (m.partial ? esc(m.gap || 'Часть позиций без объёма') : 'Количество')}"></td>
        <td class="mst-dim">${esc(m.unit || 'шт')}</td>
        <td class="mst-num"><input class="mst-inp mst-inp--num ${(!wh && !(Number(m.price) > 0)) ? 'is-bad' : ''}"
             data-mtr-f="price" type="number" step="any" min="0"
             value="${esc(String(m.price == null ? '' : m.price))}"
             placeholder="${wh ? 'склад' : 'цена ₽'}"
             ${wh ? 'readonly title="Позиция со склада — цена не требуется"' : ''}></td>
        <td class="mst-dim">${esc(m.unit_price_note || (wh ? 'со склада'
          : (m.price_confirmed ? 'цена подтверждена'
            : (m.price_source === 'hint' ? 'ориентир'
              : (m.source === 'rent' ? 'аренда'
                : (m.source === 'purchase' ? 'закупка'
                  : (m.source === 'doc' ? 'из документа' : (m.source || '—'))))))))}</td>
        <td class="mst-act"><button class="mst-iconbtn" data-mtr-del="${esc(String(m.id || m.name || i))}"
             title="Удалить из перечня">×</button></td>
      </tr>`;
    };

    const table = (list, from) => `<div class="mst-tablewrap">
        <table class="mst-table">
          <thead><tr>
            <th>Наименование</th><th class="mst-num">Кол-во</th><th>Ед.</th>
            <th class="mst-num">Цена</th><th>Источник</th><th></th>
          </tr></thead>
          <tbody>${list.map((m, i) => rowHtml(m, from + i)).join('')}</tbody>
        </table>
      </div>`;

    return `<div class="mst-block" style="margin-top:12px" id="mst-mtr">
      <h3 class="mst-block__title">МТР · ${mtr.length}
        ${noPrice.length ? `<span class="mst-badge mst-badge--warn">без цены: ${noPrice.length}</span>` : ''}
        ${noQty.length ? `<span class="mst-badge mst-badge--warn">без количества: ${noQty.length}</span>` : ''}
      </h3>
      <p class="mst-hint" style="margin:0 0 10px">
        ${emptyMtr
          ? 'Перечень пуст — добавьте позиции руками. Склад подтянется после заполнения объёмов.'
          : 'Оборудование и оснастка — в закупку и аренду. Материалы и СИЗ — отдельно, '
            + 'они не техника. Количество и цену правьте прямо здесь, затем «Сохранить МТР».'}
      </p>

      <h4 class="mst-block__sub">Оборудование и оснастка · ${equipment.length}</h4>
      ${equipment.length ? table(equipment, 0)
        : '<p class="mst-hint">Оборудования нет — есть только материалы и СИЗ.</p>'}

      ${materials.length ? `<h4 class="mst-block__sub">Материалы · ${materials.length}</h4>`
        + table(materials, equipment.length) : ''}

      ${ppe.length ? `<h4 class="mst-block__sub">СИЗ · ${ppe.length}</h4>`
        + table(ppe, equipment.length + materials.length) : ''}

      <div class="mst-mtrfoot">
        <button class="mst-btn mst-btn--ghost" id="mst-mtr-add">+ Добавить позицию</button>
        <button class="mst-btn" id="mst-mtr-save">Сохранить МТР</button>
        <span class="mst-hint" id="mst-mtr-msg"></span>
      </div>
      ${noPrice.length ? `<div class="mst-warn" style="margin-top:8px">
        Без цены: ${noPrice.slice(0, 6).map((m) => esc(m.name)).join(', ')}${noPrice.length > 6 ? ' и ещё ' + (noPrice.length - 6) : ''}.
        Заполните цену закупки — иначе себестоимость занижена.
      </div>` : ''}
      ${noQty.length ? `<div class="mst-warn" style="margin-top:8px">
        Без количества: ${noQty.slice(0, 6).map((m) => esc(m.name)).join(', ')}${noQty.length > 6 ? ' и ещё ' + (noQty.length - 6) : ''}.
        Количество не подставлено даже как «1» — впишите фактическую потребность,
        иначе себестоимость будет выдуманной.
      </div>` : ''}
    </div>`;
  }

  /** Сохранение МТР: собираем строки из таблицы и шлём replace. */
  async function saveMtrFromTable() {
    const host = document.getElementById('mst-mtr');
    if (!host) return;
    const msg = host.querySelector('#mst-mtr-msg');
    const rows = [...host.querySelectorAll('tr[data-mtr-row]')];
    const num = (v) => { const n = Number(String(v).replace(',', '.')); return Number.isFinite(n) ? n : 0; };
    const items = rows.map((tr) => {
      const f = (k) => {
        const el = tr.querySelector('[data-mtr-f="' + k + '"]');
        return el ? el.value : '';
      };
      const qtyRaw = String(f('qty') || '').trim();
      const priceRaw = String(f('price') || '').trim();
      // ── Пустое поле — это НЕ ноль (18.11.2026) ────────────────────────
      // Раньше `num('')` давал 0, и стёртое РП количество записывалось как
      // ноль: строка выглядела заполненной, но потребности не имела.
      // Теперь пусто → null, и сервер видит честный пробел.
      return {
        name: f('name').trim(),
        qty: qtyRaw === '' ? null : num(qtyRaw),
        price: priceRaw === '' ? null : num(priceRaw)
      };
    }).filter((r) => r.name);

    if (msg) { msg.textContent = 'Сохраняю…'; msg.className = 'mst-hint'; }
    try {
      // Берём нетронутые строки (склад, note, source) из состояния — replace
      // прислал бы только поля таблицы и потерял служебные.
      const all = Array.isArray(_state.state.mtr_suggestions) ? _state.state.mtr_suggestions : [];
      const byName = new Map(all.map((m) => [String(m.name || m.equipment || ''), m]));
      const merged = items.map((it) => Object.assign({}, byName.get(it.name) || {}, it));

      const r = await api('/api/tkp-quick/sessions/' + encodeURIComponent(_state.uid) + '/mtr', {
        method: 'POST', body: { action: 'replace', items: merged }
      });
      if (msg) {
        msg.textContent = r.prices_ok
          ? 'Сохранено: ' + r.total + ' позиций, все цены заполнены.'
          : 'Сохранено, но у ' + r.missing_prices + ' позиций нет цены — анализ не закроется.';
        msg.className = r.prices_ok ? 'mst-hint mst-hint--ok' : 'mst-hint mst-hint--bad';
      }
      await reload();
    } catch (e) {
      if (msg) { msg.textContent = 'Не сохранилось: ' + (e.message || e); msg.className = 'mst-hint mst-hint--bad'; }
    }
  }


  function viewDv() {
    const positions = (_state.state && _state.state.positions) || [];

    // ── Позиции без объёма: запрос, а не молчание (14.11.2026) ──────────────
    // Когда объёма действительно нет (проверено парсером смет и добором
    // геометрии из цитаты), РП должен получить готовый запрос: кому писать,
    // что спрашивать и в каком виде ответить. Без этого он закрывает
    // анализ вслепую либо тратит время на выяснение.
    const noVol = positions.filter((p) => !(Number(p.volume) > 0) && !p.is_labor_input);    let volumeAsk = '';
    if (noVol.length) {
      const items = noVol.slice(0, 30);
      const more = noVol.length > 30 ? `\n… и ещё ${noVol.length - 30}` : '';
      // Текст запроса для ТО: то, что можно скопировать и отправить.
      const askLines = items.map((p, i) => {
        const need = (p.norm && p.norm.error) ? ` — ${p.norm.error}` : '';
        const u = p.unit ? ` (${p.unit})` : '';
        return `${i + 1}. ${p.name}${u}${need}`;
      });
      const draft = `Прошу уточнить объёмы по тендеру для расчёта:\n\n`
        + askLines.join('\n') + more
        + '\n\nНужны: количество и единица измерения по каждой позиции. '
        + 'Если есть ведомость объёмов или паспорт оборудования — пришлите файлом.';
      volumeAsk = `
        <div class="mst-volask" data-volask-root>
          <div class="mst-volask__head">
            <b>Не хватает объёмов: ${noVol.length} из ${positions.length}</b>
            <span>В документах объёма у этих позиций нет — норма не считается,
            срок и цена будут неполными.</span>
          </div>
          <ul class="mst-volask__list">
            ${items.map((p) => `<li><b>${esc(String(p.name).slice(0, 80))}</b>`
              + (p.unit ? ` <i>${esc(p.unit)}</i>` : '')
              + (p.norm && p.norm.error ? `<span class="mst-volask__why">${esc(p.norm.error)}</span>` : '')
              + `</li>`).join('')}
            ${noVol.length > 30 ? `<li class="is-dim">… и ещё ${noVol.length - 30}</li>` : ''}
          </ul>
          <details class="mst-volask__draft">
            <summary>Готовый запрос для ТО / заказчика</summary>
            <textarea data-volask-draft rows="8">${esc(draft)}</textarea>
            <div class="mst-volask__acts">
              <button type="button" class="mst-btn mst-btn--sm" data-act="volask-copy">Скопировать</button>
              <button type="button" class="mst-btn mst-btn--sm mst-btn--primary" data-act="volask-email">Отправить ТО на почту</button>
            </div>
            <div class="mst-volask__hint" data-volask-msg></div>
          </details>
          <div class="mst-volask__acts">
            <button type="button" class="mst-btn mst-btn--sm mst-btn--primary" data-act="volask-fill">Вписать объёмы вручную</button>
            <button type="button" class="mst-btn mst-btn--ghost mst-btn--sm" data-act="volask-file">Приложить файл от ТО</button>
          </div>
        </div>`;
    }

    // ── Экспертные нормы для непокрытых позиций ────────────────────────────
    // Дефект 16.11.2026 (тендер 2168, жалоба РП): часть позиций не считается,
    // потому что в справочнике `work_norm_rates` нет нормы под их единицу —
    // например для демонтажа металлоконструкций есть только «шт/смену», а в
    // ведомости объём в тоннах. Endpoint `POST /stage/expert-norms` умеет
    // подобрать норму веб-поиском по ЕНиР/ГЭСН, но кнопки в интерфейсе не
    // было — РП не мог её вызвать и закрывал анализ с пробелами.
    //
    // Норма от эксперта — ЧЕРНОВИК: она сохраняется с пометкой «требует
    // подтверждения РП» и не попадает в смету, пока её не подтвердят.
    const uncovered = positions.filter((p) => {
      if (Number(p.mh) > 0) return false;
      const err = String((p.norm && p.norm.error) || '');
      // Именно «нет нормы / не подходит единица», а не «нет объёма»:
      // объём добирается выше, а норма — здесь.
      return /нет нормы|не подходит|не применима|экспертн/i.test(err);
    });
    let expertBlock = '';
    if (uncovered.length) {
      expertBlock = `
        <div class="mst-volask" data-expert-root>
          <div class="mst-volask__head">
            <b>Подобрать нормы расчётом: ${uncovered.length}</b>
            <span>В справочнике нет нормы под эти работы (например, демонтаж
            задан в тоннах, а норма — в штуках). Мимир найдёт норму по
            ЕНиР/ГЭСН и предложит. Применяется только после вашего подтверждения.</span>
          </div>
          <ul class="mst-volask__list">
            ${uncovered.slice(0, 12).map((p) => `<li><b>${esc(String(p.name).slice(0, 80))}</b>`
              + (p.unit ? ` <i>${esc(p.unit)}</i>` : '')
              + (p.norm && p.norm.error ? `<span class="mst-volask__why">${esc(p.norm.error)}</span>` : '')
              + `</li>`).join('')}
            ${uncovered.length > 12 ? `<li class="is-dim">… и ещё ${uncovered.length - 12}</li>` : ''}
          </ul>
          <div class="mst-volask__acts">
            <button type="button" class="mst-btn mst-btn--sm mst-btn--primary" data-act="expert-norms">
              Подобрать нормы (ИИ + веб-поиск)
            </button>
          </div>
          <div data-expert-list></div>
          <div class="mst-volask__hint" data-expert-msg></div>
        </div>`;
    }

    // ── Дозаполнение объёмов словами или файлом ────────────────────────────
    // Когда в документах нет объёмов (колонка пуста), РП оставался один на
    // один с пустой таблицей. Здесь он пишет словами или прикладывает файл,
    // Мимир пересобирает ведомость, а существующие правки не теряются.
    const refineBlock = `
      <div class="mst-refine" data-refine-root>
        <div class="mst-refine__head">
          <b>Объёмов не хватает?</b>
          <span>Опишите словами или приложите файл — Мимир допишет объёмы, не тронув ваши правки.</span>
        </div>
        <textarea class="mst-refine__input" data-refine-text rows="2"
          placeholder="Например: 12 ПГХ в машинном зале №1, 5487 трубок, длина 3000 мм, Ø57. Работы в остановку."></textarea>
        <div class="mst-refine__acts">
          <button type="button" class="mst-btn mst-btn--sm" data-act="refine-send">Дополнить ведомость</button>
          <button type="button" class="mst-btn mst-btn--ghost mst-btn--sm" data-act="refine-file">Приложить файл</button>
          <input type="file" data-refine-input hidden accept=".pdf,.docx,.doc,.xlsx,.xls,.csv,.txt">
          <span class="mst-refine__msg" data-refine-msg></span>
        </div>
      </div>`;

    if (!positions.length) {
      return `<div class="mst-empty"><b>Позиций пока нет</b>Запустите анализ — Мимир заполнит ведомость объёмов.
        ${_state.manual
          ? 'Карточка открыта без ИИ — впишите объёмы сами. Метод и норма подтянутся из справочника.'
          : ''}
        Можно добавить позицию вручную или описать объёмы словами ниже.</div>
        ${refineBlock}
        <div class="mst-row" style="margin-top:12px">
          <button type="button" class="mst-btn" data-act="add-position">Добавить позицию</button>
        </div>
        ${crewBlockHtml()}
        ${visitsBlockHtml()}
        ${mtrBlockHtml()}`;
    }
    const rows = positions.map((p) => {
      const cls = [p.approved ? 'is-approved' : '', p.needs_classification ? 'is-blocked' : ''].join(' ');
      const status = p.needs_classification
        ? `<span class="mst-status mst-status--bad" title="${esc((p.problems || []).join('; '))}">нужен метод</span>`
        : (p.tech_status === 'rp'
          ? `<span class="mst-status mst-status--rp">правка РП</span>`
          : `<span class="mst-status mst-status--ok">${p.approved ? 'согласовано' : 'проверено'}</span>`);
      // Ячейки в режиме просмотра, но по клику превращаются в поля: так таблица
      // остаётся читаемой, пока её не начали править.
      return `<tr class="${cls}" data-pos="${esc(p.id)}">
        <td class="mst-table__name">
          <input class="mst-inline-text" data-pos-field="name" value="${esc(p.name || '')}" aria-label="Название позиции">
        </td>
        <td class="mst-table__src">${esc((p.objects || []).map((o) => o.tag).filter(Boolean).join(', ') || '—')}</td>
        <td class="mst-table__num"><input class="mst-inline-num" data-pos-field="volume"
           value="${p.volume != null ? p.volume : ''}" inputmode="decimal" aria-label="Объём"></td>
        <td><input class="mst-inline-text mst-inline-text--short" data-pos-field="unit"
             value="${esc(p.unit || '')}" aria-label="Единица"></td>
        <td>
          <select class="mst-select mst-select--inline" data-pos-field="method" aria-label="Метод">
            ${methodOptions(p.category_code, p.method_code)}
          </select>
        </td>
        <td>
          <select class="mst-select mst-select--inline" data-pos-field="fouling" aria-label="Отложения">
            <option value="">—</option>
            <option value="light" ${p.fouling === 'light' ? 'selected' : ''}>лёгкие</option>
            <option value="medium" ${p.fouling === 'medium' ? 'selected' : ''}>средние</option>
            <option value="heavy" ${p.fouling === 'heavy' ? 'selected' : ''}>тяжёлые</option>
          </select>
        </td>
        <!-- ── Норма, сутки, люди (требование РП 18.11.2026) ──────────────
             «Почему я не вижу норму выработки, сколько нужно чел·час, бригада
             и т.д. Сколько персонала, как дальше делать просчёт, если на
             анализе я не могу редактировать бригаду». Раньше эти цифры жили
             только на этапе «Технология», куда РП ещё не дошёл.

             Всё три поля РЕДАКТИРУЕМЫЕ:
               • чел·ч — из нормы; правка уходит в norm_override;
               • сутки — из нормы; правка пересчитывает срок;
               • бригада — люди на позицию; правка пересчитывает состав. -->
        <td class="mst-table__num">
          <input class="mst-inline-num" data-pos-field="mh_input"
            value="${p.mh != null ? Math.round(Number(p.mh) * 100) / 100 : ''}"
            inputmode="decimal" aria-label="Трудоёмкость, чел·ч"
            title="${p.mh != null ? 'Чел·ч по норме. Можно поправить — своя норма важнее справочника' : 'Норма не посчитана — впишите чел·ч вручную'}">
        </td>
        <td class="mst-table__num">
          <input class="mst-inline-num" data-pos-field="days_input"
            value="${p.days != null ? Math.round(Number(p.days) * 100) / 100 : ''}"
            inputmode="decimal" aria-label="Суток на позицию"
            title="Суток на позицию. Пусто = взять из нормы">
        </td>
        <td class="mst-table__num">
          <input class="mst-inline-num" data-pos-field="people"
            value="${p.people != null ? p.people : ''}"
            inputmode="numeric" aria-label="Человек на позиции"
            title="Сколько человек работает на этой позиции (состав звена)">
        </td>
        <td class="mst-table__tech">
          <textarea class="mst-inline-text" data-pos-field="tech_equip" rows="1"
            aria-label="Технология">${esc(p.tech_equip || '')}</textarea>
        </td>
        <td class="mst-table__src" title="${esc((p.source_ref && (p.source_ref.fragment || p.source_ref.document)) || '')}">
          ${esc((p.source_ref && (p.source_ref.document || p.source_ref.fragment)) || '—')}</td>
        <td class="mst-table__acts">
          ${status}
          <div class="mst-rowacts">
            <button type="button" class="mst-iconbtn mst-iconbtn--sm" data-act="approve-pos"
              data-pos="${esc(p.id)}" title="${p.approved ? 'Снять согласование' : 'Согласовать'}">
              ${p.approved ? '↺' : '✓'}</button>
            <button type="button" class="mst-iconbtn mst-iconbtn--sm mst-iconbtn--danger" data-act="delete-pos"
              data-pos="${esc(p.id)}" title="Удалить позицию">✕</button>
          </div>
        </td>
      </tr>`;
    }).join('');

    const blocked = positions.filter((p) => p.needs_classification).length;
    const approved = positions.filter((p) => p.approved).length;
    return `<p class="mst-lead">Ведомость объёмов — как строки сметы. Меняйте объём, единицу, метод и технологию
      прямо в таблице: сохраняется сразу. Каждую строку можно согласовать отдельно.</p>
      <div class="mst-summary">
        <div class="mst-metric"><div class="mst-metric__label">Позиций</div>
          <div class="mst-metric__value">${positions.length}</div></div>
        <div class="mst-metric mst-metric--gold"><div class="mst-metric__label">Согласовано</div>
          <div class="mst-metric__value">${approved} / ${positions.length}</div></div>
        ${blocked ? `<div class="mst-metric mst-metric--warn"><div class="mst-metric__label">Без метода</div>
          <div class="mst-metric__value">${blocked}</div></div>` : ''}
      </div>
      ${blocked ? `<div class="mst-warn">Позиций без метода: <b>${blocked}</b>. Выберите метод в колонке «Метод», иначе расчёт по ним не пойдёт.</div>` : ''}
      <div class="mst-tablewrap" style="margin-top:10px">
        <table class="mst-table mst-table--dv">
          <thead><tr>
            <th>Позиция</th><th>Аппараты</th><th>Объём</th><th>Ед.</th>
            <th>Метод</th><th>Отложения</th><th>Чел·ч</th><th>Сутки</th><th>Люди</th>
            <th>Технология</th><th>Источник</th><th>Статус</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <p class="mst-hint" style="margin-top:6px">
        «Чел·ч», «Сутки» и «Люди» приходят из справочника норм. Поправили — своя норма
        важнее справочника, и она уходит в пересчёт («Пересчитать всё»).
      </p>
      <div class="mst-row" style="margin-top:10px">
        <button type="button" class="mst-btn mst-btn--ghost mst-btn--sm" data-act="add-position">Добавить позицию</button>
        <button type="button" class="mst-btn mst-btn--ghost mst-btn--sm" data-act="approve-all">Согласовать все проверенные</button>
        <button type="button" class="mst-btn mst-btn--sm mst-btn--recalc" data-act="recalc-all"
          title="Пересчитать нормы, людей, срок по графику и МТР по текущим объёмам. Разбор документов заново НЕ запускается.">
          Пересчитать всё
        </button>
      </div>
      <div class="mst-recalc-msg" data-recalc-msg></div>
      ${crewBlockHtml()}
      ${volumeAsk}
      ${expertBlock}
      ${refineBlock}
      ${visitsBlockHtml()}
      ${mtrBlockHtml()}`;
  }

  /**
   * Бригада рядом с ДВ — до просчёта (требование РП 18.11.2026).
   *
   * «Бригаду хочу видеть на анализе и до просчёта иметь возможность рядом
   * с ДВ, меняя значения, поправить и бригаду. Например, после анализа
   * Мимир накидал список и количество людей относительно общего количества
   * ч/часов. Но ИТР и мастера не учитываются — они не работают и не
   * закрывают ч/часы. Далее я убираю слесаря — система говорит, что бригада
   * не успеет. Меняю смены на 2 — срок уменьшается, люди растут».
   *
   * ── Что считается здесь и что на сервере ──────────────────────────────
   * Здесь: срок и вердикт «успеваем» — локально, чтобы поле не дёргалось
   * и РП сразу видел последствия правки. Ставки и деньги — НЕ здесь:
   * они появляются только в просчёте (это и просил РП: «ставки им уже на
   * просчёте присваиваются»).
   */
  function crewBlockHtml() {
    const st = _state.state || {};
    const crew = st.crew && typeof st.crew === 'object' ? st.crew : null;
    const positions = Array.isArray(st.positions) ? st.positions : [];
    // Блок виден и при нуле позиций: в ручном режиме бригаду заводят до объёмов.
    const emptyDv = positions.length === 0;

    const ui = window.AsgardTechPlanUI;
    if (!ui || typeof ui.previewCrew !== 'function') return '';

    const roles = crew && Array.isArray(crew.roles) ? crew.roles : [];
    const shifts = crew && Number(crew.shifts_per_day) > 0 ? Number(crew.shifts_per_day) : 1;
    const shiftHours = crew && Number(crew.shift_hours) > 0 ? Number(crew.shift_hours) : 12;

    // ── Трудоёмкость: факт из ДВ, а не догадка ─────────────────────────
    // Считаем по позициям здесь же, чтобы блок работал даже до ответа сервера.
    const mh = positions.reduce((s, p) => s + (Number(p && p.mh) > 0 ? Number(p.mh) : 0), 0);
    const windowDays = Number(st.schedule_days) > 0 ? Number(st.schedule_days) : null;

    // ── Заезды с окнами (19.11.2026) ─────────────────────────────────────
    // Требование РП: «а если 2-3 выезда и несколько окон?». Одно окно на
    // контракт неверно: у 2138 двенадцать заездов, у каждого свой период.
    // Берём окна из visit_plan, если в нём есть даты; иначе остаётся
    // общее поле «Окно работ».
    const vp = st.visit_plan || null;
    const visits = (vp && Array.isArray(vp.visits)) ? vp.visits : [];
    const datedVisits = visits.filter((v) => v && (v.period_start || v.period_end));
    // Трудосутки заезда: из visit_plan, иначе доля по его позициям.
    const crewWindows = datedVisits.map((v, i) => {
      return {
        id: v.id || ('v' + (i + 1)),
        label: v.label || ('Заезд ' + (i + 1)),
        period_start: v.period_start || null,
        period_end: v.period_end || null,
        // Часы заезда: явные → из position_ids (превью умеет считать само).
        mh: Number(v.person_hours) > 0 ? Number(v.person_hours) : null,
        position_ids: Array.isArray(v.position_ids) ? v.position_ids : null
      };
    });
    const trips = Number(vp && vp.trip_count) || Number(st.trip_count) || 1;
    // Не задано → undefined, чтобы превью взяло дефолт сметы (2+4).
    // `|| 0` здесь означал бы «дороги нет» и занижал срок.
    const travel = {
      road_days: Number(st.road_days) > 0 ? Number(st.road_days) : undefined,
      mob_days: Number(st.mob_days) > 0 ? Number(st.mob_days) : undefined
    };

    const pv = ui.previewCrew({
      crew: roles,
      mh,
      shifts_per_day: shifts,
      shift_hours: shiftHours,
      window_days: windowDays,
      windows: crewWindows,
      // Часы заездов считаются по его position_ids — из ДВ.
      positions,
      trips,
      road_days: travel.road_days,
      mob_days: travel.mob_days
    });

    const roleOptions = (current) => ui.ROLES.map((r) =>
      `<option value="${esc(r.code)}" ${r.code === current ? 'selected' : ''}>${esc(r.label)}</option>`
    ).join('');

    const rows = roles.map((r, i) => {
      const code = String(r.role_code || r.code || '');
      const itrLike = code === 'itr' || code === 'safety';
      const roleShifts = num(r.shifts_per_day) > 0 ? num(r.shifts_per_day) : (itrLike ? 1 : shifts);
      const roleHours = num(r.count) * (pv.work_days || 0) * roleShifts * pv.h_net;
      const direct = ui.isDirectRole(code);
      return `<tr data-crew-row="${i}" class="${direct ? '' : 'mst-crew-row--side'}">
        <td>
          <select class="mst-select mst-select--inline" data-crew-field="role_code" aria-label="Роль">
            ${roleOptions(code)}
          </select>
        </td>
        <td class="mst-table__num">
          <input class="mst-inline-num" data-crew-field="count" inputmode="numeric"
            value="${num(r.count) || ''}" aria-label="Человек">
        </td>
        <td class="mst-table__num">
          <input class="mst-inline-num" data-crew-field="shifts_per_day" inputmode="numeric"
            value="${itrLike ? 1 : (num(r.shifts_per_day) || '')}"
            placeholder="${itrLike ? '1' : String(shifts)}"
            ${itrLike ? 'disabled' : ''}
            title="${itrLike ? 'ИТР и специалист ОТ работают одну смену в сутки' : 'Смен в сутки для роли; пусто = режим объекта'}">
        </td>
        <td class="mst-table__num mst-crew-hours" title="${direct
          ? 'Часы роли в сроке'
          : 'Накладные часы: в ФОТ входят, срок не закрывают'}">
          ${roleHours > 0 ? Math.round(roleHours) : '—'}${direct ? '' : ' <span class="mst-crew-side">накл.</span>'}
        </td>
        <td class="mst-table__acts">
          <button type="button" class="mst-iconbtn mst-iconbtn--sm mst-iconbtn--danger"
            data-act="crew-del" data-crew-idx="${i}" title="Убрать роль">✕</button>
        </td>
      </tr>`;
    }).join('');

    // ── Вердикт ─────────────────────────────────────────────────────────
    // Три состояния, и они не должны сливаться: нет данных / успеваем /
    // не успеваем. «Нет данных» — не «успеваем».
    let verdict = '';
    if (emptyDv) {
      verdict = '<div class="mst-hint mst-crew-verdict">Трудоёмкость появится, когда '
        + 'заполните объёмы на шаге «Объёмы». Состав можно вписать уже сейчас — '
        + 'срок посчитается, как только будут часы.</div>';
    } else if (pv.work_days == null) {
      // ── Почему срока нет — конкретно, а не «не посчитать» ──────────────
      // На реальном тендере 2170 часы не собраны потому, что норма просит
      // длину трубки. РП видел пустое поле и не понимал, что вводить.
      // Показываем причину из позиций — она уже посчитана сервером.
      const why = [];
      const noMh = positions.filter((p) => !(Number(p.mh) > 0));
      if (noMh.length) {
        const firstErr = noMh
          .map((p) => (p.norm && (p.norm.error || p.norm.needs_input && 'нужны данные')) || null)
          .filter(Boolean)[0];
        why.push(`часы не собраны у ${noMh.length} из ${positions.length} позиций`
          + (firstErr ? ` (${firstErr})` : ''));
      }
      if (!(pv.headcount_direct > 0)) why.push('в составе нет исполнителей');
      verdict = `<div class="mst-warn mst-crew-verdict">
        <b>Срок не посчитан.</b> ${esc(why.join('; ') || pv.warnings[0] || '')}
        ${noMh.length ? '<br><span class="mst-hint">Впишите часы в колонку «Чел·ч» в ведомости выше или укажите недостающие параметры нормы.</span>' : ''}
      </div>`;
    } else if (pv.fits_window === false) {
      verdict = `<div class="mst-warn mst-crew-verdict mst-crew-verdict--bad">
        <b>Бригада не успевает.</b> Нужно ${pv.work_days} сут против окна ${pv.window_days} —
        чтобы уложиться, требуется ${pv.needed_people} чел.
        <button type="button" class="mst-btn mst-btn--sm" data-act="crew-fit">Подставить состав</button>
      </div>`;
    } else if (pv.fits_window === true) {
      verdict = `<div class="mst-hint mst-crew-verdict mst-crew-verdict--ok">
        В окно укладываемся: ${pv.work_days} сут из ${pv.window_days}.</div>`;
    } else {
      verdict = `<div class="mst-hint mst-crew-verdict">Окно работ не задано — срок
        ${pv.work_days} сут, вердикт «успеваем» не выставляется.</div>`;
    }

    const cargoWarn = pv.headcount_non_productive > 0
      ? `<p class="mst-hint" style="margin:4px 0 0">
          ИТР, мастер и наблюдающий часы не закрывают — они в составе и в ФОТ,
          но срок от них не зависит. Накладных чел·смен: <b>${pv.overhead_person_shifts}</b>.
        </p>`
      : '';

    return `<div class="mst-block mst-crew" style="margin-top:12px" id="mst-crew">
      <h3 class="mst-block__title">Бригада
        ${pv.headcount_direct > 0
          ? `<span class="mst-badge">${pv.headcount_direct} исполнит.</span>` : ''}
        ${pv.headcount_all > pv.headcount_direct
          ? `<span class="mst-badge">всего ${pv.headcount_all}</span>` : ''}
      </h3>
      <p class="mst-hint" style="margin:0 0 10px">
        ${emptyDv
          ? 'Состав бригады вводится руками. Пока нет объёмов, трудоёмкость неизвестна — '
            + 'срок посчитается после заполнения ведомости.'
          : 'Мимир собрал состав по трудоёмкости. Правьте здесь — срок пересчитается сразу.'}
        Ставки и деньги появятся на просчёте.
      </p>

      <div class="mst-crew-head">
        <label class="mst-crew-shift">
          <span>Смен в сутки</span>
          <select class="mst-select" data-crew-field="shifts_per_day">
            ${[1, 2, 3].map((n) => `<option value="${n}" ${n === shifts ? 'selected' : ''}>${n}</option>`).join('')}
          </select>
        </label>
        <label class="mst-crew-shift">
          <span>Окно работ, сут</span>
          <input class="mst-inline-num" data-crew-field="window_days" inputmode="numeric"
            value="${pv.window_days != null ? pv.window_days : ''}"
            placeholder="напр. 60"
            title="Срок из договора/графика. Без него нельзя сказать «успеваем»: вердикт не выставляется">
        </label>
        <div class="mst-crew-metric"><span>Трудоёмкость (исполнители)</span><b>${Math.round(mh)} чел·ч</b></div>
        <div class="mst-crew-metric"><span>Исполнителей <i title="Это люди В СМЕНУ. В сутки их больше: смены × состав.">в смену</i></span><b>${pv.headcount_direct}</b></div>
        ${pv.shifts_per_day > 1 ? `<div class="mst-crew-metric"><span>Людей в сутки</span><b>${pv.headcount_direct * pv.shifts_per_day} <i>${pv.headcount_direct} × ${pv.shifts_per_day} см</i></b></div>` : ''}
        <div class="mst-crew-metric"><span>Срок работ</span><b>${pv.work_days != null ? pv.work_days + ' сут' : '—'}</b></div>
        ${pv.travel_days > 0 ? `<div class="mst-crew-metric mst-crew-metric--travel">
          <span>Дорога и мобилизация</span><b>+${pv.travel_days} сут</b>
          <i title="заездов ${pv.trips} × (мобилизация ${pv.mob_days} + 2 × дорога ${pv.road_days})">${pv.trips} заезд(ов)</i>
        </div>` : ''}
        ${pv.window_work_days != null ? `<div class="mst-crew-metric">
          <span>Окно под работу</span><b>${pv.window_work_days} сут</b>
        </div>` : ''}
      </div>

      ${pv.windows && pv.windows.length ? `<div class="mst-crew-visits">
        <div class="mst-block__sub">Заезды · ${pv.windows.length}</div>
        <div class="mst-tablewrap">
          <table class="mst-table mst-table--visits">
            <thead><tr>
              <th>Заезд</th><th>Период</th>
              <th class="mst-table__num">Окно</th>
              <th class="mst-table__num">Работа</th>
              <th class="mst-table__num mst-col-needed">Нужно</th>
              <th>Вердикт</th>
              <th></th>
            </tr></thead>
            <tbody>${pv.windows.map((w, wi) => `<tr class="mst-visit-row ${w.fits_window === false ? 'is-bad' : ''}" data-visit-row="${wi}">
              <td class="mst-table__name">
                <button type="button" class="mst-visit-toggle" data-act="visit-toggle" data-visit-idx="${wi}"
                  title="Показать состав бригады этого заезда">▸</button>
                ${esc(w.label || w.id || '—')}
              </td>
              <td class="mst-table__src">${esc((w.period_start || '—') + ' … ' + (w.period_end || '—'))}</td>
              <td class="mst-table__num">${w.window_days != null ? w.window_days : '—'}</td>
              <td class="mst-table__num">${w.work_days != null ? w.work_days : '—'}</td>
              <td class="mst-table__num mst-col-needed">${(() => {
                // «Нужно» — только когда людей НЕ ХВАТАЕТ. Если хватает,
                // писать «—» нельзя: это читается как «данных нет».
                // Пишем человеческое «хватает N» — РП видит, сколько есть.
                if (w.needed_people != null) return w.needed_people;
                if (w.fits_window === true) return `<span class="mst-ok">хватает ${pv.headcount_direct}</span>`;
                return '<span class="mst-dim">нет часов</span>';
              })()}</td>
              <td>${w.fits_window === true ? '<span class="mst-ok">успеваем</span>'
                : (w.fits_window === false ? '<span class="mst-bad">не успеваем</span>'
                  : '<span class="mst-dim">нет часов</span>')}</td>
              <td class="mst-table__acts">
                <button type="button" class="mst-iconbtn mst-iconbtn--sm mst-iconbtn--danger"
                  data-act="visit-del" data-visit-idx="${wi}" title="Убрать заезд">✕</button>
              </td>
            </tr>
            <tr class="mst-visit-crew-row" data-visit-crew="${wi}" hidden>
              <td colspan="7">
                <div class="mst-visit-crew">
                  <div class="mst-visit-crew__head">
                    Бригада заезда «${esc(w.label || w.id || '')}» ·
                    ${w.work_days != null ? w.work_days + ' сут' : 'срок не задан'}
                  </div>
                  ${w.crew_hint && w.crew_hint.length ? `<div class="mst-tablewrap">
                    <table class="mst-table mst-table--crew mst-table--visitcrew">
                      <thead><tr><th>Роль</th><th class="mst-table__num">Чел.</th>
                        <th class="mst-table__num">Смен</th><th class="mst-table__num">Чел·см</th></tr></thead>
                      <tbody>${w.crew_hint.map((c) => `<tr>
                        <td>${esc(c.role || c.role_code)}</td>
                        <td class="mst-table__num">${c.count}</td>
                        <td class="mst-table__num">${c.shifts_locked ? 1 : (pv.shifts_per_day || 1)}</td>
                        <td class="mst-table__num">${w.work_days != null
                          ? Math.round(c.count * w.work_days * (c.shifts_locked ? 1 : (pv.shifts_per_day || 1)))
                          : '—'}</td>
                      </tr>`).join('')}</tbody>
                    </table>
                  </div>` : '<p class="mst-hint" style="margin:4px 0">Часы заезда неизвестны — состав не рассчитан. Укажите чел·ч у позиций этого заезда.</p>'}
                  <p class="mst-hint" style="margin:6px 0 0">
                    Смета оплачивает именно эти человеко-смены: ${w.work_days != null
                      ? 'люди × ' + w.work_days + ' сут'
                      : '—'}. Итого по контракту — из фактических суток каждого заезда,
                    а не из одной общей бригады.
                  </p>
                </div>
              </td>
            </tr>`).join('')}</tbody>
          </table>
        </div>
        <div class="mst-row" style="margin-top:8px">
          <button type="button" class="mst-btn mst-btn--ghost mst-btn--sm"
            data-act="visit-add" title="Добавить заезд с периодом">+ заезд</button>
        </div>
      </div>` : ''}

      <div class="mst-tablewrap">
        <table class="mst-table mst-table--crew">
          <thead><tr>
            <th>Роль</th><th class="mst-table__num">Чел.</th>
            <th class="mst-table__num">Смен</th>
            <th class="mst-table__num" title="Часы роли за срок">Чел·ч</th>
            <th></th>
          </tr></thead>
          <tbody>${rows || '<tr><td colspan="5" class="mst-hint">Состава нет — добавьте роль.</td></tr>'}</tbody>
        </table>
      </div>

      <div class="mst-row" style="margin-top:8px">
        <button type="button" class="mst-btn mst-btn--ghost mst-btn--sm" data-act="crew-add">+ роль</button>
        <button type="button" class="mst-btn mst-btn--ghost mst-btn--sm" data-act="crew-reset"
          title="Вернуть состав, собранный Мимиром">Сбросить к расчёту</button>
      </div>
      ${cargoWarn}
      ${verdict}
    </div>`;
  }

  /** Список методов: только существующие в справочнике, без выдуманных кодов. */
  function methodOptions(categoryCode, current) {
    const cat = (_state.categories || []).find((c) => c.code === categoryCode) || null;
    // methods_json может прийти строкой (jsonb сериализован) — разбираем.
    let methods = [];
    if (cat) {
      if (Array.isArray(cat.methods_json)) methods = cat.methods_json;
      else if (typeof cat.methods_json === 'string') {
        try { methods = JSON.parse(cat.methods_json) || []; } catch (_) { methods = []; }
      }
    }
    // Собираем список из категорий, но если метод уже сохранён — обязательно
    // добавляем его, иначе select «теряет» значение, которого нет в options.
    const codes = new Set(methods.map((m) => m.code));
    if (current && !codes.has(current)) {
      methods = methods.concat([{ code: current, label: current }]);
    }
    if (!methods.length) {
      return `<option value="">— нет методов —</option>`;
    }
    const opts = methods.map((m) =>
      `<option value="${esc(m.code)}" ${m.code === current ? 'selected' : ''}>${esc(m.label || m.code)}</option>`
    ).join('');
    const empty = current ? '' : `<option value="" selected>— выбрать метод —</option>`;
    return empty + opts;
  }

  /**
   * Человеческое название нормы вместо кода.
   * РП видел `tubes_min_per_tube` — англицизм, по которому непонятно, о чём
   * речь. Код остаётся в данных (по нему ищется норма), но в интерфейсе —
   * русская подпись. Требование РП 17.11.2026: «убери англицизмы».
   */
  const NORM_TITLES = {
    tubes_min_per_tube: 'трубок в минуту',
    tubes_per_shift: 'трубок за смену',
    area_m2_per_hour: 'м² в час',
    unit_per_shift: 'единиц за смену',
    meters_per_shift: 'метров за смену',
    points_per_shift: 'точек за смену'
  };
  function normTitle(code) {
    const c = String(code || '');
    return NORM_TITLES[c] || c.replace(/_/g, ' ');
  }

  /**
   * Правка нормы вручную (требование РП 17.11.2026).
   *
   * «Почему то вижу норму но не могу поменять технологию и подкрутить норму.
   * То есть не 4 мин на трубку, а больше поставить — или это в другом месте?»
   *
   * Норма из справочника — ориентир, а не приговор: у конкретного аппарата
   * могут быть свои условия (отложения плотнее, доступ хуже). РП ставит своё
   * значение, оно сохраняется в `norm_override` позиции и при пересчёте
   * имеет приоритет над справочником. Обучение справочника такие позиции
   * пропускает — иначе ручная правка попадёт в эталоны.
   */
  function normOverrideHtml(p, norm) {
    const ov = p.norm_override || null;
    const active = !!ov && ov.enabled !== false;
    const val = active ? (ov.work_days != null ? ov.work_days : '') : '';
    const base = norm && norm.work_days != null ? norm.work_days : '';
    return `<div class="mst-normoverride" style="margin-top:8px;padding-top:8px;border-top:1px solid var(--brd,rgba(255,255,255,.12))">
      <label style="display:flex;align-items:center;gap:8px;font-size:12px;cursor:pointer">
        <input type="checkbox" data-norm-ov-on="${esc(p.id)}" ${active ? 'checked' : ''}>
        <span>Своя норма (не из справочника)</span>
      </label>
      ${active ? `<div style="display:flex;align-items:center;gap:8px;margin-top:6px">
        <input class="mst-inp mst-inp--num" data-norm-ov-val="${esc(p.id)}" type="number"
               step="any" min="0" value="${esc(String(val))}"
               placeholder="${esc(String(base || ''))}" style="width:96px">
        <span class="mst-dim" style="font-size:12px">суток на позицию${base !== '' ? ' · в справочнике ' + esc(String(base)) : ''}</span>
      </div>
      <div class="mst-hint" style="margin-top:4px">Своя норма не попадёт в обучение справочника.</div>` : ''}
    </div>`;
  }

  function viewTech() {
    const positions = (_state.state && _state.state.positions) || [];
    if (!positions.length) {
      // ── Нет позиций: объясняем ПОЧЕМУ, а не «заполните ведомость» ────────
      // На тендере 2176 (ремонт факельного оголовка) объёмов в документах
      // нет по существу: дефектную ведомость подрядчик составляет САМ после
      // осмотра. Система показывала сухое «Нет позиций — сначала заполните»,
      // и РП не понимал, что делать: документы прочитаны, а объёмов нет.
      //
      // Правильное поведение: сказать, что это бывает, и дать способ
      // продолжить — описать объёмы словами или закрыть решение без них.
      const gaps = ((_state.state && _state.state.gaps) || [])
        .filter((g) => g && !g.resolved && !g.waived);
      return `<div class="mst-empty" style="padding:28px 20px">
        <b style="font-size:15px">Объёмов в документах нет</b>
        <p class="mst-hint" style="margin:8px 0 0;max-width:640px">
          Так бывает, когда предмет — ремонт и дефектная ведомость составляется
          подрядчиком после осмотра. Документы прочитаны, но объёмов в них нет —
          это не ошибка разбора.
        </p>
        <p class="mst-hint" style="margin:6px 0 0;max-width:640px">
          Чтобы посчитать срок и бригаду, опишите объёмы словами на шаге «Объёмы»
          (например: «2 горелки, 12 сварных стыков, 8 м шва») — Мимир допишет
          позиции. Если объёмов нет совсем, можно принять решение «подаём» без
          расчёта: цена и люди уйдут в просчёт после уточнения у заказчика.
        </p>
        ${gaps.length ? `<div class="mst-warn" style="margin-top:12px;max-width:640px">
          Открытых вопросов: <b>${gaps.length}</b> — они влияют на срок.
        </div>` : ''}
        <div class="mst-row" style="margin-top:14px">
          <button type="button" class="mst-btn mst-btn--primary mst-btn--sm" data-act="goto-dv">
            Вернуться к объёмам
          </button>
        </div>
      </div>`;
    }
    const items = positions.map((p, i) => {
      const open = i === 0 ? 'is-open' : '';
      const norm = p.norm || null;
      return `<div class="mst-tech ${open}" data-tech="${esc(p.id)}">
        <button type="button" class="mst-tech__head" data-act="toggle-tech" aria-expanded="${i === 0}">
          <span class="mst-tech__chev" aria-hidden="true">›</span>
          <span>${esc(p.name)}</span>
          <span class="mst-foot__spacer"></span>
          <span class="mst-status ${p.tech_equip ? 'mst-status--ok' : 'mst-status--bad'}">
            ${p.tech_equip ? (p.tech_status === 'rp' ? 'правка РП' : 'заполнено') : 'нужна технология'}</span>
        </button>
        <div class="mst-tech__body">
          <div class="mst-field">
            <label>Чем работаем: технология и оснастка</label>
            <textarea class="mst-textarea" data-tech-input="${esc(p.id)}"
              placeholder="Например: станция промывки, кислота с ингибитором, 2 цикла; или инвертор 250 А, электроды, режим сварки"
              >${esc(p.tech_equip || '')}</textarea>
          </div>
          ${norm ? `<div class="mst-normcard">
            Норма справочника: <b>${esc(normTitle(norm.code) || '—')}</b>
            ${norm.work_days ? ` → <b>${norm.work_days} сут</b>` : ''}
            ${norm.crew ? ` · бригада ${norm.crew.master || 0} мастер + ${norm.crew.exec || 0} слесар.` : ''}
            ${Array.isArray(norm.trace) && norm.trace.length
              ? `<ul>${norm.trace.slice(0, 5).map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
            ${normOverrideHtml(p, norm)}
          </div>` : `<p class="mst-hint">Нормы в справочнике нет — срок будет оценкой Мимира, он отметит это в предупреждениях.</p>
            ${normOverrideHtml(p, null)}`}
        </div>
      </div>`;
    }).join('');

    const blocked = positions.filter((p) => !String(p.tech_equip || '').trim()).length;
    return `<p class="mst-lead">Чем работаем по каждой позиции. Без технологии анализ не закрыть.</p>
      ${blocked ? `<div class="mst-warn">Без технологии: <b>${blocked}</b> из ${positions.length}</div>` : ''}
      <div class="mst-techlist" style="margin-top:10px">${items}</div>`;
  }

  function viewDecision() {
    const s = _state;
    const state = s.state || {};
    const dl = state.decision || {};
    const positions = state.positions || [];
    const checklist = s.checklist || { items: [], answered: 0, total: 0 };
    const rows = positions.map((p) => `<div class="mst-readcard">
      <b>${esc(p.name)}</b> — ${p.volume != null ? p.volume : '—'} ${esc(p.unit || '')},
      ${esc((p.category_name || p.category_code || '—') + (p.method_name ? ' · ' + p.method_name : ''))}
      ${p.tech_equip ? `<div class="mst-readcard__facts">${esc(p.tech_equip)}</div>` : ''}
    </div>`).join('');

    const clItems = (checklist.items || []).map((it, i) => {
      const done = String(it.answer || '').trim().length > 0;
      return `<div class="mst-check ${done ? 'is-done' : 'is-missing'}" data-check="${esc(it.id)}">
        <span class="mst-check__n">${done ? '✓' : i + 1}</span>
        <div>
          <div class="mst-check__q">${esc(it.text)}</div>
          <input class="mst-input mst-check__a" data-check-input="${esc(it.id)}"
            value="${esc(it.answer || '')}" placeholder="Что ответил клиент...">
        </div>
      </div>`;
    }).join('');

    return `
      ${callBlockHtml()}

      <div class="mst-decide">
        <button type="button" class="mst-decide__card ${dl.go === true ? 'is-go' : ''}" data-act="decide" data-go="1">
          <span class="mst-decide__title">Подаём</span>
          <span class="mst-decide__sub">Объёмы и технология понятны, ресурсов хватает.</span>
        </button>
        <button type="button" class="mst-decide__card ${dl.go === false ? 'is-nogo' : ''}" data-act="decide" data-go="0">
          <span class="mst-decide__title">Не подаём</span>
          <span class="mst-decide__sub">Не наша специализация, нет ресурсов или сроков.</span>
        </button>
      </div>

      <div class="mst-callnote">
        <b>Смета на этом этапе не считается.</b> Анализ закрывается решением «подаём / не подаём».
        Люди, сроки и смета — в отдельном просчёте после решения.
      </div>

      <div class="mst-block">
        <h3 class="mst-block__title">Что собрали</h3>
        ${rows || '<span class="mst-hint">Позиций нет</span>'}
      </div>

      ${visitsBlockHtml()}
      ${mtrBlockHtml()}

      <div class="mst-block">
        <h3 class="mst-block__title">Чек-лист звонка клиенту · ${checklist.answered || 0}/${checklist.total || 0}</h3>
        <p class="mst-hint" style="margin-top:0">Заполняется здесь же — иначе анализ не закрыть.
          Вопросы собраны из шаблона и уточнены по вашему ТЗ.</p>
        <div class="mst-checklist">${clItems || '<span class="mst-hint">Шаблон чек-листа не загружен</span>'}</div>
      </div>

      ${dl.go === false ? `<div class="mst-field">
        <label for="mstReject">Причина отказа (обязательна)</label>
        <textarea class="mst-textarea" id="mstReject" data-field="reject_reason"
          placeholder="Например: нет допуска НАКС на объекте, сроки 5 дней нереальны">${esc(dl.reason || '')}</textarea>
      </div>` : ''}`;
  }

  /**
   * Блок «позвонить клиенту»: телефон, часы приёма и вопросы, которые Мимир
   * собрал из ТЗ. Вопросы конкретные — по объёмам, срокам, доступам, а не общие.
   */
  function callBlockHtml() {
    const s = _state;
    const c = s.contact || {};
    // Вопросы приходят с сервера (callQuestions) либо из ответа анализа.
    const questions = s.callQuestions || s.call_questions || [];
    const phone = c.phone || '';
    const phoneHref = phone.replace(/[^+\d]/g, '');
    return `<div class="mst-callout">
      <div class="mst-callout__head">
        <span class="mst-callout__icon" aria-hidden="true">☎</span>
        <div class="mst-callout__body">
          <div class="mst-callout__title">Позвоните клиенту до решения</div>
          <div class="mst-callout__sub">${c.name ? esc(c.name) : 'Контакт из технического задания'}${phone ? ' · ' + esc(phone) : ' · телефон в документах не указан'}
            ${c.window ? ' · ' + esc(c.window) : ''}</div>
        </div>
        ${phone ? `<a class="mst-btn mst-btn--primary mst-btn--sm" href="tel:${esc(phoneHref)}">Позвонить</a>` : ''}
      </div>
      ${questions.length ? `<ol class="mst-callout__list">
        ${questions.slice(0, 8).map((q) => `<li>${esc(q)}</li>`).join('')}
      </ol>` : `<p class="mst-hint">Вопросы появятся, когда Мимир прочитает техническое задание.</p>`}
    </div>`;
  }

  function viewCalcPlan() {
    // Порядок: память вкладки → сохранённое состояние. Пустой `plan` ({} после
    // перезагрузки) не должен затирать собранный `state.calc`.
    const fromMem = _state.plan && Array.isArray(_state.plan.positions) && _state.plan.positions.length
      ? _state.plan : null;
    const plan = fromMem || (_state.state && _state.state.calc) || {};
    const positions = plan.positions || [];
    if (!positions.length) {
      return `<div class="mst-empty"><b>Плана пока нет</b>Нажмите «Дальше» — Мимир разложит работы по аппаратам.</div>`;
    }
    const rows = positions.map((p) => {
      const src = p.source || 'expert';
      const srcLabel = src === 'norm' ? 'норма' : src === 'expert' ? 'эксперт' : (src === 'analog' ? 'аналог' : 'история');
      const srcTitle = p.source_ref || p.explain || '';
      return `<tr data-calc="${esc(p.id)}">
        <td class="mst-table__name">${esc(p.name)}</td>
        <td class="mst-table__src">${esc(p.apparatus || '—')}</td>
        <td class="mst-table__num"><input class="mst-inline-num" data-calc-field="people"
          value="${p.people != null ? p.people : ''}" inputmode="numeric" aria-label="Люди"></td>
        <td class="mst-table__num"><input class="mst-inline-num" data-calc-field="days"
          value="${p.days != null ? p.days : ''}" inputmode="decimal" aria-label="Сутки"></td>
        <td class="mst-table__num">${p.shifts != null ? p.shifts : '—'}</td>
        <td class="mst-table__tech">${esc((p.equipment || []).map((e) => e.name).filter(Boolean).join(', ') || '—')}</td>
        <td><span class="mst-src mst-src--${esc(src)}" title="${esc(srcTitle)}">${esc(srcLabel)}</span></td>
      </tr>`;
    }).join('');

    const warn = (plan.warnings || []).map((w) => `<div class="mst-warn">${esc(w)}</div>`).join('');
    const window = _state.dateWindow;

    return `<div class="mst-summary">
        <div class="mst-metric"><div class="mst-metric__label">Срок</div>
          <div class="mst-metric__value">${plan.work_days != null ? plan.work_days + ' сут' : '—'}</div></div>
        <div class="mst-metric mst-metric--gold"><div class="mst-metric__label">Человеко-часы</div>
          <div class="mst-metric__value">${plan.man_hours != null ? plan.man_hours : '—'}</div></div>
        <div class="mst-metric"><div class="mst-metric__label">Людей в смену</div>
          <div class="mst-metric__value">${plan.people_total != null ? plan.people_total : '—'}</div></div>
        ${window && window.checked ? `<div class="mst-metric ${window.ok ? '' : 'mst-metric--warn'}">
          <div class="mst-metric__label">Окно дат</div>
          <div class="mst-metric__value">${window.required} / ${window.available}</div></div>` : ''}
      </div>
      ${warn}
      <p class="mst-lead" style="margin-top:10px">Люди и сроки по каждой позиции. Цифры можно поправить —
        итог пересчитается, отклонение от нормы подсветится.</p>
      <div class="mst-tablewrap">
        <table class="mst-table mst-table--plan">
          <thead><tr>
            <th>Позиция</th><th>Аппарат</th><th>Люди</th><th>Сутки</th>
            <th>Смен</th><th>Оборудование</th><th>Источник</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  }

  function viewSmeta() {
    const calib = _state.calibration || [];
    return `<p class="mst-lead">Предварительная смета собрана. Ниже — что изменится в справочнике норм
      после сохранения.</p>
      ${_state.smetaHtml || `<div class="mst-empty"><b>Смета считается на сервере</b>
        Нажмите «Дальше», чтобы собрать и посмотреть её.</div>`}
      <div class="mst-block" style="margin-top:12px">
        <h3 class="mst-block__title">Калибровка справочника</h3>
        ${calib.length ? `<div class="mst-calib">${calib.map((c) => `<div class="mst-calibrow">
          <label><input type="checkbox" data-calib="${esc(c.code)}" ${c.train ? 'checked' : ''}></label>
          <span class="mst-calibrow__code">${esc(c.code)}</span>
          <span class="mst-calibrow__delta ${c.delta_pct > 0 ? 'mst-calibrow__delta--up' : 'mst-calibrow__delta--down'}">
            ${c.delta_pct > 0 ? '+' : ''}${c.delta_pct}%</span>
        </div>`).join('')}</div>`
          : '<p class="mst-hint">Норм для калибровки нет: расчёт шёл без справочника.</p>'}
      </div>`;
  }

  function viewNogo() {
    const d = (_state.state && _state.state.decision) || {};
    return `<div class="mst-terminal">
        <h3 class="mst-terminal__title">Не подаём</h3>
        <p class="mst-terminal__text">${esc(d.reason || 'Причина не указана')}</p>
        <p class="mst-hint">Тендер остаётся в реестре — в архив его переводит ТО, не Мимир.</p>
      </div>`;
  }

  function viewDone() {
    return `<div class="mst-empty" style="padding:40px 20px">
      <b style="font-size:16px">Анализ закрыт</b>
      Объёмы, технология и сроки сохранены в карточке. Просчёт можно начать отдельной кнопкой.
    </div>`;
  }

  const VIEW = {
    intake: viewIntake,
    read: viewRead,
    clarify: viewClarify,
    dv: viewDv,
    tech: viewTech,
    decision: viewDecision,
    calc_plan: viewCalcPlan,
    calc_smeta: viewSmeta,
    done: viewDone,
    nogo: viewNogo
  };

  // ── действия этапов ──────────────────────────────────────────────────────
  function mainActionFor(stage) {
    return {
      intake: 'Запустить анализ',
      read: 'К объёмам',
      clarify: 'Продолжить анализ',
      dv: 'Согласовать и дальше',
      tech: 'К решению',
      decision: 'Закрыть анализ',
      calc_plan: 'Проверить и к смете',
      calc_smeta: 'Сохранить и обучить',
      done: 'Закрыть',
      nogo: 'Закрыть'
    }[stage] || 'Дальше';
  }

  function nextStageOf(stage) {
    const map = {
      intake: 'read', read: 'dv', clarify: 'read', dv: 'tech',
      tech: 'decision', decision: 'calc_plan', calc_plan: 'calc_smeta',
      calc_smeta: 'done', done: 'done', nogo: 'nogo'
    };
    return map[stage] || stage;
  }

  // ── рендер ───────────────────────────────────────────────────────────────
  function render() {
    if (!_el) return;
    const s = _state;
    q('[data-rail]').innerHTML = railHtml(s.stage);
    const prog = _el.wrap.querySelector('.mst-rail__progress');
    if (prog) prog.outerHTML = progressHtml(s.stage);
    q('[data-main]').innerHTML = (VIEW[s.stage] || viewDone)();
    const btn = q('[data-main-action]');
    btn.textContent = mainActionFor(s.stage);
    // Терминальные этапы: кнопка «Закрыть» остаётся активной, «Назад» — нет.
    btn.disabled = false;
    const hint = q('[data-foot-hint]');
    hint.textContent = s.footHint || '';
    const backBtn = q('[data-act="back"]');
    backBtn.disabled = s.stage === 'intake' || s.stage === 'done' || s.stage === 'nogo';
    bindView();
    if (s.stage === 'intake') {
      const tz = q('#mstTz');
      if (tz && document.activeElement !== tz) tz.value = s.tzText || '';
    }
  }

  function bindView() {
    const s = _state;
    // Поля ввода этапа
    qa('[data-field]').forEach((inp) => {
      inp.addEventListener('input', () => {
        s.draft = s.draft || {};
        s.draft[inp.dataset.field] = inp.value;
      });
    });
    // Загрузка документов файлом прямо в модалке.
    const fileBtn = q('[data-act="pick-files"]');
    const fileInput = q('[data-file-input]');
    if (fileBtn && fileInput) {
      fileBtn.addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', () => uploadFiles(fileInput.files));
    }

    // Пробелы
    qa('[data-act="answer-gap"]').forEach((b) => {      b.addEventListener('click', async () => {
        const gapId = b.dataset.gap;
        const input = q(`[data-gap-input="${gapId}"]`);
        const text = input ? input.value.trim() : '';
        if (!text) { input && input.focus(); return; }
        await answerGap(gapId, { text });
      });
    });
    qa('[data-act="later-gap"]').forEach((b) => {
      b.addEventListener('click', () => answerGap(b.dataset.gap, { later: true }));
    });
    qa('[data-act="waive-gap"]').forEach((b) => {
      b.addEventListener('click', () => answerGap(b.dataset.gap, { continue_without: true }));
    });
    // ДВ: правка любого поля строки
    qa('[data-pos-field]').forEach((inp) => {
      // Текстовое поле технологии растягиваем по содержимому.
      if (inp.tagName === 'TEXTAREA') {
        inp.addEventListener('input', () => {
          inp.style.height = 'auto';
          inp.style.height = Math.min(inp.scrollHeight, 120) + 'px';
        });
      }
      inp.addEventListener('change', async () => {
        const tr = inp.closest('[data-pos]');
        if (!tr) return;
        const field = inp.dataset.posField;
        let value = inp.value;
        const asNum = (v) => {
          const n = Number(String(v == null ? '' : v).replace(',', '.'));
          return Number.isFinite(n) && n > 0 ? n : null;
        };
        if (field === 'volume') {
          value = asNum(value);
          // ── Объём меняет часы только через пересчёт (19.11.2026) ──────
          // `mh` считается по норме от объёма, а норма живёт на сервере.
          // Молча сохранить объём и оставить прежние часы значит показать
          // РП «срок не изменился», хотя объём вырос вдвое. Сохраняем и
          // честно говорим, что дальше нужен пересчёт.
          await patchPosition(tr.dataset.pos, { volume: value });
          toast('Объём сохранён',
            'Чел·ч и срок пересчитаются по норме после «Пересчитать всё» '
            + 'внизу ведомости. Своя норма («Чел·ч») применяется сразу.', 'info');
          return;
        } else if (field === 'people') {
          // Люди — целое: «2,5 человека» не бывает. Ноль/пусто = не задано.
          const n = asNum(value);
          value = n != null ? Math.max(1, Math.round(n)) : null;
          await patchPosition(tr.dataset.pos, { people: value });
          return;
        } else if (field === 'mh_input' || field === 'days_input') {
          // ── Своя норма (требование РП 18.11.2026) ─────────────────────
          // «Не 4 мин на трубку, а больше поставить». Правка живёт в
          // `norm_override` позиции: при пересчёте она имеет приоритет над
          // справочником, а в обучение справочника такие позиции не идут —
          // иначе ручная правка попадёт в эталоны.
          const n = asNum(value);
          const prev = tr.dataset.pos;
          const cur = (_state.state.positions || []).find((p) => p.id === prev) || {};
          const ov = Object.assign({ enabled: true, source: 'rp' }, cur.norm_override || {});
          if (field === 'mh_input') {
            if (n == null) { ov.enabled = false; ov.mh = null; }
            else ov.mh = n;
            ov.field = 'mh';
          } else {
            if (n == null) { ov.enabled = false; ov.work_days = null; }
            else ov.work_days = n;
            ov.field = 'work_days';
          }
          await patchPosition(tr.dataset.pos, {
            norm_override: ov,
            // Прямое значение тоже пишем: таблица должна показать цифру
            // сразу, не дожидаясь пересчёта.
            ...(field === 'mh_input' ? { mh: n } : { days: n })
          });
          return;
        }
        await patchPosition(tr.dataset.pos, { [field]: value });
      });
    });
    // ── Бригада: правка рядом с ДВ (требование РП 18.11.2026) ──────────────
    // Меняем только `crew`, позиции не трогаем. Сохраняем на `change`,
    // а превью пересчитывается локально — поэтому срок виден сразу,
    // без ожидания ответа сервера.
    const crewRoot = q('#mst-crew');
    if (crewRoot) {
      const roleInputs = crewRoot.querySelectorAll('[data-crew-field]');
      roleInputs.forEach((inp) => {
        inp.addEventListener('change', async () => {
          const field = inp.dataset.crewField;
          const roles = crewRolesFromState().map((r) => Object.assign({}, r));

          // ── Окно работ: правится прямо здесь (19.11.2026) ──────────────
          // Без окна нельзя ответить «успеваем ли»: вердикт не выставлялся,
          // а задать срок было негде, если Мимир не спросил на «Уточнении».
          if (field === 'window_days') {
            const w = Number(String(inp.value).replace(',', '.'));
            await patchCrew({
              roles,
              window_days: Number.isFinite(w) && w > 0 ? Math.round(w) : null
            });
            return;
          }

          if (field === 'shifts_per_day' && !inp.closest('[data-crew-row]')) {
            // Режим объекта целиком.
            await patchCrew({ shifts_per_day: Math.max(1, Math.min(3, Number(inp.value) || 1)), roles });
            return;
          }
          const tr = inp.closest('[data-crew-row]');
          if (!tr) return;
          const idx = Number(tr.dataset.crewRow);
          if (!(idx >= 0) || !roles[idx]) return;

          if (field === 'role_code') {
            // Смена роли: у ИТР и ОТ смены всегда 1, остальным — по режиму.
            const code = String(inp.value || '');
            roles[idx].role_code = code;
            roles[idx].role = (window.AsgardTechPlanUI.ROLES.find((r) => r.code === code) || {}).label || code;
            if (code === 'itr' || code === 'safety') {
              roles[idx].shifts_per_day = 1;
              roles[idx].shifts_locked = true;
            }
          } else if (field === 'count') {
            const n = Math.round(Number(String(inp.value).replace(',', '.')));
            roles[idx].count = Number.isFinite(n) && n > 0 ? n : 1;
          } else if (field === 'shifts_per_day') {
            const n = Number(String(inp.value).replace(',', '.'));
            roles[idx].shifts_per_day = Number.isFinite(n) && n > 0
              ? Math.max(1, Math.min(3, Math.round(n))) : null;
          }
          await patchCrew({ roles });
        });
      });

      const addBtn = crewRoot.querySelector('[data-act="crew-add"]');
      if (addBtn) {
        addBtn.addEventListener('click', async () => {
          // Новая роль: слесарь по умолчанию — самая частая правка.
          const roles = crewRolesFromState().map((r) => Object.assign({}, r));
          roles.push({ role_code: 'worker', role: 'Слесарь', count: 1, shifts_per_day: null });
          await patchCrew({ roles });
        });
      }

      // ── Раскрытие состава заезда (19.11.2026) ─────────────────────────
      // РП нажимает ▸ у заезда и видит, сколько людей нужно ИМЕННО там.
      // Это только просмотр: правка состава по заездам пока не подключена
      // к сохранению — числа считаются из объёма заезда.
      crewRoot.querySelectorAll('[data-act="visit-toggle"]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = btn.dataset.visitIdx;
          const row = crewRoot.querySelector('[data-visit-crew="' + idx + '"]');
          if (!row) return;
          const open = row.hasAttribute('hidden');
          if (open) row.removeAttribute('hidden');
          else row.setAttribute('hidden', '');
          btn.classList.toggle('is-open', open);
          btn.textContent = open ? '▾' : '▸';
        });
      });

      crewRoot.querySelectorAll('[data-act="crew-del"]').forEach((b) => {        b.addEventListener('click', async () => {
          const idx = Number(b.dataset.crewIdx);
          const roles = crewRolesFromState().map((r) => Object.assign({}, r));
          if (!(idx >= 0) || !roles[idx]) return;
          if (roles.length <= 1) {
            toast('Бригада', 'Нельзя убрать последнюю роль: без исполнителей срок не считается.', 'warn');
            return;
          }
          roles.splice(idx, 1);
          await patchCrew({ roles });
        });
      });

      const resetBtn = crewRoot.querySelector('[data-act="crew-reset"]');
      if (resetBtn) {
        resetBtn.addEventListener('click', async () => {
          await patchCrew({ reset: true });
          // После сброса сервер соберёт состав заново при следующем пересчёте.
        });
      }

      const fitBtn = crewRoot.querySelector('[data-act="crew-fit"]');
      if (fitBtn) {
        fitBtn.addEventListener('click', async () => {
          // «Подставить состав»: поднимаем исполнителей до нужного числа,
          // остальные роли не трогаем — РП уже расставил их осознанно.
          const st = _state.state || {};
          const crew = st.crew || {};
          const ui = window.AsgardTechPlanUI;
          const mh = (st.positions || []).reduce((s, p) => s + (Number(p && p.mh) > 0 ? Number(p.mh) : 0), 0);
          const pv = ui.previewCrew({
            crew: crew.roles || [],
            mh,
            shifts_per_day: crew.shifts_per_day || 1,
            shift_hours: crew.shift_hours || 12,
            window_days: Number(st.schedule_days) || null
          });
          if (!(pv.needed_people > 0)) return;
          const roles = crewRolesFromState().map((r) => Object.assign({}, r));
          const worker = roles.find((r) => r.role_code === 'worker');
          if (worker) worker.count = pv.needed_people;
          else roles.push({ role_code: 'worker', role: 'Слесарь', count: pv.needed_people, shifts_per_day: null });
          await patchCrew({ roles });
        });
      }
    }

    // ── Заезды вручную: строка без prompt (01.12.2026) ──────────────────
    // Привязка по документу: на этапе «Решение» блока бригады нет,
    // а график заездов есть. Раньше добавление и правка дат звали
    // window.prompt — теперь даты правятся полями прямо в строке заезда.
    qa('[data-act="visit-add"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const cur = (_state.state && _state.state.visit_plan
          && Array.isArray(_state.state.visit_plan.visits))
          ? _state.state.visit_plan.visits.slice() : [];
        cur.push({ id: 'v' + (cur.length + 1), label: 'Заезд ' + (cur.length + 1),
          period_start: null, period_end: null });
        await patchVisits(cur);
      });
    });
    // Даты заезда: change на поле, а не блокирующий prompt.
    qa('[data-visit-start], [data-visit-end]').forEach((inp) => {
      inp.addEventListener('change', async () => {
        const isStart = inp.hasAttribute('data-visit-start');
        const idx = Number(inp.getAttribute(isStart ? 'data-visit-start' : 'data-visit-end'));
        if (!(idx >= 0)) return;
        const cur = (_state.state && _state.state.visit_plan
          && Array.isArray(_state.state.visit_plan.visits))
          ? _state.state.visit_plan.visits.map((v) => Object.assign({}, v)) : [];
        if (!cur[idx]) return;
        const iso = String(inp.value || '').match(/^\d{4}-\d{2}-\d{2}$/) ? inp.value : null;
        if (isStart) {
          cur[idx].period_start = iso;
          if (!cur[idx].period_end) cur[idx].period_end = iso;
        } else {
          cur[idx].period_end = iso;
          if (!cur[idx].period_start) cur[idx].period_start = iso;
        }
        await patchVisits(cur);
      });
    });
    qa('[data-act="visit-del"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.dataset.visitIdx);
        if (!(idx >= 0)) return;
        const cur = (_state.state && _state.state.visit_plan
          && Array.isArray(_state.state.visit_plan.visits))
          ? _state.state.visit_plan.visits.slice() : [];
        cur.splice(idx, 1);
        await patchVisits(cur);
      });
    });

    // Согласовать / снять согласование позиции
    qa('[data-act="approve-pos"]').forEach((b) => {
      b.addEventListener('click', () => {
        const p = (_state.state.positions || []).find((x) => x.id === b.dataset.pos);
        if (p) patchPosition(p.id, { approved: !p.approved });
      });
    });
    // Удалить позицию
    qa('[data-act="delete-pos"]').forEach((b) => {
      b.addEventListener('click', () => deletePosition(b.dataset.pos));
    });
    // Добавить позицию вручную
    qa('[data-act="add-position"]').forEach((b) => {
      b.addEventListener('click', () => addPosition());
    });
    // Согласовать все, у которых метод определён
    qa('[data-act="approve-all"]').forEach((b) => {
      b.addEventListener('click', () => approveAll());
    });
    // ── Пересчёт всего по текущим объёмам ────────────────────────────────
    // Кнопка нужна после ручных правок в ДВ: РП поправил объём или единицу,
    // и должен сразу увидеть новые нормы, людей, срок и МТР. Полный разбор
    // документов для этого не нужен — он стоит минуты и токены.
    qa('[data-act="recalc-all"]').forEach((b) => {
      b.addEventListener('click', () => recalcAll(b));
    });

    // ── МТР: правка РП (добавить / удалить / изменить цену) ──────────────
    // Без цен анализ не закрывается (гейт на /stage/finalize), поэтому
    // сохранение показывает, сколько позиций закупки осталось без цены.
    qa('#mst-mtr-save').forEach((b) => {
      b.addEventListener('click', () => saveMtrFromTable());
    });
    qa('#mst-mtr-add').forEach((b) => {
      b.addEventListener('click', async () => {
        const name = window.prompt('Наименование позиции МТР');
        if (!name || !name.trim()) return;
        const qtyRaw = window.prompt('Количество', '1');
        const priceRaw = window.prompt('Цена за единицу, ₽ (0 — определит ИИ)', '0');
        try {
          await api('/api/tkp-quick/sessions/' + encodeURIComponent(_state.uid) + '/mtr', {
            method: 'POST',
            body: {
              action: 'add',
              item: {
                name: name.trim(),
                qty: Number(String(qtyRaw || '1').replace(',', '.')) || 1,
                unit: 'шт',
                price: Number(String(priceRaw || '0').replace(',', '.')) || 0,
                source: 'rp'
              }
            }
          });
          await reload();
        } catch (e) {
          window.alert('Не добавилось: ' + (e.message || e));
        }
      });
    });
    qa('[data-mtr-del]').forEach((b) => {
      b.addEventListener('click', async () => {
        try {
          await api('/api/tkp-quick/sessions/' + encodeURIComponent(_state.uid) + '/mtr', {
            method: 'POST',
            body: { action: 'remove', id: b.dataset.mtrDel }
          });
          await reload();
        } catch (e) {
          window.alert('Не удалилось: ' + (e.message || e));
        }
      });
    });

    // ── Запрос объёмов: копировать и приложить файл ──────────────────────
    qa('[data-act="volask-copy"]').forEach((b) => {
      b.addEventListener('click', async () => {
        const ta = q('[data-volask-draft]');
        if (!ta) return;
        try {
          await navigator.clipboard.writeText(ta.value || '');
          b.textContent = 'Скопировано';
          setTimeout(() => { b.textContent = 'Скопировать'; }, 1600);
        } catch (_) {
          // Clipboard API может быть запрещён — выделяем текст, РП скопирует.
          ta.focus();
          ta.select();
          b.textContent = 'Выделено — Ctrl+C';
        }
      });
    });
    // Отправка запроса ТО на ПОЧТУ (не в чат): РП идёт к ТО, а письмо
    // остаётся следом — что просили, когда и кому.
    qa('[data-act="volask-email"]').forEach((b) => {
      b.addEventListener('click', async () => {
        const msgEl = q('[data-volask-msg]');
        const ta = q('[data-volask-draft]');
        const say = (text, cls) => {
          if (!msgEl) return;
          msgEl.textContent = text;
          msgEl.className = 'mst-volask__hint' + (cls ? ' ' + cls : '');
        };
        if (b.disabled) return;
        b.disabled = true;
        say('Отправляю на почту…');
        try {
          const res = await fetch(
            `/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage/request-docs`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
              body: JSON.stringify({
                text: ta ? String(ta.value || '').trim() : '',
                expected_version: _state.version
              })
            }
          );
          const d = await res.json().catch(() => ({}));
          if (!res.ok || !d.ok) {
            say(d.error || ('Не удалось отправить (HTTP ' + res.status + ')'), 'is-err');
            return;
          }
          if (d.dry_run) {
            say('Письмо НЕ ушло: SMTP отключён на этом стенде. Запрос сохранён в карточке.', 'is-err');
          } else {
            say('Отправлено на ' + d.to + ' · позиций в запросе: ' + d.positions_count, 'is-ok');
            pushLog('Запрос документов отправлен на ' + d.to);
          }
        } catch (e) {
          say('Ошибка отправки: ' + (e && e.message ? e.message : 'сеть'), 'is-err');
        } finally {
          b.disabled = false;
        }
      });
    });
    qa('[data-act="volask-fill"]').forEach((b) => {
      b.addEventListener('click', () => {
        const root = q('[data-volask-root]');
        if (root) root.classList.add('is-filling');
        const first = q('[data-pos-field="volume"]');
        if (first) { first.focus(); first.select(); }
      });
    });
    qa('[data-act="volask-file"]').forEach((b) => {
      b.addEventListener('click', () => {
        const inp = q('[data-refine-input]');
        if (inp) inp.click();
      });
    });

    // ── Экспертные нормы: ИИ + веб-поиск по ЕНиР/ГЭСН ─────────────────────
    // Дефект 16.11.2026: endpoint был, кнопки не было. РП не мог подобрать
    // норму для позиций, где справочник не покрывает единицу измерения.
    qa('[data-act="expert-norms"]').forEach((b) => {
      b.addEventListener('click', async () => {
        const msg = q('[data-expert-msg]');
        const setMsg = (t, cls) => {
          if (!msg) return;
          msg.textContent = t;
          msg.className = 'mst-volask__hint' + (cls ? ' ' + cls : '');
        };
        b.disabled = true;
        setMsg('Ищу нормы: справочник + веб-поиск ЕНиР/ГЭСН. Это может занять полминуты…');
        try {
          const r = await api('/api/tkp-quick/sessions/' + encodeURIComponent(_state.uid) + '/stage/expert-norms', {
            method: 'POST', body: { limit: 12 }
          });
          const list = (r && (r.items || r.proposals)) || [];
          if (!list.length) {
            setMsg('Эксперт не нашёл норм для этих работ. Впишите часы вручную.', 'is-warn');
          } else {
            const okN = list.filter((x) => x && x.ok).length;
            // ── Нормы — ЧЕРНОВИКИ (is_active=false) ────────────────────────
            // Это защита от мусорной веб-находки: норма из рекламы подрядчика
            // не должна сама попасть в смету. РП видит число и источник,
            // затем подтверждает — только тогда норма участвует в расчёте.
            //
            // Раньше подтвердить было НЕЧЕМ: черновик лежал в справочнике с
            // is_active=false, и вторая кнопка «Подобрать» возвращала тот же
            // черновик (frozen). Замкнутый круг: норм нет, применить нельзя.
            const cards = list.filter((x) => x && x.ok && (x.norm_id || x.rate_id)).map((x) => {
              const rid = x.norm_id || x.rate_id;
              const rt = x.rate || {};
              const unit = x.unit || rt.unit || '';
              const val = x.value != null ? x.value
                : (rt.value_medium != null ? rt.value_medium : rt.value);
              const note = (x.evidence && x.evidence.note) || rt.note || '';
              return `<li class="mst-expert__row">
                <div class="mst-expert__name"><b>${esc(String(x.name || '').slice(0, 70))}</b></div>
                <div class="mst-expert__rate">${esc(String(val != null ? val : '—'))} ${esc(unit)}</div>
                <div class="mst-expert__note">${esc(String(note).slice(0, 220))}</div>
                <button type="button" class="mst-btn mst-btn--sm mst-btn--primary"
                  data-act="expert-apply" data-rate-id="${esc(String(rid))}">
                  Применить норму
                </button>
              </li>`;
            }).join('');
            setMsg('Предложено норм: ' + okN + ' из ' + list.length
              + '. Подтвердите те, что согласны применить — они пойдут в расчёт.', 'is-ok');
            const host = q('[data-expert-list]');
            if (host) host.innerHTML = '<ul class="mst-expert__list">' + cards + '</ul>';
          }
          if (typeof render === 'function') render();
        } catch (e) {
          setMsg('Не удалось подобрать нормы: ' + (e && e.message ? e.message : e), 'is-warn');
        } finally {
          b.disabled = false;
        }
      });
    });
    // ── Применить экспертную норму (подтвердить черновик) ────────────────
    // Дефект 16.11.2026: черновик сохранялся с is_active=false, а подтвердить
    // его было нечем — норма есть, применить нельзя. Теперь РП нажимает
    // «Применить норму», бэкенд ставит is_active=true и пересчитывает часы.
    qa('[data-act="expert-apply"]').forEach((b) => {
      b.addEventListener('click', async () => {
        const rid = b.getAttribute('data-rate-id');
        const msg = q('[data-expert-msg]');
        const setMsg = (t, cls) => {
          if (!msg) return;
          msg.textContent = t;
          msg.className = 'mst-volask__hint' + (cls ? ' ' + cls : '');
        };
        if (!rid) { setMsg('Норма не найдена — подберите заново.', 'is-warn'); return; }
        b.disabled = true;
        setMsg('Применяю норму и пересчитываю часы…');
        try {
          const r = await api('/api/tkp-quick/sessions/'
            + encodeURIComponent(_state.uid) + '/stage/expert-norms/apply', {
            method: 'POST', body: { rate_id: Number(rid) }
          });
          const rc = (r && r.recalc) || {};
          setMsg('Норма применена. Покрыто позиций: '
            + (rc.covered != null ? rc.covered : '?') + ' из '
            + (rc.total != null ? rc.total : '?') + '. Проверьте часы в таблице.', 'is-ok');
          if (typeof loadStage === 'function') { await loadStage(); }
          else if (typeof render === 'function') render();
        } catch (e) {
          setMsg('Не удалось применить: ' + (e && e.message ? e.message : e), 'is-warn');
          b.disabled = false;
        }
      });
    });

    // ── Дозаполнение объёмов: словами или файлом ──────────────────────────
    qa('[data-act="refine-send"]').forEach((b) => {
      b.addEventListener('click', () => refineDv());
    });
    qa('[data-act="refine-file"]').forEach((b) => {
      b.addEventListener('click', () => {
        const inp = q('[data-refine-input]');
        if (inp) inp.click();
      });
    });
    qa('[data-refine-input]').forEach((inp) => {
      inp.addEventListener('change', () => {
        if (inp.files && inp.files.length) refineDv(inp.files);
      });
    });
    qa('[data-refine-text]').forEach((ta) => {
      // Ctrl+Enter отправляет: в модалке это привычнее, чем искать кнопку.
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          refineDv();
        }
      });
    });
    // Технология: аккордеон + правка
    qa('[data-act="toggle-tech"]').forEach((b) => {
      b.addEventListener('click', () => {
        const card = b.closest('[data-tech]');
        if (!card) return;
        const open = card.classList.toggle('is-open');
        b.setAttribute('aria-expanded', String(open));
      });
    });
    qa('[data-tech-input]').forEach((ta) => {
      ta.addEventListener('change', () => {
        patchPosition(ta.dataset.techInput, { tech_equip: ta.value.trim() });
      });
    });
    // ── Своя норма (требование РП 17.11.2026) ──────────────────────────────
    // Переключатель включает/выключает ручную норму, поле задаёт значение.
    // Пустое значение = «своя норма без числа» — считаем ноль и предупреждаем
    // через существующую проверку плана (без срока дальше не пустит).
    qa('[data-norm-ov-on]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const id = cb.dataset.normOvOn;
        const cur = (_state.state && _state.state.positions || []).find((x) => x.id === id) || {};
        const ov = cur.norm_override || {};
        patchPosition(id, {
          norm_override: Object.assign({}, ov, {
            enabled: cb.checked,
            work_days: cb.checked ? (ov.work_days != null ? ov.work_days : null) : null,
            by_user: cb.checked ? true : false,
            at: new Date().toISOString()
          })
        });
      });
    });
    qa('[data-norm-ov-val]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const id = inp.dataset.normOvVal;
        const cur = (_state.state && _state.state.positions || []).find((x) => x.id === id) || {};
        const ov = cur.norm_override || {};
        const v = Number(String(inp.value).replace(',', '.'));
        patchPosition(id, {
          norm_override: Object.assign({}, ov, {
            enabled: true,
            work_days: Number.isFinite(v) && v > 0 ? v : null,
            by_user: true,
            at: new Date().toISOString()
          })
        });
      });
    });
    // Решение
    qa('[data-act="decide"]').forEach((b) => {
      b.addEventListener('click', () => {
        s.state = s.state || {};
        s.state.decision = Object.assign({}, s.state.decision || {}, { go: b.dataset.go === '1' });
        render();
      });
    });
    qa('[data-check-input]').forEach((inp) => {
      inp.addEventListener('change', () => {
        s.checklistAnswers = s.checklistAnswers || {};
        s.checklistAnswers[inp.dataset.checkInput] = inp.value.trim();
        const box = inp.closest('.mst-check');
        if (box) {
          const done = inp.value.trim().length > 0;
          box.classList.toggle('is-done', done);
          box.classList.toggle('is-missing', !done);
          box.querySelector('.mst-check__n').textContent = done ? '✓' : box.querySelector('.mst-check__n').textContent;
        }
      });
    });
    // План: люди/сутки
    qa('[data-calc-field]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const tr = inp.closest('[data-calc]');
        if (!tr) return;
        const v = Number(String(inp.value).replace(',', '.'));
        patchCalc(tr.dataset.calc, inp.dataset.calcField, Number.isFinite(v) && v > 0 ? v : null);
      });
    });
    // Калибровка: чекбоксы
    qa('[data-calib]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const row = (_state.calibration || []).find((c) => c.code === cb.dataset.calib);
        if (row) row.train = cb.checked;
      });
    });
  }

  // ── сеть ─────────────────────────────────────────────────────────────────
  /** Загрузить выбранные файлы в сессию и показать, что распозналось. */
  async function uploadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const list = q('[data-upload-list]');
    if (list) list.innerHTML = files.map((f) =>
      `<div class="mst-uploadrow" data-pending="${esc(f.name)}">
         <span class="mst-uploadrow__name">${esc(f.name)}</span>
         <span class="mst-uploadrow__state">загружаю…</span>
       </div>`).join('');

    for (const f of files) {
      try {
        const fd = new FormData();
        fd.append('file', f, f.name);
        const res = await fetch(
          `/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage/files`,
          { method: 'POST', headers: { Authorization: 'Bearer ' + token() }, body: fd }
        );
        const d = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(d.error || d.message || ('HTTP ' + res.status));
        const row = q(`[data-pending="${CSS.escape(f.name)}"]`);
        if (row) {
          const st = row.querySelector('.mst-uploadrow__state');
          st.textContent = d.file && d.file.has_text ? 'текст распознан' : 'нет текста — опишите объёмы';
          row.classList.add(d.file && d.file.has_text ? 'is-ok' : 'is-warn');
        }
        if (d.attachments) {
          _state.attachments = d.attachments;
          pushLog(`Документ приложен: ${f.name}`);
        }
      } catch (e) {
        const row = q(`[data-pending="${CSS.escape(f.name)}"]`);
        if (row) {
          row.classList.add('is-err');
          row.querySelector('.mst-uploadrow__state').textContent = e.message;
        }
      }
    }
    // Перерисовываем список документов, чтобы приложенные были видны в шапке этапа.
    if (_state.stage === 'intake') render();
  }

  /**
   * Дозаполнить ведомость словами или файлом.
   *
   * Отправляет текст в /stage/refine. Файл сначала распознаётся через
   * /stage/files (там OCR), затем его текст уходит в том же запросе —
   * чтобы модель видела объёмы из документа, а не только имя файла.
   */
  /**
   * Пересчитать всё по ТЕКУЩИМ объёмам — без повторного разбора документов.
   *
   * ── Зачем (требование РП 14.11.2026) ───────────────────────────────────
   * РП правит объём или единицу в ведомости. Раньше правка только записывалась
   * в состояние: нормы, люди, срок и МТР оставались от прежнего разбора, и
   * РП видел цифры, которые уже не соответствовали данным.
   *
   * Здесь сервер заново гоняет нормы по текущим позициям (без модели — это
   * арифметика по справочнику), строит план, считает срок по графику
   * периодов и пересобирает МТР. Модель не вызывается: разбор документов
   * стоит минуты и токены, а объёмы уже есть.
   */
  async function recalcAll(btn) {
    const msgEl = q('[data-recalc-msg]');
    const say = (text, cls) => {
      if (!msgEl) return;
      msgEl.textContent = text;
      msgEl.className = 'mst-recalc-msg' + (cls ? ' ' + cls : '');
    };
    if (btn) { btn.disabled = true; btn.classList.add('is-busy'); }
    say('Пересчитываю: нормы, люди, срок по графику, МТР…');

    try {
      const res = await fetch(
        `/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage/recalc`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
          body: JSON.stringify({ expected_version: _state.version })
        }
      );
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.ok) {
        say(d.error || ('Не удалось пересчитать (HTTP ' + res.status + ')'), 'is-err');
        return;
      }

      const s = d.summary || {};
      const p = d.plan || {};
      const bp = d.by_periods || {};
      const parts = [];
      if (s.positions != null) {
        parts.push('нормы ' + (s.calculated || 0) + '/' + s.positions
          + ' (' + (s.coverage_pct || 0) + '%)');
      }
      if (p.crews) parts.push(p.crews + ' бр / ' + (p.headcount_shift || 0) + ' чел');
      if (bp.peak_crews) parts.push('пик ' + bp.peak_crews + ' бр (' + bp.peak_people + ' чел)');
      if (bp.calendar_days) parts.push('срок ' + bp.calendar_days + ' кал. дн');
      if (d.mtr_count != null) parts.push('МТР ' + d.mtr_count + ' стр');
      say('Готово: ' + parts.join(' · '), 'is-ok');

      // Показываем вопросы: без них РП не поймёт, почему норма не сошлась.
      const qs = Array.isArray(d.questions) ? d.questions : [];
      if (qs.length) {
        const lines = qs.slice(0, 8).map((x) => '— ' + (x.name || x.id) + ': ' + x.error);
        const more = qs.length > 8 ? '\n… ещё ' + (qs.length - 8) : '';
        // eslint-disable-next-line no-console
        console.info('[recalc] требуют ввода:\n' + lines.join('\n') + more);
      }

      // Данные на сервере обновились — берём состояние из ответа и
      // перерисовываем, чтобы РП увидел новые сроки/бригады/МТР.
      if (d.state) _state.state = d.state;
      if (d.version != null) _state.version = d.version;
      render();
    } catch (e) {
      say('Ошибка пересчёта: ' + (e && e.message ? e.message : 'сеть'), 'is-err');
    } finally {
      if (btn) { btn.disabled = false; btn.classList.remove('is-busy'); }
    }
  }

  async function refineDv(fileList) {
    const msgEl = q('[data-refine-msg]');
    const ta = q('[data-refine-text]');
    const message = ta ? String(ta.value || '').trim() : '';
    const files = Array.from(fileList || []);

    if (!message && !files.length) {
      if (msgEl) msgEl.textContent = 'Напишите объёмы словами или приложите файл';
      if (ta) ta.focus();
      return;
    }

    const say = (text, cls) => {
      if (!msgEl) return;
      msgEl.textContent = text;
      msgEl.className = 'mst-refine__msg' + (cls ? ' ' + cls : '');
    };

    say('Отправляю Мимиру…');

    try {
      // 1. Файлы: OCR делает сервер, нам нужен текст для промпта.
      const payloadFiles = [];
      for (const f of files) {
        const fd = new FormData();
        fd.append('file', f, f.name);
        const res = await fetch(
          `/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage/files`,
          { method: 'POST', headers: { Authorization: 'Bearer ' + token() }, body: fd }
        );
        const d = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(d.error || ('HTTP ' + res.status));
        if (d.attachments) _state.attachments = d.attachments;
        const text = (d.file && (d.file.text || d.file.ocr_text)) || '';
        if (text) payloadFiles.push({ filename: f.name, text });
        else say('Файл «' + f.name + '» без текста — опишите объёмы словами');
      }

      // 2. Пересборка ведомости с мержем: правки РП не теряются.
      const res = await fetch(
        `/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage/refine`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
          body: JSON.stringify({
            message: message || undefined,
            files: payloadFiles,
            expected_version: _state.version
          })
        }
      );
      const d = await res.json().catch(() => ({}));
      if (!res.ok || d.ok === false) throw new Error(d.error || ('HTTP ' + res.status));

      if (d.state) _state.state = d.state;
      if (d.version != null) _state.version = d.version;
      if (ta) ta.value = '';

      const parts = [];
      if (d.added) parts.push('новых позиций: ' + d.added);
      if (d.filled) parts.push('заполнено полей: ' + d.filled);
      pushLog('Ведомость дополнена' + (parts.length ? ' — ' + parts.join(', ') : ''));
      render();
      toast('Мимир', 'Ведомость обновлена' + (parts.length ? ': ' + parts.join(', ') : ''), 'ok');
    } catch (e) {
      say(e.message || 'Не удалось дополнить', 'is-err');
      toast('Мимир', e.message || 'Не удалось дополнить ведомость', 'err');
    }
  }

  async function loadStage() {
    const d = await api(`/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage`);
    _state.stage = d.stage || 'intake';
    _state.state = d.state || {};
    _state.version = d.version || 0;
    _state.canFinishTech = d.can_finish_tech || null;
    _state.categories = d.categories || [];
    // Документы тендера с реальной длиной текста (дефект 17.11.2026):
    // сервер отдаёт их отдельным полем, а не только `tz_attachments`.
    if (Array.isArray(d.documents)) _state.documents = d.documents;
    // ── Снимок разбора для этапа «Данные» (дефект 18.11.2026) ───────────
    // `readDocs` никто не заполнял, и экран чтения ТЗ показывал скелетон
    // даже когда всё было прочитано. Собираем из того, что сервер реально
    // отдал: имя, размер, длина текста, статус OCR — плюс итог разбора.
    // Это НЕ дубль `documents`: здесь только то, что показываем на шаге.
    _state.readDocs = (Array.isArray(d.documents) ? d.documents : []).map((x) => ({
      name: x.original_name || x.filename || 'документ',
      size: x.size || null,
      chars: Number(x.text_len) || 0,
      ocr_status: x.ocr_status || null
    }));
    // Вопросы для звонка и контакт считаются на сервере по сохранённым объёмам
    // и ТЗ — так они есть и при возврате к этапу, а не только сразу после анализа.
    if (d.call_questions) _state.callQuestions = d.call_questions;
    if (d.contact) _state.contact = d.contact;
    return d;
  }

  async function saveStage(stage, state) {
    const d = await api(`/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage`, {
      method: 'POST',
      body: { stage: stage || _state.stage, state: state || _state.state, expected_version: _state.version }
    });
    _state.stage = d.stage;
    _state.state = d.state;
    _state.version = d.version;
    return d;
  }

  async function answerGap(gapId, body) {
    if (_busy) return;
    _busy = true;
    try {
      const d = await api(`/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage/answer`, {
        method: 'POST',
        body: Object.assign({ gap_id: gapId, expected_version: _state.version }, body)
      });
      _state.stage = d.stage;
      _state.state = d.state;
      _state.version = d.version;
      pushLog(body.later ? 'Отложено — можно вернуться' : 'Ответ принят');
      render();
    } catch (e) {
      handleError(e);
    } finally {
      _busy = false;
    }
  }

  async function patchPosition(positionId, patch) {
    try {
      const cur = (_state.state.positions || []).find((p) => p.id === positionId);
      const merged = Object.assign({}, cur || {}, patch);
      const positions = (_state.state.positions || []).map((p) => (p.id === positionId ? merged : p));
      const d = await api(`/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage/patch`, {
        method: 'POST',
        body: { state: Object.assign({}, _state.state, { positions }), expected_version: _state.version }
      });
      _state.state = d.state;
      _state.version = d.version;
      _state.canFinishTech = d.can_finish_tech || _state.canFinishTech;
      pushLog(`Позиция обновлена: ${merged.name || positionId}`);
      render();
    } catch (e) {
      handleError(e);
    }
  }

  /**
   * Сохранить бригаду. Отдельный путь от позиций: сервер меняет ТОЛЬКО
   * `crew`, а не всё состояние. Иначе фронт, не знающий нового поля,
   * затирал бы состав на каждой правке ДВ.
   *
   * @param {object} patch — { roles?, shifts_per_day?, reset? }
   */
  /** Сохранить график заездов: меняется ТОЛЬКО `visit_plan`. */
  async function patchVisits(visits) {
    try {
      const d = await api(`/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage/patch`, {
        method: 'POST',
        body: { visits, expected_version: _state.version }
      });
      if (d && d.state) _state.state = d.state;
      if (d && d.version) _state.version = d.version;
      pushLog('График заездов сохранён: ' + ((visits && visits.length) || 0));
      render();
    } catch (e) {
      handleError(e);
    }
  }

  async function patchCrew(patch) {
    try {
      const d = await api(`/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage/patch`, {
        method: 'POST',
        body: { crew: patch, expected_version: _state.version }
      });
      if (d && d.state) _state.state = d.state;
      if (d && d.version) _state.version = d.version;
      if (d && d.crew_preview && _state.state) {
        _state.state.crew = Object.assign({}, _state.state.crew || {}, {
          preview: d.crew_preview,
          work_days: d.crew_preview.work_days
        });
      }
      const pv = d && d.crew_preview;
      if (pv && pv.fits_window === false) {
        toast('Бригада', `Не успеваем: ${pv.work_days} сут против окна ${pv.window_days}. `
          + `Нужно ${pv.needed_people} чел.`, 'warn');
      }
      render();
    } catch (e) {
      handleError(e);
    }
  }

  /** Текущий состав из состояния — в виде, который понимает сервер. */
  function crewRolesFromState() {
    const crew = (_state.state && _state.state.crew) || null;
    return crew && Array.isArray(crew.roles) ? crew.roles : [];
  }

  /** Добавить позицию вручную: пустая строка, которую заполняет РП. */
  async function addPosition() {
    const positions = (_state.state.positions || []).slice();
    const id = 'p' + (positions.length + 1) + '-' + Date.now().toString(36).slice(-4);
    positions.push({
      id, name: 'Новая позиция', category_code: null, method_code: null,
      volume: null, unit: '', fouling: null, tech_equip: null,
      tech_status: 'rp', approved: false, needs_classification: true,
      problems: ['категория не определена'], objects: [], source_ref: null
    });
    try {
      const d = await api(`/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage/patch`, {
        method: 'POST',
        body: { state: Object.assign({}, _state.state, { positions }), expected_version: _state.version }
      });
      _state.state = d.state;
      _state.version = d.version;
      pushLog('Добавлена позиция — заполните объём и метод');
      render();
      // Сразу ставим курсор в название новой строки.
      const row = q(`[data-pos="${id}"] [data-pos-field="name"]`);
      if (row) { row.focus(); row.select(); }
    } catch (e) { handleError(e); }
  }

  async function deletePosition(positionId) {
    const positions = (_state.state.positions || []).filter((p) => p.id !== positionId);
    try {
      const d = await api(`/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage/patch`, {
        method: 'POST',
        body: { state: Object.assign({}, _state.state, { positions }), expected_version: _state.version }
      });
      _state.state = d.state;
      _state.version = d.version;
      pushLog('Позиция удалена');
      render();
    } catch (e) { handleError(e); }
  }

  /** Согласовать все позиции, у которых метод и объём заполнены. */
  async function approveAll() {
    const positions = (_state.state.positions || []).map((p) => (
      (!p.needs_classification && p.method_code && Number(p.volume) > 0)
        ? Object.assign({}, p, { approved: true })
        : p
    ));
    const n = positions.filter((p) => p.approved).length;
    try {
      const d = await api(`/api/tkp-quick/sessions/${encodeURIComponent(_state.uid)}/stage/patch`, {
        method: 'POST',
        body: { state: Object.assign({}, _state.state, { positions }), expected_version: _state.version }
      });
      _state.state = d.state;
      _state.version = d.version;
      pushLog(`Согласовано позиций: ${n}`);
      render();
    } catch (e) { handleError(e); }
  }

  function patchCalc(calcId, field, value) {
    const plan = _state.plan || (_state.state && _state.state.calc);
    if (!plan || !Array.isArray(plan.positions)) return;
    plan.positions = plan.positions.map((p) => (p.id === calcId ? Object.assign({}, p, { [field]: value }) : p));
    _state.plan = plan;
    _state.state = Object.assign({}, _state.state, { calc: plan });
    // Пересчёт итога на клиенте — чтобы не ждать сервер на каждую цифру.
    const groups = {};
    plan.positions.forEach((p) => {
      if (!(Number(p.days) > 0)) return;
      const g = p.parallel_group != null ? String(p.parallel_group) : '0';
      groups[g] = Math.max(groups[g] || 0, Number(p.days));
    });
    plan.work_days = Math.round(Object.values(groups).reduce((s, d) => s + d, 0) * 100) / 100;
    plan.man_hours = Math.round(plan.positions.reduce(
      (s, p) => s + (Number(p.people) || 0) * (Number(p.days) || 0)
        * (Number(p.shifts) || 2) * (Number(p.shift_hours) || 12), 0
    ));
    render();
  }

  function handleError(e) {
    if (e && e.status === 409) {
      toast('Мимир', 'Этап изменён в другой вкладке — обновляю', 'warn');
      loadStage().then(render).catch(() => {});
      return;
    }
    toast('Мимир', e.message || 'Ошибка', 'err');
    pushLog('Ошибка: ' + (e.message || 'неизвестно'));
  }

  // ── панель «Ход работы» ──────────────────────────────────────────────────
  function pushLog(text) {
    if (!_el) return;
    const log = q('[data-log]');
    if (!log) return;
    const div = document.createElement('div');
    div.className = 'mst-logline';
    div.innerHTML = `<b>✓</b><span>${esc(text)}</span>`;
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
  }

  function setLive(text, streaming) {
    if (!_el) return;
    const p = q('[data-live]');
    if (!p) return;
    p.textContent = text || '';
    p.classList.toggle('is-stream', !!streaming);
    const cancelWrap = q('[data-cancel-wrap]');
    if (cancelWrap) cancelWrap.hidden = !streaming;
  }

  async function cancelAnalyze() {
    const s = _state;
    const uid = s && (s.uid || s.sessionUid);
    if (!uid) return;
    try {
      await api(`/api/tkp-quick/sessions/${encodeURIComponent(uid)}/stage/analyze-cancel`, {
        method: 'POST',
        body: {}
      });
      setLive('Анализ отменён.', false);
      pushLog('Анализ отменён РП.');
      _busy = false;
      const cancelWrap = q('[data-cancel-wrap]');
      if (cancelWrap) cancelWrap.hidden = true;
    } catch (e) {
      handleError(e);
    }
  }

  /**
   * Полоса прогресса анализа.
   *
   * Раньше был только текст «Читаю документы…» и таймер: на большой
   * ведомости это 10–15 минут тишины. Теперь шаг присылает процент, число
   * найденных позиций и режим заездов — РП видит, что работа идёт.
   */
  function setMeter(pct, positions, visitMode) {
    if (!_el) return;
    const box = q('[data-meter]');
    if (!box) return;
    const n = Number(pct);
    if (!Number.isFinite(n)) return;
    box.hidden = false;
    const clamped = Math.max(0, Math.min(100, Math.round(n)));
    const fill = box.querySelector('[data-meter-fill]');
    const pctEl = box.querySelector('[data-meter-pct]');
    const posEl = box.querySelector('[data-meter-pos]');
    if (fill) fill.style.width = clamped + '%';
    if (pctEl) pctEl.textContent = clamped + '%';
    if (posEl) {
      const bits = [];
      if (positions != null) bits.push(positions + ' поз.');
      if (visitMode === 'continuous') bits.push('один заезд');
      else if (visitMode === 'visits') bits.push('несколько заездов');
      posEl.textContent = bits.join(' · ');
    }
  }

  function startTimer() {
    if (!_el) return;
    const started = Date.now();
    _el.timer = setInterval(() => {
      const el = q('[data-timer]');
      if (!el) return;
      const s = Math.floor((Date.now() - started) / 1000);
      el.textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    }, 1000);
  }

  /**
   * Дефолтный запуск анализа (SSE /stage/analyze).
   * Из канбана (`mimir-method-picker`) раньше onAnalyze не передавали —
   * «Далее» только ставил stage=read и молчал (карточка #95 / pt 1024).
   */
  function defaultOnAnalyze(sessionUid) {
    return async function (payload, progress) {
      const onProgress = typeof progress === 'function' ? progress : function () {};
      const uid = sessionUid;
      const r = await fetch(
        '/api/tkp-quick/sessions/' + encodeURIComponent(uid) + '/stage/analyze',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            Authorization: 'Bearer ' + token()
          },
          body: JSON.stringify({ tz_text: (payload && payload.tz_text) || '', stream: true })
        }
      );
      if (r.status === 409) {
        onProgress({
          type: 'progress', step: 'already_running',
          message: 'Анализ уже выполняется — жду завершения…', pct: 5
        });
        for (let i = 0; i < 120; i += 1) {
          await new Promise((res) => setTimeout(res, 2500));
          const st = await api(
            '/api/tkp-quick/sessions/' + encodeURIComponent(uid) + '/stage/analyze-status'
          ).catch(() => null);
          if (!st) continue;
          if (st.job && st.job.message) {
            onProgress({
              type: 'progress',
              step: st.job.step || 'wait',
              message: st.job.message,
              pct: st.job.pct,
              positions: st.job.positions
            });
          }
          if (st.done || (st.job && st.job.status === 'done')) {
            const stage = await api(
              '/api/tkp-quick/sessions/' + encodeURIComponent(uid) + '/stage'
            ).catch(() => null);
            return Object.assign({ ok: true }, stage || {});
          }
          if (st.job && st.job.status === 'error') {
            throw new Error(st.job.error || 'Анализ завершился с ошибкой');
          }
        }
        throw new Error('Таймаут ожидания идущего анализа');
      }
      let d = null;
      if (r.ok && r.body && String(r.headers.get('content-type') || '').includes('text/event-stream')) {
        const reader = r.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const parts = buffer.split('\n\n');
          buffer = parts.pop() || '';
          for (const part of parts) {
            const line = part.trim();
            if (!line.startsWith('data:')) continue;
            let evt = null;
            try { evt = JSON.parse(line.slice(5)); } catch (_) { continue; }
            if (evt.type === 'result') d = evt;
            else if (evt.type === 'error') throw new Error(evt.error || 'Анализ не удался');
            else onProgress(evt);
          }
        }
      } else {
        d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error((d && d.error) || ('HTTP ' + r.status));
      }
      if (!d) throw new Error('Анализ не вернул результат');
      if (!d.ok) throw new Error(d.error || 'Анализ не удался');
      return d;
    };
  }

  // ── основной вход ────────────────────────────────────────────────────────
  /**
   * open({ sessionUid, title, subtitle, tenderId, phase })
   * phase: 'analysis' | 'calc' — влияет только на подписи и набор этапов.
   */
  async function open(opts) {
    const o = opts || {};
    if (!o.sessionUid) {
      toast('Мимир', 'Нет сессии — начните анализ из карточки тендера', 'err');
      return;
    }
    // Канбан / method-picker не передают onAnalyze — подставляем дефолт.
    if (typeof o.onAnalyze !== 'function' && o.manual !== true) {
      o.onAnalyze = defaultOnAnalyze(o.sessionUid);
    }
    _el = {};
    _state = {
      uid: o.sessionUid,
      tenderId: o.tenderId,
      preTenderId: o.preTenderId || null,
      phase: o.phase === 'calc' ? 'calc' : 'analysis',
      stage: 'intake',
      state: {},
      version: 0,
      manual: o.manual === true,
      title: o.title || (o.phase === 'calc' ? 'Просчёт тендера' : 'Анализ тендера'),
      subtitle: o.subtitle || '',
      tzText: o.tzText || '',
      attachments: o.attachments || [],
      // Ссылка на расширенный путь (Conductor) — показывается в футере.
      extendedHref: o.extendedHref || null
    };

    const holder = document.createElement('div');
    holder.innerHTML = shellHtml();
    const wrap = holder.firstElementChild;
    _el.wrap = wrap;
    document.body.appendChild(wrap);
    document.body.style.overflow = 'hidden';

    // Закрытие: Esc, клик по оверлею, крестик.
    const close = () => {
      clearInterval(_el.timer);
      try { wrap.remove(); } catch (_) {}
      document.body.style.overflow = '';
      _el = null;
      _state = null;
      if (typeof o.onClose === 'function') o.onClose();
    };
    _el.close = close;
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      if (e.key === 'Tab') {
        const f = qa('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
          .filter((x) => !x.disabled && x.offsetParent !== null);
        if (!f.length) return;
        const first = f[0];
        const last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    wrap.addEventListener('keydown', onKey);

    const overlay = wrap;
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });

    q('[data-act="close"]').addEventListener('click', close);
    qa('[data-act="close"]').forEach((b) => b.addEventListener('click', close));

    q('[data-act="toggle-side"]').addEventListener('click', () => {
      const side = q('[data-side]');
      // На узком экране (≤560) сворачиваем/разворачиваем целиком, на широком
      // панель остаётся колонкой и кнопка просто скрывает содержимое.
      const narrow = window.matchMedia('(max-width: 560px)').matches;
      side.classList.toggle(narrow ? 'is-open' : 'is-collapsed');
    });

    // ── Чат с Мимиром (требование РП 17.11.2026) ──────────────────────────
    // Полноэкранный чат, а не боковая панель. Видит ТОЛЬКО этот тендер:
    // передаём его id. Открыл другой — другой чат, прошлый разговор не
    // смешивается (беседа привязана к ref на сервере).
    const chatBtn = q('[data-act="chat"]');
    if (chatBtn) {
      chatBtn.addEventListener('click', () => {
        if (!window.AsgardMimirChat || typeof window.AsgardMimirChat.open !== 'function') {
          toast('Мимир', 'Чат недоступен — обновите страницу', 'err');
          return;
        }
        window.AsgardMimirChat.open({
          tender_id: _state && _state.tenderId ? _state.tenderId : null
        });
      });
    }

    // Навигация по рельсу (только назад)
    wrap.addEventListener('click', async (e) => {
      const step = e.target.closest('[data-goto]');
      if (!step || step.disabled) return;
      const to = step.dataset.goto;
      if (to === _state.stage) return;
      try {
        const d = await saveStage(to, _state.state);
        _state.stage = d.stage;
        render();
      } catch (err) { handleError(err); }
    });

    q('[data-act="back"]').addEventListener('click', async () => {
      const idx = STAGE_ORDER.indexOf(_state.stage);
      if (idx <= 0) return;
      const to = STAGE_ORDER[idx - 1];
      try {
        const d = await saveStage(to, _state.state);
        _state.stage = d.stage;
        render();
      } catch (err) { handleError(err); }
    });

    q('[data-act="next"]').addEventListener('click', () => onNext(o));
    const cancelBtn = q('[data-act="cancel-analyze"]');
    if (cancelBtn) cancelBtn.addEventListener('click', () => cancelAnalyze());

    startTimer();
    render();

    // Подтягиваем состояние этапа с сервера: продолжение с места.
    // ВАЖНО: после loadStage обязательно render — иначе кнопка и экран остаются
    // от начального stage='intake', хотя сервер уже на другом этапе.
    try {
      await loadStage();
      // Ручной режим: «Приём» и «Чтение ТЗ» бессмысленны — документы не разбирались.
      if (_state.manual && ['intake', 'read'].includes(_state.stage)) {
        try {
          const d = await saveStage('dv', _state.state);
          _state.stage = d.stage;
          _state.state = d.state;
          _state.version = d.version;
        } catch (e) {
          console.warn('[Mimir] manual: переход на dv не удался:', e && e.message);
        }
      }
      render();
      updateStatusChip();
      // Если analyze ещё бежит после закрытия модалки — подписываемся, не стартуем заново.
      // В ручном режиме ИИ не запускался: подписка на «чужой» прогон
      // показала бы РП «анализ идёт» и он ждал бы впустую.
      const attached = _state.manual ? false : await attachRunningAnalyze(o);
      if (attached) {
        /* live уже обновляется poll'ом */
      } else if (_state.manual) {
        setLive('Ручной режим: документы не разбирались. Заполните блоки сами.', false);
      } else if (_state.stage === 'clarify') {
        setLive('Жду ответа на вопросы — без них считать нельзя.', false);
      } else if (_state.stage === 'intake') {
        setLive('Готов начать: прочитаю ТЗ и покажу объёмы.', false);
      } else {
        setLive(`Этап: ${STAGE_LABELS[_state.stage] || _state.stage}`, false);
      }
    } catch (e) {
      handleError(e);
    }
  }

  /**
   * Attach к in-flight analyze: poll analyze-status, пока running.
   * Close модалки не убивает job — только этот watch.
   */
  async function attachRunningAnalyze(opts) {
    const s = _state;
    const uid = s && (s.uid || s.sessionUid);
    if (!uid) return false;
    let st = null;
    try {
      st = await api(`/api/tkp-quick/sessions/${encodeURIComponent(uid)}/stage/analyze-status`);
    } catch (_) { return false; }
    if (!st || !st.running || !st.job) return false;

    _busy = true;
    setLive(st.job.message || 'Анализ продолжается…', true);
    if (st.job.pct != null) setMeter(st.job.pct, st.job.positions, null);
    pushLog('Подхватил идущий анализ — жду завершения.');

    const poll = async () => {
      if (!_el) return; // модалку закрыли — watch стоп, job на сервере жив
      let cur = null;
      try {
        cur = await api(`/api/tkp-quick/sessions/${encodeURIComponent(uid)}/stage/analyze-status`);
      } catch (_) {
        setTimeout(poll, 3000);
        return;
      }
      if (!cur || !cur.job) { _busy = false; return; }
      if (cur.job.message) setLive(cur.job.message, cur.running);
      if (cur.job.pct != null) setMeter(cur.job.pct, cur.job.positions, null);
      if (cur.running) {
        setTimeout(poll, 2500);
        return;
      }
      _busy = false;
      try {
        await loadStage();
        render();
        updateStatusChip();
        setLive(cur.job.status === 'done'
          ? 'Анализ завершён — проверьте объёмы.'
          : ('Анализ: ' + (cur.job.error || cur.job.message || 'остановлен')), false);
        if (typeof opts.onAnalyzeDone === 'function' && cur.job.status === 'done') {
          opts.onAnalyzeDone(cur);
        }
      } catch (e) { handleError(e); }
    };
    setTimeout(poll, 2000);
    return true;
  }

  /** Статус-чип в шапке обновляется вместе с этапом. */
  function updateStatusChip() {
    const meta = q('.mst-head__meta');
    if (!meta) return;
    // Не трогаем чип режима: он первый в шапке, и раньше статус затирал его.
    const old = meta.querySelector('.mst-chip:not(.mst-chip--manual)');
    const map = {
      clarify: { kind: 'wait', text: 'Ждёт вас' },
      done: { kind: 'done', text: 'Готово' },
      nogo: { kind: 'wait', text: 'Не подаём' },
      read: { kind: 'thinking', text: 'Думает' }
    };
    const sc = map[_state.stage] || null;
    const html = statusChip(sc) || `<span class="mst-chip"><i></i>${esc(STAGE_LABELS[_state.stage] || _state.stage)}</span>`;
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    const fresh = tmp.firstElementChild;
    if (old && fresh) old.replaceWith(fresh);
    else if (fresh) meta.insertBefore(fresh, meta.firstChild);
  }

  /**
   * После закрытия анализа предложить сразу перейти к просчёту.
   *
   * Единый контур: сессия одна, поэтому переход не начинает работу заново —
   * объёмы, технология и решение уже сохранены в ней.
   */
  function confirmCalcNext(opts) {
    const go = () => {
      try { _el.close(); } catch (_) {}
      if (typeof opts.onOpenCalc === 'function') opts.onOpenCalc();
    };
    if (window.AsgardConfirm && typeof window.AsgardConfirm.open === 'function') {
      window.AsgardConfirm.open({
        title: 'Анализ закрыт',
        body: 'Объёмы и технология сохранены. <b>Перейти к просчёту?</b> '
          + 'Смета, МТР, бригада и ТКП считаются по этому же разбору — заново ничего не вводится.',
        okText: 'Перейти к просчёту',
        cancelText: 'Позже',
        danger: false
      }).then((ok) => { if (ok) go(); }).catch(() => { /* оставляем в анализе */ });
      return;
    }
    // Без диалога — просто переходим, это ожидаемый следующий шаг.
    go();
  }

  async function onNext(opts) {
    const s = _state;
    if (!s || _busy) return;

    // Кнопка «Закрыть» на терминальных экранах.
    if (s.stage === 'done' || s.stage === 'nogo') {
      _el.close();
      return;
    }

    // C1 / застрявший read: запуск анализа
    // После бага без onAnalyze сессии зависали на stage=read — «Далее»
    // должен уметь стартовать анализ и оттуда.
    if (s.stage === 'intake' || s.stage === 'read') {
      const tz = (s.draft && s.draft.tz_text) || s.tzText || '';
      const hasPositions = Array.isArray(s.state && s.state.positions) && s.state.positions.length > 0;
      if (s.stage === 'read' && hasPositions) {
        try {
          const d = await saveStage('dv', s.state);
          s.stage = d.stage || 'dv';
          render();
        } catch (e) { handleError(e); }
        return;
      }
      if (typeof opts.onAnalyze !== 'function') {
        toast('Мимир', 'Модуль анализа не подключён — обновите страницу (Ctrl+F5)', 'err');
        return;
      }
      _busy = true;
      setLive('Отправляю ТЗ в анализ…', true);
      try {
        if (typeof opts.onStart === 'function') {
          await opts.onStart({ tz_text: tz, attachments: s.attachments });
        }
        await saveStage('read', s.state);
        render();
        setLive('Читаю документы и вытаскиваю объёмы…', true);
        const res = await opts.onAnalyze({ tz_text: tz }, function (evt) {
          if (!evt || !evt.message) return;
          if (evt.pct != null) setMeter(evt.pct, evt.positions, evt.visit_mode);
          setLive(evt.message, evt.type !== 'start' && evt.step !== 'dv_ready');
          if (evt.step !== 'heartbeat' && evt.type !== 'start') {
            pushLog(evt.message);
          }
        });
        if (res && res.state) { s.state = res.state; s.stage = res.stage || 'dv'; }
        if (res && res.attachments) s.attachments = res.attachments;
        if (res && res.checklist) s.checklist = res.checklist;
        if (res && res.plan) s.plan = res.plan;
        if (res && res.calibration) s.calibration = res.calibration;
        if (res && res.smetaHtml) s.smetaHtml = res.smetaHtml;
        if (res && res.dateWindow) s.dateWindow = res.dateWindow;
        if (res && res.call_questions) s.callQuestions = res.call_questions;
        if (res && res.contact) s.contact = res.contact;
        await loadStage();
        render();
        setLive(s.stage === 'clarify'
          ? 'Остановился: не хватает данных.'
          : 'Готово, проверьте объёмы.', false);
      } catch (e) {
        handleError(e);
      } finally {
        _busy = false;
      }
      return;
    }

    // C3: продолжить после закрытых пробелов
    if (s.stage === 'clarify') {
      const blocking = ((s.state && s.state.gaps) || []).filter((g) => g.blocking && !g.resolved);
      if (blocking.length) {
        toast('Мимир', `Закройте обязательные пункты: ${blocking.length}`, 'warn');
        return;
      }
      try {
        const d = await saveStage('read', s.state);
        s.stage = d.stage;
        render();
        if (typeof opts.onAnalyze === 'function') {
          setLive('Продолжаю с того места, где остановился…', true);
          const res = await opts.onAnalyze({ tz_text: (s.draft && s.draft.tz_text) || s.tzText });
          if (res && res.state) s.state = res.state;
          if (res && res.stage) s.stage = res.stage;
          render();
        }
      } catch (e) { handleError(e); }
      return;
    }

    // «Вернуться к объёмам» из сценария «объёмов нет»
    qa('[data-act="goto-dv"]').forEach((b) => {
      b.addEventListener('click', async () => {
        try {
          await saveStage('dv', _state.state);
          _state.stage = 'dv';
          render();
        } catch (e) { handleError(e); }
      });
    });

    // C4 → C5: нельзя дальше, если есть позиции без метода
    if (s.stage === 'dv') {
      const bad = ((s.state && s.state.positions) || []).filter((p) => p.needs_classification);
      if (bad.length) {
        toast('Мимир', `Позиций без метода: ${bad.length}. Укажите метод.`, 'warn');
        return;
      }
      try {
        const d = await saveStage('tech', s.state);
        s.stage = d.stage;
        render();
      } catch (e) { handleError(e); }
      return;
    }

    // C5 → C6: нельзя без технологии
    if (s.stage === 'tech') {
      const bad = ((s.state && s.state.positions) || []).filter((p) => !String(p.tech_equip || '').trim());
      if (bad.length) {
        toast('Мимир', `Без технологии: ${bad.length}. Заполните, иначе анализ не закрыть.`, 'warn');
        return;
      }
      try {
        const d = await saveStage('decision', s.state);
        s.stage = d.stage;
        render();
        if (typeof opts.onChecklist === 'function') {
          const cl = await opts.onChecklist();
          if (cl) { s.checklist = cl; render(); }
        }
      } catch (e) { handleError(e); }
      return;
    }

    // C6 → закрытие анализа. Смета на этом этапе НЕ считается: анализ
    // заканчивается решением «подаём / не подаём», просчёт идёт отдельно.
    if (s.stage === 'decision') {
      const d = (s.state && s.state.decision) || {};
      if (d.go == null) {
        toast('Мимир', 'Выберите: подаём или не подаём', 'warn');
        return;
      }
      if (d.go === false) {
        const reason = (s.draft && s.draft.reject_reason) || d.reason || '';
        if (reason.trim().length < 5) {
          toast('Мимир', 'Укажите причину отказа', 'warn');
          return;
        }
        s.state.decision = { go: false, reason: reason.trim() };
        try {
          if (typeof opts.onDecide === 'function') {
            await opts.onDecide({ go: false, reason: reason.trim(), state: s.state });
          }
          const out = await saveStage('nogo', s.state);
          s.stage = out.stage;
          render();
        } catch (e) { handleError(e); }
        return;
      }

      // Обязательный чек-лист: анализ не закрывается без ответов.
      const answers = s.checklistAnswers || {};
      const missing = ((s.checklist && s.checklist.items) || [])
        .filter((it) => it.required !== false && !String(answers[it.id] || it.answer || '').trim());
      if (missing.length) {
        toast('Мимир', `Чек-лист: не заполнено ${missing.length}`, 'warn');
        return;
      }
      try {
        if (typeof opts.onDecide === 'function') {
          await opts.onDecide({ go: true, answers, state: s.state });
        }
        const out = await saveStage('done', s.state);
        s.stage = out.stage;
        render();
        setLive('Анализ закрыт: решение «подаём» зафиксировано. Просчёт — отдельным запуском.', false);
        // Единый контур: из анализа сразу в просчёт той же сессии.
        // Раньше РП закрывал модалку и искал тендер в реестре заново.
        if (typeof opts.onOpenCalc === 'function') {
          confirmCalcNext(opts);
        }
      } catch (e) { handleError(e); }
      return;
    }

    // C7 → C8: план
    if (s.stage === 'calc_plan') {
      // ── План берём из состояния, а не из несуществующего поля ────────────
      // `s.plan` живёт только в памяти вкладки и заполняется ответом
      // `/stage/analyze`. После перезагрузки он пуст, а настоящий план лежит
      // в `s.state.calc` — именно туда его пишет `patchCalc`. Из-за этого
      // повторное нажатие «Дальше» сохраняло `{calc:{positions:[]}}`, и
      // тех-план с бригадой выглядели пустыми (тендер 2172).
      const plan = (s.plan && Array.isArray(s.plan.positions) && s.plan.positions.length)
        ? s.plan
        : ((s.state && s.state.calc) || {});
      if (!Array.isArray(plan.positions) || !plan.positions.length) {
        toast('Мимир', 'План не собран: нет позиций. Вернитесь к объёмам и нажмите «Дальше».', 'warn');
        return;
      }
      const bad = (plan.positions || []).filter((p) => !(Number(p.people) > 0) || !(Number(p.days) > 0));
      if (bad.length) {
        toast('Мимир', `Без людей или срока: ${bad.length}`, 'warn');
        return;
      }
      const expertUnconfirmed = (plan.positions || []).filter((p) => p.source === 'expert' && !p.approved);
      if (expertUnconfirmed.length) {
        toast('Мимир', `Подтвердите экспертную оценку: ${expertUnconfirmed.length}`, 'warn');
        return;
      }
      try {
        s.state = Object.assign({}, s.state, { calc: plan });
        await saveStage('calc_smeta', s.state);
        s.stage = 'calc_smeta';
        setLive('Собираю предварительную смету…', true);
        if (typeof opts.onSmeta === 'function') {
          const res = await opts.onSmeta({ state: s.state, plan });
          if (res && res.calibration) s.calibration = res.calibration;
          if (res && res.smetaHtml) s.smetaHtml = res.smetaHtml;
        }
        render();
      } catch (e) { handleError(e); }
      return;
    }

    // C8 → done: сохранение и обучение
    if (s.stage === 'calc_smeta') {
      _busy = true;
      setLive('Сохраняю и обучаю справочник…', true);
      try {
        if (typeof opts.onSave === 'function') {
          const res = await opts.onSave({
            state: s.state,
            plan: (s.plan && Array.isArray(s.plan.positions) && s.plan.positions.length)
              ? s.plan : ((s.state && s.state.calc) || {}),
            train: (s.calibration || []).filter((c) => c.train).map((c) => c.code)
          });
          if (res && res.normLearning) {
            const nl = res.normLearning;
            pushLog(nl.kind === 'created'
              ? `Норма создана: ${nl.rate_code}`
              : (nl.rate_code ? `Норма обновлена: ${nl.rate_code}` : 'Калибровка пропущена'));
          }
        }
        const out = await saveStage('done', s.state);
        s.stage = out.stage;
        render();
        setLive('Готово. Анализ закрыт и сохранён.', false);
      } catch (e) { handleError(e); }
      finally { _busy = false; }
    }
  }

  window.AsgardMimirStages = {
    open,
    close: () => { if (_el && _el.close) _el.close(); },
    STAGE_ORDER,
    STAGE_LABELS,
    _internals: { esc, mainActionFor, nextStageOf }
  };
})();
