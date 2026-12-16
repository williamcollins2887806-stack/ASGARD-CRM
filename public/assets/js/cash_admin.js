/**
 * ASGARD CRM — Касса компании (директор / бухгалтерия)
 * Очередь · выдача · выписка сейфа и подотчётов · сводка
 * Карточный вид с KPI, progress-шагами и быстрыми действиями
 */

window.AsgardCashAdminPage = (function() {
  'use strict';

  const { showModal, hideModal, toast, esc } = AsgardUI;

  const STATUS_LABELS = {
    requested: 'Ожидает согласования',
    approved: 'Согласовано',
    money_issued: 'Деньги выданы',
    received: 'Получено',
    reporting: 'Отчёт',
    closed: 'Закрыто',
    rejected: 'Отклонено',
    question: 'Вопрос'
  };

  // Stage W — тип loan УБРАН
  const TYPE_LABELS = {
    advance: 'Аванс на проект',
    office:  'Офисный расход',
    other:   'Прочее'
  };

  const TYPE_COLORS = {
    advance: 'info',
    office:  'info',
    other:   'info'
  };

  // D-458: заявка заканчивается на «Получено»; этапа «Отчёт» больше нет.
  const ADVANCE_STEPS = ['requested', 'approved', 'money_issued', 'received'];
  const STEP_LABELS = { requested: 'Заявка', approved: 'Согласов.', money_issued: 'Выдано', received: 'Получено' };
  const APPROVE_ROLES = ['DIRECTOR_COMM', 'ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_DEV'];

  function canDirectorApprove() {
    const role = (window.AsgardAuth && AsgardAuth.user && AsgardAuth.user.role) || '';
    return APPROVE_ROLES.includes(role);
  }

  // ─────────────────────────────────────────────────────────────────
  // STAGE W — стили блока «Касса сейчас → После выдачи» (DetailModal)
  // ─────────────────────────────────────────────────────────────────
  (function injectCashAdminStageWStyles() {
    if (document.getElementById('cash-admin-stagew-styles')) return;
    const s = document.createElement('style');
    s.id = 'cash-admin-stagew-styles';
    s.textContent = `
      .ca-balance-preview {
        display:grid;
        grid-template-columns: 1fr auto 1fr;
        align-items:center;
        gap:14px;
        margin:16px 0;
        padding:14px 18px;
        border-radius:12px;
        background: var(--blue-bg, rgba(33,150,243,.10));
        border:1px solid var(--blue, #3b82f6);
      }
      .ca-balance-preview.ca-ok    { background: var(--ok-bg, rgba(76,175,80,.10));    border-color: var(--ok-t, #4CAF50); }
      .ca-balance-preview.ca-warn  { background: var(--warn-bg, rgba(255,152,0,.10));  border-color: var(--warn-t, #F59E0B); }
      .ca-bp-label { font-size:11px; color: var(--t3, var(--text-muted)); text-transform:uppercase; letter-spacing:.06em; font-weight:600; }
      .ca-bp-now   { font-size:22px; font-weight:800; color: var(--t1, var(--text-primary)); }
      .ca-bp-after { font-size:22px; font-weight:800; color: var(--ok-t, #4CAF50); }
      .ca-bp-after.ca-negative { color: var(--err-t, var(--danger)); }
      .ca-bp-arrow { font-size:24px; color: var(--t3, var(--text-muted)); font-weight:700; }
      .ca-bp-error { grid-column: 1 / -1; text-align:center; color: var(--err-t, var(--danger)); font-weight:700; margin-top:6px; font-size:13px; }
      .ca-balance-preview > div { min-width:0; }
      .ca-balance-preview .ca-bp-left  { text-align:left; }
      .ca-balance-preview .ca-bp-right { text-align:right; }

      html[data-theme="light"] .ca-balance-preview        { background: #E8F4FD; border-color: #1565C0; }
      html[data-theme="light"] .ca-balance-preview.ca-ok  { background: #E8F5E9; border-color: #2E7D32; }
      html[data-theme="light"] .ca-balance-preview.ca-warn{ background: #FFF3E0; border-color: #EF6C00; }
      html[data-theme="light"] .ca-bp-after               { color: #2E7D32; }
      html[data-theme="light"] .ca-bp-after.ca-negative   { color: #C62828; }
      html[data-theme="light"] .ca-bp-error               { color: #C62828; }
    `;
    document.head.appendChild(s);
  })();

  // ─────────────────────────────────────────────────────────────────
  // D-457 — стили директорской выписки (2 слоя). Свои, а не в cash.js:
  // страницы грузятся независимо, и стили одной не должны зависеть от другой.
  // ─────────────────────────────────────────────────────────────────
  (function injectCashAdminStatementStyles() {
    if (document.getElementById('cash-admin-stmt-styles')) return;
    const s = document.createElement('style');
    s.id = 'cash-admin-stmt-styles';
    s.textContent = `
      .cash-stmt-admin { display: flex; flex-direction: column; gap: 14px; }
      .cash-stmt-layer { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
      .cash-stmt-layer-btn {
        display: flex; flex-direction: column; gap: 3px; align-items: flex-start;
        padding: 12px 14px; text-align: left; cursor: pointer;
        background: var(--bg-surface); color: var(--text-primary);
        border: 1px solid var(--border); border-radius: var(--r-md, 10px);
      }
      .cash-stmt-layer-btn.active {
        border-color: var(--accent, var(--gold));
        box-shadow: 0 0 0 1px var(--accent, var(--gold)) inset;
      }
      .csl-title { font-weight: 700; font-size: 13px; }
      .csl-hint { font-size: 11px; color: var(--text-muted); }
      .cash-stmt-toolbar {
        display: flex; flex-wrap: wrap; gap: 10px; align-items: center;
        justify-content: space-between;
      }
      .cash-stmt-period { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      .cash-stmt-period label { font-size: 12px; color: var(--text-muted); display: flex; gap: 4px; align-items: center; }
      .cash-stmt-period input {
        padding: 4px 6px; font-size: 12px;
        background: var(--bg2, var(--bg-surface)); color: var(--text-primary);
        border: 1px solid var(--border); border-radius: var(--r-sm, 6px);
      }
      .cash-stmt-view { display: flex; gap: 6px; }
      .cash-stmt-filters { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
      .cash-stmt-filter-label { font-size: 12px; color: var(--text-muted); }
      .cash-stmt-summary {
        display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px;
      }
      .cash-stmt-summary .css-item {
        padding: 10px 12px; background: var(--bg2, var(--bg-surface));
        border: 1px solid var(--border); border-radius: var(--r-md, 10px);
        display: flex; flex-direction: column; gap: 2px;
      }
      .cash-stmt-summary .css-item span { font-size: 11px; color: var(--text-muted); }
      .cash-stmt-summary .css-item strong { font-size: 16px; color: var(--text-primary); }
      .cash-stmt-summary .css-item.in strong { color: var(--ok, var(--success)); }
      .cash-stmt-summary .css-item.out strong { color: var(--err, var(--danger-ink)); }
      .cash-stmt-table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: var(--r-md, 10px); }
      .cash-stmt-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
      .cash-stmt-table thead th {
        position: sticky; top: 0; z-index: 1;
        padding: 8px 10px; text-align: left; white-space: nowrap;
        background: var(--bg2, var(--bg-surface)); color: var(--text-muted);
        font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: .02em;
        border-bottom: 1px solid var(--border);
      }
      .cash-stmt-table td { padding: 7px 10px; border-bottom: 1px solid var(--border); }
      .cash-stmt-row { cursor: pointer; }
      .cash-stmt-row:hover td { background: var(--bg2, var(--bg-surface)); }
      .cash-stmt-table td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .cash-stmt-table td.in, .cash-stmt-kind.in { color: var(--ok, var(--success)); }
      .cash-stmt-table td.out, .cash-stmt-kind.out { color: var(--err, var(--danger-ink)); }
      .cash-stmt-table td.info, .cash-stmt-kind.info { color: var(--text-muted); }
      .cash-stmt-role {
        font-size: 10.5px; padding: 1px 6px; border-radius: 999px;
        background: var(--bg2, var(--bg-surface)); color: var(--text-muted);
        border: 1px solid var(--border); white-space: nowrap;
      }
      .cash-stmt-kind { font-size: 12px; font-weight: 600; }
      .cash-stmt-desc { max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .cash-stmt-empty { padding: 28px; text-align: center; color: var(--text-muted); font-size: 13px; }
      .cash-stmt-empty.err { color: var(--err, var(--danger-ink)); }
      .cash-stmt-byholder {
        border: 1px solid var(--border); border-radius: var(--r-md, 10px); padding: 10px 12px;
      }
      .cash-stmt-byholder-title {
        font-size: 11px; text-transform: uppercase; color: var(--text-muted);
        letter-spacing: .02em; margin-bottom: 8px;
      }
      .cash-stmt-byholder-row {
        display: grid; grid-template-columns: 1fr auto auto auto; gap: 12px;
        align-items: baseline; padding: 4px 0; font-size: 12.5px;
        border-bottom: 1px dashed var(--border);
      }
      .cash-stmt-byholder-row em { font-style: normal; font-size: 10.5px; color: var(--text-muted); }
      .cash-stmt-byholder-row .in { color: var(--ok, var(--success)); }
      .cash-stmt-byholder-row .out { color: var(--err, var(--danger-ink)); }
      .cash-stmt-detail-overlay {
        position: fixed; inset: 0; z-index: 1200;
        background: rgba(0,0,0,.45); display: flex; align-items: center; justify-content: center;
        padding: 20px;
      }
      .cash-stmt-detail {
        background: var(--bg-surface); color: var(--text-primary);
        border: 1px solid var(--border); border-radius: var(--r-md, 12px);
        max-width: 520px; width: 100%; max-height: 80vh; overflow: auto;
        box-shadow: 0 18px 60px rgba(0,0,0,.35);
      }
      .cash-stmt-detail-head {
        display: flex; justify-content: space-between; align-items: center; gap: 12px;
        padding: 14px 16px; border-bottom: 1px solid var(--border);
        position: sticky; top: 0; background: var(--bg-surface);
      }
      .cash-stmt-detail-body { padding: 8px 16px 16px; }
      .csm-row {
        display: flex; justify-content: space-between; gap: 16px; align-items: baseline;
        padding: 7px 0; border-bottom: 1px dashed var(--border); font-size: 13px;
      }
      .csm-row span { color: var(--text-muted); }
      .csm-row strong { text-align: right; font-weight: 600; }
      html[data-theme="light"] .cash-stmt-detail-overlay { background: rgba(0,0,0,.3); }
    `;
    document.head.appendChild(s);
  })();

  let currentRequests = [];
  let currentSummary = [];
  let currentFilter = { status: '', type: '' };
  let currentPage = 1, pageSize = window.AsgardPagination ? AsgardPagination.getPageSize() : 20;
  let activeTab = 'requests';
  let cashBalance = null;

  function statusCssClass(status) {
    const map = { requested: 'yellow', approved: 'green', money_issued: 'blue', received: 'blue', reporting: 'blue', closed: 'gray', rejected: 'red', question: 'yellow' };
    return map[status] || 'gray';
  }

  // ─────────────────────────────────────────────────────────────────
  // HELPERS
  // ─────────────────────────────────────────────────────────────────
  function initiatorNoteHtml(r) {
    if (!r || !r.initiated_by_name) return '';
    if (Number(r.initiated_by) === Number(r.user_id)) return '';
    return `<div style="font-size:12px;color:var(--text-muted);margin-top:4px">Запросил: ${esc(r.initiated_by_name)}</div>`;
  }

  function fmtMoney(val) {
    const n = Math.round(Number(val || 0));
    if (window.AsgardUI && typeof AsgardUI.moneyRub === 'function') return AsgardUI.moneyRub(n);
    if (window.AsgardMoney && typeof AsgardMoney.formatMoney === 'function') return AsgardMoney.formatMoney(n);
    if (window.AsgardUI && typeof AsgardUI.money === 'function') return AsgardUI.money(n) + ' ₽';
    return String(n);
  }

  function fmtDate(val) {
    if (!val) return '-';
    return new Date(val).toLocaleDateString('ru-RU');
  }

  function fmtDateTime(val) {
    if (!val) return '-';
    return new Date(val).toLocaleString('ru-RU');
  }

  // ─────────────────────────────────────────────────────────────────
  // PROGRESS STEPS
  // ─────────────────────────────────────────────────────────────────
  function renderProgressSteps(r) {
    // Stage W — единые steps для всех типов (loan убран)
    const steps = ADVANCE_STEPS;
    const currentStep = steps.indexOf(r.status);
    const isRejected = r.status === 'rejected';
    const isQuestion = r.status === 'question';

    if (isRejected) {
      return `<div class="cash-steps">${steps.map((s, i) => {
        return `<div class="cash-step rejected"><div class="cash-step-dot"></div><div class="cash-step-label">${STEP_LABELS[s]}</div></div>`;
      }).join('')}</div>`;
    }

    if (isQuestion) {
      return `<div class="cash-steps">${steps.map((s, i) => {
        let cls = 'cash-step';
        if (i < currentStep) cls += ' done';
        else if (i === currentStep) cls += ' active';
        return `<div class="${cls}"><div class="cash-step-dot"></div><div class="cash-step-label">${STEP_LABELS[s]}</div></div>`;
      }).join('')}</div>`;
    }

    return `<div class="cash-steps">${steps.map((s, i) => {
      let cls = 'cash-step';
      if (i < currentStep) cls += ' done';
      else if (i === currentStep) cls += ' active';
      return `<div class="${cls}"><div class="cash-step-dot"></div><div class="cash-step-label">${STEP_LABELS[s]}</div></div>`;
    }).join('')}</div>`;
  }

  // ─────────────────────────────────────────────────────────────────
  // RENDER PAGE
  // ─────────────────────────────────────────────────────────────────
  async function render(container) {
    currentPage = 1; pageSize = window.AsgardPagination ? AsgardPagination.getPageSize() : 20;
    // D-457 UI: вкладки СРАЗУ под шапкой. Раньше «Выписка» была под длинным
    // блоком баланса/KPI — директор её не находил без прокрутки.
    container.innerHTML = `
      <div class="page-header" style="display:flex;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;gap:12px">
        <div>
          <h1>Касса компании</h1>
          <p style="color:var(--text-muted); font-size:var(--text-sm); margin:0">Очередь · выдача · выписка сейфа и подотчётов · сводка</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn ghost" onclick="AsgardCashAdminPage.switchTab('statement')">📊 Выписка</button>
          <button type="button" class="btn primary" onclick="AsgardCashAdminPage.showOnBehalfModal()">Запросить за сотрудника</button>
        </div>
      </div>

      <div class="cash-tabs" style="margin-bottom:16px">
        <button class="cash-tab active" id="tab-btn-requests" onclick="AsgardCashAdminPage.switchTab('requests')">Очередь и выдача</button>
        <button class="cash-tab" id="tab-btn-statement" onclick="AsgardCashAdminPage.switchTab('statement')">📊 Выписка</button>
        <button class="cash-tab" id="tab-btn-summary" onclick="AsgardCashAdminPage.switchTab('summary')">Сводка на руках</button>
      </div>

      <div id="cash-admin-top-panel">
        <div id="cash-admin-balance-widget" style="margin-bottom:24px"></div>
        <div id="cash-admin-kpi" style="margin-bottom:24px"></div>
        <div id="cash-admin-issue-section" style="margin-bottom:24px"></div>
        <div id="cash-admin-pending-section" style="margin-bottom:24px"></div>
        <div id="cash-admin-pending-returns-section" style="margin-bottom:24px"></div>
      </div>

      <div id="tab-requests">
        <div class="cash-card">
          <div class="cash-card-header">
            <span class="card-title">Все заявки</span>
            <div class="cash-filter-bar" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <div id="crselect-cashAdminFilterType"></div>
              <div id="crselect-cashAdminFilter"></div>
              <button class="btn ghost mini" onclick="AsgardCashAdminPage.loadRequests()">Обновить</button>
            </div>
          </div>
          <div class="cash-card-body">
            <div id="cash-admin-requests-list">
              <div style="text-align:center; padding:24px; color:var(--text-muted)">Загрузка...</div>
            </div>
          </div>
        </div>
      </div>

      <div id="tab-summary" style="display:none">
        <div class="cash-card">
          <div class="cash-card-header">
            <span class="card-title">Сводка по сотрудникам — кто сколько наличных держит</span>
          </div>
          <div class="cash-card-body">
            <div id="cash-admin-summary">
              <div style="text-align:center; padding:24px; color:var(--text-muted)">Загрузка...</div>
            </div>
          </div>
        </div>
      </div>

      <div id="tab-statement" style="display:none">
        <div id="cash-admin-statement-root"></div>
      </div>
    `;

    // CRSelect init — type filter (Stage W — loan убран)
    document.getElementById('crselect-cashAdminFilterType').appendChild(
      CRSelect.create({
        id: 'cashAdminFilterType',
        options: [
          { value: '', label: 'Все типы' },
          { value: 'advance', label: 'Аванс' },
          { value: 'office',  label: 'Офисный расход' },
          { value: 'other',   label: 'Прочее' },
        ],
        placeholder: 'Все типы',
        onChange: () => onFilterChange(),
      })
    );
    // CRSelect init — status filter
    document.getElementById('crselect-cashAdminFilter').appendChild(
      CRSelect.create({
        id: 'cashAdminFilter',
        options: [
          { value: '', label: 'Все статусы' },
          { value: 'requested', label: 'Ожидают согласования' },
          { value: 'approved', label: 'Согласованы' },
          { value: 'money_issued', label: 'Деньги выданы' },
          { value: 'received', label: 'Получены' },
          { value: 'question', label: 'Вопрос' },
          { value: 'closed', label: 'Закрыты' },
          { value: 'rejected', label: 'Отклонены' },
        ],
        placeholder: 'Все статусы',
        onChange: () => onFilterChange(),
      })
    );

    await Promise.all([loadRequests(), loadSummary(), loadCashBalance()]);
  }

  function switchTab(tab) {
    activeTab = tab;
    document.getElementById('tab-requests').style.display = tab === 'requests' ? 'block' : 'none';
    document.getElementById('tab-summary').style.display = tab === 'summary' ? 'block' : 'none';
    const stmtTab = document.getElementById('tab-statement');
    if (stmtTab) stmtTab.style.display = tab === 'statement' ? 'block' : 'none';
    // На выписке прячем очередь/KPI сверху — иначе «банковская» выписка
    // теряется под лентой операций сейфа.
    const top = document.getElementById('cash-admin-top-panel');
    if (top) top.style.display = tab === 'statement' ? 'none' : 'block';
    document.getElementById('tab-btn-requests').classList.toggle('active', tab === 'requests');
    document.getElementById('tab-btn-summary').classList.toggle('active', tab === 'summary');
    const stmtBtn = document.getElementById('tab-btn-statement');
    if (stmtBtn) stmtBtn.classList.toggle('active', tab === 'statement');
    if (tab === 'summary') loadSummary();
    if (tab === 'statement') {
      // Без этого выписка открывалась пустой рамкой: рисуются только фильтры,
      // а данные никто не запрашивает. Пользователь видит пустой экран и
      // решает, что журнала нет.
      renderStatementTab();
      if (!stmtData && !stmtLoading) loadStatement();
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // D-457 — ДИРЕКТОРСКАЯ ВЫПИСКА (2 слоя)
  //
  // Слой 1: «Касса компании» — сейф. Слой 2: «Все подотчёты» — куда деньги
  // ушли после выдачи. Два слоя НЕ смешиваются: выдача в подотчёт уменьшает
  // сейф и увеличивает подотчёт, и в одном списке это дало бы двойной счёт.
  //
  // До D-457 журнала кассы вообще не было: GET /balance отдавал 20 последних
  // строк. Вопрос «что пришло и куда ушло за месяц» задать было негде.
  // ─────────────────────────────────────────────────────────────────
  let stmtLayer = 'cashbox';      // 'cashbox' | 'holders'
  let stmtFrom = '';
  let stmtTo = '';
  let stmtView = 'short';         // 'short' | 'full'
  let stmtRoleFilter = '';
  let stmtKinds = [];             // фильтр по типам движений (слой подотчётов)
  let stmtTypeFilter = 'all';     // для слоя кассы: all|income|expense|issue|return
  let stmtData = null;
  let stmtLoading = false;
  let stmtError = null;
  let stmtDetail = null;
  let stmtDownloading = false;

  function _stmtDefaultPeriod() {
    const today = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return { from: fmt(new Date(today.getFullYear(), today.getMonth(), 1)), to: fmt(today) };
  }

  const ROLE_LABELS = {
    PM: 'РП', HEAD_PM: 'Рук. РП', HEAD_TO: 'Рук. ТО', TO: 'ТО',
    OFFICE_MANAGER: 'Офис-менеджер', BUH: 'Бухгалтерия',
    DIRECTOR_GEN: 'Ген. директор', DIRECTOR_COMM: 'Комм. директор',
    DIRECTOR_DEV: 'Директор', ADMIN: 'Админ',
  };

  const MOVEMENT_LABELS = {
    cash_request:    'Аванс из кассы',
    cash_expense:    'Расход по подотчёту',
    worker_payment:  'Выплата рабочему',
    work_expense:    'Расход по объекту',
    holder_adjust:   'Корректировка баланса',
    cash_return:     'Возврат в кассу',
    handover:        'Передача от СЗ',
  };

  function setStmtLayer(layer) {
    stmtLayer = layer;
    stmtData = null;
    renderStatementTab();
    loadStatement();
  }

  function setStmtView(view) {
    stmtView = view;
    stmtData = null;
    renderStatementTab();
    loadStatement();
  }

  function setStmtType(type) {
    stmtTypeFilter = type;
    stmtData = null;
    renderStatementTab();
    loadStatement();
  }

  function toggleStmtRole(role) {
    stmtRoleFilter = (stmtRoleFilter === role) ? '' : role;
    stmtData = null;
    renderStatementTab();
    loadStatement();
  }

  function toggleStmtKind(kind) {
    const i = stmtKinds.indexOf(kind);
    if (i >= 0) stmtKinds.splice(i, 1); else stmtKinds.push(kind);
    stmtData = null;
    renderStatementTab();
    loadStatement();
  }

  function applyStmtPeriod() {
    const f = document.getElementById('stmtAdminFrom');
    const t = document.getElementById('stmtAdminTo');
    if (f && f.value) stmtFrom = f.value;
    if (t && t.value) stmtTo = t.value;
    stmtData = null;
    renderStatementTab();
    loadStatement();
  }

  async function loadStatement() {
    if (!stmtFrom || !stmtTo) {
      const dp = _stmtDefaultPeriod();
      stmtFrom = dp.from;
      stmtTo = dp.to;
    }
    stmtLoading = true;
    stmtError = null;
    renderStatementTab();
    try {
      const auth = AsgardAuth.getAuth();
      const headers = { 'Authorization': 'Bearer ' + (auth?.token || '') };
      const q = new URLSearchParams({ from: stmtFrom, to: stmtTo, view: stmtView });

      let url;
      if (stmtLayer === 'cashbox') {
        url = '/api/cash/balance/statement';
        if (stmtTypeFilter !== 'all') q.set('type', stmtTypeFilter);
      } else {
        url = '/api/cash/company-statement';
        if (stmtRoleFilter) q.set('roles', stmtRoleFilter);
        if (stmtKinds.length) q.set('kinds', stmtKinds.join(','));
      }

      const r = await fetch(url + '?' + q.toString(), { headers });
      if (!r.ok) {
        const er = await r.json().catch(() => ({}));
        throw new Error(er.error || ('HTTP ' + r.status));
      }
      stmtData = await r.json();
    } catch (e) {
      stmtError = e.message;
    } finally {
      stmtLoading = false;
      renderStatementTab();
    }
  }

  async function openStmtDetail(kind, id) {
    try {
      const auth = AsgardAuth.getAuth();
      const r = await fetch(`/api/cash/movement/${kind}/${id}`, {
        headers: { 'Authorization': 'Bearer ' + (auth?.token || '') }
      });
      if (!r.ok) throw new Error('Не удалось открыть карточку');
      stmtDetail = await r.json();
      renderStatementTab();
    } catch (e) {
      toast('Ошибка', e.message, 'err');
    }
  }

  function closeStmtDetail() {
    stmtDetail = null;
    renderStatementTab();
  }

  async function downloadStatementXlsx() {
    if (stmtDownloading) return;
    stmtDownloading = true;
    renderStatementTab();
    try {
      const auth = AsgardAuth.getAuth();
      const headers = { 'Authorization': 'Bearer ' + (auth?.token || '') };
      const q = new URLSearchParams({ from: stmtFrom, to: stmtTo, format: 'xlsx' });
      let url;
      if (stmtLayer === 'cashbox') {
        url = '/api/cash/balance/statement';
        q.set('view', stmtView);
        if (stmtTypeFilter !== 'all') q.set('type', stmtTypeFilter);
      } else {
        url = '/api/cash/company-statement';
        q.set('view', stmtView);
        if (stmtRoleFilter) q.set('roles', stmtRoleFilter);
        if (stmtKinds.length) q.set('kinds', stmtKinds.join(','));
      }
      const r = await fetch(url + '?' + q.toString(), { headers });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const blob = await r.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = (stmtLayer === 'cashbox' ? 'Выписка_касса_' : 'Выписка_подотчеты_') + stmtFrom + '_' + stmtTo + '.xlsx';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
    } catch (e) {
      toast('Ошибка', 'Не удалось скачать: ' + e.message, 'err');
    } finally {
      stmtDownloading = false;
      renderStatementTab();
    }
  }

  function _fmtMoney(v) {
    const n = Math.round(Number(v || 0));
    if (window.AsgardUI && typeof AsgardUI.moneyRub === 'function') return AsgardUI.moneyRub(n);
    if (window.AsgardMoney && typeof AsgardMoney.formatMoney === 'function') return AsgardMoney.formatMoney(n);
    return String(n) + ' ₽';
  }

  function _fmtDate(v) {
    if (!v) return '—';
    const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[3]}.${m[2]}.${m[1]}`;
    return String(v);
  }

  function renderStatementTab() {
    const root = document.getElementById('cash-admin-statement-root');
    if (!root) return;

    const roleChips = ['PM', 'HEAD_TO', 'TO', 'OFFICE_MANAGER'].map(role => `
      <button class="btn ${stmtRoleFilter === role ? 'primary' : 'ghost'} mini"
              onclick="AsgardCashAdminPage.toggleStmtRole('${role}')">
        ${ROLE_LABELS[role] || role}
      </button>
    `).join('');

    const cashTypeChips = [
      { v: 'all', label: 'Все' },
      { v: 'income', label: 'Пополнения' },
      { v: 'expense', label: 'Списания' },
      { v: 'issue', label: 'Выдачи' },
      { v: 'return', label: 'Возвраты' },
    ].map(c => `
      <button class="btn ${stmtTypeFilter === c.v ? 'primary' : 'ghost'} mini"
              onclick="AsgardCashAdminPage.setStmtType('${c.v}')">${c.label}</button>
    `).join('');

    const kindChips = ['cash_request', 'cash_expense', 'worker_payment', 'work_expense', 'holder_adjust', 'cash_return', 'handover']
      .map(k => `
        <button class="btn ${stmtKinds.includes(k) ? 'primary' : 'ghost'} mini"
                onclick="AsgardCashAdminPage.toggleStmtKind('${k}')">${MOVEMENT_LABELS[k] || k}</button>
      `).join('');

    const s = (stmtData && stmtData.summary) || {};

    root.innerHTML = `
      <div class="cash-stmt-admin">
        <div class="cash-stmt-layer">
          <button class="cash-stmt-layer-btn ${stmtLayer === 'cashbox' ? 'active' : ''}"
                  onclick="AsgardCashAdminPage.setStmtLayer('cashbox')">
            <span class="csl-title">🏦 Касса компании</span>
            <span class="csl-hint">Деньги в сейфе: пополнения, выдачи, возвраты</span>
          </button>
          <button class="cash-stmt-layer-btn ${stmtLayer === 'holders' ? 'active' : ''}"
                  onclick="AsgardCashAdminPage.setStmtLayer('holders')">
            <span class="csl-title">👥 Все подотчёты</span>
            <span class="csl-hint">Куда ушли деньги после выдачи: траты, суточные, объекты</span>
          </button>
        </div>

        <div class="cash-stmt-toolbar">
          <div class="cash-stmt-period">
            <label>С <input type="date" id="stmtAdminFrom" value="${esc(stmtFrom)}"></label>
            <label>По <input type="date" id="stmtAdminTo" value="${esc(stmtTo)}"></label>
            <button class="btn ghost mini" onclick="AsgardCashAdminPage.applyStmtPeriod()">Применить</button>
          </div>
          <div class="cash-stmt-view">
            <button class="btn ${stmtView === 'short' ? 'primary' : 'ghost'} mini"
                    onclick="AsgardCashAdminPage.setStmtView('short')">Кратко</button>
            <button class="btn ${stmtView === 'full' ? 'primary' : 'ghost'} mini"
                    onclick="AsgardCashAdminPage.setStmtView('full')">Полно</button>
          </div>
          <button class="btn ghost mini" onclick="AsgardCashAdminPage.loadStatement()">↻</button>
          <button class="btn primary mini" onclick="AsgardCashAdminPage.downloadStatementXlsx()" ${stmtDownloading ? 'disabled' : ''}>
            ${stmtDownloading ? '⏳' : '📥 Excel'}
          </button>
        </div>

        ${stmtLayer === 'cashbox' ? `
          <div class="cash-stmt-filters">${cashTypeChips}</div>
        ` : `
          <div class="cash-stmt-filters">
            <span class="cash-stmt-filter-label">Роль:</span> ${roleChips}
          </div>
          <div class="cash-stmt-filters">
            <span class="cash-stmt-filter-label">Тип:</span> ${kindChips}
          </div>
        `}

        ${stmtLoading ? `<div class="cash-stmt-empty">⏳ Загружаем…</div>` : ''}
        ${stmtError ? `<div class="cash-stmt-empty err">⚠ ${esc(stmtError)}</div>` : ''}

        ${!stmtLoading && stmtData ? renderStatementBody(stmtData, s) : ''}
        ${stmtDetail ? renderStmtDetail(stmtDetail) : ''}
      </div>
    `;
  }

  function renderStatementBody(data, s) {
    const ops = data.operations || [];
    const isCashbox = data.layer === 'company_cashbox';

    const summaryHtml = isCashbox ? `
      <div class="cash-stmt-summary">
        <div class="css-item"><span>Остаток на начало</span><strong>${_fmtMoney(s.opening_balance)}</strong></div>
        <div class="css-item in"><span>Приход</span><strong>${_fmtMoney(s.total_in)}</strong></div>
        <div class="css-item out"><span>Расход</span><strong>${_fmtMoney(s.total_out)}</strong></div>
        <div class="css-item"><span>В кассе сейчас</span><strong>${_fmtMoney(s.current_balance)}</strong></div>
      </div>
    ` : `
      <div class="cash-stmt-summary">
        <div class="css-item"><span>Движений</span><strong>${Number(s.operations_count || 0)}</strong></div>
        <div class="css-item in"><span>Приход</span><strong>${_fmtMoney(s.total_in)}</strong></div>
        <div class="css-item out"><span>Расход</span><strong>${_fmtMoney(s.total_out)}</strong></div>
        <div class="css-item"><span>Нетто</span><strong>${_fmtMoney(s.total_net)}</strong></div>
      </div>
    `;

    if (!ops.length) {
      return summaryHtml + `<div class="cash-stmt-empty">За период движений нет.</div>`;
    }

    const rows = ops.map((op) => {
      const isIn = op.type === 'income';
      const isInfo = op.type === 'info';
      const amtCls = isInfo ? 'info' : (isIn ? 'in' : 'out');
      const sign = isIn ? '+' : (isInfo ? '' : '−');

      if (isCashbox) {
        const kindLabel = op.change_type === 'cash_issued' ? 'Выдача'
          : op.change_type === 'return' ? 'Возврат'
          : (op.amount >= 0 ? 'Пополнение' : 'Списание');
        return `
          <tr class="cash-stmt-row" onclick="AsgardCashAdminPage.openStmtDetail('cashbox', ${op.id})">
            <td>${_fmtDate(op.date)}</td>
            <td><span class="cash-stmt-kind ${amtCls}">${esc(kindLabel)}</span></td>
            <td class="num ${amtCls}">${sign}${_fmtMoney(Math.abs(op.amount))}</td>
            <td>${esc(op.description || '—')}</td>
            <td>${esc((op.counterparty && op.counterparty.name) || '—')}</td>
            <td>${esc((op.actor && op.actor.name) || '—')}</td>
            <td class="num">${_fmtMoney(op.balance_after)}</td>
          </tr>`;
      }

      const typeLabel = MOVEMENT_LABELS[op.source] || op.source;
      return `
        <tr class="cash-stmt-row" onclick="AsgardCashAdminPage.openStmtDetail('${esc(op.source)}', ${op.ref_id})">
          <td>${_fmtDate(op.date)}</td>
          <td>${esc(op.holder_name || '—')}</td>
          <td><span class="cash-stmt-role">${esc(ROLE_LABELS[op.holder_role] || op.holder_role || '')}</span></td>
          <td><span class="cash-stmt-kind ${amtCls}">${esc(typeLabel)}</span></td>
          <td class="num ${amtCls}">${sign}${_fmtMoney(Math.abs(op.amount))}</td>
          <td class="cash-stmt-desc">${esc(op.description || '—')}</td>
          ${stmtView === 'full' ? `<td>${esc(op.work_title || (op.work_id ? '#' + op.work_id : '—'))}</td>` : ''}
        </tr>`;
    }).join('');

    const headers = isCashbox
      ? ['Дата', 'Тип', 'Сумма', 'Назначение', 'Кто принёс/забрал', 'Провёл', 'Остаток']
      : ['Дата', 'Сотрудник', 'Роль', 'Тип', 'Сумма', 'Описание', ...(stmtView === 'full' ? ['Работа'] : [])];

    const byHolderHtml = (!isCashbox && Array.isArray(s.by_holder) && s.by_holder.length)
      ? `<div class="cash-stmt-byholder">
           <div class="cash-stmt-byholder-title">По сотрудникам</div>
           ${s.by_holder.map(h => `
             <div class="cash-stmt-byholder-row">
               <span>${esc(h.holder_name)} <em>${esc(ROLE_LABELS[h.holder_role] || h.holder_role || '')}</em></span>
               <span class="in">+${_fmtMoney(h.in)}</span>
               <span class="out">−${_fmtMoney(h.out)}</span>
               <strong>${_fmtMoney(h.net)}</strong>
             </div>
           `).join('')}
         </div>`
      : '';

    return `
      ${summaryHtml}
      <div class="cash-stmt-table-wrap">
        <table class="cash-stmt-table">
          <thead><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      ${byHolderHtml}
    `;
  }

  function renderStmtDetail(detail) {
    const kind = detail.kind;
    let title = 'Карточка движения';
    let rows = [];

    const push = (label, value) => {
      if (value === null || value === undefined || value === '') return;
      rows.push(`<div class="csm-row"><span>${esc(label)}</span><strong>${esc(String(value))}</strong></div>`);
    };

    if (kind === 'cashbox') {
      const op = detail.operation || {};
      title = 'Операция кассы';
      push('Дата', _fmtDate(op.created_at));
      push('Сумма', _fmtMoney(op.change_amount));
      push('Остаток после', _fmtMoney(op.amount));
      push('Назначение', op.description);
      push('Кто принёс/забрал', op.counterparty_name || op.counterparty_user_name);
      push('Провёл', op.user_name);
      if (op.related_request_id) push('Заявка', '#' + op.related_request_id + (op.request_purpose ? ' · ' + op.request_purpose : ''));
      if (op.request_owner_name) push('Сотрудник', op.request_owner_name);
    } else if (kind === 'cash_request') {
      const r = detail.request || {};
      title = 'Заявка на наличные';
      push('Сотрудник', r.user_name);
      push('Сумма заявки', _fmtMoney(r.amount));
      push('Фактически выдано', _fmtMoney(r.issued_amount));
      push('Статус', r.status);
      push('Цель', r.purpose);
      push('Работа', r.work_title);
      push('Выдал', r.issued_by_name);
      push('Согласовал', r.director_name);
      if (Array.isArray(detail.expenses) && detail.expenses.length) {
        push('Расходов с чеком', detail.expenses.length);
        push('Итого по чекам', _fmtMoney(detail.expenses.reduce((a, e) => a + Number(e.amount || 0), 0)));
      }
    } else if (kind === 'cash_expense') {
      const e = detail.expense || {};
      title = 'Расход по подотчёту';
      push('Сотрудник', e.user_name);
      push('Сумма', _fmtMoney(e.amount));
      push('Описание', e.description);
      push('Категория', e.category);
      push('Дата расхода', _fmtDate(e.expense_date));
      push('Работа', e.work_title);
      push('Заявка', e.request_id ? '#' + e.request_id : null);
    } else if (kind === 'worker_payment') {
      const p = detail.payment || {};
      title = 'Выплата рабочему';
      push('Сотрудник', p.employee_fio);
      push('Тип', p.type);
      push('Сумма', _fmtMoney(p.amount));
      push('Способ', p.payment_method);
      push('Статус', p.status);
      push('Выдал', p.paid_by_name);
      push('Работа', p.work_title);
      push('Комментарий', p.comment);
    } else if (kind === 'work_expense') {
      const e = detail.expense || {};
      title = 'Расход по объекту';
      push('Сумма', _fmtMoney(e.amount));
      push('Категория', e.category);
      push('Описание', e.description);
      push('Поставщик', e.supplier);
      push('Дата', _fmtDate(e.date));
      push('Работа', e.work_title);
      push('Оплатил', e.paid_by_name);
      push('Способ', e.payment_method);
    } else if (kind === 'holder_adjust') {
      const a = detail.adjustment || {};
      title = 'Корректировка баланса';
      push('Сотрудник', a.user_name);
      push('Роль', ROLE_LABELS[a.user_role] || a.user_role);
      push('Сумма', _fmtMoney(a.amount));
      push('Причина', a.reason);
      push('Внёс', a.created_by_name);
      push('Дата', _fmtDate(a.created_at));
    } else if (kind === 'cash_return') {
      const r = detail.return || {};
      title = 'Возврат в кассу';
      push('Сотрудник', r.user_name);
      push('Сумма', _fmtMoney(r.amount));
      push('Заметка', r.note);
      push('Подтвердил', r.confirmed_by_name);
      push('Дата', _fmtDate(r.confirmed_at));
      push('Заявка', r.request_id ? '#' + r.request_id : null);
    } else if (kind === 'handover') {
      const h = detail.handover || {};
      title = 'Передача от СЗ';
      push('Самозанятый', h.worker_fio);
      push('Получатель', h.pm_name);
      push('Сумма', _fmtMoney(h.received_amount));
      push('Статус', h.status);
      push('Работа', h.work_title);
      push('Дата', _fmtDate(h.received_at));
    }

    return `
      <div class="cash-stmt-detail-overlay" onclick="if(event.target===this)AsgardCashAdminPage.closeStmtDetail()">
        <div class="cash-stmt-detail">
          <div class="cash-stmt-detail-head">
            <strong>${esc(title)}</strong>
            <button class="btn ghost mini" onclick="AsgardCashAdminPage.closeStmtDetail()">✕</button>
          </div>
          <div class="cash-stmt-detail-body">${rows.join('') || '<div class="cash-stmt-empty">Нет данных</div>'}</div>
        </div>
      </div>
    `;
  }

  // ─────────────────────────────────────────────────────────────────
  // CASH BALANCE WIDGET
  // ─────────────────────────────────────────────────────────────────
  async function loadCashBalance() {
    try {
      const resp = await fetch('/api/cash/balance', { headers: getHeaders() });
      if (!resp.ok) return;
      cashBalance = await resp.json();
      renderCashBalanceWidget();
    } catch (e) {
      console.error('loadCashBalance', e);
    }
  }

  function renderCashBalanceWidget() {
    const container = document.getElementById('cash-admin-balance-widget');
    if (!container || !cashBalance) return;

    const bal = cashBalance.balance || 0;
    const ops = cashBalance.operations || [];

    let opsHtml = '';
    if (ops.length) {
      opsHtml = `
        <div style="margin-top:16px">
          <div style="font-weight:600;margin-bottom:8px;font-size:var(--text-sm)">Последние операции:</div>
          <div style="max-height:200px;overflow-y:auto">
            ${ops.slice(0, 10).map(op => {
              const isPositive = parseFloat(op.change_amount) >= 0;
              return `
                <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--border);font-size:var(--text-sm)">
                  <div>
                    <span style="color:var(--text-muted)">${fmtDateTime(op.created_at)}</span>
                    <span style="margin-left:8px">${esc(op.description || op.change_type)}</span>
                    ${op.user_name ? `<span style="color:var(--text-muted)"> — ${esc(op.user_name)}</span>` : ''}
                  </div>
                  <span style="font-weight:700;color:${isPositive ? 'var(--success)' : 'var(--danger)'}">${isPositive ? '+' : ''}${fmtMoney(op.change_amount)}</span>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `;
    }

    container.innerHTML = `
      <div style="background:var(--bg-surface);border:1px solid var(--gold);border-radius:var(--radius-md);padding:20px;border-left:4px solid var(--gold)">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
          <div>
            <div style="font-size:var(--text-sm);color:var(--text-muted)">Баланс кассы</div>
            <div style="font-size:32px;font-weight:800;color:var(--gold)">${fmtMoney(bal)}</div>
          </div>
          <button class="btn amber" onclick="AsgardCashAdminPage.showBalanceAdjustModal()">Корректировка</button>
        </div>
        ${opsHtml}
      </div>
    `;
  }

  function showBalanceAdjustModal() {
    showModal({
      title: 'Корректировка баланса кассы',
      icon: '💰',
      subtitle: 'Администрирование кассы',
      html: `
        <form id="cashBalanceAdjustForm">
          <div class="cash-alert info" style="margin-bottom:16px">Текущий баланс: <strong>${fmtMoney(cashBalance?.balance || 0)}</strong></div>
          <div class="asg-form-group">
            <label>Сумма изменения</label>
            <input type="number" name="amount" step="0.01" required placeholder="Положительная = приход, отрицательная = расход">
            <small style="color:var(--text-muted);display:block;margin-top:4px">Введите положительное число для пополнения, отрицательное для списания</small>
          </div>
          <div class="asg-form-group">
            <label>Описание</label>
            <input type="text" name="description" required placeholder="Причина корректировки">
          </div>
          <div class="asg-form-actions">
            <button type="button" class="btn ghost" onclick="AsgardUI.hideModal()">Отмена</button>
            <button type="button" class="btn primary" onclick="AsgardCashAdminPage.submitBalanceAdjust()">Применить</button>
          </div>
        </form>
      `
    });
  }

  async function submitBalanceAdjust() {
    const form = document.getElementById('cashBalanceAdjustForm');
    if (!form) return;
    const data = Object.fromEntries(new FormData(form));

    if (!data.amount || parseFloat(data.amount) === 0) {
      toast('Укажите сумму', '', 'warn');
      return;
    }
    if (!data.description || !data.description.trim()) {
      toast('Укажите описание', '', 'warn');
      return;
    }

    try {
      const resp = await fetch('/api/cash/balance/adjust', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({ amount: parseFloat(data.amount), description: data.description.trim() })
      });
      if (!resp.ok) { const e = await resp.json(); throw new Error(e.error || 'Ошибка'); }
      hideModal();
      toast('Баланс обновлён', '', 'ok');
      await loadCashBalance();
    } catch (e) {
      toast('Ошибка', e.message, 'err');
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // KPI CARDS
  // ─────────────────────────────────────────────────────────────────
  function renderKPI() {
    const kpiContainer = document.getElementById('cash-admin-kpi');
    if (!kpiContainer) return;

    const pendingCount = currentRequests.filter(r => r.status === 'requested').length;
    const awaitingIssueCount = currentRequests.filter(r => r.status === 'approved').length;
    const activeCount = currentRequests.filter(r => !['closed', 'rejected'].includes(r.status)).length;
    const overdueCount = currentRequests.filter(r => r.status === 'money_issued' && r.is_overdue).length;
    const totalBalance = currentSummary.reduce((sum, s) => sum + (parseFloat(s.balance) || 0), 0);

    kpiContainer.innerHTML = `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:16px">
        <div style="background:var(--bg-surface);border:1px solid ${pendingCount > 0 ? 'var(--danger)' : 'var(--border)'};border-radius:var(--radius-md);padding:20px;text-align:center;${pendingCount > 0 ? 'box-shadow:0 0 12px rgba(239,68,68,0.15)' : ''}">
          <div style="font-size:32px;font-weight:800;color:${pendingCount > 0 ? 'var(--danger)' : 'var(--text-primary)'}">${pendingCount}</div>
          <div style="font-size:var(--text-sm);color:var(--text-muted);margin-top:4px">\u26A1 Ожидают решения</div>
        </div>
        <div style="background:var(--bg-surface);border:1px solid ${awaitingIssueCount > 0 ? 'var(--warning)' : 'var(--border)'};border-radius:var(--radius-md);padding:20px;text-align:center;${awaitingIssueCount > 0 ? 'box-shadow:0 0 12px rgba(245,158,11,0.15)' : ''}">
          <div style="font-size:32px;font-weight:800;color:${awaitingIssueCount > 0 ? 'var(--warning)' : 'var(--text-primary)'}">${awaitingIssueCount}</div>
          <div style="font-size:var(--text-sm);color:var(--text-muted);margin-top:4px">💰 Ожидают выдачи</div>
        </div>
        <div style="background:var(--bg-surface);border:1px solid ${overdueCount > 0 ? 'var(--danger)' : 'var(--border)'};border-radius:var(--radius-md);padding:20px;text-align:center;${overdueCount > 0 ? 'box-shadow:0 0 12px rgba(239,68,68,0.15)' : ''}">
          <div style="font-size:32px;font-weight:800;color:${overdueCount > 0 ? 'var(--danger)' : 'var(--text-primary)'}">${overdueCount}</div>
          <div style="font-size:var(--text-sm);color:var(--text-muted);margin-top:4px">⚠️ Просроченные</div>
        </div>
        <div style="background:var(--bg-surface);border:1px solid var(--border);border-radius:var(--radius-md);padding:20px;text-align:center">
          <div style="font-size:32px;font-weight:800;color:var(--info)">${activeCount}</div>
          <div style="font-size:var(--text-sm);color:var(--text-muted);margin-top:4px">Активных заявок</div>
        </div>
        <div style="background:var(--bg-surface);border:1px solid var(--border);border-radius:var(--radius-md);padding:20px;text-align:center">
          <div style="font-size:32px;font-weight:800;color:${totalBalance > 0 ? 'var(--warning)' : 'var(--success)'}">${fmtMoney(totalBalance)}</div>
          <div style="font-size:var(--text-sm);color:var(--text-muted);margin-top:4px">На руках у РП</div>
        </div>
      </div>
    `;
  }

  // ─────────────────────────────────────────────────────────────────
  // AWAITING ISSUE SECTION (BUH)
  // ─────────────────────────────────────────────────────────────────
  function renderIssueSection() {
    const container = document.getElementById('cash-admin-issue-section');
    if (!container) return;

    const awaiting = currentRequests.filter(r => r.status === 'approved');
    const overdueReqs = currentRequests.filter(r => r.status === 'money_issued' && r.is_overdue);

    if (!awaiting.length && !overdueReqs.length) {
      container.innerHTML = '';
      return;
    }

    let html = '';

    // Awaiting issue cards
    if (awaiting.length) {
      html += `
        <div style="background:var(--bg-surface);border:1px solid var(--warning);border-radius:var(--radius-md);padding:20px;border-left:4px solid var(--warning);margin-bottom:16px">
          <div style="font-size:var(--text-lg);font-weight:700;color:var(--warning);margin-bottom:16px">💰 ОЖИДАЮТ ВЫДАЧИ ДЕНЕГ</div>
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:12px">
            ${awaiting.map(r => renderIssueCard(r)).join('')}
          </div>
        </div>
      `;
    }

    // Overdue confirmation cards
    if (overdueReqs.length) {
      html += `
        <div style="background:var(--bg-surface);border:1px solid var(--danger);border-radius:var(--radius-md);padding:20px;border-left:4px solid var(--danger)">
          <div style="font-size:var(--text-lg);font-weight:700;color:var(--danger);margin-bottom:16px">⚠️ ПРОСРОЧЕНЫ ПОДТВЕРЖДЕНИЯ</div>
          <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:12px">
            ${overdueReqs.map(r => `
              <div style="background:var(--bg-elevated);border:1px solid var(--danger);border-radius:var(--radius-sm);padding:16px;cursor:pointer" onclick="AsgardCashAdminPage.showDetail(${r.id})">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:8px">
                  <div>
                    <div style="font-weight:700;color:var(--text-primary)">${esc(r.user_name)}</div>
                    <div style="font-size:11px;color:var(--text-muted)">${esc(r.user_role || '')}</div>
                  </div>
                  <div style="font-size:var(--text-xs);color:var(--danger);font-weight:700">ПРОСРОЧЕНО</div>
                </div>
                <div style="font-size:var(--text-xl);font-weight:800;color:var(--gold);margin-bottom:8px">${fmtMoney(r.amount)}</div>
                <div style="font-size:var(--text-sm);color:var(--text-muted)">Выдано: ${fmtDateTime(r.issued_at)} ${r.issued_by_name ? '(' + esc(r.issued_by_name) + ')' : ''}</div>
                <div style="font-size:var(--text-sm);color:var(--danger)">Дедлайн: ${fmtDateTime(r.receipt_deadline)}</div>
              </div>
            `).join('')}
          </div>
        </div>
      `;
    }

    container.innerHTML = html;
  }

  function renderIssueCard(r) {
    const typeColor = 'var(--info)';
    const typeIcon = '\uD83D\uDCCB';
    const projectName = r.work_title || (r.work_id ? '#' + r.work_id : '-');

    return `
      <div style="background:var(--bg-elevated);border:1px solid var(--border);border-radius:var(--radius-sm);padding:16px;cursor:pointer" onclick="AsgardCashAdminPage.showDetail(${r.id})">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:8px">
          <div>
            <div style="font-weight:700;color:var(--text-primary)">${esc(r.user_name)}</div>
            <div style="font-size:11px;color:var(--text-muted)">${esc(r.user_role || '')}</div>
            ${initiatorNoteHtml(r)}
          </div>
          <div style="font-size:var(--text-xs);color:var(--text-muted)">${fmtDate(r.created_at)}</div>
        </div>
        <div style="margin-bottom:8px">
          <span style="color:${typeColor};font-weight:600;font-size:var(--text-sm)">${typeIcon} ${esc(TYPE_LABELS[r.type] || r.type)}</span>
          ${projectName !== '-' ? `<span style="color:var(--text-muted);font-size:var(--text-sm)"> — ${esc(projectName)}</span>` : ''}
        </div>
        <div style="font-size:var(--text-xl);font-weight:800;color:var(--gold);margin-bottom:12px">${fmtMoney(r.amount)}</div>
        ${r.director_name ? `<div style="font-size:var(--text-sm);color:var(--text-muted);margin-bottom:12px">Согласовал: ${esc(r.director_name)}</div>` : ''}
        <div style="display:flex;gap:8px;flex-wrap:wrap" onclick="event.stopPropagation()">
          <button class="btn green" onclick="AsgardCashAdminPage.issueMoney(${r.id})">💰 Выдать деньги</button>
        </div>
      </div>
    `;
  }

  // ─────────────────────────────────────────────────────────────────
  // PENDING DECISIONS SECTION
  // ─────────────────────────────────────────────────────────────────
  function renderPendingSection() {
    const container = document.getElementById('cash-admin-pending-section');
    if (!container) return;

    const pending = currentRequests.filter(r => r.status === 'requested');
    if (!pending.length) {
      container.innerHTML = '';
      return;
    }

    container.innerHTML = `
      <div style="background:var(--bg-surface);border:1px solid var(--danger);border-radius:var(--radius-md);padding:20px;border-left:4px solid var(--danger)">
        <div style="font-size:var(--text-lg);font-weight:700;color:var(--danger);margin-bottom:16px">\u26A1 ТРЕБУЮТ РЕШЕНИЯ</div>
        <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:12px">
          ${pending.map(r => renderPendingCard(r)).join('')}
        </div>
      </div>
    `;
  }

  function renderPendingCard(r) {
    const typeColor = 'var(--info)';
    const typeIcon = '\uD83D\uDCCB';
    const projectName = r.work_title || (r.work_id ? '#' + r.work_id : '-');

    return `
      <div style="background:var(--bg-elevated);border:1px solid var(--border);border-radius:var(--radius-sm);padding:16px;cursor:pointer" onclick="AsgardCashAdminPage.showDetail(${r.id})">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:8px">
          <div>
            <div style="font-weight:700;color:var(--text-primary)">${esc(r.user_name)}</div>
            <div style="font-size:11px;color:var(--text-muted)">${esc(r.user_role || '')}</div>
            ${initiatorNoteHtml(r)}
          </div>
          <div style="font-size:var(--text-xs);color:var(--text-muted)">${fmtDate(r.created_at)}</div>
        </div>
        <div style="margin-bottom:8px">
          <span style="color:${typeColor};font-weight:600;font-size:var(--text-sm)">${typeIcon} ${esc(TYPE_LABELS[r.type] || r.type)}</span>
          ${projectName !== '-' ? `<span style="color:var(--text-muted);font-size:var(--text-sm)"> — ${esc(projectName)}</span>` : ''}
        </div>
        <div style="font-size:var(--text-xl);font-weight:800;color:var(--gold);margin-bottom:12px">${fmtMoney(r.amount)}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap" onclick="event.stopPropagation()">
          ${canDirectorApprove() ? `
          <button class="btn green mini" onclick="AsgardCashAdminPage.approve(${r.id})">&#10003; Согласовать</button>
          <button class="btn red mini" onclick="AsgardCashAdminPage.showRejectModal(${r.id})">&#10007; Отклонить</button>
          <button class="btn amber mini" onclick="AsgardCashAdminPage.showQuestionModal(${r.id})">? Вопрос</button>
          ` : `<span style="font-size:12px;color:var(--text-muted)">Ожидает директора</span>`}
        </div>
      </div>
    `;
  }

  // ─────────────────────────────────────────────────────────────────
  // PENDING RETURNS SECTION
  // ─────────────────────────────────────────────────────────────────
  function renderPendingReturns() {
    const container = document.getElementById('cash-admin-pending-returns-section');
    if (!container) return;

    const withPendingReturns = currentRequests.filter(r =>
      r.returns && r.returns.some(ret => !ret.confirmed_at)
    );

    if (!withPendingReturns.length) {
      container.innerHTML = '';
      return;
    }

    let cardsHtml = '';
    withPendingReturns.forEach(r => {
      const pendingRets = r.returns.filter(ret => !ret.confirmed_at);
      pendingRets.forEach(ret => {
        cardsHtml += `
          <div style="background:var(--bg-elevated);border:1px solid var(--border);border-radius:var(--radius-sm);padding:16px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
            <div>
              <div style="font-weight:700;color:var(--text-primary)">${esc(r.user_name)}</div>
              <div style="font-size:var(--text-sm);color:var(--text-muted)">Заявка #${r.id} — ${fmtDateTime(ret.created_at)}</div>
              ${ret.note ? `<div style="font-size:var(--text-sm);color:var(--text-muted);margin-top:4px">${esc(ret.note)}</div>` : ''}
            </div>
            <div style="display:flex;align-items:center;gap:12px">
              <span style="font-size:var(--text-lg);font-weight:700;color:var(--gold)">${fmtMoney(ret.amount)}</span>
              <button class="btn green mini" onclick="AsgardCashAdminPage.confirmReturn(${r.id}, ${ret.id})">Подтвердить</button>
            </div>
          </div>
        `;
      });
    });

    container.innerHTML = `
      <div style="background:var(--bg-surface);border:1px solid var(--warning);border-radius:var(--radius-md);padding:20px;border-left:4px solid var(--warning)">
        <div style="font-size:var(--text-lg);font-weight:700;color:var(--warning);margin-bottom:16px">\uD83D\uDCE5 ОЖИДАЮТ ПОДТВЕРЖДЕНИЯ ВОЗВРАТОВ</div>
        <div style="display:grid;gap:12px">
          ${cardsHtml}
        </div>
      </div>
    `;
  }

  // ─────────────────────────────────────────────────────────────────
  // API
  // ─────────────────────────────────────────────────────────────────
  function getHeaders() {
    const auth = AsgardAuth.getAuth();
    return {
      'Authorization': 'Bearer ' + (auth?.token || ''),
      'Content-Type': 'application/json'
    };
  }

  async function loadRequests() {
    try {
      let url = '/api/cash/all';
      const params = [];
      if (currentFilter.status) params.push('status=' + currentFilter.status);
      if (params.length) url += '?' + params.join('&');

      const resp = await fetch(url, { headers: getHeaders() });
      currentRequests = await resp.json();
      renderKPI();
      renderIssueSection();
      renderPendingSection();
      renderPendingReturns();
      renderRequestsList();
    } catch (e) {
      console.error('loadRequests error', e);
      const el = document.getElementById('cash-admin-requests-list');
      if (el) el.innerHTML = '<div style="text-align:center; padding:24px; color:var(--danger)">Ошибка загрузки</div>';
    }
  }

  async function loadSummary() {
    try {
      const resp = await fetch('/api/cash/summary', { headers: getHeaders() });
      currentSummary = await resp.json();
      renderKPI();
      renderSummary();
    } catch (e) {
      console.error('loadSummary error', e);
      const el = document.getElementById('cash-admin-summary');
      if (el) el.innerHTML = '<div style="text-align:center; padding:24px; color:var(--danger)">Ошибка загрузки</div>';
    }
  }

  function onFilterChange() {
    currentFilter.status = CRSelect.getValue('cashAdminFilter') || '';
    currentFilter.type = CRSelect.getValue('cashAdminFilterType') || '';
    loadRequests();
  }

  // ─────────────────────────────────────────────────────────────────
  // CARD RENDERING — REQUESTS LIST
  // ─────────────────────────────────────────────────────────────────
  function renderRequestsList() {
    const container = document.getElementById('cash-admin-requests-list');
    if (!container) return;

    let filtered = currentRequests;
    if (currentFilter.type) {
      filtered = filtered.filter(r => r.type === currentFilter.type);
    }

    if (!filtered.length) {
      container.innerHTML = AsgardUI.emptyState({ icon: '\uD83D\uDCB0', title: 'Нет заявок', desc: 'Заявки появятся здесь' });
      return;
    }

    const active = filtered.filter(r => !['closed', 'rejected'].includes(r.status));
    const done = filtered.filter(r => ['closed', 'rejected'].includes(r.status));

    let html = '';
    if (active.length) {
      html += `<div class="cash-section-title" style="margin-top:0">Активные заявки</div>`;
      html += `<div class="cash-cards-grid">${active.map(r => renderAdminCard(r)).join('')}</div>`;
    }
    if (done.length) {
      html += `<div class="cash-section-title">Завершённые</div>`;
      html += `<div class="cash-cards-grid">${done.map(r => renderAdminCard(r)).join('')}</div>`;
    }

    container.innerHTML = html;
      // Пагинация
      if (window.AsgardPagination) {
        let pgEl = document.getElementById("cashadmin_pagination");
        if (!pgEl) { pgEl = document.createElement("div"); pgEl.id = "cashadmin_pagination"; container.after(pgEl); }
        pgEl.innerHTML = AsgardPagination.renderControls(filtered.length, currentPage, pageSize);
        AsgardPagination.attachHandlers("cashadmin_pagination",
          (p) => { currentPage = p; renderRequestsList(); },
          (s) => { pageSize = s; currentPage = 1; renderRequestsList(); }
        );
      }
  }

  function renderAdminCard(r) {
    const typeColor = 'var(--info)';
    const typeIcon = '\uD83D\uDCCB';
    const projectName = r.work_title || (r.work_id ? '#' + r.work_id : '');
    const isRejected = r.status === 'rejected';
    const isQuestion = r.status === 'question';

    // Progress steps
    let stepsHtml = '';
    if (!isRejected && !isQuestion) {
      stepsHtml = renderProgressSteps(r);
    } else if (isRejected) {
      stepsHtml = `<div class="cash-card-rejected">Отклонено${r.director_comment ? ': ' + esc(r.director_comment) : ''}</div>`;
    } else if (isQuestion) {
      stepsHtml = `<div class="cash-card-question">Вопрос от директора${r.director_comment ? ': ' + esc(r.director_comment) : ''}</div>`;
    }

    // Overdue indicator
    let overdueHtml = '';
    if (r.status === 'money_issued' && r.is_overdue) {
      overdueHtml = `<div style="color:var(--danger);font-weight:700;font-size:var(--text-sm);margin-top:4px">⚠️ ПРОСРОЧЕНО</div>`;
    }

    // Balance display — D-458: у заявки больше нет «своего» остатка.
    const balanceHtml = '';

    return `
      <div class="cash-req-card ${isRejected ? 'rejected' : ''} ${isQuestion ? 'question' : ''}" onclick="AsgardCashAdminPage.showDetail(${r.id})">
        <div class="cash-card-top">
          <div>
            <div style="font-weight:700;color:var(--text-primary)">${esc(r.user_name)}</div>
            <div style="font-size:11px;color:var(--text-muted)">${esc(r.user_role || '')}</div>
            ${initiatorNoteHtml(r)}
          </div>
          <div class="cash-card-date">${fmtDate(r.created_at)}</div>
        </div>

        <div style="margin:6px 0">
          <span style="color:${typeColor};font-weight:600;font-size:var(--text-sm)">${typeIcon} ${esc(TYPE_LABELS[r.type] || r.type)}</span>
          ${projectName ? `<span style="color:var(--text-muted);font-size:var(--text-sm)"> — ${esc(projectName)}</span>` : ''}
        </div>

        <div class="cash-card-amount">${fmtMoney(r.amount)}</div>

        ${stepsHtml}
        ${overdueHtml}

        ${balanceHtml ? `<div class="cash-card-balance">${balanceHtml}</div>` : ''}
      </div>
    `;
  }

  // ─────────────────────────────────────────────────────────────────
  // SUMMARY RENDERING
  // ─────────────────────────────────────────────────────────────────
  function renderSummary() {
    const container = document.getElementById('cash-admin-summary');
    if (!container) return;

    if (!currentSummary.length) {
      container.innerHTML = AsgardUI.emptyState({ icon: '\uD83D\uDCCA', title: 'Нет данных', desc: 'Сводка будет доступна после создания заявок' });
      return;
    }

    const totals = currentSummary.reduce((acc, r) => {
      acc.issued += parseFloat(r.total_issued) || 0;
      acc.spent += parseFloat(r.total_spent) || 0;
      acc.returned += parseFloat(r.total_returned) || 0;
      acc.balance += parseFloat(r.balance) || 0;
      return acc;
    }, { issued: 0, spent: 0, returned: 0, balance: 0 });

    container.innerHTML = `
      <div style="overflow-x:auto">
        <table class="tbl">
          <thead>
            <tr>
              <th>Сотрудник</th>
              <th>Роль</th>
              <th style="text-align:right">Выдано</th>
              <th style="text-align:right">Потрачено</th>
              <th style="text-align:right">Возвращено</th>
              <th style="text-align:right">На руках</th>
            </tr>
          </thead>
          <tbody>
            ${currentSummary.map(r => `
              <tr>
                <td><strong>${esc(r.user_name)}</strong></td>
                <td><span class="status status-blue">${esc(r.user_role)}</span></td>
                <td style="text-align:right">${fmtMoney(r.total_issued)}</td>
                <td style="text-align:right">${fmtMoney(r.total_spent)}</td>
                <td style="text-align:right">${fmtMoney(r.total_returned)}</td>
                <td style="text-align:right;${parseFloat(r.balance) > 0 ? 'color:var(--danger);font-weight:700' : ''}">${fmtMoney(r.balance)}</td>
              </tr>
            `).join('')}
          </tbody>
          <tfoot>
            <tr style="background:var(--bg-elevated); font-weight:700">
              <td colspan="2">ИТОГО</td>
              <td style="text-align:right">${fmtMoney(totals.issued)}</td>
              <td style="text-align:right">${fmtMoney(totals.spent)}</td>
              <td style="text-align:right">${fmtMoney(totals.returned)}</td>
              <td style="text-align:right;${totals.balance > 0 ? 'color:var(--danger)' : ''}">${fmtMoney(totals.balance)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    `;
  }

  // ─────────────────────────────────────────────────────────────────
  // DETAIL
  // ─────────────────────────────────────────────────────────────────
  async function showDetail(id) {
    showModal({
      title: 'Заявка #' + id,
      icon: '💰',
      subtitle: 'Администрирование кассы',
      html: '<div style="text-align:center; padding:24px; color:var(--text-muted)">Загрузка...</div>'
    });

    try {
      // Stage W — параллельно тянем заявку и текущий баланс кассы для «сейчас → после»
      const [reqResp, balResp] = await Promise.all([
        fetch('/api/cash/' + id, { headers: getHeaders() }),
        fetch('/api/cash/balance', { headers: getHeaders() }).catch(() => null)
      ]);
      if (!reqResp.ok) throw new Error('Ошибка загрузки');
      const req = await reqResp.json();
      let currentBalance = null;
      try { if (balResp && balResp.ok) currentBalance = await balResp.json(); } catch (_) {}
      const body = document.getElementById('modalBody');
      if (body) body.innerHTML = renderDetail(req, currentBalance);
    } catch (e) {
      const body = document.getElementById('modalBody');
      if (body) body.innerHTML = `<div style="text-align:center; padding:24px; color:var(--danger)">${esc(e.message)}</div>`;
    }
  }

  function renderBalancePreview(req, currentBalance) {
    // Stage W — «🏦 Касса сейчас → После выдачи»
    if (!currentBalance || typeof currentBalance.balance === 'undefined') return '';
    // Показывать только пока деньги ещё не выданы (полезно бухгалтеру/директору перед issue)
    const showFor = ['requested', 'approved', 'question'];
    if (!showFor.includes(req.status)) return '';

    const now = Number(currentBalance.balance) || 0;
    const amt = Number(req.amount) || 0;
    const after = now - amt;
    const willBeNegative = after < 0;
    const cls = willBeNegative ? 'ca-warn' : 'ca-ok';

    return `
      <div class="ca-balance-preview ${cls}">
        <div class="ca-bp-left">
          <div class="ca-bp-label">🏦 Касса сейчас</div>
          <div class="ca-bp-now">${fmtMoney(now)}</div>
        </div>
        <div class="ca-bp-arrow">→</div>
        <div class="ca-bp-right">
          <div class="ca-bp-label">После выдачи</div>
          <div class="ca-bp-after ${willBeNegative ? 'ca-negative' : ''}">${fmtMoney(after)}</div>
        </div>
        ${willBeNegative ? '<div class="ca-bp-error">⚠ Не хватит налом!</div>' : ''}
      </div>
    `;
  }

  function renderDetail(req, currentBalance) {
    const canApprove = canDirectorApprove() && req.status === 'requested';
    const canReject = canDirectorApprove() && ['requested', 'approved'].includes(req.status);
    const canQuestion = canDirectorApprove() && ['requested', 'received', 'reporting', 'money_issued'].includes(req.status);
    // D-458: закрытие — архивная метка, гейта остатка нет.
    const canClose = ['received', 'reporting', 'money_issued'].includes(req.status);
    const canIssue = req.status === 'approved';

    // Progress steps at top
    let html = `
      <div style="margin-bottom:20px">${renderProgressSteps(req)}</div>

      <div class="cash-detail-grid">
        <div>
          <div class="cash-detail-item"><span class="label">Сотрудник</span><span class="value">${esc(req.user_name)} (${esc(req.user_role)})</span></div>
          ${req.initiated_by && Number(req.initiated_by) !== Number(req.user_id) && req.initiated_by_name
            ? `<div class="cash-detail-item" style="margin-top:12px"><span class="label">Запросил</span><span class="value">${esc(req.initiated_by_name)}</span></div>`
            : ''}
          <div class="cash-detail-item" style="margin-top:12px"><span class="label">Тип</span><span class="value"><span class="status status-${TYPE_COLORS[req.type] === 'info' ? 'blue' : 'yellow'}">${esc(TYPE_LABELS[req.type] || req.type)}</span></span></div>
          <div class="cash-detail-item" style="margin-top:12px"><span class="label">Проект</span><span class="value">${esc(req.work_title || (req.work_id ? '#' + req.work_id : '-'))}</span></div>
          <div class="cash-detail-item" style="margin-top:12px"><span class="label">Сумма</span><span class="value" style="font-size:var(--text-lg);color:var(--gold)">${fmtMoney(req.amount)}</span></div>
          <div class="cash-detail-item" style="margin-top:12px"><span class="label">Цель</span><span class="value">${esc(req.purpose)}</span></div>
          ${req.cover_letter ? `<div class="cash-detail-item" style="margin-top:12px"><span class="label">Письмо</span><span class="value">${esc(req.cover_letter)}</span></div>` : ''}
        </div>
        <div>
          <div class="cash-detail-item"><span class="label">Статус</span><span class="value"><span class="status status-${statusCssClass(req.status)}">${esc(STATUS_LABELS[req.status])}</span></span></div>
          <div class="cash-detail-item" style="margin-top:12px"><span class="label">Создано</span><span class="value">${fmtDateTime(req.created_at)}</span></div>
          ${req.director_name ? `<div class="cash-detail-item" style="margin-top:12px"><span class="label">Директор</span><span class="value">${esc(req.director_name)}</span></div>` : ''}
          ${req.director_comment ? `<div class="cash-detail-item" style="margin-top:12px"><span class="label">Комментарий</span><span class="value">${esc(req.director_comment)}</span></div>` : ''}
          ${req.issued_by_name ? `<div class="cash-detail-item" style="margin-top:12px"><span class="label">Выдал</span><span class="value">${esc(req.issued_by_name)}</span></div>` : ''}
          ${req.issued_at ? `<div class="cash-detail-item" style="margin-top:12px"><span class="label">Дата выдачи</span><span class="value">${fmtDateTime(req.issued_at)}</span></div>` : ''}
          ${req.received_at ? `<div class="cash-detail-item" style="margin-top:12px"><span class="label">Получено</span><span class="value">${fmtDateTime(req.received_at)}</span></div>` : ''}
          ${req.closed_at ? `<div class="cash-detail-item" style="margin-top:12px"><span class="label">Закрыто</span><span class="value">${fmtDateTime(req.closed_at)}</span></div>` : ''}
        </div>
      </div>
    `;

    // Stage W — «🏦 Касса сейчас → После выдачи» (только до выдачи)
    html += renderBalancePreview(req, currentBalance);

    // Deadline timer for money_issued
    if (req.status === 'money_issued' && req.receipt_deadline) {
      if (req.is_overdue) {
        html += `<div class="cash-alert danger" style="margin-top:12px">⚠️ <strong>ПРОСРОЧЕНО!</strong> Дедлайн подтверждения истёк ${fmtDateTime(req.receipt_deadline)}</div>`;
      } else {
        const deadline = new Date(req.receipt_deadline);
        const now = new Date();
        const diff = deadline - now;
        const hours = Math.floor(diff / 3600000);
        const mins = Math.floor((diff % 3600000) / 60000);
        const alertType = hours < 2 ? 'danger' : 'warning';
        html += `<div class="cash-alert ${alertType}" style="margin-top:12px">⏱ РП должен подтвердить получение в течение <strong>${hours}ч ${mins}мин</strong> (до ${fmtDateTime(req.receipt_deadline)})</div>`;
      }
    }

    // D-458: «остаток по заявке» больше не считается — деньги на балансе держателя.
    // Старые чеки показываем справочно, без кнопок: новый путь — вкладка «Списать».

    // Actions
    const actions = [];
    if (canApprove) actions.push(`<button class="btn green" onclick="AsgardCashAdminPage.approve(${req.id})">Согласовать</button>`);
    if (canIssue) actions.push(`<button class="btn green" onclick="AsgardCashAdminPage.issueMoney(${req.id})">💰 Выдать деньги</button>`);
    if (canReject) actions.push(`<button class="btn red" onclick="AsgardCashAdminPage.showRejectModal(${req.id})">Отклонить</button>`);
    if (canQuestion) actions.push(`<button class="btn amber" onclick="AsgardCashAdminPage.showQuestionModal(${req.id})">Задать вопрос</button>`);
    if (canClose) actions.push(`<button class="btn primary" onclick="AsgardCashAdminPage.showCloseModal(${req.id}, 0)">Закрыть</button>`);

    if (actions.length) {
      html += `<div class="cash-actions">${actions.join('')}</div>`;
    }

    // Expenses
    if (req.expenses?.length) {
      html += `<div class="cash-section-title">Расходы</div>
        <div style="overflow-x:auto; margin-bottom:16px">
          <table class="tbl">
            <thead><tr><th>Дата</th><th>Описание</th><th>Сумма</th><th>Чек</th></tr></thead>
            <tbody>
              ${req.expenses.map(e => `
                <tr>
                  <td>${fmtDate(e.expense_date)}</td>
                  <td>${esc(e.description)}</td>
                  <td>${fmtMoney(e.amount)}</td>
                  <td>${e.receipt_file ? `<a href="/api/cash/${req.id}/receipt/${e.receipt_file}" target="_blank" style="color:var(--gold)">${esc(e.receipt_original_name || 'Чек')}</a>` : '-'}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>`;
    }

    // Returns
    if (req.returns?.length) {
      html += `<div class="cash-section-title">Возвраты</div>
        <div style="overflow-x:auto; margin-bottom:16px">
          <table class="tbl">
            <thead><tr><th>Дата</th><th>Сумма</th><th>Комментарий</th><th>Статус</th><th></th></tr></thead>
            <tbody>
              ${req.returns.map(r => `
                <tr>
                  <td>${fmtDateTime(r.created_at)}</td>
                  <td>${fmtMoney(r.amount)}</td>
                  <td>${esc(r.note || '-')}</td>
                  <td>${r.confirmed_at ? `<span class="status status-green">Подтверждено ${fmtDateTime(r.confirmed_at)}</span>` : '<span class="status status-yellow">Ожидает</span>'}</td>
                  <td>${!r.confirmed_at ? `<button class="btn green mini" onclick="AsgardCashAdminPage.confirmReturn(${req.id}, ${r.id})">Подтвердить</button>` : ''}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>`;
    }

    // Messages
    if (req.messages?.length) {
      html += `<div class="cash-section-title">Переписка</div>
        <div class="cash-messages">
          ${req.messages.map(m => `
            <div class="cash-message">
              <div class="meta">${fmtDateTime(m.created_at)} — ${esc(m.user_name)} (${esc(m.user_role)})</div>
              <div class="text">${esc(m.message)}</div>
            </div>
          `).join('')}
        </div>`;
    }

    return html;
  }

  // ─────────────────────────────────────────────────────────────────
  // ACTIONS
  // ─────────────────────────────────────────────────────────────────
  async function approve(id) {
    if (!confirm('Согласовать заявку?')) return;

    try {
      const resp = await fetch(`/api/cash/${id}/approve`, {
        method: 'PUT',
        headers: getHeaders(),
        body: JSON.stringify({})
      });
      if (!resp.ok) {
        const err = await resp.json();
        throw new Error(err.error || 'Ошибка');
      }
      toast('Заявка согласована', '', 'ok');
      await loadRequests();
    } catch (e) {
      toast('Ошибка', e.message, 'err');
    }
  }

  async function issueMoney(id) {
    if (!confirm('Выдать деньги по этой заявке? У РП будет 12 часов на подтверждение получения.')) return;

    try {
      const resp = await fetch(`/api/cash/${id}/issue`, {
        method: 'PUT',
        headers: getHeaders(),
        body: JSON.stringify({})
      });
      if (!resp.ok) {
        const err = await resp.json();
        throw new Error(err.error || 'Ошибка');
      }
      toast('Деньги выданы', 'РП получил уведомление', 'ok');
      await Promise.all([loadRequests(), loadCashBalance()]);
    } catch (e) {
      toast('Ошибка', e.message, 'err');
    }
  }

  function showRejectModal(id) {
    hideModal();
    setTimeout(() => {
      showModal({
        title: 'Отклонить заявку',
        icon: '💰',
        subtitle: 'Администрирование кассы',
        html: `
          <form id="cashRejectForm">
            <input type="hidden" name="request_id" value="${id}">
            <div class="asg-form-group">
              <label>Причина отклонения</label>
              <textarea name="comment" rows="3" required placeholder="Укажите причину"></textarea>
            </div>
            <div class="asg-form-actions">
              <button type="button" class="btn ghost" onclick="AsgardUI.hideModal()">Отмена</button>
              <button type="button" class="btn red" onclick="AsgardCashAdminPage.submitReject()">Отклонить</button>
            </div>
          </form>
        `
      });
    }, 100);
  }

  async function submitReject() {
    const form = document.getElementById('cashRejectForm');
    if (!form) return;
    const requestId = form.querySelector('[name="request_id"]').value;
    const comment = form.querySelector('[name="comment"]').value;

    try {
      const resp = await fetch(`/api/cash/${requestId}/reject`, {
        method: 'PUT',
        headers: getHeaders(),
        body: JSON.stringify({ comment })
      });
      if (!resp.ok) {
        const err = await resp.json();
        throw new Error(err.error || 'Ошибка');
      }
      hideModal();
      toast('Заявка отклонена', '', 'ok');
      await loadRequests();
    } catch (e) {
      toast('Ошибка', e.message, 'err');
    }
  }

  function showQuestionModal(id) {
    hideModal();
    setTimeout(() => {
      showModal({
        title: 'Задать вопрос',
        icon: '💰',
        subtitle: 'Администрирование кассы',
        html: `
          <form id="cashQuestionForm">
            <input type="hidden" name="request_id" value="${id}">
            <div class="asg-form-group">
              <label>Вопрос</label>
              <textarea name="message" rows="3" required placeholder="Введите вопрос"></textarea>
            </div>
            <div class="asg-form-actions">
              <button type="button" class="btn ghost" onclick="AsgardUI.hideModal()">Отмена</button>
              <button type="button" class="btn amber" onclick="AsgardCashAdminPage.submitQuestion()">Отправить вопрос</button>
            </div>
          </form>
        `
      });
    }, 100);
  }

  async function submitQuestion() {
    const form = document.getElementById('cashQuestionForm');
    if (!form) return;
    const requestId = form.querySelector('[name="request_id"]').value;
    const message = form.querySelector('[name="message"]').value;

    try {
      const resp = await fetch(`/api/cash/${requestId}/question`, {
        method: 'PUT',
        headers: getHeaders(),
        body: JSON.stringify({ message })
      });
      if (!resp.ok) {
        const err = await resp.json();
        throw new Error(err.error || 'Ошибка');
      }
      hideModal();
      toast('Вопрос отправлен', '', 'ok');
      await loadRequests();
    } catch (e) {
      toast('Ошибка', e.message, 'err');
    }
  }

  function showCloseModal(id, remainder) {
    hideModal();
    setTimeout(() => {
      showModal({
        title: 'Закрыть заявку',
        icon: '💰',
        subtitle: 'Администрирование кассы',
        html: `
          <form id="cashCloseForm">
            <input type="hidden" name="request_id" value="${id}">
            <div class="cash-alert info" style="margin-bottom:16px">
              Закрытие — архивная метка. Баланс держателя не меняется: деньги
              уже списаны с сейфа при выдаче.
            </div>
            <div class="asg-form-group">
              <label>Комментарий (опционально)</label>
              <textarea name="comment" rows="2" placeholder="Дополнительная информация"></textarea>
            </div>
            <div class="asg-form-actions">
              <button type="button" class="btn ghost" onclick="AsgardUI.hideModal()">Отмена</button>
              <button type="button" class="btn green" onclick="AsgardCashAdminPage.submitClose()">Закрыть заявку</button>
            </div>
          </form>
        `
      });
    }, 100);
  }

  async function submitClose() {
    const form = document.getElementById('cashCloseForm');
    if (!form) return;
    const requestId = form.querySelector('[name="request_id"]').value;
    const comment = form.querySelector('[name="comment"]').value;

    try {
      const resp = await fetch(`/api/cash/${requestId}/close`, {
        method: 'PUT',
        headers: getHeaders(),
        body: JSON.stringify({ comment })
      });
      if (!resp.ok) {
        const err = await resp.json();
        throw new Error(err.error || 'Ошибка');
      }
      hideModal();
      toast('Заявка закрыта', '', 'ok');
      await loadRequests();
    } catch (e) {
      toast('Ошибка', e.message, 'err');
    }
  }

  async function confirmReturn(requestId, returnId) {
    if (!confirm('Подтвердить получение возврата?')) return;

    try {
      const resp = await fetch(`/api/cash/${requestId}/return/${returnId}/confirm`, {
        method: 'PUT',
        headers: getHeaders()
      });
      if (!resp.ok) {
        const err = await resp.json();
        throw new Error(err.error || 'Ошибка');
      }
      toast('Возврат подтверждён', '', 'ok');
      await Promise.all([loadRequests(), loadSummary(), loadCashBalance()]);
    } catch (e) {
      toast('Ошибка', e.message, 'err');
    }
  }

  async function showOnBehalfModal() {
    showModal({
      title: 'Запросить за сотрудника',
      icon: '💵',
      subtitle: 'Директору уйдёт письмо. Деньги — на баланс этого человека.',
      html: '<div style="text-align:center;padding:24px;color:var(--text-muted)">Загрузка сотрудников...</div>'
    });
    try {
      const resp = await fetch('/api/users?is_active=true&limit=400', { headers: getHeaders() });
      if (!resp.ok) throw new Error('Не удалось загрузить сотрудников');
      const data = await resp.json();
      const users = data.users || data || [];
      const body = document.getElementById('modalBody');
      if (!body) return;
      body.innerHTML = `
        <form id="cashOnBehalfForm">
          <div class="asg-form-group">
            <label>Кто просит / кому выдать</label>
            <input type="hidden" name="for_user_id" id="cashOnBehalfUserHidden" value="">
            <div id="crselect-cashOnBehalfUser"></div>
          </div>
          <div class="asg-form-group">
            <label>Сумма</label>
            <input type="number" name="amount" step="0.01" min="1" required placeholder="0.00">
          </div>
          <div class="asg-form-group">
            <label>На что</label>
            <textarea name="purpose" rows="3" required placeholder="Цель выдачи"></textarea>
          </div>
          <div class="asg-form-actions">
            <button type="button" class="btn ghost" onclick="AsgardUI.hideModal()">Отмена</button>
            <button type="button" class="btn primary" onclick="AsgardCashAdminPage.submitOnBehalf()">Отправить директору</button>
          </div>
        </form>
      `;
      const opts = users.map(u => ({
        value: String(u.id),
        label: (u.name || u.login || ('#' + u.id)) + (u.role ? ' · ' + u.role : '')
      }));
      document.getElementById('crselect-cashOnBehalfUser')?.appendChild(CRSelect.create({
        id: 'cashOnBehalfUser', fullWidth: true, placeholder: 'Выберите сотрудника',
        options: opts,
        onChange: (v) => { const el = document.getElementById('cashOnBehalfUserHidden'); if (el) el.value = v; }
      }));
    } catch (e) {
      toast('Ошибка', e.message, 'err');
    }
  }

  async function submitOnBehalf() {
    const form = document.getElementById('cashOnBehalfForm');
    if (!form) return;
    const data = Object.fromEntries(new FormData(form));
    const uid = parseInt(data.for_user_id, 10);
    const amt = parseFloat(data.amount);
    if (!Number.isFinite(uid) || uid <= 0) { toast('Выберите сотрудника', '', 'warn'); return; }
    if (!Number.isFinite(amt) || amt <= 0) { toast('Сумма должна быть больше 0', '', 'warn'); return; }
    if (!(data.purpose || '').trim()) { toast('Укажите цель', '', 'warn'); return; }
    try {
      const resp = await fetch('/api/cash', {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({
          for_user_id: uid,
          type: 'office',
          amount: amt,
          purpose: data.purpose.trim(),
          category: 'other',
          category_other_desc: data.purpose.trim()
        })
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        throw new Error(err.error || 'Ошибка');
      }
      hideModal();
      toast('Заявка отправлена директору', '', 'ok');
      await Promise.all([loadRequests(), loadSummary(), loadCashBalance()]);
    } catch (e) {
      toast('Ошибка', e.message, 'err');
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // PUBLIC API
  // ─────────────────────────────────────────────────────────────────
  return {
    render,
    switchTab,
    loadRequests,
    loadSummary,
    onFilterChange,
    showDetail,
    approve,
    issueMoney,
    showRejectModal,
    submitReject,
    showQuestionModal,
    submitQuestion,
    showCloseModal,
    submitClose,
    confirmReturn,
    showBalanceAdjustModal,
    submitBalanceAdjust,
    showOnBehalfModal,
    submitOnBehalf,
    // D-457 — директорская выписка (2 слоя, фильтры, карточка, Excel)
    loadStatement, renderStatementTab, setStmtLayer, setStmtView, setStmtType,
    toggleStmtRole, toggleStmtKind, applyStmtPeriod, openStmtDetail, closeStmtDetail,
    downloadStatementXlsx
  };
})();
