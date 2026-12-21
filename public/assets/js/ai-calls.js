'use strict';
/**
 * UI журнала звонков ИИ-агента «Звонки ИИ» — визуальный паритет со страницей «Телефония» (Журнал):
 *   - те же классы: telephony-page, telephony-tabs/telephony-tab, telephony-filters,
 *     tel-filter-pill, call-log-table, call-detail-panel/call-detail-overlay,
 *     telephony-kpi-wow, call-dir, call-record-play, call-status-*;
 *   - те же KPI-плитки, фильтры, вкладки, пагинация, выездная карточка звонка (drawer);
 *   - расшифровка с таймкодами и ролями, качество (балл 0–100 + BUG-флаги + метрики),
 *     действия, аудио, технические данные.
 *
 * Стили — в public/assets/css/ai-calls.css (классы .ai-calls-*, .ai-detail-*, .ai-transcript,
 * .ai-panel-tabs, .ai-metric, .ai-badge, .ai-empty, .ai-pagination). Встроенного <style> нет.
 * Доступно ролям с доступом к финансовым данным: роут #/ai-calls с roles: AI_CALLS_ROLES
 * (в синхроне с JOURNAL_ROLES на бэке).
 */
(function () {
  'use strict';

  const API = '/api/voice-realtime/journal';
  const PAGE_SIZE = 50;

  const SCENARIO_LABEL = {
    'ov-invoices': 'Согласование счетов',
    'worker-payment-check': 'Проверка выплаты',
    tickets: 'Билеты',
    'job-offer': 'Предложение работы',
    'site-invite': 'Приглашение на объект',
    'cold-recruiting': 'Холодный поиск',
  };
  const OUTCOME_LABEL = {
    approve: 'Согласовано',
    reject: 'Возврат',
    self_crm: 'Сам зайдёт в CRM',
    callback: 'Перезвонить',
    no_answer: 'Не дозвонились',
    dnc: 'DNC',
  };
  const BUG_LABEL = {
    BUG_LONG_FIRST_AUDIO: 'Долгий первый звук',
    BUG_BARGE_OVER_400MS: 'Перебивание дольше 400 мс',
    BUG_ECHO_BARGE: 'Ложное перебивание от эха',
    BUG_DOUBLE_RESPONSE: 'Двойной ответ',
    BUG_ACTIVE_RESPONSE: 'Ответ поверх активного',
    BUG_LOST_USER_TURN: 'Потеряна реплика пользователя',
    BUG_TOOL_ERROR: 'Ошибка инструмента',
    BUG_EMPTY_TRANSCRIPT: 'Пустая расшифровка',
    BUG_TRUNCATE_FALLBACK: 'Truncate fallback',
    BUG_RECONNECT: 'Разрыв соединения',
    BUG_NO_RECORDING: 'Нет записи',
    BUG_HISTORY_WRITTEN: 'Запись в call_history в тесте',
    BUG_NO_AUDIO: 'Нет звука',
    BUG_STUCK_QUEUE: 'Застрявшая очередь',
  };

  const DIR_ICONS = { inbound: '\u2199', outbound: '\u2197' };
  const DIR_LABELS = { inbound: 'Входящий', outbound: 'Исходящий' };

  const KPI_ICO = {
    total: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/></svg>',
    missed: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45c.9.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07"/><line x1="1" y1="1" x2="23" y2="23"/></svg>',
    duration: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>',
    inbound: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M17 7L7 17"/><path d="M7 7v10h10"/></svg>',
  };

  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function ui() { return window.AsgardUI || {}; }
  function toast(msg, kind) { try { if (ui().toast) ui().toast(msg, kind || 'ok'); } catch (_) {} }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso).slice(0, 16);
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getDate()) + '.' + p(d.getMonth() + 1) + '.' + d.getFullYear() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function fmtDur(ms) {
    if (ms === null || ms === undefined || ms === '') return '—';
    const n = Number(ms);
    if (!isFinite(n) || n < 0) return '—';
    const s = Math.round(n / 1000);
    return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
  }
  function fmtPhone(raw) {
    const s = raw === null || raw === undefined ? '' : String(raw).trim();
    if (!s) return '—';
    const d = s.replace(/\D/g, '');
    if (d.length === 11 && (d[0] === '7' || d[0] === '8')) {
      return '+7 (' + d.slice(1, 4) + ') ' + d.slice(4, 7) + '-' + d.slice(7, 9) + '-' + d.slice(9, 11);
    }
    if (d.length === 10) {
      return '+7 (' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6, 8) + '-' + d.slice(8, 10);
    }
    return s;
  }

  /* ── Качество (0–100) ─────────────────────────────────────────────────── */
  function hasQuality(q) {
    return q !== null && q !== undefined && q !== '' && isFinite(Number(q));
  }
  function normQ(q) {
    return Math.max(0, Math.min(100, Math.round(Number(q))));
  }
  function scoreClass(q) {
    if (!hasQuality(q)) return 'tel-text-muted';
    const n = Number(q);
    if (n < 50) return 'ai-q-bad';
    if (n < 80) return 'ai-q-warn';
    return 'ai-q-good';
  }
  function scoreText(q) {
    if (!hasQuality(q)) return '—';
    return normQ(q) + '/100';
  }
  function scoreLevel(q) {
    if (!hasQuality(q)) return 'none';
    const n = Number(q);
    if (n < 50) return 'low';
    if (n < 80) return 'medium';
    return 'high';
  }
  function qualityVerdict(q) {
    if (!hasQuality(q)) return 'Оценки пока нет';
    const n = Number(q);
    if (n < 50) return 'Есть баги — нужно чинить';
    if (n < 80) return 'Внимание';
    return 'Хорошо';
  }
  /** Радиальный индикатор качества (шкала 0–100, стрелка = q/100, цифра в кольце = q/10). */
  function qualityRadial(q, size) {
    if (!hasQuality(q)) return '';
    size = size || 34;
    const v = normQ(q);
    const n10 = v / 10;
    const r = (size / 2) - 3.5;
    const c = 2 * Math.PI * r;
    const offset = c * (1 - n10 / 10);
    const lvl = scoreLevel(q);
    const sm = size <= 32 ? ' ai-quality-radial--sm' : '';
    return '<span class="ai-quality-radial ai-quality-radial--' + lvl + sm + '" style="--radial-size:' + size + 'px" role="img" aria-label="Качество ' + v + ' из 100">' +
      '<svg viewBox="0 0 ' + size + ' ' + size + '" width="' + size + '" height="' + size + '" aria-hidden="true">' +
        '<circle class="ai-quality-radial__track" cx="' + (size / 2) + '" cy="' + (size / 2) + '" r="' + r + '"></circle>' +
        '<circle class="ai-quality-radial__fill" cx="' + (size / 2) + '" cy="' + (size / 2) + '" r="' + r + '" stroke-dasharray="' + c.toFixed(2) + '" stroke-dashoffset="' + offset.toFixed(2) + '"></circle>' +
      '</svg>' +
      '<span class="ai-quality-radial__num">' + Math.round(v / 10) + '</span>' +
    '</span>';
  }
  /** Ячейка качества: для null — один прочерк, для 0–100 — кольцо + «N/100». */
  function qualityBadge(q, size) {
    if (!hasQuality(q)) return '<span class="tel-text-muted">—</span>';
    const v = normQ(q);
    return '<span class="call-rating-badge">' + qualityRadial(v, size || 30) +
      '<span class="' + scoreClass(v) + '">' + v + '/100</span></span>';
  }

  /* ── Справочники звонка ───────────────────────────────────────────────── */
  function scenarioLabel(call) {
    const id = call && call.scenario_id;
    if (!id) return 'Звонок ИИ';
    return SCENARIO_LABEL[id] || id;
  }
  function outcomeKey(call) {
    const o = call && call.outcome;
    if (!o) return '';
    if (typeof o === 'string') return o;
    return String(o.decision || o.result || o.outcome || '');
  }
  function outcomeLabel(call) {
    const k = outcomeKey(call);
    if (!k) return '—';
    return OUTCOME_LABEL[k] || k;
  }
  function outcomeTone(key) {
    if (!key) return 'ai-badge--muted';
    if (key === 'approve' || key === 'self_crm') return 'ai-badge--ok';
    if (key === 'callback') return 'ai-badge--warn';
    if (key === 'reject') return '';
    if (key === 'dnc' || key === 'no_answer') return 'ai-badge--muted';
    return 'ai-badge--warn';
  }

  /* ── Действия агента: понятный результат по каждому счёту ─────────── */
  function actionTitle(a) {
    if (!a) return 'Действие';
    if (a.draft_confirmed) return 'Учебный проект';
    if (a.action === 'approve') return 'Согласование';
    if (a.action === 'reject') return 'Возврат';
    if (a.action === 'dnc') return 'Запрет звонков';
    if (a.action === 'callback') return 'Перезвон';
    return String(a.action || 'Действие');
  }
  function renderActions(actions) {
    const rows = [];
    for (const a of actions) {
      const list = Array.isArray(a && a.results) ? a.results : [a];
      for (const r of list) {
        if (!r) continue;
        const isDraft = !!((a && a.draft_confirmed) || r.draft_confirmed);
        const applied = r.applied === true || (isDraft && r.ok === true);
        const label = actionTitle(isDraft ? { action: r.action, draft_confirmed: true } : (a && a.action ? a : r));
        const tone = applied ? 'ai-badge--ok' : (r.ok === false ? 'ai-badge--warn' : '');
        const badge = isDraft
          ? '<span class="ai-badge ai-badge--ok">учебный проект — в CRM не записано</span>'
          : r.already
            ? '<span class="ai-badge ai-badge--muted">уже обработан ранее' + (r.status ? ' (' + esc(String(r.status)) + ')' : '') + '</span>'
            : applied
              ? '<span class="ai-badge ai-badge--ok">' + (a && a.dry_run ? 'имитация (dry-run)' : 'применено в CRM') + '</span>'
              : r.idempotent_replay
                ? '<span class="ai-badge ai-badge--muted">повтор уже выполненного</span>'
                : '<span class="ai-badge ' + tone + '">не применено' + (r.error || r.code ? ': ' + esc(String(r.error || r.code).slice(0, 120)) : '') + '</span>';
        rows.push('<tr>' +
          '<td>' + (r.id != null ? esc(String(r.id)) : '—') + '</td>' +
          '<td>' + esc(label) + '</td>' +
          '<td>' + badge + '</td>' +
        '</tr>');
      }
    }
    if (!rows.length) return '<div class="ai-empty">Действий не было.</div>';
    return '<div class="call-detail-section">' +
      '<div class="telephony-chart-title">Действия агента в CRM</div>' +
      '<table class="detail-info-table"><tr><th>Счёт</th><th>Действие</th><th>Результат</th></tr>' + rows.join('') + '</table>' +
    '</div>';
  }

  /* ── Auth / API ───────────────────────────────────────────────────────── */
  function tokenStr() {
    try {
      return localStorage.getItem('asgard_token') || localStorage.getItem('token') || localStorage.getItem('jwt') || '';
    } catch (_) { return ''; }
  }
  function authHeaders() {
    const h = { 'Content-Type': 'application/json' };
    const t = tokenStr();
    if (t) h.Authorization = 'Bearer ' + t;
    return h;
  }
  async function apiGet(path) {
    const res = await fetch(path, { headers: authHeaders() });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }
  function recordingUrl(callId) {
    const t = tokenStr();
    return API + '/' + encodeURIComponent(callId) + '/recording' + (t ? '?token=' + encodeURIComponent(t) : '');
  }

  async function downloadRecording(call) {
    if (!call) return;
    try {
      const res = await fetch(API + '/' + encodeURIComponent(call.call_id) + '/recording', { headers: authHeaders() });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'call-' + call.call_id + '.wav';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('Запись скачана');
    } catch (e) {
      toast('Не удалось скачать запись: ' + e.message, 'err');
    }
  }

  function copyText(text) {
    const source = String(text || '');
    const done = () => toast('Расшифровка скопирована');
    const fallback = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = source;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.top = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        if (ok) done(); else toast('Не удалось скопировать', 'err');
      } catch (_) { toast('Не удалось скопировать', 'err'); }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(source).then(done).catch(fallback);
    } else {
      fallback();
    }
  }

  /* ── Расшифровка: "HH:MM:SS ИИ: текст (123 мс)" ───────────────────────── */
  function parseTranscript(text) {
    const raw = String(text || '');
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return '';
    return lines.map((line) => {
      const m = /^(\d{1,2}:\d{2}:\d{2})\s+(ИИ|ОВ|TOOL|AI|USER|АГЕНТ|КЛИЕНТ)\s*:\s*([\s\S]*)$/i.exec(line);
      if (!m) {
        const bug = /BUG_[A-Z0-9_]+/.test(line);
        return '<div class="ai-t-line' + (bug ? ' ai-t-bug' : '') + '">' +
          '<span class="ai-t-text">' + esc(line) + '</span></div>';
      }
      const tRaw = m[1];
      const time = tRaw.length === 7 ? '0' + tRaw : tRaw;
      const whoRaw = m[2].toUpperCase();
      let cls = 'ai-t-tool';
      let label = 'TOOL';
      if (whoRaw === 'ИИ' || whoRaw === 'AI' || whoRaw === 'АГЕНТ') { cls = 'ai-t-agent'; label = 'ИИ'; }
      else if (whoRaw === 'ОВ' || whoRaw === 'USER' || whoRaw === 'КЛИЕНТ') { cls = 'ai-t-user'; label = 'ОВ'; }
      else if (whoRaw === 'TOOL') { cls = 'ai-t-tool'; label = 'TOOL'; }

      let body = m[3] || '';
      let ms = null;
      const mm = /\s*\((\d+)\s*мс\)\s*$/.exec(body);
      if (mm) { ms = mm[1]; body = body.slice(0, mm.index).trim(); }

      const bug = /BUG_[A-Z0-9_]+/.test(line);
      let html = '<span class="ai-t-time">' + esc(time) + '</span> ' +
        '<span class="ai-t-role">' + esc(label) + ':</span> ' +
        '<span class="ai-t-text">' + esc(body) + '</span>';
      if (ms !== null) html += ' <span class="ai-t-ms">' + esc(ms) + ' мс</span>';
      return '<div class="ai-t-line ' + cls + (bug ? ' ai-t-bug' : '') + '">' + html + '</div>';
    }).join('');
  }

  /* ── Страница ─────────────────────────────────────────────────────────── */
  function initAiCalls(root) {
    if (!root) return;

    const state = {
      page: 1,
      limit: PAGE_SIZE,
      total: 0,
      items: [],
      summary: {},
      activeTab: 'all', // all | bugs
    };
    let loadSeq = 0;
    let openSeq = 0;
    let selectedRow = null;

    root.innerHTML =
      '<div class="telephony-page ai-calls-wrap">' +
        '<div class="telephony-tabs ai-calls-tabs" id="aiCallsTabs"></div>' +
        '<div class="telephony-filters ai-calls-filters" id="aiCallsFilters">' +
          '<input type="date" id="aiCallsDateFrom" class="ai-calls-date" title="С даты" aria-label="С даты">' +
          '<input type="date" id="aiCallsDateTo" class="ai-calls-date" title="По дату" aria-label="По дату">' +
          '<div class="tel-filter-pills" id="aiCallsDirPills">' +
            '<button type="button" class="tel-filter-pill tel-filter-pill--active" data-val="">Все</button>' +
            '<button type="button" class="tel-filter-pill" data-val="outbound">Исходящие</button>' +
            '<button type="button" class="tel-filter-pill" data-val="inbound">Входящие</button>' +
          '</div>' +
          '<select id="aiCallsScenario" class="ai-calls-select" aria-label="Категория"><option value="">Все категории</option></select>' +
          '<select id="aiCallsOutcome" class="ai-calls-select" aria-label="Результат"><option value="">Все результаты</option></select>' +
          '<input type="text" id="aiCallsSearch" class="ai-calls-search" placeholder="Поиск: номер, сценарий, результат" aria-label="Поиск">' +
          '<label class="ai-calls-dry"><input type="checkbox" id="aiCallsDry"> <span>только dry-run</span></label>' +
          '<button type="button" class="btn btn--primary ai-calls-apply" id="aiCallsApply">Применить</button>' +
        '</div>' +
        '<div class="telephony-dashboard ai-calls-kpis" id="aiCallsTiles"></div>' +
        '<div id="logTableWrap" class="ai-calls-table-wrap">' +
          '<div id="aiCallsBody"><div class="ai-empty">Загрузка…</div></div>' +
        '</div>' +
        '<div class="telephony-pagination ai-pagination" id="aiCallsPagination"></div>' +
        '<div class="call-detail-overlay" id="aiCallsOverlay"></div>' +
        '<div class="call-detail-panel" id="aiCallsPanel">' +
          '<div class="call-detail-header" id="aiCallsPanelHeader"></div>' +
          '<div class="call-detail-body" id="aiCallsPanelBody"></div>' +
        '</div>' +
      '</div>';

    const tabs = root.querySelector('#aiCallsTabs');
    const scenarioSel = root.querySelector('#aiCallsScenario');
    const outcomeSel = root.querySelector('#aiCallsOutcome');
    const dirPills = root.querySelector('#aiCallsDirPills');
    const dateFrom = root.querySelector('#aiCallsDateFrom');
    const dateTo = root.querySelector('#aiCallsDateTo');
    const searchInput = root.querySelector('#aiCallsSearch');
    const dryCheck = root.querySelector('#aiCallsDry');
    const applyBtn = root.querySelector('#aiCallsApply');
    const tiles = root.querySelector('#aiCallsTiles');
    const body = root.querySelector('#aiCallsBody');
    const pag = root.querySelector('#aiCallsPagination');
    const overlay = root.querySelector('#aiCallsOverlay');
    const panel = root.querySelector('#aiCallsPanel');
    const panelHeader = root.querySelector('#aiCallsPanelHeader');
    const panelBody = root.querySelector('#aiCallsPanelBody');

    /* Кнопка закрытия карточки/контекстного меню — один обработчик на документ. */
    if (!window.__aiCallsDocBound) {
      window.__aiCallsDocBound = true;
      document.addEventListener('mousedown', (ev) => {
        const m = document.getElementById('aiCallsCtx');
        if (m && !m.contains(ev.target) && typeof window.__aiCallsCloseCtx === 'function') {
          window.__aiCallsCloseCtx();
        }
      });
      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (typeof window.__aiCallsCloseCtx === 'function') window.__aiCallsCloseCtx();
        if (typeof window.__aiCallsEsc === 'function') window.__aiCallsEsc();
      });
      window.addEventListener('resize', () => {
        if (typeof window.__aiCallsCloseCtx === 'function') window.__aiCallsCloseCtx();
      });
      window.addEventListener('scroll', () => {
        if (typeof window.__aiCallsCloseCtx === 'function') window.__aiCallsCloseCtx();
      }, true);
    }
    if (!window.__aiCallsHashBound) {
      window.__aiCallsHashBound = true;
      window.addEventListener('hashchange', () => {
        if (!String(location.hash || '').startsWith('#/ai-calls')) {
          if (typeof window.__aiCallsCloseCtx === 'function') window.__aiCallsCloseCtx();
          if (typeof window.__aiCallsEsc === 'function') window.__aiCallsEsc();
          document.body.classList.remove('call-detail-open');
        }
      });
    }

    /* ── Фильтры/списки ── */
    function fillSelect(sel, map, extraKeys, allLabel) {
      const cur = sel.value;
      const opts = [];
      Object.keys(map).forEach((k) => opts.push([k, map[k]]));
      (extraKeys || []).forEach((k) => {
        if (!k || k === '—' || Object.prototype.hasOwnProperty.call(map, k)) return;
        if (!opts.some((o) => o[0] === k)) opts.push([k, k]);
      });
      sel.innerHTML = '<option value="">' + esc(allLabel) + '</option>' +
        opts.map((o) => '<option value="' + esc(o[0]) + '">' + esc(o[1]) + '</option>').join('');
      if (cur && opts.some((o) => o[0] === cur)) sel.value = cur;
    }
    fillSelect(scenarioSel, SCENARIO_LABEL, [], 'Все категории');
    fillSelect(outcomeSel, OUTCOME_LABEL, [], 'Все результаты');

    function applySummaryOptions() {
      const s = state.summary || {};
      const scen = Array.isArray(s.by_scenario) ? s.by_scenario.map((r) => r && r.scenario_id).filter(Boolean) : [];
      const out = Array.isArray(s.by_outcome) ? s.by_outcome.map((r) => r && r.decision).filter(Boolean) : [];
      fillSelect(scenarioSel, SCENARIO_LABEL, scen, 'Все категории');
      fillSelect(outcomeSel, OUTCOME_LABEL, out, 'Все результаты');
    }

    function renderTabs() {
      const bugs = Number(state.summary && state.summary.bugs) || 0;
      tabs.innerHTML =
        '<button type="button" class="telephony-tab' + (state.activeTab === 'all' ? ' telephony-tab--active' : '') + '" data-tab="all">Журнал</button>' +
        '<button type="button" class="telephony-tab' + (state.activeTab === 'bugs' ? ' telephony-tab--active' : '') + '" data-tab="bugs">Проблемные (&lt;50)' +
          (bugs > 0 ? '<span class="telephony-tab-badge">' + esc(String(bugs)) + '</span>' : '') +
        '</button>';
    }

    function renderTiles() {
      const s = state.summary || {};
      const total = Number(s.total) || 0;
      const bugs = Number(s.bugs) || 0;
      const warn = Number(s.warn) || 0;
      const good = Number(s.good) || 0;
      tiles.innerHTML =
        '<div class="telephony-kpi-wow" data-tooltip="Всего звонков в журнале">' +
          '<div class="telephony-kpi-icon-wow telephony-kpi-icon-wow--total">' + KPI_ICO.total + '</div>' +
          '<div class="telephony-kpi-value">' + esc(String(total)) + '</div>' +
          '<div class="telephony-kpi-label">Всего звонков</div>' +
        '</div>' +
        '<div class="telephony-kpi-wow" data-tooltip="Звонки с качеством ниже 50 — есть баги">' +
          '<div class="telephony-kpi-icon-wow telephony-kpi-icon-wow--missed">' + KPI_ICO.missed + '</div>' +
          '<div class="telephony-kpi-value"><span class="ai-q-bad">' + esc(String(bugs)) + '</span></div>' +
          '<div class="telephony-kpi-label">Есть баги (&lt;50)</div>' +
        '</div>' +
        '<div class="telephony-kpi-wow" data-tooltip="Качество 50–79 — требует внимания">' +
          '<div class="telephony-kpi-icon-wow telephony-kpi-icon-wow--duration">' + KPI_ICO.duration + '</div>' +
          '<div class="telephony-kpi-value"><span class="ai-q-warn">' + esc(String(warn)) + '</span></div>' +
          '<div class="telephony-kpi-label">Внимание (50–79)</div>' +
        '</div>' +
        '<div class="telephony-kpi-wow" data-tooltip="Качество 80 и выше">' +
          '<div class="telephony-kpi-icon-wow telephony-kpi-icon-wow--inbound">' + KPI_ICO.inbound + '</div>' +
          '<div class="telephony-kpi-value"><span class="ai-q-good">' + esc(String(good)) + '</span></div>' +
          '<div class="telephony-kpi-label">Хорошо (80+)</div>' +
        '</div>';
    }

    function renderTable() {
      const items = state.items;
      if (!items.length) {
        body.innerHTML = '<div class="ai-empty">' +
          (state.activeTab === 'bugs'
            ? 'Проблемных звонков с качеством ниже 50 нет.'
            : 'Звонков пока нет. Позвоните через голосового агента — запись появится здесь.') +
          '</div>';
        return;
      }
      const rows = items.map((c, idx) => {
        const dir = c.direction === 'inbound' ? 'inbound' : 'outbound';
        const q = c.quality_score;
        const bad = hasQuality(q) && Number(q) < 50;
        const key = outcomeKey(c);
        const recBtn = c.has_recording
          ? '<button type="button" class="call-record-play" data-record="' + idx + '" data-tooltip="Слушать запись" aria-label="Слушать запись">' +
            '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg></button>'
          : '';
        const outcomeHtml = key
          ? '<span class="ai-badge ' + outcomeTone(key) + '">' + esc(OUTCOME_LABEL[key] || key) + '</span>'
          : '<span class="tel-text-muted">—</span>';
        const goal = c.goal || (c.outcome && c.outcome.goal) ||
          (c.campaign_id ? 'Кампания #' + c.campaign_id : (SCENARIO_LABEL[c.scenario_id] || c.scenario_id || '—'));
        const statusKey = String(c.status || '').toLowerCase();
        let stCls = 'call-status-badge--none';
        let stLabel = c.status || '—';
        if (statusKey === 'completed' || statusKey === 'done') { stCls = 'call-status-badge--done'; stLabel = 'Завершён'; }
        else if (statusKey === 'in_progress' || statusKey === 'processing') { stCls = 'call-status-badge--processing'; stLabel = 'Идёт'; }
        else if (statusKey === 'error' || statusKey === 'failed') { stCls = 'call-status-badge--error'; stLabel = 'Ошибка'; }
        const process = '<div class="call-status-stack">' +
          (c.dry_run ? '<span class="ai-badge ai-badge--muted">dry-run</span>' : '') +
          '<span class="call-status-badge ' + stCls + '">' + esc(stLabel) + '</span>' +
        '</div>';
        const dirIcon = DIR_ICONS[dir] || '—';
        return '<tr class="call-row call-row-wow call-row-wow--' + dir + ' ai-row' + (bad ? ' call-row-wow--missed ai-row--bad' : '') + '" data-idx="' + idx + '" data-sid="' + esc(String(c.call_id)) + '">' +
          '<td data-col="date">' + esc(fmtTime(c.started_at)) + '</td>' +
          '<td data-col="dir"><span class="call-dir call-dir--' + dir + '" data-tooltip="' + (dir === 'inbound' ? 'Входящий звонок' : 'Исходящий звонок') + '">' + dirIcon + '</span>' + recBtn + '</td>' +
          '<td data-col="client" class="tel-cell-client tel-num">' + esc(fmtPhone(c.phone_e164)) + '</td>' +
          '<td data-col="dur" class="tel-cell-dur">' + esc(fmtDur(c.duration_ms)) + '</td>' +
          '<td data-col="manager" class="tel-cell-manager">' + esc(SCENARIO_LABEL[c.scenario_id] || c.scenario_id || '—') + '</td>' +
          '<td data-col="summary" class="ai-col">' +
            (goal && goal !== '—'
              ? '<span class="call-summary-text" title="' + esc(goal) + '">' + esc(goal) + '</span>'
              : '<span class="tel-text-muted">—</span>') +
          '</td>' +
          '<td data-col="outcome" class="call-outcome-col">' + outcomeHtml + '</td>' +
          '<td data-col="rating" class="call-rating-col">' + qualityBadge(q, 30) + '</td>' +
          '<td data-col="process" class="call-process-col">' + process + '</td>' +
        '</tr>';
      }).join('');

      body.innerHTML = '<table class="call-log-table ai-calls-table">' +
        '<thead><tr>' +
          '<th data-col="date">Дата/время</th>' +
          '<th data-col="dir">Направление</th>' +
          '<th data-col="client">Номер</th>' +
          '<th data-col="dur">Длительность</th>' +
          '<th data-col="manager">Категория</th>' +
          '<th data-col="summary">Цель</th>' +
          '<th data-col="outcome">Результат</th>' +
          '<th data-col="rating" data-tooltip="Оценка качества разговора ИИ (0–100)">Качество</th>' +
          '<th data-col="process">Обработка</th>' +
        '</tr></thead>' +
        '<tbody>' + rows + '</tbody></table>';
    }

    function renderPagination() {
      const total = state.total;
      const pages = Math.max(1, Math.ceil(total / state.limit));
      if (!total) { pag.innerHTML = ''; return; }
      if (pages <= 1) {
        pag.innerHTML = '<span class="page-info">Всего ' + esc(String(total)) + '</span>';
        return;
      }
      let html = '<span class="page-info">Стр. ' + state.page + ' из ' + pages + ' · всего ' + total + '</span>';
      html += '<button type="button" class="pagination-btn" data-page="' + (state.page - 1) + '"' + (state.page <= 1 ? ' disabled' : '') + ' aria-label="Назад">‹</button>';
      const range = [];
      for (let i = 1; i <= pages; i++) {
        if (i === 1 || i === pages || (i >= state.page - 2 && i <= state.page + 2)) range.push(i);
      }
      let prev = 0;
      range.forEach((i) => {
        if (prev && i - prev > 1) html += '<span class="pagination-ellipsis">…</span>';
        html += '<button type="button" class="pagination-btn' + (i === state.page ? ' pagination-btn--active' : '') + '" data-page="' + i + '">' + i + '</button>';
        prev = i;
      });
      html += '<button type="button" class="pagination-btn" data-page="' + (state.page + 1) + '"' + (state.page >= pages ? ' disabled' : '') + ' aria-label="Вперёд">›</button>';
      pag.innerHTML = html;
    }

    async function load() {
      const my = ++loadSeq;
      const q = new URLSearchParams();
      const sc = scenarioSel.value;
      const oc = outcomeSel.value;
      const dirBtn = dirPills.querySelector('.tel-filter-pill--active');
      const dir = dirBtn ? (dirBtn.dataset.val || '') : '';
      const srch = searchInput.value.trim();
      const df = dateFrom.value;
      const dt = dateTo.value;
      if (df) q.set('date_from', df);
      if (dt) q.set('date_to', dt + 'T23:59:59');
      if (sc) q.set('scenario', sc);
      if (oc) q.set('outcome', oc);
      if (dir) q.set('direction', dir);
      if (srch) q.set('search', srch);
      if (state.activeTab === 'bugs') q.set('quality_max', '49');
      if (dryCheck.checked) q.set('dry_run', 'true');
      q.set('page', String(state.page));
      q.set('limit', String(state.limit));

      if (!state.items.length) body.innerHTML = '<div class="ai-empty">Загрузка…</div>';
      try {
        const [list, sum] = await Promise.all([
          apiGet(API + '?' + q.toString()),
          apiGet(API + '/summary').catch(() => null),
        ]);
        if (my !== loadSeq) return;
        state.items = Array.isArray(list.items) ? list.items : [];
        state.total = Number(list.total) || 0;
        if (sum) state.summary = sum;

        const pages = Math.max(1, Math.ceil(state.total / state.limit));
        if (state.page > pages && state.total > 0) {
          state.page = pages;
          load();
          return;
        }
        renderTiles();
        renderTabs();
        applySummaryOptions();
        renderTable();
        renderPagination();
      } catch (e) {
        if (my !== loadSeq) return;
        body.innerHTML = '<div class="ai-empty ai-empty--warn">Не удалось загрузить журнал: ' + esc(e.message) + '</div>';
        pag.innerHTML = '';
      }
    }

    /* ── Контекстное меню строки ── */
    function closeCtx() {
      const e = document.getElementById('aiCallsCtx');
      if (e) e.remove();
    }
    function showCtxMenu(x, y, call) {
      closeCtx();
      if (!call) return;
      const hasRec = !!call.has_recording;
      const menu = document.createElement('div');
      menu.id = 'aiCallsCtx';
      menu.className = 'ai-calls-ctx';
      const items = [
        { label: 'Открыть', fn: () => openCard(call, 'transcript') },
        { label: 'Прослушать запись', fn: () => openCard(call, 'audio') },
        { label: 'Расшифровка', fn: () => openCard(call, 'transcript') },
        { label: 'Разбор качества', fn: () => openCard(call, 'quality') },
        { label: 'Скачать запись', fn: () => { if (!hasRec) { toast('Записи нет', 'warn'); return; } downloadRecording(call); } },
      ];
      items.forEach((it) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = it.label;
        b.addEventListener('click', () => { closeCtx(); it.fn(); });
        menu.appendChild(b);
      });
      document.body.appendChild(menu);
      const mw = menu.offsetWidth || 220;
      const mh = menu.offsetHeight || 190;
      const left = Math.max(8, Math.min(x, window.innerWidth - mw - 8));
      const top = Math.max(8, Math.min(y, window.innerHeight - mh - 8));
      menu.style.left = left + 'px';
      menu.style.top = top + 'px';
    }

    window.__aiCallsCloseCtx = closeCtx;

    /* ── Выездная карточка звонка ── */
    function clearSelected() {
      if (selectedRow) selectedRow.classList.remove('is-selected');
      selectedRow = null;
    }
    function stopPanelAudio() {
      try {
        panelBody.querySelectorAll('audio').forEach((a) => { try { a.pause(); } catch (_) {} });
      } catch (_) {}
    }
    function closePanel() {
      openSeq++;
      stopPanelAudio();
      panel.classList.remove('call-detail-panel--open');
      overlay.classList.remove('call-detail-overlay--visible');
      document.body.classList.remove('call-detail-open');
      clearSelected();
    }
    window.__aiCallsEsc = () => {
      if (panel.classList.contains('call-detail-panel--open')) closePanel();
    };
    overlay.addEventListener('click', closePanel);

    function bindCloseBtn() {
      const b = panelHeader.querySelector('#aiCardClose');
      if (b) b.addEventListener('click', closePanel);
    }

    function metricTile(value, label) {
      return '<div class="ai-metric"><b>' + esc(String(value)) + '</b><span>' + esc(label) + '</span></div>';
    }

    function renderCard(full, summaryCall, initialTab) {
      const events = Array.isArray(full.events) ? full.events : [];
      const metricsRoot = full.metrics && typeof full.metrics === 'object' ? full.metrics : {};
      const metrics = (metricsRoot.summary && typeof metricsRoot.summary === 'object')
        ? metricsRoot.summary
        : (metricsRoot.metrics && typeof metricsRoot.metrics === 'object' ? metricsRoot.metrics : metricsRoot);
      const transcript = full.transcript_text ||
        (full.transcript && (typeof full.transcript === 'string' ? full.transcript : full.transcript.text)) || '';
      let actions = full.actions;
      if (typeof actions === 'string') { try { actions = JSON.parse(actions); } catch (_) { actions = []; } }
      if (!Array.isArray(actions)) actions = [];
      const bugEvents = events.filter((e) => e && /^BUG_/.test(String(e.type || '')));
      let bugCodes = [];
      bugEvents.forEach((b) => { if (b.type && bugCodes.indexOf(b.type) === -1) bugCodes.push(b.type); });
      if (!bugCodes.length && Array.isArray(metricsRoot.bug_codes)) {
        metricsRoot.bug_codes.forEach((code) => { if (code && bugCodes.indexOf(code) === -1) bugCodes.push(code); });
      }
      const deductions = Array.isArray(metricsRoot.deductions)
        ? metricsRoot.deductions
        : (Array.isArray(metrics.deductions) ? metrics.deductions : []);

      const dir = full.direction === 'inbound' ? 'inbound' : 'outbound';
      const q = full.quality_score;
      const key = outcomeKey(full);
      const callId = full.call_id || (summaryCall && summaryCall.call_id) || '';
      const hasRec = !!(full.recording_path || full.recording_url || (summaryCall && summaryCall.has_recording));

      panelHeader.innerHTML =
        '<span class="call-detail-title">' + esc(scenarioLabel(full)) +
          (full.dry_run ? ' <span class="ai-badge ai-badge--muted">dry-run</span>' : '') +
        '</span>' +
        '<button type="button" class="call-detail-close" id="aiCardClose" aria-label="Закрыть">&times;</button>';
      bindCloseBtn();

      const metaHtml = '<div class="call-detail-section">' +
        '<div class="telephony-chart-title">Параметры звонка</div>' +
        '<table class="detail-info-table">' +
          '<tr><td>Время</td><td>' + esc(fmtTime(full.started_at)) + '</td></tr>' +
          '<tr><td>Направление</td><td><span class="call-dir call-dir--' + dir + '">' + DIR_ICONS[dir] + '</span> ' + esc(DIR_LABELS[dir]) + '</td></tr>' +
          '<tr><td>Номер</td><td>' + esc(fmtPhone(full.phone_e164)) + '</td></tr>' +
          '<tr><td>Длительность</td><td>' + esc(fmtDur(full.duration_ms)) + '</td></tr>' +
          '<tr><td>Результат</td><td>' +
            (key
              ? '<span class="ai-badge ' + outcomeTone(key) + '">' + esc(outcomeLabel(full)) + '</span>'
              : '<span class="tel-text-muted">—</span>') +
          '</td></tr>' +
          '<tr><td>Качество</td><td>' + qualityBadge(q, 34) + '</td></tr>' +
        '</table>' +
      '</div>';

      panelBody.innerHTML = metaHtml +
        '<div class="ai-panel-tabs" role="tablist">' +
          '<button type="button" data-t="transcript">Расшифровка</button>' +
          '<button type="button" data-t="quality">Качество</button>' +
          '<button type="button" data-t="actions">Действия</button>' +
          '<button type="button" data-t="audio">Запись</button>' +
          '<button type="button" data-t="tech">Техническое</button>' +
        '</div>' +
        '<div id="aiCardBody"></div>';

      const cardBody = panelBody.querySelector('#aiCardBody');
      const tabBtns = panelBody.querySelectorAll('.ai-panel-tabs button');

      function renderTab(t) {
        tabBtns.forEach((b) => b.classList.toggle('active', b.dataset.t === t));

        if (t === 'transcript') {
          const html = parseTranscript(transcript);
          if (!html) {
            cardBody.innerHTML = '<div class="ai-empty">Расшифровки нет.</div>';
            return;
          }
          cardBody.innerHTML = '<div class="call-detail-section">' +
            '<div class="telephony-chart-title">Расшифровка разговора ' +
              '<button type="button" class="btn btn--sm transcript-copy-btn" id="aiCopyTranscript" data-tooltip="Скопировать текст">Копировать</button>' +
            '</div>' +
            '<div class="ai-transcript">' + html + '</div>' +
          '</div>';
          const cp = cardBody.querySelector('#aiCopyTranscript');
          if (cp) cp.addEventListener('click', () => copyText(transcript));
          return;
        }

        if (t === 'quality') {
          const flags = bugCodes.length
            ? bugCodes.map((code) => '<span class="ai-badge">' + esc(BUG_LABEL[code] || code) + '</span>').join(' ')
            : '<span class="ai-badge ai-badge--ok">Багов не найдено</span>';
          const fa = metrics.first_audio && typeof metrics.first_audio === 'object' ? metrics.first_audio : {};
          const ds = metrics.detect_stop && typeof metrics.detect_stop === 'object' ? metrics.detect_stop : {};
          const words = metrics.words && typeof metrics.words === 'object' ? metrics.words : {};
          const p50 = (o) => (o && o.p50 !== undefined && o.p50 !== null) ? o.p50 : '—';
          const bugDetails = bugEvents.length
            ? '<div class="ai-detail-bug-list">' + bugEvents.slice(0, 50).map((b) => {
              const tMs = b.t_mono_ms !== undefined && b.t_mono_ms !== null ? '[' + esc(String(b.t_mono_ms)) + ' мс] ' : '';
              return '<div class="ai-detail-bug">' +
                '<b>' + esc(BUG_LABEL[b.type] || b.type) + '</b> ' +
                (tMs ? '<span class="tel-text-muted">' + tMs + '</span>' : '') +
                (b.detail ? '<span class="ai-detail-bug-detail">' + esc(String(b.detail).slice(0, 240)) + '</span>' : '') +
              '</div>';
            }).join('') + '</div>'
            : '';

          cardBody.innerHTML = '<div class="call-detail-section">' +
            '<div class="telephony-chart-title">Оценка качества разговора</div>' +
            '<div class="ai-detail-eval">' +
              (hasQuality(q) ? qualityRadial(q, 58) : '') +
              '<div class="ai-detail-eval-text">' +
                '<div class="ai-detail-score ' + scoreClass(q) + '">' + esc(scoreText(q)) + '</div>' +
                '<div class="ai-detail-score-note">' + esc(qualityVerdict(q)) + '</div>' +
              '</div>' +
            '</div>' +
            '<div class="ai-detail-flags">' + flags + '</div>' +
            '<div class="ai-detail-metrics ai-metrics">' +
              metricTile(metrics.turns || 0, 'ходов ИИ') +
              metricTile(metrics.user_turns || 0, 'реплик абонента') +
              metricTile(p50(fa), 'first_audio p50, мс') +
              metricTile(p50(ds), 'detect→stop p50, мс') +
              metricTile(metrics.barge_count || 0, 'перебиваний') +
              metricTile(words.avg || 0, 'слов в ответе (ср.)') +
            '</div>' +
            (deductions.length
              ? '<div class="ai-detail-deductions">' +
                  '<div class="ai-detail-subtitle">Вычитания качества</div>' +
                  deductions.map((d) => '<span class="ai-badge ai-badge--warn">' + esc(String(d)) + '</span>').join(' ') +
                '</div>'
              : '') +
            bugDetails +
          '</div>';
          return;
        }

        if (t === 'actions') {
          cardBody.innerHTML = renderActions(actions);
          return;
        }

        if (t === 'audio') {
          if (!hasRec) {
            cardBody.innerHTML = '<div class="ai-empty">Записи нет.</div>';
            return;
          }
          const url = recordingUrl(callId);
          cardBody.innerHTML = '<div class="call-detail-section">' +
            '<div class="telephony-chart-title">Запись звонка</div>' +
            '<audio class="ai-detail-audio" controls preload="metadata" src="' + esc(url) + '"></audio>' +
            '<div class="ai-detail-audio-actions">' +
              '<button type="button" class="btn btn--sm" id="aiDownloadRec">Скачать запись</button>' +
            '</div>' +
          '</div>';
          const dl = cardBody.querySelector('#aiDownloadRec');
          if (dl) dl.addEventListener('click', () => downloadRecording({ call_id: callId }));
          return;
        }

        // tech
        const tech = {
          call_id: full.call_id,
          asterisk_uniqueid: full.asterisk_uniqueid || null,
          asterisk_channel: full.asterisk_channel || null,
          scenario_id: full.scenario_id || null,
          campaign_id: full.campaign_id || null,
          target_id: full.target_id || null,
          direction: full.direction || null,
          status: full.status || null,
          dry_run: !!full.dry_run,
          phone_e164: full.phone_e164 || null,
          started_at: full.started_at || null,
          ended_at: full.ended_at || null,
          duration_ms: full.duration_ms,
          quality_score: full.quality_score,
          verdict: metricsRoot.verdict || null,
          bug_codes: bugCodes,
          recording_path: full.recording_path || null,
          recording_size_bytes: full.recording_size_bytes || null,
          error: full.error || null,
          events: events.length,
        };
        cardBody.innerHTML = '<div class="call-detail-section">' +
          '<div class="telephony-chart-title">Техническое</div>' +
          '<pre class="ai-detail-pre">' + esc(JSON.stringify(tech, null, 2)) + '</pre>' +
        '</div>';
      }

      tabBtns.forEach((b) => b.addEventListener('click', () => renderTab(b.dataset.t)));
      const valid = { transcript: 1, quality: 1, actions: 1, audio: 1, tech: 1 };
      renderTab(valid[initialTab] ? initialTab : 'transcript');
      panelBody.scrollTop = 0;
    }

    async function openCard(call, initialTab) {
      if (!call) return;
      closeCtx();
      const my = ++openSeq;

      try {
        if (window.HuginnDock && typeof window.HuginnDock.collapse === 'function') {
          window.HuginnDock.collapse();
        } else {
          const hg = document.getElementById('huginnDock');
          if (hg) hg.classList.add('is-collapsed');
          document.body.classList.add('hg-dock-collapsed');
          document.body.classList.remove('hg-dock-open');
        }
      } catch (_) {}

      clearSelected();
      const sid = String(call.call_id || '');
      if (sid) {
        body.querySelectorAll('tr.ai-row').forEach((tr) => {
          if (tr.dataset.sid === sid) { tr.classList.add('is-selected'); selectedRow = tr; }
        });
      }

      stopPanelAudio();
      panelHeader.innerHTML =
        '<span class="call-detail-title">Детали звонка ИИ</span>' +
        '<button type="button" class="call-detail-close" id="aiCardClose" aria-label="Закрыть">&times;</button>';
      panelBody.innerHTML = '<div class="ai-empty">Загрузка…</div>';
      bindCloseBtn();
      panel.classList.add('call-detail-panel--open');
      overlay.classList.add('call-detail-overlay--visible');
      document.body.classList.add('call-detail-open');

      let full;
      try {
        full = await apiGet(API + '/' + encodeURIComponent(call.call_id));
      } catch (e) {
        if (my !== openSeq) return;
        panelBody.innerHTML = '<div class="ai-empty ai-empty--warn">Не удалось открыть звонок: ' + esc(e.message) + '</div>';
        toast('Не удалось открыть звонок: ' + e.message, 'err');
        return;
      }
      if (my !== openSeq) return;
      renderCard(full, call, initialTab || 'transcript');
    }

    /* ── События страницы ── */
    tabs.addEventListener('click', (e) => {
      const b = e.target.closest('.telephony-tab');
      if (!b) return;
      const t = b.dataset.tab || 'all';
      if (t === state.activeTab) return;
      state.activeTab = t;
      state.page = 1;
      renderTabs();
      load();
    });

    dirPills.addEventListener('click', (e) => {
      const b = e.target.closest('.tel-filter-pill');
      if (!b || b.classList.contains('tel-filter-pill--active')) return;
      dirPills.querySelectorAll('.tel-filter-pill').forEach((x) => x.classList.toggle('tel-filter-pill--active', x === b));
      state.page = 1;
      load();
    });

    [scenarioSel, outcomeSel, dateFrom, dateTo].forEach((el) => {
      el.addEventListener('change', () => { state.page = 1; load(); });
    });
    dryCheck.addEventListener('change', () => { state.page = 1; load(); });
    applyBtn.addEventListener('click', () => { state.page = 1; load(); });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); state.page = 1; load(); }
    });

    body.addEventListener('click', (e) => {
      const rec = e.target.closest('.call-record-play');
      if (rec) {
        e.stopPropagation();
        const c = state.items[Number(rec.dataset.record)];
        if (c) openCard(c, 'audio');
        return;
      }
      const tr = e.target.closest('tr.ai-row');
      if (!tr) return;
      const c = state.items[Number(tr.dataset.idx)];
      if (c) openCard(c, 'transcript');
    });
    body.addEventListener('contextmenu', (e) => {
      const tr = e.target.closest('tr.ai-row');
      if (!tr) return;
      e.preventDefault();
      const c = state.items[Number(tr.dataset.idx)];
      if (c) showCtxMenu(e.clientX, e.clientY, c);
    });

    pag.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-page]');
      if (!b || b.disabled) return;
      const p = Number(b.dataset.page);
      if (!isFinite(p) || p < 1 || p === state.page) return;
      state.page = p;
      load();
    });

    renderTiles();
    renderTabs();
    load();
  }

  window.initAiCalls = initAiCalls;
  window.AsgardAiCallsPage = {
    render: async function (opts) {
      const o = opts || {};
      const html = '<div id="ai-calls-root"></div>';
      if (typeof o.layout === 'function') {
        await o.layout(html, { title: o.title || 'Звонки ИИ' });
      } else {
        const host = document.getElementById('layout') || document.getElementById('content') || document.body;
        host.innerHTML = html;
      }
      const el = document.getElementById('ai-calls-root');
      if (el) initAiCalls(el);
    },
  };
  if (document.currentScript && document.currentScript.dataset.auto === '1') {
    const el = document.getElementById('ai-calls-root');
    if (el) initAiCalls(el);
  }
})();
